-- supabase/migrations/20260518101000_cron_health_rpc.sql
--
-- pg_cron writes run details to cron.job_run_details, but that schema
-- isn't exposed via PostgREST and authenticated users have no direct
-- read grant. Wrap the read in a SECURITY DEFINER function in `public`
-- so the admin Cron Health page can surface recent runs (status,
-- duration, error message) without giving the cron schema broad access.
--
-- Defense in depth: the function re-checks profiles.roles @> {admin}
-- in addition to the page-level requireAdmin() in app code.

CREATE OR REPLACE FUNCTION public.get_cron_job_runs(p_limit int DEFAULT 50)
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
  -- Admin gate (defense in depth; the page also calls requireAdmin())
  IF NOT EXISTS (
    SELECT 1 FROM public.profiles
    WHERE id = (SELECT auth.uid())
      AND roles @> ARRAY['admin']::text[]
  ) THEN
    RAISE EXCEPTION 'Forbidden: admin role required';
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
  ORDER BY jrd.start_time DESC
  LIMIT p_limit;
END;
$$;

REVOKE EXECUTE ON FUNCTION public.get_cron_job_runs(int) FROM PUBLIC;
GRANT  EXECUTE ON FUNCTION public.get_cron_job_runs(int) TO authenticated;

COMMENT ON FUNCTION public.get_cron_job_runs(int) IS
  'Admin-only reader for cron.job_run_details. Used by /dashboard/admin/cron-health to surface failed runs.';
