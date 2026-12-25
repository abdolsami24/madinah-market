// POST /api/kiosk/pay-cancel { order_id } — the waiting screen's
// Cancel button (and its 120-second timeout) end a Square Terminal
// payment that never completed (2026-11-28). Device-lock gated like
// every kiosk route.
//
// Cancels the Terminal checkout at Square (best-effort — the device
// may already have dropped it at its own deadline) and clears the
// order so it never reaches the kitchen, printer or KDS. Only ever
// touches still-unpaid orders: a payment that already finalized is
// left exactly as it is. The customer's bag is untouched — cancel
// returns them to it with every item still in place.

import { NextResponse } from "next/server";
import { supabaseConfigured } from "@/lib/supabase/server";
import { isKioskUnlocked, kioskPayTokenOk } from "@/lib/kioskLock";
import {
  cancelTerminalCheckout,
  clearSquareOrder,
  finalizeSquareOrder,
  getSquareOrder,
  squareEnvConfigured,
} from "@/lib/square";

import { restoreGiftForOrder } from "@/lib/giftCard";
export const dynamic = "force-dynamic";

function bad(message: string, status = 400) {
  return NextResponse.json({ error: message }, { status });
}

export async function POST(req: Request) {
  if (!isKioskUnlocked(req)) {
    return bad("This kiosk is locked. Please ask at the counter.", 403);
  }
  if (!supabaseConfigured()) {
    return bad("Ordering is not configured yet (database).", 503);
  }
  let body: Record<string, unknown>;
  try {
    body = (await req.json()) as Record<string, unknown>;
  } catch {
    return bad("Invalid request body");
  }
  const orderId = Math.floor(Number(body.order_id));
  if (!orderId) return bad("order_id is required");
  // IDOR guard (re-audit 2026-12-24): the device lock is off, so the
  // per-order pay token issued by /api/kiosk/order is the credential.
  // A bare sequential order_id must never cancel someone's payment.
  if (!kioskPayTokenOk(orderId, String(body.pay_token ?? ""))) {
    return bad("That payment link is not valid.", 403);
  }

  let order;
  try {
    order = await getSquareOrder(orderId);
  } catch (err) {
    console.error("[kiosk] pay-cancel read failed:", err);
    return bad("Could not cancel the payment.", 500);
  }
  if (!order) return bad("Order not found.", 404);

  // Only kiosk orders may be cancelled here — never clear/restore an
  // arbitrary website/app order by id. (No square_checkout_id is
  // fine ONLY for a kiosk order: checkout creation may have failed
  // after the row was saved.)
  if (order.source !== "kiosk") {
    return bad("That order is not a kiosk order.", 403);
  }
  // A finalized order is never cancelled from the kiosk.
  if (order.payment_status !== "unpaid") {
    return NextResponse.json({ ok: true, already_paid: true });
  }
  if (order.square_checkout_id && !squareEnvConfigured()) {
    // A Terminal checkout exists but we cannot verify its state at
    // Square: keep the gift reservation and the order untouched.
    return NextResponse.json({ ok: true, pending: true });
  }
  if (order.square_checkout_id && squareEnvConfigured()) {
    try {
      const checkout = await cancelTerminalCheckout(order.square_checkout_id);
      if (checkout.status === "COMPLETED") {
        // Money was taken: finalize here instead of trusting a
        // webhook/poll that may never come after the timeout.
        const done = await finalizeSquareOrder(
          orderId,
          checkout.payment_ids[0] ?? null,
          checkout.amount_cents ?? null
        );
        return NextResponse.json(
          done
            ? { ok: true, already_paid: true }
            : { ok: true, pending: true }
        );
      }
      if (checkout.status !== "CANCELED" && checkout.status !== "FAILED")
        // Not final yet: keep gift reservation; webhook/poll settles.
        return NextResponse.json({ ok: true, pending: true });
    } catch (err) {
      // Unknown final state: do NOT restore gift or clear — payment
      // may have completed (double-spend) or still be live.
      console.warn("[kiosk] Square cancel failed:", err);
      return NextResponse.json({ ok: true, pending: true });
    }
  }
  await restoreGiftForOrder(orderId);
  await clearSquareOrder(orderId);
  return NextResponse.json({ ok: true });
}
