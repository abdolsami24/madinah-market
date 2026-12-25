// Admin gift cards: GET list + totals, POST {action:"deactivate"|"activate", id}
import { NextResponse } from "next/server";
import { getServiceClient, supabaseConfigured, verifyAdminUser } from "@/lib/supabase/server";
import { sendDueGiftCards, type GiftCardRow } from "@/lib/giftCard";
import { logAudit } from "@/lib/audit";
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
    outstanding_cents: paid.reduce((s, c) => s + c.balance_cents, 0),
    redeemed_cents: paid.reduce((s, c) => s + (c.amount_cents - c.balance_cents), 0),
  });
}

export async function POST(req: Request) {
  const admin = supabaseConfigured() ? await verifyAdminUser(req) : null;
  if (!admin)
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  let body: Record<string, unknown>;
  try { body = (await req.json()) as Record<string, unknown>; } catch { return NextResponse.json({ error: "Invalid" }, { status: 400 }); }
  const id = String(body.id ?? "");
  const status = body.action === "deactivate" ? "deactivated" : body.action === "activate" ? "active" : null;
  if (!id || !status) return NextResponse.json({ error: "Invalid action" }, { status: 400 });
  const { data: updated, error } = await getServiceClient().from("gift_cards").update({ status })
    .eq("id", id).not("paid_at", "is", null).select("id").maybeSingle();
  if (error) return NextResponse.json({ error: "Could not update gift card." }, { status: 500 });
  if (!updated) return NextResponse.json({ error: "Gift card not found or not paid." }, { status: 404 });
  await logAudit(admin.email ?? admin.id, `gift_card.${body.action}`, { id });
  return NextResponse.json({ ok: true });
}
