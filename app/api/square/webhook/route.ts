// POST /api/square/webhook — Square webhook receiver for kiosk
// Terminal payments (2026-11-28). The owner subscribes this URL in
// the Square Developer Dashboard to `terminal.checkout.updated`
// (and `payment.updated`); the subscription's signature key goes in
// Vercel as SQUARE_WEBHOOK_SIGNATURE_KEY.
//
// Signature: base64(HMAC-SHA256(key, notification_url + raw_body)),
// header `x-square-hmacsha256-signature`. A mismatch is a 401 — a
// forged "paid" event must never finalize an order. In production
// a missing key REJECTS events (fail closed — set
// SQUARE_WEBHOOK_SIGNATURE_KEY in Vercel); only dev/sandbox staging
// accepts them unverified, logged as such.
//
// Events:
//   terminal.checkout.updated — the driver. COMPLETED → finalize
//     the order (markOrderPaid via lib/square.finalizeSquareOrder);
//     CANCELED / FAILED → clear the order so it never surfaces.
//   payment.updated — belt-and-braces: a COMPLETED payment whose id
//     we already stored on an order also finalizes it (the checkout
//     event normally beats it here; finalize is idempotent anyway).
// Every other event type is acknowledged and ignored. Accepted
// events answer 200; a finalize/clear failure answers 500 so
// Square retries (finalize/clear are idempotent).

import { NextResponse } from "next/server";
import {
  clearSquareOrder,
  finalizeSquareOrder,
  findOrderForCheckout,
  squareWebhookKeySet,
  verifySquareWebhook,
  type SquareCheckout,
} from "@/lib/square";
import { getServiceClient, supabaseConfigured } from "@/lib/supabase/server";
import { restoreGiftForOrder } from "@/lib/giftCard";

export const dynamic = "force-dynamic";

interface SquareWebhookEvent {
  type?: string;
  data?: {
    object?: {
      checkout?: {
        id?: string;
        status?: string;
        payment_ids?: string[];
        reference_id?: string;
        amount_money?: { amount?: number; currency?: string };
      };
      payment?: {
        id?: string;
        status?: string;
        amount_money?: { amount?: number; currency?: string };
        tip_money?: { amount?: number; currency?: string };
        total_money?: { amount?: number; currency?: string };
      };
    };
  };
}

export async function POST(req: Request) {
  const rawBody = await req.text();

  const signature = req.headers.get("x-square-hmacsha256-signature");
  const url = new URL(req.url);
  const notificationUrl = `${url.origin}${url.pathname}`;
  if (!verifySquareWebhook(rawBody, signature, notificationUrl)) {
    console.warn("[square] webhook signature mismatch — rejected.");
    return NextResponse.json({ error: "Invalid signature" }, { status: 401 });
  }
  if (!squareWebhookKeySet()) {
    console.warn(
      "[square] webhook accepted WITHOUT signature verification (SQUARE_WEBHOOK_SIGNATURE_KEY not set)."
    );
  }

  let event: SquareWebhookEvent;
  try {
    event = JSON.parse(rawBody) as SquareWebhookEvent;
  } catch {
    return NextResponse.json({ error: "Invalid JSON" }, { status: 400 });
  }

  try {
    if (!supabaseConfigured()) {
      // 500 = Square retries; 200 here lost a paid checkout for good.
      return NextResponse.json({ ok: false, error: "no_database" }, { status: 500 });
    }
    if (event.type === "terminal.checkout.updated") {
      const raw = event.data?.object?.checkout;
      if (raw?.id && raw.status) {
        const checkout: SquareCheckout = {
          id: raw.id,
          status: raw.status,
          payment_ids: raw.payment_ids ?? [],
          reference_id: raw.reference_id ?? null,
          amount_cents:
            raw.amount_money?.currency === "USD" &&
            typeof raw.amount_money.amount === "number"
              ? raw.amount_money.amount
              : null,
        };
        const orderId = await findOrderForCheckout(checkout);
        if (orderId) {
          if (checkout.status === "COMPLETED") {
            const done = await finalizeSquareOrder(
              orderId,
              checkout.payment_ids[0] ?? null,
              checkout.amount_cents ?? null
            );
            if (!done) {
              // Money was taken but the order did not flip: 500 so
              // Square retries (finalize is idempotent). Kiosk
              // polling stops after 120s and cannot cover this.
              return NextResponse.json({ ok: false }, { status: 500 });
            }
          } else if (
            checkout.status === "CANCELED" ||
            checkout.status === "FAILED"
          ) {
            // Terminal checkout is final: return any gift reservation
            // before clearing. Without this the reservation stayed
            // stuck forever (stale-restore skips orders carrying a
            // square_checkout_id, and pay-status then only sees the
            // cleared row). Same order as pay-cancel / pay-status.
            await restoreGiftForOrder(orderId);
            if (!(await clearSquareOrder(orderId))) {
              return NextResponse.json({ ok: false }, { status: 500 });
            }
          }
        } else {
          console.warn(
            `[square] checkout ${checkout.id} (${checkout.status}) matched no order.`
          );
        }
      }
    } else if (event.type === "payment.updated") {
      const payment = event.data?.object?.payment;
      if (payment?.id && payment.status === "COMPLETED") {
        try {
          const { data } = await getServiceClient()
            .from("orders")
            .select("id")
            .eq("square_payment_id", payment.id)
            .maybeSingle();
          if (data) {
            const done = await finalizeSquareOrder(
              (data as { id: number }).id,
              payment.id,
              // Audit 2026-12-31: amount_money excludes tip;
              // total_money is amount+tip = order due.
              payment.total_money?.currency === "USD" &&
                typeof payment.total_money.amount === "number"
                ? payment.total_money.amount
                : payment.amount_money?.currency === "USD" &&
                    typeof payment.amount_money.amount === "number"
                  ? payment.amount_money.amount +
                    (typeof payment.tip_money?.amount === "number"
                      ? payment.tip_money.amount
                      : 0)
                  : null
            );
            if (!done) {
              return NextResponse.json({ ok: false }, { status: 500 });
            }
          }
        } catch (err) {
          // square columns not migrated yet — the checkout event is
          // the driver; this path simply has nothing to do. Any
          // other failure asks Square to retry.
          const msg = err instanceof Error ? err.message : "";
          if (!/square_/i.test(msg)) throw err;
        }
      }
    }
  } catch (err) {
    // 500 = Square retries on its own schedule; finalize/clear are
    // idempotent, so a retry is harmless — while acknowledging a
    // failure could strand a paid order unpaid forever.
    console.error("[square] webhook handling failed:", err);
    return NextResponse.json({ ok: false }, { status: 500 });
  }
  return NextResponse.json({ ok: true });
}
