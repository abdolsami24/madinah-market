// POST /api/app/confirm { order_id, payment_intent_id }
// After PaymentSheet succeeds, the app calls this; server verifies with
// Stripe that the intent really succeeded, belongs to this order and
// matches the order total, then markOrderPaid (idempotent — same path
// as the webhook, which also handles payment_intent.succeeded).
import { NextResponse } from "next/server";
import { getStripe, stripeConfigured } from "@/lib/stripe";
import { getOrder, markOrderPaid } from "@/lib/orders";
import { formatMonthlyOrderNumber } from "@/lib/orderNumber";
import { supabaseConfigured } from "@/lib/supabase/server";

export const dynamic = "force-dynamic";

export async function POST(req: Request) {
  if (!supabaseConfigured() || !stripeConfigured()) {
    return NextResponse.json({ error: "Not configured" }, { status: 503 });
  }
  let body: Record<string, unknown> = {};
  try { body = (await req.json()) as Record<string, unknown>; } catch { /* below */ }
  const orderId = Number(body.order_id ?? 0);
  const intentId = String(body.payment_intent_id ?? "");
  if (!orderId || !intentId.startsWith("pi_")) {
    return NextResponse.json({ error: "Bad request" }, { status: 400 });
  }
  try {
    const [order, intent] = await Promise.all([
      getOrder(orderId),
      getStripe().paymentIntents.retrieve(intentId),
    ]);
    if (!order) return NextResponse.json({ error: "Order not found" }, { status: 404 });
    if (intent.status !== "succeeded") {
      return NextResponse.json({ error: "Payment not completed", status: intent.status }, { status: 409 });
    }
    if (
      Number(intent.metadata?.order_id ?? 0) !== orderId ||
      intent.currency !== "usd" ||
      intent.amount_received !==
        order.total_cents - Number(order.gift_card_cents ?? 0) ||
      (process.env.VERCEL_ENV === "production" && !intent.livemode)
    ) {
      return NextResponse.json({ error: "Payment does not match this order" }, { status: 409 });
    }
    const { order: paidOrder, alreadyPaid } = await markOrderPaid(orderId, "paid");
    return NextResponse.json({
      ok: true,
      order_id: orderId,
      already_paid: alreadyPaid,
      // Monthly display number (#01 restarting each month);
      // order_id above stays the internal key.
      monthly_key: paidOrder.monthly_key ?? null,
      monthly_number: paidOrder.monthly_number ?? null,
      display_number: formatMonthlyOrderNumber(paidOrder),
    });
  } catch (err) {
    console.error("[app/confirm] failed:", err);
    return NextResponse.json({ error: "Could not confirm payment. Your order is saved — please call us if it does not appear." }, { status: 502 });
  }
}
