-- ============================================================================
-- Madinah Market — Supabase database schema
-- Run this ONCE in your Supabase project: SQL Editor -> New query -> paste
-- this whole file -> Run.
-- ============================================================================

create table if not exists public.orders (
  id bigint generated always as identity primary key,
  customer_name text,
  customer_phone text,
  items_json jsonb not null,
  subtotal_cents int not null,
  tax_cents int not null,
  delivery_fee_cents int not null default 0,
  tip_cents int not null default 0,
  total_cents int not null,
  fulfillment text not null default 'pickup'
    check (fulfillment in ('pickup', 'delivery')),
  delivery_address text,
  payment_status text not null default 'unpaid'
    check (payment_status in ('unpaid', 'paid', 'test_paid')),
  kitchen_status text not null default 'new'
    check (kitchen_status in ('new', 'accepted', 'preparing', 'ready', 'completed', 'cancelled', 'cleared')),
  stripe_session_id text,
  shipday_order_id text,
  shipday_status text,
  created_at timestamptz not null default now()
);

create index if not exists orders_created_at_idx on public.orders (created_at desc);
create index if not exists orders_stripe_session_idx on public.orders (stripe_session_id);
create index if not exists orders_shipday_id_idx on public.orders (shipday_order_id);

-- ----------------------------------------------------------------------------
-- Row Level Security: the orders table is CLOSED to the public.
-- * Anonymous visitors get NO direct access at all. Public pages read data
--   only through the website's server API routes (which use the secret
--   service-role key after their own checks: phone match for tracking,
--   numbers-only for the TV board).
-- * Logged-in CUSTOMERS also get no direct access. Only accounts whose
--   profiles.role is 'staff' or 'kitchen' may READ orders, so the
--   kitchen screen's realtime feed can wake up instantly. (Previously
--   this policy was `using (true)` for every authenticated user, so any
--   signed-up customer could read every order directly via the API.)
-- * All writes go through the session-checked server routes.
-- * The service role bypasses RLS (server only — never expose that key).
-- ----------------------------------------------------------------------------

-- Profiles (also created by accounts-schema.sql; created here too so
-- this file is safe to run first / on its own).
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

-- AUDIT 2026-12-26 (slice B): NO direct authenticated read on orders.
-- The old "staff can read orders" policy + SELECT grant let any
-- staff/kitchen JWT dump every order (names/phones/addresses) via
-- PostgREST/realtime, bypassing the API's fixed-email allowlist and
-- column stripping. Kitchen/Admin read through service-role API
-- routes only (/api/kitchen/orders polls). Re-running this file must
-- never resurrect the policy, the grant, or the realtime entry.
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
