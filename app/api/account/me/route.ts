// GET  /api/account/me — the signed-in customer's profile (created on
//      first call). Requires Authorization: Bearer <supabase token>.
// POST /api/account/me — update display_name / phone / default_address.

import { NextResponse } from "next/server";
import { supabaseConfigured, verifyCustomerUser, getServiceClient } from "@/lib/supabase/server";
import { ensureProfile } from "@/lib/profiles";
import { getPointsStatus, getPointsHistory } from "@/lib/points";
import { welcomeSodaEligible } from "@/lib/welcomeSoda";

export const dynamic = "force-dynamic";

export async function GET(req: Request) {
  if (!supabaseConfigured()) {
    return NextResponse.json({ error: "not_configured" }, { status: 503 });
  }
  const user = await verifyCustomerUser(req);
  if (!user) {
    return NextResponse.json({ error: "Login required." }, { status: 401 });
  }
  const profile = await ensureProfile(user);
  // Loyalty (best-effort: null until the loyalty schema has been run).
  // balance is the spendable (unexpired) balance; the rest is the
  // $100-a-month unlock state the account / rewards / checkout UIs
  // render (rules: lib/points.ts).
  let points: Record<string, unknown> | null = null;
  try {
    const [status, history] = await Promise.all([
      getPointsStatus(user.id),
      getPointsHistory(user.id),
    ]);
    points = {
      balance: status.balance,
      history,
      monthSpentCents: status.monthSpentCents,
      unlockTargetCents: status.unlockTargetCents,
      unlocked: status.unlocked,
      remainingToUnlockCents: status.remainingToUnlockCents,
      nextExpiry: status.nextExpiry,
    };
  } catch {
    points = null;
  }
  return NextResponse.json({
    email: user.email ?? null,
    profile,
    points,
    // Welcome soda preview (first paid order $10+ food = 1 FREE
    // Can Soda, one time). Display only; claim is atomic at pay.
    welcome_soda_eligible: await welcomeSodaEligible(user.id),
  });
}

export async function POST(req: Request) {
  if (!supabaseConfigured()) {
    return NextResponse.json({ error: "not_configured" }, { status: 503 });
  }
  const user = await verifyCustomerUser(req);
  if (!user) {
    return NextResponse.json({ error: "Login required." }, { status: 401 });
  }
  let body: Record<string, unknown> = {};
  try {
    body = (await req.json()) as Record<string, unknown>;
  } catch {
    return NextResponse.json({ error: "Invalid request body" }, { status: 400 });
  }
  await ensureProfile(user);
  const updates = {
    display_name: String(body.display_name ?? "").trim().slice(0, 80) || null,
    phone: String(body.phone ?? "").trim().slice(0, 30) || null,
    default_address: String(body.default_address ?? "").trim().slice(0, 300) || null,
  };
  const supabase = getServiceClient();
  // One phone = one account (audit 2026-12-25): profiles.phone is a
  // kiosk check-in identity, so letting a second account claim a
  // number already saved on another profile made check-in resolve
  // ambiguously. Reject the claim here; the unique index on
  // phone_normalized (security-fix-2026-12-25.sql) is the race-proof
  // backstop. Until that column exists this check simply no-ops.
  const phoneDigits = (updates.phone ?? "").replace(/\D/g, "").slice(-10);
  if (phoneDigits.length === 10) {
    const { data: clash, error: clashError } = await supabase
      .from("profiles")
      .select("id")
      .eq("phone_normalized", phoneDigits)
      .neq("id", user.id)
      .limit(1);
    if (!clashError && (clash ?? []).length > 0) {
      return NextResponse.json(
        {
          error:
            "That phone number is already saved on another account. Please call us if it is yours.",
        },
        { status: 409 }
      );
    }
  }
  const { data, error } = await supabase
    .from("profiles")
    .update(updates)
    .eq("id", user.id)
    .select("id, role, display_name, phone, default_address, created_at")
    .single();
  if (error) {
    // Unique phone_normalized index lost a concurrent-claim race.
    if ((error as { code?: string }).code === "23505") {
      return NextResponse.json(
        {
          error:
            "That phone number is already saved on another account. Please call us if it is yours.",
        },
        { status: 409 }
      );
    }
    console.error("[account/me] update failed:", error);
    return NextResponse.json({ error: "Could not save your details." }, { status: 500 });
  }
  return NextResponse.json({ email: user.email ?? null, profile: data });
}
