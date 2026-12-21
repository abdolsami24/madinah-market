// Monthly order numbers (owner's rule, 2026-12-21): the number the
// customer and kitchen see restarts at #01 every Denver calendar
// month. The internal orders.id never changes and stays the key for
// URLs, Stripe metadata, Shipday matching and every API — only the
// DISPLAYED number is monthly.
//
// Assignment happens in lib/orders.markOrderPaid for real paid orders
// only (never test_paid), stored as orders.monthly_key (YYYY-MM,
// Denver) + orders.monthly_number (see
// supabase/monthly-order-number-schema.sql). Until that migration
// runs — or for orders that never got a monthly number — every
// display falls back to the internal id, exactly as before.
//
// Pure helpers (no server-only imports) so browser components and API
// routes share the same formatting.

export interface MonthlyOrderRef {
  id: number;
  monthly_key?: string | null;
  monthly_number?: number | null;
}

/** "01", "12", "123" — monthly number padded to at least 2 digits,
 *  or the internal id when the order has no monthly number. */
export function monthlyOrderNumberValue(order: MonthlyOrderRef): string {
  const n = order.monthly_number;
  if (typeof n === "number" && Number.isFinite(n) && n > 0) {
    return String(Math.floor(n)).padStart(2, "0");
  }
  return String(order.id);
}

/** "#01" / "#12" / "#123", falling back to "#<internal id>". */
export function formatMonthlyOrderNumber(order: MonthlyOrderRef): string {
  return `#${monthlyOrderNumberValue(order)}`;
}

/** Denver calendar month key "YYYY-MM" for a moment in time. */
export function denverMonthKey(date: Date): string {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/Denver",
    year: "numeric",
    month: "2-digit",
  }).formatToParts(date);
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? "";
  return `${get("year")}-${get("month")}`;
}
