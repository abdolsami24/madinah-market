// Owner order-notification email — best-effort, never blocks an order.
// If EMAIL_API_URL + EMAIL_API_KEY are set (for example a Resend-style HTTP
// API that accepts {from, to, subject, text}), the email is sent through it.
// The sender is EMAIL_FROM (default: Madinah Market <orders@taqwaacenter.com>).
// Otherwise only the subject is logged (2026-12-26: bodies carry customer
// PII and must not land in server logs) and the caller sees false.

import { formatCents } from "./menu";
import { displayDrinkLabel } from "./drinkLabel";
import { formatMonthlyOrderNumber } from "./orderNumber";
import { formatPickupWhenLabel } from "./hours";

export interface NotifyOrder {
  id: number;
  customer_name: string | null;
  customer_phone: string | null;
  fulfillment: string;
  delivery_address: string | null;
  /** Curbside: the customer's car (absent until curbside-schema.sql). */
  car_description?: string | null;
  /** Order-level checkout note (absent until order-note-schema.sql). */
  note?: string | null;
  items_json: {
    name: string;
    qty: number;
    line_total_cents: number;
    options?: { group?: string; name: string }[];
    instructions?: string;
  }[];
  subtotal_cents: number;
  /** General Service Fee charged on the order (0 when off). */
  service_fee_cents?: number;
  tax_cents: number;
  delivery_fee_cents: number;
  /** Stage 3: the restaurant's extra delivery markup, if any. */
  delivery_markup_cents?: number;
  /** True when the Free Delivery promotion zeroed the delivery charge. */
  free_delivery?: boolean;
  tip_cents: number;
  total_cents: number;
  /** Loyalty discount already subtracted from total_cents. */
  discount_cents?: number;
  points_redeemed?: number;
  /** Gift-card amount applied; card paid total_cents minus this. */
  gift_card_cents?: number;
  scheduled_for?: string | null;
  payment_status: string;
  /** Monthly display number — absent until the monthly schema runs. */
  monthly_key?: string | null;
  monthly_number?: number | null;
}

export async function notifyOwner(order: NotifyOrder): Promise<void> {
  const subject = `Madinah Market — New ${order.fulfillment} order ${formatMonthlyOrderNumber(order)} (${formatCents(
    order.total_cents
  )})`;
  const lines = (order.items_json ?? [])
    .flatMap((l) => [
      `  ${l.qty} x ${l.name} — ${formatCents(l.line_total_cents)}`,
      ...(l.options ?? []).map((o) => `      + ${displayDrinkLabel(o.name)}`),
      ...(l.instructions?.trim() ? [`      Note: ${l.instructions.trim()}`] : []),
    ])
    .join("\n");
  const text = [
    `New order ${formatMonthlyOrderNumber(order)} — ${order.fulfillment.toUpperCase()} (${order.payment_status})`,
    `Customer: ${order.customer_name ?? "-"}  Phone: ${order.customer_phone ?? "-"}`,
    order.note?.trim() ? `Note: ${order.note.trim()}` : "",
    order.scheduled_for
      ? `Scheduled pickup: ${formatPickupWhenLabel(order.scheduled_for)}`
      : "",
    order.fulfillment === "delivery" ? `Delivery address: ${order.delivery_address ?? "-"}` : "",
    order.fulfillment === "curbside"
      ? `Car (curbside): ${order.car_description ?? "-"}`
      : "",
    "",
    "Items:",
    lines,
    "",
    `Subtotal: ${formatCents(order.subtotal_cents)}`,
    (order.discount_cents ?? 0) > 0
      ? `${order.items_json?.some((l) => l.name.startsWith("Coupon WEEKEND5")) ? "Coupon WEEKEND5 discount" : "Loyalty discount"}${order.points_redeemed ? ` (${order.points_redeemed} pts)` : ""}: -${formatCents(order.discount_cents ?? 0)}`
      : "",
    (order.service_fee_cents ?? 0) > 0
      ? `Service fee: ${formatCents(order.service_fee_cents ?? 0)}`
      : "",
    `Tax (8%): ${formatCents(order.tax_cents)}`,
    // One merged delivery line (DoorDash fee + extra markup), FREE
    // when the Free Delivery promotion applied.
    order.fulfillment === "delivery" && order.free_delivery
      ? "Delivery fee: FREE (promotion)"
      : order.delivery_fee_cents + (order.delivery_markup_cents ?? 0) > 0
        ? `Delivery fee: ${formatCents(
            order.delivery_fee_cents + (order.delivery_markup_cents ?? 0)
          )}`
        : "",
    order.tip_cents > 0 ? `Tip: ${formatCents(order.tip_cents)}` : "",
    `TOTAL: ${formatCents(order.total_cents)}`,
    (order.gift_card_cents ?? 0) > 0
      ? `Gift card: -${formatCents(order.gift_card_cents ?? 0)}`
      : "",
    (order.gift_card_cents ?? 0) > 0
      ? `Paid by card: ${formatCents(Math.max(0, order.total_cents - (order.gift_card_cents ?? 0)))}`
      : "",
  ]
    .filter(Boolean)
    .join("\n");

  await sendOwnerEmail(subject, text);
}

// Subjects/recipients can carry customer-typed names (gift cards):
// never let CR/LF reach a mail header.
const cleanHeader = (v: string) => v.replace(/[\r\n]+/g, " ").trim();

/**
 * Send a plain-text email to the owner (order alerts, daily report).
 * Returns true only when the API accepted it. Timeout + status check
 * (audit 2026-12-25): this fetch used to have neither, so a hung
 * email API hung markOrderPaid BEFORE delivery dispatch / Fresh KDS
 * / confirmation SMS ran, and an API rejection (bad key, unverified
 * sender) silently swallowed every owner alert and daily report.
 */
export async function sendOwnerEmail(subject: string, text: string): Promise<boolean> {
  const to = process.env.OWNER_NOTIFICATION_EMAIL || "Abdolsami@yahoo.com";
  const apiUrl = process.env.EMAIL_API_URL;
  const apiKey = process.env.EMAIL_API_KEY;
  const from = process.env.EMAIL_FROM || "Madinah Market <orders@taqwaacenter.com>";
  if (apiUrl && apiKey) {
    try {
      const res = await fetch(apiUrl, {
        method: "POST",
        signal: AbortSignal.timeout(10000),
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${apiKey}` },
        body: JSON.stringify({
          from,
          to: cleanHeader(to),
          subject: cleanHeader(subject),
          text,
        }),
      });
      if (res.ok) return true;
      console.error("[owner-email] API error", res.status, "— falling back to log");
    } catch (err) {
      console.error("[owner-email] send failed, falling back to log:", err);
    }
  }
  // AUDIT 2026-12-26: never log the body — owner alerts carry the
  // customer's name, phone, delivery address and notes, and server
  // logs are not the owner's mailbox. Subject only (it carries the
  // order number/total, no customer PII).
  console.error(
    `[owner-email] NOT sent (email API unconfigured/failed). Subject: ${cleanHeader(subject)}`
  );
  return false;
}

/** Send email to any recipient via the same API. Returns true if handed to API. */
export async function sendEmail(to: string, subject: string, text: string, html?: string): Promise<boolean> {
  const apiUrl = process.env.EMAIL_API_URL;
  const apiKey = process.env.EMAIL_API_KEY;
  const from = process.env.EMAIL_FROM || "Madinah Market <orders@taqwaacenter.com>";
  if (!apiUrl || !apiKey) { console.error("[email] not configured; email NOT sent to", to, "subject:", subject); return false; }
  try {
    const res = await fetch(apiUrl, { method: "POST", signal: AbortSignal.timeout(10000),
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${apiKey}` },
      body: JSON.stringify({ from, to: cleanHeader(to), subject: cleanHeader(subject), text, ...(html ? { html } : {}) }) });
    if (!res.ok) { console.error("[email] API error", res.status); return false; }
    return true;
  } catch (err) { console.error("[email] send failed:", err); return false; }
}
