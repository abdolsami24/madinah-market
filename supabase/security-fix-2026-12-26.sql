-- Dec 26 audit: kitchen JWT must not dump all orders via PostgREST/realtime.
-- Kitchen UI polls /api/kitchen/orders every 5s (paid, 24h, stripped columns).
drop policy if exists "staff can read orders" on public.orders;
revoke select on table public.orders from authenticated;
-- Remove orders from realtime publication if present.
do $$ begin
  if exists (select 1 from pg_publication_tables where pubname='supabase_realtime' and schemaname='public' and tablename='orders') then
    alter publication supabase_realtime drop table public.orders;
  end if;
end $$;
notify pgrst, 'reload schema';
-- Audit roles (run separately, expect only abdolsami24 staff + market3126 kitchen):
-- select p.role, u.email from public.profiles p join auth.users u on u.id=p.id where p.role <> 'customer';
