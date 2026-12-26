// POST /api/track-order  { order_id, phone }
// Customer tracking. The order is returned ONLY when the phone's last 10
// digits match the phone used at checkout. The response is a sanitized
// view: no Stripe ids, no other customers' data, ever.

import { NextResponse } from "next/server";
import { getServiceClient, supabaseConfigured } from "@/lib/supabase/server";
import { denverMonthKey, formatMonthlyOrderNumber } from "@/lib/orderNumber";

export const dynamic = "force-dynamic";

function last10(phone: string): string {
  const digits = (phone || "").replace(/\D/g, "");
  return digits.slice(-10);
}

export async function POST(req: Request) {
  if (!supabaseConfigured()) {
    return NextResponse.json({ error: "not_configured" }, { status: 503 });
  }
  let orderId = 0;
  let phone = "";
  try {
    const body = (await req.json()) as { order_id?: number; phone?: string };
    orderId = Math.floor(Number(body.order_id));
    phone = String(body.phone ?? "");
  } catch {
    /* handled below */
  }
  if (!orderId || last10(phone).length < 10) {
    return NextResponse.json({ found: false }, { status: 400 });
  }
  const supabase = getServiceClient();
  // Optional columns are selected when they exist; until the matching
  // schema files run (stage3-schema.sql, then
  // service-fee-promo-schema.sql, then curbside-schema.sql), fall back
  // tier by tier to shorter column lists so tracking never breaks on a
  // not-yet-migrated DB.
  const baseCols =
    "id, customer_phone, items_json, subtotal_cents, tax_cents, delivery_fee_cents, tip_cents, total_cents, fulfillment, delivery_address, payment_status, kitchen_status, shipday_status, created_at";
  const stage3Cols = `${baseCols}, delivery_provider, delivery_status, delivery_markup_cents`;
  const feeCols = `${stage3Cols}, service_fee_cents, free_delivery`;
  const curbsideCols = `${feeCols}, car_description, customer_here_at`;
  // Live tracking (2026-11-23): DoorDash live-map URL + the house
  // driver's latest GPS fix — until live-tracking-schema.sql runs,
  // this select errors and the chain below falls back a tier.
  // scheduled_for rides the top tier too (column added by
  // admin-schema.sql); on a fallback tier it reads as null and the
  // track page simply shows no ⏰ line.
  const liveCols = `${curbsideCols}, delivery_tracking_url, driver_lat, driver_lng, driver_loc_at, scheduled_for`;
  // Monthly display number (#01 restarting each month) rides the top
  // tier; until monthly-order-number-schema.sql runs this select
  // errors and the chain falls back, showing the internal id.
  const monthlyCols = `${liveCols}, monthly_key, monthly_number`;
  let { data: order } = await supabase
    .from("orders")
    .select(monthlyCols)
    .eq("id", orderId)
    .maybeSingle();
  if (!order) {
    ({ data: order } = await supabase
      .from("orders")
      .select(liveCols)
      .eq("id", orderId)
      .maybeSingle());
  }
  if (!order) {
    ({ data: order } = await supabase
      .from("orders")
      .select(curbsideCols)
      .eq("id", orderId)
      .maybeSingle());
  }
  if (!order) {
    ({ data: order } = await supabase
      .from("orders")
      .select(feeCols)
      .eq("id", orderId)
      .maybeSingle());
  }
  if (!order) {
    ({ data: order } = await supabase
      .from("orders")
      .select(stage3Cols)
      .eq("id", orderId)
      .maybeSingle());
  }
  if (!order) {
    ({ data: order } = await supabase
      .from("orders")
      .select(baseCols)
      .eq("id", orderId)
      .maybeSingle());
  }
  const full = (order ?? null) as (typeof order & {
    delivery_provider?: string | null;
    delivery_status?: string | null;
    delivery_markup_cents?: number;
    service_fee_cents?: number;
    free_delivery?: boolean;
    car_description?: string | null;
    customer_here_at?: string | null;
    delivery_tracking_url?: string | null;
    driver_lat?: number | null;
    driver_lng?: number | null;
    driver_loc_at?: string | null;
    scheduled_for?: string | null;
    monthly_key?: string | null;
    monthly_number?: number | null;
  }) | null;

  let resolved = full;
  if (!resolved || last10(String(resolved.customer_phone ?? "")) !== last10(phone)) {
    // Customers see monthly #01, not internal id: try current/previous
    // Denver month monthly_number + phone.
    const now = new Date();
    const prev = new Date(now.getTime() - 32 * 24 * 3600 * 1000);
    for (const key of [denverMonthKey(now), denverMonthKey(prev)]) {
      const { data } = await supabase.from("orders").select(monthlyCols)
        .eq("monthly_key", key).eq("monthly_number", orderId).maybeSingle();
      if (data && last10(String((data as {customer_phone?:string}).customer_phone ?? "")) === last10(phone)) {
        resolved = data as typeof full; break;
      }
    }
  }
  if (!resolved || last10(String(resolved.customer_phone ?? "")) !== last10(phone)) {
    // Same answer for "no such order" and "wrong phone" — never leak which.
    return NextResponse.json({ found: false });
  }

  // AUDIT 2026-12-26: live-tracking data is only for a delivery
  // still in progress. The house driver's last GPS fix (often their
  // home) and the courier live-map link must not stay readable
  // forever behind order-number+phone, and a GPS fix older than
  // 30 minutes is not "live" — suppress it rather than showing a
  // stale pin. Fields stay present (null) so the page is unchanged.
  const trackRef = Math.max(
    Date.parse(String(resolved.created_at ?? "")) || 0,
    Date.parse(String(resolved.scheduled_for ?? "")) || 0
  );
  const deliveryActive =
    resolved.fulfillment === "delivery" &&
    !["delivered", "cancelled", "failed"].includes(
      String(resolved.delivery_status ?? "")
    ) &&
    resolved.kitchen_status !== "cancelled" &&
    (trackRef === 0 || Date.now() - trackRef < 48 * 60 * 60 * 1000);
  const gpsFresh =
    deliveryActive &&
    !!resolved.driver_loc_at &&
    Date.now() - (Date.parse(resolved.driver_loc_at) || 0) < 30 * 60 * 1000;

  return NextResponse.json({
    found: true,
    order: {
      id: resolved.id,
      // Monthly display number; id above stays the internal key.
      monthly_key: resolved.monthly_key ?? null,
      monthly_number: resolved.monthly_number ?? null,
      display_number: formatMonthlyOrderNumber({
        id: resolved.id,
        monthly_key: resolved.monthly_key ?? null,
        monthly_number: resolved.monthly_number ?? null,
      }),
      items: resolved.items_json,
      subtotal_cents: resolved.subtotal_cents,
      service_fee_cents: resolved.service_fee_cents ?? 0,
      tax_cents: resolved.tax_cents,
      delivery_fee_cents: resolved.delivery_fee_cents,
      delivery_markup_cents: resolved.delivery_markup_cents ?? 0,
      free_delivery: resolved.free_delivery ?? false,
      tip_cents: resolved.tip_cents,
      total_cents: resolved.total_cents,
      fulfillment: resolved.fulfillment,
      delivery_address: resolved.fulfillment === "delivery" ? resolved.delivery_address : null,
      // Curbside: the car text + whether the customer has tapped
      // "I'm here" yet (drives the button on the tracking page).
      car_description: resolved.fulfillment === "curbside" ? (resolved.car_description ?? null) : null,
      customer_here_at: resolved.customer_here_at ?? null,
      // Scheduled pickup ("for later", incl. one day ahead): the track
      // page shows the day + time so a tomorrow order never reads as
      // an order for today.
      scheduled_for: resolved.scheduled_for ?? null,
      payment_status: resolved.payment_status,
      kitchen_status: resolved.kitchen_status,
      shipday_status: resolved.shipday_status,
      // Stage 3: DoorDash delivery state for the tracking timeline.
      delivery_provider: resolved.delivery_provider ?? null,
      delivery_status: resolved.delivery_status ?? null,
      // Live tracking: DoorDash's live-map URL + the house driver's
      // latest GPS fix (delivery orders only).
      delivery_tracking_url: deliveryActive
        ? (resolved.delivery_tracking_url ?? null)
        : null,
      driver_lat: gpsFresh ? (resolved.driver_lat ?? null) : null,
      driver_lng: gpsFresh ? (resolved.driver_lng ?? null) : null,
      driver_loc_at: gpsFresh ? (resolved.driver_loc_at ?? null) : null,
      created_at: resolved.created_at,
    },
  });
}
