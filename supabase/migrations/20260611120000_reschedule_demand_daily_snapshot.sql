-- Re-create the demand-daily-snapshot pg_cron job.
--
-- The original schedule block in 20260504120000_demand_section.sql is missing
-- from the live DB's cron.job (confirmed 2026-06-11) — demand_snapshots only
-- gets rows on manual "Snapshot now" clicks, leaving the idof_deployed_total
-- KPI series (Sprint 8 PR2 IDOF Coverage Trend card) sparse.
--
-- Idempotent: unschedules first if it somehow exists. 23:55 PHT = 15:55 UTC
-- (same time as snapshot_kpis_daily, matching the original design).

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'pg_cron') THEN
    IF EXISTS (SELECT 1 FROM cron.job WHERE jobname = 'demand-daily-snapshot') THEN
      PERFORM cron.unschedule('demand-daily-snapshot');
    END IF;
    PERFORM cron.schedule(
      'demand-daily-snapshot',
      '55 15 * * *',
      $cmd$ SELECT public.compute_demand_snapshot((now() AT TIME ZONE 'Asia/Manila')::date) $cmd$
    );
  END IF;
END $$;
