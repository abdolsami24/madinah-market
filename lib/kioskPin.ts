// Kiosk check-in PIN storage (2026-11-28) — server-side only.
//
// A checked-in customer may protect later visits with a self-chosen
// 4-digit code (phone number + code, grocery-loyalty style). Only a
// scrypt hash is stored — node:crypto scrypt with a random per-user
// salt, in profiles.kiosk_pin_hash / kiosk_pin_salt (migration:
// supabase/kiosk-pin-schema.sql). The code itself is never stored,
// logged or returned.
//
// FAIL-SOFT until the owner runs that migration: every function here
// treats "the PIN columns don't exist yet" as a normal state, never
// an exception — check-in then behaves as if nobody has a PIN
// (number-only) and set-pin answers "not available yet".

import { randomBytes, scryptSync, timingSafeEqual } from "node:crypto";
import type { SupabaseClient } from "@supabase/supabase-js";

const KEY_LEN = 32;

export type PinState =
  | { kind: "set"; hash: string; salt: string }
  | { kind: "none" }
  | { kind: "unavailable" }; // columns not migrated yet

/** PostgREST/Postgres signals for "column does not exist". */
function isMissingColumn(error: { message?: string; code?: string } | null): boolean {
  if (!error) return false;
  const text = `${error.message ?? ""} ${error.code ?? ""}`;
  return /kiosk_pin|42703|PGRST204/i.test(text);
}

/** Reads the account's PIN state. Never throws. */
export async function getPinState(
  supabase: SupabaseClient,
  userId: string
): Promise<PinState> {
  try {
    const { data, error } = await supabase
      .from("profiles")
      .select("kiosk_pin_hash, kiosk_pin_salt")
      .eq("id", userId)
      .maybeSingle();
    if (error) {
      if (isMissingColumn(error)) return { kind: "unavailable" };
      console.error("[kioskPin] read failed:", error);
      return { kind: "unavailable" };
    }
    const hash = (data?.kiosk_pin_hash as string | null) ?? null;
    const salt = (data?.kiosk_pin_salt as string | null) ?? null;
    if (hash && salt) return { kind: "set", hash, salt };
    return { kind: "none" };
  } catch (err) {
    console.error("[kioskPin] read threw:", err);
    return { kind: "unavailable" };
  }
}

function derive(pin: string, saltHex: string): Buffer {
  return scryptSync(pin, Buffer.from(saltHex, "hex"), KEY_LEN);
}

/** Constant-time check of a typed code against the stored hash. */
export function pinMatches(pin: string, hashHex: string, saltHex: string): boolean {
  try {
    const derived = derive(pin, saltHex);
    const stored = Buffer.from(hashHex, "hex");
    return derived.length === stored.length && timingSafeEqual(derived, stored);
  } catch {
    return false;
  }
}

/**
 * Stores (or replaces) the account's PIN as a fresh scrypt hash +
 * salt. Returns false when the columns aren't migrated yet (or the
 * write failed) so the caller can answer "not available yet".
 */
export async function storePin(
  supabase: SupabaseClient,
  userId: string,
  pin: string
): Promise<boolean> {
  const salt = randomBytes(16).toString("hex");
  const hash = derive(pin, salt).toString("hex");
  try {
    const { error } = await supabase
      .from("profiles")
      .update({ kiosk_pin_hash: hash, kiosk_pin_salt: salt })
      .eq("id", userId);
    if (error) {
      if (!isMissingColumn(error)) {
        console.error("[kioskPin] store failed:", error);
      }
      return false;
    }
    return true;
  } catch (err) {
    console.error("[kioskPin] store threw:", err);
    return false;
  }
}

/** A kiosk PIN is exactly 4 digits — nothing else is accepted. */
export function isValidPinFormat(pin: unknown): pin is string {
  return typeof pin === "string" && /^\d{4}$/.test(pin);
}

// ---- Server-side PIN lockout (re-audit 2026-12-24) -------------------------
// The pending-token attempt counter resets whenever check-in is
// re-run, so it never actually limited online guessing of a 4-digit
// PIN. These counters live on the profile row instead: 5 failures
// lock PIN verification for 15 minutes, whoever asks. Fail-soft
// until the lockout columns are migrated (kiosk-pin-schema.sql):
// reads report "not locked" and writes no-op, exactly like the PIN
// columns themselves before their migration.
export const PIN_MAX_FAILURES = 5;
export const PIN_LOCK_MS = 15 * 60 * 1000;

export async function pinLockedUntil(
  supabase: SupabaseClient,
  userId: string
): Promise<number> {
  try {
    const { data, error } = await supabase
      .from("profiles")
      .select("kiosk_pin_locked_until")
      .eq("id", userId)
      .maybeSingle();
    if (error || !data?.kiosk_pin_locked_until) return 0;
    const t = Date.parse(data.kiosk_pin_locked_until as string);
    return Number.isFinite(t) ? t : 0;
  } catch {
    return 0;
  }
}

/** Records one wrong PIN; locks the account PIN at the limit. */
export async function recordPinFailure(
  supabase: SupabaseClient,
  userId: string
): Promise<void> {
  try {
    const { data, error } = await supabase
      .from("profiles")
      .select("kiosk_pin_failed_attempts")
      .eq("id", userId)
      .maybeSingle();
    if (error) return; // columns not migrated yet — fail soft
    const attempts =
      ((data?.kiosk_pin_failed_attempts as number | null) ?? 0) + 1;
    await supabase
      .from("profiles")
      .update({
        kiosk_pin_failed_attempts: attempts,
        kiosk_pin_locked_until:
          attempts >= PIN_MAX_FAILURES
            ? new Date(Date.now() + PIN_LOCK_MS).toISOString()
            : null,
      })
      .eq("id", userId);
  } catch {
    /* fail soft */
  }
}

export async function resetPinFailures(
  supabase: SupabaseClient,
  userId: string
): Promise<void> {
  try {
    await supabase
      .from("profiles")
      .update({ kiosk_pin_failed_attempts: 0, kiosk_pin_locked_until: null })
      .eq("id", userId);
  } catch {
    /* fail soft */
  }
}
