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
-- THE FIX: only profiles.role in ('staff','kitchen') may read orders
-- (that is what the kitchen realtime feed needs); direct table grants
-- for anon/authenticated are revoked except the policy-filtered
-- SELECT. Server routes use the service-role key and are unaffected.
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
create policy "staff can read orders"
  on public.orders
  for select
  to authenticated
  using (public.is_staff_or_kitchen());

revoke all on table public.orders from anon, authenticated;
grant select on table public.orders to authenticated;

-- Verify afterwards (optional): this should list the one policy above
-- with qual = is_staff_or_kitchen().
-- select policyname, roles, cmd, qual from pg_policies
-- where schemaname = 'public' and tablename = 'orders';
