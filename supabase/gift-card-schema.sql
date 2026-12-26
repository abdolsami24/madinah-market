-- Madinah eGift Cards (2026-12-24). Idempotent: safe to run again.
-- Run in Supabase SQL Editor for project zvtcwukmzncmzivpyxqj.
create table if not exists public.gift_cards (
  id uuid primary key default gen_random_uuid(),
  code text not null unique,
  design text not null default 'madinah-food',
  amount_cents integer not null check (amount_cents between 500 and 50000),
  balance_cents integer not null check (balance_cents >= 0 and balance_cents <= amount_cents),
  status text not null default 'pending' check (status in ('pending','active','deactivated')),
  from_name text not null, from_email text not null,
  to_name text not null, to_email text not null,
  message text,
  delivery_date date not null default current_date,
  stripe_session_id text unique,
  paid_at timestamptz,
  receiver_sent_at timestamptz,
  buyer_sent_at timestamptz,
  created_at timestamptz not null default now()
);
create table if not exists public.gift_card_redemptions (
  id uuid primary key default gen_random_uuid(),
  gift_card_id uuid not null references public.gift_cards(id),
  order_id bigint not null,
  amount_cents integer not null check (amount_cents > 0),
  status text not null default 'reserved' check (status in ('reserved','applied','restored')),
  notified_at timestamptz,
  created_at timestamptz not null default now(),
  unique (order_id)
);
alter table public.orders add column if not exists gift_card_cents integer not null default 0;
-- Sender/receiver "gift card used" emails: set once when notified.
alter table public.gift_card_redemptions add column if not exists notified_at timestamptz;
alter table public.gift_cards enable row level security;
alter table public.gift_card_redemptions enable row level security;
-- No public policies: only service-role server code touches these tables.

-- Atomic redemption: row lock prevents double-spend races.
create or replace function public.redeem_gift_card(p_code text, p_amount integer, p_order_id bigint)
returns table(applied_cents integer, balance_cents integer) language plpgsql security definer set search_path = public as $$
#variable_conflict use_column
declare card public.gift_cards; applied integer;
begin
  -- A reservation may only be taken on a still-unpaid order: redeeming
  -- against an already-paid order would deduct balance for food that
  -- was already paid for another way.
  if exists (select 1 from public.orders o where o.id = p_order_id
             and o.payment_status <> 'unpaid') then
    return query select 0, 0; return;
  end if;
  select * into card from public.gift_cards gc where gc.code = upper(trim(p_code)) for update;
  if not found or card.status <> 'active' or card.balance_cents <= 0 or p_amount <= 0
     or card.delivery_date > (now() at time zone 'America/Denver')::date then
    return query select 0, coalesce(card.balance_cents,0); return;
  end if;
  if exists (select 1 from public.gift_card_redemptions r where r.order_id = p_order_id and r.status <> 'restored') then
    return query select 0, card.balance_cents; return;
  end if;
  applied := least(card.balance_cents, p_amount);
  update public.gift_cards gc set balance_cents = gc.balance_cents - applied where gc.id = card.id;
  insert into public.gift_card_redemptions(gift_card_id, order_id, amount_cents, status)
  values (card.id, p_order_id, applied, 'reserved')
  on conflict (order_id) do update set gift_card_id=excluded.gift_card_id,
    amount_cents=excluded.amount_cents, status='reserved', notified_at=null, created_at=now();
  return query select applied, card.balance_cents - applied;
end $$;

create or replace function public.restore_gift_card_for_order(p_order_id bigint)
returns integer language plpgsql security definer set search_path = public as $$
declare r public.gift_card_redemptions;
begin
  -- Never restore a reservation on a paid order (e.g. apply failed
  -- after the flip, then a stale-cancel path fires): the balance
  -- was spent on food the kitchen made — restoring it would let
  -- the same money be spent twice. Unpaid orders restore as before.
  if exists (select 1 from public.orders o where o.id = p_order_id
             and o.payment_status <> 'unpaid') then
    return 0;
  end if;
  select * into r from public.gift_card_redemptions gr where gr.order_id = p_order_id and gr.status='reserved' for update;
  if not found then return 0; end if;
  update public.gift_cards gc set balance_cents = gc.balance_cents + r.amount_cents where gc.id = r.gift_card_id;
  update public.gift_card_redemptions gr set status='restored' where gr.id = r.id;
  update public.orders o set gift_card_cents = 0 where o.id = p_order_id;
  return r.amount_cents;
end $$;

create or replace function public.apply_gift_card_for_order(p_order_id bigint)
returns void language sql security definer set search_path = public as $$
  update public.gift_card_redemptions gr set status='applied'
  where gr.order_id = p_order_id and gr.status='reserved';
$$;
revoke all on function public.redeem_gift_card(text,integer,bigint) from public, anon, authenticated;
revoke all on function public.restore_gift_card_for_order(bigint) from public, anon, authenticated;
revoke all on function public.apply_gift_card_for_order(bigint) from public, anon, authenticated;

-- Service-role server code only (RLS on, no public policies above).
grant all on public.gift_cards to service_role;
grant all on public.gift_card_redemptions to service_role;
grant execute on function public.redeem_gift_card(text,integer,bigint) to service_role;
grant execute on function public.restore_gift_card_for_order(bigint) to service_role;
grant execute on function public.apply_gift_card_for_order(bigint) to service_role;
notify pgrst, 'reload schema';
