// Coupon WEEKEND5 (Sami, 2027-01-01): pickup only, promo-eligible
// food subtotal $100+ (family meals excluded, same as free soda),
// 5% off eligible food, expires Sunday Jan 3, 2027 6:45 PM
// America/Denver (pickup close). One use per phone number.
// Storage: no schema change — the coupon rides in items_json as a
// server-added $0 line (like free soda) and the money in the
// existing discount_cents column, so kitchen/printer/Fresh/Admin/
// email all show it and the one-use check scans paid orders.

export const WEEKEND5_CODE = "WEEKEND5";
export const WEEKEND5_ID = "coupon-weekend5";
export const WEEKEND5_MIN_CENTS = 10000;
export const WEEKEND5_PERCENT = 5;
/** Jan 3, 2027 18:45 MST (UTC-7) = Jan 4, 2027 01:45 UTC. */
export const WEEKEND5_EXPIRES_MS = Date.UTC(2027, 0, 4, 1, 45, 0);

export function normalizeCouponCode(raw: unknown): string {
  return typeof raw === "string" ? raw.trim().toUpperCase().slice(0, 32) : "";
}

export function isCouponId(id: string): boolean {
  return id === WEEKEND5_ID;
}

export function hasWeekend5(lines: { id?: string }[] | null | undefined): boolean {
  return !!lines?.some((l) => l.id === WEEKEND5_ID);
}

export type Weekend5Result =
  | { ok: true; discount_cents: number }
  | { ok: false; error: string };

/** Pure rule check, shared by Storefront preview and server routes.
 *  Threshold is checked BEFORE discount, so free-soda cans (4 at
 *  $100 pickup) never drop when 5% comes off. */
export function validateWeekend5(args: {
  code: string;
  fulfillment: string;
  eligible_subtotal_cents: number;
  now?: Date;
}): Weekend5Result {
  if (args.code !== WEEKEND5_CODE) {
    return { ok: false, error: "Coupon code not valid." };
  }
  if ((args.now ?? new Date()).getTime() > WEEKEND5_EXPIRES_MS) {
    return { ok: false, error: "Coupon WEEKEND5 expired Sunday Jan 3 at 6:45 PM." };
  }
  if (args.fulfillment === "delivery") {
    return { ok: false, error: "Coupon WEEKEND5 is pickup only." };
  }
  if (args.eligible_subtotal_cents < WEEKEND5_MIN_CENTS) {
    return {
      ok: false,
      error: "Coupon WEEKEND5 needs $100 or more of food for pickup (family meals do not count).",
    };
  }
  return {
    ok: true,
    discount_cents: Math.round(
      (args.eligible_subtotal_cents * WEEKEND5_PERCENT) / 100
    ),
  };
}

export interface CouponLine {
  id: string;
  name: string;
  qty: number;
  unit_price_cents: number;
  options?: { group: string; name: string; price_delta_cents: number }[];
  instructions?: string;
  line_total_cents: number;
}

export function weekend5Line(discount_cents: number): CouponLine {
  const dollars = (discount_cents / 100).toFixed(2);
  return {
    id: WEEKEND5_ID,
    name: `Coupon WEEKEND5 5% off -$${dollars}`,
    qty: 1,
    unit_price_cents: 0,
    line_total_cents: 0,
  };
}

/** Last 10 digits, so +1 / spaces / dashes all match one phone. */
export function normalizePhoneDigits(phone: string | null | undefined): string {
  const digits = String(phone ?? "").replace(/\D/g, "");
  return digits.length > 10 ? digits.slice(-10) : digits;
}

interface CouponCheckClient {
  from: (table: string) => {
    select: (cols: string) => {
      in: (col: string, vals: string[]) => {
        gte: (col: string, val: string) => {
          range: (
            from: number,
            to: number
          ) => PromiseLike<{
            data: { customer_phone: string | null; items_json: unknown }[] | null;
            error: { message?: string } | null;
          }>;
        };
      };
    };
  };
}

/**
 * One use per phone: true when a paid (or kiosk test_paid =
 * pay-at-counter) order since Jan 1, 2027 with this phone already
 * carries the WEEKEND5 line. Throws on DB error — callers fail
 * closed (reject coupon) rather than give a second discount.
 */
export async function weekend5AlreadyUsed(
  supabase: CouponCheckClient,
  phone: string
): Promise<boolean> {
  const target = normalizePhoneDigits(phone);
  if (target.length < 7) return true;
  const pageSize = 1000;
  for (let from = 0; ; from += pageSize) {
    const { data, error } = await supabase
      .from("orders")
      .select("customer_phone, items_json")
      .in("payment_status", ["paid", "test_paid"])
      .gte("created_at", "2027-01-01T00:00:00Z")
      .range(from, from + pageSize - 1);
    if (error) throw new Error(error.message ?? "coupon check failed");
    const rows = data ?? [];
    for (const row of rows) {
      if (normalizePhoneDigits(row.customer_phone) !== target) continue;
      const items = Array.isArray(row.items_json)
        ? (row.items_json as { id?: string }[])
        : [];
      if (hasWeekend5(items)) return true;
    }
    if (rows.length < pageSize) return false;
  }
}
