-- ============================================================================
-- Madinah Market — security fix 2026-12-24 (run ONCE in Supabase SQL Editor;
-- safe to re-run, every statement is idempotent)
--
-- THE HOLE: the orders RLS policy was
--   create policy "staff can read orders" on public.orders
--     for select to authenticated using (true);
-- "authenticated" means ANY signed-in account — including customers who
-- signed up on the website. Any customer could read every order
-- (names, phones, addresses, totals) directly through the Supabase API.
--
-- THE FIX (as amended 2026-12-26, slice B): NO direct authenticated
-- read on orders at all. The Dec 24 policy-filtered SELECT still let
-- any staff/kitchen JWT dump every order via PostgREST/realtime,
-- bypassing the API fixed-email allowlist; Dec 26 removed it and
-- re-running this file must not resurrect it. Kitchen/Admin read
-- through service-role API routes only.
-- ============================================================================

-- Profiles table (exists already on the live project; harmless if so).
create table if not exists public.profiles (
  id uuid primary key references auth.users(id) on delete cascade,
  role text not null default 'customer'
    check (role in ('customer', 'kitchen', 'staff')),
  display_name text,
  phone text,
  default_address text,
  created_at timestamptz not null default now()
);
alter table public.profiles enable row level security;
revoke all on table public.profiles from anon, authenticated;

-- Role check as a SECURITY DEFINER function: the orders policy can
-- consult profiles without granting authenticated users any direct
-- access to the profiles table (and without RLS recursion).
create or replace function public.is_staff_or_kitchen()
returns boolean
language plpgsql
stable
security definer
set search_path = public
as $$
begin
  return exists (
    select 1 from public.profiles
    where id = auth.uid() and role in ('staff', 'kitchen')
  );
end;
$$;
revoke all on function public.is_staff_or_kitchen() from public, anon;
grant execute on function public.is_staff_or_kitchen() to authenticated;

alter table public.orders enable row level security;

drop policy if exists "staff can read orders" on public.orders;
revoke all on table public.orders from anon, authenticated;
do $$
begin
  if exists (select 1 from pg_publication_tables
             where pubname = 'supabase_realtime'
               and schemaname = 'public' and tablename = 'orders') then
    alter publication supabase_realtime drop table public.orders;
  end if;
exception
  when undefined_object then null;
end $$;

-- Verify afterwards (optional): this should list NO policies.
-- select policyname, roles, cmd, qual from pg_policies
-- where schemaname = 'public' and tablename = 'orders';

-- ============================================================================
-- RE-AUDIT EXTENSION (2026-12-24, slice C): the fix above closed
-- orders/profiles only. Every other table the server touches was
-- relying on "RLS on + no policies" from its own schema file — true
-- if each file ran, unverifiable from the repo (pwa_installs has no
-- schema file at all), and Supabase's default grants give anon /
-- authenticated table privileges that only RLS holds back. This
-- section makes the whole public schema fail closed in one run:
-- RLS on, every policy dropped (orders included, per 2026-12-26),
-- and direct anon/authenticated grants revoked. Server routes use
-- the service-role key and are unaffected.
-- ============================================================================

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
end $$;

-- Future tables created in the SQL editor must not silently regain
-- Supabase's default anon/authenticated grants.
alter default privileges in schema public
  revoke all on tables from anon, authenticated;

-- Gift-card SECURITY DEFINER functions: pin search_path (they were
-- created without one) and re-assert service-role-only execution.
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
    null; -- gift-card-schema.sql not run yet; it revokes on creation
  end;
end $$;

-- Account deletion: orders.user_id was created with no ON DELETE
-- action, so deleting an auth user who had ever ordered signed-in
-- failed on the FK (and the app route had already deleted the
-- profile). Order history must survive with user_id cleared.
do $$
declare c text;
begin
  if exists (
    select 1 from information_schema.columns
    where table_schema = 'public' and table_name = 'orders'
      and column_name = 'user_id'
  ) then
    for c in
      select con.conname from pg_constraint con
      where con.conrelid = 'public.orders'::regclass
        and con.contype = 'f'
        and pg_get_constraintdef(con.oid) like '%user_id%auth.users%'
    loop
      execute format('alter table public.orders drop constraint %I', c);
    end loop;
    alter table public.orders
      add constraint orders_user_id_fkey
      foreign key (user_id) references auth.users(id) on delete set null;
  end if;
end $$;

-- Kiosk PIN lockout columns (also in kiosk-pin-schema.sql; repeated
-- here so this one file is the complete re-audit migration).
alter table public.profiles
  add column if not exists kiosk_pin_failed_attempts integer not null default 0,
  add column if not exists kiosk_pin_locked_until timestamptz;

notify pgrst, 'reload schema';
