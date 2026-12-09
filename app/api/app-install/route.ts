// POST /api/app-install — one row per device that installed the
// storefront PWA (or first opened it as an installed app). Feeds the
// "Website app installs" stat on Admin → Overview.
//
// The client (Storefront) fires this at most once per device: the
// browser's `appinstalled` event on Android/Chrome (kind "installed"),
// or the first standalone-mode launch (kind "standalone" — also the
// only signal iOS Safari gives). Counting is best-effort by design:
// no auth, no personal data, and every failure is a quiet non-200 the
// client ignores. Inserts go through the service-role client; the
// pwa_installs table has RLS on with no public policies, so this
// server route is the only way in. Until the owner runs the one-time
// SQL that creates the table, inserts fail and the Overview card
// shows "setup pending" instead of a number.

import { NextResponse } from "next/server";
import { getServiceClient } from "../../../lib/supabase/server";

export async function POST(req: Request) {
  try {
    const body = (await req.json().catch(() => ({}))) as { kind?: unknown };
    const kind = body.kind === "standalone" ? "standalone" : "installed";
    const supabase = getServiceClient();
    const { error } = await supabase.from("pwa_installs").insert({ kind });
    if (error) return NextResponse.json({ ok: false }, { status: 503 });
    return NextResponse.json({ ok: true });
  } catch {
    return NextResponse.json({ ok: false }, { status: 500 });
  }
}
