// POST /api/gift-card — buy an eGift card (Stripe Checkout).
// GET  /api/gift-card?code=... — balance check. GET without code — ready?
import { NextResponse } from "next/server";
import { getServiceClient, supabaseConfigured } from "@/lib/supabase/server";
import { getStripe, siteUrl, stripeConfigured, stripeMissingInProduction } from "@/lib/stripe";
import { GIFT_DESIGNS, checkGiftBalance, giftCardsReady, newGiftCode, normalizeCode, sendDueGiftCards } from "@/lib/giftCard";
import { denverParts } from "@/lib/hours";

export const dynamic = "force-dynamic";
const bad = (m: string, s = 400) => NextResponse.json({ error: m }, { status: s });
const emailOk = (e: string) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e);

export async function GET(req: Request) {
  const code = normalizeCode(new URL(req.url).searchParams.get("code"));
  void sendDueGiftCards();
  if (!code) return NextResponse.json({ ready: await giftCardsReady() });
  const bal = await checkGiftBalance(code);
  if (!bal || bal.status !== "active") return bad("Gift card not found or not active.", 404);
  return NextResponse.json({ balance_cents: bal.balance_cents });
}

export async function POST(req: Request) {
  if (!supabaseConfigured() || !(await giftCardsReady()))
    return bad("Gift cards are coming soon. Please call us at 720-763-0786.", 503);
  if (!stripeConfigured() || stripeMissingInProduction()) return bad("Gift card payment is not configured yet. Please call us at 720-763-0786.", 503);
  let body: Record<string, unknown>;
  try { body = (await req.json()) as Record<string, unknown>; } catch { return bad("Invalid request"); }
  const design = String(body.design ?? "madinah-food");
  if (!GIFT_DESIGNS.some((d) => d.id === design)) return bad("Please pick a design.");
  const amount = Number(body.amount_cents);
  if (!Number.isInteger(amount) || amount < 500 || amount > 50000)
    return bad("Amount must be between $5 and $500.");
  const clean = (v: unknown) => String(v ?? "").replace(/[\u0000-\u001f\u007f]/g, " ").trim();
  const from_name = clean(body.from_name).slice(0, 80);
  const to_name = clean(body.to_name).slice(0, 80);
  const from_email = clean(body.from_email);
  const to_email = clean(body.to_email);
  if (from_email.length > 160 || to_email.length > 160) return bad("Email address is too long.");
  const message = clean(body.message).slice(0, 300) || null;
  const today = denverParts(new Date()).ymd;
  const delivery_date = String(body.delivery_date ?? today).slice(0, 10);
  if (from_name.length < 2 || to_name.length < 2) return bad("Please enter both names.");
  if (!emailOk(from_email) || !emailOk(to_email)) return bad("Please enter valid email addresses.");
  const dateOk = /^\d{4}-\d{2}-\d{2}$/.test(delivery_date) &&
    !Number.isNaN(Date.parse(delivery_date + "T12:00:00Z")) &&
    new Date(delivery_date + "T12:00:00Z").toISOString().slice(0, 10) === delivery_date;
  const maxDate = new Date(Date.now() + 366 * 86400_000).toISOString().slice(0, 10);
  if (!dateOk || delivery_date < today || delivery_date > maxDate)
    return bad("Delivery date must be a real date within the next year.");

  const sb = getServiceClient();
  const { data: card, error } = await sb.from("gift_cards").insert({
    code: newGiftCode(), design, amount_cents: amount, balance_cents: amount,
    status: "pending", from_name, from_email, to_name, to_email, message, delivery_date,
  }).select("id").single();
  if (error || !card) { console.error("[gift-card] insert failed:", error); return bad("Could not start gift card. Please try again.", 500); }
  try {
    const session = await getStripe().checkout.sessions.create({
      mode: "payment",
      line_items: [{ quantity: 1, price_data: { currency: "usd", unit_amount: amount,
        product_data: { name: `Madinah Market eGift Card for ${to_name}` } } }],
      customer_email: from_email,
      metadata: { gift_card_id: String(card.id) },
      expires_at: Math.floor(Date.now() / 1000) + 30 * 60,
      success_url: `${siteUrl()}/gift-card?paid=1&session_id={CHECKOUT_SESSION_ID}`,
      cancel_url: `${siteUrl()}/gift-card?cancelled=1`,
    });
    await sb.from("gift_cards").update({ stripe_session_id: session.id }).eq("id", card.id);
    return NextResponse.json({ url: session.url });
  } catch (err) {
    console.error("[gift-card] Stripe failed:", err);
    return bad("Payment could not be started. Please try again.", 502);
  }
}
