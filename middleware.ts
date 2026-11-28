// Host routing (2026-11-28): ricekabob.com is the KIOSK domain.
//
// ricekabob.com + www.ricekabob.com are attached to this same Vercel
// project, and opening them must land the customer on the counter
// kiosk (/kiosk) — so for those two hosts, every storefront PAGE path
// (/ , /menu, /deals, …) redirects to /kiosk on the same host. The
// kiosk itself, all /api/* routes (the kiosk posts its orders to
// /api/kiosk/order), /_next/* internals and static files (menu photos
// under /images, icons, the manifest, sw.js) pass through untouched.
//
// taqwaacenter.com / www.taqwaacenter.com — and every other host —
// are COMPLETELY unaffected: the middleware returns next() for them
// before any path logic runs.
//
// The redirect is 307 (temporary) on purpose while the kiosk domain
// is new: browsers and the iPad won't cache it permanently if the
// owner later points ricekabob.com somewhere else.

import { NextResponse, type NextRequest } from "next/server";

const KIOSK_HOSTS = new Set(["ricekabob.com", "www.ricekabob.com"]);

/** Last path segment carries a file extension (a static asset). */
function looksLikeStaticFile(pathname: string): boolean {
  const last = pathname.split("/").pop() ?? "";
  return /\.[a-z0-9]{1,10}$/i.test(last);
}

export function middleware(req: NextRequest) {
  const host = req.nextUrl.hostname.toLowerCase();
  if (!KIOSK_HOSTS.has(host)) {
    return NextResponse.next();
  }
  const { pathname } = req.nextUrl;
  if (
    pathname === "/kiosk" ||
    pathname.startsWith("/kiosk/") ||
    pathname.startsWith("/api/") ||
    pathname.startsWith("/_next/") ||
    looksLikeStaticFile(pathname)
  ) {
    return NextResponse.next();
  }
  const url = req.nextUrl.clone();
  url.pathname = "/kiosk";
  url.search = "";
  return NextResponse.redirect(url, 307);
}

export const config = {
  // Run on everything except Next's static/image caches and the
  // favicon (the function above still guards /api and files itself).
  matcher: ["/((?!_next/static|_next/image|favicon.ico).*)"],
};
