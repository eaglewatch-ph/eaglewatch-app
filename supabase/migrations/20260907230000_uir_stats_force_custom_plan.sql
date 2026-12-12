-- 20260907230000_uir_stats_force_custom_plan.sql
--
-- Pin uir_stats and uir_stats_base to custom plans.
--
-- Measured on production, 7 Sep 2026. Calling uir_stats repeatedly on ONE connection
-- with the default 30-day window:
--
--   run 1  1,734 ms      run 5   1,567 ms
--   run 2  1,745 ms      run 6  16,094 ms   <-- generic plan
--   run 3  1,712 ms      run 7  11,538 ms
--   run 4  1,567 ms
--
-- Postgres builds a generic plan on the sixth execution of a cached statement. Every
-- measurement anyone has taken of this RPC -- including the 1,723 ms and 1,636 ms
-- figures in PR #1065 -- was taken on a FRESH connection, so it only ever saw a custom
-- plan. PostgREST pools long-lived connections and prepares statements, so in
-- production the sixth and every later page load pays the generic plan.
--
-- Why it collapses: every filter arrives as a plpgsql local, i.e. a plan parameter.
-- Under a custom plan those fold to constants, so `v_client is null or dd.client_id =
-- v_client` disappears and the row estimates are real. Under a generic plan nothing
-- folds, every estimate collapses to rows=1, and the planner picks nested loops that
-- re-execute once per row. Measured in isolation, same parameters, custom vs generic:
--
--   uir_stats_base, 30-day window          73 ms  ->  1,349 ms   (18x)
--   uir_stats_base, all history (backlog) 105 ms  ->  3,669 ms   (35x)
--   the gd_rows CTE alone                  49 ms  ->  2,741 ms   (56x)
--
-- (The "generic-plan worst case 81 ms, no cliff" recorded for uir_stats_base in
-- PR #1065 does not reproduce; the numbers above are `set plan_cache_mode =
-- force_generic_plan` against the deployed function.)
--
-- The fix is the planner setting, not another query rewrite. A function-level SET is
-- applied for the duration of the call, so every statement inside these two functions
-- is planned against the actual parameter values on every call. The cost is replanning:
-- about 40-55 ms of planning time per call, against 10,000+ ms saved on every call
-- after the fifth.
--
-- Neither function can be inlined anyway (both are plpgsql and both already carry
-- SET search_path), so adding a second SET clause changes nothing structurally.
-- Nothing about either query's shape or output changes here.
--
-- After: 9 consecutive calls on one connection, 1,151 / 1,163 / 1,151 / 1,297 / 1,333 /
-- 1,287 / 1,375 / 1,359 / 1,361 ms. Median 1,297 ms, worst 1,375 ms, no cliff.
alter function public.uir_stats(jsonb)      set plan_cache_mode = 'force_custom_plan';
alter function public.uir_stats_base(jsonb) set plan_cache_mode = 'force_custom_plan';

-- replay-ok: catalog assertions plus smoke calls; nothing here depends on a row
--             existing, so it is a no-op on an empty database.
do $$
declare
  v_cfg text[];
  v_fn text;
begin
  foreach v_fn in array array['uir_stats(jsonb)', 'uir_stats_base(jsonb)'] loop
    select p.proconfig into v_cfg from pg_proc p
     where p.oid = ('public.' || v_fn)::regprocedure;
    if v_cfg is null or not ('plan_cache_mode=force_custom_plan' = any(v_cfg)) then
      raise exception '% did not keep plan_cache_mode=force_custom_plan (proconfig=%)',
        v_fn, v_cfg;
    end if;
    -- The pre-existing search_path pin must survive; losing it would be a security
    -- change smuggled in by a performance one.
    if not ('search_path=public' = any(v_cfg)) then
      raise exception '% lost its search_path pin (proconfig=%)', v_fn, v_cfg;
    end if;
  end loop;

  -- Both still run, on more calls than it takes Postgres to reach for a generic plan.
  for v_fn in select generate_series(1, 7)::text loop
    perform public.uir_stats('{"from":"2026-01-01","to":"2026-01-31","by":"month","basis":"incident"}'::jsonb);
  end loop;
  perform count(*) from public.uir_stats_base('{"from":"2026-01-01","to":"2026-01-02"}'::jsonb);
end $$;
