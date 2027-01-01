// POST /api/kiosk/order
// Body: { items: [{id, qty, options?: [{group, name}]}], customer_name?,
//         tip_cents? }
// Optional header: Authorization: Bearer <kiosk check-in token> when
// the customer used kiosk check-in (phone number only — the token is
// issued by /api/kiosk/checkin, see lib/kioskCheckin.ts).
//
// Kiosk mode (2026-11-28): a self-order placed on the counter iPad.
// Pay-at-counter, pickup only — no delivery, and NOTHING here can
// dispatch Shipday/DoorDash (fulfillment is hard-coded to 'pickup'
// server-side). Guest orders carry no account, no phone and earn no
// points, exactly as before; a CHECKED-IN order (valid Bearer token)
// is saved under the customer's account with their verified phone
// and earns loyalty points through the same earn step markOrderPaid
// uses. A present-but-invalid token is a 401 — a checked-in order is
// never silently downgraded to a guest order.
//
// The order is built with the exact same trusted pipeline as a web
// checkout: buildLines() re-prices everything from the server menu
// (browser prices are never trusted), the admin Service Fee is applied
// via lib/feePricing, and computeTotals() produces the same totals as
// a pickup order on the site (8% tax on the food subtotal, no delivery
// fee). The optional tip is chosen on the bag screen (preset $ buttons
// or a custom keypad amount), validated below, and stored on the row
// in tip_cents — the same column web orders use, so the printed
// ticket and the Fresh KDS payload show it exactly like a web tip.
//
// PAYMENT STATE — read this before "fixing" it: payment_status has a
// database CHECK constraint allowing only 'unpaid' | 'paid' |
// 'test_paid', and the whole kitchen pipeline keys on it:
//   * the kitchen feed presents paid/test_paid orders as Accepted and
//     only those get the one-tap Ready flow;
//   * the printer bridge (lib/printer.ts bridgeJobs) only ever prints
//     paid/test_paid orders — an 'unpaid' order can never print, not
//     even via the reprint queue;
//   * Fresh KDS sends ride the same paid transition on the web.
// A kiosk order takes no money (the customer pays cash/card at the
// counter), so it is recorded as 'test_paid' — this codebase's
// "no real payment was taken" state, shown as a TEST order in Admin —
// AND stamped in the order note, which prints on the ticket and shows
// in the kitchen/admin detail: "KIOSK ORDER — PAY AT COUNTER".
// kitchen_status starts at 'accepted', mirroring markOrderPaid's
// auto-accept, so the order lands on the board ready to work.
//
// SIDE EFFECTS on placement (each independent, all fail-soft — a
// failure in one never blocks the others or the customer's
// confirmation):
//   1. Kitchen feed: automatic — the row itself (today, test_paid,
//      accepted, not cleared) is exactly what /api/kitchen/orders
//      returns and the board works.
//   2. Fresh KDS: sendOrderToFreshKds() — the same function
//      markOrderPaid calls for paid web orders; it never throws and
//      records its own result on the order.
//   3. Star printer: automatic — the bridge's next poll picks the
//      order up through composeJobs/orderTicketJob (standard
//      buildTicketText ticket), honoring the printer ON/OFF switch
//      and the copies setting, exactly like a web order's first print.
// Deliberately NOT fired: the owner notification email and customer
// SMS (markOrderPaid's other effects) — the owner does not need an
// email for an order placed three feet from the till, and kiosk
// orders save sms_consent=false. Loyalty points are the one
// exception: for a checked-in order they ARE awarded after insert,
// via earnPointsForPaidOrder with the same arguments markOrderPaid
// passes (the saved row's id, user_id and total_cents) — idempotent
// on (order_id, 'earn'), so it can never double-award.
//
// SQUARE CARD PATH (2026-11-28): when Square is fully configured
// (lib/square — access token + location + a paired Terminal), the
// kiosk is CARD ONLY and this route takes a different road after
// pricing: the order is saved as 'unpaid' + kitchen_status 'new' —
// web checkout's exact pre-payment state, which the printer bridge
// never prints (it only takes paid / test_paid), the kitchen board
// never chimes for or works (its in-progress flow is paid-only), and
// the feed shows only as a passive UNPAID card, like an unfinished
// web checkout — then a Square Terminal Checkout is created for the
// total and the route answers pay_status 'awaiting'. NOTHING fires
// at insert on this path: no Fresh KDS, no points. The order
// becomes real only when Square reports COMPLETED and
// finalizeSquareOrder runs markOrderPaid — via the webhook, or the
// kiosk's own polling of /api/kiosk/pay-status. If the checkout
// cannot even be created, the just-saved order is cleared so it
// never surfaces and the customer is told to order at the counter.
// Until Square is configured, NONE of this exists and the
// pay-at-counter flow above runs byte-for-byte as before.

import { asapOrderingProblem } from "@/lib/hours";
import { NextResponse } from "next/server";
import { buildLines, computeTotals } from "@/lib/pricing";
import { soldOutOptionDishId } from "@/lib/menuOptions";
import { getFeeSettings } from "@/lib/fees";
import { computeServiceFeeCents } from "@/lib/feePricing";
import {
  getServiceClient,
  supabaseConfigured,
} from "@/lib/supabase/server";
import { getSettings, getUnavailableIds, getHoursConfig } from "@/lib/admin";
import { getPricingMenuById } from "@/lib/menuDb";
import { sendOrderToFreshKds, type FreshKdsOrder } from "@/lib/freshkds";
import { earnPointsForPaidOrder } from "@/lib/points";
import { isKioskUnlocked, kioskPayToken } from "@/lib/kioskLock";
import { formatMonthlyOrderNumber } from "@/lib/orderNumber";
import { checkGiftBalance, redeemGiftForOrder, restoreGiftForOrder, normalizeCode } from "@/lib/giftCard";
import { markOrderPaid } from "@/lib/orders";
import { applyFreeSodaPromo, hasFreeSoda, promoEligibleSubtotalCents, WELCOME_SODA_ID, WELCOME_SODA_NAME } from "@/lib/promo";
import { normalizeCouponCode, validateWeekend5, weekend5AlreadyUsed, weekend5Line } from "@/lib/coupon";
import { markPaidWithWelcome } from "@/lib/welcomeSoda";
import { verifyCheckinRequest } from "@/lib/kioskCheckin";
import {
  cancelTerminalCheckout,
  clearSquareOrder,
  createTerminalCheckout,
  finalizeSquareOrder,
  getSquareRuntime,
  squareEnvConfigured,
  type SquareCheckout,
} from "@/lib/square";
import { getProfile } from "@/lib/profiles";

export const dynamic = "force-dynamic";

/** Stamped on every kiosk order; prints on the ticket as NOTE:.
 *  (Not exported: Next.js route files may only export handlers and
 *  route config fields.) */
const KIOSK_NOTE = "KIOSK ORDER — PAY AT COUNTER";

/** Note for card-path orders: the money is collected by Square on
 *  the Terminal before the kitchen ever sees the order, so there is
 *  nothing to collect at the counter. */
const KIOSK_CARD_NOTE = "KIOSK ORDER";

function bad(message: string, status = 400) {
  return NextResponse.json({ error: message }, { status });
}

export async function POST(req: Request) {
  // Device lock: only the store's own unlocked tablet may place a
  // kiosk order — a locked browser never gets past this line.
  if (!isKioskUnlocked(req)) {
    return bad("This kiosk is locked. Please ask at the counter.", 403);
  }
  if (!supabaseConfigured()) {
    return bad(
      "Ordering is not configured yet (database). Please ask at the counter.",
      503
    );
  }

  // Optional check-in: when the browser sends a kiosk check-in token
  // the order belongs to that customer. No header → guest, unchanged.
  // A header that does not verify (bad signature or the token's 15
  // minutes ran out) → 401, never a silent downgrade.
  let kioskUser: { id: string; phone: string } | null = null;
  if (req.headers.get("authorization")) {
    const claims = verifyCheckinRequest(req);
    if (!claims) {
      return bad(
        "Your check-in session expired — please check in again or continue as a guest.",
        401
      );
    }
    // Customer accounts only (audit 2026-12-25): a token minted
    // before a role change must not attach orders/points to a
    // staff or kitchen account. Guest ordering is unaffected.
    const profile = await getProfile(claims.user_id);
    if (!profile || profile.role !== "customer") {
      return bad(
        "Your check-in session expired — please check in again or continue as a guest.",
        401
      );
    }
    kioskUser = { id: claims.user_id, phone: claims.phone };
  }

  let body: Record<string, unknown>;
  try {
    body = (await req.json()) as Record<string, unknown>;
  } catch {
    return bad("Invalid request body");
  }

  // Optional name for the order ("order for Sam"); blank is fine.
  const givenName = String(body.customer_name ?? "").trim().slice(0, 80);
  const customer_name = givenName || "Kiosk";

  // Optional tip from the bag screen. When present it must be a whole
  // number of cents between $0 and $1,000 — anything else is a bad
  // request, never a silently-guessed amount.
  let tip_cents = 0;
  if (body.tip_cents !== undefined && body.tip_cents !== null) {
    if (
      typeof body.tip_cents !== "number" ||
      !Number.isInteger(body.tip_cents) ||
      body.tip_cents < 0 ||
      body.tip_cents > 100_000
    ) {
      return bad("Invalid tip amount.");
    }
    tip_cents = body.tip_cents;
  }

  // Admin switches: the whole system, or pickup, may be off.
  const settings = await getSettings();
  if (!settings.ordering_enabled) {
    return bad(
      "Ordering is currently closed. Please order at the counter.",
      403
    );
  }
  // Admin-editable hours, same as web/app checkout — the kiosk
  // must not keep enforcing the built-in defaults after Sami
  // changes them in Admin (it would sell after an earlier close,
  // or refuse orders inside a later one).
  const closedKiosk = asapOrderingProblem(
    "pickup",
    new Date(),
    await getHoursConfig()
  );
  if (closedKiosk) return bad(closedKiosk + " Please order at the counter.", 403);
  if (!settings.pickup_enabled) {
    return bad("Pickup ordering is currently off. Please order at the counter.", 400);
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
    return bad(`${soldOut.name} just sold out — please remove it from your order.`);
  }
  // Free-soda promo (stacking): kiosk is pickup, every $50 server adds 2 free $0 ($100 = 4…).
  lines = applyFreeSodaPromo(
    lines,
    "pickup",
    !!pricingMenu["can-soda"] && !unavailable.has("can-soda")
  );
  // Coupon WEEKEND5: kiosk is pickup; one use per phone, so the
  // customer must check in with their phone number first.
  let coupon_discount_cents = 0;
  const couponCode = normalizeCouponCode(body.coupon_code);
  if (couponCode) {
    if (!kioskUser?.phone) {
      return bad("Check in with your phone number first to use coupon WEEKEND5, or ask at the counter.");
    }
    const check = validateWeekend5({
      code: couponCode,
      fulfillment: "pickup",
      eligible_subtotal_cents: promoEligibleSubtotalCents(lines),
    });
    if (!check.ok) return bad(check.error);
    try {
      if (await weekend5AlreadyUsed(getServiceClient() as never, kioskUser.phone)) {
        return bad("Coupon WEEKEND5 was already used with this phone number.");
      }
    } catch (err) {
      console.error("[kiosk] coupon check failed:", err);
      return bad("Coupon could not be checked. Please ask at the counter.", 500);
    }
    coupon_discount_cents = check.discount_cents;
    lines = [...lines, weekend5Line(coupon_discount_cents)];
  }

  const subtotal = lines.reduce((s, l) => s + l.line_total_cents, 0);

  // Service Fee (all orders) — fail-soft OFF, exactly as at checkout.
  const feeSettings = await getFeeSettings();
  const service_fee_cents = computeServiceFeeCents(
    subtotal,
    feeSettings.service_fee
  );

  // Pickup totals: no delivery fee, no discount; the tip is the one
  // validated above. computeTotals echoes it back as totals.tip_cents.
  const totals = computeTotals(lines, 0, tip_cents, coupon_discount_cents, service_fee_cents);
  const giftCode = normalizeCode(body.gift_card_code);
  let giftBalance = 0;
  if (giftCode) {
    const bal = await checkGiftBalance(giftCode);
    if (!bal || bal.status !== "active" || bal.balance_cents <= 0)
      return bad("Gift card code is not valid or has no balance. Please ask at the counter.");
    giftBalance = bal.balance_cents;
  }

  const supabase = getServiceClient();

  // The staged column-fallback insert, shared by both payment paths:
  // try the full row, then drop columns whose migration has not run
  // yet (sms_consent → note → the Stage-3 / service-fee / Square
  // extras), and finally save the core row alone — an order must
  // never fail to save because an optional column is missing, and
  // the totals are identical at every stage.
  const dropKeys = (
    row: Record<string, unknown>,
    keys: string[]
  ): Record<string, unknown> => {
    const out = { ...row };
    for (const k of keys) delete out[k];
    return out;
  };
  const insertOrder = async (
    core: Record<string, unknown>,
    extras: Record<string, unknown>
  ) => {
    const full = { ...core, ...extras };
    let { data: order, error } = await supabase
      .from("orders")
      .insert(full)
      .select("*")
      .single();
    if (error && /source/i.test(error.message)) {
      // supabase/order-source-schema.sql not run yet — save without it.
      console.warn("[kiosk] source column missing — inserting without it.");
      ({ data: order, error } = await supabase
        .from("orders")
        .insert(dropKeys(full, ["source"]))
        .select("*")
        .single());
    }
    if (error && /sms_consent/i.test(error.message)) {
      // supabase/sms-consent-schema.sql not run yet — save without it.
      console.warn("[kiosk] sms_consent column missing — inserting without it.");
      ({ data: order, error } = await supabase
        .from("orders")
        .insert(dropKeys(full, ["sms_consent"]))
        .select("*")
        .single());
    }
    if (error && /note/i.test(error.message)) {
      // supabase/order-note-schema.sql not run yet — save without the
      // note (the order itself must never fail because of it).
      console.warn("[kiosk] Note column missing — inserting without it.");
      ({ data: order, error } = await supabase
        .from("orders")
        .insert(dropKeys(full, ["sms_consent", "note"]))
        .select("*")
        .single());
    }
    if (
      error &&
      /(delivery_|service_fee|free_delivery|car_description|square_)/i.test(
        error.message
      )
    ) {
      // Stage 3 / service-fee / Square columns not migrated yet — the
      // core row (all original columns) still saves with identical
      // totals.
      console.warn("[kiosk] Optional columns missing — inserting the base row.");
      ({ data: order, error } = await supabase
        .from("orders")
        .insert(core)
        .select("*")
        .single());
    }
    return { order, error };
  };

  const coreFields = {
    user_id: kioskUser?.id ?? null,
    customer_name,
    customer_phone: kioskUser?.phone ?? null,
    items_json: lines,
    subtotal_cents: totals.subtotal_cents,
    discount_cents: totals.discount_cents,
    points_redeemed: 0,
    tax_cents: totals.tax_cents,
    delivery_fee_cents: 0,
    tip_cents: totals.tip_cents,
    total_cents: totals.total_cents,
    fulfillment: "pickup",
    delivery_address: null,
    scheduled_for: null,
  };
  const stageExtras = {
    delivery_quote_id: null,
    delivery_markup_cents: 0,
    delivery_provider: null,
    service_fee_cents: totals.service_fee_cents,
    free_delivery: false,
    car_description: null,
    sms_consent: false,
    source: "kiosk",
  };

  // ---- Square card path (only when fully configured) ----------------
  const square = await getSquareRuntime();
  // Fail closed (audit 2026-12-25): Square credentials are set in
  // production and the kiosk is card-only, so a missing/unreadable
  // paired-device id must NEVER silently downgrade to the free
  // pay-at-counter test_paid path below (kitchen + printer +
  // points with no payment). That path remains only for a deploy
  // with no Square env at all (pre-Square / development).
  if (
    (squareEnvConfigured() || process.env.NODE_ENV === "production") &&
    !(square.configured && square.deviceId)
  ) {
    return bad(
      "Card payment isn't working right now — please order at the counter.",
      503
    );
  }
  if (giftCode && !(square.configured && square.deviceId))
    return bad("Gift cards need card payment — please ask at the counter to use your gift card.");
  if (square.configured && square.deviceId) {
    const { order, error } = await insertOrder(
      {
        ...coreFields,
        // Web checkout's pre-payment state — see the header comment.
        payment_status: "unpaid",
        kitchen_status: "new",
      },
      {
        ...stageExtras,
        note: KIOSK_CARD_NOTE,
        square_checkout_id: null,
        square_payment_id: null,
      }
    );
    if (error || !order) {
      console.error("[kiosk] card-path insert failed:", error);
      return bad("Could not place the order. Please ask at the counter.", 500);
    }
    const orderId = order.id as number;
    let gift_cents = 0;
    if (giftCode) {
      const want = giftBalance >= totals.total_cents ? totals.total_cents : giftBalance;
      try { gift_cents = await redeemGiftForOrder(giftCode, want, orderId); }
      catch {
        // Never leave the just-saved unpaid order (or a possible gift
        // reservation on it) behind for a retry to trip over.
        await restoreGiftForOrder(orderId);
        await clearSquareOrder(orderId);
        return bad("Gift card could not be applied. Please ask at the counter.");
      }
      if (gift_cents <= 0) {
        await restoreGiftForOrder(orderId);
        await clearSquareOrder(orderId);
        return bad("Gift card code is not valid or has no balance.");
      }
    }
    const due_cents = totals.total_cents - gift_cents;
    if (gift_cents > 0 && due_cents === 0) {
      let paid;
      try {
        paid = await markOrderPaid(orderId, "paid");
      } catch (err) {
        // If the paid flip landed before the failure, the order IS
        // paid — never restore the gift reservation (double-spend)
        // or tell the customer to re-order at the counter. Same
        // re-read guard as web/app checkout.
        const { data: fresh } = await supabase
          .from("orders")
          .select("*")
          .eq("id", orderId)
          .maybeSingle();
        if (
          fresh?.payment_status === "paid" ||
          fresh?.payment_status === "test_paid"
        ) {
          return NextResponse.json({ ok: true, order_id: orderId, total_cents: totals.total_cents,
            gift_card_cents: gift_cents, free_soda: hasFreeSoda(lines), pay_status: "paid",
            monthly_key: fresh.monthly_key ?? null, monthly_number: fresh.monthly_number ?? null,
            display_number: formatMonthlyOrderNumber({ id: orderId, monthly_key: fresh.monthly_key, monthly_number: fresh.monthly_number }) });
        }
        // Never strand the gift reservation on a failed flip.
        console.error("[kiosk] gift-paid finalize failed:", err);
        await restoreGiftForOrder(orderId);
        await clearSquareOrder(orderId);
        return bad("Gift card payment could not be completed. Please ask at the counter.", 502);
      }
      return NextResponse.json({ ok: true, order_id: orderId, total_cents: totals.total_cents,
        gift_card_cents: gift_cents, free_soda: hasFreeSoda(lines), pay_status: "paid",
        monthly_key: paid.order.monthly_key ?? null, monthly_number: paid.order.monthly_number ?? null,
        display_number: formatMonthlyOrderNumber(paid.order) });
    }
    let checkout: SquareCheckout;
    try {
      checkout = await createTerminalCheckout({
        orderId,
        totalCents: due_cents,
        tipCents: Math.min(totals.tip_cents, due_cents),
        deviceId: square.deviceId,
      });
    } catch (err) {
      // The Terminal could not be handed the payment at all — park
      // the order so it never surfaces, and send the customer to the
      // counter (staff take the order on Square POS, as today).
      console.error("[kiosk] Square checkout create failed:", err);
      await restoreGiftForOrder(orderId);
      await clearSquareOrder(orderId);
      return NextResponse.json(
        {
          error:
            "Card payment isn't working right now — please order at the counter.",
          pay_failed: true,
        },
        { status: 502 }
      );
    }
    // Link the checkout to the order. This link is load-bearing, not
    // best-effort (final audit 2026-12-25): pay-status/pay-cancel find
    // the checkout through it, so an unlinked live checkout could be
    // "cancelled" kiosk-side (gift restored, order cleared) while the
    // Terminal still took the card — after which finalize refuses the
    // amount mismatch and the paid order never surfaces. Retry once;
    // if the link still cannot be stored, cancel the checkout at
    // Square before answering, and only restore/clear when Square
    // confirms it is dead. A COMPLETED checkout finalizes instead;
    // an unknown/pending state leaves order + gift reservation for
    // the webhook (reference_id fallback) to settle.
    let { error: linkErr } = await supabase
      .from("orders")
      .update({ square_checkout_id: checkout.id })
      .eq("id", orderId);
    if (linkErr) {
      ({ error: linkErr } = await supabase
        .from("orders")
        .update({ square_checkout_id: checkout.id })
        .eq("id", orderId));
    }
    if (linkErr) {
      console.error("[kiosk] square_checkout_id not stored:", linkErr.message);
      let settled: SquareCheckout | null = null;
      try {
        settled = await cancelTerminalCheckout(checkout.id);
      } catch (err) {
        console.error("[kiosk] unlinked checkout cancel failed:", err);
      }
      if (settled?.status === "COMPLETED") {
        const done = await finalizeSquareOrder(
          orderId,
          settled.payment_ids[0] ?? null,
          settled.amount_cents ?? null
        );
        if (done) {
          return NextResponse.json({
            ok: true,
            order_id: orderId,
            total_cents: totals.total_cents,
            gift_card_cents: gift_cents,
            free_soda: hasFreeSoda(lines),
            pay_status: "paid",
            monthly_key: null,
            monthly_number: null,
            display_number: formatMonthlyOrderNumber({ id: orderId }),
          });
        }
      } else if (
        settled?.status === "CANCELED" ||
        settled?.status === "FAILED"
      ) {
        await restoreGiftForOrder(orderId);
        await clearSquareOrder(orderId);
      }
      return NextResponse.json(
        {
          error:
            "Card payment isn't working right now — please order at the counter.",
          pay_failed: true,
        },
        { status: 502 }
      );
    }
    return NextResponse.json({
      ok: true,
      order_id: orderId,
      total_cents: totals.total_cents, gift_card_cents: gift_cents, due_cents, free_soda: hasFreeSoda(lines),
      pay_status: "awaiting",
      // Per-order token the waiting screen must present to
      // pay-status / pay-cancel (see lib/kioskLock).
      pay_token: kioskPayToken(orderId),
      checkout_id: checkout.id,
      // Monthly number is assigned when the card payment lands
      // (pay-status returns it); display falls back until then.
      monthly_key: null,
      monthly_number: null,
      display_number: formatMonthlyOrderNumber({ id: orderId }),
    });
  }

  // ---- Pay-at-counter path ------------------------------------------
  // Insert UNPAID first, then flip to test_paid atomically with the
  // welcome-soda claim (markPaidWithWelcome, same RPC as web/app):
  // inserting already-test_paid let the printer bridge / kitchen
  // feed read (and print) the order in the window before the
  // welcome line was appended. See the header comment: 'test_paid'
  // is the only no-real-payment state the kitchen feed, printer
  // bridge and Fresh KDS all accept; the note carries the truth.
  const baseRow = {
    ...coreFields,
    payment_status: "unpaid",
    kitchen_status: "new",
  };
  const { order, error } = await insertOrder(baseRow, {
    ...stageExtras,
    note: KIOSK_NOTE,
  });
  if (error || !order) {
    console.error("[kiosk] insert failed:", error);
    return bad("Could not place the order. Please ask at the counter.", 500);
  }
  const orderId = order.id as number;

  const rpcFlip = await markPaidWithWelcome<{
    items_json?: typeof lines;
  }>(orderId, "test_paid");
  if (rpcFlip?.flipped) {
    if (rpcFlip.welcome) {
      lines = [
        ...lines,
        {
          id: WELCOME_SODA_ID,
          name: WELCOME_SODA_NAME,
          qty: 1,
          unit_price_cents: 0,
          line_total_cents: 0,
        },
      ];
      (order as { items_json?: unknown }).items_json = lines;
    }
    await supabase
      .from("orders")
      .update({ kitchen_status: "accepted" })
      .eq("id", orderId)
      .eq("kitchen_status", "new");
    (order as { kitchen_status?: string }).kitchen_status = "accepted";
    (order as { payment_status?: string }).payment_status = "test_paid";
  } else {
    // RPC unavailable (welcome SQL not run yet) or a lost race:
    // re-read before falling back — if the flip actually landed,
    // the order is placed and must not be duplicated at the
    // counter. Otherwise plain flip (no welcome line, exactly as
    // the pre-SQL claim path behaved).
    const { data: fresh } = await supabase
      .from("orders")
      .select("payment_status, items_json")
      .eq("id", orderId)
      .maybeSingle();
    if (
      fresh?.payment_status === "paid" ||
      fresh?.payment_status === "test_paid"
    ) {
      if (Array.isArray(fresh.items_json)) {
        lines = fresh.items_json as typeof lines;
        (order as { items_json?: unknown }).items_json = lines;
      }
      await supabase
        .from("orders")
        .update({ kitchen_status: "accepted" })
        .eq("id", orderId)
        .eq("kitchen_status", "new");
      (order as { kitchen_status?: string }).kitchen_status = "accepted";
      (order as { payment_status?: string }).payment_status =
        fresh.payment_status;
    } else {
      const { data: flipped, error: flipErr } = await supabase
        .from("orders")
        .update({ payment_status: "test_paid", kitchen_status: "accepted" })
        .eq("id", orderId)
        .eq("payment_status", "unpaid")
        .select("id")
        .maybeSingle();
      if (flipErr || !flipped) {
        console.error("[kiosk] pay-at-counter flip failed:", flipErr);
        await clearSquareOrder(orderId);
        return bad("Could not place the order. Please ask at the counter.", 500);
      }
      (order as { kitchen_status?: string }).kitchen_status = "accepted";
      (order as { payment_status?: string }).payment_status = "test_paid";
    }
  }

  // Fresh KDS screens (best-effort; complete no-op until configured,
  // and the function itself never throws). The kitchen feed and the
  // Star-printer ticket need no call here — both flow from the saved
  // row through the existing feeds (see the header comment).
  try {
    await sendOrderToFreshKds(order as FreshKdsOrder);
  } catch (err) {
    console.error("[kiosk] Fresh KDS send failed:", err);
  }

  // Loyalty (checked-in orders only): the SAME earn step markOrderPaid
  // runs for paid web orders — same function, same arguments (the
  // saved order's id, user_id and total), same best-effort handling:
  // a failure is logged, never surfaced to the customer, and the
  // (order_id, 'earn') unique index makes any re-run a no-op.
  if (kioskUser) {
    try {
      await earnPointsForPaidOrder({
        id: orderId,
        user_id: kioskUser.id,
        total_cents: totals.total_cents,
      });
    } catch (err) {
      console.error("[kiosk] loyalty earn failed:", err);
    }
  }

  return NextResponse.json({
    ok: true,
    order_id: orderId,
    total_cents: totals.total_cents,
    free_soda: hasFreeSoda(lines),
    // Pay-at-counter orders are test_paid, so they never get a
    // monthly number; display falls back to the internal id.
    monthly_key: null,
    monthly_number: null,
    display_number: formatMonthlyOrderNumber({ id: orderId }),
  });
}
