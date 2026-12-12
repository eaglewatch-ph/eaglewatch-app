-- 20261111100200: Deployment Statistics import history (PR gamma, migration C): the two lagged weekly imports get their sheet's export day.
-- Plan: docs/brainstorms/2026-11-10-stats-correctness-plan.md "PR gamma" D4 (Rev 4 change 5). Needs 20261111100100 (B), which owns the function called here.
--
-- PURPOSE. B makes an import's statistics window END on the sheet's export day (roster_import_runs.covered_through) instead of its run day. Two
-- past runs ran a day late (the sheet was exported the day before), so the days after the sheet were counted as covered by it. This file records
-- their export day and then recomputes every statistics day, because the windows 2026-09-02 .. 2026-09-07 move and B's loan-return change
-- (S3) changes status_change_unfiled for every night.
--
-- AUDIT EVIDENCE (owner, read-only on production, 2026-11-10; plan Rev 4 change 5). roster_import_runs with run_day >= 2026-08-01:
--   run_id  1 08-17, 2 08-25, 3 09-02 (sheet 09-01, lagged), 4 09-08 (sheet 09-07, lagged), 5 09-18, 6 09-30, 7 10-06, 8 10-14, 9 10-28
--   (all source 'backfill'), 10 11-05 ('runner', sheet 11-05); every one ok = true and closed_stale = false. The dated runners on main are
--   08_05, 08_12, 08_17, 08_25, 09_01, 09_07, 09_18, 09_30, 10_06, 10_14, 10_28 and 11_05, so the literal list below is exactly
--   {run 3 -> 2026-09-01, run 4 -> 2026-09-07}; every other run's sheet was exported on its run day.
--
-- WHAT IT DOES (one transaction, the migration's):
--   1. _backfill_import_export_days('[{run 3, 2026-09-02, backfill, 2026-09-01}, {run 4, 2026-09-08, backfill, 2026-09-07}]') verifies each tuple (run
--      exists, source, run day, finished ok, covered_through still NULL, export day <= run day and after the previous run's end) and sets covered_through.
--      NONE of the run ids exist (a replay from zero, any database that never held these runs) => NOTICE, nothing changes and the recompute is skipped.
--      Only SOME exist, or any attribute differs => the call raises and this migration fails whole (nothing half-applied).
--   2. Only when the backfill matched: compute_deployment_stats(d) for every day from the zero floor (2026-08-13) to yesterday (Manila), inline, in
--      this transaction (about 90 days x 0.15 s). Idempotent per day, so a cancelled apply rolls back whole and is simply retried.
--
-- APPLY NOTES (production, owner go, after B is applied and its checks pass):
--   * DRY RUN FIRST, the whole file inside begin; ... rollback; (Supabase SQL editor / execute_sql). Expect the NOTICE `matched 2 of 2` and then the
--     recompute running to its end; NOTE THE ELAPSED TIME (this file prints it). A NOTICE `matched 0 of 2` on production means the run ids differ: stop.
--   * If a statement timeout ever cuts the apply short, nothing is kept; fall back to the backfill alone and recompute by the cron route:
--     GET /api/cron/deployment-stats-daily?from=2026-08-13&to=<yesterday>.
--   * Verify after applying: select run_id, covered_through from roster_import_runs where covered_through is not null  -> exactly run 3 (2026-09-01)
--     and run 4 (2026-09-07); the windows 2026-09-02 .. 2026-09-07 moved; a night with a loan return lost its on_duty unfiled count.
--
-- ROLLBACK (data only, no schema to drop): UPDATE public.roster_import_runs SET covered_through = NULL WHERE run_id IN (3, 4); then recompute every day
-- from 2026-08-13 to yesterday (compute_deployment_stats(d) in a loop, or the cron route above). Spelled out in
-- docs/runbooks/2026-11-11-stats-import-windows-rollback.sql ("Rolling back C alone"); rolling B back drops the column and so undoes C as well.

DO $history$
DECLARE
  v_matched integer;
  v_t0      timestamptz := clock_timestamp();
  v_days    integer := 0;
  d         date;
BEGIN
  v_matched := public._backfill_import_export_days(
    '[
       {"run_id": 3, "expected_run_day": "2026-09-02", "expected_source": "backfill", "export_day": "2026-09-01"},
       {"run_id": 4, "expected_run_day": "2026-09-08", "expected_source": "backfill", "export_day": "2026-09-07"}
     ]'::jsonb);

  IF v_matched = 0 THEN
    RAISE NOTICE 'stats_import_history: no target rows present (not the production database), skipping the recompute';
    RETURN;
  END IF;

  FOR d IN
    SELECT generate_series(
      public._deployment_stat_zero_floor(),
      ((now() AT TIME ZONE 'Asia/Manila')::date - 1),
      '1 day'
    )::date
  LOOP
    PERFORM compute_deployment_stats(d);
    v_days := v_days + 1;
  END LOOP;

  RAISE NOTICE 'stats_import_history: recomputed % days in % s', v_days, round(extract(epoch FROM clock_timestamp() - v_t0)::numeric, 1);
END
$history$;
