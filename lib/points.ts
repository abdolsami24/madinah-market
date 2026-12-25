// Loyalty points — server-side only (service-role client).
// Rules (2026-11-16, revised by Sami 2026-11-23 and 2026-12-03):
// - Only signed-in customers (email or Google) earn or spend points.
// - Earn: 1 point per whole $2 of the PAID order total — always, from
//   the first order; the balance is visible right away.
// - Redeem: 50 points = $2.00 off, in whole 50-point blocks, never
//   more than the order subtotal — but ONLY when UNLOCKED: the
//   customer has spent $100+ on paid orders in the current calendar
//   month (America/Denver). The month total counts orders placed
//   before the current checkout, so the crossing order itself does
//   not get the discount — the next one does. Each month re-locks.
// - Expiry: points die 12 months after the day they are earned. The
//   spendable balance comes from a FIFO replay of the ledger (below).
// - A cancelled order refunds its redeemed points and reverses its
//   earned points. Every movement is one ledger row.
// - Idempotent: unique (order_id, reason) index makes re-runs no-ops.

import { getServiceClient } from "./supabase/server";
import { getStripe, stripeConfigured } from "./stripe";

export const POINTS_PER_BLOCK = 50;
export const BLOCK_VALUE_CENTS = 200; // $2.00
/** Cents of PAID order total that earn one point. */
export const EARN_CENTS_PER_POINT = 200; // $2.00

/** Points die this many months after the day they are earned. */
export const POINTS_EXPIRY_MONTHS = 12;
/** Paid spend in one calendar month that unlocks redemption. */
export const UNLOCK_TARGET_CENTS = 10000; // $100.00
/** Loyalty months follow the restaurant's calendar. */
export const LOYALTY_TIMEZONE = "America/Denver";

interface LedgerRow {
  id: number;
  order_id: number | null;
  delta: number;
  reason: string;
  created_at: string;
}

async function loadLedger(userId: string): Promise<LedgerRow[]> {
  const supabase = getServiceClient();
  const { data, error } = await supabase
    .from("points_ledger")
    .select("id, order_id, delta, reason, created_at")
    .eq("user_id", userId)
    .order("created_at", { ascending: true })
    .order("id", { ascending: true })
    .limit(10000);
  if (error) throw error;
  return (data as LedgerRow[]) ?? [];
}

interface PointsBucket {
  orderId: number | null;
  atMs: number;
  remaining: number;
}

export interface PointsExpiry {
  points: number;
  expiresAt: string; // ISO instant
}

export interface PointsStatus {
  /** Spendable points right now (unexpired; usable when unlocked). */
  balance: number;
  /** Paid spend in the current loyalty month (Denver calendar). */
  monthSpentCents: number;
  unlockTargetCents: number;
  unlocked: boolean;
  remainingToUnlockCents: number;
  /** The next chunk of points to expire, if any. */
  nextExpiry: PointsExpiry | null;
}

function addMonthsMs(ms: number, months: number): number {
  const d = new Date(ms);
  d.setUTCMonth(d.getUTCMonth() + months);
  return d.getTime();
}

/**
 * FIFO replay of the ledger into earn buckets: redeems consume the
 * oldest points first; a cancellation refund restores exactly the
 * buckets its order's redeem consumed; an earn reversal drains its
 * own order's bucket first. Returns the buckets in earn order.
 */
function computeBuckets(rows: LedgerRow[]): PointsBucket[] {
  const buckets: PointsBucket[] = [];
  const consumptionByOrder = new Map<
    number,
    { bucket: PointsBucket; amount: number }[]
  >();
  const consume = (n: number, atMs: number, recordFor?: number) => {
    let left = n;
    const record: { bucket: PointsBucket; amount: number }[] = [];
    for (const b of buckets) {
      if (left <= 0) break;
      if (b.remaining <= 0) continue;
      // Expired buckets are already gone: a redeem must never eat
      // them first and thereby preserve younger points past their
      // own expiry (that inflated the spendable balance).
      if (addMonthsMs(b.atMs, POINTS_EXPIRY_MONTHS) <= atMs) continue;
      const take = Math.min(b.remaining, left);
      b.remaining -= take;
      left -= take;
      record.push({ bucket: b, amount: take });
    }
    if (recordFor != null) consumptionByOrder.set(recordFor, record);
  };
  for (const row of rows) {
    const atMs = new Date(row.created_at).getTime();
    if (row.reason === "earn" && row.delta > 0) {
      buckets.push({ orderId: row.order_id, atMs, remaining: row.delta });
    } else if (row.reason === "redeem" && row.delta < 0) {
      consume(-row.delta, atMs, row.order_id ?? undefined);
    } else if (row.reason === "refund" && row.delta > 0) {
      // Restore the buckets this order's redeem consumed, newest first.
      let left = row.delta;
      const hasRecordedRedeem =
        row.order_id != null && consumptionByOrder.has(row.order_id);
      const consumed =
        (row.order_id != null
          ? consumptionByOrder.get(row.order_id)
          : undefined) ?? [];
      for (let i = consumed.length - 1; i >= 0 && left > 0; i--) {
        const give = Math.min(consumed[i].amount, left);
        consumed[i].bucket.remaining += give;
        consumed[i].amount -= give;
        left -= give;
      }
      if (left > 0 && !hasRecordedRedeem) {
        // Defensive: a refund whose redeem row is absent from the
        // loaded ledger becomes a fresh bucket dated at the refund.
        // A recorded redeem that consumed less than the refund (the
        // concurrent-checkout overdraw redeemPointsForOrder refunds)
        // must NOT mint the shortfall back as new points — that
        // resurrected the very points the winning checkout spent.
        buckets.push({ orderId: row.order_id, atMs, remaining: left });
      }
    } else if (row.reason === "reversal" && row.delta < 0) {
      let left = -row.delta;
      const own = buckets.find(
        (b) => b.orderId === row.order_id && b.remaining > 0
      );
      if (own) {
        const take = Math.min(own.remaining, left);
        own.remaining -= take;
        left -= take;
      }
      if (left > 0) consume(left, atMs);
    } else if (row.delta !== 0) {
      // Unknown future reason — keep the raw-sum behavior sane.
      if (row.delta > 0) {
        buckets.push({ orderId: row.order_id, atMs, remaining: row.delta });
      } else {
        consume(-row.delta, atMs);
      }
    }
  }
  return buckets;
}

function spendableFromBuckets(
  buckets: PointsBucket[],
  nowMs: number
): { balance: number; nextExpiry: PointsExpiry | null } {
  let balance = 0;
  let nextExpiry: PointsExpiry | null = null;
  for (const b of buckets) {
    if (b.remaining <= 0) continue;
    const expiresMs = addMonthsMs(b.atMs, POINTS_EXPIRY_MONTHS);
    if (expiresMs <= nowMs) continue; // expired — gone
    balance += b.remaining;
    if (!nextExpiry) {
      nextExpiry = {
        points: b.remaining,
        expiresAt: new Date(expiresMs).toISOString(),
      };
    }
  }
  return { balance, nextExpiry };
}

function denverOffsetMs(d: Date): number {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: LOYALTY_TIMEZONE,
    hour12: false,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  }).formatToParts(d);
  const get = (t: string) => Number(parts.find((p) => p.type === t)!.value);
  const wallAsUtc = Date.UTC(
    get("year"),
    get("month") - 1,
    get("day"),
    get("hour") % 24,
    get("minute"),
    get("second")
  );
  return wallAsUtc - Math.floor(d.getTime() / 1000) * 1000;
}

/** [start, end) UTC instants of the Denver calendar month holding `now`. */
export function loyaltyMonthWindow(now: Date): { start: Date; end: Date } {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: LOYALTY_TIMEZONE,
    year: "numeric",
    month: "numeric",
  }).formatToParts(now);
  const year = Number(parts.find((p) => p.type === "year")!.value);
  const month = Number(parts.find((p) => p.type === "month")!.value); // 1–12
  const monthStartUtc = (y: number, m: number): Date => {
    let guess = Date.UTC(y, m - 1, 1, 0, 0, 0);
    for (let i = 0; i < 3; i++) {
      const corrected =
        Date.UTC(y, m - 1, 1, 0, 0, 0) - denverOffsetMs(new Date(guess));
      if (corrected === guess) break;
      guess = corrected;
    }
    return new Date(guess);
  };
  const start = monthStartUtc(year, month);
  const end =
    month === 12 ? monthStartUtc(year + 1, 1) : monthStartUtc(year, month + 1);
  return { start, end };
}

/** Paid spend in the current loyalty month (cancelled orders excluded). */
export async function getMonthSpentCents(
  userId: string,
  now = new Date()
): Promise<number> {
  const { start, end } = loyaltyMonthWindow(now);
  const supabase = getServiceClient();
  const { data, error } = await supabase
    .from("orders")
    .select("total_cents, kitchen_status")
    .eq("user_id", userId)
    .in("payment_status", ["paid", "test_paid"])
    .gte("created_at", start.toISOString())
    .lt("created_at", end.toISOString())
    .limit(10000);
  if (error) throw error;
  return (data ?? []).reduce(
    (sum, r) =>
      sum + (r.kitchen_status === "cancelled" ? 0 : (r.total_cents as number)),
    0
  );
}

/**
 * Give back points held by checkouts abandoned >30 minutes ago.
 * Web sessions expire at 30 min (webhook refunds), but an app
 * PaymentIntent never expires on its own: without this, dismissing
 * PaymentSheet locked the redeemed points forever. The provider
 * payment is verified dead (session expired / PI canceled here)
 * BEFORE refunding, so a refunded discount can never still be paid
 * for (double-spend). Fail-soft: any error leaves points untouched.
 */
async function restoreStalePointsForUser(userId: string): Promise<void> {
  try {
    const supabase = getServiceClient();
    const cutoff = new Date(Date.now() - 30 * 60_000).toISOString();
    const { data, error } = await supabase
      .from("orders")
      .select("id, stripe_session_id")
      .eq("user_id", userId)
      .eq("payment_status", "unpaid")
      .gt("points_redeemed", 0)
      .lt("created_at", cutoff)
      .limit(10);
    if (error || !data) return;
    for (const row of data) {
      const orderId = row.id as number;
      const sid = String(row.stripe_session_id ?? "");
      if (sid && !stripeConfigured()) continue; // cannot verify — keep held
      if (sid.startsWith("cs_")) {
        try {
          const s = await getStripe().checkout.sessions.retrieve(sid);
          // open = still payable; complete+unpaid = async payment
          // pending; complete+paid = webhook finalizes. Only an
          // expired session is provably dead.
          if (s.status !== "expired") continue;
        } catch { continue; }
      } else if (sid.startsWith("pi_")) {
        try {
          const pi = await getStripe().paymentIntents.retrieve(sid);
          if (pi.status === "succeeded" || pi.status === "processing") continue;
          if (pi.status !== "canceled") {
            try { await getStripe().paymentIntents.cancel(sid); }
            catch { continue; }
          }
        } catch { continue; }
      }
      // No provider link (session/PI creation failed after redeem,
      // or its link update failed and checkout canceled it): no
      // payable payment exists for this order.
      await refundPointsForOrder(orderId).catch(() => {});
    }
  } catch { /* fail-soft */ }
}

/** The full loyalty picture for one customer (balance + unlock gate). */
export async function getPointsStatus(userId: string): Promise<PointsStatus> {
  await restoreStalePointsForUser(userId);
  const now = new Date();
  const [rows, monthSpentCents] = await Promise.all([
    loadLedger(userId),
    getMonthSpentCents(userId, now),
  ]);
  const { balance, nextExpiry } = spendableFromBuckets(
    computeBuckets(rows),
    now.getTime()
  );
  const unlocked = monthSpentCents >= UNLOCK_TARGET_CENTS;
  return {
    balance,
    monthSpentCents,
    unlockTargetCents: UNLOCK_TARGET_CENTS,
    unlocked,
    remainingToUnlockCents: Math.max(0, UNLOCK_TARGET_CENTS - monthSpentCents),
    nextExpiry,
  };
}

/** Spendable (unexpired) points — expiry-aware since 2026-11-23. */
export async function getPointsBalance(userId: string): Promise<number> {
  const rows = await loadLedger(userId);
  return spendableFromBuckets(computeBuckets(rows), Date.now()).balance;
}

/** How much of a balance can be applied to a subtotal, in whole blocks. */
export function redemptionFor(
  balance: number,
  subtotal_cents: number
): { blocks: number; points: number; discount_cents: number } {
  const blocks = Math.min(
    Math.floor(Math.max(balance, 0) / POINTS_PER_BLOCK),
    Math.floor(subtotal_cents / BLOCK_VALUE_CENTS)
  );
  return {
    blocks,
    points: blocks * POINTS_PER_BLOCK,
    discount_cents: blocks * BLOCK_VALUE_CENTS,
  };
}

async function insertLedgerRow(
  userId: string,
  orderId: number,
  delta: number,
  reason: "earn" | "redeem" | "refund" | "reversal"
): Promise<boolean> {
  const supabase = getServiceClient();
  const { error } = await supabase
    .from("points_ledger")
    .insert({ user_id: userId, order_id: orderId, delta, reason });
  if (error) {
    // 23505 = unique violation: this movement was already recorded.
    if ((error as { code?: string }).code === "23505") return false;
    throw error;
  }
  return true;
}

/** Called when an order becomes paid. Awards points to its account owner. */
export async function earnPointsForPaidOrder(order: {
  id: number;
  user_id?: string | null;
  total_cents: number;
}): Promise<void> {
  if (!order.user_id) return; // guests earn nothing
  const points = Math.floor(order.total_cents / EARN_CENTS_PER_POINT);
  if (points <= 0) return;
  await insertLedgerRow(order.user_id, order.id, points, "earn");
}

/**
 * Spends points at checkout. The caller validated the balance, but
 * that read is not atomic with this insert: two concurrent checkouts
 * (two tabs / double-tap / web+app) could both pass the balance
 * check and both take the discount for the same points. So after
 * inserting, replay the ledger up to THIS redeem: if the spendable
 * balance at that point did not cover it, this checkout is the
 * overdraw — refund its redeem and throw, and the caller aborts
 * before any payment session exists (restoring any gift hold).
 * The earlier redeem is untouched, so exactly one discount stands.
 */
export async function redeemPointsForOrder(
  userId: string,
  orderId: number,
  points: number
): Promise<void> {
  if (points <= 0) return;
  const inserted = await insertLedgerRow(userId, orderId, -points, "redeem");
  if (!inserted) return; // already recorded for this order (retry)
  const rows = await loadLedger(userId);
  const idx = rows.findIndex(
    (r) => r.order_id === orderId && r.reason === "redeem"
  );
  if (idx === -1) return;
  const atMs = new Date(rows[idx].created_at).getTime();
  const { balance } = spendableFromBuckets(
    computeBuckets(rows.slice(0, idx)),
    atMs
  );
  if (balance < points) {
    await insertLedgerRow(userId, orderId, points, "refund").catch((err) =>
      console.error("[points] overdraw refund failed:", err)
    );
    throw new Error("Points balance changed — not enough points for this discount.");
  }
}

/**
 * Refund ONLY the points an order redeemed (never reverse earnings) —
 * for an order that will never be paid: its Stripe session expired or
 * session/PaymentIntent creation failed after the redeem was recorded.
 * Idempotent (unique order+reason) and guarded to still-unpaid orders,
 * so a late/duplicate expiry event can never refund a paid order.
 */
export async function refundPointsForOrder(orderId: number): Promise<void> {
  const supabase = getServiceClient();
  const { data: order } = await supabase
    .from("orders")
    .select("user_id, points_redeemed, payment_status")
    .eq("id", orderId)
    .maybeSingle();
  if (!order?.user_id) return;
  if (order.payment_status !== "unpaid") return;
  // Refund ONLY an actual ledger redeem. orders.points_redeemed is
  // written at order creation, BEFORE redeemPointsForOrder runs —
  // a checkout that aborted in between (gift failure, crash, redeem
  // insert error) left points_redeemed > 0 with no points deducted,
  // and refunding from that column minted fresh points out of thin
  // air (computeBuckets treats a redeem-less refund as a new bucket).
  const { data: redeemRow } = await supabase
    .from("points_ledger")
    .select("delta")
    .eq("order_id", orderId)
    .eq("user_id", order.user_id as string)
    .eq("reason", "redeem")
    .maybeSingle();
  if (redeemRow && (redeemRow.delta as number) < 0) {
    await insertLedgerRow(
      order.user_id as string,
      orderId,
      -(redeemRow.delta as number),
      "refund"
    );
  }
}

/**
 * On cancellation: refund any points the order redeemed, and reverse any
 * points it earned. Both idempotent.
 */
export async function reversePointsForCancelledOrder(orderId: number): Promise<void> {
  const supabase = getServiceClient();
  const { data: order } = await supabase
    .from("orders")
    .select("user_id, points_redeemed")
    .eq("id", orderId)
    .maybeSingle();
  if (!order?.user_id) return;
  const userId = order.user_id as string;

  // Same mint guard as refundPointsForOrder: cancelling an unpaid
  // checkout that never recorded its redeem must not refund points
  // that were never deducted. Refund the ledger redeem, if any.
  const { data: redeemRow } = await supabase
    .from("points_ledger")
    .select("delta")
    .eq("order_id", orderId)
    .eq("user_id", userId)
    .eq("reason", "redeem")
    .maybeSingle();
  if (redeemRow && (redeemRow.delta as number) < 0) {
    await insertLedgerRow(userId, orderId, -(redeemRow.delta as number), "refund");
  }
  const { data: earnRow } = await supabase
    .from("points_ledger")
    .select("delta")
    .eq("order_id", orderId)
    .eq("reason", "earn")
    .maybeSingle();
  if (earnRow && (earnRow.delta as number) > 0) {
    await insertLedgerRow(userId, orderId, -(earnRow.delta as number), "reversal");
  }
}

export interface PointsHistoryRow {
  id: number;
  order_id: number | null;
  delta: number;
  reason: string;
  created_at: string;
}

export async function getPointsHistory(
  userId: string,
  limit = 30
): Promise<PointsHistoryRow[]> {
  const supabase = getServiceClient();
  const { data, error } = await supabase
    .from("points_ledger")
    .select("id, order_id, delta, reason, created_at")
    .eq("user_id", userId)
    .order("created_at", { ascending: false })
    .limit(limit);
  if (error) throw error;
  return (data as PointsHistoryRow[]) ?? [];
}
