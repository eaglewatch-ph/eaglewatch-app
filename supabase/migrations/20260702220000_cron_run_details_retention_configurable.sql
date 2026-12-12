-- Make the cron.job_run_details retention window configurable from the app
-- (was a hardcoded 30-day interval in 20260702160000). The weekly pg_cron now
-- calls prune_cron_run_details(), which reads the window from app_settings key
-- `cron.run_details_retention_days`. HARD FLOOR of 8 days (clamped here AND in the
-- settings action) so the window can never drop below the longest monitored
-- cadence (weekly = 8d) — otherwise the cron-health history lookup could lose a
-- weekly job's last run and false-alarm it stale/missing. Upper-bounded at 365.

CREATE OR REPLACE FUNCTION public.prune_cron_run_details()
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, cron, pg_catalog
AS $$
DECLARE
  v_days int := 30;   -- default when unset / invalid
  v_raw  text;
BEGIN
  SELECT value INTO v_raw FROM app_settings WHERE key = 'cron.run_details_retention_days';
  IF v_raw ~ '^\d+$' THEN
    v_days := v_raw::int;
  END IF;
  IF v_days < 8   THEN v_days := 8;   END IF;   -- floor: must exceed weekly cadence
  IF v_days > 365 THEN v_days := 365; END IF;   -- sanity ceiling

  DELETE FROM cron.job_run_details WHERE start_time < now() - (v_days || ' days')::interval;
END;
$$;
REVOKE EXECUTE ON FUNCTION public.prune_cron_run_details() FROM PUBLIC;
GRANT  EXECUTE ON FUNCTION public.prune_cron_run_details() TO service_role;

COMMENT ON FUNCTION public.prune_cron_run_details() IS
  'Prunes cron.job_run_details older than the app-configured window (app_settings cron.run_details_retention_days; default 30, clamped 8-365). Called by the weekly cron-run-details-retention pg_cron job.';

-- Re-point the weekly job from the inline DELETE to the configurable function.
SELECT cron.unschedule('cron-run-details-retention')
WHERE EXISTS (SELECT 1 FROM cron.job WHERE jobname = 'cron-run-details-retention');

SELECT cron.schedule(
  'cron-run-details-retention',
  '0 20 * * 0',  -- Sundays 20:00 UTC = Mondays 04:00 PHT
  $$ SELECT public.prune_cron_run_details() $$
);
