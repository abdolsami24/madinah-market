// POST /api/admin/square/devices — Operations → Square Terminal
// card's "Refresh devices". STAFF ONLY (same staff-token check as
// the other admin routes). Lists the Square account's devices and
// saves the paired Terminal's id into site_settings.square_config —
// that saved id is what turns the kiosk's card-only flow on
// (lib/square.isSquareConfigured). When several Terminal-API
// devices are paired, the first PAIRED one wins and the full list
// comes back so the card can show what was found. Audit-logged.

import { NextResponse } from "next/server";
import { supabaseConfigured, verifyAdminUser } from "@/lib/supabase/server";
import {
  listDeviceCodes,
  listDevices,
  saveSquareDeviceId,
  squareEnvConfigured,
  squareLocationId,
  type SquareDeviceCode,
} from "@/lib/square";
import { logAudit } from "@/lib/audit";

export const dynamic = "force-dynamic";

export async function POST(req: Request) {
  if (!supabaseConfigured()) {
    return NextResponse.json({ error: "Database is not configured." }, { status: 503 });
  }
  const user = await verifyAdminUser(req).catch(() => null);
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
    // Only a Terminal paired to THIS store's location may become
    // the kiosk's device — a paired Terminal at another location
    // would take the kiosk's payments on the wrong counter.
    const locationId = squareLocationId();
    const terminal = devices.find(
      (d) =>
        d.product_type === "TERMINAL_API" &&
        d.status === "PAIRED" &&
        (!d.location_id || d.location_id === locationId)
    );
    let savedId = terminal?.id ?? null;
    if (savedId) {
      await saveSquareDeviceId(savedId);
    }
    // Fallback: ask Square about the pairing codes themselves. A
    // code the Terminal consumed reads PAIRED and carries the
    // device_id it paired — the deterministic record, used when
    // ListDevices doesn't surface the Terminal-API device (seen
    // live 2026-11-29: the list held only the POS registration
    // while the Terminal sat paired on its idle screen).
    let deviceCodes: SquareDeviceCode[] = [];
    if (!savedId) {
      try {
        deviceCodes = await listDeviceCodes();
        const paired = deviceCodes.find(
          (c) =>
            c.product_type === "TERMINAL_API" &&
            c.status === "PAIRED" &&
            c.device_id
        );
        if (paired?.device_id) {
          await saveSquareDeviceId(paired.device_id);
          savedId = paired.device_id;
        }
      } catch (err) {
        console.error("[admin] Square device-code list failed:", err);
      }
    }
    await logAudit(user.email ?? user.id, "square.devices_refresh", {
      found: devices.length,
      saved_device_id: savedId,
      codes: deviceCodes.map((c) => ({ code: c.code, status: c.status })),
    });
    return NextResponse.json({
      ok: true,
      devices,
      device_codes: deviceCodes,
      saved_device_id: savedId,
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
