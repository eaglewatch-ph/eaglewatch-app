-- supabase/migrations/20261219100200_uir_stats_gd_rows_evidence_range.sql
-- PR B, migration C (plan: ~/claude-notes/plans/2026-11-17-ew-pr-b-plan.md, Task 11, item 21). Shipped because the plan's gate fired: under a SESSION role the
-- sound-off arm of v_uir_guard_attendance applied the `report_date between` test as a FILTER over every start row of the viewer's detachments (Bitmap Index Scan on
-- idx_guard_soundoffs_det_submitted with Index Cond on detachment_id only, ~32,500 rows at the measured volume), where the added evidence_at range is an INDEX
-- condition (708 rows; 9.7 ms -> 2.9 ms for the gd_rows read). Numbers and method are in the PR.
--
-- ONE anchored in-place edit of the live uir_stats body (the pattern of 20261125130000): add, next to the kept `gs.report_date between v_from_d and v_to_d` of the
-- gd_rows CTE,
--     and gs.evidence_at >= (v_from_d::timestamp at time zone 'Asia/Manila')
--     and gs.evidence_at <  ((v_to_d + 1)::timestamp at time zone 'Asia/Manila')
-- A pure narrowing: report_date is the PHT date of evidence_at in both arms of the view, so the guard-day set is unchanged (pgTAP + scripts/test_uir_stats_agreement.sql).
-- anchor present -> replace; replacement present -> skip; neither -> raise. The header is restated (language plpgsql stable security invoker, search_path = public,
-- plan_cache_mode = force_custom_plan: create or replace replaces the whole proconfig, h33); the pin block and the grants run on every path (h28).
--
-- ROLLBACK: remove the two evidence_at lines the same way (restore the 20261128090300 body), keeping the header below.

set local lock_timeout = '5s';

do $rebuild$
declare
  v_src text;
  c_old constant text := $o$    where gs.report_date between v_from_d and v_to_d
      and (not v_scoped$o$;
  c_new constant text := $n$    where gs.report_date between v_from_d and v_to_d
      and gs.evidence_at >= (v_from_d::timestamp at time zone 'Asia/Manila')
      and gs.evidence_at <  ((v_to_d + 1)::timestamp at time zone 'Asia/Manila')
      and (not v_scoped$n$;
begin
  select prosrc into v_src from pg_proc p join pg_namespace n on n.oid = p.pronamespace
   where n.nspname = 'public' and p.proname = 'uir_stats' and p.pronargs = 1;
  if v_src is null then
    raise exception 'uir_stats does not exist — this migration edits it, it does not create it';
  end if;

  if position(c_new in v_src) > 0 then
    raise notice 'uir_stats: the gd_rows evidence_at range is already in place, nothing rewritten (postconditions re-asserted)';
  elsif position(c_old in v_src) > 0 then
    v_src := replace(v_src, c_old, c_new);
    execute $head$create or replace function public.uir_stats(p jsonb)
returns jsonb
language plpgsql stable security invoker
  set search_path = public
  set plan_cache_mode = 'force_custom_plan'$head$ || ' as ' || quote_literal(v_src);
  else
    raise exception 'uir_stats: neither the gd_rows report_date anchor nor its evidence_at replacement is in the live body';
  end if;

  select prosrc into v_src from pg_proc where oid = 'public.uir_stats(jsonb)'::regprocedure;
  if position(c_new in v_src) = 0 or position('gs.report_date between v_from_d and v_to_d' in v_src) = 0 then
    raise exception 'uir_stats: the gd_rows range is missing after the edit';
  end if;
end;
$rebuild$;

-- The live half of the pin (the pattern of 20260907230000 / 20260930120000); runs on every path.
do $pins$
declare
  v_cfg text[];
  v_def pg_proc%rowtype;
begin
  select * into v_def from pg_proc p where p.oid = 'public.uir_stats(jsonb)'::regprocedure;
  v_cfg := v_def.proconfig;
  if v_cfg is null or not ('plan_cache_mode=force_custom_plan' = any(v_cfg)) then
    raise exception 'uir_stats did not keep plan_cache_mode=force_custom_plan (proconfig=%)', v_cfg;
  end if;
  if not ('search_path=public' = any(v_cfg)) then
    raise exception 'uir_stats lost its search_path pin (proconfig=%)', v_cfg;
  end if;
  if v_def.prosecdef or v_def.provolatile <> 's' or v_def.prolang <> (select oid from pg_language where lanname = 'plpgsql') then
    raise exception 'uir_stats is not language plpgsql stable security invoker';
  end if;
end;
$pins$;

revoke execute on function public.uir_stats(jsonb) from public, anon;
grant execute on function public.uir_stats(jsonb) to authenticated, service_role;

do $grants$
begin
  if has_function_privilege('anon', 'public.uir_stats(jsonb)', 'execute')
     or not has_function_privilege('authenticated', 'public.uir_stats(jsonb)', 'execute')
     or not has_function_privilege('service_role', 'public.uir_stats(jsonb)', 'execute') then
    raise exception 'uir_stats grants are not authenticated + service_role only';
  end if;
end;
$grants$;
