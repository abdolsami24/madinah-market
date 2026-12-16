// GET /api/kitchen/orders
// KITCHEN ONLY. Requires a valid Supabase Auth access token
// (Authorization: Bearer ...). Returns today's orders with full detail
// for the kitchen board. Without a login it refuses — the order list is
// never public.

import { NextResponse } from "next/server";
import { getServiceClient, supabaseConfigured, verifyKitchenUser } from "@/lib/supabase/server";
import { feedKitchenStatus } from "@/lib/kitchenStatus";
import { sweepAutoReady } from "@/lib/autoReady";
import { denverParts } from "@/lib/hours";

export const dynamic = "force-dynamic";

export async function GET(req: Request) {
  if (!supabaseConfigured()) {
    return NextResponse.json({ error: "Database is not configured." }, { status: 503 });
  }
  const user = await verifyKitchenUser(req);
  if (!user) {
    return NextResponse.json({ error: "Kitchen login required." }, { status: 401 });
  }
  // Auto-ready sweep (2026-11-30): complete 5-minute-old ASAP orders
  // before the feed is built, so the board reflects the completion in
  // this very response. Fail-soft inside.
  await sweepAutoReady();
  // Last 24 hours (server clock is UTC; Denver "today" orders must
  // never fall outside the window).
  const startIso = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
  const supabase = getServiceClient();
  const { data, error } = await supabase
    .from("orders")
    .select("*")
    // Today, by creation — PLUS anything scheduled for today or later.
    // One-day-ahead pickup (2026-11-26): a tomorrow order is created
    // today, so the created_at branch shows it right away; on its
    // pickup morning it was created *yesterday*, so the scheduled_for
    // branch is what keeps it on the board. Past orders satisfy
    // neither branch and drop off as before.
    .or(`created_at.gte.${startIso},scheduled_for.gte.${startIso}`)
    // Cleared orders DO come back now (owner, 2026-12-12): clearing
    // from Ready moves the order to the Completed tab instead of
    // making it disappear, so staff can look back at it if something
    // happens. The Completed tab empties itself at 9 PM Denver (see
    // the filter below); rows stay in Admin and reports forever.
    .order("created_at", { ascending: false })
    .limit(200);
  if (error) {
    console.error("[kitchen/orders] query failed:", error);
    return NextResponse.json({ error: "Could not load orders." }, { status: 500 });
  }
  // The board shows SUCCESSFULLY PAID orders only (Sami's rule,
  // 2026-12-03): unpaid orders — a customer still on the Stripe page,
  // or an abandoned checkout — never appear here at all, because an
  // "Awaiting payment" card confuses staff. This is a feed filter
  // only: the row is untouched, so the moment payment lands the order
  // appears (and prints / dispatches) exactly like any paid order.
  // Unpaid records stay visible in Admin → Orders.
  const nowParts = denverParts(new Date());
  const visible = (data ?? []).filter((o) => {
    if (o.payment_status !== "paid" && o.payment_status !== "test_paid") return false;
    if (o.kitchen_status === "cleared") {
      // Completed tab (owner, 2026-12-12): cleared orders stay
      // visible for the rest of the Denver day, then go away at
      // 9:00 PM Denver. Yesterday's cleared orders never return.
      if (nowParts.minutes >= 21 * 60) return false;
      if (denverParts(new Date(o.created_at)).ymd !== nowParts.ymd) return false;
    }
    return true;
  });
  // Hide Stripe's internal id from the board payload; staff never need
  // it. One-tap flow: paid orders are presented as "accepted" whatever
  // legacy in-progress status the row still holds (see lib/kitchenStatus)
  // — the database row itself is not rewritten here.
  const orders = visible.map((o) => ({
    ...o,
    stripe_session_id: undefined,
    kitchen_status: feedKitchenStatus(o),
  }));
  return NextResponse.json({ orders });
}
