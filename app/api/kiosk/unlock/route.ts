// GET  /api/kiosk/unlock → { unlocked } for this browser's cookie.
// POST /api/kiosk/unlock { pin } → staff unlock: on the right PIN,
// sets the long-lived kiosk_device cookie (see lib/kioskLock.ts) so
// this tablet stays unlocked; a wrong PIN waits ~1s and answers 401,
// which keeps casual guessing slow.

import { NextResponse } from "next/server";
import {
  isKioskUnlocked,
  kioskCookieToken,
  kioskPinOk,
  KIOSK_COOKIE,
} from "@/lib/kioskLock";

export const dynamic = "force-dynamic";

export async function GET(req: Request) {
  return NextResponse.json({ unlocked: isKioskUnlocked(req) });
}

export async function POST(req: Request) {
  let pin = "";
  try {
    const body = (await req.json()) as { pin?: unknown };
    pin = String(body?.pin ?? "");
  } catch {
    pin = "";
  }
  // PIN lives in KIOSK_STAFF_PIN (Vercel), never in the repo;
  // unset = unlock fails closed. The device gate itself is
  // currently off (isKioskUnlocked), so this changes nothing for
  // customers today — it only removes the hardcoded-PIN oracle.
  const cookieToken = kioskPinOk(pin) ? kioskCookieToken() : null;
  if (cookieToken) {
    const res = NextResponse.json({ ok: true });
    res.cookies.set(KIOSK_COOKIE, cookieToken, {
      path: "/",
      httpOnly: true,
      sameSite: "lax",
      secure: process.env.NODE_ENV === "production",
      maxAge: 31_536_000, // one year — set once on the store tablet
    });
    return res;
  }
  await new Promise((r) => setTimeout(r, 1000));
  return NextResponse.json({ ok: false }, { status: 401 });
}
