-- Proof for migration 20261125130200_drop_uir_shortfall (issue #2036): the per-guard-day RPC is gone, its per-guard replacement stays.
begin;
create extension if not exists pgtap with schema extensions;
select plan(2);
select hasnt_function('public', 'uir_shortfall', array['uuid[]', 'uuid[]', 'date', 'date'], 'public.uir_shortfall(uuid[], uuid[], date, date) is dropped');
select has_function('public', 'uir_shortfall_by_guard', array['uuid[]', 'uuid[]', 'date', 'date', 'uuid', 'uuid', 'uuid[]'], 'uir_shortfall_by_guard (its replacement) is still there');
select * from finish();
rollback;
