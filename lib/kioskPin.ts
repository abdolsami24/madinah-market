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
  | { kind: "unavailable" } // columns not migrated yet
  // Audit 2026-12-25: a real read failure is NOT "unavailable".
  // Callers must fail closed on "error" — previously every error
  // read as "no PIN columns", so a transient DB failure at check-in
  // silently skipped the PIN gate and issued a full token.
  | { kind: "error" };

/** PostgREST/Postgres signals for "column does not exist". */
function isMissingColumn(error: { message?: string; code?: string } | null): boolean {
  if (!error) return false;
  const text = `${error.message ?? ""} ${error.code ?? ""}`;
  return /42703|PGRST204|column .* does not exist|could not find the .* column/i.test(
    text
  );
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
      return { kind: "error" };
    }
    if (!data) return { kind: "error" }; // no profile row — fail closed
    const hash = (data.kiosk_pin_hash as string | null) ?? null;
    const salt = (data.kiosk_pin_salt as string | null) ?? null;
    if (hash && salt) return { kind: "set", hash, salt };
    return { kind: "none" };
  } catch (err) {
    console.error("[kioskPin] read threw:", err);
    return { kind: "error" };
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
// ONLY until the lockout columns are migrated (kiosk-pin-schema.sql,
// already run live): claimPinAttempt reports "unavailable" then,
// and "error" — which callers must refuse on — for anything else.
export const PIN_MAX_FAILURES = 5;
export const PIN_LOCK_MS = 15 * 60 * 1000;

export type PinAttemptClaim = "ok" | "locked" | "unavailable" | "error";

/**
 * Atomically claims ONE PIN-guess slot BEFORE the typed PIN is
 * checked (audit 2026-12-25). The previous design checked the lock,
 * tested the PIN, then incremented a read-modify-write counter —
 * so N parallel guesses all passed the lock check and all tested
 * their PIN before any increment landed, bypassing the 5-try limit
 * entirely. Here the counter is bumped with a compare-and-swap
 * update (WHERE attempts = the value just read); only the CAS
 * winner may test its PIN, losers re-read and claim the next slot
 * or find the account locked. At most PIN_MAX_FAILURES guesses are
 * ever tested per lock window, however parallel the attacker is.
 * A correct PIN resets the counter (resetPinFailures), so claiming
 * before checking costs a legitimate customer nothing.
 *
 * "unavailable" = lockout columns not migrated yet (legacy
 * token-counter-only behavior); any other failure is "error" and
 * the caller must refuse rather than test the PIN uncounted.
 */
export async function claimPinAttempt(
  supabase: SupabaseClient,
  userId: string
): Promise<PinAttemptClaim> {
  for (let round = 0; round < 25; round++) {
    let data: {
      kiosk_pin_failed_attempts: number | null;
      kiosk_pin_locked_until: string | null;
    } | null;
    try {
      const res = await supabase
        .from("profiles")
        .select("kiosk_pin_failed_attempts, kiosk_pin_locked_until")
        .eq("id", userId)
        .maybeSingle();
      if (res.error) {
        return isMissingColumn(res.error) ? "unavailable" : "error";
      }
      data = res.data;
    } catch {
      return "error";
    }
    if (!data) return "error"; // no profile row — fail closed
    const now = Date.now();
    const lockedUntil = data.kiosk_pin_locked_until
      ? Date.parse(data.kiosk_pin_locked_until)
      : 0;
    if (lockedUntil > now) return "locked";
    // An expired lock starts a fresh window: the stale counter
    // (already >= the limit) must not re-lock on the first guess.
    const base =
      lockedUntil > 0
        ? 0
        : ((data.kiosk_pin_failed_attempts as number | null) ?? 0);
    if (base >= PIN_MAX_FAILURES) return "locked";
    const attempts = base + 1;
    try {
      // CAS: only one parallel claim can move the counter from
      // the value (and lock stamp) this round read. Nulls need
      // IS NULL — PostgREST eq.null never matches.
      let cas = supabase
        .from("profiles")
        .update({
          kiosk_pin_failed_attempts: attempts,
          kiosk_pin_locked_until:
            attempts >= PIN_MAX_FAILURES
              ? new Date(now + PIN_LOCK_MS).toISOString()
              : null,
        })
        .eq("id", userId);
      cas =
        data.kiosk_pin_failed_attempts == null
          ? cas.is("kiosk_pin_failed_attempts", null)
          : cas.eq("kiosk_pin_failed_attempts", data.kiosk_pin_failed_attempts);
      cas =
        data.kiosk_pin_locked_until == null
          ? cas.is("kiosk_pin_locked_until", null)
          : cas.eq("kiosk_pin_locked_until", data.kiosk_pin_locked_until);
      const { data: updated, error } = await cas.select("id").maybeSingle();
      if (error) return isMissingColumn(error) ? "unavailable" : "error";
      if (updated) return "ok";
      // Lost the CAS race — loop, re-read, claim the next slot.
    } catch {
      return "error";
    }
  }
  return "locked"; // extreme contention: refuse rather than guess free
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
