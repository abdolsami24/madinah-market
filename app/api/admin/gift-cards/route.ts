// Admin gift cards: GET list + totals, POST {action:"deactivate"|"activate", id}
import { NextResponse } from "next/server";
import { getServiceClient, supabaseConfigured, verifyAdminUser } from "@/lib/supabase/server";
import { sendDueGiftCards, type GiftCardRow } from "@/lib/giftCard";
export const dynamic = "force-dynamic";

export async function GET(req: Request) {
  if (!supabaseConfigured() || !(await verifyAdminUser(req)))
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  void sendDueGiftCards();
  const { data, error } = await getServiceClient().from("gift_cards")
    .select("*").order("created_at", { ascending: false }).limit(500);
  if (error) return NextResponse.json({ ready: false, cards: [], sold_cents: 0, outstanding_cents: 0, redeemed_cents: 0 });
  const cards = (data ?? []) as GiftCardRow[];
  const paid = cards.filter((c) => c.paid_at);
  return NextResponse.json({
    ready: true, cards,
    sold_cents: paid.reduce((s, c) => s + c.amount_cents, 0),
    outstanding_cents: paid.filter((c) => c.status === "active").reduce((s, c) => s + c.balance_cents, 0),
    redeemed_cents: paid.reduce((s, c) => s + (c.amount_cents - c.balance_cents), 0),
  });
}

export async function POST(req: Request) {
  if (!supabaseConfigured() || !(await verifyAdminUser(req)))
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  let body: Record<string, unknown>;
  try { body = (await req.json()) as Record<string, unknown>; } catch { return NextResponse.json({ error: "Invalid" }, { status: 400 }); }
  const id = String(body.id ?? "");
  const status = body.action === "deactivate" ? "deactivated" : body.action === "activate" ? "active" : null;
  if (!id || !status) return NextResponse.json({ error: "Invalid action" }, { status: 400 });
  const { error } = await getServiceClient().from("gift_cards").update({ status })
    .eq("id", id).not("paid_at", "is", null);
  if (error) return NextResponse.json({ error: error.message }, { status: 500 });
  return NextResponse.json({ ok: true });
}
