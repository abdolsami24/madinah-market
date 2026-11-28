// Kiosk check-in tokens (2026-11-28) — server-side only.
//
// Check-in is PHONE-NUMBER-ONLY (grocery-loyalty style, the owner's
// "easiest way for the customer" call): no password, no SMS code, no
// Supabase Phone provider. POST /api/kiosk/checkin finds or creates
// the customer's account by phone and issues one of these tokens;
// the kiosk then presents it as `Authorization: Bearer <token>` to
// /api/kiosk/me and /api/kiosk/order.
//
// Token format: base64url(JSON payload) "." base64url(HMAC-SHA256)
//   payload = { uid, phone, exp, scope } with TWO scopes:
//   - "full": the check-in token (15 minutes). The only scope
//     /api/kiosk/me and /api/kiosk/order accept. It dies on its own
//     if left on the counter tablet; the kiosk's reset also
//     discards it (auto sign-out).
//   - "pin": a PENDING token (2 minutes) issued by check-in when the
//     account has a self-created 4-digit PIN. It proves only "this
//     phone number was typed" and is accepted NOWHERE except
//     /api/kiosk/verify-pin — verifyCheckinToken below refuses it,
//     so it can never read /me data or place an order. Its payload
//     also carries `att`, the failed-PIN attempt counter: verify-pin
//     re-issues it with att+1 on each wrong try and stops at 5,
//     which keeps the attempt limit inside the tamper-proof HMAC.
// The HMAC key is the Supabase service-role key: already server-only,
// already in the environment, never sent to any client — a token can
// only be minted by a route holding it, and verification needs it
// too, so a leaked token is useless beyond its 15 minutes and can
// never be forged or extended client-side.

import { createHmac, timingSafeEqual } from "node:crypto";

const TTL_MS = 15 * 60 * 1000; // full check-in token: 15 minutes
const PENDING_TTL_MS = 2 * 60 * 1000; // PIN-pending token: 2 minutes
export const MAX_PIN_ATTEMPTS = 5;

export interface CheckinClaims {
  user_id: string;
  phone: string; // E.164, e.g. +17205551234
}

export interface PendingClaims extends CheckinClaims {
  /** Failed PIN attempts so far against this pending token. */
  attempts: number;
}

interface TokenPayload {
  uid: string;
  phone: string;
  exp: number;
  scope: "full" | "pin";
  att?: number;
}

function hmacKey(): string | null {
  return process.env.SUPABASE_SERVICE_ROLE_KEY || null;
}

function sign(body: string, key: string): string {
  return createHmac("sha256", key).update(body).digest("base64url");
}

function mint(payload: TokenPayload): string | null {
  const key = hmacKey();
  if (!key) return null;
  const body = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
  return `${body}.${sign(body, key)}`;
}

/** Parses a token after checking signature + expiry (any scope). */
function parseVerified(token: string | null | undefined): TokenPayload | null {
  if (!token) return null;
  const key = hmacKey();
  if (!key) return null;
  const dot = token.indexOf(".");
  if (dot <= 0) return null;
  const body = token.slice(0, dot);
  const presented = Buffer.from(token.slice(dot + 1));
  const expected = Buffer.from(sign(body, key));
  if (presented.length !== expected.length || !timingSafeEqual(presented, expected)) {
    return null;
  }
  try {
    const payload = JSON.parse(
      Buffer.from(body, "base64url").toString("utf8")
    ) as Partial<TokenPayload>;
    if (typeof payload.uid !== "string" || typeof payload.phone !== "string") {
      return null;
    }
    if (typeof payload.exp !== "number" || payload.exp <= Date.now()) {
      return null; // expired
    }
    if (payload.scope !== "full" && payload.scope !== "pin") return null;
    return payload as TokenPayload;
  } catch {
    return null;
  }
}

/** Mints a FULL check-in token for a verified/created auth user. */
export function issueCheckinToken(user: { id: string; phone: string }): string | null {
  return mint({
    uid: user.id,
    phone: user.phone,
    exp: Date.now() + TTL_MS,
    scope: "full",
  });
}

/**
 * Verifies a FULL check-in token (signature + expiry + scope).
 * PENDING ("pin"-scope) tokens are refused here — this is the check
 * /api/kiosk/me and /api/kiosk/order run, so a pending token can
 * never read account data or place an order.
 */
export function verifyCheckinToken(
  token: string | null | undefined
): CheckinClaims | null {
  const payload = parseVerified(token);
  if (!payload || payload.scope !== "full") return null;
  return { user_id: payload.uid, phone: payload.phone };
}

/** Mints a PENDING token: "this phone was typed; PIN still owed." */
export function issuePendingToken(
  user: { id: string; phone: string },
  attempts = 0
): string | null {
  return mint({
    uid: user.id,
    phone: user.phone,
    exp: Date.now() + PENDING_TTL_MS,
    scope: "pin",
    att: attempts,
  });
}

/** Verifies a PENDING token for /api/kiosk/verify-pin only. */
export function verifyPendingToken(
  token: string | null | undefined
): PendingClaims | null {
  const payload = parseVerified(token);
  if (!payload || payload.scope !== "pin") return null;
  return {
    user_id: payload.uid,
    phone: payload.phone,
    attempts: typeof payload.att === "number" ? payload.att : 0,
  };
}

/** Reads + verifies the Bearer check-in token on a request. */
export function verifyCheckinRequest(req: {
  headers: Headers;
}): CheckinClaims | null {
  const header = req.headers.get("authorization") ?? "";
  const token = header.toLowerCase().startsWith("bearer ")
    ? header.slice(7).trim()
    : "";
  return verifyCheckinToken(token);
}
