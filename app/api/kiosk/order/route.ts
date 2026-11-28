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

import { NextResponse } from "next/server";
import { buildLines, computeTotals } from "@/lib/pricing";
import { getFeeSettings } from "@/lib/fees";
import { computeServiceFeeCents } from "@/lib/feePricing";
import {
  getServiceClient,
  supabaseConfigured,
} from "@/lib/supabase/server";
import { getSettings, getUnavailableIds } from "@/lib/admin";
import { getPricingMenuById } from "@/lib/menuDb";
import { sendOrderToFreshKds, type FreshKdsOrder } from "@/lib/freshkds";
import { earnPointsForPaidOrder } from "@/lib/points";
import { isKioskUnlocked } from "@/lib/kioskLock";
import { verifyCheckinRequest } from "@/lib/kioskCheckin";

export const dynamic = "force-dynamic";

/** Stamped on every kiosk order; prints on the ticket as NOTE:.
 *  (Not exported: Next.js route files may only export handlers and
 *  route config fields.) */
const KIOSK_NOTE = "KIOSK ORDER — PAY AT COUNTER";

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
  if (!settings.pickup_enabled) {
    return bad("Pickup ordering is currently off. Please order at the counter.", 400);
  }

  let lines;
  try {
    lines = buildLines(
      body.items as { id: string; qty: number }[],
      await getPricingMenuById()
    );
  } catch (err) {
    return bad(err instanceof Error ? err.message : "Invalid cart");
  }

  // Sold-out dishes (admin-marked) cannot be ordered.
  const unavailable = await getUnavailableIds();
  const soldOut = lines.find((l) => unavailable.has(l.id));
  if (soldOut) {
    return bad(`${soldOut.name} just sold out — please remove it from your order.`);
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
  const totals = computeTotals(lines, 0, tip_cents, 0, service_fee_cents);

  const supabase = getServiceClient();
  const baseRow = {
    user_id: kioskUser?.id ?? null,
    customer_name,
    customer_phone: kioskUser?.phone ?? null,
    items_json: lines,
    subtotal_cents: totals.subtotal_cents,
    discount_cents: 0,
    points_redeemed: 0,
    tax_cents: totals.tax_cents,
    delivery_fee_cents: 0,
    tip_cents: totals.tip_cents,
    total_cents: totals.total_cents,
    fulfillment: "pickup",
    delivery_address: null,
    scheduled_for: null,
    // See the header comment: 'test_paid' is the only no-real-payment
    // state the kitchen feed, the printer bridge and Fresh KDS all
    // accept; the note carries the human-readable truth.
    payment_status: "test_paid",
    kitchen_status: "accepted",
  };
  let { data: order, error } = await supabase
    .from("orders")
    .insert({
      ...baseRow,
      delivery_quote_id: null,
      delivery_markup_cents: 0,
      delivery_provider: null,
      service_fee_cents: totals.service_fee_cents,
      free_delivery: false,
      car_description: null,
      note: KIOSK_NOTE,
      sms_consent: false,
    })
    .select("*")
    .single();
  if (error && /sms_consent/i.test(error.message)) {
    // supabase/sms-consent-schema.sql not run yet — save without it.
    console.warn("[kiosk] sms_consent column missing — inserting without it.");
    ({ data: order, error } = await supabase
      .from("orders")
      .insert({
        ...baseRow,
        delivery_quote_id: null,
        delivery_markup_cents: 0,
        delivery_provider: null,
        service_fee_cents: totals.service_fee_cents,
        free_delivery: false,
        car_description: null,
        note: KIOSK_NOTE,
      })
      .select("*")
      .single());
  }
  if (error && /note/i.test(error.message)) {
    // supabase/order-note-schema.sql not run yet — save without the
    // note (the order itself must never fail because of it).
    console.warn("[kiosk] Note column missing — inserting without it.");
    ({ data: order, error } = await supabase
      .from("orders")
      .insert({
        ...baseRow,
        delivery_quote_id: null,
        delivery_markup_cents: 0,
        delivery_provider: null,
        service_fee_cents: totals.service_fee_cents,
        free_delivery: false,
        car_description: null,
      })
      .select("*")
      .single());
  }
  if (error && /(delivery_|service_fee|free_delivery|car_description)/i.test(error.message)) {
    // Stage 3 / service-fee columns not migrated yet — the base row
    // (all core columns) still saves with identical totals.
    console.warn("[kiosk] Optional columns missing — inserting the base row.");
    ({ data: order, error } = await supabase
      .from("orders")
      .insert(baseRow)
      .select("*")
      .single());
  }
  if (error || !order) {
    console.error("[kiosk] insert failed:", error);
    return bad("Could not place the order. Please ask at the counter.", 500);
  }
  const orderId = order.id as number;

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
  });
}
