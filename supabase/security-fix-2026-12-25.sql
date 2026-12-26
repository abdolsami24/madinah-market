-- ============================================================================
-- Madinah Market — security fix 2026-12-25 (run ONCE in Supabase SQL
-- Editor; safe to re-run, every statement is idempotent)
--
-- Follows security-fix-2026-12-24.sql (already run). Three gaps the
-- 2026-12-25 slice-C audit found:
--
-- 1. profiles.phone is a kiosk check-in identity but was free text
--    with no uniqueness: two accounts could claim the same number
--    and check-in resolved to whichever profile row came first.
--    Adds a generated phone_normalized (last 10 digits) column and
--    a unique index over it. If duplicates already exist the index
--    creation is skipped with a notice (clean the duplicates, then
--    re-run this file) — check-in already refuses ambiguous numbers
--    in code, so nothing is silently mis-resolved meanwhile.
--
-- 2. The 2026-12-24 file revoked default TABLE privileges for
--    future tables, but Postgres also grants EXECUTE on new
--    functions to PUBLIC and usage on new sequences by default.
--    Revoke those defaults too, and strip anon/authenticated
--    grants on existing public sequences.
--
-- 3. Re-assert RLS + revoked direct grants on every known table
--    (same list as 2026-12-24) so this file alone restores the
--    fail-closed state if an older schema file is ever re-run.
--    Server routes use the service-role key and are unaffected;
--    the kitchen realtime feed keeps its policy-filtered SELECT
--    on orders.
-- ============================================================================

-- 1) Normalized, unique profile phone ---------------------------------------
alter table public.profiles
  add column if not exists phone_normalized text
  generated always as (
    case
      when length(regexp_replace(coalesce(phone, ''), '\D', '', 'g')) >= 10
        then right(regexp_replace(phone, '\D', '', 'g'), 10)
      else null
    end
  ) stored;

do $$
begin
  if exists (
    select phone_normalized
    from public.profiles
    where phone_normalized is not null
    group by phone_normalized
    having count(*) > 1
  ) then
    raise notice
      'profiles.phone_normalized has duplicates — unique index NOT created. Find them with: select phone_normalized, count(*) from public.profiles where phone_normalized is not null group by 1 having count(*) > 1; clear the phone on the wrong account(s), then re-run this file.';
  else
    create unique index if not exists profiles_phone_normalized_uidx
      on public.profiles (phone_normalized)
      where phone_normalized is not null;
  end if;
end $$;

create index if not exists profiles_phone_normalized_idx
  on public.profiles (phone_normalized);

-- 2) Default privileges: functions + sequences -------------------------------
alter default privileges in schema public
  revoke all on tables from anon, authenticated;
alter default privileges in schema public
  revoke all on sequences from anon, authenticated;
alter default privileges in schema public
  revoke execute on functions from public, anon, authenticated;

-- Existing sequences: anon/authenticated need none of them (the
-- service role keeps its grants; identity columns still work for
-- server inserts).
do $$
declare s record;
begin
  for s in
    select sequence_name
    from information_schema.sequences
    where sequence_schema = 'public'
  loop
    execute format(
      'revoke all on sequence public.%I from anon, authenticated',
      s.sequence_name
    );
    execute format(
      'grant all on sequence public.%I to service_role',
      s.sequence_name
    );
  end loop;
end $$;

-- 3) Re-assert fail-closed tables --------------------------------------------
do $$
declare
  t text;
  pol record;
  sensitive text[] := array[
    'profiles', 'points_ledger', 'gift_cards', 'gift_card_redemptions',
    'delivery_quotes', 'admin_audit', 'site_settings',
    'dish_availability', 'promotions', 'dish_photos',
    'menu_categories', 'menu_items', 'pwa_installs', 'welcome_soda_claims'
  ];
begin
  for pol in
    select policyname, tablename from pg_policies
    where schemaname = 'public'
      and (tablename = any (sensitive) or tablename = 'orders')
  loop
    execute format('drop policy if exists %I on public.%I',
                   pol.policyname, pol.tablename);
  end loop;

  foreach t in array sensitive loop
    if to_regclass('public.' || t) is not null then
      execute format('alter table public.%I enable row level security', t);
      execute format('revoke all on table public.%I from anon, authenticated', t);
      execute format('grant all on table public.%I to service_role', t);
    end if;
  end loop;

  if to_regclass('public.orders') is not null then
    alter table public.orders enable row level security;
    -- 2026-12-26: no authenticated SELECT either (see Dec 26 fix);
    -- re-running this file must not resurrect direct order reads.
    revoke all on table public.orders from anon, authenticated;
  end if;
end $$;

-- Gift-card SECURITY DEFINER functions keep a pinned search_path
-- (gift-card-schema.sql now sets it at creation too; this covers a
-- database where that file has not been re-run).
do $$
begin
  begin
    alter function public.redeem_gift_card(text, integer, bigint)
      set search_path = public;
    alter function public.restore_gift_card_for_order(bigint)
      set search_path = public;
    alter function public.apply_gift_card_for_order(bigint)
      set search_path = public;
    revoke all on function public.redeem_gift_card(text, integer, bigint)
      from public, anon, authenticated;
    revoke all on function public.restore_gift_card_for_order(bigint)
      from public, anon, authenticated;
    revoke all on function public.apply_gift_card_for_order(bigint)
      from public, anon, authenticated;
    grant execute on function public.redeem_gift_card(text, integer, bigint)
      to service_role;
    grant execute on function public.restore_gift_card_for_order(bigint)
      to service_role;
    grant execute on function public.apply_gift_card_for_order(bigint)
      to service_role;
  exception when undefined_function then
    null;
  end;
end $$;

notify pgrst, 'reload schema';
