-- One-time app-era backfill for deployment_stat_daily (source='app').
--
-- Start date is 2026-02-01, NOT the 2026-05-04 the plan originally assumed:
-- the source tables come online at very different dates, and biometric_violations
-- is keyed on a work_date range (2026-02-02 → 2026-02-17) that predates every
-- other source. Earliest row per source, verified 2026-08-17:
--   biometric_violations      work_date  2026-02-02
--   kpi_daily_snapshots       day        2026-04-11
--   accessibility_reports     PHT day    2026-04-27
--   v_dtr_consecutive_streaks work_date  2026-04-27
--   employees_status_audit    PHT day    2026-04-28
--   duty_extensions           work_date  2026-04-28
--   demand_snapshots          date       2026-05-04
--   unmanned_post_reviews     work_date  2026-05-16
--   awol_cases                created_at 2026-06-06
-- compute_deployment_stats() emits nothing for a metric whose source has no
-- rows on a day, so the dead stretch (Feb 18 → Apr 10) simply writes nothing —
-- gaps read as "no data", never as a real zero. lib/deployment-stats/coverage.ts
-- carries the per-metric appStart that mirrors this table.
--
-- replay-ok: pure recompute — no prod-keyed ids, no assertions, no RAISE. On a
-- fresh e2e database every source table is empty, so the loop writes zero rows
-- and completes silently instead of failing the migration replay.
DO $$
DECLARE
  d date;
BEGIN
  FOR d IN
    SELECT generate_series(
      '2026-02-01'::date,
      ((now() AT TIME ZONE 'Asia/Manila')::date - 1),
      '1 day'
    )::date
  LOOP
    PERFORM compute_deployment_stats(d);
  END LOOP;
END $$;
