-- Move the deployment-stats rollup's SCHEDULING to a Vercel route
-- (app/api/cron/deployment-stats-daily) so it can report a `degraded` verdict
-- when an upstream snapshot source is empty for the rolled-up day (O3).
-- cron-health only reads `degraded` off heartbeat crons (lib/cron-health/
-- read.ts keys it on mode === 'heartbeat'), so as a pg_cron job this cron's
-- degradedDrillHref was dead code from the day it was registered.
--
-- The compute is UNTOUCHED: the route calls the same
-- compute_deployment_stats(p_date) this job's schedule line called, for the
-- same previous-PHT-day, at the same 16:45 UTC = 00:45 PHT slot. Only the
-- scheduler and the observability change. Same playbook as
-- 20260818170000_materialize_cron_to_node.sql (#873).
--
-- Sequencing: applied AFTER the code deploys (repair-after-deploy rule).
-- Until this runs, the pg_cron job keeps the rollup alive; the brief window
-- where both it and the Vercel cron exist fires them at the same instant at
-- most once, and the compute is idempotent per day.

-- ── 1) Unschedule the pg_cron job (the Vercel cron replaces it) ─────────────
SELECT cron.unschedule(jobid)
FROM cron.job
WHERE jobname = 'deployment-stats-daily';

-- ── 2) Cron-health mode conversion (pg_cron → heartbeat) ────────────────────
-- Restart the never-ran grace window and clear any open alert episode so the
-- watchdog doesn't fire `missing` between this migration and the first
-- Vercel-cron run (the heartbeat key has never been written for this job).
DELETE FROM app_settings
WHERE key IN (
  'cron.health.deployment-stats-daily.first_seen_at',
  'cron.health.deployment-stats-daily.alert_state'
);
