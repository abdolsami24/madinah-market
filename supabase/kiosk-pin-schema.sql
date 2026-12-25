-- Kiosk check-in PIN (2026-11-28).
-- A customer who checks in at the counter kiosk with just their
-- phone number may set a self-chosen 4-digit code that protects
-- later visits (phone number + code, grocery-loyalty style). Only a
-- scrypt hash + per-user salt are stored (lib/kioskPin.ts) — never
-- the code itself. Run once in the Supabase SQL Editor.
-- Safe to re-run. Until this has run, the kiosk code fails soft:
-- check-in stays number-only and the set-PIN screen says the code
-- isn't available yet (nothing crashes).
alter table public.profiles
  add column if not exists kiosk_pin_hash text,
  add column if not exists kiosk_pin_salt text;

-- RE-AUDIT 2026-12-24: server-side PIN lockout. The pending-token
-- attempt counter alone was resettable by simply re-checking-in
-- (fresh token, att=0), so a 4-digit PIN was brute-forceable online.
-- verify-pin increments these; 5 failures lock the PIN for 15 min.
alter table public.profiles
  add column if not exists kiosk_pin_failed_attempts integer not null default 0,
  add column if not exists kiosk_pin_locked_until timestamptz;
