-- Inactive-admin sweep (#2069), part C: the caller gates inside functions. A deactivated ('inactive') or 'pending' account that still holds
-- 'admin' no longer passes them: the literal profile read is replaced by public.is_admin_tier(), which now requires status = 'active'
-- (part A, 20261128090000). Bodies are the latest definition (the two functions whose prod text had drifted from the repo, get_cron_job_meta
-- and enforce_biometric_violation_supervisor_columns, start from PROD's text; the only difference was comments). Every SET and every grant
-- is carried over (CLAUDE.md h28/h33).
--   guard triggers: a caller with no JWT (service role, cron, migration) still returns early or bypasses exactly as before.
--   left alone: enforce_super_admin_floor (it COUNTS other super_admins: data, not a caller gate); sa_territory_homes (already returns unless
--   the actor's status is 'active'); has_admin_tier_role(text[]) (pure, explicit actor); is_active_user().
-- Restore: docs/runbooks/2026-11-14-rls-inactive-admin-sweep-restore.sql section C.
-- Apply with apply_migration only (never db push), after a dry run through scripts/rls-admin-tier/dry-run-wrap.mjs.

-- BEGIN UNIT
CREATE OR REPLACE FUNCTION public.ci_guard_ownership()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO 'public'
AS $function$
declare
  v_uid      uuid := auth.uid();
  v_is_admin boolean;
begin
  -- No JWT = the service role, a migration or a cron. Those are trusted and
  -- must stay able to run the backfill and the e2e seeds.
  if v_uid is null then
    return new;
  end if;

  v_is_admin := coalesce(public.is_admin_tier(), false);

  if tg_op = 'INSERT' then
    -- The INSERT policy already pins submitted_by = auth.uid(). A non-admin
    -- may not hand a fresh case to somebody else: the filer owns what they file.
    if not v_is_admin then
      new.assigned_to := new.submitted_by;
      new.assigned_by := null;
      new.assigned_at := coalesce(new.assigned_at, now());
    end if;
    return new;
  end if;

  -- UPDATE. Authorship is immutable for every session that carries a JWT.
  if new.submitted_by is distinct from old.submitted_by then
    raise exception 'submitted_by is immutable on sa_critical_incidents (incident %)', old.id
      using errcode = 'check_violation';
  end if;

  -- A non-admin may only TAKE a case for themselves - never hand it on, never
  -- clear it. Mirrors assignMode()/applyAssignment(); this is the floor under them.
  if not v_is_admin
     and new.assigned_to is distinct from old.assigned_to
     and new.assigned_to is distinct from v_uid then
    raise exception 'Only an admin can assign a case to someone else'
      using errcode = 'insufficient_privilege';
  end if;

  -- assigned_by / assigned_at are the ownership audit trail. A non-admin must
  -- not be able to forge "assigned by <an officer>" or backdate the stamp over
  -- raw PostgREST, so derive both rather than trusting the payload. The app
  -- sends exactly these values already, so nothing legitimate changes.
  if not v_is_admin then
    if new.assigned_to is distinct from old.assigned_to then
      new.assigned_by := v_uid;
      new.assigned_at := now();
    else
      new.assigned_by := old.assigned_by;
      new.assigned_at := old.assigned_at;
    end if;
  end if;

  return new;
end;
$function$
;
REVOKE ALL ON FUNCTION ci_guard_ownership() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION ci_guard_ownership() TO authenticated, service_role;

CREATE OR REPLACE FUNCTION public.ci_guard_sharing()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO 'public'
AS $function$
declare
  v_uid      uuid := auth.uid();
  v_is_admin boolean;
begin
  -- No JWT = the service role, a migration, a cron or an e2e seed. Those are
  -- trusted and must stay able to write — including this migration's own
  -- statements, which run under no JWT.
  if v_uid is null then
    return new;
  end if;

  v_is_admin := coalesce(public.is_admin_tier(), false);

  if tg_op = 'INSERT' then
    if not v_is_admin then
      -- The app never sends these on insert; force the default regardless of
      -- what a raw PostgREST payload tries to smuggle in.
      new.shared_audience := null;
      new.shared_at := null;
      new.shared_by := null;
    else
      -- Derive, never trust: an admin INSERT payload could otherwise smuggle
      -- shared_by = <another admin> or a backdated shared_at. Assign
      -- unconditionally from server time / auth.uid() rather than
      -- coalescing over whatever the client sent.
      if new.shared_audience is not null then
        new.shared_at := now();
        new.shared_by := v_uid;
      else
        new.shared_at := null;
        new.shared_by := null;
      end if;
    end if;
    return new;
  end if;

  -- UPDATE. Use IS DISTINCT FROM, not <>: a BEFORE UPDATE OF trigger fires
  -- whenever a listed column is a SET target, even when the value is
  -- unchanged, so a non-admin resending the row with unchanged sharing values
  -- must pass, not raise. Verified: a plain UPDATE echoing all four guarded
  -- columns unchanged succeeds.
  --
  -- An earlier version of this comment also claimed the ON CONFLICT DO UPDATE
  -- upsert path passes. It does NOT, and the reason is worth keeping: the
  -- INSERT branch below coerces a non-admin's proposed shared_audience to
  -- null, EXCLUDED reflects BEFORE INSERT trigger effects, so the UPDATE
  -- branch then compares null against the stored tier and raises. An SA
  -- upserting their own SHARED row while echoing a non-null shared_audience is
  -- therefore refused; omitting the sharing columns from the payload passes.
  -- No application path upserts this table — every write is .update() or
  -- .insert() — so this bites only a hand-rolled PostgREST call.
  if not v_is_admin then
    if new.shared_audience is distinct from old.shared_audience
       or new.shared_at is distinct from old.shared_at
       or new.shared_by is distinct from old.shared_by then
      raise exception 'Only an admin can change who a critical incident is shared with (incident %)', old.id
        using errcode = 'insufficient_privilege';
    end if;
    -- Blocking the tier alone is not enough. The UPDATE policy's
    -- `submitted_by = auth.uid()` arm still lets the filing SA soft-delete their own
    -- row, and every app read filters `deleted_at is null` — so moving a published
    -- example case to Trash un-publishes it for all 95 staff just as effectively
    -- as clearing shared_audience, which this trigger forbids. Refuse that too while
    -- the case is shared; an admin can still Trash it, and an admin can un-share
    -- first if the case genuinely needs to go.
    if old.shared_audience is not null
       and new.deleted_at is distinct from old.deleted_at then
      raise exception 'Only an admin can trash a shared critical incident — ask an admin to stop sharing it first (incident %)', old.id
        using errcode = 'insufficient_privilege';
    end if;
    return new;
  end if;

  -- Admin: derive the audit trail rather than trusting the payload — raw
  -- PostgREST could otherwise forge "shared by <someone else>" or backdate
  -- the stamp. Mirrors ci_guard_ownership's assigned_by/assigned_at handling.
  -- A TIER CHANGE ('admins_sa' -> 'admins_sa_supervisors') counts as re-sharing and
  -- re-stamps shared_at/shared_by, same as going from null to non-null.
  if new.shared_audience is distinct from old.shared_audience then
    if new.shared_audience is not null then
      new.shared_at := now();
      new.shared_by := v_uid;
    else
      new.shared_at := null;
      new.shared_by := null;
    end if;
  else
    new.shared_at := old.shared_at;
    new.shared_by := old.shared_by;
  end if;

  return new;
end;
$function$
;
REVOKE ALL ON FUNCTION ci_guard_sharing() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION ci_guard_sharing() TO authenticated, service_role;

CREATE OR REPLACE FUNCTION public.ci_viewer_detachment_ids()
 RETURNS uuid[]
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
  select coalesce(array_agg(distinct ds.detachment_id), array[]::uuid[])
  from public.detachment_supervisors ds
  join public.employees e on e.id = ds.employee_id
  -- Also match linked_user_ids: handle_new_user() fills it when someone signs
  -- in with a second Google account, and every sibling helper
  -- (is_inspection_supervisor, sa_supervised_client_ids, findEmployeeIdForUser)
  -- honours it. Without this a supervisor signing in on their alias sees an
  -- empty incident list while the rest of the portal works for them. 0 rows
  -- affected today; this is here so it never becomes a live bug.
  where (e.user_id = auth.uid() or auth.uid() = any (e.linked_user_ids))
    and exists (
      select 1 from public.profiles p
      where p.id = auth.uid()
        and p.status = 'active'
        and p.roles && array['supervisor', 'sa']::text[]
    )
$function$
;
REVOKE ALL ON FUNCTION ci_viewer_detachment_ids() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION ci_viewer_detachment_ids() TO authenticated, service_role;

CREATE OR REPLACE FUNCTION public.db_txn_counters()
 RETURNS TABLE(commits bigint, rollbacks bigint, stats_reset timestamp with time zone)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_catalog'
AS $function$
BEGIN
  -- !! THE coalesce() IS LOAD-BEARING !!  auth.role() reads ONLY the JWT claim
  -- (`request.jwt.claim.role` / `request.jwt.claims`) with no fallback to
  -- current_role, so on a session that carries NO claims — a direct Postgres
  -- connection, a pooled session, psql — it returns NULL. Without the coalesce
  -- the predicate is
  --      NOT ( NULL = 'service_role'  OR  false )  =  NOT NULL  =  NULL
  -- and plpgsql takes `IF NULL THEN` as false, so the RAISE never fires and the
  -- function answers. Measured on prod 2026-09-11: the un-coalesced form (copied
  -- from get_cron_job_meta, which still has it) returned counters to a
  -- claimless session. EXISTS never yields NULL, so only the first leg needs it.
  IF NOT (
    COALESCE((SELECT auth.role()) = 'service_role', false)
    OR (SELECT public.is_admin_tier())
  ) THEN
    RAISE EXCEPTION 'Forbidden: admin or service role required';
  END IF;

  RETURN QUERY
  SELECT d.xact_commit, d.xact_rollback, d.stats_reset
  FROM pg_stat_database d
  WHERE d.datname = current_database();
END;
$function$
;
REVOKE ALL ON FUNCTION db_txn_counters() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION db_txn_counters() TO authenticated, service_role;

CREATE OR REPLACE FUNCTION public.detachments_dar_hours_guard()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_role     text := NULLIF(current_setting('request.jwt.claims', true), '')::jsonb ->> 'role';
  v_today    date := (now() AT TIME ZONE 'Asia/Manila')::date;
  v_old_on   boolean := CASE WHEN TG_OP = 'UPDATE' THEN OLD.is_dar_enabled IS TRUE ELSE false END;
  v_old_from date := CASE WHEN TG_OP = 'UPDATE' THEN OLD.dar_owns_hours_from END;
  v_admin    boolean;
BEGIN
  -- PostgREST user sessions (the SA sa_update policy would otherwise allow both).
  IF v_role IN ('authenticated', 'anon') THEN
    IF TG_OP = 'UPDATE' AND NEW.dar_owns_hours_from IS DISTINCT FROM OLD.dar_owns_hours_from THEN
      RAISE EXCEPTION 'Only the DAR settings on the detachment page can change when the DAR owns payroll hours.'
        USING ERRCODE = '42501';
    END IF;
    IF TG_OP = 'INSERT' THEN
      NEW.dar_owns_hours_from := NULL;
    END IF;
    IF (NEW.is_dar_enabled IS TRUE) IS DISTINCT FROM v_old_on THEN
      v_admin := public.is_admin_tier();
      IF v_admin IS NOT TRUE THEN
        RAISE EXCEPTION 'Only an admin can switch DAR on or off.' USING ERRCODE = '42501';
      END IF;
    END IF;
  END IF;

  -- Closing an in-effect period (Stop, or DAR switched off). Days up to today stay owned.
  IF TG_OP = 'UPDATE' AND v_old_on AND v_old_from IS NOT NULL AND v_old_from <= v_today
     AND (NEW.is_dar_enabled IS NOT TRUE OR NEW.dar_owns_hours_from IS DISTINCT FROM v_old_from) THEN
    IF NEW.is_dar_enabled IS TRUE AND NEW.dar_owns_hours_from IS NOT NULL THEN
      RAISE EXCEPTION 'The DAR already owns payroll hours here. Stop it first, then set a new date.'
        USING ERRCODE = 'P0001';
    END IF;
    INSERT INTO public.detachment_dar_hours_history (detachment_id, owned_from, owned_until, closed_by)
    VALUES (OLD.id, v_old_from, v_today, auth.uid());
    NEW.dar_owns_hours_from := NULL;
  END IF;

  -- Stamp: switching DAR on starts ownership today unless a date was already set.
  IF NEW.is_dar_enabled IS TRUE THEN
    IF (TG_OP = 'INSERT' OR NOT v_old_on) AND NEW.dar_owns_hours_from IS NULL THEN
      NEW.dar_owns_hours_from := v_today;
    END IF;
  ELSE
    NEW.dar_owns_hours_from := NULL;
  END IF;
  RETURN NEW;
END;
$function$
;
REVOKE ALL ON FUNCTION detachments_dar_hours_guard() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION detachments_dar_hours_guard() TO service_role;

CREATE OR REPLACE FUNCTION public.detachments_guard_client_id_change()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  v_role text := coalesce(nullif(current_setting('request.jwt.claims', true), '')::json ->> 'role', '');
BEGIN
  IF v_role <> 'authenticated' THEN
    RETURN NEW;
  END IF;
  IF public.is_admin_tier() THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'Only an admin may change a detachment''s client.'
    USING ERRCODE = '42501';
END;
$function$
;
REVOKE ALL ON FUNCTION detachments_guard_client_id_change() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION detachments_guard_client_id_change() TO service_role;

CREATE OR REPLACE FUNCTION public.enforce_biometric_violation_supervisor_columns()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  v_role text := coalesce(nullif(current_setting('request.jwt.claims', true), '')::json ->> 'role', '');
BEGIN
  IF v_role <> 'authenticated' THEN
    RETURN NEW;
  END IF;
  IF public.is_admin_tier() THEN
    RETURN NEW;
  END IF;
  IF NEW.status            IS DISTINCT FROM OLD.status
  OR NEW.resolved_action   IS DISTINCT FROM OLD.resolved_action
  OR NEW.reviewer_id       IS DISTINCT FROM OLD.reviewer_id
  OR NEW.reviewed_at       IS DISTINCT FROM OLD.reviewed_at
  OR NEW.reviewer_notes    IS DISTINCT FROM OLD.reviewer_notes
  OR NEW.ias_id            IS DISTINCT FROM OLD.ias_id
  OR NEW.violation_type    IS DISTINCT FROM OLD.violation_type
  OR NEW.violation_data    IS DISTINCT FROM OLD.violation_data
  OR NEW.detachment_id     IS DISTINCT FROM OLD.detachment_id
  OR NEW.guard_id          IS DISTINCT FROM OLD.guard_id
  OR NEW.work_date         IS DISTINCT FROM OLD.work_date
  OR NEW.shift             IS DISTINCT FROM OLD.shift
  OR NEW.import_batch_id   IS DISTINCT FROM OLD.import_batch_id
  OR NEW.source_event_id   IS DISTINCT FROM OLD.source_event_id
  OR NEW.created_at        IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'Supervisors may only set the supervisor_response fields on biometric_violations.';
  END IF;
  NEW.supervisor_responded_by := auth.uid();
  RETURN NEW;
END;
$function$;
REVOKE ALL ON FUNCTION enforce_biometric_violation_supervisor_columns() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION enforce_biometric_violation_supervisor_columns() TO service_role;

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

CREATE OR REPLACE FUNCTION public.post_proposals_pin_workflow()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_uid   uuid := auth.uid();
  v_admin boolean := false;
  v_stamp boolean := false;   -- draft -> submitted
  v_clear boolean := false;   -- submitted -> draft (withdraw)
BEGIN
  -- Classify the transition FIRST, for every caller. submitted_at must be stamped by whoever
  -- performs draft->submitted — admin, supervisor or service role. Doing this below the admin
  -- early-return (as this function originally did) meant an ADMIN submitting a proposal left
  -- submitted_at NULL, which the (status, submitted_at) review-queue index and the queue's
  -- "Submitted" column both read. The supervisor path stamped correctly, so a supervisor-only
  -- RLS proof passed while the admin path was silently broken — caught by a UI smoke, not SQL.
  IF NEW.status IS DISTINCT FROM OLD.status THEN
    IF    OLD.status = 'draft'     AND NEW.status = 'submitted' THEN v_stamp := true;
    ELSIF OLD.status = 'submitted' AND NEW.status = 'draft'     THEN v_clear := true;
    END IF;
  END IF;

  IF v_uid IS NOT NULL THEN
    v_admin := public.is_admin_tier();

    IF NOT COALESCE(v_admin, false) THEN
      -- Bookkeeping a non-admin may never author. Pinned rather than raised, so a legitimate
      -- draft->submitted UPDATE that merely echoes these columns still succeeds; the stamp at
      -- the end of this function re-applies the correct value. Leaving submitted_at writable
      -- would let a filer reorder the review queue.
      NEW.created_at   := OLD.created_at;
      NEW.submitted_at := OLD.submitted_at;

      IF NEW.reviewed_by IS DISTINCT FROM OLD.reviewed_by
         OR NEW.reviewed_at IS DISTINCT FROM OLD.reviewed_at
         OR NEW.reject_reason IS DISTINCT FROM OLD.reject_reason
         OR NEW.applied_at IS DISTINCT FROM OLD.applied_at
         OR NEW.idof_entry_id IS DISTINCT FROM OLD.idof_entry_id
         OR NEW.template_name IS DISTINCT FROM OLD.template_name
         OR NEW.detachment_id IS DISTINCT FROM OLD.detachment_id
         OR NEW.proposed_by IS DISTINCT FROM OLD.proposed_by THEN
        RAISE EXCEPTION 'post_proposals: review columns are admin-only' USING ERRCODE = '42501';
      END IF;

      IF NEW.status IS DISTINCT FROM OLD.status THEN
        IF v_clear AND OLD.reviewed_at IS NOT NULL THEN
          RAISE EXCEPTION 'post_proposals: already reviewed' USING ERRCODE = '42501';
        END IF;
        IF NOT (v_stamp OR v_clear) THEN
          RAISE EXCEPTION 'post_proposals: transition % -> % is admin-only', OLD.status, NEW.status USING ERRCODE = '42501';
        END IF;
      END IF;
    END IF;
  END IF;

  IF v_stamp THEN NEW.submitted_at := now();  END IF;
  IF v_clear THEN NEW.submitted_at := NULL;   END IF;
  RETURN NEW;
END $function$
;
REVOKE ALL ON FUNCTION post_proposals_pin_workflow() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION post_proposals_pin_workflow() TO service_role;

CREATE OR REPLACE FUNCTION public.uir_stats_caller_is_admin()
 RETURNS boolean
 LANGUAGE sql
 STABLE
 SET search_path TO 'public'
AS $function$
  select public.is_admin_tier();
$function$
;
REVOKE ALL ON FUNCTION uir_stats_caller_is_admin() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION uir_stats_caller_is_admin() TO authenticated, service_role;

DO $post$
DECLARE
  problems text[] := ARRAY[]::text[];
  r record;
BEGIN
  FOR r IN SELECT * FROM (VALUES
    ('ci_guard_ownership()', 'search_path=public', true, false),
    ('ci_guard_sharing()', 'search_path=public', true, false),
    ('ci_viewer_detachment_ids()', 'search_path=public', true, true),
    ('db_txn_counters()', 'search_path=public, pg_catalog', true, true),
    ('detachments_dar_hours_guard()', 'search_path=public, pg_temp', false, true),
    ('detachments_guard_client_id_change()', 'search_path=public', false, true),
    ('enforce_biometric_violation_supervisor_columns()', 'search_path=public', false, true),
    ('get_cron_job_meta(text)', 'search_path=public, cron, pg_catalog', true, true),
    ('get_cron_job_recent_runs(text,integer)', 'search_path=public, cron, pg_catalog', true, true),
    ('post_proposals_pin_workflow()', 'search_path=public, pg_temp', false, true),
    ('uir_stats_caller_is_admin()', 'search_path=public', true, false)
  ) AS t(sig, cfg, auth_exec, secdef)
  LOOP
    PERFORM 1;
    IF to_regprocedure(r.sig) IS NULL THEN problems := problems || format('%s missing', r.sig); CONTINUE; END IF;
    IF (SELECT coalesce(array_to_string(p.proconfig, '|'), '') FROM pg_proc p WHERE p.oid = to_regprocedure(r.sig)) IS DISTINCT FROM r.cfg THEN
      problems := problems || format('%s SET changed', r.sig);
    END IF;
    IF (SELECT p.prosecdef FROM pg_proc p WHERE p.oid = to_regprocedure(r.sig)) IS DISTINCT FROM r.secdef THEN problems := problems || format('%s security definer changed', r.sig); END IF;
    IF has_function_privilege('anon', to_regprocedure(r.sig), 'EXECUTE') THEN problems := problems || format('%s executable by anon', r.sig); END IF;
    IF has_function_privilege('authenticated', to_regprocedure(r.sig), 'EXECUTE') IS DISTINCT FROM r.auth_exec THEN problems := problems || format('%s authenticated EXECUTE changed', r.sig); END IF;
    IF EXISTS (SELECT 1 FROM pg_proc p, aclexplode(p.proacl) a WHERE p.oid = to_regprocedure(r.sig) AND a.grantee = 0) THEN problems := problems || format('%s executable by PUBLIC', r.sig); END IF;
    IF (SELECT p.prosrc FROM pg_proc p WHERE p.oid = to_regprocedure(r.sig)) ~ '''admin''' THEN problems := problems || format('%s still checks the admin literal', r.sig); END IF;
  END LOOP;
  FOR r IN SELECT * FROM (VALUES ('public.ci_guard_ownership()'), ('public.ci_guard_sharing()'), ('public.db_txn_counters()'), ('public.detachments_dar_hours_guard()'),
      ('public.detachments_guard_client_id_change()'), ('public.enforce_biometric_violation_supervisor_columns()'), ('public.get_cron_job_meta(text)'),
      ('public.get_cron_job_recent_runs(text,integer)'), ('public.post_proposals_pin_workflow()'), ('public.uir_stats_caller_is_admin()')) AS t(sig)
  LOOP
    IF (SELECT p.prosrc FROM pg_proc p WHERE p.oid = to_regprocedure(r.sig)) !~ 'is_admin_tier' THEN problems := problems || format('%s does not call is_admin_tier()', r.sig); END IF;
  END LOOP;
  IF (SELECT p.prosrc FROM pg_proc p WHERE p.oid = to_regprocedure('public.ci_viewer_detachment_ids()')) !~ 'status = ''active''' THEN
    problems := problems || 'ci_viewer_detachment_ids() has no active check'::text;
  END IF;
  IF cardinality(problems) > 0 THEN
    RAISE EXCEPTION E'inactive-admin sweep C: % problem(s)\n  - %', cardinality(problems), array_to_string(problems, E'\n  - ');
  END IF;
END $post$;
-- END UNIT
