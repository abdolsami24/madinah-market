// POST /api/kiosk/set-pin — creates or replaces the checked-in
// customer's 4-digit kiosk code.
// Auth: Authorization: Bearer <full check-in token> (a body field
// `checkin_token` is also accepted). Body: { pin }.
// Returns: { ok: true } — or a friendly "not available yet" when the
// PIN columns haven't been migrated (supabase/kiosk-pin-schema.sql);
// the customer stays checked in either way.
//
// One route serves both moments: the skippable "create a code for
// next time" screen right after a PIN-less check-in, and changing
// the code later from the checked-in state — both are just "the
// verified account sets its code", an overwrite of the scrypt hash
// + salt (lib/kioskPin.ts). A PENDING token is refused here like
// everywhere else: verifyCheckinRequest only accepts full tokens.
//
// Device lock first (403), like every kiosk route.

import { NextResponse } from "next/server";
import { getServiceClient, supabaseConfigured } from "@/lib/supabase/server";
import { isKioskUnlocked } from "@/lib/kioskLock";
import { verifyCheckinRequest, verifyCheckinToken } from "@/lib/kioskCheckin";
import { isValidPinFormat, storePin } from "@/lib/kioskPin";

export const dynamic = "force-dynamic";

function bad(message: string, status = 400) {
  return NextResponse.json({ error: message }, { status });
}

const NOT_AVAILABLE =
  "Codes aren't available yet — you're checked in for today.";

export async function POST(req: Request) {
  // Device lock: only the store's own unlocked tablet.
  if (!isKioskUnlocked(req)) {
    return bad("This kiosk is locked. Please ask at the counter.", 403);
  }
  if (!supabaseConfigured()) {
    return bad(NOT_AVAILABLE, 503);
  }
  let body: Record<string, unknown>;
  try {
    body = (await req.json()) as Record<string, unknown>;
  } catch {
    return bad("Invalid request body");
  }

  const claims =
    verifyCheckinRequest(req) ??
    verifyCheckinToken(
      typeof body.checkin_token === "string" ? body.checkin_token : null
    );
  if (!claims) {
    return bad("Your check-in session expired — please check in again.", 401);
  }
  if (!isValidPinFormat(body.pin)) {
    return bad("Please choose a 4-digit code.");
  }

  const stored = await storePin(getServiceClient(), claims.user_id, body.pin);
  if (!stored) {
    return bad(NOT_AVAILABLE, 503);
  }
  return NextResponse.json({ ok: true });
}
