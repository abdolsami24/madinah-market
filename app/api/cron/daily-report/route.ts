// Daily owner report email — Sami asked 2026-12-11 for an automatic
// daily report to his email. Vercel Cron (vercel.json) calls this
// every morning; it emails yesterday's numbers (Denver calendar day):
// paid orders + sales, pickup/delivery split, top dishes, new
// rewards members, points issued.
//
// Auth: CRON_SECRET must be set in Vercel; Vercel Cron sends it as
// a Bearer credential and we require it. In production a missing
// CRON_SECRET fails closed (the x-vercel-cron header is spoofable,
// so it is only accepted in development). The report only ever
// goes to the owner's email.

import { NextResponse } from "next/server";
import { getServiceClient, supabaseConfigured } from "@/lib/supabase/server";
import { sendOwnerEmail } from "@/lib/email";
import { formatCents } from "@/lib/menu";
import { sendDueGiftCards } from "@/lib/giftCard";

export const dynamic = "force-dynamic";

/** Offset (ms) of a timezone from UTC at the given instant. */
function tzOffsetMs(date: Date, timeZone: string): number {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    hour12: false,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  }).formatToParts(date);
  const p: Record<string, string> = {};
  for (const part of parts) p[part.type] = part.value;
  const asUtc = Date.UTC(
    Number(p.year),
    Number(p.month) - 1,
    Number(p.day),
    Number(p.hour) % 24,
    Number(p.minute),
    Number(p.second)
  );
  return asUtc - date.getTime();
}

/** UTC instant of Denver midnight on a YYYY-MM-DD Denver date. */
function denverMidnightUtc(dateStr: string): Date {
  const [y, m, d] = dateStr.split("-").map(Number);
  const noonUtc = new Date(Date.UTC(y, m - 1, d, 12));
  const offset = tzOffsetMs(noonUtc, "America/Denver");
  return new Date(Date.UTC(y, m - 1, d) - offset);
}

/** Yesterday in Denver: [start, end) UTC instants + the date label. */
function denverYesterday(now = new Date()) {
  const todayStr = new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/Denver",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(now);
  const [y, m, d] = todayStr.split("-").map(Number);
  const yesterdayStr = new Date(Date.UTC(y, m - 1, d - 1))
    .toISOString()
    .slice(0, 10);
  return {
    start: denverMidnightUtc(yesterdayStr),
    end: denverMidnightUtc(todayStr),
    label: yesterdayStr,
  };
}

interface ReportOrder {
  fulfillment: string;
  items_json: { name: string; qty: number }[] | null;
  subtotal_cents: number;
  tax_cents: number;
  delivery_fee_cents: number;
  tip_cents: number;
  total_cents: number;
  payment_status: string;
}

export async function GET(req: Request) {
  const secret = process.env.CRON_SECRET;
  const authorized = secret
    ? req.headers.get("authorization") === `Bearer ${secret}`
    : process.env.NODE_ENV !== "production" &&
      req.headers.get("x-vercel-cron") === "1";
  if (!authorized) {
    return NextResponse.json({ ok: false, error: "unauthorized" }, { status: 401 });
  }
  if (!supabaseConfigured()) {
    return NextResponse.json({ ok: false, error: "not configured" }, { status: 503 });
  }

  await sendDueGiftCards();
  const { start, end, label } = denverYesterday();
  const supabase = getServiceClient();

  const { data: orders, error } = await supabase
    .from("orders")
    .select(
      "fulfillment, items_json, subtotal_cents, tax_cents, delivery_fee_cents, tip_cents, total_cents, payment_status"
    )
    .gte("created_at", start.toISOString())
    .lt("created_at", end.toISOString());
  if (error) {
    console.error("[daily-report] orders query failed:", error);
    return NextResponse.json({ ok: false, error: "query failed" }, { status: 500 });
  }

  const rows = (orders ?? []) as ReportOrder[];
  const paid = rows.filter((o) => o.payment_status === "paid");
  const unpaid = rows.filter((o) => o.payment_status === "unpaid").length;

  const sum = (pick: (o: ReportOrder) => number) =>
    paid.reduce((acc, o) => acc + (pick(o) || 0), 0);
  const byFulfillment = (kind: string) =>
    paid.filter((o) => o.fulfillment === kind).length;

  const dishQty = new Map<string, number>();
  for (const o of paid) {
    for (const item of o.items_json ?? []) {
      dishQty.set(item.name, (dishQty.get(item.name) ?? 0) + (item.qty || 0));
    }
  }
  const topDishes = [...dishQty.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 5);

  // New rewards members + points issued (best-effort: a failure here
  // must not block the sales report).
  let newMembers: number | null = null;
  let pointsIssued: number | null = null;
  try {
    const { count } = await supabase
      .from("profiles")
      .select("id", { count: "exact", head: true })
      .eq("role", "customer")
      .gte("created_at", start.toISOString())
      .lt("created_at", end.toISOString());
    newMembers = count ?? null;
  } catch {
    /* leave null */
  }
  try {
    const { data: ledger } = await supabase
      .from("points_ledger")
      .select("delta")
      .eq("reason", "earn")
      .gte("created_at", start.toISOString())
      .lt("created_at", end.toISOString());
    if (ledger) {
      pointsIssued = ledger.reduce(
        (acc, r) => acc + ((r as { delta: number }).delta || 0),
        0
      );
    }
  } catch {
    /* leave null */
  }

  const prettyDate = new Date(`${label}T12:00:00Z`).toLocaleDateString("en-US", {
    weekday: "long",
    month: "long",
    day: "numeric",
    year: "numeric",
    timeZone: "UTC",
  });

  const lines = [
    `Madinah Market — Daily Report`,
    `${prettyDate} (Denver time)`,
    ``,
    `Paid orders: ${paid.length}`,
    `Total sales: ${formatCents(sum((o) => o.total_cents))}`,
    `  Food subtotal: ${formatCents(sum((o) => o.subtotal_cents))}`,
    `  Tax: ${formatCents(sum((o) => o.tax_cents))}`,
    `  Delivery fees: ${formatCents(sum((o) => o.delivery_fee_cents))}`,
    `  Tips: ${formatCents(sum((o) => o.tip_cents))}`,
    ``,
    `Pickup: ${byFulfillment("pickup")}   Delivery: ${byFulfillment("delivery")}   Curbside: ${byFulfillment("curbside")}`,
    unpaid > 0 ? `Unpaid / abandoned checkouts: ${unpaid}` : null,
    ``,
    `Top dishes:`,
    ...(topDishes.length
      ? topDishes.map(([name, qty], i) => `  ${i + 1}. ${name} — ${qty} sold`)
      : [`  (no paid orders)`]),
    ``,
    newMembers !== null ? `New rewards members: ${newMembers}` : null,
    pointsIssued !== null ? `Rewards points issued: ${pointsIssued}` : null,
    ``,
    `Full details: https://www.denverhalal.com/admin`,
  ].filter((l): l is string => l !== null);

  const subject = `Madinah Market daily report — ${label}: ${paid.length} orders, ${formatCents(
    sum((o) => o.total_cents)
  )}`;
  const emailed = await sendOwnerEmail(subject, lines.join("\n"));
  if (!emailed) {
    // The report text is in the server log (sendOwnerEmail fallback);
    // answer 502 so the failed cron run is visible, not ok:true.
    return NextResponse.json(
      { ok: false, error: "report email failed", date: label },
      { status: 502 }
    );
  }

  return NextResponse.json({
    ok: true,
    date: label,
    paidOrders: paid.length,
    totalCents: sum((o) => o.total_cents),
  });
}
