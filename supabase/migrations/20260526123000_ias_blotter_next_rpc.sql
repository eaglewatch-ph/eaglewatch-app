-- e2e replay: relax SQL-function body validation so this file can create
-- functions whose bodies reference tables created by later migrations
-- (no-op on prod, which was applied out of filename order). See 000_bootstrap.
SET check_function_bodies = off;
-- Wrapper RPC for ias_blotter_seq so PostgREST can call it via .rpc('next_ias_blotter_no').
-- SECURITY DEFINER lets authenticated users bump the sequence without direct nextval grants.
-- Used by saveIasRecord in app/dashboard/admin/deployment/guard-movement/actions-ias.ts
-- to mint a race-safe blotter case number (formatted as IAS-YYYY-NNNN client-side via
-- formatBlotterCase in lib/ias/blotter.ts).
create or replace function public.next_ias_blotter_no()
returns bigint
language sql
security definer
set search_path = public
as $$
  select nextval('public.ias_blotter_seq')
$$;

revoke all on function public.next_ias_blotter_no() from public;
grant execute on function public.next_ias_blotter_no() to authenticated, service_role;

comment on function public.next_ias_blotter_no() is
  'Bumps ias_blotter_seq and returns the next bigint. SECURITY DEFINER. Use via PostgREST .rpc().';
