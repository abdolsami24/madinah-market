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

  if (process.env.VERCEL_ENV === "production" && !event.livemode) {
    // A test-mode event must never mark a real order paid or
    // activate a real gift card. Acknowledge so Stripe stops.
    console.error("[stripe-webhook] ignoring test-mode event in production:", event.type);
    return NextResponse.json({ received: true, ignored: "test_mode" });
  }

  if (
    event.type === "checkout.session.completed" ||
    event.type === "checkout.session.async_payment_succeeded"
  ) {
    const session = event.data.object as Stripe.Checkout.Session;
    try {
      if (session.metadata?.gift_card_id) {
        if (session.payment_status === "paid" && session.livemode) {
          const card = await activateGiftCard(
            session.metadata.gift_card_id,
            session.currency === "usd" ? session.amount_total : null
          );
          if (!card || card.status !== "active") {
            // Money collected but the card did not activate (amount
            // mismatch / deactivated): 500 so Stripe retries and
            // the failing webhook is visible, instead of
            // acknowledging a paid-but-unusable gift card.
            console.error(
              "[stripe-webhook] gift card paid but not active:",
              session.metadata.gift_card_id
            );
            return NextResponse.json(
              { error: "Gift card activation failed" },
              { status: 500 }
            );
          }
        }
        return NextResponse.json({ received: true });
      }
      // Async/delayed methods: completed != paid. The money lands
      // later via async_payment_succeeded (handled here) — without
      // it a paid async order/gift card would never finalize, and
      // its gift/points holds could be released under it.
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
      if (orderId) {
        // Amount check (re-audit 2026-12-24): metadata alone must
        // never mark an order paid — the session must have collected
        // exactly the order total minus any gift-card tender.
        const supabase = getServiceClient();
        let { data: ord } = await supabase
          .from("orders")
          .select("total_cents, gift_card_cents")
          .eq("id", orderId)
          .maybeSingle();
        if (!ord) {
          // gift_card_cents not migrated yet: no gift tender can
          // exist, so the full total is the amount due.
          ({ data: ord } = await supabase
            .from("orders")
            .select("total_cents")
            .eq("id", orderId)
            .maybeSingle());
        }
        const due =
          ord == null
            ? null
            : (ord.total_cents as number) -
              Number((ord as { gift_card_cents?: number }).gift_card_cents ?? 0);
        if (due === null || session.amount_total !== due || session.currency !== "usd") {
          console.error(
            "[stripe-webhook] session amount mismatch — NOT marking paid:",
            { orderId, amount_total: session.amount_total, due }
          );
          return NextResponse.json({ error: "Amount mismatch" }, { status: 500 });
        } else {
          await markOrderPaid(orderId, "paid");
        }
      }
    } catch (err) {
      console.error("[stripe-webhook] order update failed:", err);
      // Answer 500 so Stripe RETRIES: the customer has paid, and a
      // swallowed failure leaves a paid order unpaid forever (no
      // kitchen, no gift apply, points held). markOrderPaid and
      // activateGiftCard are idempotent, so retries are safe;
      // Stripe stops retrying on its own schedule.
      return NextResponse.json({ error: "Order update failed" }, { status: 500 });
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
      if (orderId) {
        // Same amount check as checkout.session.completed and as
        // /api/app/confirm: a succeeded intent for the wrong amount
        // (or currency) never marks the order paid.
        const supabase = getServiceClient();
        let { data: ord } = await supabase
          .from("orders")
          .select("total_cents, gift_card_cents")
          .eq("id", orderId)
          .maybeSingle();
        if (!ord) {
          // gift_card_cents not migrated yet: no gift tender can
          // exist, so the full total is the amount due.
          ({ data: ord } = await supabase
            .from("orders")
            .select("total_cents")
            .eq("id", orderId)
            .maybeSingle());
        }
        const due =
          ord == null
            ? null
            : (ord.total_cents as number) -
              Number((ord as { gift_card_cents?: number }).gift_card_cents ?? 0);
        if (
          due === null ||
          intent.amount_received !== due ||
          intent.currency !== "usd"
        ) {
          console.error(
            "[stripe-webhook] intent amount mismatch — NOT marking paid:",
            { orderId, amount_received: intent.amount_received, due }
          );
          return NextResponse.json({ error: "Amount mismatch" }, { status: 500 });
        } else {
          await markOrderPaid(orderId, "paid");
        }
      }
    } catch (err) {
      console.error("[stripe-webhook] payment_intent order update failed:", err);
      // 500 = Stripe retries (idempotent); see session handler above.
      return NextResponse.json({ error: "Order update failed" }, { status: 500 });
    }
  }
  return NextResponse.json({ received: true });
}
