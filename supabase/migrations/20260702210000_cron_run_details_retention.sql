-- Weekly retention sweep for pg_cron's own run-history table. cron.job_run_details
-- grows unbounded (refresh-consecutive-streaks alone writes 288 rows/day) and pg_cron
-- does not auto-prune it. Trims rows older than 30 days — comfortably above the
-- longest monitored cadence (weekly = 8 days), so the cron-health `missing` verdict's
-- pg_cron history lookup (get_cron_job_recent_runs) never loses a weekly job's last run.
-- Runs Sundays 20:00 UTC = Mondays 04:00 PHT (a quiet slot, off the other retention cron).
--
-- This job is itself registered in lib/cron-health/registry.ts as `cron-run-details-retention`
-- so the fleet self-monitors it (weekly stale window).

SELECT cron.unschedule('cron-run-details-retention')
WHERE EXISTS (SELECT 1 FROM cron.job WHERE jobname = 'cron-run-details-retention');

SELECT cron.schedule(
  'cron-run-details-retention',
  '0 20 * * 0',  -- Sundays 20:00 UTC = Mondays 04:00 PHT
  $$ DELETE FROM cron.job_run_details WHERE start_time < now() - interval '30 days' $$
);
