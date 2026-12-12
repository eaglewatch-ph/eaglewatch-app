-- Restore for the super_admin floor (active only) + cron gate coalesce (#2119, migration 20270110100000): puts the three functions back to
-- their PRE text. enforce_super_admin_floor is PROD's text (md5(prosrc) c2d55d6ac5e14e62ef391d0d1c5bbc10, read 2026-11-15; the repo's
-- 20260525120000 differs only by comments); get_cron_job_meta and get_cron_job_recent_runs are the 20261128090300 text (= prod).
-- CREATE OR REPLACE keeps the grants; they are re-asserted anyway. The trigger trg_super_admin_floor is untouched by the migration, so it
-- needs no restore. Plain function DDL with no BEGIN/COMMIT, so dry-run-wrap.mjs can wrap it; run it through apply_migration (one transaction).
-- Restoring the floor re-opens #2119 (an inactive super_admin counts, and deactivating the last active one is not refused).
-- On a lock timeout nothing changed: retry after 60 s, at most 3 times, then report.

-- BEGIN RESTORE SUPER_ADMIN_FLOOR
CREATE OR REPLACE FUNCTION public.enforce_super_admin_floor()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  v_remaining int;
BEGIN
  IF (TG_OP = 'UPDATE' AND OLD.roles @> ARRAY['super_admin']::text[]
      AND NOT (COALESCE(NEW.roles, ARRAY[]::text[]) @> ARRAY['super_admin']::text[]))
     OR (TG_OP = 'DELETE' AND OLD.roles @> ARRAY['super_admin']::text[])
  THEN
    SELECT COUNT(*) INTO v_remaining
    FROM profiles
    WHERE id <> OLD.id
      AND roles @> ARRAY['super_admin']::text[];

    IF v_remaining = 0 THEN
      RAISE EXCEPTION
        'super_admin floor violated: cannot remove the last SuperAdmin (user %). Promote another user to super_admin first.',
        OLD.id
        USING ERRCODE = 'check_violation';
    END IF;
  END IF;

  IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
  RETURN NEW;
END;
$function$;
REVOKE ALL ON FUNCTION public.enforce_super_admin_floor() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.enforce_super_admin_floor() TO service_role;

COMMENT ON FUNCTION public.enforce_super_admin_floor IS
  'Refuse any UPDATE/DELETE that would leave zero super_admin profiles. Backstop for the app-side self-lockout check.';

CREATE OR REPLACE FUNCTION public.get_cron_job_meta(p_jobname text)
 RETURNS TABLE(present boolean, active boolean, schedule text)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'cron', 'pg_catalog'
AS $function$
BEGIN
  IF NOT (
    (SELECT auth.role()) = 'service_role'
    OR (SELECT public.is_admin_tier())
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
$function$;
REVOKE ALL ON FUNCTION get_cron_job_meta(text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION get_cron_job_meta(text) TO authenticated, service_role;

CREATE OR REPLACE FUNCTION public.get_cron_job_recent_runs(p_jobname text, p_limit integer DEFAULT 25)
 RETURNS TABLE(jobid bigint, jobname text, status text, return_message text, start_time timestamp with time zone, end_time timestamp with time zone, duration_ms integer)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'cron', 'pg_catalog'
AS $function$
BEGIN
  -- Dual gate: the service-role watchdog (auth.role() = 'service_role', no
  -- auth.uid()) OR an authenticated admin (defense in depth; the page also
  -- calls requireAdmin()). Nobody else.
  IF NOT (
    (SELECT auth.role()) = 'service_role'
    OR (SELECT public.is_admin_tier())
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
$function$
;
REVOKE ALL ON FUNCTION get_cron_job_recent_runs(text,integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION get_cron_job_recent_runs(text,integer) TO authenticated, service_role;
-- END RESTORE SUPER_ADMIN_FLOOR
