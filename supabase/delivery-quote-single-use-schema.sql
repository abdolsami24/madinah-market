-- Madinah Market — delivery quote single-use + tip binding
-- (audit 2026-12-25). Run ONCE in Supabase SQL Editor. Idempotent.
--
-- Why:
--  * A stored quote's DoorDash external_delivery_id becomes the
--    delivery's idempotency key. Spending one quote on two paid
--    orders would make the second order share the first delivery.
--    The app already rejects a quote an order references; this
--    unique index closes the concurrent-checkout race too.
--    NOTE: if two existing orders already share a delivery_quote_id,
--    index creation fails — check first:
--      select delivery_quote_id, count(*) from public.orders
--      where delivery_quote_id is not null
--      group by 1 having count(*) > 1;
--    (Keep the paid order's quote; null the unpaid duplicate's.)
--  * tip_cents records the tip a DoorDash quote was priced with, so
--    checkout can reject spending a tipped (fee-discounted) quote
--    with the tip removed. The app fails soft until this column
--    exists.

alter table public.delivery_quotes
  add column if not exists tip_cents int;

create unique index if not exists orders_delivery_quote_id_unique
  on public.orders (delivery_quote_id)
  where delivery_quote_id is not null;
