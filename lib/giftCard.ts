// Madinah eGift Cards. Fail-soft before supabase/gift-card-schema.sql runs:
// balance checks return null and checkout proceeds without a gift card.
import { randomBytes } from "crypto";
import { getServiceClient, supabaseConfigured } from "./supabase/server";
import { sendEmail } from "./email";
import { formatCents } from "./menu";
import { denverParts } from "./hours";
import { getStripe, siteUrl, stripeConfigured } from "./stripe";
import { refundPointsForOrder } from "./points";

import { GIFT_DESIGNS, designOf } from "./giftCardDesigns";
export { GIFT_DESIGNS };

export interface GiftCardRow {
  id: string; code: string; design: string; amount_cents: number; balance_cents: number;
  status: string; from_name: string; from_email: string; to_name: string; to_email: string;
  message: string | null; delivery_date: string; stripe_session_id: string | null;
  paid_at: string | null; receiver_sent_at: string | null; buyer_sent_at: string | null; created_at: string;
}

export function newGiftCode(): string {
  const alphabet = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
  const bytes = randomBytes(16);
  const raw = [...bytes].map((b) => alphabet[b % alphabet.length]).join("");
  return `MADINAH-${raw.slice(0,4)}-${raw.slice(4,8)}-${raw.slice(8,12)}-${raw.slice(12,16)}`;
}
export const normalizeCode = (c: unknown) => String(c ?? "").trim().toUpperCase().slice(0, 40);

export async function giftCardsReady(): Promise<boolean> {
  if (!supabaseConfigured()) return false;
  try {
    const { error } = await getServiceClient().from("gift_cards").select("id").limit(1);
    return !error;
  } catch { return false; }
}

/**
 * Restore reservations abandoned in an unpaid checkout >15 minutes ago
 * (customer went back from Stripe/Square and never paid), so the balance
 * is usable again on a new order. Paid orders are never touched, and a
 * reservation <15 min old (checkout possibly still in progress) keeps its
 * double-spend protection.
 */
export async function restoreStaleReservations(): Promise<void> {
  try {
    const sb = getServiceClient();
    const cutoff = new Date(Date.now() - 15 * 60_000).toISOString();
    const { data } = await sb.from("gift_card_redemptions").select("order_id")
      .eq("status", "reserved").lt("created_at", cutoff).limit(50);
    for (const r of data ?? []) {
      let { data: order } = await sb.from("orders")
        .select("payment_status,stripe_session_id,square_checkout_id,source").eq("id", r.order_id).maybeSingle();
      if (!order) {
        const fb = await sb.from("orders")
          .select("payment_status,stripe_session_id,source").eq("id", r.order_id).maybeSingle();
        order = fb.data as typeof order;
      }
      if (order && order.payment_status !== "unpaid") continue;
      // Never restore while a provider payment is still payable:
      // Stripe session open / PaymentIntent live / Square checkout live
      // would let the customer pay the gift-reduced amount after the
      // balance was returned (double-spend).
      const sid = String(order?.stripe_session_id ?? "");
      // A linked Stripe payment we cannot verify (key removed, or an
      // unrecognized id format) must keep the reservation held —
      // restoring blind could free the balance while the gift-reduced
      // session is still payable (double-spend).
      if (sid && (!stripeConfigured() || (!sid.startsWith("cs_") && !sid.startsWith("pi_")))) continue;
      if (sid) {
        try {
          if (sid.startsWith("cs_")) {
            const s = await getStripe().checkout.sessions.retrieve(sid);
            if (s.status === "open") continue;
            if (s.payment_status === "paid") continue;
            // complete + unpaid = async payment (e.g. bank debit)
            // still pending: it may yet succeed and finalize this
            // order at the gift-reduced amount, so the reservation
            // must stay held until the async result lands.
            if (s.status === "complete") continue;
          } else if (sid.startsWith("pi_")) {
            const pi = await getStripe().paymentIntents.retrieve(sid);
            if (pi.status === "succeeded" || pi.status === "processing") continue;
            if (pi.status !== "canceled") {
              try { await getStripe().paymentIntents.cancel(sid); } catch { continue; }
            }
          }
        } catch { continue; }
      }
      // Square Terminal checkouts carry a 2-minute deadline
      // (lib/square.ts PT2M), so a reservation already >15 minutes
      // old can no longer be paid at the gift-reduced amount —
      // restoring it cannot double-spend, and NOT restoring it
      // locked the balance forever when the Square webhook/poll
      // path missed the cancel. (order.square_checkout_id may be
      // set or not; either way the deadline has passed.)
      await sb.rpc("restore_gift_card_for_order", { p_order_id: r.order_id });
      // The same abandoned checkout may also hold redeemed points
      // (app PaymentIntent path): refund them with the gift balance.
      // Idempotent + unpaid-only inside refundPointsForOrder.
      await refundPointsForOrder(r.order_id).catch(() => {});
    }
  } catch { /* table not migrated yet */ }
}

export async function checkGiftBalance(code: string): Promise<{ balance_cents: number; status: string } | null> {
  if (!code) return null;
  await restoreStaleReservations();
  try {
    const { data, error } = await getServiceClient().from("gift_cards")
      .select("balance_cents,status,delivery_date").eq("code", normalizeCode(code)).maybeSingle();
    if (error || !data) return null;
    const row = data as { balance_cents: number; status: string; delivery_date: string };
    if (row.status === "active" && row.delivery_date > denverParts(new Date()).ymd)
      return { balance_cents: row.balance_cents, status: "scheduled" };
    return row;
  } catch { return null; }
}

/** Atomically reserve up to amountCents for an order. Returns applied cents. */
export async function redeemGiftForOrder(code: string, amountCents: number, orderId: number): Promise<number> {
  if (!code || amountCents <= 0) return 0;
  await restoreStaleReservations();
  const { data, error } = await getServiceClient().rpc("redeem_gift_card", {
    p_code: normalizeCode(code), p_amount: amountCents, p_order_id: orderId,
  });
  if (error) throw new Error("Gift card could not be applied. Please try again or remove the code.");
  const applied = Number((data as { applied_cents: number }[] | null)?.[0]?.applied_cents ?? 0);
  if (applied > 0) {
    // Recording the applied amount on the order must not fail
    // silently: app/confirm checks the PaymentIntent against
    // total - gift_card_cents, and the ticket prints the split.
    // If the record cannot be written, release the reservation
    // and fail the checkout instead of proceeding half-recorded.
    const { error: updErr } = await getServiceClient().from("orders")
      .update({ gift_card_cents: applied }).eq("id", orderId);
    if (updErr) {
      await restoreGiftForOrder(orderId);
      throw new Error("Gift card could not be applied. Please try again or remove the code.");
    }
  }
  return applied;
}

export async function restoreGiftForOrder(orderId: number): Promise<void> {
  try { await getServiceClient().rpc("restore_gift_card_for_order", { p_order_id: orderId }); } catch {}
}
export async function applyGiftForOrder(orderId: number, notify = true): Promise<void> {
  try { await getServiceClient().rpc("apply_gift_card_for_order", { p_order_id: orderId }); } catch {}
  // Sender + receiver "gift card used" emails, once per redemption.
  // Best-effort: never blocks/fails the payment flow.
  if (notify) { try { await notifyGiftUsed(orderId); } catch (err) { console.error("[gift-card] used-email failed:", err); } }
}

/**
 * Email sender (no code) and receiver (code ending only) that the card
 * was used, with amount used and balance left. Idempotent via the
 * redemption row's notified_at: claimed atomically before sending, so
 * webhook retries / double markOrderPaid cannot double-send. If the
 * notified_at column is not migrated yet, still send (markOrderPaid's
 * unpaid->paid transition is the only caller, so this stays once in
 * practice) rather than silently dropping the emails.
 */
async function notifyGiftUsed(orderId: number): Promise<void> {
  const sb = getServiceClient();
  type Redemption = { id: string; gift_card_id: string; amount_cents: number; notified_at?: string | null };
  let redemption: Redemption | null = null;
  let hasNotifiedAt = true;
  {
    const { data, error } = await sb.from("gift_card_redemptions")
      .select("id,gift_card_id,amount_cents,notified_at")
      .eq("order_id", orderId).eq("status", "applied").maybeSingle();
    if (error) {
      hasNotifiedAt = false;
      const retry = await sb.from("gift_card_redemptions")
        .select("id,gift_card_id,amount_cents")
        .eq("order_id", orderId).eq("status", "applied").maybeSingle();
      redemption = retry.data as Redemption | null;
    } else redemption = data as Redemption | null;
  }
  if (!redemption || redemption.amount_cents <= 0 || redemption.notified_at) return;

  // Claim first (atomic): only the caller that flips notified_at sends.
  if (hasNotifiedAt) {
    const { data: claimed } = await sb.from("gift_card_redemptions")
      .update({ notified_at: new Date().toISOString() })
      .eq("id", redemption.id).is("notified_at", null).select("id").maybeSingle();
    if (!claimed) return; // already notified (or being notified)
  }

  const { data: cardData } = await sb.from("gift_cards").select("*")
    .eq("id", redemption.gift_card_id).maybeSingle();
  const card = cardData as GiftCardRow | null;
  if (!card) return;
  const used = formatCents(redemption.amount_cents);
  const left = formatCents(card.balance_cents);
  const ending = card.code.slice(-4);
  const footer = `\n\nMadinah Market, 3126 S Parker Rd, Aurora, CO 80014 · 720-763-0786`;

  const senderOk = await sendEmail(card.from_email,
    `Your Madinah gift card for ${card.to_name} was used`,
    `Hi ${card.from_name},\n\nGood news — your Madinah Market gift card for ${card.to_name} was used: ${used} used, ${left} left on the card.${footer}`,
    `<div style="font-family:Arial,sans-serif;max-width:520px;margin:auto"><p>Hi ${esc(card.from_name)},</p><p>Good news — your Madinah Market gift card for <b>${esc(card.to_name)}</b> was used: <b>${used}</b> used, <b>${left}</b> left on the card.</p><p>Madinah Market, 3126 S Parker Rd, Aurora, CO 80014 · 720-763-0786</p></div>`);
  const receiverOk = await sendEmail(card.to_email,
    `Gift card used ${used} — balance left ${left}`,
    `Hi ${card.to_name},\n\nYour Madinah Market gift card (code ending ${ending}) was used: ${used} used, balance left ${left}.\n\nUse the remaining balance at checkout on www.denverhalal.com or at the in-store kiosk (gift-card code entry in the app is coming soon). No expiry. Food only — except that, as Colorado law provides, a remaining balance of $5.00 or less will be paid in cash on request.${footer}`,
    `<div style="font-family:Arial,sans-serif;max-width:520px;margin:auto"><p>Hi ${esc(card.to_name)},</p><p>Your Madinah Market gift card (code ending <b>${esc(ending)}</b>) was used: <b>${used}</b> used, balance left <b>${left}</b>.</p><p>Use the remaining balance at checkout on <a href="${siteUrl()}">www.denverhalal.com</a> or at the in-store kiosk (gift-card code entry in the app is coming soon). No expiry. Food only — except that, as Colorado law provides, a remaining balance of $5.00 or less will be paid in cash on request.</p><p>Madinah Market, 3126 S Parker Rd, Aurora, CO 80014 · 720-763-0786</p></div>`);

  // Both failed: release the claim so a later retry can send.
  if (hasNotifiedAt && !senderOk && !receiverOk) {
    try { await sb.from("gift_card_redemptions").update({ notified_at: null }).eq("id", redemption.id); } catch {}
  }
}

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ "&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;" }[c]!));

function cardHtml(card: GiftCardRow): string {
  const d = designOf(card.design);
  return `<div style="font-family:Arial,sans-serif;max-width:520px;margin:auto">
  <div style="background:${d.bg};color:${d.fg};border-radius:16px;padding:28px;text-align:center">
    <div style="font-size:40px">${d.emoji}</div>
    <h1 style="margin:8px 0">${esc(d.label)}</h1>
    <div style="font-size:34px;font-weight:bold">${formatCents(card.amount_cents)}</div>
    <p>Madinah Market · 100% Halal</p>
    <p style="font-size:20px;letter-spacing:1px"><b>${esc(card.code)}</b></p>
  </div>
  <p>Hi ${esc(card.to_name)}, ${esc(card.from_name)} sent you a Madinah Market gift card.</p>
  ${card.message ? `<p style="font-style:italic">“${esc(card.message)}”</p>` : ""}
  <p>Use it at checkout on <a href="${siteUrl()}">www.denverhalal.com</a> or at the in-store kiosk (gift-card code entry in the app is coming soon). Balance stays on the card until used. No expiry. Food only — except that, as Colorado law provides, a remaining balance of $5.00 or less will be paid in cash on request.</p>
  <p>3126 S Parker Rd, Aurora, CO 80014 · 720-763-0786</p></div>`;
}

export async function sendReceiverEmail(card: GiftCardRow): Promise<boolean> {
  // Atomic claim: concurrent webhook/verify/cron cannot double-send.
  const { data: claimed } = await getServiceClient().from("gift_cards")
    .update({ receiver_sent_at: new Date().toISOString() })
    .eq("id", card.id).is("receiver_sent_at", null).select("id").maybeSingle();
  if (!claimed) return true; // already sent / being sent
  const d = designOf(card.design);
  const text = `Hi ${card.to_name},\n\n${card.from_name} sent you a ${formatCents(card.amount_cents)} Madinah Market gift card (${d.label}).\n${card.message ? `\n"${card.message}"\n` : ""}\nYour code: ${card.code}\nUse it at checkout on www.denverhalal.com or at the in-store kiosk (gift-card code entry in the app is coming soon). Balance stays on the card until used. No expiry. Food only — except that, as Colorado law provides, a remaining balance of $5.00 or less will be paid in cash on request.\n\nMadinah Market, 3126 S Parker Rd, Aurora, CO 80014 · 720-763-0786`;
  const ok = await sendEmail(card.to_email, `🎁 You got a ${formatCents(card.amount_cents)} Madinah Market gift card!`, text, cardHtml(card));
  if (!ok) await getServiceClient().from("gift_cards").update({ receiver_sent_at: null }).eq("id", card.id);
  return ok;
}

export async function sendBuyerReceipt(card: GiftCardRow): Promise<void> {
  const { data: claimed } = await getServiceClient().from("gift_cards")
    .update({ buyer_sent_at: new Date().toISOString() })
    .eq("id", card.id).is("buyer_sent_at", null).select("id").maybeSingle();
  if (!claimed) return;
  const when = card.delivery_date > denverParts(new Date()).ymd
    ? `It will be emailed to ${card.to_name} on ${card.delivery_date}.`
    : `It was emailed to ${card.to_name} (${card.to_email}).`;
  const ok = await sendEmail(card.from_email, `Your Madinah Market gift card receipt — ${formatCents(card.amount_cents)}`,
    `Hi ${card.from_name},\n\nThank you! Your ${formatCents(card.amount_cents)} Madinah Market gift card for ${card.to_name} is paid. ${when}\n\nMadinah Market, 3126 S Parker Rd, Aurora, CO 80014 · 720-763-0786`);
  if (!ok) await getServiceClient().from("gift_cards").update({ buyer_sent_at: null }).eq("id", card.id);
}

/**
 * Activate after verified Stripe payment. Idempotent. When the
 * caller passes the amount Stripe actually collected, it must
 * equal the card's face amount — metadata alone never activates
 * a card paid for a different amount (same rule as orders).
 */
export async function activateGiftCard(
  cardId: string,
  paidAmountCents?: number | null
): Promise<GiftCardRow | null> {
  const sb = getServiceClient();
  if (paidAmountCents !== undefined) {
    const { data: existing } = await sb.from("gift_cards")
      .select("amount_cents").eq("id", cardId).maybeSingle();
    if (!existing || paidAmountCents !== (existing as { amount_cents: number }).amount_cents) {
      console.error("[gift-card] paid amount mismatch — NOT activating:", {
        cardId,
        paidAmountCents,
      });
      return null;
    }
  }
  const { data, error: actErr } = await sb.from("gift_cards")
    .update({ status: "active", paid_at: new Date().toISOString() })
    .eq("id", cardId).eq("status", "pending").select("*").maybeSingle();
  if (actErr) throw actErr;
  let card = data as GiftCardRow | null;
  if (!card) {
    const { data: existing } = await sb.from("gift_cards").select("*").eq("id", cardId).maybeSingle();
    card = existing as GiftCardRow | null;
    if (!card || card.status !== "active") return card;
    // Already active: only send anything still unsent (webhook retry safety).
    if (!card.buyer_sent_at) await sendBuyerReceipt(card);
    if (!card.receiver_sent_at && card.delivery_date <= denverParts(new Date()).ymd) await sendReceiverEmail(card);
    return card;
  }
  await sendBuyerReceipt(card);
  if (card.delivery_date <= denverParts(new Date()).ymd) await sendReceiverEmail(card);
  return card;
}

/** Send scheduled cards due today (Denver). Called by daily cron + admin/gift page checks. */
export async function sendDueGiftCards(): Promise<number> {
  try {
    const today = denverParts(new Date()).ymd;
    const { data } = await getServiceClient().from("gift_cards").select("*")
      .eq("status", "active").is("receiver_sent_at", null).lte("delivery_date", today).order("delivery_date", { ascending: true }).limit(50);
    let sent = 0;
    for (const card of (data ?? []) as GiftCardRow[]) if (await sendReceiverEmail(card)) sent++;
    return sent;
  } catch { return 0; }
}
