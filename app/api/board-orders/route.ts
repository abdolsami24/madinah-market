// GET /api/board-orders
// PUBLIC, SAFE feed for the customer TV board. Returns ONLY: id,
// kitchen_status, payment_status, fulfillment, created_at, plus the
// monthly display number — never names, phones, addresses or prices.
// (Fulfillment rides along so the board can mark curbside orders and
// word its READY flash for them.)
//
// Real-launch rule: only PAID orders from the last 4 hours; cancelled
// never appears. When NEXT_PUBLIC_BOARD_TEST_MODE=true the rule is
// relaxed for testing (all of today's active orders, any payment state).
//
// One-tap kitchen flow: staff complete an order with a single tap, which
// would make it vanish here instantly — so a paid order completed in the
// last 15 minutes (by created_at; there is no completed_at column) is
// still shown as READY, giving the customer time to see their number
// before it clears itself.

import { NextResponse } from "next/server";
import { getServiceClient, supabaseConfigured } from "@/lib/supabase/server";
import { formatMonthlyOrderNumber } from "@/lib/orderNumber";

export const dynamic = "force-dynamic";

interface BoardRow {
  id: number;
  kitchen_status: string;
  payment_status: string;
  fulfillment: string;
  created_at: string;
  monthly_key?: string | null;
  monthly_number?: number | null;
  scheduled_for?: string | null;
}

export async function GET() {
  if (!supabaseConfigured()) {
    return NextResponse.json({ orders: [] });
  }
  const testMode = process.env.NEXT_PUBLIC_BOARD_TEST_MODE === "true";
  const supabase = getServiceClient();
  // Monthly display number (#01 restarting each month) when the
  // monthly schema has run; the board shows display_number and the
  // internal id stays only as the row key. Pre-migration the first
  // query errors and we retry without the monthly columns.
  const baseCols = "id, kitchen_status, payment_status, fulfillment, created_at";
  const monthlyCols = `${baseCols}, monthly_key, monthly_number, scheduled_for`;

  const runActiveQuery = async (cols: string) => {
    let query = supabase
      .from("orders")
      .select(cols)
      // 'cleared' is finished too — it used to leak back onto the TV
      // as an active order after staff cleared it in the kitchen.
      .not("kitchen_status", "in", '("completed","cancelled","cleared")')
      .order("created_at", { ascending: true })
      .limit(60);
    if (testMode) {
      const startOfDay = new Date();
      startOfDay.setHours(0, 0, 0, 0);
      query = query.gte("created_at", startOfDay.toISOString());
    } else {
      const fourHoursAgo = new Date(Date.now() - 4 * 60 * 60 * 1000);
      query = query
        .eq("payment_status", "paid")
        .gte("created_at", fourHoursAgo.toISOString());
    }
    return query;
  };

  let { data, error } = await runActiveQuery(monthlyCols);
  if (error) {
    ({ data, error } = await runActiveQuery(baseCols));
  }
  if (error) {
    console.error("[board-orders] query failed:", error);
    return NextResponse.json({ orders: [] });
  }

  const fifteenMinAgo = new Date(Date.now() - 15 * 60 * 1000).toISOString();
  const runDoneQuery = async (cols: string) =>
    supabase
      .from("orders")
      .select(cols)
      .eq("kitchen_status", "completed")
      .in("payment_status", ["paid", "test_paid"])
      .gte("created_at", fifteenMinAgo)
      .order("created_at", { ascending: true })
      .limit(60);
  let { data: doneData, error: doneError } = await runDoneQuery(monthlyCols);
  if (doneError) {
    ({ data: doneData } = await runDoneQuery(baseCols));
  }
  const doneAsReady = ((doneData ?? []) as unknown as BoardRow[]).map((o) => ({
    ...o,
    kitchen_status: "ready",
  }));

  // A future scheduled pickup is not "being prepared" yet — keep it
  // off the TV until its time (it appears then, and auto-ready
  // completes it 5 minutes after the scheduled time).
  const activeNow = ((data ?? []) as unknown as BoardRow[]).filter(
    (o) =>
      !o.scheduled_for || new Date(o.scheduled_for).getTime() <= Date.now()
  );
  const orders = [...activeNow, ...doneAsReady]
    .sort((a, b) => String(a.created_at).localeCompare(String(b.created_at)))
    .map((o) => ({
      id: o.id,
      kitchen_status: o.kitchen_status,
      payment_status: o.payment_status,
      fulfillment: o.fulfillment,
      created_at: o.created_at,
      monthly_key: o.monthly_key ?? null,
      monthly_number: o.monthly_number ?? null,
      display_number: formatMonthlyOrderNumber(o),
    }));
  return NextResponse.json({ orders, test_mode: testMode });
}
