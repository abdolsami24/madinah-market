-- Madinah Market — Welcome soda (Sami, 2026-12-26).
-- New account, FIRST paid order, food subtotal $10+ (pickup or
-- delivery): 1 FREE Can Soda, one time only, as its own $0 line
-- "Welcome 1 FREE Can Soda" in orders.items_json (so ticket,
-- kitchen, Fresh KDS, Admin, owner email and history all show it).
-- Stacks with the every-$50/$100 free-soda promo.
-- Run ONCE in Supabase SQL Editor. Idempotent: safe to re-run.
--
-- Atomicity: the claim row (PK user_id) is inserted in the SAME
-- transaction that flips the order unpaid -> paid
-- (mark_order_paid_with_welcome), under a per-user advisory lock.
-- An abandoned checkout therefore never consumes the welcome
-- soda, and two concurrent first orders can never both claim it:
-- the first to pay wins, the second sees the claim / prior paid
-- order and gets no line. Existing accounts with any prior
-- paid/test_paid order are not eligible.

create table if not exists public.welcome_soda_claims (
  user_id uuid primary key references auth.users(id) on delete cascade,
  order_id bigint not null unique,
  claimed_at timestamptz not null default now()
);
alter table public.welcome_soda_claims enable row level security;
revoke all on table public.welcome_soda_claims from anon, authenticated;
grant all on table public.welcome_soda_claims to service_role;

-- Preview eligibility for bag/account banners (display only;
-- the claim functions below re-check everything atomically).
create or replace function public.welcome_soda_eligible(p_user_id uuid)
returns boolean language sql security definer set search_path = public as $$
  select p_user_id is not null
    and not exists (
      select 1 from auth.users u
      where u.id = p_user_id
        and lower(coalesce(u.email, '')) in
          ('abdolsami24@gmail.com', 'market3126@gmail.com')
    )
    and not exists (
      select 1 from public.profiles pr
      where pr.id = p_user_id and pr.role <> 'customer'
    )
    and not exists (
      select 1 from public.welcome_soda_claims c where c.user_id = p_user_id
    )
    and not exists (
      select 1 from public.orders o
      where o.user_id = p_user_id
        and o.payment_status in ('paid', 'test_paid')
    );
$$;

-- Shared claim core. Caller must already hold the per-user
-- advisory lock and the order row lock. Returns true when this
-- order holds the welcome claim and its line is present.
-- p_require_earliest: for orders inserted already-paid (kiosk
-- pay-at-counter test_paid), two concurrent first orders are
-- both "paid" before either claims — only the earliest such
-- order may claim, so exactly one wins instead of both losing
-- to each other's prior-paid check.
create or replace function public.claim_welcome_soda_locked(
  p_order_id bigint,
  p_can_soda_available boolean,
  p_require_earliest boolean
)
returns boolean language plpgsql security definer set search_path = public as $$
#variable_conflict use_column
declare
  ord public.orders;
  inserted integer;
begin
  select * into ord from public.orders o where o.id = p_order_id;
  if not found then return false; end if;

  -- Already claimed by THIS order (repair/retry): make sure the
  -- line is present exactly once, never claim twice.
  if exists (
    select 1 from public.welcome_soda_claims c
    where c.order_id = p_order_id and c.user_id = ord.user_id
  ) then
    if not exists (
      select 1 from jsonb_array_elements(coalesce(ord.items_json, '[]'::jsonb)) e
      where e->>'id' = 'welcome-free-can-soda'
    ) then
      update public.orders o
      set items_json = coalesce(o.items_json, '[]'::jsonb) || jsonb_build_array(
        jsonb_build_object(
          'id', 'welcome-free-can-soda',
          'name', 'Welcome 1 FREE Can Soda',
          'qty', 1,
          'unit_price_cents', 0,
          'line_total_cents', 0
        )
      )
      where o.id = p_order_id;
    end if;
    return true;
  end if;

  if ord.user_id is null
     or coalesce(ord.subtotal_cents, 0) < 1000
     or not coalesce(p_can_soda_available, false)
     or ord.kitchen_status in ('cancelled', 'cleared')
     or exists (
       select 1 from public.profiles pr
       where pr.id = ord.user_id and pr.role <> 'customer'
     )
     or exists (
       select 1 from auth.users u
       where u.id = ord.user_id
         and lower(coalesce(u.email, '')) in
           ('abdolsami24@gmail.com', 'market3126@gmail.com')
     )
     or exists (
       select 1 from public.welcome_soda_claims c where c.user_id = ord.user_id
     )
  then
    return false;
  end if;

  if p_require_earliest then
    -- This must be the account's earliest paid/test_paid order.
    if exists (
      select 1 from public.orders o
      where o.user_id = ord.user_id
        and o.id <> ord.id
        and o.payment_status in ('paid', 'test_paid')
        and (o.created_at, o.id) < (ord.created_at, ord.id)
    ) then
      return false;
    end if;
  else
    -- First paid order only: any OTHER paid order disqualifies,
    -- even a first order under $10 (it was still the first).
    if exists (
      select 1 from public.orders o
      where o.user_id = ord.user_id
        and o.id <> ord.id
        and o.payment_status in ('paid', 'test_paid')
    ) then
      return false;
    end if;
  end if;

  insert into public.welcome_soda_claims (user_id, order_id)
  values (ord.user_id, p_order_id)
  on conflict (user_id) do nothing;
  get diagnostics inserted = row_count;
  if inserted = 0 then return false; end if;

  -- Append the separate $0 welcome line (strip any pre-existing
  -- copy first so it can never duplicate).
  update public.orders o
  set items_json = (
    select coalesce(jsonb_agg(e order by ord_idx), '[]'::jsonb)
    from jsonb_array_elements(coalesce(o.items_json, '[]'::jsonb))
      with ordinality as t(e, ord_idx)
    where e->>'id' <> 'welcome-free-can-soda'
  ) || jsonb_build_array(
    jsonb_build_object(
      'id', 'welcome-free-can-soda',
      'name', 'Welcome 1 FREE Can Soda',
      'qty', 1,
      'unit_price_cents', 0,
      'line_total_cents', 0
    )
  )
  where o.id = p_order_id;
  return true;
end $$;

-- Atomic paid flip + welcome claim. Returns
-- {flipped, welcome, order} — flipped=false when the order was
-- not unpaid (concurrent winner / already paid); order is the
-- post-flip row (with the welcome line when claimed) so email /
-- Fresh KDS / SMS side-effects all carry it, and the kitchen /
-- printer feeds can never see a paid order before its line.
create or replace function public.mark_order_paid_with_welcome(
  p_order_id bigint,
  p_status text,
  p_can_soda_available boolean
)
returns jsonb language plpgsql security definer set search_path = public as $$
#variable_conflict use_column
declare
  ord public.orders;
  welcome boolean := false;
begin
  if p_status not in ('paid', 'test_paid') then
    raise exception 'invalid payment status %', p_status;
  end if;
  select * into ord from public.orders o where o.id = p_order_id for update;
  if not found then
    return jsonb_build_object('flipped', false, 'welcome', false, 'order', null);
  end if;
  if ord.payment_status <> 'unpaid' then
    return jsonb_build_object(
      'flipped', false, 'welcome', false, 'order', to_jsonb(ord)
    );
  end if;
  if ord.user_id is not null then
    perform pg_advisory_xact_lock(hashtext('welcome-soda:' || ord.user_id::text));
  end if;
  update public.orders o set payment_status = p_status where o.id = p_order_id;
  welcome := public.claim_welcome_soda_locked(
    p_order_id, p_can_soda_available, false
  );
  select * into ord from public.orders o where o.id = p_order_id;
  return jsonb_build_object(
    'flipped', true, 'welcome', welcome, 'order', to_jsonb(ord)
  );
end $$;

-- Claim for an order inserted already-paid (kiosk pay-at-counter
-- test_paid path, which never passes through markOrderPaid).
-- Call immediately after insert, before Fresh KDS / points.
create or replace function public.claim_welcome_soda_for_paid_order(
  p_order_id bigint,
  p_can_soda_available boolean
)
returns boolean language plpgsql security definer set search_path = public as $$
#variable_conflict use_column
declare
  ord public.orders;
begin
  select * into ord from public.orders o where o.id = p_order_id for update;
  if not found or ord.payment_status not in ('paid', 'test_paid') then
    return false;
  end if;
  if ord.user_id is not null then
    perform pg_advisory_xact_lock(hashtext('welcome-soda:' || ord.user_id::text));
  end if;
  return public.claim_welcome_soda_locked(
    p_order_id, p_can_soda_available, true
  );
end $$;

revoke all on function public.welcome_soda_eligible(uuid)
  from public, anon, authenticated;
revoke all on function public.claim_welcome_soda_locked(bigint, boolean, boolean)
  from public, anon, authenticated;
revoke all on function public.mark_order_paid_with_welcome(bigint, text, boolean)
  from public, anon, authenticated;
revoke all on function public.claim_welcome_soda_for_paid_order(bigint, boolean)
  from public, anon, authenticated;
grant execute on function public.welcome_soda_eligible(uuid) to service_role;
grant execute on function public.mark_order_paid_with_welcome(bigint, text, boolean)
  to service_role;
grant execute on function public.claim_welcome_soda_for_paid_order(bigint, boolean)
  to service_role;
-- claim_welcome_soda_locked is internal: no direct grant (the
-- security-definer callers above run it as the function owner).

notify pgrst, 'reload schema';
