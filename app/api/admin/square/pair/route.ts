// POST /api/admin/square/pair — Operations → Square Terminal card.
// STAFF ONLY (same staff-token check as the other admin routes).
// Creates a Square device pairing code (Devices API, TERMINAL_API)
// for the store location. The owner types the code on the Square
// Terminal (Settings → Device code) and the Terminal pairs to this
// app; "Refresh devices" on the same card then finds it and saves
// its device id. Audit-logged like every other admin action.

import { NextResponse } from "next/server";
import { supabaseConfigured, verifyKitchenUser } from "@/lib/supabase/server";
import { createDeviceCode, squareEnvConfigured } from "@/lib/square";
import { logAudit } from "@/lib/audit";

export const dynamic = "force-dynamic";

export async function POST(req: Request) {
  if (!supabaseConfigured()) {
    return NextResponse.json({ error: "Database is not configured." }, { status: 503 });
  }
  const user = await verifyKitchenUser(req).catch(() => null);
  if (!user) {
    return NextResponse.json({ error: "Staff login required." }, { status: 401 });
  }
  if (!squareEnvConfigured()) {
    return NextResponse.json(
      {
        error:
          "Square isn't connected yet — the access token and location id go in Vercel first (SQUARE_ACCESS_TOKEN, SQUARE_LOCATION_ID).",
      },
      { status: 400 }
    );
  }
  try {
    const deviceCode = await createDeviceCode();
    await logAudit(user.email ?? user.id, "square.pairing_code", {
      device_code_id: deviceCode.id,
    });
    return NextResponse.json({
      ok: true,
      code: deviceCode.code,
      device_code_id: deviceCode.id,
    });
  } catch (err) {
    console.error("[admin] Square pairing code failed:", err);
    return NextResponse.json(
      {
        error:
          err instanceof Error
            ? `Square said: ${err.message}`
            : "Could not create a pairing code.",
      },
      { status: 502 }
    );
  }
}
