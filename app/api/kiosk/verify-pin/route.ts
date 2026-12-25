// POST /api/kiosk/verify-pin — exchanges a PENDING check-in token +
// the account's 4-digit code for the FULL check-in token.
// Body: { pending_token, pin }
// Returns on success: { token, name, points } (the full session view
// inputs, same as a PIN-less check-in).
//
// Attempt limit: 5 per pending token, enforced inside the token
// itself — the pending payload carries the failed-attempt counter
// under the HMAC (lib/kioskCheckin.ts), so it can't be reset by the
// client. Each wrong code waits ~1s, comes back 401, and (while
// attempts remain) carries a FRESH pending token with the counter
// bumped; the kiosk swaps it in. At 5 the door closes: 401, no new
// token, and the kiosk offers Continue as guest / start over. An
// expired or forged pending token is the same plain 401.
//
// Device lock first (403), like every kiosk route. The code is
// checked against the scrypt hash in profiles (lib/kioskPin.ts) —
// never stored or compared in plain text anywhere.

import { NextResponse } from "next/server";
import {
  getServiceClient,
  supabaseConfigured,
} from "@/lib/supabase/server";
import { isKioskUnlocked } from "@/lib/kioskLock";
import {
  issueCheckinToken,
  issuePendingToken,
  verifyPendingToken,
  MAX_PIN_ATTEMPTS,
} from "@/lib/kioskCheckin";
import {
  getPinState,
  isValidPinFormat,
  pinLockedUntil,
  pinMatches,
  recordPinFailure,
  resetPinFailures,
} from "@/lib/kioskPin";
import { getProfile } from "@/lib/profiles";
import { getPointsStatus } from "@/lib/points";

export const dynamic = "force-dynamic";

function bad(message: string, status = 400) {
  return NextResponse.json({ error: message }, { status });
}

const GENERIC = "Check-in isn't available right now — please continue as guest.";
const WRONG = "That code didn't match — please try again.";
const EXPIRED = "That took too long — please check in again, or continue as guest.";

export async function POST(req: Request) {
  // Device lock: only the store's own unlocked tablet.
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

  const claims = verifyPendingToken(
    typeof body.pending_token === "string" ? body.pending_token : null
  );
  if (!claims) {
    return bad(EXPIRED, 401);
  }
  if (claims.attempts >= MAX_PIN_ATTEMPTS) {
    return bad("Too many tries — please continue as guest, or ask at the counter.", 401);
  }
  if (!isValidPinFormat(body.pin)) {
    return bad("Please enter your 4-digit code.");
  }
  const pin = body.pin;

  const supabase = getServiceClient();
  // Server-side lockout (re-audit 2026-12-24): re-checking-in mints a
  // fresh pending token with attempts=0, so the token counter alone
  // never limited guessing. The profile-row lock does.
  if ((await pinLockedUntil(supabase, claims.user_id)) > Date.now()) {
    return bad(
      "Too many tries — please continue as guest, or ask at the counter.",
      401
    );
  }
  const pinState = await getPinState(supabase, claims.user_id);
  if (pinState.kind !== "set") {
    // The account's PIN vanished (or the columns aren't migrated):
    // nothing to verify against — plain dead end, no oracle.
    return bad(EXPIRED, 401);
  }

  if (!pinMatches(pin, pinState.hash, pinState.salt)) {
    await recordPinFailure(supabase, claims.user_id);
    // Wrong code: ~1s delay, then 401 with the attempt counter
    // bumped inside a fresh pending token (while attempts remain).
    await new Promise((r) => setTimeout(r, 1000));
    const attempts = claims.attempts + 1;
    if (attempts >= MAX_PIN_ATTEMPTS) {
      return bad(
        "Too many tries — please continue as guest, or ask at the counter.",
        401
      );
    }
    const pending_token = issuePendingToken(
      { id: claims.user_id, phone: claims.phone },
      attempts
    );
    return NextResponse.json(
      {
        error: WRONG,
        pending_token,
        attempts_left: MAX_PIN_ATTEMPTS - attempts,
      },
      { status: 401 }
    );
  }

  await resetPinFailures(supabase, claims.user_id);
  // Correct: full session, same shape as a PIN-less check-in.
  const [profile, points] = await Promise.all([
    getProfile(claims.user_id),
    (async () => {
      try {
        return (await getPointsStatus(claims.user_id)).balance;
      } catch {
        return null;
      }
    })(),
  ]);
  const token = issueCheckinToken({ id: claims.user_id, phone: claims.phone });
  if (!token) {
    console.error("[kiosk/verify-pin] token issue failed");
    return bad(GENERIC, 500);
  }
  return NextResponse.json({
    token,
    name: profile?.display_name?.trim() || null,
    points,
  });
}
