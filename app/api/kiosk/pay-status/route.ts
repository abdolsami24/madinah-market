// GET /api/kiosk/pay-status?order=<id> — the kiosk waiting screen's
// poll while a Square Terminal payment is in flight (2026-11-28).
// Device-lock gated exactly like the order route: only the store's
// unlocked tablet may ask.
//
// Answers { pay_status: "awaiting" | "paid" | "cancelled" }:
//   - the order row already says paid/test_paid → "paid" (the
//     webhook usually lands first);
//   - the order was cleared/cancelled → "cancelled";
//   - otherwise, if the order carries a Square checkout id, ask
//     Square directly — this is the webhook-late safety net: a
//     COMPLETED checkout finalizes the order here (the same
//     idempotent finalizeSquareOrder the webhook runs), and a
//     CANCELED/FAILED one clears it.

import { NextResponse } from "next/server";
import { supabaseConfigured } from "@/lib/supabase/server";
import { isKioskUnlocked, kioskPayTokenOk } from "@/lib/kioskLock";
import { formatMonthlyOrderNumber } from "@/lib/orderNumber";
import {
  clearSquareOrder,
  finalizeSquareOrder,
  getSquareOrder,
  getTerminalCheckout,
  squareEnvConfigured,
} from "@/lib/square";

import { restoreGiftForOrder } from "@/lib/giftCard";
export const dynamic = "force-dynamic";

function bad(message: string, status = 400) {
  return NextResponse.json({ error: message }, { status });
}

export async function GET(req: Request) {
  if (!isKioskUnlocked(req)) {
    return bad("This kiosk is locked. Please ask at the counter.", 403);
  }
  if (!supabaseConfigured()) {
    return bad("Ordering is not configured yet (database).", 503);
  }
  const orderId = Math.floor(
    Number(new URL(req.url).searchParams.get("order"))
  );
  if (!orderId) return bad("order is required");
  // Same per-order token as pay-cancel (re-audit 2026-12-24): polling
  // can finalize/clear an order, so a bare id is not enough.
  if (
    !kioskPayTokenOk(orderId, new URL(req.url).searchParams.get("token"))
  ) {
    return bad("That payment link is not valid.", 403);
  }

  let order;
  try {
    order = await getSquareOrder(orderId);
  } catch (err) {
    console.error("[kiosk] pay-status read failed:", err);
    return bad("Could not check the payment.", 500);
  }
  if (!order) return bad("Order not found.", 404);

  if (order.payment_status === "paid" || order.payment_status === "test_paid") {
    return NextResponse.json({
      pay_status: "paid",
      order_id: orderId,
      monthly_key: order.monthly_key ?? null,
      monthly_number: order.monthly_number ?? null,
      display_number: formatMonthlyOrderNumber(order),
    });
  }
  const cleared =
    order.kitchen_status === "cleared" ||
    order.kitchen_status === "cancelled";

  // Ask Square before believing "cleared" (webhook-late safety net):
  // a timeout/cancel can clear the row a moment before Square
  // reports COMPLETED, and the money WAS taken — that order must
  // finalize, never read as cancelled.
  if (order.square_checkout_id && squareEnvConfigured()) {
    try {
      const checkout = await getTerminalCheckout(order.square_checkout_id);
      if (checkout.status === "COMPLETED") {
        const done = await finalizeSquareOrder(
          orderId,
          checkout.payment_ids[0] ?? null,
          checkout.amount_cents ?? null
        );
        // Re-read so the kiosk done screen shows the monthly number
        // markOrderPaid just assigned — and only say "paid" when the
        // order really flipped. A failed finalize keeps polling
        // (the webhook retry is the other safety net).
        const fresh = await getSquareOrder(orderId).catch(() => null);
        if (
          !done ||
          (fresh &&
            fresh.payment_status !== "paid" &&
            fresh.payment_status !== "test_paid")
        ) {
          return NextResponse.json({
            pay_status: "awaiting",
            order_id: orderId,
          });
        }
        return NextResponse.json({
          pay_status: "paid",
          order_id: orderId,
          monthly_key: fresh?.monthly_key ?? null,
          monthly_number: fresh?.monthly_number ?? null,
          display_number: formatMonthlyOrderNumber(
            fresh ?? { id: orderId }
          ),
        });
      }
      if (
        checkout.status === "CANCELED" ||
        checkout.status === "FAILED"
      ) {
        await restoreGiftForOrder(orderId);
        await clearSquareOrder(orderId);
        return NextResponse.json({
          pay_status: "cancelled",
          order_id: orderId,
        });
      }
      if (cleared) {
        return NextResponse.json({
          pay_status: "cancelled",
          order_id: orderId,
        });
      }
    } catch (err) {
      // Square unreachable for this poll — the webhook may still
      // land; the kiosk keeps waiting until its own countdown ends.
      console.warn("[kiosk] pay-status Square check failed:", err);
      if (cleared) {
        return NextResponse.json({
          pay_status: "cancelled",
          order_id: orderId,
        });
      }
    }
  } else if (cleared) {
    return NextResponse.json({ pay_status: "cancelled", order_id: orderId });
  }
  return NextResponse.json({ pay_status: "awaiting", order_id: orderId });
}
