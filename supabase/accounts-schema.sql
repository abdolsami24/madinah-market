-- Madinah Market — customer accounts add-on (run ONCE in Supabase SQL Editor)
-- Adds: profiles table (customers + staff roles), orders.user_id link.
-- Safe to re-run: everything is "if not exists" / upsert.

create table if not exists public.profiles (
  id uuid primary key references auth.users(id) on delete cascade,
  role text not null default 'customer' check (role in ('customer', 'staff')),
  display_name text,
  phone text,
  default_address text,
  created_at timestamptz not null default now()
);

-- RLS on, no public policies: all access goes through the service-role
-- API routes after they verify the caller's Supabase Auth token.
alter table public.profiles enable row level security;

-- Link orders to the account that placed them (null = guest checkout).
alter table public.orders
  add column if not exists user_id uuid references auth.users(id);
create index if not exists orders_user_id_idx
  on public.orders (user_id, created_at desc);

-- AUDIT 2026-12-26 (slice B): bootstrap ONLY the two fixed role
-- accounts (same allowlist the API enforces in lib/supabase/server.ts).
-- The previous version promoted EVERY profile-less auth user to
-- 'staff' whenever profiles happened to be empty — including
-- customers who signed up but never opened /account. Existing
-- profiles are never touched (on conflict do nothing), and no other
-- account can be promoted by re-running this file. The kitchen
-- account gets 'kitchen' only if the role check already allows it
-- (kitchen-role-schema.sql); on a fresh database where it does not
-- yet, that one insert is skipped instead of failing the file.
insert into public.profiles (id, role)
  select id, 'staff' from auth.users
  where lower(email) = 'abdolsami24@gmail.com'
  on conflict (id) do nothing;
do $$
begin
  insert into public.profiles (id, role)
    select id, 'kitchen' from auth.users
    where lower(email) = 'market3126@gmail.com'
    on conflict (id) do nothing;
exception
  when check_violation then null; -- run kitchen-role-schema.sql, then re-run
end $$;
