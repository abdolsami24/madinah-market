// POST /api/checkout
// Body: { items: [{id, qty}], customer_name, customer_phone, fulfillment,
//         delivery_address?, car_description? (curbside), delivery_quote_id?,
//         tip_percent?, tip_custom_cents?, note?, sms_consent? }
// The server rebuilds the order from lib/menu (browser prices are never
// trusted), saves it as "unpaid", then either returns a Stripe Checkout URL
// (real mode) or { test_mode: true, order_id } (test mode).
// Delivery fee (Stage 3): NEVER from the browser and no longer from
// distance bands — it is re-loaded from the stored DoorDash quote
// (delivery_quote_id, created by /api/delivery-quote), verified
// unexpired and for this exact address. The restaurant's extra
// delivery markup is added on top, here on the server; the customer
// is charged ONE merged "Delivery fee" (the split is stored on the
// order and shown in the admin panel only).
// Service Fee + Free Delivery: the general Service Fee (all orders,
// never taxed, never waived) and the Free Delivery promotion
// (delivery orders whose food subtotal reaches the admin's amount
// pay $0 delivery) are likewise computed HERE from admin settings
// and the server-built subtotal — never from client-sent values.

import { NextResponse } from "next/server";
import { buildLines, computeTotals, computeTipCents } from "@/lib/pricing";
import { soldOutOptionDishId } from "@/lib/menuOptions";
import { verifyQuoteForCheckout, getDeliverySettings, markupFor } from "@/lib/delivery";
import { geocodeAddress, milesBetween, restaurantCoords } from "@/lib/geocode";
import { shipdayRateCents } from "@/lib/deliveryPricing";
import { shipdayConfigured } from "@/lib/shipday";
import { getFeeSettings } from "@/lib/fees";
import {
  computeServiceFeeCents,
  customerDeliveryCents,
  freeDeliveryApplies,
} from "@/lib/feePricing";
import { formatCents } from "@/lib/menu";
import { displayDrinkLabel } from "@/lib/drinkLabel";
import { getServiceClient, supabaseConfigured, verifyCustomerUser } from "@/lib/supabase/server";
import { getStripe, siteUrl, stripeMissingInProduction, stripeTestMode } from "@/lib/stripe";
import { getPointsStatus, redemptionFor, redeemPointsForOrder, refundPointsForOrder } from "@/lib/points";
import { getSettings, getUnavailableIds, getHoursConfig } from "@/lib/admin";
import { normalizeFulfillment } from "@/lib/fulfillment";
import { getPricingMenuById } from "@/lib/menuDb";
import { validatePickupTime, asapOrderingProblem } from "@/lib/hours";
import type Stripe from "stripe";
import { websiteOrderSource } from "@/lib/orderSource";
import { checkGiftBalance, redeemGiftForOrder, restoreGiftForOrder, normalizeCode } from "@/lib/giftCard";
import { markOrderPaid } from "@/lib/orders";
import { applyFreeSodaPromo, hasFreeSoda, promoEligibleSubtotalCents } from "@/lib/promo";
import { normalizeCouponCode, validateWeekend5, weekend5AlreadyUsed, weekend5Line } from "@/lib/coupon";

export const dynamic = "force-dynamic";

function bad(message: string, status = 400) {
  return NextResponse.json({ error: message }, { status });
}

/** True when an insert failed because another order already spent
 * this delivery quote (orders_delivery_quote_id_unique). Such an
 * error must NEVER take the missing-column fallbacks below: they
 * would re-insert the order WITHOUT the quote link/provider and
 * resurrect a spent quote as a second, quoteless delivery. */
function isQuoteAlreadyUsed(error: { code?: string; message?: string } | null): boolean {
  return (
    !!error &&
    (error.code === "23505" || /duplicate key/i.test(error.message ?? "")) &&
    /delivery_quote/i.test(error.message ?? "")
  );
}

function quoteUsedResponse() {
  return NextResponse.json(
    {
      error:
        "Your delivery quote expired, so we refreshed the fee. Please review the total and place the order again.",
      code: "quote_expired",
    },
    { status: 409 }
  );
}

export async function POST(req: Request) {
  if (!supabaseConfigured()) {
    return bad("Ordering is not configured yet (database). Please call the restaurant.", 503);
  }
  // Fail closed: production without a Stripe key must never fall
  // into test mode (free food). Checked before any order/gift/points
  // reservation exists. Local dev keeps test mode.
  if (stripeMissingInProduction()) {
    return bad("Payment is not configured yet. Please call the restaurant.", 503);
  }
  let body: Record<string, unknown>;
  try {
    body = (await req.json()) as Record<string, unknown>;
  } catch {
    return bad("Invalid request body");
  }

  const customer_name = String(body.customer_name ?? "").trim().slice(0, 80);
  const customer_phone = String(body.customer_phone ?? "").trim().slice(0, 30);
  // 'pickup' | 'curbside' | 'delivery' (lib/fulfillment). Curbside is
  // pickup for money: it NEVER enters the delivery-quote path below.
  const fulfillment = normalizeFulfillment(body.fulfillment);
  const delivery_address = String(body.delivery_address ?? "").trim().slice(0, 300);
  const car_description = String(body.car_description ?? "").trim().slice(0, 80);
  const note = String(body.note ?? "").trim().slice(0, 200);
  // SMS opt-in (Twilio A2P): true ONLY when the customer ticked the
  // optional checkbox at checkout. Saved on the order as the consent
  // record; lib/sms.ts sends customer texts only when this is true.
  const sms_consent = body.sms_consent === true;

  if (customer_name.length < 2) return bad("Please enter your name");
  if (customer_phone.replace(/\D/g, "").length < 7) return bad("Please enter your phone number");
  if (fulfillment === "curbside" && car_description.length < 3) {
    return bad("Please tell us your car (color & type) so we can find you outside.");
  }

  // Admin switches: the whole system, or one fulfillment type, may be off.
  const settings = await getSettings();
  if (!settings.ordering_enabled) {
    return bad("Online ordering is currently closed. Please call us at 720-763-0786.", 403);
  }
  if (fulfillment === "pickup" && !settings.pickup_enabled) {
    return bad("Pickup ordering is currently off. Please choose delivery or call us.", 400);
  }
  if (fulfillment === "curbside" && !settings.curbside_enabled) {
    return bad("Curbside pickup is currently off. Please choose pickup or delivery, or call us.", 400);
  }
  if (fulfillment === "delivery" && !settings.delivery_enabled) {
    return bad("Delivery ordering is currently off. Please choose pickup or call us.", 400);
  }

  // Scheduled pickup ("pickup for later"): today or tomorrow (one day
  // ahead), inside the chosen day's pickup hours — validatePickupTime
  // in lib/hours.ts holds the exact rules.
  let scheduled_for: string | null = null;
  if (fulfillment === "pickup" && typeof body.scheduled_for === "string" && body.scheduled_for) {
    const problem = validatePickupTime(body.scheduled_for, new Date(), await getHoursConfig());
    if (problem) return bad(problem);
    scheduled_for = new Date(body.scheduled_for).toISOString();
  }
  if (!scheduled_for) {
    const closed = asapOrderingProblem(fulfillment, new Date(), await getHoursConfig());
    if (closed) return NextResponse.json({ error: closed }, { status: 403 });
  }

  let lines;
  const pricingMenu = await getPricingMenuById();
  try {
    lines = buildLines(body.items as { id: string; qty: number }[], pricingMenu);
  } catch (err) {
    return bad(err instanceof Error ? err.message : "Invalid cart");
  }

  // Sold-out dishes (admin-marked) cannot be ordered.
  const unavailable = await getUnavailableIds();
  const soldOut =
    lines.find((l) => unavailable.has(l.id)) ??
    lines.find((l) =>
      (l.options ?? []).some((o) => {
        const dishId = soldOutOptionDishId(o.name);
        return dishId !== null && unavailable.has(dishId);
      })
    );
  if (soldOut) {
    return bad(`${soldOut.name} just sold out — please remove it from your cart.`);
  }
  // Free-soda promo (Sami, stacking): server adds the $0 free
  // line — pickup every $50 food = 2 can soda ($100 = 4…),
  // delivery every $100 = 3 ($200 = 6…) —
  // never from the client. Subtotal/totals unchanged.
  lines = applyFreeSodaPromo(
    lines,
    fulfillment,
    !!pricingMenu["can-soda"] && !unavailable.has("can-soda")
  );

  // Coupon WEEKEND5 (Sami, 2027-01-01): pickup, eligible food
  // $100+ (family meals excluded), 5% off, expires Sun Jan 3
  // 6:45 PM Denver, one use per phone. Server-validated; the
  // $0 coupon line rides in items_json, money in discount_cents.
  let coupon_discount_cents = 0;
  const couponCode = normalizeCouponCode(body.coupon_code);
  if (couponCode) {
    const check = validateWeekend5({
      code: couponCode,
      fulfillment,
      eligible_subtotal_cents: promoEligibleSubtotalCents(lines),
    });
    if (!check.ok) return bad(check.error);
    try {
      if (await weekend5AlreadyUsed(getServiceClient() as never, customer_phone)) {
        return bad("Coupon WEEKEND5 was already used with this phone number.");
      }
    } catch (err) {
      console.error("[checkout] coupon check failed:", err);
      return bad("Coupon could not be checked. Please try again, or remove the coupon.", 500);
    }
    coupon_discount_cents = check.discount_cents;
    lines = [...lines, weekend5Line(coupon_discount_cents)];
  }

  const subtotal = lines.reduce((s, l) => s + l.line_total_cents, 0);

  // Service Fee (all orders) + Free Delivery settings — fail-soft OFF.
  const feeSettings = await getFeeSettings();
  const service_fee_cents = computeServiceFeeCents(subtotal, feeSettings.service_fee);

  // Delivery fee: NEVER from the browser. The provider for THIS
  // order is resolved at quote time (House → DoorDash → Shipday
  // among the enabled switches, with radius fall-through) and the
  // verified stored quote fixes both the provider and the fee; the
  // provider is saved on the order so dispatch after payment uses
  // exactly what the customer was charged for.
  // Legacy fallback: when Shipday is the ONLY enabled provider and
  // an older storefront build never quoted, checkout prices the
  // delivery itself from the address (Shipday is distance-priced
  // since 2026-12-02 — see the branch below).
  let delivery_fee_cents = 0;
  let delivery_markup_cents = 0;
  let delivery_quote_row_id: string | null = null;
  let delivery_provider: "house" | "shipday" | "doordash" | null = null;
  let free_delivery = false;
  if (fulfillment === "delivery") {
    if (delivery_address.length < 6) return bad("Please enter the delivery address");
    const deliverySettings = await getDeliverySettings();
    const quoteId = String(body.delivery_quote_id ?? "").trim();
    if (!quoteId) {
      if (
        deliverySettings.shipday_enabled &&
        !deliverySettings.house_enabled &&
        !deliverySettings.doordash_enabled &&
        // Fail closed: without the Shipday key dispatch can only
        // record "not sent" — never sell that delivery.
        (shipdayConfigured() || process.env.NODE_ENV !== "production")
      ) {
        // Shipday-only fallback for older storefront builds that
        // never quote: Shipday is distance-priced at the DoorDash
        // rate since 2026-12-02, so compute the exact fee from the
        // address here — never the retired flat fee. Beyond
        // the 10-mile range of Shipday's third-party drivers
        // there is no Shipday delivery.
        const geo = await geocodeAddress(delivery_address);
        const rc = restaurantCoords();
        // Owner's max_miles cap (default 8 straight-line): DoorDash
        // drivers refuse beyond 10 ROAD miles (2026-12-13).
        const capMiles = Math.min(deliverySettings.max_miles || 8, 10);
        const miles = geo
          ? milesBetween(rc.lat, rc.lng, geo.lat, geo.lng)
          : null;
        const rate =
          miles !== null && miles <= capMiles
            ? shipdayRateCents(miles)
            : null;
        if (rate === null) {
          return bad(
            `That address is outside our delivery area (we deliver within ${capMiles} miles). Please choose pickup, or call us at 720-763-0786.`
          );
        }
        delivery_provider = "shipday";
        delivery_fee_cents = rate;
        delivery_markup_cents = 0;
        free_delivery = freeDeliveryApplies(subtotal, feeSettings.free_delivery);
      } else {
        return bad("Please wait for the delivery fee quote, then place your order again.");
      }
    } else {
      const check = await verifyQuoteForCheckout(
        quoteId,
        delivery_address,
        computeTipCents(
          subtotal,
          typeof body.tip_percent === "number" ? body.tip_percent : undefined,
          typeof body.tip_custom_cents === "number" ? body.tip_custom_cents : undefined
        )
      );
      if (!check.ok) {
        if (check.reason === "expired" || check.reason === "used") {
          // The storefront re-quotes and shows the new total; the
          // customer must confirm it before paying — never charge a
          // silently changed fee.
          return NextResponse.json(
            {
              error:
                "Your delivery quote expired, so we refreshed the fee. Please review the total and place the order again.",
              code: "quote_expired",
            },
            { status: 409 }
          );
        }
        if (check.reason === "address_mismatch") {
          return bad("The delivery address changed — please wait for a new delivery quote.");
        }
        return bad("That delivery quote is no longer valid. Please re-enter the address to get a new quote.");
      }
      delivery_quote_row_id = check.quote.id;
      delivery_fee_cents = check.quote.fee_cents;
      const mode = check.quote.provider_mode;
      if (mode === "house" || mode === "shipday") {
        // Locally priced providers: the stored quote fee IS the
        // customer fee (House tier price / Shipday distance rate);
        // no markup. The
        // delivery minimum applies to House exactly as it did to
        // DoorDash; Shipday never had one. Free Delivery zeroes
        // either fee the same way.
        delivery_provider = mode;
        delivery_markup_cents = 0;
        if (
          mode === "house" &&
          deliverySettings.min_subtotal_cents > 0 &&
          subtotal < deliverySettings.min_subtotal_cents
        ) {
          return bad(
            `Delivery orders need a food subtotal of at least ${formatCents(
              deliverySettings.min_subtotal_cents
            )}. Please add a little more, or choose pickup.`
          );
        }
        free_delivery = freeDeliveryApplies(subtotal, feeSettings.free_delivery);
      } else {
        // 'live' / 'mock' — DoorDash Drive: fee from the stored
        // quote only, the restaurant's markup computed from the
        // current admin settings at this moment, delivery minimum
        // enforced, Free Delivery decided from the stored quote +
        // the server-computed subtotal. The quote/fee/markup are
        // stored on the order; the customer pays $0 delivery when
        // the promotion applies and the restaurant absorbs it.
        delivery_provider = "doordash";
        if (
          deliverySettings.min_subtotal_cents > 0 &&
          subtotal < deliverySettings.min_subtotal_cents
        ) {
          return bad(
            `Delivery orders need a food subtotal of at least ${formatCents(
              deliverySettings.min_subtotal_cents
            )}. Please add a little more, or choose pickup.`
          );
        }
        delivery_markup_cents = markupFor(delivery_fee_cents, deliverySettings);
        free_delivery = freeDeliveryApplies(subtotal, feeSettings.free_delivery);
      }
    }
  }
  const tip_cents = computeTipCents(
    subtotal,
    typeof body.tip_percent === "number" ? body.tip_percent : undefined,
    typeof body.tip_custom_cents === "number" ? body.tip_custom_cents : undefined
  );

  // Optional: if the customer is signed in, link the order to their
  // account so it appears in their order history. Guests simply omit the
  // Authorization header and stay anonymous, as before.
  const customerUser = await verifyCustomerUser(req).catch(() => null);

  // Loyalty redemption (signed-in customers only): the server checks the
  // real balance and applies whole 100-point blocks ($5.00 each) off the
  // subtotal. The client's numbers are never trusted.
  let discount_cents = coupon_discount_cents;
  let points_redeemed = 0;
  if (body.use_points === true) {
    // The customer explicitly ticked Use my points: never silently
    // charge full price (or extra gift-card balance on a $0-due
    // order) because the session expired or the month re-locked
    // after the preview was shown.
    if (!customerUser) {
      return bad("Please sign in again to use your points, or untick Use my points.", 401);
    }
    try {
      const status = await getPointsStatus(customerUser.id);
      // Unlock rule (2026-11-23): points spend only in a month where
      // the customer has already spent $100+ on paid orders (this
      // order doesn't count yet — it isn't paid).
      if (!status.unlocked) {
        return bad("Your points are locked this month — untick Use my points to continue without the discount.");
      }
      if (status.unlocked) {
        const redemption = redemptionFor(status.balance, subtotal);
        discount_cents = coupon_discount_cents + redemption.discount_cents;
        points_redeemed = redemption.points;
      }
      // Explicit toggle, zero discount (balance dropped under 50 —
      // e.g. held by an abandoned checkout — or subtotal under one
      // block): never silently charge full price / extra gift
      // balance. The customer unticks to continue without it.
      if (points_redeemed <= 0) {
        return bad("Your points could not be applied to this order — untick Use my points to continue without the discount.");
      }
    } catch (err) {
      // The customer asked to spend points: never silently charge
      // full price because the balance check hiccuped.
      console.error("[checkout] points balance check failed:", err);
      return bad("Your points could not be checked. Please try again, or untick Use my points.", 500);
    }
  }
  // The customer pays ONE merged delivery charge (pure courier fee +
  // markup), or $0 when the Free Delivery promotion applies; the order
  // row stores the parts separately (delivery_fee_cents stays the PURE
  // fee — the DoorDash quote fee, or the flat Shipday fee in Shipday
  // mode) so the admin panel can show the split / absorbed fee.
  const customer_delivery_cents = customerDeliveryCents(
    delivery_fee_cents,
    delivery_markup_cents,
    free_delivery
  );
  const totals = computeTotals(
    lines,
    customer_delivery_cents,
    tip_cents,
    discount_cents,
    service_fee_cents
  );

  // Order source: Android shell app (DenverHalalApp user-agent) vs
  // plain website. iOS/kiosk have their own routes and set theirs.
  const giftCode = normalizeCode(body.gift_card_code);
  if (giftCode) {
    const bal = await checkGiftBalance(giftCode);
    if (!bal || bal.status !== "active" || bal.balance_cents <= 0)
      return bad("Gift card code is not valid or has no balance.");
    // A partial gift tender must leave $0 or >= Stripe's $0.50
    // minimum; reject before creating the order instead of
    // reserving nothing and blaming the code.
    if (totals.total_cents < 50 && bal.balance_cents < totals.total_cents)
      return bad("Order total is too small to pay by card. Please add an item.");
  }
  const source = websiteOrderSource(req.headers.get("user-agent"));
  const supabase = getServiceClient();
  const baseRow = {
    user_id: customerUser?.id ?? null,
    customer_name,
    customer_phone,
    items_json: lines,
    subtotal_cents: totals.subtotal_cents,
    discount_cents: totals.discount_cents,
    points_redeemed,
    tax_cents: totals.tax_cents,
    delivery_fee_cents,
    tip_cents: totals.tip_cents,
    total_cents: totals.total_cents,
    fulfillment,
    delivery_address: fulfillment === "delivery" ? delivery_address : null,
    scheduled_for,
    payment_status: "unpaid",
    kitchen_status: "new",
  };
  let { data: order, error } = await supabase
    .from("orders")
    .insert({
      ...baseRow,
      source,
      delivery_quote_id: delivery_quote_row_id,
      delivery_markup_cents,
      // The provider fixed by the verified quote (House update) —
      // dispatch after payment follows THIS, not the live switches.
      delivery_provider,
      service_fee_cents: totals.service_fee_cents,
      free_delivery,
      // Curbside car text (null for pickup/delivery). Dropped by the
      // fallback below until supabase/curbside-schema.sql has run.
      car_description: fulfillment === "curbside" ? car_description : null,
      // Order-level checkout note (null when blank). Dropped by the
      // fallback below until supabase/order-note-schema.sql has run —
      // an order must never fail to save because of the note.
      note: note || null,
      // SMS consent record (dropped by the fallback below until
      // supabase/sms-consent-schema.sql has run).
      sms_consent,
    })
    .select("id")
    .single();
  if (error && !isQuoteAlreadyUsed(error) && /source/i.test(error.message)) {
    // supabase/order-source-schema.sql not run yet — save the order
    // without the source column (everything else is unchanged).
    console.warn("[checkout] source column missing — inserting without it.");
    ({ data: order, error } = await supabase
      .from("orders")
      .insert({
        ...baseRow,
        delivery_quote_id: delivery_quote_row_id,
        delivery_markup_cents,
        delivery_provider,
        service_fee_cents: totals.service_fee_cents,
        free_delivery,
        car_description: fulfillment === "curbside" ? car_description : null,
        note: note || null,
        sms_consent,
      })
      .select("id")
      .single());
  }
  if (error && !isQuoteAlreadyUsed(error) && /sms_consent/i.test(error.message)) {
    // supabase/sms-consent-schema.sql not run yet — save the order
    // without the consent column (everything else is unchanged).
    console.warn("[checkout] sms_consent column missing — inserting without it.");
    ({ data: order, error } = await supabase
      .from("orders")
      .insert({
        ...baseRow,
      source,
        delivery_quote_id: delivery_quote_row_id,
        delivery_markup_cents,
        delivery_provider,
        service_fee_cents: totals.service_fee_cents,
        free_delivery,
        car_description: fulfillment === "curbside" ? car_description : null,
        note: note || null,
      })
      .select("id")
      .single());
  }
  if (error && !isQuoteAlreadyUsed(error) && /note/i.test(error.message)) {
    // supabase/order-note-schema.sql not run yet — save the order
    // without the note (everything else about the order is unchanged).
    console.warn("[checkout] Note column missing — inserting without it.");
    ({ data: order, error } = await supabase
      .from("orders")
      .insert({
        ...baseRow,
      source,
        delivery_quote_id: delivery_quote_row_id,
        delivery_markup_cents,
        delivery_provider,
        service_fee_cents: totals.service_fee_cents,
        free_delivery,
        car_description: fulfillment === "curbside" ? car_description : null,
      })
      .select("id")
      .single());
  }
  if (error && !isQuoteAlreadyUsed(error) && /(delivery_|service_fee|free_delivery|car_description)/i.test(error.message)) {
    // supabase/service-fee-promo-schema.sql not run yet — save the
    // order without the two newest columns (totals are unchanged;
    // only the service-fee / free-delivery record is not stored).
    console.warn("[checkout] Service-fee columns missing — inserting without them.");
    ({ data: order, error } = await supabase
      .from("orders")
      .insert({
        ...baseRow,
      source,
        delivery_quote_id: delivery_quote_row_id,
        delivery_markup_cents,
        delivery_provider,
      })
      .select("id")
      .single());
  }
  if (error && !isQuoteAlreadyUsed(error) && /delivery_/i.test(error.message)) {
    // supabase/stage3-schema.sql not run yet — save the order without
    // the Stage 3 columns (the delivery still works end to end; only
    // the quote link / markup split is not recorded).
    console.warn("[checkout] Stage 3 columns missing — inserting without them.");
    ({ data: order, error } = await supabase
      .from("orders")
      .insert({ ...baseRow, source })
      .select("id")
      .single());
  }
  if (error && isQuoteAlreadyUsed(error)) return quoteUsedResponse();
  if (error || !order) {
    console.error("[checkout] insert failed:", error);
    return bad("Could not create the order. Please try again.", 500);
  }
  const orderId = order.id as number;
  let gift_cents = 0;
  if (giftCode) {
    // Tender after tax/fees/tip: reserve min(balance,total), leaving
    // either $0 or at least Stripe's $0.50 minimum to charge.
    const bal2 = await checkGiftBalance(giftCode);
    const want = (bal2?.balance_cents ?? 0) >= totals.total_cents ? totals.total_cents
      : Math.min(bal2?.balance_cents ?? 0, totals.total_cents - 50);
    try { gift_cents = await redeemGiftForOrder(giftCode, Math.max(want, 0), orderId); }
    catch (err) { await restoreGiftForOrder(orderId).catch(() => {}); return bad(err instanceof Error ? err.message : "Gift card failed"); }
    if (gift_cents <= 0) return bad("Gift card code is not valid or has no balance.");
  }
  const due_cents = totals.total_cents - gift_cents;
  // Record points BEFORE any $0-due return, else points+gift full
  // cover would give the discount without deducting points.
  if (points_redeemed > 0 && customerUser) {
    try {
      await redeemPointsForOrder(customerUser.id, orderId, points_redeemed);
    } catch (err) {
      // Discount is already in the total: proceeding would give it
      // away without deducting points. Abort before payment and
      // release any gift reservation.
      console.error("[checkout] points redeem failed:", err);
      if (gift_cents > 0) await restoreGiftForOrder(orderId).catch(() => {});
      return bad("Your points could not be applied. Please try again, or untick Use my points.", 500);
    }
  }
  if (due_cents === 0) {
    try {
      await markOrderPaid(orderId, "paid");
    } catch (err) {
      // If the paid flip landed before the failure, the order IS
      // paid — say so instead of inviting a duplicate reorder.
      const { data: fresh } = await supabase
        .from("orders").select("payment_status").eq("id", orderId).maybeSingle();
      if (fresh?.payment_status !== "paid" && fresh?.payment_status !== "test_paid") {
        console.error("[checkout] gift-paid finalize failed:", err);
        if (gift_cents > 0) await restoreGiftForOrder(orderId).catch(() => {});
        await refundPointsForOrder(orderId).catch(() => {});
        return bad("Payment could not be completed. Please try again.", 502);
      }
    }
    return NextResponse.json({ paid: true, order_id: orderId, gift_card_cents: gift_cents, free_soda: hasFreeSoda(lines) });
  }
  if (due_cents < 50) {
    if (gift_cents > 0) await restoreGiftForOrder(orderId);
    await refundPointsForOrder(orderId).catch(() => {});
    return bad("Order total is too small to pay by card. Please add an item.");
  }

  // Remember this delivery address on the customer's account, so
  // the next checkout — and every reorder — starts with it already
  // filled in. The storefront has always prefilled the address from
  // profiles.default_address, but nothing ever saved it there, so
  // customers typed it again every time. Fail-soft: a failed save
  // must never break a checkout.
  if (customerUser?.id && fulfillment === "delivery" && delivery_address) {
    try {
      const { error: addrError } = await supabase
        .from("profiles")
        .update({ default_address: delivery_address })
        .eq("id", customerUser.id);
      if (addrError) {
        console.warn("[checkout] address save failed:", addrError.message);
      }
    } catch (err) {
      console.warn("[checkout] address save failed:", err);
    }
  }

  // TEST MODE: no Stripe key — the client will call /api/test-pay next.
  if (stripeTestMode()) {
    return NextResponse.json({ test_mode: true, order_id: orderId, free_soda: hasFreeSoda(lines) });
  }

  // Real mode: Stripe Checkout with separate line items so the Stripe total
  // equals the order total exactly.
  try {
    const stripe = getStripe();
    const lineItems: Stripe.Checkout.SessionCreateParams.LineItem[] = lines.filter((l) => l.line_total_cents > 0).map((l) => ({
      quantity: l.qty,
      price_data: {
        currency: "usd",
        // Per-unit price INCLUDING the chosen options (line_total is an
        // exact multiple of qty by construction in buildLines).
        unit_amount: Math.round(l.line_total_cents / l.qty),
        product_data: {
          name: l.options?.length
            ? `${l.name} (${l.options.map((o) => displayDrinkLabel(o.name)).join(", ")})`.slice(0, 120)
            : l.name,
        },
      },
    }));
    if (totals.service_fee_cents > 0) {
      lineItems.push({
        quantity: 1,
        price_data: {
          currency: "usd",
          unit_amount: totals.service_fee_cents,
          product_data: { name: "Service fee" },
        },
      });
    }
    if (totals.tax_cents > 0) {
      lineItems.push({
        quantity: 1,
        price_data: {
          currency: "usd",
          unit_amount: totals.tax_cents,
          product_data: { name: "Sales tax (8%)" },
        },
      });
    }
    // ONE merged delivery line (DoorDash fee + extra markup). When
    // the Free Delivery promotion applied, the charge is $0 and no
    // line is added — the Stripe total still equals the order total.
    if (customer_delivery_cents > 0) {
      lineItems.push({
        quantity: 1,
        price_data: {
          currency: "usd",
          unit_amount: customer_delivery_cents,
          product_data: { name: "Delivery fee" },
        },
      });
    }
    if (totals.tip_cents > 0) {
      lineItems.push({
        quantity: 1,
        price_data: {
          currency: "usd",
          unit_amount: totals.tip_cents,
          product_data: { name: "Tip — thank you!" },
        },
      });
    }
    // Loyalty discount: Stripe line items can't be negative, so use a
    // one-time amount-off coupon — the charged total stays exact.
    let discounts: Stripe.Checkout.SessionCreateParams.Discount[] | undefined;
    if (totals.discount_cents + gift_cents > 0) {
      const coupon = await stripe.coupons.create({
        amount_off: totals.discount_cents + gift_cents,
        currency: "usd",
        duration: "once",
        name: gift_cents > 0 ? "Gift card / discount" : coupon_discount_cents > 0 ? "Coupon WEEKEND5" : "Loyalty points",
      });
      discounts = [{ coupon: coupon.id }];
    }
    const session = await stripe.checkout.sessions.create({
      mode: "payment",
      line_items: lineItems,
      ...(discounts ? { discounts } : {}),
      metadata: { order_id: String(orderId) },
      // 30-min expiry: gift reservation stale-restore (15m+) must never
      // free balance while this session is still payable (see giftCard.ts
      // provider check); expiry also bounds abandoned sessions.
      expires_at: Math.floor(Date.now() / 1000) + 30 * 60,
      success_url: `${siteUrl()}/menu?order=${orderId}&paid=1`,
      cancel_url: `${siteUrl()}/menu?order=${orderId}&cancelled=1`,
    });
    const { error: linkErr } = await supabase
      .from("orders")
      .update({ stripe_session_id: session.id })
      .eq("id", orderId);
    if (linkErr) {
      // The session link is what stops stale-restore freeing the
      // gift/points holds while this session is still payable.
      // Without it, kill the session and let the catch below
      // release the holds — never hand out an unlinked session.
      console.error("[checkout] session link failed:", linkErr);
      await stripe.checkout.sessions.expire(session.id).catch(() => {});
      throw new Error("Could not link payment session");
    }
    return NextResponse.json({ url: session.url, order_id: orderId, free_soda: hasFreeSoda(lines) });
  } catch (err) {
    if (gift_cents > 0) await restoreGiftForOrder(orderId);
    await refundPointsForOrder(orderId).catch(() => {});
    console.error("[checkout] Stripe session failed:", err);
    return bad("Payment could not be started. Please try again.", 502);
  }
}
