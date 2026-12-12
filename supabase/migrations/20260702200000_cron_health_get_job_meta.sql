-- get_cron_job_meta(p_jobname): existence + active flag + schedule for a single
-- pg_cron job. Sibling to get_cron_job_recent_runs (#574) and DUAL-GATED with the
-- exact same gate: the service-role cron-health watchdog OR an authenticated admin.
-- Powers the cron-health `missing` verdict — an unscheduled/disabled pg_cron job is
-- authoritatively "will not run", distinct from "healthy but idle". Fail-open at the
-- caller: if this errors, read.ts treats scheduled as null (never a false `missing`).
CREATE OR REPLACE FUNCTION public.get_cron_job_meta(p_jobname text)
RETURNS TABLE (
  present  boolean,
  active   boolean,
  schedule text
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, cron, pg_catalog
AS $$
BEGIN
  -- Dual gate: service_role (watchdog, no auth.uid()) OR authenticated admin.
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
  SELECT true, j.active, j.schedule::text
  FROM cron.job j
  WHERE j.jobname = p_jobname
  LIMIT 1;

  IF NOT FOUND THEN
    RETURN QUERY SELECT false, false, NULL::text;
  END IF;
END;
$$;
REVOKE EXECUTE ON FUNCTION public.get_cron_job_meta(text) FROM PUBLIC;
GRANT  EXECUTE ON FUNCTION public.get_cron_job_meta(text) TO authenticated, service_role;

COMMENT ON FUNCTION public.get_cron_job_meta(text) IS
  'Existence/active/schedule for one pg_cron job. Dual-gated: service_role (cron-health watchdog) OR authenticated admin. Powers lib/cron-health/read.ts missing verdict (pg_cron authoritative check).';
