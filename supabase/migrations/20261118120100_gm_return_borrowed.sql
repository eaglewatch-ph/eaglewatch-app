-- "Return now" follows ONE shared rule and records who pressed it (PR 4b, migration B of 4b): returned_by + a REPLACED gm_return_borrowed
-- + the new gm_cancel_loan_safely.
--
-- PURPOSE. 3a (#1778, 20261111210000) made the Borrowed Guards "Return now" one transaction, but it still (1) stamped only returned_at, so the
-- statistics could not tell WHO returned a loan and counted the guard's flip as an unfiled status change; (2) sent a guard back to ONE
-- loan's prior store without looking at the guard's OTHER loans (a newer sibling loan was silently overwritten); (3) answered
-- not_borrowed, writing nothing, when the guard was no longer 'borrowed', leaving the loan open on the Borrowed page for ever.
-- This migration adds the column, replaces the function with the ONE return rule the plan's decision O20 sets for the button and the
-- nightly job, and adds the database-side safe cancel of the NEWER loan of a two-loan chain (Task 12, Codex addendum F1).
--
-- 1. public.guard_movement_reports.returned_by uuid: NULLABLE, NO foreign key (like employees_status_audit.changed_by; deleting an account
--    must not turn a filed return into an unfiled one on recompute, O21), no default, NO backfill (returns pressed before this change
--    stay NULL and stay "unfiled" forever). Table grants and the `gmv: admin update` policy are table-level: nothing else changes.
--
-- 2. public.gm_return_borrowed(p_movement_id uuid, p_unassign_if_store_closed boolean DEFAULT false), REPLACED in place (CREATE OR REPLACE,
--    SAME signature as 3a: a (uuid) overload would make one-argument calls ambiguous). Steps, in order:
--      a. actor gate: auth.uid() IS NOT NULL AND is_active_user() AND is_admin_tier(), else 42501 (3a relied on the employees UPDATE policy
--         and answered P0002 to a supervisor; service_role has EXECUTE and is stopped here because it has no auth.uid());
--      b. p_movement_id NULL -> 22023; a plain read of the loan's guard_id (no row -> {"status":"not_borrowed"}; 3a raised P0002);
--      c. lock the guard's employees row FOR UPDATE (P0002 when missing / RLS-hidden), THEN the guard's open loans (on_duty_borrowed,
--         review_status borrowed, returned_at NULL) ORDER BY id FOR UPDATE, THEN the target loan row FOR UPDATE (P0002 when it vanished);
--      d. the target is not a borrowed on_duty_borrowed loan -> not_borrowed; returned_at set -> already_returned (checked before
--         anything about the guard: the idempotent double click); the guard has two or more open loans -> other_open_loan with
--         open_loans (the count including this one), NOTHING written, no timestamp read;
--      e. the sole open loan. RESTORABLE (O20 (b)+(c)) when prior_status is not NULL and not 'borrowed' AND the employee row is in the
--         loan's state (status 'borrowed' and detachment = COALESCE(borrowed_to_detachment_id, prior_detachment_id)): ask
--         gm_closed_store_conflict(cur_status, cur_det, 'on_duty', prior_detachment_id) (3a's call; its FOR SHARE store lock comes
--         after the employee and loan locks). A conflict with the flag false returns 3a's {status:'conflict', reason:'store_closed', ...}
--         with nothing written; with the flag true the guard is restored with detachment NULL and store_closed_unassigned is added.
--         Then UPDATE employees (status on_duty, detachment), then the loan (returned_at = now(), returned_by = auth.uid()); a zero-row
--         UPDATE raises P0002 and rolls the other write back -> {"status":"returned","guard_id":..,"restored_detachment_id":..};
--      f. NOT restorable (prior_status NULL or 'borrowed', or the employee is not in the loan's state: resigned, on leave, moved by an
--         Assignment Order, back on duty by the old two-step Return now) -> STAMP ONLY: returned_at = now(), returned_by = auth.uid(),
--         the employee row untouched, the closed-store helper not called (nobody is moved) -> {"status":"stamped","guard_id":..}. The
--         application tells the admin the guard was not moved (O24).
--    returned_at = now() (NOT clock_timestamp()) is deliberate: the status-audit trigger's changed_at DEFAULT is now(), and the statistics
--    classify a return as filed only when audit.changed_at = loan.returned_at and audit.changed_by = loan.returned_by.
--    Every RAISE carries an explicit non-P0001 ERRCODE (pinned by supabase/tests/gm_return_borrowed.test.sql), so a P0001 can only be a bug.
--    Settings and ACL are 3a's, carried (h33, h28): SECURITY INVOKER, search_path = public, pg_temp, lock_timeout = 5s,
--    REVOKE ALL FROM PUBLIC, anon; GRANT EXECUTE TO authenticated, service_role (the live ACL; the plan's "authenticated only" yields to it).
--
--    CHANGED vs 3a (PR 4b decision B8 / owner decision O20), for the reviewer:
--      * a sole open loan whose guard is not in the loan's state answered not_borrowed (nothing written) and now answers STAMPED (the loan
--        is closed, the guard stays exactly where they are; the guard is never revived, as before);
--      * two or more open loans answer other_open_loan (new); 3a restored the guard over a newer sibling;
--      * a supervisor / guard-role caller gets 42501 from the gate (3a: P0002 at the row lock); an unknown loan id answers not_borrowed
--        (3a: P0002); replies carry guard_id; `returned` carries restored_detachment_id; returned_by is written.
--    Unchanged: the closed-store conflict reply, the flag, already_returned first, the lock order, the settings and the ACL.
--
-- 3. public.gm_cancel_loan_safely(p jsonb) RETURNS jsonb, NEW. The one-click "Cancel this loan" of the two-loans notice must cancel only the
--    NEWER loan of a chain Home->A (older), A->B (newer, filed while borrowed, so its snapshot is prior_status 'borrowed', prior store A),
--    because that cancel puts the guard exactly in the older loan's state, which then returns normally. A rule checked only by the server
--    action goes stale between its read and the cancel (the nightly job may have stamped the older loan meanwhile and the guard is still
--    borrowed at B, so gm_commit_transition's expected-state compare would pass and put the guard at A with no open loan). So the rule is
--    re-checked HERE, under the guard's locks, in the cancel's own transaction. With X = the loan being cancelled and Y = the other one:
--      (a) the guard has EXACTLY two open loans, X and Y;           (b) X.applied_to_status and X.prior_status = 'borrowed';
--      (c) the guard shows X's state: status 'borrowed' and detachment = COALESCE(X.borrowed_to_detachment_id, X.prior_detachment_id);
--      (d) Y ends where X began: COALESCE(Y.borrowed_to_detachment_id, Y.prior_detachment_id) = X.prior_detachment_id;
--      (e) Y is restorable once alone: Y.prior_status is not NULL and not 'borrowed'.
--    ((b) and (e) are asymmetric, so both loans can never satisfy the rule at once; no extra "both" test is needed.)
--    PAYLOAD p is the plan buildCommitPlan / CommitPlan (lib/movements/status-transitions.ts) builds: { id (the loan), from, update,
--    employee, linked, audit } with employee = { id, status, detachment_id, expected_status, expected_detachment_id
--    [, unassign_if_store_closed] } and audit = { from_status, to_status, actor_id, actor_role, reason }. (Task 12 called the keys
--    to_status / from_status at the top level; in the real plan they are `from` and `audit.to_status` / `update.review_status`.)
--    STEPS: actor gate (42501); validate it is a cancel plan for a loan (22023): from = 'borrowed', audit.to_status AND update.review_status
--    = 'cancelled', an employee object with an id, no linked object; read X's guard (no row -> {"status":"not_safe"}); the plan's employee
--    id must be that guard (22023); lock the employee row FOR UPDATE (P0002), THEN the guard's open loans ORDER BY id FOR UPDATE (the
--    gm_return_borrowed order); evaluate (a)-(e) on exactly those locked rows, any failure -> {"status":"not_safe"}, nothing written;
--    require the employee patch to equal X's snapshot (status 'borrowed', detachment_id = X.prior_detachment_id) and to carry
--    expected_status = 'borrowed' and expected_detachment_id = X's destination (22023 otherwise: the RPC refuses a plan that would write
--    anything else); then RETURN public.gm_commit_transition(p) in the same transaction (its own employee / movement locks are
--    re-entrant). Every reply of gm_commit_transition (committed, conflict, 3a's store_closed conflict, with or without the admin's
--    confirm flag) passes through unchanged. The nightly job takes the employee FOR NO KEY UPDATE SKIP LOCKED, so it skips the guard while
--    this call holds the lock; a cron that committed first leaves Y stamped and step (a) answers not_safe.
--    SECURITY INVOKER (like gm_commit_transition): RLS still judges every write; the wrapper adds no privilege. SET search_path = public,
--    pg_temp, lock_timeout = '5s'; REVOKE ALL FROM PUBLIC, anon, authenticated, service_role; GRANT EXECUTE TO authenticated (h28).
--
-- LOCK ORDER (both functions): the guard's employees row, then the guard's open loans ORDER BY id, then (gm_return_borrowed) the target
-- loan [already held, as it is open] and (inside gm_closed_store_conflict) the store row FOR SHARE. gm_commit_transition's own order
-- (employee, then movement) is the same. The cancel and the return of one guard therefore serialize on the employee row; a wait longer
-- than lock_timeout (5 s) raises 55P03 with nothing written. Runtime interleavings are NOT proven by arms (owner decision O6); the order is
-- pinned by text assertions in the two pgTAP files.
--
-- DEPLOY (owner go, per the plan's "Deploy order" B). One file carries TWO functions and one column: apply it as ONE apply_migration after a
-- dry run in begin; ... rollback; Effect checks (never the ledger): information_schema.columns shows returned_by uuid nullable and
-- pg_constraint has no foreign key on it; md5(pg_get_functiondef) of both functions; proconfig of both; has_function_privilege:
-- gm_return_borrowed authenticated + service_role true, anon false; gm_cancel_loan_safely authenticated true, anon / service_role false;
-- no PUBLIC entry in either proacl. Apply BEFORE the application commit that calls the new reply shapes (old app code against the new
-- SQL: an old returnBorrowedMovement reads `returned` as before; a `stamped` / `other_open_loan` reply it does not know is an unknown
-- outcome there, nothing is lost, and the same press repeats safely). Merge in the same sitting.
--
-- ROLLBACK (revert the application commit FIRST; 3a's TypeScript calls gm_return_borrowed, so DO NOT drop it):
--   1. restore 3a's gm_return_borrowed body, settings, COMMENT and ACL verbatim:
--        sed -n '535,617p' supabase/migrations/20261111210000_gm_closed_store_conflict.sql      (CREATE OR REPLACE .. $$; COMMENT; REVOKE; GRANT)
--   2. DROP FUNCTION IF EXISTS public.gm_cancel_loan_safely(jsonb);
--   3. column drop, a SEPARATE named step, only if nothing reads or depends on it. FULL ORDER (E and D both depend on the column):
--        a. migration D: docs/runbooks/2026-11-18-return-now-filed-rollback.sql (D's compute reads returned_by);
--        b. migration E's step (d): DROP TRIGGER IF EXISTS trg_guard_movement_reports_guard_returned_by ON public.guard_movement_reports;
--           DROP FUNCTION IF EXISTS public.guard_movement_reports_guard_returned_by();   (20261118120400, ROLLBACK (d); the trigger is BEFORE
--           INSERT OR UPDATE OF returned_by, returned_at, so DROP COLUMN fails while it exists; NEVER answer that with CASCADE, which drops the
--           trigger silently and leaves its function orphaned);
--        c. then, and only then:
--        ALTER TABLE public.guard_movement_reports DROP COLUMN IF EXISTS returned_by;
--
-- replay-ok: the closing DO block reads only pg_catalog entries this migration has just created (the column, the functions, their
-- settings and grants); it names no production row and holds on a from-zero replay exactly as on production.

-- ---------------------------------------------------------------------------------------------------------------------------------
-- 1. the column
-- ---------------------------------------------------------------------------------------------------------------------------------
-- bounded wait for the ACCESS EXCLUSIVE lock this ADD COLUMN takes (a long reader/writer on the table fails the migration fast instead of queueing every
-- other statement behind it); SET LOCAL ends with the migration transaction (same pattern as migration E, 20261118120400).
SET LOCAL lock_timeout = '2s';
ALTER TABLE public.guard_movement_reports ADD COLUMN IF NOT EXISTS returned_by uuid;

COMMENT ON COLUMN public.guard_movement_reports.returned_by IS
  'Who returned the loan (auth.uid() of gm_return_borrowed). NULL for the nightly job and for returns before PR 4b. NO foreign key on purpose: deleting an account must not change how a past return is counted.';

-- ---------------------------------------------------------------------------------------------------------------------------------
-- 2. gm_return_borrowed: REPLACED (same signature as 3a)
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

    UPDATE public.employees e SET status = 'on_duty', detachment_id = v_dest WHERE e.id = v_guard;
    GET DIAGNOSTICS v_rows = ROW_COUNT;
    IF v_rows = 0 THEN
      RAISE EXCEPTION 'gm_return_borrowed: the guard record was not updated' USING ERRCODE = 'P0002';
    END IF;
    UPDATE public.guard_movement_reports m SET returned_at = now(), returned_by = v_actor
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
  'Atomic manual Return now (#1778 3a, replaced in PR 4b B): actor gate (42501); locks the guard employees row, then the guard''s open loans ORDER BY id, then the loan. Two or more open loans -> other_open_loan (+open_loans), nothing written. The sole open loan: restorable (prior_status not NULL / borrowed AND the guard is in the loan''s state) -> asks gm_closed_store_conflict, writes status on_duty + store (NULL when p_unassign_if_store_closed was honored) and returned_at/returned_by together -> returned; otherwise stamps returned_at/returned_by only, the guard untouched -> stamped. Also already_returned / not_borrowed / conflict store_closed. SECURITY INVOKER (RLS decides who may write), lock_timeout 5s.';

REVOKE ALL ON FUNCTION public.gm_return_borrowed(uuid, boolean) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.gm_return_borrowed(uuid, boolean) TO authenticated, service_role;

-- ---------------------------------------------------------------------------------------------------------------------------------
-- 3. gm_cancel_loan_safely: the safe cancel of the newer loan of a two-loan chain, checked under the guard's locks (NEW)
-- ---------------------------------------------------------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.gm_cancel_loan_safely(p jsonb)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY INVOKER
SET search_path = public, pg_temp
SET lock_timeout = '5s'
AS $$
DECLARE
  v_actor    uuid;
  v_id       uuid;
  v_emp      jsonb;
  v_guard    uuid;
  v_cur_status text;
  v_cur_det    uuid;
  v_l        record;
  v_open     integer := 0;
  v_x        record;
  v_y        record;
  v_have_x   boolean := false;
  v_x_dest   uuid;
BEGIN
  -- ---- 1. authorization, then the shape of the plan (22023, before any write) ----------------------------------------------
  v_actor := auth.uid();
  IF v_actor IS NULL OR NOT COALESCE(public.is_active_user() AND public.is_admin_tier(), false) THEN
    RAISE EXCEPTION 'gm_cancel_loan_safely: not authorized' USING ERRCODE = '42501';
  END IF;
  IF p IS NULL OR jsonb_typeof(p) <> 'object' THEN
    RAISE EXCEPTION 'gm_cancel_loan_safely: payload must be a JSON object' USING ERRCODE = '22023';
  END IF;
  v_emp := CASE WHEN jsonb_typeof(p->'employee') = 'object' THEN p->'employee' END;
  IF jsonb_typeof(p->'id') IS DISTINCT FROM 'string'
     OR p->>'from' IS DISTINCT FROM 'borrowed'
     OR p->'audit'->>'to_status' IS DISTINCT FROM 'cancelled'
     OR p->'update'->>'review_status' IS DISTINCT FROM 'cancelled'
     OR v_emp IS NULL OR jsonb_typeof(v_emp->'id') IS DISTINCT FROM 'string'
     OR jsonb_typeof(p->'linked') = 'object' THEN
    RAISE EXCEPTION 'gm_cancel_loan_safely: the payload must cancel one borrowed loan with an employee patch and no linked movement'
      USING ERRCODE = '22023';
  END IF;
  v_id := (p->>'id')::uuid;   -- a malformed value raises 22P02 before any write

  -- ---- 2. the guard of the loan (plain read), then the locks: employee first, then the guard's open loans in id order ---------
  SELECT m.guard_id INTO v_guard FROM public.guard_movement_reports m WHERE m.id = v_id;
  IF NOT FOUND OR v_guard IS NULL THEN
    RETURN jsonb_build_object('status', 'not_safe');
  END IF;
  IF (v_emp->>'id')::uuid IS DISTINCT FROM v_guard THEN
    RAISE EXCEPTION 'gm_cancel_loan_safely: the employee patch must be the loan''s own guard' USING ERRCODE = '22023';
  END IF;

  SELECT e.status, e.detachment_id INTO v_cur_status, v_cur_det FROM public.employees e WHERE e.id = v_guard FOR UPDATE;
  IF NOT FOUND THEN
    -- Missing guard OR an RLS refusal (a locking SELECT never says which): nothing was written.
    RAISE EXCEPTION 'gm_cancel_loan_safely: the guard record was not found' USING ERRCODE = 'P0002';
  END IF;

  FOR v_l IN
    SELECT m.id, m.applied_to_status, m.prior_status, m.prior_detachment_id, m.borrowed_to_detachment_id
      FROM public.guard_movement_reports m
     WHERE m.guard_id = v_guard AND m.movement_type = 'on_duty_borrowed' AND m.review_status = 'borrowed' AND m.returned_at IS NULL
     ORDER BY m.id
       FOR UPDATE
  LOOP
    v_open := v_open + 1;
    IF v_l.id = v_id THEN
      v_x := v_l;
      v_have_x := true;
    ELSE
      v_y := v_l;
    END IF;
  END LOOP;

  -- ---- 3. the safe-cancel rule (a)-(e), on exactly the rows locked above ---------------------------------------------------
  IF NOT v_have_x OR v_open <> 2 THEN
    RETURN jsonb_build_object('status', 'not_safe');   -- (a) the loan is not open, or the guard does not have exactly two open loans
  END IF;
  v_x_dest := COALESCE(v_x.borrowed_to_detachment_id, v_x.prior_detachment_id);
  IF NOT (
        COALESCE(v_x.applied_to_status, false) AND v_x.prior_status IS NOT DISTINCT FROM 'borrowed'                    -- (b)
    AND v_cur_status IS NOT DISTINCT FROM 'borrowed' AND v_cur_det IS NOT DISTINCT FROM v_x_dest                      -- (c)
    AND COALESCE(v_y.borrowed_to_detachment_id, v_y.prior_detachment_id) IS NOT DISTINCT FROM v_x.prior_detachment_id  -- (d)
    AND v_y.prior_status IS NOT NULL AND v_y.prior_status <> 'borrowed'                                               -- (e)
  ) THEN
    RETURN jsonb_build_object('status', 'not_safe');   -- nothing was written
  END IF;

  -- ---- 4. the plan may write nothing but the loan's own snapshot ----------------------------------------------------------
  IF v_emp->>'status' IS DISTINCT FROM 'borrowed' OR NOT (v_emp ? 'detachment_id')
     OR (v_emp->>'detachment_id')::uuid IS DISTINCT FROM v_x.prior_detachment_id THEN
    RAISE EXCEPTION 'gm_cancel_loan_safely: the employee patch must restore the loan''s own snapshot' USING ERRCODE = '22023';
  END IF;
  IF v_emp->>'expected_status' IS DISTINCT FROM 'borrowed' OR NOT (v_emp ? 'expected_detachment_id')
     OR (v_emp->>'expected_detachment_id')::uuid IS DISTINCT FROM v_x_dest THEN
    RAISE EXCEPTION 'gm_cancel_loan_safely: the plan must carry the loan''s expected guard state' USING ERRCODE = '22023';
  END IF;

  -- ---- 5. the cancel itself, in this transaction (its employee / movement locks are re-entrant) --------------------------------
  RETURN public.gm_commit_transition(p);
END
$$;

COMMENT ON FUNCTION public.gm_cancel_loan_safely(jsonb) IS
  'Safe cancel of the NEWER loan of a two-loan chain (PR 4b, Task 12): validates a gm_commit_transition cancel plan for a borrowed loan, locks the guard employees row then the guard''s open loans ORDER BY id, re-checks the safe-cancel rule on those locked rows (exactly two open loans; the cancelled one was filed while the guard was borrowed and the guard is still in its state; the other ends where it began and is restorable once alone) and only then returns gm_commit_transition(p) in the same transaction. Not safe -> {"status":"not_safe"}, nothing written. SECURITY INVOKER (RLS judges the writes), lock_timeout 5s, EXECUTE for authenticated only.';

REVOKE ALL ON FUNCTION public.gm_cancel_loan_safely(jsonb) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.gm_cancel_loan_safely(jsonb) TO authenticated;

-- ============================================================================================================
-- postcondition: the effect, not the ledger
-- ============================================================================================================
-- replay-ok: reads the catalog only (pg_attribute, pg_constraint, pg_proc, aclexplode); no table rows are counted.
DO $verify_return_borrowed$
DECLARE
  problems text[] := ARRAY[]::text[];
  v_ret    constant regprocedure := 'public.gm_return_borrowed(uuid, boolean)'::regprocedure;
  v_cancel constant regprocedure := 'public.gm_cancel_loan_safely(jsonb)'::regprocedure;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_attribute a
                  WHERE a.attrelid = 'public.guard_movement_reports'::regclass AND a.attname = 'returned_by' AND NOT a.attisdropped
                    AND a.atttypid = 'uuid'::regtype AND NOT a.attnotnull AND NOT a.atthasdef) THEN
    problems := problems || 'guard_movement_reports.returned_by is not a nullable uuid without a default'::text;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_constraint c, pg_attribute a
              WHERE c.conrelid = 'public.guard_movement_reports'::regclass AND c.contype = 'f' AND a.attrelid = c.conrelid
                AND a.attname = 'returned_by' AND a.attnum = ANY (c.conkey)) THEN
    problems := problems || 'guard_movement_reports.returned_by has a foreign key (O21 forbids it)'::text;
  END IF;
  IF (SELECT count(*) FROM pg_proc WHERE proname = 'gm_return_borrowed' AND pronamespace = 'public'::regnamespace) <> 1 THEN
    problems := problems || 'gm_return_borrowed has more than one overload'::text;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_proc p WHERE p.oid IN (v_ret, v_cancel)
                AND NOT (NOT p.prosecdef AND p.provolatile = 'v' AND p.proconfig @> ARRAY['search_path=public, pg_temp', 'lock_timeout=5s'])) THEN
    problems := problems || 'a function is not SECURITY INVOKER VOLATILE with search_path=public, pg_temp and lock_timeout=5s'::text;
  END IF;
  IF NOT has_function_privilege('authenticated', v_ret, 'EXECUTE') OR NOT has_function_privilege('service_role', v_ret, 'EXECUTE')
     OR has_function_privilege('anon', v_ret, 'EXECUTE')
     OR EXISTS (SELECT 1 FROM pg_proc p, aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) x WHERE p.oid = v_ret AND x.grantee = 0) THEN
    problems := problems || 'gm_return_borrowed is not EXECUTE-able by authenticated + service_role only'::text;
  END IF;
  IF NOT has_function_privilege('authenticated', v_cancel, 'EXECUTE') OR has_function_privilege('service_role', v_cancel, 'EXECUTE')
     OR has_function_privilege('anon', v_cancel, 'EXECUTE')
     OR EXISTS (SELECT 1 FROM pg_proc p, aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) x WHERE p.oid = v_cancel AND x.grantee = 0) THEN
    problems := problems || 'gm_cancel_loan_safely is not EXECUTE-able by authenticated only'::text;
  END IF;
  IF array_length(problems, 1) > 0 THEN
    RAISE EXCEPTION 'gm_return_borrowed postcondition failed: %', array_to_string(problems, '; ');
  END IF;
END
$verify_return_borrowed$;
