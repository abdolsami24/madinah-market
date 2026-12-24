-- ============================================================================
-- Madinah Market — Order source tracking (owner's rule, 2026-12-23):
-- every new order records where it came from: 'ios' (native iOS app),
-- 'android' (Android shell app), 'website' (denverhalal.com), or
-- 'kiosk' (counter kiosk). Admin order list, printed ticket ("From:")
-- and Admin Reports (count + money by source per month) read it.
-- Old orders keep NULL = Unknown; they are never guessed.
--
-- Run ONCE in your Supabase project: SQL Editor -> New query -> paste
-- this whole file -> Run. It is IDEMPOTENT — safe to run again.
-- Until it runs, the website code fails soft: orders still save and
-- print exactly as before, only the source is not recorded.
-- ============================================================================

alter table public.orders
  add column if not exists source text;

do $$
begin
  if not exists (
    select 1 from pg_constraint
    where conname = 'orders_source_check'
      and conrelid = 'public.orders'::regclass
  ) then
    alter table public.orders
      add constraint orders_source_check
      check (source is null or source in ('ios', 'android', 'website', 'kiosk'));
  end if;
end $$;

create index if not exists orders_source_idx
  on public.orders (source);
