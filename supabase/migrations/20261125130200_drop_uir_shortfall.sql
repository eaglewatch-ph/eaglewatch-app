-- Drop the superseded public.uir_shortfall(uuid[], uuid[], date, date) (issue #2036).
--
-- It returned ONE ROW PER LACKING GUARD-DAY and was replaced by uir_shortfall_by_guard (20261122110000), which aggregates in SQL. No app,
-- test or script caller remains (git grep on main: only its own migrations and historical audit snapshots under docs/audits/).
-- Recovery: re-create it from 20260622120000 (its only CREATE) with its grants from 20260916123000 (authenticated + service_role, no anon).

drop function if exists public.uir_shortfall(uuid[], uuid[], date, date);

do $post$
begin
  if to_regprocedure('public.uir_shortfall(uuid[],uuid[],date,date)') is not null then
    raise exception 'public.uir_shortfall(uuid[],uuid[],date,date) is still there after the drop';
  end if;
  -- the replacement stays, with its grants
  if to_regprocedure('public.uir_shortfall_by_guard(uuid[],uuid[],date,date,uuid)') is null then
    raise exception 'uir_shortfall_by_guard went missing';
  end if;
end;
$post$;
