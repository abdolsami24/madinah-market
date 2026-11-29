// POST /api/admin/square/devices — Operations → Square Terminal
// card's "Refresh devices". STAFF ONLY (same staff-token check as
// the other admin routes). Lists the Square account's devices and
// saves the paired Terminal's id into site_settings.square_config —
// that saved id is what turns the kiosk's card-only flow on
// (lib/square.isSquareConfigured). When several Terminal-API
// devices are paired, the first PAIRED one wins and the full list
// comes back so the card can show what was found. Audit-logged.

import { NextResponse } from "next/server";
import { supabaseConfigured, verifyKitchenUser } from "@/lib/supabase/server";
import {
  listDevices,
  saveSquareDeviceId,
  squareEnvConfigured,
} from "@/lib/square";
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
    const devices = await listDevices();
    const terminal = devices.find(
      (d) => d.product_type === "TERMINAL_API" && d.status === "PAIRED"
    );
    if (terminal) {
      await saveSquareDeviceId(terminal.id);
    }
    await logAudit(user.email ?? user.id, "square.devices_refresh", {
      found: devices.length,
      saved_device_id: terminal?.id ?? null,
    });
    return NextResponse.json({
      ok: true,
      devices,
      saved_device_id: terminal?.id ?? null,
    });
  } catch (err) {
    console.error("[admin] Square device list failed:", err);
    return NextResponse.json(
      {
        error:
          err instanceof Error
            ? `Square said: ${err.message}`
            : "Could not list Square devices.",
      },
      { status: 502 }
    );
  }
}
