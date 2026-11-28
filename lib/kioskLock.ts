// Kiosk device lock (2026-11-28) — server-side only.
//
// The /kiosk page is meant to run ONLY on the store's own counter
// tablet. Anyone else who opens the page gets a lock screen: no menu,
// no prices, and POST /api/kiosk/order refuses them (403). A device
// unlocks once by entering the staff PIN on the lock screen, which
// sets a long-lived httpOnly cookie whose value is a hash of the PIN
// (the PIN itself never travels in the cookie).
//
// TO CHANGE THE PIN: edit KIOSK_PIN below and redeploy — every
// already-unlocked device locks again, because its cookie no longer
// matches the new token, and staff re-enter the new PIN once.

import { createHash } from "node:crypto";

/** Staff unlock code for the kiosk. Lives ONLY in this file. */
export const KIOSK_PIN = "797488";

/** Cookie that marks a browser as the store's kiosk device. */
export const KIOSK_COOKIE = "kiosk_device";

/** Stable token derived from the PIN — this is what the cookie holds. */
export function kioskCookieToken(): string {
  return createHash("sha256").update(`madinah-kiosk:${KIOSK_PIN}`).digest("hex");
}

/**
 * True when the request carries the kiosk_device cookie with the
 * current token. Accepts anything with a Headers object (a Request
 * or NextRequest), which is what both kiosk route handlers have.
 */
export function isKioskUnlocked(req: { headers: Headers }): boolean {
  const header = req.headers.get("cookie");
  if (!header) return false;
  const token = kioskCookieToken();
  for (const part of header.split(";")) {
    const eq = part.indexOf("=");
    if (eq < 0) continue;
    if (part.slice(0, eq).trim() !== KIOSK_COOKIE) continue;
    return part.slice(eq + 1).trim() === token;
  }
  return false;
}
