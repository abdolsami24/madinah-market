// Welcome soda (Sami, 2026-12-26): a signed-in account's FIRST
// paid order with $10+ of food (pickup or delivery) gets one
// separate $0 line, "Welcome 1 FREE Can Soda", one time only.
// It stacks with the every-$50/$100 promo (lib/promo.ts).
//
// The claim is atomic with the paid flip in Postgres
// (supabase/welcome-soda-schema.sql): claim row PK = user_id,
// per-user advisory lock, prior-paid check and items_json append
// all in one transaction. Guests never qualify; existing
// accounts with a prior paid/test_paid order never qualify; an
// abandoned unpaid checkout never consumes it. Until the SQL
// runs, every call here fails soft (no welcome line, payment
// flow unchanged) — run the SQL before/with the deploy.

import { getServiceClient } from "./supabase/server";
import { getUnavailableIds } from "./admin";
import { getPricingMenuById } from "./menuDb";

/** Can soda on the menu and not admin-marked sold out — the
 *  same check checkout uses for the stacking promo. Fail-soft
 *  available, exactly like getUnavailableIds. */
export async function canSodaAvailable(): Promise<boolean> {
  try {
    const [menu, unavailable] = await Promise.all([
      getPricingMenuById(),
      getUnavailableIds(),
    ]);
    return !!menu["can-soda"] && !unavailable.has("can-soda");
  } catch {
    return true;
  }
}

export interface PaidFlipResult<T> {
  flipped: boolean;
  welcome: boolean;
  order: T | null;
}

/**
 * Atomic unpaid -> paid flip + welcome claim via RPC. Returns
 * null when the RPC is unavailable (SQL not run yet) or errors,
 * so the caller falls back to the plain flip — a welcome-soda
 * hiccup must never block a payment.
 */
export async function markPaidWithWelcome<T>(
  orderId: number,
  status: "paid" | "test_paid"
): Promise<PaidFlipResult<T> | null> {
  try {
    const supabase = getServiceClient();
    const { data, error } = await supabase.rpc(
      "mark_order_paid_with_welcome",
      {
        p_order_id: orderId,
        p_status: status,
        p_can_soda_available: await canSodaAvailable(),
      }
    );
    if (error) {
      console.warn("[welcome-soda] paid-flip RPC unavailable:", error.message);
      return null;
    }
    const result = data as PaidFlipResult<T> | null;
    if (!result || typeof result.flipped !== "boolean") return null;
    return result;
  } catch (err) {
    console.warn("[welcome-soda] paid-flip RPC failed:", err);
    return null;
  }
}

/**
 * Claim for an order inserted already-paid (kiosk pay-at-counter
 * test_paid). Best-effort: false on any failure / ineligible.
 */
export async function claimWelcomeForPaidOrder(
  orderId: number
): Promise<boolean> {
  try {
    const supabase = getServiceClient();
    const { data, error } = await supabase.rpc(
      "claim_welcome_soda_for_paid_order",
      {
        p_order_id: orderId,
        p_can_soda_available: await canSodaAvailable(),
      }
    );
    if (error) {
      console.warn("[welcome-soda] claim RPC unavailable:", error.message);
      return false;
    }
    return data === true;
  } catch (err) {
    console.warn("[welcome-soda] claim RPC failed:", err);
    return false;
  }
}

/** Preview eligibility for bag/account banners. Display only —
 *  the claim RPC re-checks atomically at payment. Fail-soft
 *  false (never promise what the server has not confirmed). */
export async function welcomeSodaEligible(
  userId: string | null | undefined
): Promise<boolean> {
  if (!userId) return false;
  try {
    const supabase = getServiceClient();
    const { data, error } = await supabase.rpc("welcome_soda_eligible", {
      p_user_id: userId,
    });
    if (error) return false;
    return data === true;
  } catch {
    return false;
  }
}
