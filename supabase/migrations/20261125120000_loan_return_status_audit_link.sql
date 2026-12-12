-- Each loan return stores an EXACT link to the status-history row it wrote, and the nightly job reports its own result (M1 of the loan follow-ups:
-- #1908 schema + writers, #1998 run result). Plan: docs/brainstorms/2026-11-13-loan-followups-plan.md (Codex + Fable reviewed; every "Codex" /
-- "Fable" note there is a requirement of this file). Predecessors: 20261118120100 (gm_return_borrowed), 20261118120400 (returned_by guard),
-- 20261122120000 (cron_return_due_borrowed, the LATEST body). The statistics change that USES the link is the next file, 20261125120100.
--
-- WHY. compute_deployment_stats (20261118120300) decides that a borrowed -> on_duty status flip is the return of a loan by INFERENCE: same guard,
-- changed_at = returned_at, and the same actor. A manual flip by the same admin in the same transaction as an unrelated stamp matches too (the
-- "same actor, same instant" false attribution). The exact fix is an identity, the way roster_import_movements.status_audit_id (20261105120000) is.
--
-- WHAT THIS FILE DOES (one transaction, SET LOCAL lock_timeout = '2s' for the table lock of step 1):
--   1.  guard_movement_reports.return_status_audit_id bigint, UNIQUE, REFERENCES employees_status_audit(id) ON DELETE SET NULL. Set only when the
--       return itself flipped the guard borrowed -> on_duty; NULL for stamp-only returns, open loans and returns before this file (except the
--       history fill, step 5). UNIQUE is the index the statistics probe needs and keeps one flip from naming two loans.
--   2.  PROVENANCE GUARD (Codex P1-1): the INSERT policy checks only submitted_by and the table grants are table-level, so the column is guarded in
--       the database for EVERY role by guard_movement_reports_guard_return_audit_link(), BEFORE INSERT OR UPDATE OF return_status_audit_id, guard_id,
--       movement_type, SECURITY INVOKER (Fable P1: inside a DEFINER function current_user is the owner, which would make the session-role rule dead code;
--       invariant 17 "INVOKER guards use current_user"), search_path = public, pg_temp, EXECUTE service_role only (the 20261118120400 (d) pattern).
--         INSERT with a link                      -> 42501 (a report is never born linked), every role
--         UPDATE NULL -> value                    -> only when the loan is on_duty_borrowed / borrowed / returned and the audit row exists with
--                                                    employee_id = the loan's guard, borrowed -> on_duty, changed_at = returned_at and, for a
--                                                    session role, (changed_by IS NULL or changed_by = returned_by); else 42501. A read that sees
--                                                    nothing fails closed.
--         session roles (current_user authenticated / anon), Codex recheck P2-1: additionally ONLY in the same UPDATE that closes the loan
--                                                    (OLD.returned_at NULL, NEW.returned_at = transaction_timestamp()) and only for an audit row
--                                                    whose changed_at = transaction_timestamp() (Fable P2: not xmin, which a savepoint changes).
--                                                    A PostgREST UPDATE is one statement in its own transaction, so it cannot both flip the status
--                                                    and stamp: a late attach to a stamp-only return, or reuse of an older matching flip, is refused.
--         UPDATE value -> other value             -> 42501 (write-once)
--         UPDATE, link set and unchanged         -> guard_id or movement_type changing is refused 42501 (R1-B1: the link names THIS guard's flip, and the
--                                                    admin-tier UPDATE policy admits any column). review_status stays free: cancelling a returned loan is a flow.
--         UPDATE value -> NULL                   -> only for a non-session role and only when the audit row no longer exists (the FK's ON DELETE
--                                                    SET NULL action, which runs as the table owner after the parent row is gone); else 42501.
--       DEFINER code (the nightly job), service_role and this migration's history fill get the content checks but not the same-transaction rule.
--   3.  public.cron_run_results (#1998): the nightly job's own result, RLS on, no policies, no session grants, service_role only. NOT app_settings
--       (Fable P2: app_settings has an admin FOR ALL policy, so any admin could overwrite the result).
--   4.  gm_return_borrowed REPLACED (only branch (e)): the operation-specific capture (Codex recheck P2-2): the high-water mark of the guard's audit ids is
--       read under the guard lock right before the employees UPDATE; the rows of this guard above it are exactly what THIS update wrote; exactly one
--       row, borrowed -> on_duty, or the whole restore rolls back (55000). The link is stored with returned_at / returned_by. Branch (f) (stamp only)
--       leaves it NULL. SECURITY INVOKER: RLS lets an active admin-tier caller read employees_status_audit; pgTAP proves it as a real authenticated admin.
--   5.  cron_return_due_borrowed REPLACED (DEFINER): the restored branch takes the same capture (mark reset per guard) and stores the link on the one
--       due loan; stamp-only branches leave it NULL; a missing flip raises inside the per-guard block (counted, loan left for tomorrow, O25). The
--       nightly stamp leaves returned_by NULL and a run under a session that carries a JWT subject records that subject as changed_by (Fable P3), so
--       the actor rule of the guard judges SESSION roles only; the job validates its own capture (exactly one new borrowed -> on_duty row of this guard). #1998: after the loop, ALWAYS, the run result is upserted into
--       cron_run_results in its own sub-block that never raises (run_started_at = now(), run_finished_at = clock_timestamp()); it does not touch
--       admin_notifications, so a failure that also breaks the notices is still seen.
--   6.  The history fill (Codex P2-3): every returned loan with a NULL link is paired with the audit rows matching today's inference (guard, borrowed ->
--       on_duty, changed_at = returned_at, changed_by NULL or = returned_by) that no loan has claimed. A pair is linked ONLY when the loan has exactly
--       one candidate AND that audit row has exactly one candidate loan (decided in a CTE before the UPDATE, so one audit id is never assigned twice).
--       Ambiguous loans and ambiguous audit rows stay unlinked; the NOTICE prints linked / ambiguous-loan / ambiguous-audit. Rerunnable: a second run
--       links nothing new. The guard trigger accepts it (it validates the same conditions). The UPDATE also writes one guard_movement_audit
--       'update' row per linked loan (changed_fields = return_status_audit_id): it moves no review_status, so it never becomes an "applying entry".
--   7.  Catalog postconditions: the effect, not the ledger.
--
-- APPLY (owner go for THIS migration, in chat; M1 BEFORE M2, and before the app code of the PR): dry run first inside begin; ... rollback;
-- (execute_sql), expect the NOTICE with the three fill counts; then ONE apply_migration. Effect checks (never the ledger): the column, its FK
-- (confdeltype 'n') and UNIQUE in pg_constraint; md5(pg_get_functiondef) of gm_return_borrowed and cron_return_due_borrowed; proconfig of both
-- ({search_path=public, pg_temp, lock_timeout=5s} / {search_path=public, pg_temp}); has_function_privilege for authenticated / service_role / anon on
-- both and on the trigger function (service_role only); the trigger exists and its function is NOT prosecdef; cron_run_results has RLS on, no policy,
-- and no anon / authenticated privilege. M1 alone is safe with the old app: the old statistics body ignores the column.
--
-- ROLLBACK: docs/runbooks/2026-11-25-loan-followups-rollback.sql (hand-run; restores the 20261118120100 / 20261122120000 function bodies, drops the
-- trigger and its function, cron_run_results, and only then the column; never CASCADE).
--
-- replay-ok: the history fill counts and links rows only when some exist (a from-zero replay finds none and prints zeros); the closing DO block
-- reads only pg_catalog entries this migration has just created or replaced.

-- ---------------------------------------------------------------------------------------------------------------------------------
-- 1. the column
-- ---------------------------------------------------------------------------------------------------------------------------------
-- bounded wait for the ACCESS EXCLUSIVE lock the ADD COLUMN takes (a long reader/writer fails the migration fast instead of queueing every other
-- statement behind it); SET LOCAL ends with the migration transaction (same pattern as 20261118120100).
SET LOCAL lock_timeout = '2s';
ALTER TABLE public.guard_movement_reports
  ADD COLUMN IF NOT EXISTS return_status_audit_id bigint
    CONSTRAINT guard_movement_reports_return_status_audit_id_key UNIQUE
    CONSTRAINT guard_movement_reports_return_status_audit_id_fkey REFERENCES public.employees_status_audit(id) ON DELETE SET NULL;

COMMENT ON COLUMN public.guard_movement_reports.return_status_audit_id IS
  'The employees_status_audit row (borrowed -> on_duty) written by the return that closed this loan (gm_return_borrowed or the nightly job). Set only when the return itself flipped the guard; NULL for stamp-only returns, open loans and returns before 20261125120000 (except the history fill). Write-once, guarded by guard_movement_reports_guard_return_audit_link(). ON DELETE SET NULL: deleting the history row unlinks, never deletes the loan.';


-- ---------------------------------------------------------------------------------------------------------------------------------
-- 2. the provenance guard
-- ---------------------------------------------------------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.guard_movement_reports_guard_return_audit_link()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_session boolean := current_user IN ('authenticated', 'anon');   -- INVOKER: the caller's role, not the function owner's (invariant 17)
  v_now     timestamptz := transaction_timestamp();                 -- = now(): the instant both legitimate writers stamp
BEGIN
  IF TG_OP = 'INSERT' THEN
    -- a report is never born linked: the link belongs to the return that closes the loan (the INSERT policy only checks submitted_by)
    IF NEW.return_status_audit_id IS NOT NULL THEN
      RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'return_status_audit_id may only be set by the return that closes the loan';
    END IF;
    RETURN NEW;
  END IF;

  IF NEW.return_status_audit_id IS NOT DISTINCT FROM OLD.return_status_audit_id THEN
    -- link set and unchanged: it names this loan's guard's flip, so re-pointing the loan at another guard or movement type would leave a link whose
    -- audit row belongs to someone else (R1-B1). review_status stays free (cancelling a returned loan is a documented flow).
    IF NEW.return_status_audit_id IS NOT NULL
       AND (NEW.guard_id IS DISTINCT FROM OLD.guard_id OR NEW.movement_type IS DISTINCT FROM OLD.movement_type) THEN
      RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'guard_id and movement_type of a linked loan are write-once';
    END IF;
    RETURN NEW;
  END IF;

  IF OLD.return_status_audit_id IS NOT NULL THEN
    -- value -> NULL: only the foreign key's ON DELETE SET NULL (it runs as the table owner, after the parent row is gone); a session role never clears
    IF NEW.return_status_audit_id IS NULL AND NOT v_session
       AND NOT EXISTS (SELECT 1 FROM public.employees_status_audit a WHERE a.id = OLD.return_status_audit_id) THEN
      RETURN NEW;
    END IF;
    -- value -> other value, or any other clearing: write-once
    RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'return_status_audit_id may only be set by the return that closes the loan';
  END IF;

  -- NULL -> value: the content checks (every role except a failing read, which fails closed)
  IF NOT COALESCE(
       NEW.movement_type = 'on_duty_borrowed' AND NEW.review_status = 'borrowed' AND NEW.returned_at IS NOT NULL
       AND EXISTS (SELECT 1 FROM public.employees_status_audit a
                    WHERE a.id = NEW.return_status_audit_id
                      AND a.employee_id = NEW.guard_id
                      AND a.old_status = 'borrowed' AND a.new_status = 'on_duty'
                      AND a.changed_at = NEW.returned_at
                      -- the actor rule judges a session role only: a privileged path (the nightly job, service_role, a migration) validates its own
                      -- capture, and the nightly job may run under a session that carries a JWT subject, which the audit trigger then records as changed_by
                      AND (NOT v_session OR a.changed_by IS NULL OR a.changed_by = NEW.returned_by)), false) THEN
    RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'return_status_audit_id may only be set by the return that closes the loan';
  END IF;

  -- a session role: only inside the very UPDATE that closes the loan, naming a flip of this same transaction
  IF v_session AND NOT COALESCE(
       OLD.returned_at IS NULL AND NEW.returned_at = v_now
       AND EXISTS (SELECT 1 FROM public.employees_status_audit a WHERE a.id = NEW.return_status_audit_id AND a.changed_at = v_now), false) THEN
    RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'return_status_audit_id may only be set by the return that closes the loan';
  END IF;
  RETURN NEW;
END
$$;

COMMENT ON FUNCTION public.guard_movement_reports_guard_return_audit_link() IS
  'Trigger guard (loan follow-ups M1, #1908): return_status_audit_id is never set on INSERT; it moves NULL -> value only for an on_duty_borrowed / borrowed / returned loan whose audit row is this guard''s borrowed -> on_duty flip at exactly returned_at (every role; for a session role also by NULL or returned_by), and for a session role (current_user authenticated / anon) only in the same UPDATE that closes the loan and for a flip of the same transaction (transaction_timestamp()); value -> other value is refused, guard_id and movement_type are write-once while linked, value -> NULL only for a non-session role when the audit row is gone (the foreign key''s ON DELETE SET NULL). 42501 otherwise. SECURITY INVOKER, branching on current_user (invariant 17); search_path = public, pg_temp.';

-- Trigger functions need no EXECUTE for callers; born-closed convention all the same.
REVOKE ALL ON FUNCTION public.guard_movement_reports_guard_return_audit_link() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.guard_movement_reports_guard_return_audit_link() TO service_role;

DROP TRIGGER IF EXISTS trg_guard_movement_reports_guard_return_audit_link ON public.guard_movement_reports;
CREATE TRIGGER trg_guard_movement_reports_guard_return_audit_link
  BEFORE INSERT OR UPDATE OF return_status_audit_id, guard_id, movement_type ON public.guard_movement_reports
  FOR EACH ROW EXECUTE FUNCTION public.guard_movement_reports_guard_return_audit_link();

-- ---------------------------------------------------------------------------------------------------------------------------------
-- 3. cron_run_results (#1998): the nightly job's own result, where Cron Health reads it
-- ---------------------------------------------------------------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.cron_run_results (
  job_name        text PRIMARY KEY,
  run_started_at  timestamptz NOT NULL,
  run_finished_at timestamptz NOT NULL,
  returned        int,
  skipped         int,
  errors          int NOT NULL,
  first_sqlstate  text,
  updated_at      timestamptz NOT NULL DEFAULT now()
);

COMMENT ON TABLE public.cron_run_results IS
  'The latest result of a cron job that reports its own outcome (job_name = the pg_cron job): returned / skipped / errors and the SQLSTATE of the first error (a 5-character code, never a message). Written by the job itself (SECURITY DEFINER), read by Cron Health through the service-role client. One row per job, overwritten each run. run_started_at is the start of the run''s transaction, so a result counts only for the pg_cron run whose window contains it.';

ALTER TABLE public.cron_run_results ENABLE ROW LEVEL SECURITY;
-- table-grant-ok: cron_run_results — written by the nightly job (SECURITY DEFINER) and read by Cron Health through the service-role client only; RLS on with no policy, so no session role is admitted (h27, h29).
REVOKE ALL ON TABLE public.cron_run_results FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.cron_run_results TO service_role;


-- ---------------------------------------------------------------------------------------------------------------------------------
-- 4. gm_return_borrowed: REPLACED (signature, SECURITY INVOKER, search_path, lock_timeout and ACL carried; only branch (e) changes)
-- ---------------------------------------------------------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.gm_return_borrowed(p_movement_id uuid, p_unassign_if_store_closed boolean DEFAULT false)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY INVOKER
SET search_path = public, pg_temp
SET lock_timeout = '5s'
AS $$
DECLARE
  v_actor      uuid;
  v_guard      uuid;
  v_cur_status text;
  v_cur_det    uuid;
  v_m          record;
  v_open       integer := 0;
  v_l          record;
  v_conf       jsonb;
  v_unassigned uuid;
  v_dest       uuid;
  v_rows       integer;
  v_hwm        bigint;
  v_n          integer;
  v_link       bigint;
  v_flip       boolean;
BEGIN
  -- ---- a. authorization (RLS judges the writes too; this is the explicit first line) ------------------------------------
  v_actor := auth.uid();
  IF v_actor IS NULL OR NOT COALESCE(public.is_active_user() AND public.is_admin_tier(), false) THEN
    RAISE EXCEPTION 'gm_return_borrowed: not authorized' USING ERRCODE = '42501';
  END IF;
  IF p_movement_id IS NULL THEN
    RAISE EXCEPTION 'gm_return_borrowed: p_movement_id is required' USING ERRCODE = '22023';
  END IF;

  -- ---- b. plain read of the guard id (no lock yet): the guard row must be locked BEFORE any loan, the order every writer uses --
  SELECT m.guard_id INTO v_guard FROM public.guard_movement_reports m WHERE m.id = p_movement_id;
  IF NOT FOUND OR v_guard IS NULL THEN
    RETURN jsonb_build_object('status', 'not_borrowed');   -- no such loan (3a raised P0002): nothing was written
  END IF;

  -- ---- c. locks: the guard, then the guard's open loans in id order, then the target loan ----------------------------------
  SELECT e.status, e.detachment_id INTO v_cur_status, v_cur_det FROM public.employees e WHERE e.id = v_guard FOR UPDATE;
  IF NOT FOUND THEN
    -- Missing guard OR an RLS refusal (a locking SELECT never says which): nothing was written.
    RAISE EXCEPTION 'gm_return_borrowed: the guard record was not found' USING ERRCODE = 'P0002';
  END IF;

  FOR v_l IN
    SELECT m.id
      FROM public.guard_movement_reports m
     WHERE m.guard_id = v_guard AND m.movement_type = 'on_duty_borrowed' AND m.review_status = 'borrowed' AND m.returned_at IS NULL
     ORDER BY m.id
       FOR UPDATE
  LOOP
    v_open := v_open + 1;
  END LOOP;

  SELECT m.guard_id, m.movement_type, m.review_status, m.returned_at, m.prior_status, m.prior_detachment_id, m.borrowed_to_detachment_id
    INTO v_m FROM public.guard_movement_reports m WHERE m.id = p_movement_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'gm_return_borrowed: the loan was not found' USING ERRCODE = 'P0002';
  END IF;

  -- ---- d. re-verified under the locks --------------------------------------------------------------------------------------
  IF v_m.guard_id IS DISTINCT FROM v_guard OR v_m.movement_type IS DISTINCT FROM 'on_duty_borrowed'
     OR v_m.review_status IS DISTINCT FROM 'borrowed' THEN
    RETURN jsonb_build_object('status', 'not_borrowed');
  END IF;
  IF v_m.returned_at IS NOT NULL THEN
    RETURN jsonb_build_object('status', 'already_returned', 'guard_id', v_guard);   -- the idempotent double click
  END IF;
  IF v_open >= 2 THEN
    RETURN jsonb_build_object('status', 'other_open_loan', 'open_loans', v_open);   -- nothing was written, no timestamp was read
  END IF;

  -- ---- e. the sole open loan, restorable (O20 (b) + (c)) -----------------------------------------------------------------------
  IF v_m.prior_status IS NOT NULL AND v_m.prior_status <> 'borrowed'
     AND v_cur_status = 'borrowed'
     AND v_cur_det IS NOT DISTINCT FROM COALESCE(v_m.borrowed_to_detachment_id, v_m.prior_detachment_id) THEN
    v_conf := public.gm_closed_store_conflict(v_cur_status, v_cur_det, 'on_duty', v_m.prior_detachment_id);
    IF v_conf IS NOT NULL THEN
      IF NOT COALESCE(p_unassign_if_store_closed, false) THEN
        RETURN jsonb_build_object('status', 'conflict', 'reason', 'store_closed') || v_conf;   -- nothing was written
      END IF;
      v_unassigned := (v_conf->>'detachment_id')::uuid;
    END IF;
    v_dest := CASE WHEN v_unassigned IS NOT NULL THEN NULL ELSE v_m.prior_detachment_id END;

    -- #1908: the exact link to the status-history row THIS update writes. The guard row is locked (c), so no other transaction can add an audit row of
    -- this guard: the high-water mark read now bounds exactly the rows the UPDATE below writes (earlier flips of this transaction are below it).
    SELECT coalesce(max(a.id), 0) INTO v_hwm FROM public.employees_status_audit a WHERE a.employee_id = v_guard;
    UPDATE public.employees e SET status = 'on_duty', detachment_id = v_dest WHERE e.id = v_guard;
    GET DIAGNOSTICS v_rows = ROW_COUNT;
    IF v_rows = 0 THEN
      RAISE EXCEPTION 'gm_return_borrowed: the guard record was not updated' USING ERRCODE = 'P0002';
    END IF;
    SELECT count(*)::integer, min(a.id), bool_and(a.old_status IS NOT DISTINCT FROM 'borrowed' AND a.new_status IS NOT DISTINCT FROM 'on_duty')
      INTO v_n, v_link, v_flip
      FROM public.employees_status_audit a WHERE a.employee_id = v_guard AND a.id > v_hwm;
    IF v_n IS DISTINCT FROM 1 OR v_flip IS NOT TRUE THEN
      -- fail closed: the restore is rolled back with everything else (no unlinked flip is ever left behind)
      RAISE EXCEPTION 'gm_return_borrowed: the status history row of the return was not found' USING ERRCODE = '55000';
    END IF;
    UPDATE public.guard_movement_reports m SET returned_at = now(), returned_by = v_actor, return_status_audit_id = v_link
     WHERE m.id = p_movement_id AND m.returned_at IS NULL;
    GET DIAGNOSTICS v_rows = ROW_COUNT;
    IF v_rows = 0 THEN
      RAISE EXCEPTION 'gm_return_borrowed: the loan was not updated' USING ERRCODE = 'P0002';   -- rolls the employee write back too
    END IF;

    RETURN jsonb_build_object('status', 'returned', 'guard_id', v_guard, 'restored_detachment_id', v_dest)
           || CASE WHEN v_unassigned IS NOT NULL THEN jsonb_build_object('store_closed_unassigned', v_unassigned) ELSE '{}'::jsonb END;
  END IF;

  -- ---- f. the sole open loan, NOT restorable: stamp only; the guard is left exactly as they are -----------------------------
  UPDATE public.guard_movement_reports m SET returned_at = now(), returned_by = v_actor
   WHERE m.id = p_movement_id AND m.returned_at IS NULL;
  GET DIAGNOSTICS v_rows = ROW_COUNT;
  IF v_rows = 0 THEN
    RAISE EXCEPTION 'gm_return_borrowed: the loan was not updated' USING ERRCODE = 'P0002';
  END IF;
  RETURN jsonb_build_object('status', 'stamped', 'guard_id', v_guard);
END
$$;

COMMENT ON FUNCTION public.gm_return_borrowed(uuid, boolean) IS
  'Atomic manual Return now (#1778 3a, replaced in PR 4b B): actor gate (42501); locks the guard employees row, then the guard''s open loans ORDER BY id, then the loan. Two or more open loans -> other_open_loan (+open_loans), nothing written. The sole open loan: restorable (prior_status not NULL / borrowed AND the guard is in the loan''s state) -> asks gm_closed_store_conflict, writes status on_duty + store (NULL when p_unassign_if_store_closed was honored) and returned_at/returned_by together -> returned; otherwise stamps returned_at/returned_by only, the guard untouched -> stamped. Also already_returned / not_borrowed / conflict store_closed. SECURITY INVOKER (RLS decides who may write), lock_timeout 5s. #1908 (20261125120000): a restoring return also stores the id of the borrowed -> on_duty status-history row it wrote (return_status_audit_id), read between a high-water mark taken under the guard lock and the stamp; not exactly one such row = 55000, nothing written. A stamp-only return leaves the link NULL.';

REVOKE ALL ON FUNCTION public.gm_return_borrowed(uuid, boolean) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.gm_return_borrowed(uuid, boolean) TO authenticated, service_role;

-- ---------------------------------------------------------------------------------------------------------------------------------
-- 5. cron_return_due_borrowed: REPLACED (SECURITY DEFINER, search_path = public, pg_temp and ACL carried; restored branch + run result)
-- ---------------------------------------------------------------------------------------------------------------------------------
-- admin-tier-ok: cron_return_due_borrowed — the literal 'admin' in the body is the notification_registry SOURCE value (r.source = 'admin'), not a caller role; the function is a service_role-only nightly job that checks no caller role (unchanged from 20261122120000).
CREATE OR REPLACE FUNCTION public.cron_return_due_borrowed()
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_today     date := (now() at time zone 'Asia/Manila')::date;
  v_count     int := 0;
  v_skipped   int := 0;
  v_errors    int := 0;
  v_first_state text;
  v_notice_on boolean;
  g           record;
  l           record;
  v_cur_status text;
  v_cur_det    uuid;
  v_open       int;
  v_ids        uuid[];
  v_due_ids    uuid[];
  v_pstatus    text;
  v_prior      uuid;
  v_to         uuid;
  v_conf       jsonb;
  v_reason     text;
  v_blk        int;
  v_rows       int;
  v_enabled    boolean;
  v_code       text;
  v_hwm        bigint;
  v_n          int;
  v_link       bigint;
  v_flip       boolean;
BEGIN
  FOR g IN
    SELECT DISTINCT guard_id
      FROM public.guard_movement_reports
     WHERE movement_type = 'on_duty_borrowed'
       AND review_status = 'borrowed'
       AND returned_at IS NULL
       AND expected_return IS NOT NULL
       AND expected_return < v_today
     ORDER BY guard_id
  LOOP
    v_blk := 0;
    v_link := NULL;   -- per guard: guard 1's link never reaches guard 2 (#1908)
    BEGIN
      -- the guard first; a row held by another transaction (or gone) skips this guard as a whole
      SELECT e.status, e.detachment_id INTO v_cur_status, v_cur_det FROM public.employees e WHERE e.id = g.guard_id FOR NO KEY UPDATE SKIP LOCKED;
      IF NOT FOUND THEN
        v_skipped := v_skipped + 1;
        CONTINUE;
      END IF;

      -- every open loan of the guard, counted under the guard lock, then locked in id order; a busy loan skips the guard
      SELECT count(*)::int INTO v_open
        FROM public.guard_movement_reports x
       WHERE x.guard_id = g.guard_id AND x.movement_type = 'on_duty_borrowed' AND x.review_status = 'borrowed' AND x.returned_at IS NULL;
      v_ids := ARRAY[]::uuid[];
      v_due_ids := ARRAY[]::uuid[];
      FOR l IN
        SELECT m.id, m.expected_return, m.prior_status, m.prior_detachment_id, m.borrowed_to_detachment_id
          FROM public.guard_movement_reports m
         WHERE m.guard_id = g.guard_id AND m.movement_type = 'on_duty_borrowed' AND m.review_status = 'borrowed' AND m.returned_at IS NULL
         ORDER BY m.id
           FOR NO KEY UPDATE SKIP LOCKED
      LOOP
        v_ids := v_ids || l.id;
        IF l.expected_return IS NOT NULL AND l.expected_return < v_today THEN
          v_due_ids := v_due_ids || l.id;
        END IF;
        v_pstatus := l.prior_status;
        v_prior := l.prior_detachment_id;
        v_to := l.borrowed_to_detachment_id;
      END LOOP;
      IF cardinality(v_ids) < v_open THEN
        v_skipped := v_skipped + 1;
        CONTINUE;
      END IF;
      IF cardinality(v_due_ids) = 0 THEN
        CONTINUE;   -- nothing is due any more (returned or changed since the scan)
      END IF;

      -- the one return rule: restorable only for the sole open loan, with a provable home and the guard in the loan's state
      IF cardinality(v_ids) = 1
         AND v_pstatus IS NOT NULL AND v_pstatus <> 'borrowed'
         AND v_cur_status = 'borrowed'
         AND v_cur_det IS NOT DISTINCT FROM COALESCE(v_to, v_prior) THEN
        v_conf := public.gm_closed_store_conflict(v_cur_status, v_cur_det, 'on_duty', v_prior);
        IF v_conf IS NULL THEN
          -- #1908: the exact link to the status-history row THIS update writes. The guard row is locked above (FOR NO KEY UPDATE), so no other
          -- transaction can add an audit row of this guard: the high-water mark read now bounds exactly the row the UPDATE below writes.
          SELECT coalesce(max(a.id), 0) INTO v_hwm FROM public.employees_status_audit a WHERE a.employee_id = g.guard_id;
          UPDATE public.employees e SET status = 'on_duty', detachment_id = v_prior WHERE e.id = g.guard_id;
          GET DIAGNOSTICS v_rows = ROW_COUNT;
          IF v_rows = 0 THEN
            RAISE EXCEPTION 'cron_return_due_borrowed: the guard record was not updated' USING ERRCODE = 'P0002';
          END IF;
          SELECT count(*)::int, min(a.id), bool_and(a.old_status IS NOT DISTINCT FROM 'borrowed' AND a.new_status IS NOT DISTINCT FROM 'on_duty')
            INTO v_n, v_link, v_flip
            FROM public.employees_status_audit a WHERE a.employee_id = g.guard_id AND a.id > v_hwm;
          IF v_n IS DISTINCT FROM 1 OR v_flip IS NOT TRUE THEN
            -- counted as this guard's error by the block below: its restore and stamp roll back, the loan stays due for tomorrow
            RAISE EXCEPTION 'cron_return_due_borrowed: the status history row of the return was not found' USING ERRCODE = '55000';
          END IF;
          v_reason := NULL;            -- restored: no notice
        ELSE
          v_reason := 'not_moved';     -- the home store has closed: loan closed, guard left where they are
        END IF;
      ELSIF cardinality(v_ids) >= 2 THEN
        v_reason := 'several_loans';
      ELSE
        v_reason := 'not_moved';
      END IF;

      UPDATE public.guard_movement_reports m SET returned_at = now(), return_status_audit_id = v_link WHERE m.id = ANY (v_due_ids) AND m.returned_at IS NULL;
      GET DIAGNOSTICS v_rows = ROW_COUNT;
      IF v_rows <> cardinality(v_due_ids) THEN
        RAISE EXCEPTION 'cron_return_due_borrowed: a loan was not updated' USING ERRCODE = 'P0002';
      END IF;
      v_blk := v_rows;

      IF v_reason IS NOT NULL THEN
        SELECT r.enabled INTO v_enabled FROM public.notification_registry r WHERE r.source = 'admin' AND r.key = 'deployment.loan_return_check';
        IF v_enabled IS TRUE THEN
          SELECT e.guard_code INTO v_code FROM public.employees e WHERE e.id = g.guard_id;
          INSERT INTO public.admin_notifications (type, priority, title, body, resource_type, resource_id, status, payload)
          VALUES ('deployment.loan_return_check', 'medium',
                  CASE v_reason WHEN 'several_loans' THEN 'Borrowed guard has several loans: check placement'
                                ELSE 'Borrowed guard was not moved back: check placement' END,
                  CASE v_reason WHEN 'several_loans' THEN 'A guard with more than one open loan had a due loan closed overnight. The guard was not moved. Open Borrowed Guards (Returned) and check where the guard is posted.'
                                ELSE 'A due loan was closed overnight but the guard was left where they are. Open Borrowed Guards (Returned) and check where the guard is posted.' END,
                  'employees', g.guard_id, 'unread',
                  jsonb_build_object('guard_id', g.guard_id, 'guard_code', v_code, 'reason', v_reason, 'loans_closed', v_blk));
        END IF;
      END IF;
    EXCEPTION WHEN OTHERS THEN
      -- this guard only: its stamp, restore, audit row and notice are rolled back together; the loans stay due for tomorrow
      v_blk := 0;
      RAISE WARNING 'cron_return_due_borrowed: a guard was skipped after an error (guard id %)', g.guard_id;
      -- count it, and keep the SQLSTATE of the FIRST failure only (a 5-character code, never the message: h14)
      IF v_errors = 0 THEN v_first_state := SQLSTATE; END IF;
      v_errors := v_errors + 1;
    END;
    v_count := v_count + v_blk;
  END LOOP;

  IF v_skipped > 0 THEN
    RAISE LOG 'cron_return_due_borrowed: % guard(s) skipped because a row was locked', v_skipped;
  END IF;

  -- The run's own result (#1998), written ALWAYS (errors or not) where Cron Health reads it, in its own sub-block that never raises: the notice
  -- below goes through admin_notifications, so a cause that breaks BOTH the returns and the notices must still leave a trace that does not.
  -- run_started_at = now() is the start of this pg_cron transaction (the run's own window), run_finished_at the clock now.
  BEGIN
    INSERT INTO public.cron_run_results (job_name, run_started_at, run_finished_at, returned, skipped, errors, first_sqlstate, updated_at)
    VALUES ('borrowed-auto-return', now(), clock_timestamp(), v_count, v_skipped, v_errors, v_first_state, now())
    ON CONFLICT (job_name) DO UPDATE
      SET run_started_at = EXCLUDED.run_started_at, run_finished_at = EXCLUDED.run_finished_at, returned = EXCLUDED.returned,
          skipped = EXCLUDED.skipped, errors = EXCLUDED.errors, first_sqlstate = EXCLUDED.first_sqlstate, updated_at = EXCLUDED.updated_at;
  EXCEPTION WHEN OTHERS THEN
    RAISE WARNING 'cron_return_due_borrowed: the run result could not be written';
  END;

  -- Visibility of a systematic failure (#1923): per-guard isolation (O25) keeps the successful returns, so a cause that hits every guard
  -- of one kind would otherwise leave the job green with a lower count. Logged once, constant text, then ONE admin notice. The notice has
  -- its own sub-block: if it cannot be written that is a WARNING only. Never raise an error here: it would roll back the returns above.
  IF v_errors > 0 THEN
    RAISE WARNING 'cron_return_due_borrowed: % guard(s) failed and were left for tomorrow (first SQLSTATE %)', v_errors, v_first_state;
    BEGIN
      SELECT r.enabled INTO v_notice_on FROM public.notification_registry r WHERE r.source = 'admin' AND r.key = 'deployment.loan_return_errors';
      IF v_notice_on IS TRUE THEN
        INSERT INTO public.admin_notifications (type, priority, title, body, resource_type, resource_id, status, payload)
        VALUES ('deployment.loan_return_errors', 'high',
                'The nightly borrowed-guard return had errors',
                'The nightly job that sends borrowed guards back could not process some guards and left their loans open for tomorrow. If this repeats, ask engineering to check the database log for the job borrowed-auto-return.',
                'cron', NULL, 'unread',
                jsonb_build_object('errors', v_errors, 'returned', v_count, 'skipped', v_skipped, 'first_sqlstate', v_first_state));
      END IF;
    EXCEPTION WHEN OTHERS THEN
      RAISE WARNING 'cron_return_due_borrowed: the error notice could not be written';
    END;
  END IF;

  RETURN v_count;
END;
$function$;

COMMENT ON FUNCTION public.cron_return_due_borrowed() IS
  'Nightly auto-return (PR 4b C): per guard, ORDER BY guard_id, in its own exception block; employee then open loans FOR NO KEY UPDATE SKIP LOCKED (a busy guard is skipped). The guard''s ONLY open loan, restorable (prior_status not NULL / borrowed, guard in the loan''s state) and not onto a closed store -> guard back on duty at the prior store, no notice. Otherwise the DUE loans are stamped only, the guard untouched, and one admin_notifications row (deployment.loan_return_check: several_loans / not_moved) per guard. Returns the number of loans stamped. A guard whose block fails is skipped (WARNING); the failures are counted, logged once, and one admin_notifications row (deployment.loan_return_errors) is written in its own sub-block (#1923). #1908 (20261125120000): the restored branch also stores the id of the status-history row it wrote (return_status_audit_id; none or several = 55000, that guard rolls back as an error); stamp-only branches leave it NULL. #1998: every run, errors or not, upserts its result (returned, skipped, errors, first SQLSTATE, start and finish) into cron_run_results in a sub-block that never raises.';

-- Callers reach this only via pg_cron (definer context): EXECUTE service_role only (re-asserted, h28).
REVOKE ALL ON FUNCTION public.cron_return_due_borrowed() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.cron_return_due_borrowed() TO service_role;

-- ---------------------------------------------------------------------------------------------------------------------------------
-- 6. the history fill: link every returned loan with exactly one candidate flip that has exactly one candidate loan
-- ---------------------------------------------------------------------------------------------------------------------------------
-- Scope (R3-F1, R4-F2): only loans still in review_status 'borrowed' when this fill runs are linked, like the link guard's NULL -> value check.
-- A loan whose return restored the guard (Return now, or the nightly job: changed_by NULL) and that was cancelled BEFORE this file ran is
-- deliberately NOT linked (one cancelled after it is linked here, and the link survives the cancel). From this file on, linking is write-once at
-- return time. On a database holding such loans, the step 5(b) difference set of 20261125120100 holds their return flips and its dry-run NOTICE
-- count equals their number. Production had 1 loan and 0 such rows when checked on 2026-11-14, so its difference set was empty, as observed
-- at apply time on 2026-11-13. Applied after the R1 review fixes: on 2026-11-14 the live md5(prosrc) of the guard function (5e42a01d...),
-- gm_return_borrowed (fa0d00ac...) and cron_return_due_borrowed (48054993...) equalled this file's bodies, and the live trigger was
-- BEFORE INSERT OR UPDATE OF return_status_audit_id, guard_id, movement_type (R4-F3).
DO $fill$
DECLARE
  v_linked        int;
  v_amb_loans     int;
  v_amb_audits    int;
BEGIN
  WITH cand AS (
    SELECT l.id AS loan_id, a.id AS audit_id
      FROM public.guard_movement_reports l
      JOIN public.employees_status_audit a
        ON a.employee_id = l.guard_id AND a.old_status = 'borrowed' AND a.new_status = 'on_duty'
       AND a.changed_at = l.returned_at AND (a.changed_by IS NULL OR a.changed_by = l.returned_by)
     WHERE l.movement_type = 'on_duty_borrowed' AND l.review_status = 'borrowed'
       AND l.returned_at IS NOT NULL AND l.return_status_audit_id IS NULL
       AND NOT EXISTS (SELECT 1 FROM public.guard_movement_reports x WHERE x.return_status_audit_id = a.id)
  ), per_loan AS (
    SELECT loan_id, count(*) AS n FROM cand GROUP BY loan_id
  ), per_audit AS (
    SELECT audit_id, count(*) AS n FROM cand GROUP BY audit_id
  ), pairs AS (
    SELECT c.loan_id, c.audit_id
      FROM cand c
      JOIN per_loan pl ON pl.loan_id = c.loan_id
      JOIN per_audit pa ON pa.audit_id = c.audit_id
     WHERE pl.n = 1 AND pa.n = 1
  ), upd AS (
    UPDATE public.guard_movement_reports l
       SET return_status_audit_id = p.audit_id
      FROM pairs p
     WHERE l.id = p.loan_id
    RETURNING l.id
  )
  SELECT (SELECT count(*) FROM upd),
         (SELECT count(*) FROM per_loan WHERE n > 1),
         (SELECT count(*) FROM per_audit WHERE n > 1)
    INTO v_linked, v_amb_loans, v_amb_audits;
  RAISE NOTICE 'loan_return_status_audit_link: linked % loan(s); left unlinked: % ambiguous loan(s), % ambiguous history row(s)', v_linked, v_amb_loans, v_amb_audits;
END
$fill$;

-- ============================================================================================================
-- 7. postconditions: the effect, not the ledger
-- ============================================================================================================
DO $verify_loan_return_link$
DECLARE
  problems text[] := ARRAY[]::text[];
  v_gm     constant regprocedure := 'public.gm_return_borrowed(uuid, boolean)'::regprocedure;
  v_cron   constant regprocedure := 'public.cron_return_due_borrowed()'::regprocedure;
  v_guard  constant regprocedure := 'public.guard_movement_reports_guard_return_audit_link()'::regprocedure;
  v_fn     regprocedure;
BEGIN
  -- column + FK (ON DELETE SET NULL) + UNIQUE
  IF NOT EXISTS (SELECT 1 FROM pg_attribute a
                  WHERE a.attrelid = 'public.guard_movement_reports'::regclass AND a.attname = 'return_status_audit_id' AND NOT a.attisdropped
                    AND a.atttypid = 'bigint'::regtype AND NOT a.attnotnull AND NOT a.atthasdef) THEN
    problems := problems || 'guard_movement_reports.return_status_audit_id is not a nullable bigint without a default'::text;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint c, pg_attribute a
                  WHERE c.conrelid = 'public.guard_movement_reports'::regclass AND c.contype = 'f' AND c.confdeltype = 'n'
                    AND c.confrelid = 'public.employees_status_audit'::regclass
                    AND a.attrelid = c.conrelid AND a.attname = 'return_status_audit_id' AND c.conkey = ARRAY[a.attnum]::int2[]) THEN
    problems := problems || 'return_status_audit_id has no foreign key to employees_status_audit ON DELETE SET NULL'::text;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint c, pg_attribute a
                  WHERE c.conrelid = 'public.guard_movement_reports'::regclass AND c.contype = 'u'
                    AND a.attrelid = c.conrelid AND a.attname = 'return_status_audit_id' AND c.conkey = ARRAY[a.attnum]::int2[]) THEN
    problems := problems || 'return_status_audit_id has no UNIQUE constraint'::text;
  END IF;

  -- the guard: INVOKER, pinned path, service_role only, wired as a BEFORE INSERT OR UPDATE OF trigger
  IF NOT EXISTS (SELECT 1 FROM pg_proc p WHERE p.oid = v_guard AND NOT p.prosecdef AND p.proconfig = ARRAY['search_path=public, pg_temp']) THEN
    problems := problems || 'the link guard is not SECURITY INVOKER with exactly search_path=public, pg_temp'::text;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_trigger t
                  WHERE t.tgrelid = 'public.guard_movement_reports'::regclass AND t.tgname = 'trg_guard_movement_reports_guard_return_audit_link'
                    AND t.tgfoid = v_guard AND NOT t.tgisinternal AND t.tgenabled = 'O'
                    AND pg_get_triggerdef(t.oid) LIKE '%BEFORE INSERT OR UPDATE OF return_status_audit_id, guard_id, movement_type ON public.guard_movement_reports FOR EACH ROW%') THEN
    problems := problems || 'the link guard trigger is missing or not BEFORE INSERT OR UPDATE OF return_status_audit_id, guard_id, movement_type'::text;
  END IF;

  -- both replaced functions: settings and ACL as before, the link write present
  IF NOT EXISTS (SELECT 1 FROM pg_proc p WHERE p.oid = v_gm AND NOT p.prosecdef AND p.provolatile = 'v'
                    AND p.proconfig @> ARRAY['search_path=public, pg_temp', 'lock_timeout=5s'] AND cardinality(p.proconfig) = 2) THEN
    problems := problems || 'gm_return_borrowed is not SECURITY INVOKER VOLATILE with exactly search_path=public, pg_temp and lock_timeout=5s'::text;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_proc p WHERE p.oid = v_cron AND p.prosecdef AND p.proconfig = ARRAY['search_path=public, pg_temp']) THEN
    problems := problems || 'cron_return_due_borrowed is not SECURITY DEFINER with exactly search_path=public, pg_temp'::text;
  END IF;
  IF NOT has_function_privilege('authenticated', v_gm, 'EXECUTE') OR NOT has_function_privilege('service_role', v_gm, 'EXECUTE')
     OR has_function_privilege('anon', v_gm, 'EXECUTE')
     OR EXISTS (SELECT 1 FROM pg_proc p, aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) x WHERE p.oid = v_gm AND x.grantee = 0) THEN
    problems := problems || 'gm_return_borrowed is not EXECUTE-able by authenticated + service_role only'::text;
  END IF;
  FOREACH v_fn IN ARRAY ARRAY[v_cron, v_guard] LOOP
    IF NOT has_function_privilege('service_role', v_fn, 'EXECUTE')
       OR has_function_privilege('anon', v_fn, 'EXECUTE') OR has_function_privilege('authenticated', v_fn, 'EXECUTE')
       OR EXISTS (SELECT 1 FROM pg_proc p, aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) x WHERE p.oid = v_fn AND x.grantee = 0) THEN
      problems := problems || (v_fn::text || ' is not EXECUTE-able by service_role only')::text;
    END IF;
  END LOOP;
  IF (SELECT count(*) FROM pg_proc WHERE proname IN ('gm_return_borrowed', 'cron_return_due_borrowed') AND pronamespace = 'public'::regnamespace) <> 2 THEN
    problems := problems || 'gm_return_borrowed or cron_return_due_borrowed has more than one overload'::text;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_proc p WHERE p.oid = v_gm AND p.prosrc LIKE '%return_status_audit_id = v_link%' AND p.prosrc LIKE '%returned_by = v_actor%')
     OR NOT EXISTS (SELECT 1 FROM pg_proc p WHERE p.oid = v_cron AND p.prosrc LIKE '%return_status_audit_id = v_link%'
                       AND p.prosrc LIKE '%cron_run_results%' AND p.prosrc LIKE '%deployment.loan_return_errors%') THEN
    problems := problems || 'a replaced function body does not carry the link write / the run result / the error notice'::text;
  END IF;

  -- cron_run_results: RLS on, no policy, no session privilege, service_role holds the DML verbs
  IF NOT EXISTS (SELECT 1 FROM pg_class c WHERE c.oid = 'public.cron_run_results'::regclass AND c.relrowsecurity)
     OR EXISTS (SELECT 1 FROM pg_policy WHERE polrelid = 'public.cron_run_results'::regclass) THEN
    problems := problems || 'cron_run_results does not have RLS on with no policy'::text;
  END IF;
  IF has_table_privilege('anon', 'public.cron_run_results', 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
     OR has_table_privilege('authenticated', 'public.cron_run_results', 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
     OR NOT (has_table_privilege('service_role', 'public.cron_run_results', 'SELECT')
             AND has_table_privilege('service_role', 'public.cron_run_results', 'INSERT')
             AND has_table_privilege('service_role', 'public.cron_run_results', 'UPDATE'))
     OR EXISTS (SELECT 1 FROM pg_class c, aclexplode(coalesce(c.relacl, acldefault('r', c.relowner))) x WHERE c.oid = 'public.cron_run_results'::regclass AND x.grantee = 0) THEN
    problems := problems || 'cron_run_results is reachable by a session role or not by service_role'::text;
  END IF;

  IF array_length(problems, 1) > 0 THEN
    RAISE EXCEPTION 'loan_return_status_audit_link postcondition failed: %', array_to_string(problems, '; ');
  END IF;
END
$verify_loan_return_link$;
