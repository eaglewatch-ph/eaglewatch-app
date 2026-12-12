-- supabase/migrations/20260701170000_cron_health_coverage.sql
--
-- Cron Health Alerts — coverage for 3 more jobs.
--
-- 1) get_cron_job_recent_runs(p_jobname, p_limit): a jobname-scoped reader for
--    cron.job_run_details, newest-first. Unlike the existing get_cron_job_runs
--    (top-N across ALL jobs, auth.uid() admin-only), this one is scoped to one
--    job (so a once-daily job isn't buried under chatty jobs) and is DUAL-GATED:
--    the service-role watchdog (no auth.uid()) OR an authenticated admin.
-- 2) Seeds per-cron stale_hours / fail_streak / enabled (mute) app_settings for
--    all four monitored jobs. Idempotent (ON CONFLICT DO NOTHING).

CREATE OR REPLACE FUNCTION public.get_cron_job_recent_runs(p_jobname text, p_limit int DEFAULT 25)
RETURNS TABLE (
  jobid           bigint,
  jobname         text,
  status          text,
  return_message  text,
  start_time      timestamptz,
  end_time        timestamptz,
  duration_ms     int
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, cron, pg_catalog
AS $$
BEGIN
  -- Dual gate: the service-role watchdog (auth.role() = 'service_role', no
  -- auth.uid()) OR an authenticated admin (defense in depth; the page also
  -- calls requireAdmin()). Nobody else.
  IF NOT (
    (SELECT auth.role()) = 'service_role'
    OR EXISTS (
      SELECT 1 FROM public.profiles
      WHERE id = (SELECT auth.uid())
        AND roles @> ARRAY['admin']::text[]
    )
  ) THEN
    RAISE EXCEPTION 'Forbidden: admin or service role required';
  END IF;

  RETURN QUERY
  SELECT j.jobid,
         j.jobname::text,
         jrd.status::text,
         jrd.return_message,
         jrd.start_time,
         jrd.end_time,
         (EXTRACT(EPOCH FROM (jrd.end_time - jrd.start_time)) * 1000)::int AS duration_ms
  FROM cron.job_run_details jrd
  JOIN cron.job j ON j.jobid = jrd.jobid
  WHERE j.jobname = p_jobname
  ORDER BY jrd.start_time DESC
  LIMIT p_limit;
END;
$$;

REVOKE EXECUTE ON FUNCTION public.get_cron_job_recent_runs(text, int) FROM PUBLIC;
GRANT  EXECUTE ON FUNCTION public.get_cron_job_recent_runs(text, int) TO authenticated, service_role;

COMMENT ON FUNCTION public.get_cron_job_recent_runs(text, int) IS
  'Jobname-scoped, newest-first reader for cron.job_run_details. Dual-gated: service_role (cron-health watchdog) OR authenticated admin. Used by lib/cron-health/read.ts (pg_cron mode).';

-- Per-cron thresholds (stale window hours, consecutive-failure streak) + per-cron
-- mute (default on). DDO keeps its legacy ddo.automation.* run-outcome keys; only
-- its threshold/enabled live under cron.health.ddo-automation.* (thresholds are
-- optional — the parsers default to 30 / 2 when absent, so only ddo.enabled is
-- seeded here to match the existing DDO behavior).
INSERT INTO app_settings (key, value) VALUES
 ('cron.health.mcdo-import-reminder.stale_hours','30'),
 ('cron.health.mcdo-import-reminder.fail_streak','2'),
 ('cron.health.training-recert-snapshot.stale_hours','30'),
 ('cron.health.training-recert-snapshot.fail_streak','2'),
 ('cron.health.guard-requests-materialize.stale_hours','30'),
 ('cron.health.guard-requests-materialize.fail_streak','2'),
 -- per-cron mute (default on) for all four:
 ('cron.health.ddo-automation.enabled','true'),
 ('cron.health.mcdo-import-reminder.enabled','true'),
 ('cron.health.training-recert-snapshot.enabled','true'),
 ('cron.health.guard-requests-materialize.enabled','true')
ON CONFLICT (key) DO NOTHING;
