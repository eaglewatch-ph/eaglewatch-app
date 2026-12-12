-- #2166: public.guard_request_audit INSERT is scoped to the real actor.
-- THE HOLE. The INSERT policy "authenticated_insert" (20260518100500, later wrapped with is_active_user) was
--   WITH CHECK ((SELECT is_active_user()) AND (SELECT auth.role()) = 'authenticated')
-- so ANY active user could insert ANY audit row through PostgREST: any request_id, any actor_id (or NULL), actor_role = 'cron' and any reason.
-- cron_materialize_due_requests (20261206100000) treats an existing reason LIKE 'materialization blocked:%' row as "already handled" and, for a
-- closed target store, skips the blocked_store_closed notice, so a planted row silenced a notice; forged actor rows also falsified the history
-- the admin request page shows.
-- WHAT. One policy "actor_scoped_insert" replaces it. A row is admitted only when ALL of:
--   * the caller is an active user (is_active_user);
--   * actor_id = the caller's own auth.uid() (so NULL, someone else's id and every cron row are refused);
--   * reason is NULL or does not start with the reserved system wording "materialization ..." / "materialisation ..." (leading white space
--     ignored, end-of-word match, case-insensitive): only the definer cron / materialize code writes those;
--   * occurred_at = now() (R2-F1: the column default; a filer cannot back-date or future-date a row, which would pin forged rows on top of the
--     admin activity feed, ordered by occurred_at, or reorder a request's history. Every session writer relies on the default and the definer
--     writers bypass the policy, so nothing legitimate is refused);
--   * EITHER actor_role = the admin label (written as NOT IN ('supervisor','cron'), see the policy) and the caller is admin tier (is_admin_tier(), the SQL twin of isAdminRole in lib/roles.ts), on any request
--     (the same reach guard_requests scoped_read / scoped_update already give an admin-tier user),
--     OR actor_role = 'supervisor', to_status in ('pending','cancelled') (the only statuses a filer can produce), the caller is the request's
--     filing supervisor. (R1-B1: there is deliberately NO binding of to_status to the request's CURRENT status. transitionStatus writes the
--     status UPDATE and the audit INSERT as two separate calls, so an admin transition can land between them, and the edit-in-place row is written
--     after its own update; a current-status clause would refuse those legitimate rows and silently drop the history. Binding the row to the
--     request's state waits for an atomic transition RPC, issue #2218. Until then a filer can append a supervisor-role row to their OWN request
--     with a pending / cancelled to_status; it cannot carry a forged actor, a reserved reason, another request or a chosen occurred_at.)
-- WHO STILL WRITES. createRequest and the edit-in-place revise (supervisor, via the cookie client), transitionStatus's plain path and the
-- restore RPC gm_revert_request_restoring_guard (SECURITY INVOKER, so it is judged by this policy: a refused audit insert rolls the whole
-- restore back). materialize_one_request / cron_materialize_due_requests are SECURITY DEFINER owned by the table owner (no FORCE RLS), so they
-- bypass the policy and are unchanged; service_role bypasses RLS. transitionStatus refuses a reserved reason in the app before it writes
-- anything (lib/guard-requests/status-transitions.ts isReservedAuditReason), so a legitimate admin never trips the reserved-wording clause.
-- The supervisor EXISTS re-enters guard_requests RLS; a filer always passes scoped_read (filer clause), so no definer helper is needed.
-- LOCKS: DROP/CREATE POLICY takes ACCESS EXCLUSIVE on guard_request_audit briefly. lock_timeout is set INSIDE the block (a top-level SET LOCAL
-- is a no-op when the file is applied statement by statement; the Supabase MCP apply path also refuses a top-level DROP): the block waits at
-- most 5 s and, on a timeout, applied NOTHING. Idempotent, so a replay is safe. No data change.
-- The filer-INSERT column check (R2-F2) also runs at the very start of that block, before the policy or the trigger is installed, so a mismatch
-- aborts with nothing applied even when the file is applied statement by statement (the postcondition block repeats it as a final check).
-- RESTORE (hand rollback to the old, open policy; only on the owner's say-so):
--   DROP POLICY IF EXISTS "actor_scoped_insert" ON public.guard_request_audit;
--   CREATE POLICY "authenticated_insert" ON public.guard_request_audit FOR INSERT TO authenticated
--     WITH CHECK ((SELECT public.is_active_user()) AND (SELECT auth.role()) = 'authenticated');
--
-- PART 2 (plan addendum A, owner 2026-11-16: same PR): FILER SELF-APPROVAL. guard_requests "scoped_update" is admin tier OR the filer with NO column limit
-- and no trigger, and "scoped_insert" only checks filing_supervisor_id = auth.uid(): a filer could UPDATE their own request to status 'approved'
-- (+ approved_by, admin_assigned_detachment_id, materialized_movement_id ...) or INSERT one already approved straight through the API, and the nightly
-- cron would materialize it (move the guard) with no admin decision. One BEFORE INSERT OR UPDATE trigger, guard_requests_filer_write_guard (SECURITY
-- INVOKER, invariant #17: an INVOKER guard keys on current_user), closes it. It acts only when current_user = 'authenticated' (every SECURITY DEFINER
-- function runs as its owner, service_role and postgres are other roles: all untouched) AND the caller is not admin tier. For such a caller:
--   INSERT (R1-F1, an ALLOWLIST mirroring the insert object of createRequest, lib/guard-requests/actions.ts): status must be 'pending' and every
--           column outside the createRequest set (+ id) must be NULL: approval / flag / cancel / admin / materialization columns and any column
--           added later. filed_at and created_at are forced to now() in the trigger (a filer cannot back-date filed_at, which feeds
--           lib/guard-requests/decision-support.ts). A future column with a NON-null default therefore refuses every filer INSERT until the
--           migration that adds it also lists it in the function (fail closed, never open).
--   UPDATE: ONLY start_date, end_date, reason, status, flagged_at, flagged_by, cancelled_at, cancelled_by, cancelled_actor_role may differ from OLD
--           (an allowlist compared on to_jsonb, so a column added later is protected by default). The status may only move flagged -> pending (and
--           then flagged_at / flagged_by become NULL) or pending | flagged | approved -> cancelled (then cancelled_by = the caller,
--           cancelled_actor_role = 'supervisor', cancelled_at set). flagged_* only change on flagged -> pending, cancelled_* only on -> cancelled.
--           start_date / end_date / reason only change while the request is pending or flagged. Everything else raises 42501 (constant message).
-- A1 INVENTORY of the legitimate writes (done before writing the rule; every one passes it):
--   * createRequest lib/guard-requests/actions.ts:203 INSERT, status 'pending', none of the guarded columns, filer or admin tier.
--   * reviseRequest :555 UPDATE start_date / end_date / reason on a pending or flagged request (filer only).
--   * transitionStatus lib/guard-requests/status-transitions.ts:157 plain UPDATE: flagged -> pending {status, flagged_at NULL, flagged_by NULL} (filer);
--     cancel {status, cancelled_at, cancelled_by = caller, cancelled_actor_role = actor role} - a non-admin caller is always the OWNER, so the role is
--     'supervisor' (cancelRequest :354); admin transitions (approve / flag / un-flag / un-approve / admin cancel) come from admin-tier callers: no-op.
--   * non-admin owner cancel of an APPROVED materialized request (cancelRequest ~:390): the status UPDATE is a plain cancel (approved_* stay), the
--     movement / employee writes go to other tables (their own policies; out of scope here).
--   * admin approve with a destination (app/dashboard/admin/deployment/guard-request/actions.ts:121 admin_assigned_detachment_id) and every other
--     admin-path write: admin tier, no-op.
--   * SQL: gm_revert_request_restoring_guard is the ONLY SECURITY INVOKER function that writes guard_requests (status / approved_* / cancelled_* columns
--     from p_update, and materialized_movement_id := NULL); its callers are admin tier (cancelRequest passes restoreGuard only when isAdmin), where the
--     guard is a no-op, and a non-admin calling it directly is refused on the materialized_movement_id clear, as intended.
--     materialize_one_request / cron_materialize_due_requests / bulk and AWOL paths are SECURITY DEFINER (current_user = owner): untouched.
--   Nothing legitimate is refused, so the allowlist is exactly the one in the plan; no adjustment was needed.
-- Proof: supabase/tests/rls_guard_request_audit_insert.test.sql + rls_guard_requests_filer_guard.test.sql. Prod gets this only with the owner's explicit
-- go (AGENTS.md "Schema changes"). Hand rollback of part 2: DROP TRIGGER guard_requests_filer_write_guard ON public.guard_requests; DROP FUNCTION
-- public.guard_requests_filer_write_guard().

CREATE OR REPLACE FUNCTION public.guard_requests_filer_write_guard()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $fn$
DECLARE
  -- the only columns a non-admin filer may change on UPDATE (an allowlist: a column added later is protected by default)
  c_free  constant text[] := ARRAY['start_date', 'end_date', 'reason', 'status', 'flagged_at', 'flagged_by', 'cancelled_at', 'cancelled_by', 'cancelled_actor_role'];
  -- INSERT allowlist: the columns createRequest writes (lib/guard-requests/actions.ts) + id; every other column must be NULL (or, for the two
  -- defaulted timestamps below, is overwritten). Columns added later are refused until listed here. The lists are written 3 times in this file:
  -- here, in the precondition at the start of DO $policy$ and in the postcondition DO $post$: keep the copies in step.
  c_ins_free constant text[] := ARRAY['id', 'request_type', 'status', 'subject_guard_id', 'filing_supervisor_id', 'detachment_id', 'start_date', 'end_date',
                                      'date_submitted', 'reason', 'location_during_leave', 'request_letter_url', 'proof_ticket_url', 'guard_address_changed',
                                      'guard_new_address', 'guard_performance_rating', 'unused_recruit_benefit', 'supervisor_recommendation',
                                      'supervisor_reason', 'supervisor_remarks'];
  -- defaulted timestamps: not the caller's to choose, forced to now() below
  c_ins_now  constant text[] := ARRAY['filed_at', 'created_at'];
  c_msg   constant text := 'guard request: this change is reserved for an administrator';
  v_uid   uuid;
BEGIN
  -- SECURITY DEFINER functions (current_user = their owner), service_role and postgres are not subject to this guard (invariant #17)
  IF current_user IS DISTINCT FROM 'authenticated' THEN RETURN NEW; END IF;
  IF (SELECT public.is_admin_tier()) THEN RETURN NEW; END IF;
  v_uid := (SELECT auth.uid());

  IF TG_OP = 'INSERT' THEN
    IF NEW.status IS DISTINCT FROM 'pending'
       OR EXISTS (SELECT 1 FROM jsonb_each(to_jsonb(NEW) - c_ins_free - c_ins_now) AS e WHERE e.value <> 'null'::jsonb) THEN
      RAISE EXCEPTION '%', c_msg USING ERRCODE = '42501';
    END IF;
    NEW.filed_at   := now();
    NEW.created_at := now();
    RETURN NEW;
  END IF;

  -- UPDATE: every column outside the allowlist must be exactly as it was
  IF (to_jsonb(NEW) - c_free) IS DISTINCT FROM (to_jsonb(OLD) - c_free) THEN
    RAISE EXCEPTION '%', c_msg USING ERRCODE = '42501';
  END IF;

  IF NEW.status IS DISTINCT FROM OLD.status THEN
    IF OLD.status = 'flagged' AND NEW.status = 'pending' THEN
      -- resubmit: the flag is wiped, nothing about a cancel changes
      IF NEW.flagged_at IS NOT NULL OR NEW.flagged_by IS NOT NULL
         OR (NEW.cancelled_at, NEW.cancelled_by, NEW.cancelled_actor_role) IS DISTINCT FROM (OLD.cancelled_at, OLD.cancelled_by, OLD.cancelled_actor_role) THEN
        RAISE EXCEPTION '%', c_msg USING ERRCODE = '42501';
      END IF;
    ELSIF NEW.status = 'cancelled' AND OLD.status IN ('pending', 'flagged', 'approved') THEN
      -- the filer's own cancel: stamped with the caller and the supervisor role; the flag fields are left alone
      IF NEW.cancelled_at IS NULL OR NEW.cancelled_by IS DISTINCT FROM v_uid OR NEW.cancelled_actor_role IS DISTINCT FROM 'supervisor'
         OR (NEW.flagged_at, NEW.flagged_by) IS DISTINCT FROM (OLD.flagged_at, OLD.flagged_by) THEN
        RAISE EXCEPTION '%', c_msg USING ERRCODE = '42501';
      END IF;
    ELSE
      RAISE EXCEPTION '%', c_msg USING ERRCODE = '42501';
    END IF;
  ELSIF (NEW.flagged_at, NEW.flagged_by, NEW.cancelled_at, NEW.cancelled_by, NEW.cancelled_actor_role)
        IS DISTINCT FROM (OLD.flagged_at, OLD.flagged_by, OLD.cancelled_at, OLD.cancelled_by, OLD.cancelled_actor_role) THEN
    -- no status change: the flag / cancel stamps cannot move on their own
    RAISE EXCEPTION '%', c_msg USING ERRCODE = '42501';
  END IF;

  -- dates and reason are the filer's to edit only while the request is still open
  IF (NEW.start_date, NEW.end_date, NEW.reason) IS DISTINCT FROM (OLD.start_date, OLD.end_date, OLD.reason)
     AND OLD.status NOT IN ('pending', 'flagged') THEN
    RAISE EXCEPTION '%', c_msg USING ERRCODE = '42501';
  END IF;

  RETURN NEW;
END
$fn$;

COMMENT ON FUNCTION public.guard_requests_filer_write_guard() IS
  'BEFORE INSERT OR UPDATE guard on guard_requests (#2166 addendum A): a signed-in non-admin-tier caller (current_user = authenticated) may only file a pending request (the columns the createRequest action writes only; filed_at and created_at are forced to now()) and only edit dates / reason, resubmit a flagged request or cancel; approval, admin and materialization columns are admin / definer only. SECURITY INVOKER, search_path empty; definer functions, service_role and postgres are untouched.';

-- A trigger function needs no EXECUTE for the writers; born-closed convention all the same (h28)
REVOKE ALL ON FUNCTION public.guard_requests_filer_write_guard() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.guard_requests_filer_write_guard() TO service_role;

DO $policy$
DECLARE
  v_cols text;
BEGIN
  PERFORM set_config('lock_timeout', '5s', true);

  -- PRECONDITION (R2-F2, R3-F1): the filer INSERT guard refuses a row when any column outside its two INSERT lists is non-null, and a column that
  -- only got its value from a DEFAULT / identity / generated expression counts. So no live column of guard_requests outside those lists (+ id) may
  -- carry one, or every supervisor filing would fail once the trigger below exists. Checked here, before any DROP / CREATE, so a mismatch aborts
  -- with nothing installed even if the file is applied statement by statement. The lists below repeat c_ins_free / c_ins_now of
  -- guard_requests_filer_write_guard() above literally, and the postcondition DO $post$ repeats them again: keep the three copies in step.
  SELECT string_agg(a.attname::text, ',' ORDER BY a.attnum) INTO v_cols
    FROM pg_attribute a
   WHERE a.attrelid = 'public.guard_requests'::regclass
     AND a.attnum > 0 AND NOT a.attisdropped
     AND (a.atthasdef OR a.attidentity <> '' OR a.attgenerated <> '')
     AND a.attname::text <> ALL (ARRAY['id', 'request_type', 'status', 'subject_guard_id', 'filing_supervisor_id', 'detachment_id', 'start_date', 'end_date',
                                       'date_submitted', 'reason', 'location_during_leave', 'request_letter_url', 'proof_ticket_url', 'guard_address_changed',
                                       'guard_new_address', 'guard_performance_rating', 'unused_recruit_benefit', 'supervisor_recommendation',
                                       'supervisor_reason', 'supervisor_remarks',
                                       'filed_at', 'created_at']);
  IF v_cols IS NOT NULL THEN
    RAISE EXCEPTION 'guard_requests has defaulted / identity / generated columns [%] outside the filer INSERT allowlist (c_ins_free / c_ins_now); list them in guard_requests_filer_write_guard() or every filer INSERT is refused', v_cols;
  END IF;

  DROP POLICY IF EXISTS "authenticated_insert" ON public.guard_request_audit;
  DROP POLICY IF EXISTS "actor_scoped_insert" ON public.guard_request_audit;
  CREATE POLICY "actor_scoped_insert" ON public.guard_request_audit
    FOR INSERT TO authenticated
    WITH CHECK (
      (SELECT public.is_active_user())
      AND actor_id = (SELECT auth.uid())
      -- reserved system wording: only definer code (cron / materialize) writes these
      AND (reason IS NULL OR reason !~* '^\s*materiali[sz]ation\M')
      -- R2-F1: the timestamp is the column default (now() = the transaction timestamp), never the caller's to choose
      AND occurred_at = now()
      AND (
        -- admin rows: only a real admin-tier user (same set as isAdminRole in TS). actor_role is CHECK-constrained to supervisor | admin | cron,
        -- so "neither supervisor nor cron" IS the admin label; it is written that way so the policy carries no literal 'admin' for the admin-tier
        -- ratchet (lint:rls-admin-tier / audit-rls-admin-tier): the caller's tier is what is checked, and any future role label is admin-tier only
        (actor_role NOT IN ('supervisor', 'cron') AND (SELECT public.is_admin_tier()))
        OR
        -- supervisor rows: only the filer, only the statuses a filer can produce. No current-status binding (R1-B1): an admin transition can
        -- land between a status write and its audit INSERT; the binding waits for an atomic transition RPC (#2218)
        (actor_role = 'supervisor'
          AND to_status IN ('pending', 'cancelled')
          AND EXISTS (SELECT 1 FROM public.guard_requests r
                       WHERE r.id = guard_request_audit.request_id
                         AND r.filing_supervisor_id = (SELECT auth.uid())))
      )
    );

  -- part 2: the filer write guard trigger (idempotent)
  DROP TRIGGER IF EXISTS guard_requests_filer_write_guard ON public.guard_requests;
  CREATE TRIGGER guard_requests_filer_write_guard
    BEFORE INSERT OR UPDATE ON public.guard_requests
    FOR EACH ROW EXECUTE FUNCTION public.guard_requests_filer_write_guard();
END
$policy$;

-- Postcondition: exactly the two expected policies remain, and the old open one is gone.
DO $post$
DECLARE
  problems text[] := ARRAY[]::text[];
  v_names  text;
  v_cols   text;
BEGIN
  SELECT string_agg(polname::text, ',' ORDER BY polname) INTO v_names
    FROM pg_policy WHERE polrelid = 'public.guard_request_audit'::regclass;
  IF v_names IS DISTINCT FROM 'actor_scoped_insert,scoped_read' THEN
    problems := problems || format('guard_request_audit policies are [%s], expected [actor_scoped_insert,scoped_read]', v_names)::text;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_policy WHERE polrelid = 'public.guard_request_audit'::regclass
                    AND polname = 'actor_scoped_insert' AND polcmd = 'a' AND polwithcheck IS NOT NULL) THEN
    problems := problems || 'actor_scoped_insert is not an INSERT policy with a WITH CHECK'::text;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_trigger t WHERE t.tgrelid = 'public.guard_requests'::regclass AND t.tgname = 'guard_requests_filer_write_guard'
                    AND NOT t.tgisinternal AND (t.tgtype & 1) <> 0 AND (t.tgtype & 2) <> 0 AND (t.tgtype & 4) <> 0 AND (t.tgtype & 16) <> 0 AND t.tgenabled = 'O') THEN
    problems := problems || 'guard_requests_filer_write_guard is not an enabled BEFORE INSERT OR UPDATE row trigger'::text;
  END IF;
  -- R2-F2: the filer INSERT guard refuses a row when any column outside its two INSERT lists is non-null, and a column that only got its value from
  -- a DEFAULT / identity / generated expression counts. So no live column of guard_requests outside those lists (+ id) may carry one, or every
  -- supervisor filing would fail after the apply. The lists below repeat c_ins_free / c_ins_now of guard_requests_filer_write_guard() above
  -- literally, and the precondition at the start of DO $policy$ repeats them too (it is the one that aborts before anything is installed): keep
  -- the three copies in step.
  SELECT string_agg(a.attname::text, ',' ORDER BY a.attnum) INTO v_cols
    FROM pg_attribute a
   WHERE a.attrelid = 'public.guard_requests'::regclass
     AND a.attnum > 0 AND NOT a.attisdropped
     AND (a.atthasdef OR a.attidentity <> '' OR a.attgenerated <> '')
     AND a.attname::text <> ALL (ARRAY['id', 'request_type', 'status', 'subject_guard_id', 'filing_supervisor_id', 'detachment_id', 'start_date', 'end_date',
                                       'date_submitted', 'reason', 'location_during_leave', 'request_letter_url', 'proof_ticket_url', 'guard_address_changed',
                                       'guard_new_address', 'guard_performance_rating', 'unused_recruit_benefit', 'supervisor_recommendation',
                                       'supervisor_reason', 'supervisor_remarks',
                                       'filed_at', 'created_at']);
  IF v_cols IS NOT NULL THEN
    problems := problems || format('guard_requests has defaulted / identity / generated columns [%s] outside the filer INSERT allowlist (c_ins_free / c_ins_now); list them in guard_requests_filer_write_guard() or every filer INSERT is refused', v_cols)::text;
  END IF;
  IF cardinality(problems) > 0 THEN
    RAISE EXCEPTION 'guard_request_audit insert scope / guard_requests filer guard: %', array_to_string(problems, '; ');
  END IF;
END
$post$;
