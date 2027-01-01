// POST /api/app/checkout — native iOS app checkout (Stage 1).
// Same rules as website /api/checkout: server rebuilds lines/prices from
// DB (app prices never trusted), delivery only via stored quote_id from
// /api/delivery-quote, points/sms/tip/fees identical. Difference: instead
// of a Stripe Checkout URL it creates a PaymentIntent for Stripe
// PaymentSheet (Apple Pay + card) and returns its client_secret.
// Order stays unpaid+hidden until payment succeeds; finalization is
// markOrderPaid via webhook payment_intent.succeeded or /api/app/confirm.

import { NextResponse } from "next/server";
import { buildLines, computeTotals, computeTipCents } from "@/lib/pricing";
import { soldOutOptionDishId } from "@/lib/menuOptions";
import { verifyQuoteForCheckout, getDeliverySettings, markupFor } from "@/lib/delivery";
import { getFeeSettings } from "@/lib/fees";
import { computeServiceFeeCents, customerDeliveryCents, freeDeliveryApplies } from "@/lib/feePricing";
import { formatCents } from "@/lib/menu";
import { getServiceClient, supabaseConfigured, verifyCustomerUser } from "@/lib/supabase/server";
import { getStripe, stripeMissingInProduction, stripeTestMode } from "@/lib/stripe";
import { getPointsStatus, redemptionFor, redeemPointsForOrder, refundPointsForOrder, EARN_CENTS_PER_POINT } from "@/lib/points";
import { getSettings, getUnavailableIds, getHoursConfig } from "@/lib/admin";
import { normalizeFulfillment } from "@/lib/fulfillment";
import { getPricingMenuById } from "@/lib/menuDb";
import { validatePickupTime, asapOrderingProblem } from "@/lib/hours";
import { formatMonthlyOrderNumber } from "@/lib/orderNumber";
import { checkGiftBalance, redeemGiftForOrder, restoreGiftForOrder, normalizeCode } from "@/lib/giftCard";
import { markOrderPaid } from "@/lib/orders";
import { applyFreeSodaPromo, hasFreeSoda, promoEligibleSubtotalCents } from "@/lib/promo";
import { normalizeCouponCode, validateWeekend5, weekend5AlreadyUsed, weekend5Line } from "@/lib/coupon";

export const dynamic = "force-dynamic";

function bad(message: string, status = 400) {
  return NextResponse.json({ error: message }, { status });
}

/** Spent delivery quote (orders_delivery_quote_id_unique): never
 * take the base-row fallback, which would re-insert the order
 * WITHOUT the quote link/provider and resurrect the spent quote
 * as a second, quoteless delivery. */
function isQuoteAlreadyUsed(error: { code?: string; message?: string } | null): boolean {
  return (
    !!error &&
    (error.code === "23505" || /duplicate key/i.test(error.message ?? "")) &&
    /delivery_quote/i.test(error.message ?? "")
  );
}

/** Only a genuinely missing column (migration not run yet) may
 * take the base-row fallback; any other insert failure (unique
 * quote, FK, constraint) must surface, not silently drop the
 * provider / service-fee / SMS-consent record. */
function isMissingColumn(error: { code?: string; message?: string } | null): boolean {
  return (
    !!error &&
    (error.code === "PGRST204" ||
      error.code === "42703" ||
      /could not find the .* column|column .* does not exist/i.test(error.message ?? ""))
  );
}

function stripePublishableKey(): string {
  return process.env.NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY || process.env.STRIPE_PUBLISHABLE_KEY || "";
}

export async function POST(req: Request) {
  if (!supabaseConfigured()) return bad("Ordering is not configured yet. Please call the restaurant.", 503);
  // Fail closed in production with no Stripe key (never test mode).
  if (stripeMissingInProduction()) return bad("Payment is not configured yet. Please call the restaurant.", 503);
  let body: Record<string, unknown>;
  try { body = (await req.json()) as Record<string, unknown>; }
  catch { return bad("Invalid request body"); }

  const customer_name = String(body.customer_name ?? "").trim().slice(0, 80);
  const customer_phone = String(body.customer_phone ?? "").trim().slice(0, 30);
  const fulfillment = normalizeFulfillment(body.fulfillment) === "delivery" ? "delivery" : "pickup";
  const delivery_address = String(body.delivery_address ?? "").trim().slice(0, 300);
  const note = String(body.note ?? "").trim().slice(0, 200);
  const sms_consent = body.sms_consent === true;
  // Admin-editable hours, same as website checkout — the app must
  // not keep enforcing the built-in defaults after Sami changes them.
  const hoursConfig = await getHoursConfig();
  let scheduled_for = fulfillment === "pickup" && typeof body.scheduled_for === "string" && body.scheduled_for
    ? body.scheduled_for : null;
  if (scheduled_for) {
    const err = validatePickupTime(scheduled_for, new Date(), hoursConfig);
    if (err) return bad(err);
    scheduled_for = new Date(scheduled_for).toISOString();
  }
  if (customer_name.length < 2) return bad("Please enter your name");
  if (customer_phone.replace(/\D/g, "").length < 7) return bad("Please enter your phone number");

  const settings = await getSettings();
  if (!settings.ordering_enabled) return bad("Online ordering is currently closed. Please call us at 720-763-0786.", 403);
  if (!scheduled_for) {
    const closed = asapOrderingProblem(fulfillment, new Date(), hoursConfig);
    if (closed) return bad(closed, 403);
  }
  if (fulfillment === "pickup" && !settings.pickup_enabled) return bad("Pickup ordering is currently off. Please choose delivery or call us.");
  if (fulfillment === "delivery" && !settings.delivery_enabled) return bad("Delivery ordering is currently off. Please choose pickup or call us.");

  let lines;
  const pricingMenu = await getPricingMenuById();
  try {
    lines = buildLines(body.items as { id: string; qty: number }[], pricingMenu);
  } catch (err) {
    return bad(err instanceof Error ? err.message : "Invalid cart");
  }
  const unavailable = await getUnavailableIds();
  const soldOut =
    lines.find((l) => unavailable.has(l.id)) ??
    lines.find((l) =>
      (l.options ?? []).some((o) => {
        const dishId = soldOutOptionDishId(o.name);
        return dishId !== null && unavailable.has(dishId);
      })
    );
  if (soldOut) return bad(`${soldOut.name} just sold out — please remove it from your bag.`);
  // Free-soda promo (stacking): server-added, pickup every $50 = 2, delivery every $100 = 3.
  lines = applyFreeSodaPromo(
    lines,
    fulfillment,
    !!pricingMenu["can-soda"] && !unavailable.has("can-soda")
  );
  // Coupon WEEKEND5: same server rules as web checkout.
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
      console.error("[app/checkout] coupon check failed:", err);
      return bad("Coupon could not be checked. Please try again, or remove the coupon.", 500);
    }
    coupon_discount_cents = check.discount_cents;
    lines = [...lines, weekend5Line(coupon_discount_cents)];
  }
  const subtotal = lines.reduce((s, l) => s + l.line_total_cents, 0);
  const feeSettings = await getFeeSettings();
  const service_fee_cents = computeServiceFeeCents(subtotal, feeSettings.service_fee);

  let delivery_fee_cents = 0, delivery_markup_cents = 0;
  let delivery_quote_row_id: string | null = null;
  let delivery_provider: "house" | "shipday" | "doordash" | null = null;
  let free_delivery = false;
  if (fulfillment === "delivery") {
    if (delivery_address.length < 6) return bad("Please enter the delivery address");
    const quoteId = String(body.delivery_quote_id ?? "").trim();
    if (!quoteId) return bad("Please wait for the delivery fee quote, then place your order again.");
    const deliverySettings = await getDeliverySettings();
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
        return NextResponse.json(
          { error: "Your delivery quote expired, so we refreshed the fee. Please review the total and place the order again.", code: "quote_expired" },
          { status: 409 }
        );
      }
      if (check.reason === "address_mismatch") return bad("The delivery address changed — please wait for a new delivery quote.");
      return bad("That delivery quote is no longer valid. Please re-enter the address to get a new quote.");
    }
    delivery_quote_row_id = check.quote.id;
    delivery_fee_cents = check.quote.fee_cents;
    const mode = check.quote.provider_mode;
    if (mode === "house" || mode === "shipday") {
      delivery_provider = mode;
      if (mode === "house" && deliverySettings.min_subtotal_cents > 0 && subtotal < deliverySettings.min_subtotal_cents) {
        return bad(`Delivery orders need a food subtotal of at least ${formatCents(deliverySettings.min_subtotal_cents)}. Please add a little more, or choose pickup.`);
      }
    } else {
      delivery_provider = "doordash";
      if (deliverySettings.min_subtotal_cents > 0 && subtotal < deliverySettings.min_subtotal_cents) {
        return bad(`Delivery orders need a food subtotal of at least ${formatCents(deliverySettings.min_subtotal_cents)}. Please add a little more, or choose pickup.`);
      }
      delivery_markup_cents = markupFor(delivery_fee_cents, deliverySettings);
    }
    free_delivery = freeDeliveryApplies(subtotal, feeSettings.free_delivery);
  }

  const tip_cents = computeTipCents(subtotal,
    typeof body.tip_percent === "number" ? body.tip_percent : undefined,
    typeof body.tip_custom_cents === "number" ? body.tip_custom_cents : undefined);
  const customerUser = await verifyCustomerUser(req).catch(() => null);

  let discount_cents = coupon_discount_cents, points_redeemed = 0;
  if (body.use_points === true) {
    // Explicit toggle: never silently charge full price because the
    // session expired or the month re-locked after the preview.
    if (!customerUser) return bad("Please sign in again to use your points, or turn off Use my points.", 401);
    try {
      const status = await getPointsStatus(customerUser.id);
      if (!status.unlocked) return bad("Your points are locked this month — turn off Use my points to continue without the discount.");
      if (status.unlocked) {
        const r = redemptionFor(status.balance, subtotal);
        discount_cents = coupon_discount_cents + r.discount_cents;
        points_redeemed = r.points;
      }
      // Explicit toggle, zero discount (e.g. points held by a
      // canceled PaymentSheet checkout): never silently charge
      // full price — the customer turns the toggle off to continue.
      if (points_redeemed <= 0) {
        return bad("Your points could not be applied to this order — turn off Use my points to continue without the discount.");
      }
    } catch (err) {
      console.error("[app/checkout] points check failed:", err);
      return bad("Your points could not be checked. Please try again, or turn off Use my points.", 500);
    }
  }
  const customer_delivery_cents = customerDeliveryCents(delivery_fee_cents, delivery_markup_cents, free_delivery);
  const totals = computeTotals(lines, customer_delivery_cents, tip_cents, discount_cents, service_fee_cents);
  const giftCode = normalizeCode(body.gift_card_code);
  let giftBalance = 0;
  if (giftCode) {
    const bal = await checkGiftBalance(giftCode);
    if (!bal || bal.status !== "active" || bal.balance_cents <= 0) return bad("Gift card code is not valid or has no balance.");
    giftBalance = bal.balance_cents;
  }
  if (totals.total_cents < 50 && giftBalance < totals.total_cents) return bad("Order total is too small to pay by card.");

  const supabase = getServiceClient();
  const baseRow = {
    user_id: customerUser?.id ?? null, customer_name, customer_phone,
    items_json: lines, subtotal_cents: totals.subtotal_cents,
    discount_cents: totals.discount_cents, points_redeemed,
    tax_cents: totals.tax_cents, delivery_fee_cents, tip_cents: totals.tip_cents,
    total_cents: totals.total_cents, fulfillment,
    delivery_address: fulfillment === "delivery" ? delivery_address : null,
    scheduled_for, payment_status: "unpaid", kitchen_status: "new",
  };
  // source "ios": this route is only called by the native iOS app,
  // so existing app versions are tracked with no app update. The
  // base-row fallback below drops it until the source migration runs.
  let { data: order, error } = await supabase.from("orders").insert({
    ...baseRow, source: "ios", delivery_quote_id: delivery_quote_row_id, delivery_markup_cents,
    delivery_provider, service_fee_cents: totals.service_fee_cents, free_delivery,
    car_description: null, note: note || null, sms_consent,
  }).select("id").single();
  if (error && isQuoteAlreadyUsed(error)) {
    return NextResponse.json(
      { error: "Your delivery quote expired, so we refreshed the fee. Please review the total and place the order again.", code: "quote_expired" },
      { status: 409 }
    );
  }
  if (error && isMissingColumn(error)) {
    console.warn("[app/checkout] full insert failed, retrying base row:", error.message);
    ({ data: order, error } = await supabase.from("orders").insert(baseRow).select("id").single());
  }
  if (error || !order) {
    console.error("[app/checkout] insert failed:", error);
    return bad("Could not create the order. Please try again.", 500);
  }
  const orderId = order.id as number;
  let gift_cents = 0;
  if (giftCode) {
    const want = giftBalance >= totals.total_cents ? totals.total_cents : Math.min(giftBalance, totals.total_cents - 50);
    try { gift_cents = await redeemGiftForOrder(giftCode, Math.max(want,0), orderId); }
    catch (err) { await restoreGiftForOrder(orderId).catch(() => {}); return bad(err instanceof Error ? err.message : "Gift card failed"); }
    if (gift_cents <= 0) return bad("Gift card code is not valid or has no balance.");
  }
  const due_cents = totals.total_cents - gift_cents;
  if (points_redeemed > 0 && customerUser) {
    try { await redeemPointsForOrder(customerUser.id, orderId, points_redeemed); }
    catch (err) {
      // Discount already in total — abort before payment rather
      // than give it away without deducting points.
      console.error("[app/checkout] points redeem failed:", err);
      if (gift_cents > 0) await restoreGiftForOrder(orderId).catch(() => {});
      return bad("Your points could not be applied. Please try again, or turn off Use my points.", 500);
    }
  }
  if (customerUser?.id && fulfillment === "delivery" && delivery_address) {
    await supabase.from("profiles").update({ default_address: delivery_address }).eq("id", customerUser.id)
      .then(({ error: e }) => { if (e) console.warn("[app/checkout] address save failed:", e.message); });
  }

  const summary = {
    order_id: orderId, total_cents: totals.total_cents,
    // Monthly display number is assigned at payment (see
    // /api/app/confirm); until then display falls back to order_id.
    monthly_key: null, monthly_number: null,
    display_number: formatMonthlyOrderNumber({ id: orderId }),
    subtotal_cents: totals.subtotal_cents, tax_cents: totals.tax_cents,
    delivery_cents: customer_delivery_cents, tip_cents: totals.tip_cents,
    discount_cents: totals.discount_cents, points_redeemed,
    points_to_earn: customerUser ? Math.floor(totals.total_cents / EARN_CENTS_PER_POINT) : 0, gift_card_cents: gift_cents, due_cents, free_soda: hasFreeSoda(lines),
  };
  // $0 due finalizes with no card charge however it got there:
  // gift card covering the total, OR loyalty points covering the
  // whole subtotal (tax $0, no tip/delivery/service fee). The old
  // gift-only gate sent a points-covered order to a $0
  // PaymentIntent, which Stripe rejects — the customer could
  // never spend points on a fully-covered order in the app.
  if (due_cents === 0) {
    try {
      await markOrderPaid(orderId, "paid");
    } catch (err) {
      // If the paid flip landed before the failure, the order IS
      // paid — say so instead of inviting a duplicate reorder.
      const { data: fresh } = await supabase
        .from("orders").select("payment_status").eq("id", orderId).maybeSingle();
      if (fresh?.payment_status !== "paid" && fresh?.payment_status !== "test_paid") {
        // Never strand the gift reservation + points on a failed flip.
        console.error("[app/checkout] gift-paid finalize failed:", err);
        await restoreGiftForOrder(orderId).catch(() => {});
        await refundPointsForOrder(orderId).catch(() => {});
        return bad("Payment could not be completed. Please try again.", 502);
      }
    }
    return NextResponse.json({ paid: true, ...summary });
  }
  if (due_cents < 50) {
    // Below Stripe's $0.50 minimum (e.g. gift balance moved between
    // the balance check and the reservation): release the holds
    // and say so, instead of a PaymentIntent creation failure.
    if (gift_cents > 0) await restoreGiftForOrder(orderId).catch(() => {});
    await refundPointsForOrder(orderId).catch(() => {});
    return bad("Order total is too small to pay by card. Please add an item.");
  }
  if (stripeTestMode()) return NextResponse.json({ test_mode: true, ...summary });
  const publishable = stripePublishableKey();
  if (!publishable) {
    if (gift_cents > 0) await restoreGiftForOrder(orderId).catch(() => {});
    await refundPointsForOrder(orderId).catch(() => {});
    return bad("Card payment is not configured for the app yet. Please order on denverhalal.com or call us.", 503);
  }
  try {
    const intent = await getStripe().paymentIntents.create({
      amount: due_cents, currency: "usd",
      automatic_payment_methods: { enabled: true },
      metadata: { order_id: String(orderId), source: "ios_app" },
      description: `Madinah Market order #${orderId}`,
    });
    const { error: linkErr } = await supabase.from("orders").update({ stripe_session_id: intent.id }).eq("id", orderId);
    if (linkErr) {
      // The PI link stops stale-restore freeing gift/points holds
      // while this intent is still payable. Without it, cancel the
      // intent and let the catch below release the holds.
      console.error("[app/checkout] PaymentIntent link failed:", linkErr);
      await getStripe().paymentIntents.cancel(intent.id).catch(() => {});
      throw new Error("Could not link payment intent");
    }
    return NextResponse.json({ ...summary, client_secret: intent.client_secret, publishable_key: publishable });
  } catch (err) {
    if (gift_cents > 0) await restoreGiftForOrder(orderId);
    await refundPointsForOrder(orderId).catch(() => {});
    console.error("[app/checkout] PaymentIntent failed:", err);
    return bad("Payment could not be started. Please try again.", 502);
  }
}
