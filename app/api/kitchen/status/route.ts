// POST /api/kitchen/status  { order_id, status }
// KITCHEN ONLY. Requires a valid Supabase Auth access token.
//
// One-tap flow (2026-11-18): the board only ever posts two statuses —
// "completed" (the chef's single tap on the card header = food ready)
// and "cancelled". Paid orders arrive already "accepted" (auto-accept
// in markOrderPaid). The legacy step values stay ACCEPTED here so an
// old client or a database row mid-migration can never wedge the
// board, and the pickup-ready SMS rule (lib/kitchenStatus) fires the
// text exactly once, on the first transition into ready/completed.
//
// "cleared" (2026-11-26) is the kitchen screen's Clear-orders stamp:
// accepted here so the value flows through the same status machinery
// (the bulk action itself lives in POST /api/kitchen/clear). It has
// no side effects in this route — it is neither a ready/completed
// transition (no SMS) nor a cancellation (no points reversal).

import { NextResponse } from "next/server";
import { getServiceClient, supabaseConfigured, verifyKitchenUser } from "@/lib/supabase/server";
import { reversePointsForCancelledOrder } from "@/lib/points";
import { smsPickupReady } from "@/lib/sms";
import { isAllowedKitchenTransition, shouldSendReadySms } from "@/lib/kitchenStatus";
import { logAudit } from "@/lib/audit";

export const dynamic = "force-dynamic";

const ALLOWED = ["new", "accepted", "preparing", "ready", "completed", "cancelled", "cleared"];

export async function POST(req: Request) {
  if (!supabaseConfigured()) {
    return NextResponse.json({ error: "Database is not configured." }, { status: 503 });
  }
  const user = await verifyKitchenUser(req);
  if (!user) {
    return NextResponse.json({ error: "Kitchen login required." }, { status: 401 });
  }
  let orderId = 0;
  let status = "";
  try {
    const body = (await req.json()) as { order_id?: number; status?: string };
    orderId = Math.floor(Number(body.order_id));
    status = String(body.status ?? "");
  } catch {
    /* handled below */
  }
  if (!orderId || !ALLOWED.includes(status)) {
    return NextResponse.json({ error: "Bad order_id or status." }, { status: 400 });
  }
  const supabase = getServiceClient();
  // Read the current state first: the ready-SMS rule needs the PREVIOUS
  // status to guarantee the text goes out exactly once.
  const { data: prev } = await supabase
    .from("orders")
    .select("id, customer_phone, fulfillment, kitchen_status, payment_status, scheduled_for, sms_consent, monthly_key, monthly_number")
    .eq("id", orderId)
    .maybeSingle();
  if (!prev) {
    return NextResponse.json({ error: "Order not found." }, { status: 404 });
  }
  // The kitchen feed is paid-only, so this route is too: completing
  // or cancelling an UNPAID order from the kitchen would text a
  // customer who never paid (and reverse points never earned).
  if (prev.payment_status !== "paid" && prev.payment_status !== "test_paid") {
    return NextResponse.json(
      { error: "This order has not been paid." },
      { status: 409 }
    );
  }
  // Terminal states stay terminal and 'ready' may only finish (see
  // isAllowedKitchenTransition): completed -> accepted -> completed
  // would re-text "READY" on every cycle.
  if (!isAllowedKitchenTransition(prev.kitchen_status, status)) {
    return NextResponse.json(
      { error: "This order is already closed." },
      { status: 409 }
    );
  }
  // Never clear a future scheduled order: 'cleared' is terminal, so
  // it would vanish from the board before its pickup day and never
  // auto-complete or text.
  if (
    status === "completed" &&
    prev.scheduled_for &&
    new Date(prev.scheduled_for).getTime() > Date.now() + 30 * 60 * 1000
  ) {
    return NextResponse.json(
      { error: "This order is scheduled for later — it cannot be completed yet." },
      { status: 409 }
    );
  }
  if (
    status === "cleared" &&
    prev.scheduled_for &&
    new Date(prev.scheduled_for).getTime() > Date.now()
  ) {
    return NextResponse.json(
      { error: "This order is scheduled for later — it cannot be cleared yet." },
      { status: 409 }
    );
  }
  // Conditional flip on the status we read: a concurrent tap /
  // auto-ready sweep wins once, so the ready SMS and points reversal
  // below can never fire twice for the same transition.
  const { data: updated, error } = await supabase
    .from("orders")
    .update({ kitchen_status: status })
    .eq("id", orderId)
    .eq("kitchen_status", prev.kitchen_status)
    .select("id")
    .maybeSingle();
  if (error) {
    console.error("[kitchen/status] update failed:", error);
    return NextResponse.json({ error: "Could not update the order." }, { status: 500 });
  }
  if (!updated) {
    // Lost the race (or already in that status): no side effects.
    return NextResponse.json({ ok: true, already: true });
  }
  // SMS: the one-tap completion of a pickup order texts the customer
  // "your order is READY" — exactly once per order (best-effort; no-op
  // until Twilio is configured).
  if (
    prev &&
    shouldSendReadySms(prev.kitchen_status, status, prev.fulfillment)
  ) {
    try {
      await smsPickupReady(prev);
    } catch (err) {
      console.error("[kitchen/status] ready SMS failed:", err);
    }
  }
  // Loyalty: a cancelled order refunds its redeemed points and reverses
  // its earned points (best-effort, idempotent).
  if (status === "cancelled") {
    try {
      await reversePointsForCancelledOrder(orderId);
    } catch (err) {
      console.error("[kitchen/status] points reversal failed:", err);
    }
  }
  // Same audit trail as the admin panel's status changes (best-effort).
  await logAudit(user.email ?? user.id, "order.set_status", {
    order_id: orderId,
    status,
    via: "kitchen",
  });
  return NextResponse.json({ ok: true });
}
