// GET /api/kiosk/me — the checked-in kiosk customer's session view.
//
// Kiosk check-in (2026-11-28): a customer on the counter tablet can
// optionally check in with just their phone number (POST
// /api/kiosk/checkin — no password, no SMS code). This route is how
// the kiosk learns WHO that is: it verifies the check-in token the
// browser sends (Authorization: Bearer — HMAC-signed, 15-minute
// life, see lib/kioskCheckin.ts) and returns the display name, the
// loyalty balance (getPointsStatus — the exact source the account
// page uses) and the customer's last 3 orders, pre-validated for
// one-tap reorder.
//
// Reorder validation happens HERE, against the current pricing menu
// (getPricingMenuById — the same trusted source the order route
// prices from): a line survives only if the dish still exists, is
// not admin-marked sold out, and every chosen option still exists;
// surviving options are re-priced from today's menu. Dropped dishes
// are reported by name in `skipped` so the kiosk can tell the
// customer instead of silently changing their order.
//
// Device lock first, exactly like the order route: only the store's
// unlocked tablet may call this (403 otherwise). A bad or expired
// token is a 401 — never a silent guest downgrade.

import { NextResponse } from "next/server";
import {
  getServiceClient,
  supabaseConfigured,
} from "@/lib/supabase/server";
import { isKioskUnlocked } from "@/lib/kioskLock";
import { isFreeSodaId } from "@/lib/promo";
import { verifyCheckinRequest } from "@/lib/kioskCheckin";
import { ensureProfile, getProfile } from "@/lib/profiles";
import { getPointsStatus } from "@/lib/points";
import { welcomeSodaEligible } from "@/lib/welcomeSoda";
import { getPricingMenuById } from "@/lib/menuDb";
import { getUnavailableIds } from "@/lib/admin";
import {
  validateSelectedOptions,
  type SelectedOption,
} from "@/lib/menuOptions";

export const dynamic = "force-dynamic";

function bad(message: string, status = 400) {
  return NextResponse.json({ error: message }, { status });
}

interface StoredLine {
  id?: unknown;
  qty?: unknown;
  options?: unknown;
  name?: unknown;
}

export async function GET(req: Request) {
  // Device lock: only the store's own unlocked tablet.
  if (!isKioskUnlocked(req)) {
    return bad("This kiosk is locked. Please ask at the counter.", 403);
  }
  if (!supabaseConfigured()) {
    return bad("Check-in is not configured yet. Please ask at the counter.", 503);
  }
  const claims = verifyCheckinRequest(req);
  if (!claims) {
    return bad("Your check-in session expired — please check in again.", 401);
  }
  const userId = claims.user_id;

  // Profile (created on first sight, same as /api/account/me — the
  // check-in route normally made it already; this is the backstop).
  let profile = await getProfile(userId);
  if (!profile) {
    const supabaseForUser = getServiceClient();
    const { data } = await supabaseForUser.auth.admin.getUserById(userId);
    if (data?.user) profile = await ensureProfile(data.user);
  }
  // Staff/kitchen (or a deleted/unreadable account) never get a
  // kiosk session view, even with a token minted before a role
  // change (audit 2026-12-25).
  if (!profile || profile.role !== "customer") {
    return bad("Your check-in session expired — please check in again.", 401);
  }
  const name = profile.display_name?.trim() || null;

  // Loyalty balance — best-effort, exactly like the account page:
  // null until the loyalty schema exists, never an error.
  let points_balance: number | null = null;
  try {
    points_balance = (await getPointsStatus(userId)).balance;
  } catch {
    points_balance = null;
  }

  // Last 3 orders (cancelled excluded), lines validated for reorder.
  const supabase = getServiceClient();
  const { data: rows, error } = await supabase
    .from("orders")
    .select("id, items_json, total_cents, created_at")
    .eq("user_id", userId)
    .neq("kitchen_status", "cancelled")
    .order("created_at", { ascending: false })
    .limit(3);
  if (error) {
    console.error("[kiosk/me] orders query failed:", error);
    return bad("Could not load your recent orders.", 500);
  }

  const [menuById, unavailable] = await Promise.all([
    getPricingMenuById(),
    getUnavailableIds(),
  ]);

  const recent_orders: {
    id: number;
    created_at: string;
    total_cents: number;
    lines: { id: string; qty: number; options: SelectedOption[] }[];
    skipped: string[];
  }[] = [];

  for (const row of rows ?? []) {
    const stored = (row.items_json ?? []) as StoredLine[];
    const lines: { id: string; qty: number; options: SelectedOption[] }[] = [];
    const skipped: string[] = [];
    for (const raw of stored) {
      const id = String(raw?.id ?? "");
      const qty = Math.floor(Number(raw?.qty));
      const storedName = String(raw?.name ?? "An item");
      // Promo line is server-added per order — never reorder it,
      // and don't report it as "skipped" to the customer.
      if (isFreeSodaId(id)) continue;
      const item = menuById[id];
      if (!item || !Number.isFinite(qty) || qty < 1) {
        skipped.push(storedName);
        continue;
      }
      if (unavailable.has(id)) {
        skipped.push(item.name);
        continue;
      }
      const options = validateSelectedOptions(item.option_groups, raw?.options);
      if (options === null) {
        skipped.push(item.name);
        continue;
      }
      lines.push({ id, qty: Math.min(50, qty), options });
    }
    // An order with nothing left to reorder is not offered at all.
    if (lines.length === 0) continue;
    recent_orders.push({
      id: row.id as number,
      created_at: row.created_at as string,
      total_cents: row.total_cents as number,
      lines,
      skipped,
    });
  }

  return NextResponse.json({
    name,
    phone: claims.phone,
    points_balance,
    // Welcome soda preview for the bag banner (display only).
    welcome_soda_eligible: await welcomeSodaEligible(userId),
    recent_orders,
  });
}
