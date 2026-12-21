-- ============================================================================
-- Madinah Market — Monthly order numbers (owner's rule, 2026-12-21):
-- the displayed order number restarts at #01 every Denver calendar
-- month, everywhere (website, kitchen, printed ticket, admin, SMS).
-- Run ONCE in your Supabase project: SQL Editor -> New query -> paste
-- this whole file -> Run. It is IDEMPOTENT — safe to run again.
--
-- What it adds:
--   * orders.monthly_key    — Denver month "YYYY-MM" the number
--                             belongs to (NULL until assigned).
--   * orders.monthly_number — 1, 2, 3, … within that month (NULL
--                             until assigned). Displayed padded to at
--                             least 2 digits: #01, #12, #123.
--   * A unique index on (monthly_key, monthly_number) so two orders
--     can never share a monthly number; the server retries with the
--     next number on a conflict.
--   * Backfill: existing PAID orders are numbered within their
--     Denver creation month, oldest first. test_paid / unpaid orders
--     are never numbered (they are not real sales).
--
-- New paid orders are numbered by the server at payment time
-- (lib/orders.ts markOrderPaid, Denver month of payment). The
-- internal orders.id is unchanged and remains the key for URLs,
-- Stripe metadata and Shipday matching — only the displayed number
-- is monthly. The website code fails soft until this file is run:
-- orders simply keep showing their internal id.
-- ============================================================================

alter table public.orders
  add column if not exists monthly_key text;

alter table public.orders
  add column if not exists monthly_number integer;

-- Backfill paid orders that have no monthly number yet. Numbering
-- continues after the highest number already present in each month,
-- so re-running this file never renumbers or collides.
with existing as (
  select monthly_key, max(monthly_number) as max_number
  from public.orders
  where monthly_key is not null
    and monthly_number is not null
  group by monthly_key
),
numbered as (
  select
    o.id,
    to_char(o.created_at at time zone 'America/Denver', 'YYYY-MM') as month_key,
    coalesce(e.max_number, 0)
      + row_number() over (
          partition by to_char(o.created_at at time zone 'America/Denver', 'YYYY-MM')
          order by o.created_at, o.id
        ) as next_number
  from public.orders o
  left join existing e
    on e.monthly_key = to_char(o.created_at at time zone 'America/Denver', 'YYYY-MM')
  where o.payment_status = 'paid'
    and o.monthly_number is null
)
update public.orders o
set monthly_key = n.month_key,
    monthly_number = n.next_number
from numbered n
where o.id = n.id;

create unique index if not exists orders_monthly_number_unique_idx
  on public.orders (monthly_key, monthly_number)
  where monthly_key is not null
    and monthly_number is not null;
