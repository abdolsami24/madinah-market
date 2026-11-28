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
