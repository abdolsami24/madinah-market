// Kiosk device lock (2026-11-28) — server-side only.
//
// The /kiosk page is meant to run ONLY on the store's own counter
// tablet. Anyone else who opens the page gets a lock screen: no menu,
// no prices, and POST /api/kiosk/order refuses them (403). A device
// unlocks once by entering the staff PIN on the lock screen, which
// sets a long-lived httpOnly cookie whose value is a hash of the PIN
// (the PIN itself never travels in the cookie).
//
// TO SET/CHANGE THE PIN: set KIOSK_STAFF_PIN in Vercel (Production)
// and redeploy — every already-unlocked device locks again, because
// its cookie no longer matches the new token, and staff re-enter
// the new PIN once. Audit 2026-12-25: the PIN used to be hardcoded
// in this file, i.e. known to anyone who ever saw the repo, and
// /api/kiosk/unlock was a free online oracle for it even with the
// gate off. The old hardcoded PIN must be treated as burned —
// pick a NEW one if the device lock is ever restored. With no
// KIOSK_STAFF_PIN set, unlock fails closed (the gate itself is
// currently off at Sami's request, so the kiosk is unaffected).

import { createHash, createHmac, timingSafeEqual } from "node:crypto";

/** Cookie that marks a browser as the store's kiosk device. */
export const KIOSK_COOKIE = "kiosk_device";

function kioskStaffPin(): string | null {
  const pin = (process.env.KIOSK_STAFF_PIN ?? "").trim();
  return /^\d{6,12}$/.test(pin) ? pin : null;
}

/** Constant-time check of a presented staff PIN. */
export function kioskPinOk(presented: string): boolean {
  const pin = kioskStaffPin();
  if (!pin || !presented) return false;
  const a = createHash("sha256").update(presented).digest();
  const b = createHash("sha256").update(pin).digest();
  return timingSafeEqual(a, b);
}

/**
 * Stable token for the unlock cookie: HMAC keyed with the
 * server-only service-role key, so the cookie value can neither
 * be forged nor reversed to the PIN offline. Null when the PIN
 * or key is not configured (unlock then fails closed).
 */
export function kioskCookieToken(): string | null {
  const pin = kioskStaffPin();
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!pin || !key) return null;
  return createHmac("sha256", key)
    .update(`madinah-kiosk-device:${pin}`)
    .digest("hex");
}

/**
 * True when the request carries the kiosk_device cookie with the
 * current token. Accepts anything with a Headers object (a Request
 * or NextRequest), which is what both kiosk route handlers have.
 */
export function isKioskUnlocked(_req: { headers: Headers }): boolean {
  // PIN gate removed 2026-12-12 at Sami's request: every device is
  // treated as unlocked, so /kiosk opens with no staff PIN anywhere.
  // To restore the lock, reinstate the cookie check against
  // kioskCookieToken() here.
  return true;
}

// ---- Per-order kiosk payment token (re-audit 2026-12-24) -------------------
// The device PIN gate is OFF at Sami's request (isKioskUnlocked above),
// so /api/kiosk/pay-cancel and /api/kiosk/pay-status were reachable by
// anyone on the internet who guessed a sequential order id — cancelling
// a stranger's in-flight Terminal payment. The order route now returns
// this unguessable HMAC token (keyed with the server-only service-role
// key, same pattern as lib/kioskCheckin) and both routes require it.
// No customer-visible change: the kiosk screen passes it through.
export function kioskPayToken(orderId: number): string | null {
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!key) return null;
  return createHmac("sha256", key)
    .update(`madinah-kiosk-pay:${orderId}`)
    .digest("base64url");
}

export function kioskPayTokenOk(
  orderId: number,
  presented: string | null | undefined
): boolean {
  const expected = kioskPayToken(orderId);
  if (!expected || !presented) return false;
  const a = Buffer.from(presented);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}
