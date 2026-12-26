// AUTO-READY SWEEP (owner's decision, 2026-11-30).
//
// Sami's team works from the Fresh KDS screens, so the website
// board's one-tap completion happens automatically: any paid
// as-soon-as-possible order still open 5 minutes after it was placed
// is completed — it leaves the website board, the track page shows
// Ready, and the customer gets the ready text, with the exact side
// effects of the chef's tap (lib/kitchenStatus shouldSendReadySms:
// pickup/curbside only, exactly once; delivery orders complete
// silently and keep their own delivery texts).
//
// Scheduled orders (a pickup time was chosen; scheduled_for is set)
// auto-complete 5 minutes AFTER their scheduled time (Sami,
// 2026-12-16: a 12:00 pickup still sitting in Orders at 12:01) —
// never before it, so a tomorrow order placed today stays put.
//
// There is no cron on the Hobby plan that runs every minute, so the
// sweep piggybacks on traffic that already polls constantly during
// service: the printer bridge's /api/bridge calls and the kitchen
// board's /api/kitchen/orders calls. A module-level throttle keeps
// it to one run per 30 s per server instance. Fully fail-soft: a
// sweep error is logged and never breaks the caller's request.

import { getServiceClient } from "./supabase/server";
import { smsPickupReady } from "./sms";
import { shouldSendReadySms } from "./kitchenStatus";

const AUTO_READY_AFTER_MS = 5 * 60 * 1000;
const MIN_SWEEP_INTERVAL_MS = 30 * 1000;
const ACTIVE_STATUSES = ["new", "accepted", "preparing", "ready"];

let lastSweepAt = 0;

export async function sweepAutoReady(): Promise<void> {
  const now = Date.now();
  if (now - lastSweepAt < MIN_SWEEP_INTERVAL_MS) return;
  lastSweepAt = now;
  try {
    const supabase = getServiceClient();
    const cutoff = new Date(now - AUTO_READY_AFTER_MS).toISOString();
    // AUDIT 2026-12-26: stale orders (>4h past their reference time)
    // must be excluded IN THE QUERY, not skipped after limit(5) —
    // five stale active orders otherwise filled every sweep forever
    // and newer orders never auto-completed / never got the ready
    // text. Two queries because the reference time differs: ASAP
    // counts from created_at, scheduled from scheduled_for (a
    // scheduled order placed yesterday for today must still sweep,
    // so created_at cannot be windowed for those).
    const staleBefore = new Date(now - 4 * 60 * 60 * 1000).toISOString();
    const base = () =>
      supabase
        .from("orders")
        .select("*")
        .in("payment_status", ["paid", "test_paid"])
        .in("kitchen_status", ACTIVE_STATUSES)
        .lt("created_at", cutoff);
    const [asap, scheduled] = await Promise.all([
      base()
        .is("scheduled_for", null)
        .gte("created_at", staleBefore)
        .order("created_at", { ascending: true })
        .limit(5),
      base()
        .gte("scheduled_for", staleBefore)
        .lt("scheduled_for", cutoff)
        .order("scheduled_for", { ascending: true })
        .limit(5),
    ]);
    if (asap.error || scheduled.error) {
      console.error("[auto-ready] query failed:", asap.error ?? scheduled.error);
      return;
    }
    const seen = new Set<number>();
    const data = [...(asap.data ?? []), ...(scheduled.data ?? [])].filter(
      (o) => !seen.has(o.id) && seen.add(o.id)
    );
    for (const order of data) {
      const ref = new Date(order.scheduled_for ?? order.created_at).getTime();
      if (!Number.isFinite(ref) || now - ref > 4 * 60 * 60 * 1000) continue;
      // Conditional flip: only the first completer wins, so a chef's
      // manual tap in the same moment can never double-text.
      const { data: done } = await supabase
        .from("orders")
        .update({ kitchen_status: "completed" })
        .eq("id", order.id)
        .in("kitchen_status", ACTIVE_STATUSES)
        .select("id")
        .maybeSingle();
      if (!done) continue;
      if (
        shouldSendReadySms(order.kitchen_status, "completed", order.fulfillment)
      ) {
        await smsPickupReady(
          order as Parameters<typeof smsPickupReady>[0]
        );
      }
    }
  } catch (err) {
    console.error("[auto-ready] sweep failed:", err);
  }
}
