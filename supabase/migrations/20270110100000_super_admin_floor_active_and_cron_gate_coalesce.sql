-- Follow-ups to the inactive-admin sweep (#2116):
--   #2119  The super_admin floor counted every row holding the role, active or not, and fired only when the ROLE was removed. After the
--          sweep an inactive super_admin passes no gate, so (1) demoting the only ACTIVE super_admin while an inactive one existed, or (2)
--          setting the last active super_admin's status to 'inactive' / 'pending' (roles unchanged: the trigger never fired) left nobody
--          able to pass the super_admin-only gates until someone repaired it with the service role. Owner decision 2026-11-15: count ONLY
--          active super_admins. An ACTIVE super_admin (roles has 'super_admin' AND status = 'active') is "removed" by a DELETE, or by an
--          UPDATE that leaves it NOT an active super_admin (role dropped OR status moved off 'active'). The row is refused when no OTHER
--          profile is an active super_admin. Removing or deactivating an already inactive/pending super_admin is never blocked.
--          Removals are SERIALISED: the check takes a transaction-level advisory lock before counting (two concurrent deactivations of
--          the only two active super_admins would otherwise each see the other as a survivor and both commit; write skew).
--          That only works under READ COMMITTED (a REPEATABLE READ count keeps its old snapshot), so a removal in any other isolation
--          level is refused (23514, like the floor itself) before the lock.
--          Offboarding the employee linked to the last active super_admin is REFUSED too (owner decision 2026-11-15): the offboard
--          trigger trg_revoke_account_on_offboard sets the linked profile inactive, which this floor then refuses (23514), so the
--          employee status change rolls back. Promote another super_admin first, then offboard.
--          The SECURITY DEFINER, SET search_path, grants (postgres + service_role EXECUTE only) and the trigger binding are unchanged.
--   cron   get_cron_job_meta and get_cron_job_recent_runs gated on `(SELECT auth.role()) = 'service_role' OR is_admin_tier()`. auth.role()
--          reads only the JWT claim, so a claimless direct DB session gets NULL, the whole predicate is NULL and the RAISE never fires.
--          The first leg is coalesced to false exactly as db_txn_counters() does (measured on prod 2026-09-11). Nothing else changes.
-- Bodies: enforce_super_admin_floor starts from PROD's text (md5(prosrc) c2d55d6ac5e14e62ef391d0d1c5bbc10, the repo's 20260525120000 minus
-- comments); the two cron functions start from 20261128090300 (= prod).
-- Restore: docs/runbooks/2026-11-15-super-admin-floor-active-restore.sql.
-- Apply with apply_migration only (never db push), after a dry run through scripts/rls-admin-tier/dry-run-wrap.mjs.

-- BEGIN UNIT
CREATE OR REPLACE FUNCTION public.enforce_super_admin_floor()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  v_remaining int;
  v_was_active_sa boolean;
  v_still_active_sa boolean;
BEGIN
  -- Only an ACTIVE super_admin counts toward the floor: an inactive or pending one passes no database gate.
  v_was_active_sa := COALESCE(OLD.roles, ARRAY[]::text[]) @> ARRAY['super_admin']::text[]
                     AND OLD.status = 'active';
  -- A DELETE removes it outright; an UPDATE removes it when the role is dropped OR the status leaves 'active'.
  v_still_active_sa := TG_OP = 'UPDATE'
                       AND COALESCE(NEW.roles, ARRAY[]::text[]) @> ARRAY['super_admin']::text[]
                       AND NEW.status = 'active';

  IF v_was_active_sa AND NOT v_still_active_sa THEN
    -- Concurrency: under READ COMMITTED two transactions removing DIFFERENT active super_admins (A and B, the only two) would each
    -- count the other as a survivor and both commit, leaving zero. Serialise every floor-changing removal on one fixed advisory key
    -- (held to end of transaction). The count below is a NEW statement, hence a fresh snapshot taken after the lock was granted, so the
    -- second transaction sees the first one's committed removal and is refused. Only the rare removal path pays for the lock.
    -- This holds ONLY under READ COMMITTED: under REPEATABLE READ / SERIALIZABLE the count keeps the transaction's OLD snapshot even
    -- after the lock is granted, so it would miss the other transaction's committed removal. Refuse those isolation levels outright
    -- (same fail-closed guard as the storage retirement triggers, migration 20261019121900). PostgREST and the app run READ COMMITTED.
    IF current_setting('transaction_isolation') <> 'read committed' THEN
      RAISE EXCEPTION 'super_admin floor: removing, demoting or deactivating a SuperAdmin must run under READ COMMITTED'
        USING ERRCODE = 'check_violation',
        DETAIL = 'The floor check serialises on an advisory lock and needs a fresh snapshot, which REPEATABLE READ and SERIALIZABLE do not give.';
    END IF;

    PERFORM pg_advisory_xact_lock(hashtextextended('public.enforce_super_admin_floor', 0));

    SELECT COUNT(*) INTO v_remaining
    FROM profiles
    WHERE id <> OLD.id
      AND roles @> ARRAY['super_admin']::text[]
      AND status = 'active';

    IF v_remaining = 0 THEN
      RAISE EXCEPTION
        'super_admin floor violated: cannot remove, demote or deactivate the last active SuperAdmin (user %). Promote another user to super_admin first.',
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
  'Refuse any UPDATE/DELETE that would leave zero ACTIVE super_admin profiles (role dropped, status moved off active, or row deleted). Backstop for the app-side self-lockout check.';

CREATE OR REPLACE FUNCTION public.get_cron_job_meta(p_jobname text)
 RETURNS TABLE(present boolean, active boolean, schedule text)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'cron', 'pg_catalog'
AS $function$
BEGIN
  -- The coalesce is load-bearing (see db_txn_counters): auth.role() is NULL on a claimless session, which would make this gate NULL.
  IF NOT (
    COALESCE((SELECT auth.role()) = 'service_role', false)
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
  -- calls requireAdmin()). Nobody else. The coalesce is load-bearing (see
  -- db_txn_counters): auth.role() is NULL on a claimless session, which would
  -- make this gate NULL and the RAISE would never fire.
  IF NOT (
    COALESCE((SELECT auth.role()) = 'service_role', false)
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

DO $post$
DECLARE
  problems text[] := ARRAY[]::text[];
  r record;
  v_src text;
BEGIN
  FOR r IN SELECT * FROM (VALUES
    ('enforce_super_admin_floor()', 'search_path=public', false),
    ('get_cron_job_meta(text)', 'search_path=public, cron, pg_catalog', true),
    ('get_cron_job_recent_runs(text,integer)', 'search_path=public, cron, pg_catalog', true)
  ) AS t(sig, cfg, auth_exec)
  LOOP
    IF to_regprocedure(r.sig) IS NULL THEN problems := problems || format('%s missing', r.sig); CONTINUE; END IF;
    IF (SELECT coalesce(array_to_string(p.proconfig, '|'), '') FROM pg_proc p WHERE p.oid = to_regprocedure(r.sig)) IS DISTINCT FROM r.cfg THEN
      problems := problems || format('%s SET changed', r.sig);
    END IF;
    IF (SELECT p.prosecdef FROM pg_proc p WHERE p.oid = to_regprocedure(r.sig)) IS DISTINCT FROM true THEN problems := problems || format('%s security definer changed', r.sig); END IF;
    IF has_function_privilege('anon', to_regprocedure(r.sig), 'EXECUTE') THEN problems := problems || format('%s executable by anon', r.sig); END IF;
    IF has_function_privilege('authenticated', to_regprocedure(r.sig), 'EXECUTE') IS DISTINCT FROM r.auth_exec THEN problems := problems || format('%s authenticated EXECUTE changed', r.sig); END IF;
    IF has_function_privilege('service_role', to_regprocedure(r.sig), 'EXECUTE') IS DISTINCT FROM true THEN problems := problems || format('%s service_role EXECUTE missing', r.sig); END IF;
    IF EXISTS (SELECT 1 FROM pg_proc p, aclexplode(p.proacl) a WHERE p.oid = to_regprocedure(r.sig) AND a.grantee = 0) THEN problems := problems || format('%s executable by PUBLIC', r.sig); END IF;
  END LOOP;

  v_src := (SELECT p.prosrc FROM pg_proc p WHERE p.oid = to_regprocedure('public.enforce_super_admin_floor()'));
  IF v_src IS NULL OR v_src !~ 'status = ''active''' THEN problems := problems || 'enforce_super_admin_floor() has no active-status check'::text; END IF;
  IF v_src IS NULL OR v_src !~ 'OLD\.status' OR v_src !~ 'NEW\.status' THEN problems := problems || 'enforce_super_admin_floor() does not read OLD.status and NEW.status'::text; END IF;
  IF v_src IS NULL OR v_src !~ 'pg_advisory_xact_lock' THEN problems := problems || 'enforce_super_admin_floor() does not serialise removals with an advisory lock'::text; END IF;
  IF v_src IS NULL OR v_src !~ 'transaction_isolation' OR v_src !~ 'read committed' OR v_src !~ 'must run under READ COMMITTED'
     OR strpos(v_src, 'transaction_isolation') > strpos(v_src, 'pg_advisory_xact_lock') THEN
    problems := problems || 'enforce_super_admin_floor() does not refuse a non-READ-COMMITTED removal before taking the lock'::text;
  END IF;
  FOR r IN SELECT * FROM (VALUES ('public.get_cron_job_meta(text)'), ('public.get_cron_job_recent_runs(text,integer)')) AS t(sig)
  LOOP
    IF (SELECT p.prosrc FROM pg_proc p WHERE p.oid = to_regprocedure(r.sig)) !~ 'COALESCE\(\(SELECT auth\.role\(\)\) = ''service_role'', false\)' THEN
      problems := problems || format('%s service_role leg is not coalesced', r.sig);
    END IF;
    IF (SELECT p.prosrc FROM pg_proc p WHERE p.oid = to_regprocedure(r.sig)) !~ 'is_admin_tier' THEN problems := problems || format('%s does not call is_admin_tier()', r.sig); END IF;
  END LOOP;

  -- the trigger binding is unchanged: one row-level BEFORE UPDATE OR DELETE trigger on profiles, enabled, calling the floor function
  IF NOT EXISTS (
    SELECT 1 FROM pg_trigger t
    WHERE t.tgrelid = 'public.profiles'::regclass AND t.tgname = 'trg_super_admin_floor' AND NOT t.tgisinternal
      AND t.tgfoid = to_regprocedure('public.enforce_super_admin_floor()') AND t.tgenabled = 'O'
      AND t.tgtype = (1 | 2 | 8 | 16)::int2
      AND t.tgattr::text = '' AND t.tgqual IS NULL   -- fires on ANY update (status-only included): no column list, no WHEN
  ) THEN
    problems := problems || 'trg_super_admin_floor binding changed'::text;
  END IF;

  IF cardinality(problems) > 0 THEN
    RAISE EXCEPTION E'super_admin floor (active only) + cron gate coalesce: % problem(s)\n  - %', cardinality(problems), array_to_string(problems, E'\n  - ');
  END IF;
END $post$;
-- END UNIT
