-- Square Terminal payments for the counter kiosk (2026-11-28).
-- A kiosk order paid by card on the store's Square Terminal carries
-- the Square ids of that payment: the Terminal checkout that
-- collected it and the payment Square created. The webhook and the
-- kiosk's status polling find the order by square_checkout_id (the
-- checkout also carries our order id as its reference_id, which the
-- code falls back to — so finalizing works even before this runs,
-- and these columns are what make the link exact).
-- Run once in the Supabase SQL Editor. Safe to re-run. Until this
-- has run, the kiosk code fails soft: card orders still finalize via
-- the reference_id fallback, the payment id just isn't stored.
alter table public.orders
  add column if not exists square_checkout_id text,
  add column if not exists square_payment_id text;

create index if not exists orders_square_checkout_id_idx
  on public.orders (square_checkout_id);
