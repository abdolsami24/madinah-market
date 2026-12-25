// POST /api/kiosk/checkin — phone-number-only kiosk check-in.
// Body: { phone } (any format; normalized to a US E.164 number).
// Returns: { token, name, points } — see lib/kioskCheckin.ts for the
// token design (HMAC-signed, 15-minute life).
//
// The owner chose the easiest possible customer flow (2026-11-28):
// no password, no SMS code, no Supabase Phone provider, no Twilio.
// The customer types the number they order with; this route finds
// their account or opens one, and the kiosk order attaches to it so
// it earns loyalty points and can be reordered next visit.
//
// PIN (added the same day): an account may carry a self-chosen
// 4-digit code (lib/kioskPin.ts). No PIN → this route returns the
// full check-in token at once (pin_state "none") and the kiosk
// offers to create a code for next time. PIN set → this route
// returns ONLY a 2-minute PENDING token (pin_state "required");
// /api/kiosk/verify-pin exchanges it for the full token once the
// code checks out. Until the PIN migration runs, getPinState fails
// soft and every account behaves as pin_state "none".
//
// FINDING the account, in order:
//   1. The auth user's own `phone` (authoritative, E.164) — paged
//      through auth.admin.listUsers, the same admin API lib/panel.ts
//      uses. Accounts created by this route are found here.
//   2. profiles.phone — free-text the customer saved on the website
//      account page (their auth account may be email/Google with no
//      auth phone at all). Matched on the last 10 digits; the profile
//      id resolves back to its auth user via auth.admin.getUserById.
// CREATING: auth.admin.createUser({ phone, phone_confirm: true })
// with a random, unusable password (the account is never signed into
// with it — check-in is the only door, and it is device-locked),
// then ensureProfile() — the exact helper the site's own account
// flow uses to create the profile row.
//
// Device lock first (403), like every kiosk route: check-in exists
// only inside the store's unlocked tablet, which is what makes a
// bare phone number acceptable here. The not-found path waits ~1s
// and every failure body is generic — nothing about accounts leaks.

import { NextResponse } from "next/server";
import { randomBytes } from "node:crypto";
import type { SupabaseClient, User } from "@supabase/supabase-js";
import {
  getServiceClient,
  supabaseConfigured,
} from "@/lib/supabase/server";
import { isKioskUnlocked } from "@/lib/kioskLock";
import { issueCheckinToken, issuePendingToken } from "@/lib/kioskCheckin";
import { getPinState } from "@/lib/kioskPin";
import { ensureProfile } from "@/lib/profiles";
import { getPointsStatus } from "@/lib/points";

export const dynamic = "force-dynamic";

function bad(message: string, status = 400) {
  return NextResponse.json({ error: message }, { status });
}

const GENERIC =
  "Check-in isn't available right now — please continue as guest.";
const last10 = (v: string | null | undefined) =>
  (v ?? "").replace(/\D/g, "").slice(-10);

async function findUserByPhone(
  supabase: SupabaseClient,
  digits10: string
): Promise<User | null> {
  // 1) Auth phone (authoritative).
  try {
    for (let page = 1; page <= 10; page++) {
      const { data, error } = await supabase.auth.admin.listUsers({
        page,
        perPage: 1000,
      });
      if (error || !data) break;
      const hit = data.users.find((u) => last10(u.phone) === digits10);
      if (hit) return hit;
      if (data.users.length < 1000) break;
    }
  } catch {
    // Fall through to the profile lookup.
  }
  // 2) Profile phone (website customers who saved their number).
  try {
    const { data: profs } = await supabase
      .from("profiles")
      .select("id, phone")
      .not("phone", "is", null)
      .limit(1000);
    const match = (profs ?? []).find((p) => last10(p.phone as string) === digits10);
    if (match) {
      const { data } = await supabase.auth.admin.getUserById(match.id as string);
      if (data?.user) return data.user;
    }
  } catch {
    // Treated as not-found below.
  }
  return null;
}

export async function POST(req: Request) {
  // Device lock: only the store's own unlocked tablet may check in.
  if (!isKioskUnlocked(req)) {
    return bad("This kiosk is locked. Please ask at the counter.", 403);
  }
  if (!supabaseConfigured()) {
    return bad(GENERIC, 503);
  }
  let body: Record<string, unknown>;
  try {
    body = (await req.json()) as Record<string, unknown>;
  } catch {
    return bad("Invalid request body");
  }

  // Normalize to a 10-digit US number (a leading country-code 1 and
  // any punctuation are accepted and stripped).
  let digits = String(body.phone ?? "").replace(/\D/g, "");
  if (digits.length === 11 && digits.startsWith("1")) digits = digits.slice(1);
  if (digits.length !== 10) {
    return bad("That number doesn't look right — please check it and try again.");
  }
  const e164 = `+1${digits}`;

  const supabase = getServiceClient();
  let user: User | null = null;
  try {
    user = await findUserByPhone(supabase, digits);
    if (!user) {
      // Not found: a short, even delay (no fast oracle for which
      // numbers have accounts), then open the account.
      await new Promise((r) => setTimeout(r, 1000));
      const { data, error } = await supabase.auth.admin.createUser({
        phone: e164,
        phone_confirm: true,
        // Random and never stored or shown anywhere: this account's
        // only sign-in door is this device-locked check-in.
        password: randomBytes(32).toString("hex"),
      });
      if (error || !data?.user) {
        console.error("[kiosk/checkin] createUser failed:", error);
        return bad(GENERIC, 500);
      }
      user = data.user;
    }
  } catch (err) {
    console.error("[kiosk/checkin] lookup/create failed:", err);
    return bad(GENERIC, 500);
  }

  // The profile row, created exactly the way the site's own account
  // flow creates it (no-op when it already exists).
  const profile = await ensureProfile(user);
  // Staff/kitchen accounts never check in by phone (re-audit
  // 2026-12-24): check-in is phone-number-only and the device lock
  // is off, so anyone who knows the owner's/kitchen phone could
  // otherwise get a session as that account (name, points, recent
  // orders, set-PIN). The token never granted Admin, but the
  // impersonation itself is closed here.
  if (profile && profile.role !== "customer") {
    return bad(GENERIC, 403);
  }

  // PIN gate: an account with a code gets only the pending token —
  // no name, no points, nothing the full token unlocks — until
  // /api/kiosk/verify-pin confirms the code.
  const pinState = await getPinState(supabase, user.id);
  if (pinState.kind === "set") {
    const pending_token = issuePendingToken({ id: user.id, phone: e164 });
    if (!pending_token) {
      console.error("[kiosk/checkin] pending token issue failed");
      return bad(GENERIC, 500);
    }
    return NextResponse.json({ pin_state: "required", pending_token });
  }

  // Loyalty balance — best-effort, like the account page: null until
  // the loyalty schema exists, never an error.
  let points: number | null = null;
  try {
    points = (await getPointsStatus(user.id)).balance;
  } catch {
    points = null;
  }

  const token = issueCheckinToken({ id: user.id, phone: e164 });
  if (!token) {
    console.error("[kiosk/checkin] token issue failed (no service key?)");
    return bad(GENERIC, 500);
  }

  return NextResponse.json({
    pin_state: "none",
    token,
    name: profile?.display_name?.trim() || null,
    points,
  });
}
