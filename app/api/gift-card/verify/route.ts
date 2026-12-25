// POST /api/gift-card/verify {session_id} — backup activation if webhook missed.
import { NextResponse } from "next/server";
import { getStripe, stripeConfigured } from "@/lib/stripe";
import { activateGiftCard } from "@/lib/giftCard";
export const dynamic = "force-dynamic";
export async function POST(req: Request) {
  if (!stripeConfigured()) return NextResponse.json({ error: "Not configured" }, { status: 503 });
  let body: Record<string, unknown>;
  try { body = (await req.json()) as Record<string, unknown>; } catch { return NextResponse.json({ error: "Invalid" }, { status: 400 }); }
  const sessionId = String(body.session_id ?? "");
  if (!sessionId.startsWith("cs_")) return NextResponse.json({ error: "Invalid session" }, { status: 400 });
  try {
    const session = await getStripe().checkout.sessions.retrieve(sessionId);
    const cardId = session.metadata?.gift_card_id;
    if (!cardId || session.payment_status !== "paid")
      return NextResponse.json({ paid: false });
    if (!session.livemode) return NextResponse.json({ paid: false });
    const card = await activateGiftCard(
      cardId,
      session.currency === "usd" ? session.amount_total : null
    );
    if (!card || card.status !== "active")
      return NextResponse.json({ error: "Payment received, activation pending. Please refresh in a minute." }, { status: 502 });
    return NextResponse.json({ paid: true, delivery_date: card.delivery_date, to_name: card.to_name });
  } catch (err) {
    console.error("[gift-card/verify]", err);
    return NextResponse.json({ error: "Could not verify payment yet." }, { status: 502 });
  }
}
