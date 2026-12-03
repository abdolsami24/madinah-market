-- Kitchen-only employee logins (2026-12-03).
-- Widens the profiles.role check (from accounts-schema.sql) to allow
-- 'kitchen': an employee role that opens the kitchen portal ONLY —
-- Admin APIs require 'staff'. Run ONCE in Supabase → SQL Editor.
-- Safe to run before or after the website update deploys; until it
-- runs, the Admin → Staff "Make Kitchen" button shows a setup note
-- and everything else keeps working exactly as before.

alter table public.profiles
  drop constraint if exists profiles_role_check;

alter table public.profiles
  add constraint profiles_role_check
  check (role in ('customer', 'kitchen', 'staff'));
