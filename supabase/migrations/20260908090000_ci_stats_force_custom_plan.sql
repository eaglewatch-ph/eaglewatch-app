-- 20260908090000_ci_stats_force_custom_plan.sql
--
-- Pin ci_stats to custom plans, and assert the pin survived.
--
-- Same defect as 20260907230000_uir_stats_force_custom_plan.sql, found by sweeping
-- the rest of the *_stats(p jsonb) family for it. Every filter ci_stats takes arrives
-- as a plpgsql local, i.e. a plan parameter. Under a custom plan those fold to
-- constants and `v_client is null or d.client_id = v_client` disappears, so the row
-- estimates are real. Under a generic plan nothing folds, every estimate collapses to
-- rows=1, and the planner picks nested loops re-executed once per row. Postgres
-- switches to the generic plan on the sixth execution of a cached statement, and
-- PostgREST pools long-lived connections, so production pays it from the sixth page
-- load on.
--
-- Measured on production 8 Sep 2026 against the REAL default page payload
-- (lib/ci-stats/params.ts toRpcInput: from = today-89, to = today, by = 'week',
-- basis = 'incident', stage = all three, client = McDonald's), as role authenticated
-- with an admin JWT so RLS was live, six calls per arm on one connection:
--
--   custom    576 / 431 / 379 / 411 / 404 / 513 ms     median  421 ms
--   generic  6674 / 5753 / 5413 / 6557 / 6657 / 6683 ms  median 6,485 ms   (~15x, ~6 s)
--
-- Both arms were run against an exact copy of the deployed body (pg_get_functiondef,
-- renamed, plan_cache_mode stripped) inside a rolled-back transaction, so the live
-- function was never altered to take the measurement.
--
-- Note the auto heuristic had NOT yet flipped this function when sampled -- nine
-- consecutive calls on one connection stayed flat at ~230 ms. The exposure is
-- therefore latent rather than currently firing: whether auto reaches for the generic
-- plan depends on estimated costs that move with table statistics, and
-- sa_critical_incidents holds only 96 rows today. Pinning it costs a few tens of ms of
-- replanning per call and removes a ~6 s cliff the table is growing towards. This is
-- the same trade the uir_stats migration made.
--
-- Its three siblings were measured the same way and are deliberately NOT pinned,
-- because none of them regresses under a generic plan (custom vs generic):
--
--   ci_stats_base   33 ms -> 30 ms        ci_stats_now   50 ms -> 22 ms
--   ci_stats_rows   51 ms -> 26 ms
--
-- (ci_stats_base still carries the `with args as (...) cross join args` shape that
-- 20260907210000 removed from uir_stats_base. It measures clean here, so it is left
-- alone; that rewrite is a separate question if sa_critical_incidents grows.)
--
-- 20260905150000_ci_stats_last_day.sql now carries `set plan_cache_mode` in the
-- function definition itself, which is what a from-zero replay gets. This migration
-- exists for the deployed database, where ci_stats was applied out of band from
-- 20260905131000 and is running WITHOUT the pin. It is deliberately idempotent: on a
-- from-zero replay the alter is a no-op restatement, and the assertions below are the
-- part that carries its weight.
--
-- The assertion matters because `create or replace function ... set search_path = public`
-- REPLACES the whole proconfig array and silently drops plan_cache_mode. Verified on
-- prod inside a rolled-back transaction with a throwaway function:
--
--   after create   : search_path=public
--   after alter    : search_path=public,plan_cache_mode=force_custom_plan
--   after replace  : search_path=public          <-- the pin is gone, no error raised
--
-- so any future replace of ci_stats must repeat the SET clause or this fails loudly.
alter function public.ci_stats(jsonb) set plan_cache_mode = 'force_custom_plan';

-- replay-ok: catalog assertions plus a smoke call; nothing here depends on a row
--            existing, so it is a no-op on an empty database.
do $$
declare
  v_cfg text[];
  i int;
begin
  select p.proconfig into v_cfg
    from pg_proc p
   where p.oid = 'public.ci_stats(jsonb)'::regprocedure;

  if v_cfg is null or not ('plan_cache_mode=force_custom_plan' = any(v_cfg)) then
    raise exception 'ci_stats(jsonb) did not keep plan_cache_mode=force_custom_plan (proconfig=%)', v_cfg;
  end if;

  -- The pre-existing search_path pin must survive; losing it would be a security
  -- change smuggled in by a performance one. A second SET clause is exactly where
  -- the first one gets dropped silently.
  if not ('search_path=public' = any(v_cfg)) then
    raise exception 'ci_stats(jsonb) lost its search_path pin (proconfig=%)', v_cfg;
  end if;

  -- Still runs, on more calls than it takes Postgres to reach for a generic plan.
  for i in 1..7 loop
    perform public.ci_stats(
      '{"from":"2026-01-01","to":"2026-01-31","by":"week","basis":"incident"}'::jsonb);
  end loop;
end $$;
