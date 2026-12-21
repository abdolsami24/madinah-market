// GET /api/account/orders — the signed-in customer's own order history.
// Only orders linked to their account (orders.user_id) are returned, in a
// sanitized view — the same fields the tracking page shows.

import { NextResponse } from "next/server";
import { supabaseConfigured, verifyCustomerUser, getServiceClient } from "@/lib/supabase/server";
import { formatMonthlyOrderNumber } from "@/lib/orderNumber";

export const dynamic = "force-dynamic";

export async function GET(req: Request) {
  if (!supabaseConfigured()) {
    return NextResponse.json({ error: "not_configured" }, { status: 503 });
  }
  const user = await verifyCustomerUser(req);
  if (!user) {
    return NextResponse.json({ error: "Login required." }, { status: 401 });
  }
  const supabase = getServiceClient();
  // Monthly display number (#01 restarting each month) when the
  // monthly schema has run; pre-migration retry without it.
  const baseCols =
    "id, items_json, subtotal_cents, tax_cents, delivery_fee_cents, tip_cents, total_cents, fulfillment, delivery_address, payment_status, kitchen_status, shipday_status, created_at";
  const runQuery = async (cols: string) =>
    supabase
      .from("orders")
      .select(cols)
      .eq("user_id", user.id)
      .order("created_at", { ascending: false })
      .limit(50);
  let { data, error } = await runQuery(`${baseCols}, monthly_key, monthly_number`);
  if (error) {
    ({ data, error } = await runQuery(baseCols));
  }
  if (error) {
    console.error("[account/orders] query failed:", error);
    return NextResponse.json({ error: "Could not load your orders." }, { status: 500 });
  }
  const orders = ((data ?? []) as unknown as Record<string, unknown>[]).map(
    (o) => ({
      ...o,
      monthly_key: (o.monthly_key as string | null) ?? null,
      monthly_number: (o.monthly_number as number | null) ?? null,
      display_number: formatMonthlyOrderNumber({
        id: o.id as number,
        monthly_key: (o.monthly_key as string | null) ?? null,
        monthly_number: (o.monthly_number as number | null) ?? null,
      }),
    })
  );
  return NextResponse.json({ orders });
}
