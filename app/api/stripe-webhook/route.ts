// POST /api/stripe-webhook
// Signed Stripe webhook. On checkout.session.completed it marks the order
// "paid" (idempotently), which fires the owner email + Shipday dispatch.

import { NextResponse } from "next/server";
import { getStripe } from "@/lib/stripe";
import { getServiceClient, supabaseConfigured } from "@/lib/supabase/server";
import { markOrderPaid } from "@/lib/orders";
import { activateGiftCard, restoreGiftForOrder } from "@/lib/giftCard";
import { refundPointsForOrder } from "@/lib/points";
import type Stripe from "stripe";

export const dynamic = "force-dynamic";

export async function POST(req: Request) {
  const secret = process.env.STRIPE_WEBHOOK_SECRET;
  const signature = req.headers.get("stripe-signature");
  if (!secret || !signature || !supabaseConfigured()) {
    return NextResponse.json({ error: "Webhook not configured" }, { status: 400 });
  }
  const rawBody = await req.text();
  let event: Stripe.Event;
  try {
    event = getStripe().webhooks.constructEvent(rawBody, signature, secret);
  } catch (err) {
    console.error("[stripe-webhook] signature check failed:", err);
    return NextResponse.json({ error: "Invalid signature" }, { status: 400 });
  }

  if (event.type === "checkout.session.completed") {
    const session = event.data.object as Stripe.Checkout.Session;
    try {
      if (session.metadata?.gift_card_id) {
        if (session.payment_status === "paid" && session.livemode)
          await activateGiftCard(session.metadata.gift_card_id);
        return NextResponse.json({ received: true });
      }
      // Async/delayed methods: completed != paid. Wait for paid event.
      if (session.payment_status !== "paid") return NextResponse.json({ received: true });
      let orderId = Number(session.metadata?.order_id ?? 0);
      if (!orderId) {
        // Fall back to the session id stored on the order at checkout time.
        const supabase = getServiceClient();
        const { data } = await supabase
          .from("orders")
          .select("id")
          .eq("stripe_session_id", session.id)
          .maybeSingle();
        orderId = Number(data?.id ?? 0);
      }
      if (orderId) await markOrderPaid(orderId, "paid");
    } catch (err) {
      console.error("[stripe-webhook] order update failed:", err);
      // Still answer 200 so Stripe does not retry forever on a data problem;
      // the failure is logged for the owner to investigate.
    }
  }
  if (event.type === "checkout.session.expired") {
    const session = event.data.object as Stripe.Checkout.Session;
    const orderId = Number(session.metadata?.order_id ?? 0);
    if (orderId) {
      await restoreGiftForOrder(orderId);
      // Points were deducted at checkout; an expired session can
      // never be paid, so give them back (idempotent, unpaid-only).
      await refundPointsForOrder(orderId).catch((err) =>
        console.error("[stripe-webhook] points refund failed:", err)
      );
    }
  }
  // Abandoned/failed payments give back gift + points reservations
  // (both idempotent and unpaid-only). Enable these events on the
  // endpoint in the Stripe dashboard for them to arrive.
  if (
    event.type === "checkout.session.async_payment_failed" ||
    event.type === "payment_intent.canceled"
  ) {
    const obj = event.data.object as { metadata?: { order_id?: string } };
    const orderId = Number(obj.metadata?.order_id ?? 0);
    if (orderId) {
      await restoreGiftForOrder(orderId).catch(() => {});
      await refundPointsForOrder(orderId).catch((err) =>
        console.error("[stripe-webhook] points refund failed:", err)
      );
    }
  }
  // Native app PaymentSheet (Stage 1): enable "payment_intent.succeeded"
  // on this endpoint in the Stripe dashboard. Idempotent via markOrderPaid.
  if (event.type === "payment_intent.succeeded") {
    const intent = event.data.object as Stripe.PaymentIntent;
    try {
      const orderId = Number(intent.metadata?.order_id ?? 0);
      if (orderId) await markOrderPaid(orderId, "paid");
    } catch (err) {
      console.error("[stripe-webhook] payment_intent order update failed:", err);
    }
  }
  return NextResponse.json({ received: true });
}
