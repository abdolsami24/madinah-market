// Shared order side-effects: the single place where an order becomes
// paid / test_paid. Used by the Stripe webhook and by /api/test-pay.
// Idempotent: an order that is already paid is never processed twice.

import { getServiceClient } from "./supabase/server";
import { notifyOwner, type NotifyOrder } from "./email";
import type { ShipdayOrder } from "./shipday";
import { dispatchShipdayForOrder } from "./shipday";
import { dispatchDeliveryForOrder, getDeliverySettings, registerHouseDelivery } from "./delivery";
import { smsOrderConfirmed } from "./sms";
import { sendOrderToFreshKds } from "./freshkds";
import { earnPointsForPaidOrder } from "./points";
import { denverMonthKey } from "./orderNumber";
import { applyGiftForOrder } from "./giftCard";
import { markPaidWithWelcome } from "./welcomeSoda";

export type OrderRow = NotifyOrder &
  ShipdayOrder & {
    kitchen_status: string;
    stripe_session_id: string | null;
    shipday_status: string | null;
    created_at: string;
    // Stage 3 (DoorDash) — optional because the columns arrive with
    // supabase/stage3-schema.sql; absent on a not-yet-migrated DB.
    delivery_provider?: string | null;
    delivery_external_id?: string | null;
    delivery_status?: string | null;
    delivery_quote_id?: string | null;
    delivery_error?: string | null;
    delivery_markup_cents?: number;
    // Service Fee + Free Delivery — optional because the columns
    // arrive with supabase/service-fee-promo-schema.sql.
    service_fee_cents?: number;
    free_delivery?: boolean;
    // Fresh KDS — optional because the columns arrive with
    // supabase/freshkds-schema.sql; absent on a not-yet-migrated DB.
    scheduled_for?: string | null;
    // Curbside — optional because the columns arrive with
    // supabase/curbside-schema.sql; absent on a not-yet-migrated DB.
    car_description?: string | null;
    customer_here_at?: string | null;
    // House Delivery — optional because the column arrives with
    // supabase/house-delivery-schema.sql; absent before it runs.
    driver_token?: string | null;
    // Order-level checkout note rides along via NotifyOrder (lib/email)
    // — optional because the column arrives with
    // supabase/order-note-schema.sql. getOrder's select("*") picks it
    // up when present and omits it before, so markOrderPaid passes it
    // to the owner email fail-softly with no extra handling here.
    freshkds_status?: string | null;
    freshkds_error?: string | null;
    freshkds_sent_at?: string | null;
    // Monthly order number — optional because the columns arrive
    // with supabase/monthly-order-number-schema.sql; absent on a
    // not-yet-migrated DB (displays fall back to the internal id).
    monthly_key?: string | null;
    monthly_number?: number | null;
    gift_card_cents?: number;
  };

export async function getOrder(orderId: number): Promise<OrderRow | null> {
  const supabase = getServiceClient();
  const { data, error } = await supabase
    .from("orders")
    .select("*")
    .eq("id", orderId)
    .maybeSingle();
  if (error) throw error;
  return (data as OrderRow) ?? null;
}

/**
 * Assigns the monthly display number (#01, #02, … restarting every
 * Denver month — owner's rule, 2026-12-21) to a just-paid order.
 * Real paid orders only, never test_paid. Best-effort and fail-soft:
 * before supabase/monthly-order-number-schema.sql runs the columns do
 * not exist and this quietly does nothing (every display then falls
 * back to the internal id). Two orders paid in the same instant can
 * pick the same next number — the unique index rejects one, which
 * retries with the following number. Never throws: a numbering
 * hiccup must never block a payment or its side-effects. On success
 * the passed order object is updated in place so the owner email,
 * SMS, Fresh KDS and later ticket prints all show the monthly
 * number.
 */
async function assignMonthlyOrderNumber(order: OrderRow): Promise<void> {
  if (order.payment_status !== "paid") return;
  if (typeof order.monthly_number === "number" && order.monthly_number > 0) return;
  const supabase = getServiceClient();
  const monthKey = denverMonthKey(new Date());
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      const { data: top, error: topError } = await supabase
        .from("orders")
        .select("monthly_number")
        .eq("monthly_key", monthKey)
        .not("monthly_number", "is", null)
        .order("monthly_number", { ascending: false })
        .limit(1)
        .maybeSingle();
      if (topError) return; // columns not migrated yet — fail soft
      const next = ((top?.monthly_number as number | null) ?? 0) + 1;
      const { data, error } = await supabase
        .from("orders")
        .update({ monthly_key: monthKey, monthly_number: next })
        .eq("id", order.id)
        .is("monthly_number", null)
        .select("monthly_key, monthly_number")
        .maybeSingle();
      if (data) {
        order.monthly_key = data.monthly_key as string;
        order.monthly_number = data.monthly_number as number;
        return;
      }
      if (error) {
        // 23505 = unique violation: another order took this number
        // first — recompute and retry. Anything else: fail soft.
        if ((error as { code?: string }).code === "23505") continue;
        console.error("[orders] monthly number assign failed:", error);
        return;
      }
      // No row updated and no error: the order already has a number
      // (assigned concurrently) — adopt it for the side-effects.
      const fresh = await getOrder(order.id).catch(() => null);
      if (fresh?.monthly_number) {
        order.monthly_key = fresh.monthly_key;
        order.monthly_number = fresh.monthly_number;
      }
      return;
    } catch (err) {
      console.error("[orders] monthly number assign failed:", err);
      return;
    }
  }
}

/**
 * Delivery dispatch for a paid delivery order, via the provider
 * FIXED at checkout (from the verified stored quote) and saved on
 * the order — it wins over the current settings, so flipping a
 * switch later never reroutes an order that was already placed.
 * Orders from before the House Delivery update have no provider
 * saved and fall back to the settings exactly as before. Every
 * branch is idempotent (DoorDash external-id dedupe, Shipday
 * claim CAS, house registration CAS), so the already-paid repair
 * path in markOrderPaid can safely re-run it. Best-effort: a
 * failure leaves the order PAID with delivery_status 'pending' +
 * delivery_error for the admin Retry button.
 */
async function dispatchPaidDelivery(order: OrderRow): Promise<void> {
  if (order.fulfillment !== "delivery") return;
  try {
    const deliverySettings = await getDeliverySettings();
    const orderProvider = order.delivery_provider ?? null;
    if (orderProvider === "house") {
      await registerHouseDelivery(order);
    } else if (orderProvider === "shipday") {
      await dispatchShipdayForOrder(order);
    } else if (orderProvider === "doordash") {
      await dispatchDeliveryForOrder(order);
    } else if (deliverySettings.provider === "shipday") {
      await dispatchShipdayForOrder(order);
    } else {
      await dispatchDeliveryForOrder(order);
    }
    const fresh = await getOrder(order.id).catch(() => null);
    if (fresh) {
      order.delivery_provider = fresh.delivery_provider;
      order.delivery_external_id = fresh.delivery_external_id;
      order.delivery_status = fresh.delivery_status;
      order.delivery_error = fresh.delivery_error;
      order.shipday_order_id = fresh.shipday_order_id;
      order.shipday_status = fresh.shipday_status;
    }
  } catch (err) {
    console.error("[orders] delivery dispatch failed:", err);
  }
}

/**
 * Marks an unpaid order as paid/test_paid, then fires the owner email,
 * the customer confirmation SMS, and (for delivery orders) the
 * DoorDash Drive dispatch. Side-effect failures are recorded
 * or logged, never thrown back at the payment flow.
 */
export async function markOrderPaid(
  orderId: number,
  status: "paid" | "test_paid"
): Promise<{ order: OrderRow; alreadyPaid: boolean }> {
  const supabase = getServiceClient();
  const order = await getOrder(orderId);
  if (!order) throw new Error(`Order ${orderId} not found`);
  if (order.payment_status === "paid" || order.payment_status === "test_paid") {
    // Repair path: if a prior call died after the paid flip but
    // before its side-effects, a webhook retry lands here — re-run
    // every IDEMPOTENT effect so a paid order is never stranded
    // without its gift apply, monthly number, loyalty earn, or
    // delivery dispatch. (Owner email / SMS / Fresh KDS are NOT
    // re-run: they have no once-only claim and would duplicate.)
    // A cancelled/cleared order gets only the gift repair — never
    // resurrect its delivery or re-earn reversed points.
    await applyGiftForOrder(orderId, order.payment_status === "paid");
    if (
      order.kitchen_status !== "cancelled" &&
      order.kitchen_status !== "cleared"
    ) {
      await assignMonthlyOrderNumber(order);
      try {
        await earnPointsForPaidOrder(order);
      } catch (err) {
        console.error("[orders] loyalty earn repair failed:", err);
      }
      if (
        order.delivery_status !== "cancelled" &&
        order.delivery_status !== "failed" &&
        order.delivery_status !== "delivered"
      ) {
        await dispatchPaidDelivery(order);
      }
      // Fresh KDS repair: sendOrderToFreshKds skips sent/off and
      // treats 409 as already-on-screens, so retry is idempotent.
      if (order.freshkds_status !== "sent" && order.freshkds_status !== "off") {
        try { await sendOrderToFreshKds(order); } catch (err) {
          console.error("[orders] Fresh KDS repair failed:", err);
        }
      }
    }
    return { order, alreadyPaid: true };
  }
  // Atomic flip + welcome-soda claim (first paid order $10+ food
  // = Welcome 1 FREE Can Soda, one time; lib/welcomeSoda.ts).
  // The RPC flips unpaid -> paid and appends the $0 line in one
  // transaction, so kitchen/printer/email can never see the paid
  // order before its welcome line. Null = SQL not run yet / RPC
  // error: fall back to the plain flip below, payment unchanged.
  const rpcFlip = await markPaidWithWelcome<OrderRow>(orderId, status);
  let updated: OrderRow;
  if (rpcFlip) {
    if (!rpcFlip.flipped) {
      // Lost a concurrent markOrderPaid race: winner runs effects.
      const fresh = await getOrder(orderId);
      return { order: fresh ?? order, alreadyPaid: true };
    }
    updated = (rpcFlip.order as OrderRow | null) ?? (await getOrder(orderId)) ?? order;
  } else {
    const { data, error } = await supabase
      .from("orders")
      .update({ payment_status: status })
      .eq("id", orderId)
      .eq("payment_status", "unpaid")
      .select("*")
      .maybeSingle();
    if (error) throw error;
    if (!data) {
      // Lost a concurrent markOrderPaid race: winner runs side effects.
      const fresh = await getOrder(orderId);
      return { order: fresh ?? order, alreadyPaid: true };
    }
    updated = data as OrderRow;
  }

  // AUTO-ACCEPT (one-tap kitchen flow, 2026-11-18): a paid order is
  // "Accepted" the moment payment lands — no staff action. Only a
  // still-'new' order is flipped, and because this whole block runs
  // only on the unpaid -> paid transition above, it happens exactly
  // once per order. Best-effort: the kitchen feed also presents any
  // paid in-progress order as Accepted, so a failure here can never
  // strand an order in the old flow.
  try {
    const { data: ks } = await supabase
      .from("orders")
      .update({ kitchen_status: "accepted" })
      .eq("id", orderId)
      .eq("kitchen_status", "new")
      .select("id")
      .maybeSingle();
    if (ks) updated.kitchen_status = "accepted";
  } catch (err) {
    console.error("[orders] auto-accept failed:", err);
  }

  if (updated.kitchen_status === "cancelled" || updated.kitchen_status === "cleared") {
    // Paid after staff cancelled/cleared the unpaid checkout: money
    // was taken but kitchen will not make it. Do NOT earn points,
    // dispatch delivery, print to Fresh KDS or text confirmation;
    // owner must refund/reconcile manually. Gift tender is applied
    // so the reservation does not linger/resurrect.
    console.error("[orders] PAID AFTER CANCEL — refund/reconcile order", orderId);
    await applyGiftForOrder(orderId, status === "paid");
    try { await notifyOwner(updated); } catch {}
    return { order: updated, alreadyPaid: false };
  }

  // Gift redemption applied + sender/receiver used-emails (real paid only,
  // never test_paid). Best-effort inside; never blocks payment.
  await applyGiftForOrder(orderId, status === "paid");
  // Monthly display number (#01 restarting each Denver month) —
  // assigned before every side-effect below so the owner email, SMS
  // and Fresh KDS all carry it. Fail-soft, never blocks payment.
  await assignMonthlyOrderNumber(updated);

  // Loyalty: award points to the signed-in customer (best-effort,
  // idempotent — re-running the webhook never double-awards).
  try {
    await earnPointsForPaidOrder(updated);
  } catch (err) {
    console.error("[orders] loyalty earn failed:", err);
  }

  // Owner email (best-effort).
  try {
    await notifyOwner(updated);
  } catch (err) {
    console.error("[orders] owner notification failed:", err);
  }

  // Delivery dispatch (provider fixed at checkout; see
  // dispatchPaidDelivery). Best-effort and idempotent.
  await dispatchPaidDelivery(updated);

  // Fresh KDS kitchen screens (best-effort; complete no-op until
  // FRESHKDS_TOKEN is set in Vercel). Runs only on the unpaid -> paid
  // transition, like every side-effect here, so each order is sent
  // exactly once; the result is recorded on the order for the admin
  // panel and a failure never touches the payment flow. Placed after
  // the DoorDash block so a delivery order's external id is known.
  try {
    await sendOrderToFreshKds(updated);
  } catch (err) {
    console.error("[orders] Fresh KDS send failed:", err);
  }

  // Customer confirmation SMS (best-effort; no-op until Twilio is
  // configured in Vercel).
  try {
    await smsOrderConfirmed(updated);
  } catch (err) {
    console.error("[orders] confirmation SMS failed:", err);
  }

  return { order: updated, alreadyPaid: false };
}
