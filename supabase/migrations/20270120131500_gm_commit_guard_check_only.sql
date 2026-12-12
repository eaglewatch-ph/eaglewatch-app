-- 20270120131500_gm_commit_guard_check_only.sql
--
-- gm_commit_transition: an employee payload `check_only` (R2-B1, Guard Movement queue PR #2957).
--
-- BEFORE (the body of 20270117100800_undo_swap_keeps_dayoff.sql, md5 3bfc3298cf79e00707eec78e468627e8: 20270115100300 plus step 1b of 20270117100500 and step 1c of 20270117100800). The queue's
-- "Close request (already on duty)" shortcut cancels an approved back-to-duty request because the guard is on duty. That cancel carried no employee patch, so the function never locked
-- the guard or compared its status: a guard put on leave between the app's re-read and the commit still had the request closed with the reason "Guard already back on duty". Since #2885
-- (step 1c) an employee object on an edge that neither applies nor reverts is refused 22023, so the status compare cannot be sent as a plain employee patch either.
--
-- NOW (md5 b928d52290f30c9d0079b2e43a1374af). The employee object may carry `check_only: true` together with ONLY `id` and `expected_status`; anything else, or a missing expected_status, is 22023 before any
-- write. The function then takes the guard's FOR UPDATE lock and runs the existing expected_status compare (reply: conflict / guard_status, nothing written) and skips the closed-store
-- and licence checks (0b / 0c), step 1c (the object is a compare, not a patch) and the step-2 employees UPDATE / licence ledger note, since there is no patch to judge or write. It also
-- locks the movement (employees -> movement) and requires it to be a back-to-duty request FOR the named guard, else the plain conflict with nothing written (R4-B1: the guard named
-- in the payload is bound to the request, so a request whose guard was corrected after the app's read is not closed on the old guard's status). Every other payload behaves exactly
-- as before: step 1b, step 1c, 0d and every other main change are carried verbatim.
--
-- DEFINITION. The body of 20270117100800 verbatim plus the check_only edits (the key in the employee allowlist, the flag, its validation, the guard / movement lock, the 0b / 0c
-- skip, the step 1c exemption, the step 2 skip). CREATE OR REPLACE with the same signature, SET clauses (search_path, lock_timeout) and SECURITY INVOKER keeps the grants; they are
-- restated at the end.
-- ORDER. Not apply-after-deploy: the app sends check_only only from this PR's code, so this must be live first (an old function refuses the key).
-- BACKOUT: re-apply the gm_commit_transition statement of 20270117100800_undo_swap_keeps_dayoff.sql (md5 3bfc3298cf79e00707eec78e468627e8); the app's shortcut then fails closed with 22023.
--
-- ONE transaction (SET LOCAL lock_timeout). Section 0 is a predecessor guard: it raises, changing nothing, unless the replaced function is exactly the body this migration was written
-- against (or the body this file writes: a re-run).
SET LOCAL lock_timeout = '5s';

-- ---- 0. predecessor guard ---------------------------------------------------------------------------------------------------------
-- replay-ok: compares the body of a function this repo's own migrations define; it names no production row and holds on a from-zero replay.
DO $guard_gm_commit_guard_check_only$
DECLARE
  v_n int;
  v_md5 text;
BEGIN
  -- md5 of the text between the $function$ quotes (what pg_proc.prosrc holds): old = 20270117100800's body, new = this file's body
  SELECT count(*), max(md5(p.prosrc)) INTO v_n, v_md5 FROM pg_proc p WHERE p.pronamespace = 'public'::regnamespace AND p.proname = 'gm_commit_transition';
  IF v_n <> 1 THEN
    RAISE EXCEPTION 'gm_commit_guard_check_only: gm_commit_transition is missing or overloaded (nothing changed)';
  END IF;
  IF v_md5 NOT IN ('3bfc3298cf79e00707eec78e468627e8', 'b928d52290f30c9d0079b2e43a1374af') THEN
    RAISE EXCEPTION 'gm_commit_guard_check_only: gm_commit_transition is not the body this migration was written against (md5 %): something else changed it, nothing was touched', v_md5;
  END IF;
END
$guard_gm_commit_guard_check_only$;

-- ---------------------------------------------------------------------------------------------------------------------------------
-- 1. gm_commit_transition (body of 20270117100800 plus check_only; signature, SET clauses, grants unchanged)
-- ---------------------------------------------------------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.gm_commit_transition(p jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SET search_path TO 'public', 'pg_temp'
 SET lock_timeout TO '5s'
AS $function$
DECLARE
  v_allowed_employee constant text[] := ARRAY['id', 'status', 'detachment_id', 'expected_status', 'expected_detachment_id',
                                         'unassign_if_store_closed', 'licence_override_reason', 'check_only'];
  v_allowed_audit constant text[] := ARRAY['from_status', 'to_status', 'actor_id', 'actor_role', 'reason'];
  v_id      uuid;
  v_from    text;
  v_emp     jsonb;
  v_linked  jsonb;
  v_audit   jsonb;
  v_laudit  jsonb;
  v_lid     uuid;
  v_chk     record;
  v_key     text;
  v_rows    integer;
  v_cur_status text;
  v_cur_det    uuid;
  v_link_result text := NULL;
  v_to         text;
  v_unassign   boolean := false;
  v_conf       jsonb;
  v_unassigned uuid := NULL;      -- the closed store the guard was unassigned from (flag honored)
  v_reverting  boolean := false;
  v_lreason    text;
  v_lstate     text;
  v_ldate      date;
  v_lres       text;
  v_lover      boolean := false;
  v_fstatus    text;
  v_fdet       uuid;
  v_mguard     uuid;
  v_mtype      text;
  v_mapplied   boolean;
  v_mprior     text;
  v_mpriordet  uuid;
  v_mdet       uuid;
  v_mborrow    uuid;
  v_preapplied boolean;
  v_prefound   boolean := false;
  v_prestatus  text;
  v_preprior   text;
  v_prepriordet uuid;
  v_check_only boolean := false;
BEGIN
  IF p IS NULL OR jsonb_typeof(p) <> 'object' THEN
    RAISE EXCEPTION 'gm_commit_transition: payload must be a JSON object' USING ERRCODE = '22023';
  END IF;

  v_id     := (p->>'id')::uuid;
  v_from   := p->>'from';
  v_emp    := CASE WHEN jsonb_typeof(p->'employee') = 'object' THEN p->'employee' END;
  v_linked := CASE WHEN jsonb_typeof(p->'linked') = 'object' THEN p->'linked' END;
  v_audit  := p->'audit';
  v_laudit := v_linked->'audit';
  v_lid    := (v_linked->>'id')::uuid;

  IF v_id IS NULL OR v_from IS NULL OR jsonb_typeof(p->'update') IS DISTINCT FROM 'object'
     OR jsonb_typeof(v_audit) IS DISTINCT FROM 'object' THEN
    RAISE EXCEPTION 'gm_commit_transition: id, from, update and audit are required' USING ERRCODE = '22023';
  END IF;
  IF v_emp IS NOT NULL AND (v_emp->>'id') IS NULL THEN
    RAISE EXCEPTION 'gm_commit_transition: employee.id is required' USING ERRCODE = '22023';
  END IF;
  IF v_linked IS NOT NULL THEN
    IF v_lid IS NULL OR jsonb_typeof(v_linked->'update') IS DISTINCT FROM 'object'
       OR jsonb_typeof(v_laudit) IS DISTINCT FROM 'object' THEN
      RAISE EXCEPTION 'gm_commit_transition: linked needs id, update and audit' USING ERRCODE = '22023';
    END IF;
    IF v_lid = v_id THEN
      RAISE EXCEPTION 'gm_commit_transition: linked movement cannot be the movement itself' USING ERRCODE = '22023';
    END IF;
  END IF;

  -- Employee / audit key allowlists (the movement `update` allowlist lives in gm_apply_update), checked before any write.
  FOR v_chk IN
    SELECT * FROM (VALUES
      ('employee key', v_emp,    v_allowed_employee),
      ('audit key',    v_audit,  v_allowed_audit),
      ('audit key',    v_laudit, v_allowed_audit)
    ) AS t(what, obj, allowed) WHERE obj IS NOT NULL
  LOOP
    SELECT k INTO v_key FROM jsonb_object_keys(v_chk.obj) AS k WHERE k <> ALL (v_chk.allowed) LIMIT 1;
    IF FOUND THEN
      RAISE EXCEPTION 'gm_commit_transition: % "%" is not allowed', v_chk.what, v_key USING ERRCODE = '22023';
    END IF;
  END LOOP;

  -- ---- R2-B1: check_only = lock the guard and compare its status, write nothing to the guard --------------------------------------
  -- For a transition that carries no employee patch (the queue's "close request, guard already on duty" cancel of an approved back-to-duty
  -- request) but whose caller decided on the guard's status. The employee object may then hold ONLY id + expected_status (anything else,
  -- or no expected_status, is refused here, before any write): step 0 takes the row lock and runs the compare, steps 0b / 0c and the
  -- step-2 employees UPDATE / licence ledger note are skipped. Junk in the flag is 22P02, also before any write.
  IF v_emp IS NOT NULL THEN
    v_check_only := COALESCE((v_emp->>'check_only')::boolean, false);
    IF v_check_only THEN
      SELECT k INTO v_key FROM jsonb_object_keys(v_emp) AS k WHERE k NOT IN ('id', 'expected_status', 'check_only') LIMIT 1;
      IF FOUND OR NOT (v_emp ? 'expected_status') THEN
        RAISE EXCEPTION 'gm_commit_transition: check_only takes only id and expected_status' USING ERRCODE = '22023';
      END IF;
      -- R7-B1: v_to is never set in this mode, so steps 1b / 1c and the applied-flag rule do not run; the flag is therefore legal on ONE edge only,
      -- the shortcut's approved_back_to_duty -> cancelled (the only edge the app sends). Any other edge could carry applied_to_status and commit as applied.
      IF v_from IS DISTINCT FROM 'approved_back_to_duty' OR p->'update'->>'review_status' IS DISTINCT FROM 'cancelled' THEN
        RAISE EXCEPTION 'gm_commit_transition: check_only is only for approved_back_to_duty -> cancelled' USING ERRCODE = '22023';
      END IF;
      -- R8-B1: the shortcut's cancel never carries a linked walk-back (that is only an assignment-order cancel); refuse one here, before any write,
      -- so the compare-only call cannot also reopen another guard's completed back-to-duty request through step 3.
      IF v_linked IS NOT NULL THEN
        RAISE EXCEPTION 'gm_commit_transition: check_only takes no linked walk-back' USING ERRCODE = '22023';
      END IF;
    END IF;
  END IF;

  -- ---- R4-B2: a linked back-to-duty walk-back the caller may not write must fail the WHOLE call, before the parent is written --------
  -- "gmv: rbtd update needs deployment edit" filters a back-to-duty row out of an admin-tier caller's UPDATE when they lack the Deployment edit
  -- right; step 3 below reads that 0-row result as linked = 'not_found' and returns 'committed', leaving the parent order cancelled while the
  -- request still points at it. So: a linked row that exists as a back-to-duty request in the state step 3 would update, and a caller the policy
  -- will refuse -> raise 42501 here (nothing written, the transaction rolls back). A link that really does not exist stays 'not_found'.
  IF v_linked IS NOT NULL AND public.is_admin_tier() AND NOT public.can_edit_deployment_section()
     AND EXISTS (SELECT 1 FROM public.guard_movement_reports r
                  WHERE r.id = v_lid AND r.movement_type = 'request_back_to_duty' AND r.review_status = 'back_to_duty') THEN
    RAISE EXCEPTION 'gm_commit_transition: changing a back-to-duty request needs Deployment edit access' USING ERRCODE = '42501';
  END IF;
  -- ---- R11-B1: the refusal does not depend on the caller-supplied link --------------------------------------------------------------
  -- The app looks the link up before calling, and the editor links the completed request to the order (resulting_movement_id) only after filing it, so a caller can send
  -- linked = null, or a wrong id, while a request in the database already points at the order. For an admin-tier caller without Deployment edit the database decides:
  -- on a transition that undoes the order (target cancelled / pending / withdrawn: every reverting edge ends in one of them) or that carries a linked walk-back, a
  -- back_to_duty request pointing at this order that is not the supplied linked id (any, when none is supplied) raises 42501 (nothing written). Plain read, no lock.
  IF public.is_admin_tier() AND NOT public.can_edit_deployment_section()
     AND (v_linked IS NOT NULL OR p->'update'->>'review_status' IN ('cancelled', 'pending', 'withdrawn'))
     AND EXISTS (SELECT 1 FROM public.guard_movement_reports r
                  WHERE r.resulting_movement_id = v_id AND r.movement_type = 'request_back_to_duty' AND r.review_status = 'back_to_duty'
                    AND r.id IS DISTINCT FROM v_lid) THEN
    RAISE EXCEPTION 'gm_commit_transition: changing a back-to-duty request needs Deployment edit access' USING ERRCODE = '42501';
  END IF;

  -- ---- 0. the guard's row lock FIRST (employees -> movement -> linked), then the stale-guard compares ----------------------
  -- For EVERY payload with an employee patch (apply and revert), so a concurrent apply / return and a revert of the same movement
  -- lock in the same order. The compares run only for the keys PRESENT (a revert patch carries none); nothing is written yet.
  IF v_emp IS NOT NULL THEN
    SELECT e.status, e.detachment_id INTO v_cur_status, v_cur_det
      FROM public.employees e WHERE e.id = (v_emp->>'id')::uuid FOR UPDATE;
    IF NOT FOUND THEN
      -- Missing guard OR an RLS refusal (FOR UPDATE needs the caller's UPDATE policy): nothing was written.
      RAISE EXCEPTION 'gm_commit_transition: the guard record was not updated' USING ERRCODE = 'P0002';
    END IF;
    IF (v_emp ? 'expected_status' AND v_cur_status IS DISTINCT FROM (v_emp->>'expected_status'))
       OR (v_emp ? 'expected_detachment_id' AND v_cur_det IS DISTINCT FROM (v_emp->>'expected_detachment_id')::uuid) THEN
      RETURN jsonb_build_object('status', 'conflict', 'reason', 'guard_status',
                                'current_status', v_cur_status, 'current_detachment_id', v_cur_det);   -- nothing was written
    END IF;

    -- check_only (R4-B1): the status compare above judged the guard the payload NAMES; bind that guard to the request under lock. Lock the
    -- movement now (employees -> movement, the same order as everywhere), and require it to be a back-to-duty request FOR THAT guard: the
    -- step-1 UPDATE matches only id + review_status, so a request whose guard a Deployment editor corrected after the app's read would
    -- otherwise be cancelled on the strength of the OLD guard's status. A mismatch (or a row the caller cannot lock) is the plain conflict,
    -- nothing written, the same answer as a lost optimistic lock.
    IF v_check_only THEN
      PERFORM 1 FROM public.guard_movement_reports r
        WHERE r.id = v_id AND r.guard_id = (v_emp->>'id')::uuid AND r.movement_type = 'request_back_to_duty'
        FOR UPDATE;
      IF NOT FOUND THEN
        RETURN jsonb_build_object('status', 'conflict');   -- nothing was written
      END IF;
    END IF;

    -- check_only (R2-B1): the compare above is the whole job; 0b / 0c judge a patch that this call does not carry.
    IF NOT v_check_only THEN
      -- ---- 0b. closed-store guard (#1778): would this patch NEWLY put a working guard on a terminated store? --------------------
      -- Under the guard's row lock, before anything is written. The flag is parsed here (22P02 on junk, before any write) and honored
      -- ONLY on a reverting transition (the isRevertingTransition edges); on anything else the refusal stands.
      v_unassign := COALESCE((v_emp->>'unassign_if_store_closed')::boolean, false);
      v_to := p->'update'->>'review_status';
      -- COALESCE: an update without review_status (a notes-only edit) leaves v_to NULL, the IN list then answers NULL, and a NULL here
      -- would make `IF NOT v_unassign` below skip the refusal (fail OPEN). No target status is never a reverting transition.
      v_reverting := COALESCE((v_from, v_to) IN (
        ('acknowledged', 'cancelled'), ('acknowledged', 'pending'),
        ('flagged', 'pending'), ('flagged', 'cancelled'), ('flagged', 'withdrawn'),
        ('deployed', 'cancelled'), ('borrowed', 'cancelled')), false);
      v_unassign := v_unassign AND v_reverting;
      v_conf := public.gm_closed_store_conflict(v_cur_status, v_cur_det,
        CASE WHEN v_emp ? 'status' THEN v_emp->>'status' ELSE v_cur_status END,
        CASE WHEN v_emp ? 'detachment_id' THEN (v_emp->>'detachment_id')::uuid ELSE v_cur_det END);
      IF v_conf IS NOT NULL THEN
        IF NOT v_unassign THEN
          RETURN jsonb_build_object('status', 'conflict', 'reason', 'store_closed') || v_conf;   -- nothing was written
        END IF;
        v_unassigned := (v_conf->>'detachment_id')::uuid;   -- confirmed: restore the status, leave the guard without a store
      END IF;

      -- ---- 0c. expired-licence duty block (plan 2026-11-17). The FINAL tuple is known here (after the closed-store handling), nothing is written yet.
      -- A reverting edge is a reversal: the issuer checks the provenance ledger (never this movement row, which an admin can write) and, with no
      -- provenance, lets a Deployment editor complete it with a reason. Any other edge that posts the guard is judged like a fresh filing.
      v_lreason := btrim(v_emp->>'licence_override_reason');
      v_fstatus := CASE WHEN v_emp ? 'status' THEN v_emp->>'status' ELSE v_cur_status END;
      v_fdet    := CASE WHEN v_unassigned IS NOT NULL THEN NULL
                        WHEN v_emp ? 'detachment_id' THEN (v_emp->>'detachment_id')::uuid ELSE v_cur_det END;
      IF v_reverting THEN
        v_lres := public.licence_grant_reversal(v_id, NULL, (v_emp->>'id')::uuid, v_fstatus, v_fdet, v_lreason, 'gm_commit_transition');
        IF v_lres = 'refused' THEN
          SELECT s.state, s.licence_expiry_date INTO v_lstate, v_ldate FROM public.licence_posting_state((v_emp->>'id')::uuid, public.licence_posting_today()) s;
          RETURN jsonb_build_object('status', 'conflict', 'reason', 'licence_unprovable', 'licence_state', v_lstate, 'licence_expiry_date', v_ldate, 'can_override', public.licence_can_override());   -- nothing was written
        END IF;
        v_lover := v_lres = 'override';
      ELSIF public.licence_is_posting(v_cur_status, v_cur_det, v_fstatus, v_fdet, false) THEN
        SELECT s.state, s.licence_expiry_date INTO v_lstate, v_ldate FROM public.licence_posting_state((v_emp->>'id')::uuid, public.licence_posting_today()) s;
        IF public.licence_posting_mode() = 'report' OR v_lstate IN ('expired', 'missing') THEN
          v_lres := public.licence_grant_override((v_emp->>'id')::uuid, v_fstatus, v_fdet, v_lreason, 'gm_commit_transition');
        END IF;
        IF v_lstate IN ('expired', 'missing') THEN
          IF v_lres = 'override' THEN
            v_lover := true;
          ELSIF public.licence_posting_mode() = 'enforce' THEN
            SELECT s.state, s.licence_expiry_date INTO v_lstate, v_ldate FROM public.licence_posting_state((v_emp->>'id')::uuid, public.licence_posting_today()) s;
            RETURN jsonb_build_object('status', 'conflict', 'reason', 'licence_blocked', 'licence_state', v_lstate, 'licence_expiry_date', v_ldate, 'can_override', public.licence_can_override());   -- nothing was written
          END IF;
        END IF;
      END IF;
    END IF;
  END IF;

  -- ---- 0d. (R6-B2 / R7-B1 / R7-B3) a REVERT patch is only for a movement that was APPLIED, and restores exactly what the movement stored -----------------
  -- Read BEFORE step 1: a legitimate undo (-> pending) clears applied_to_status / prior_* in the same update, so only the pre-update row says whether the movement ever changed the
  -- guard and what it stored. The movement row is locked here BY ID, after the guard's employees row (the lock order is unchanged): a filter on review_status inside the locking read
  -- would skip a row whose status differs without waiting for its lock, and a concurrent unapplied re-acknowledgement could commit before step 1 (READ COMMITTED) and let the patch
  -- through. A locked row whose status is not `from` (or no visible row: missing, or hidden by RLS) answers 'conflict', as gm_commit_revert_checked does. The app builds a revert patch
  -- only for an applied movement with a prior_status, and its patch is that prior_status (+ prior_detachment_id for an assignment_order / loan, planEmployeePatch).
  IF v_emp IS NOT NULL AND v_reverting THEN
    SELECT true, r.review_status, r.applied_to_status, r.prior_status, r.prior_detachment_id, r.movement_type
      INTO v_prefound, v_prestatus, v_preapplied, v_preprior, v_prepriordet, v_mtype
      FROM public.guard_movement_reports r WHERE r.id = v_id FOR UPDATE;
    IF NOT COALESCE(v_prefound, false) OR v_prestatus IS DISTINCT FROM v_from THEN
      RETURN jsonb_build_object('status', 'conflict');   -- nothing was written
    END IF;
    IF v_preapplied IS DISTINCT FROM true THEN
      RAISE EXCEPTION 'gm_commit_transition: a revert employee patch needs a movement that was applied' USING ERRCODE = '22023';
    END IF;
    -- (R7-B3) the patch restores the snapshot, nothing else: a status other than prior_status, or a store other than prior_detachment_id, is refused. A record-only confirm sends
    -- neither key and is not affected.
    IF (v_emp ? 'status' AND (v_emp->>'status') IS DISTINCT FROM v_preprior)
       OR (v_emp ? 'detachment_id' AND (v_emp->>'detachment_id')::uuid IS DISTINCT FROM v_prepriordet) THEN
      RAISE EXCEPTION 'gm_commit_transition: a revert employee patch must restore the movement''s stored prior state' USING ERRCODE = '22023';
    END IF;
    -- (R8-B3) an assignment_order / loan revert restores the status AND the store together (planEmployeePatch always sends both, the store null when the guard had none): one without
    -- the other is a half restore (the status back, the guard stranded at the destination, or the reverse). (R8-B4) every other type moved no store, so a revert naming one (equal to
    -- the stored prior store, which the app snapshots for every type) would pull the guard back from a store they were reassigned to since.
    IF v_mtype IN ('assignment_order', 'on_duty_borrowed') THEN
      IF (v_emp ? 'status') IS DISTINCT FROM (v_emp ? 'detachment_id') THEN
        RAISE EXCEPTION 'gm_commit_transition: an assignment or loan revert patch restores the status and the store together' USING ERRCODE = '22023';
      END IF;
    ELSIF v_emp ? 'detachment_id' THEN
      RAISE EXCEPTION 'gm_commit_transition: a revert of a status-only movement may not name a store' USING ERRCODE = '22023';
    END IF;
  END IF;

  -- ---- 1. the guarded (optimistic-lock) UPDATE of the movement ---------------------------------------------------------
  IF public.gm_apply_update(v_id, v_from, p->'update') = 0 THEN
    RETURN jsonb_build_object('status', 'conflict');   -- nothing else was written
  END IF;

  -- ---- 1b. (R4-B1 / R4-B2, #2834) an APPLYING transition writes only the movement's OWN guard, and only the status its type sets -------------
  -- The employee patch is prepared by the caller from a read of the movement; the movement UPDATE above locked the row, and neither guard_id nor movement_type
  -- is updatable, so what is read here is what the patch must match. A movement re-assigned to another guard, or re-typed, since the patch was prepared is refused (22023,
  -- everything above rolls back). The type -> status map is statusForMovement (lib/movements/status-transitions.ts) and _movement_target_status (owner-only, so inlined here):
  -- assignment_order -> on_duty, on_duty_borrowed -> borrowed, request_back_to_duty -> no status (a patch with a status is refused), every other type is its own status.
  -- Reverting edges (pending / needs_review cannot be among them) carry a saved prior_status, never the type's: they are not judged here.
  IF v_emp IS NOT NULL AND v_from IN ('pending', 'needs_review') AND v_to IN ('acknowledged', 'flagged', 'borrowed') THEN
    SELECT r.guard_id, r.movement_type, r.applied_to_status, r.prior_status, r.prior_detachment_id, r.detachment_id, r.borrowed_to_detachment_id
      INTO v_mguard, v_mtype, v_mapplied, v_mprior, v_mpriordet, v_mdet, v_mborrow FROM public.guard_movement_reports r WHERE r.id = v_id;
    IF v_mguard IS DISTINCT FROM (v_emp->>'id')::uuid THEN
      RAISE EXCEPTION 'gm_commit_transition: the employee patch is for another guard than the movement''s' USING ERRCODE = '22023';
    END IF;
    IF v_emp ? 'status' AND (v_emp->>'status') IS DISTINCT FROM (CASE v_mtype
         WHEN 'request_back_to_duty' THEN NULL
         WHEN 'assignment_order'     THEN 'on_duty'
         WHEN 'on_duty_borrowed'     THEN 'borrowed'
         ELSE v_mtype END) THEN   -- parenthesised: the plpgsql IF scanner would otherwise end the condition at the first THEN
      RAISE EXCEPTION 'gm_commit_transition: the employee status is not the one this movement type sets' USING ERRCODE = '22023';
    END IF;
    -- (R8-B1) the patch must WRITE the movement's status: a patch with only the guard's id passed the checks above (no status key to compare) and the employee UPDATE kept the status,
    -- so the movement recorded an apply that changed nothing. request_back_to_duty has no target status, so any applying patch for it is refused here or by the compare above.
    IF (v_emp->>'status') IS NULL THEN
      RAISE EXCEPTION 'gm_commit_transition: an applying employee patch must carry the status the movement sets' USING ERRCODE = '22023';
    END IF;
    -- (R9-B4) ... and the movement's STORE, for the two types that move one: an assignment_order with a destination and a loan with a borrowed-to store. The destination compare below runs only
    -- when the key is present and the employee UPDATE keeps the store when it is absent, so a patch {id, status: on_duty} for a guard already on duty elsewhere recorded an apply that left the
    -- guard at the old store. planEmployeePatch always sends detachment_id for these two (status-only types never do).
    IF NOT (v_emp ? 'detachment_id')
       AND ((v_mtype = 'assignment_order' AND v_mdet IS NOT NULL) OR (v_mtype = 'on_duty_borrowed' AND v_mborrow IS NOT NULL)) THEN
      RAISE EXCEPTION 'gm_commit_transition: an applying assignment or loan patch must carry the movement''s store' USING ERRCODE = '22023';
    END IF;
    -- (R5-B1) the row as the step-1 UPDATE left it: an applying patch is only for a movement that records it applied (the app sets applied_to_status = true in the same update);
    -- otherwise a later cancel reads the false flag and restores nothing, leaving the guard on the applied status.
    IF v_mapplied IS DISTINCT FROM true THEN
      RAISE EXCEPTION 'gm_commit_transition: an applying employee patch needs the movement marked applied' USING ERRCODE = '22023';
    END IF;
    -- (R6-B1) ... and a snapshot the cancel can restore: the app stores prior_status / prior_detachment_id from the same read it sends as expected_*, which step 0 compared
    -- with the locked guard row (v_cur_*). An omitted or different prior made planEmployeePatch return no revert patch (status) or null the store (assignment_order, loan).
    IF v_mprior IS DISTINCT FROM v_cur_status
       OR (v_mtype IN ('assignment_order', 'on_duty_borrowed') AND v_mpriordet IS DISTINCT FROM v_cur_det) THEN
      RAISE EXCEPTION 'gm_commit_transition: an applying employee patch needs the movement''s prior state to be the guard''s current one' USING ERRCODE = '22023';
    END IF;
    -- (R7-B4) only an assignment_order and a loan move the store, and only to the movement's own (planEmployeePatch: detachment_id / borrowed_to_detachment_id); the cancel restores
    -- the store for those two types alone, so any other store key would leave the guard where the undo never puts them back.
    IF v_emp ? 'detachment_id' AND (v_mtype NOT IN ('assignment_order', 'on_duty_borrowed')
       OR (v_emp->>'detachment_id')::uuid IS DISTINCT FROM (CASE v_mtype WHEN 'assignment_order' THEN v_mdet ELSE v_mborrow END)) THEN
      RAISE EXCEPTION 'gm_commit_transition: an applying employee patch may only move the guard to the movement''s own store' USING ERRCODE = '22023';
    END IF;
  END IF;

  -- (R7-B2) the applied flag records that THIS call changed the guard: an applying update that sets it with no employee patch would claim a change that never happened (and let a
  -- later cancel's patch through). The app sets the flag only together with the patch (planEmployeePatch builds one whenever statusForMovement is set). After step 1, so a stale `from`
  -- still answers 'conflict'; raising rolls the step-1 UPDATE back.
  IF v_emp IS NULL AND COALESCE(v_from IN ('pending', 'needs_review') AND p->'update'->>'review_status' IN ('acknowledged', 'flagged', 'borrowed'), false)
     AND COALESCE((p->'update'->>'applied_to_status')::boolean, false) THEN
    RAISE EXCEPTION 'gm_commit_transition: an update that marks the movement applied needs the employee patch' USING ERRCODE = '22023';
  END IF;

  -- (R8-B2) the snapshot the cancel trusts (applied_to_status, prior_status, prior_detachment_id) is SET only by the call that applies the guard: any other edge, an edit of an acknowledged
  -- movement included, may not set it, or a later cancel would write a status the movement never applied. CLEARING (false / null) is not refused: the duplicate park sends
  -- applied_to_status = false, an undo to pending clears all three. The one other legitimate setter is the request_back_to_duty approval (-> approved_back_to_duty), which stores
  -- prior_status only (the leave the guard returns from; no flag, so no cancel restore reads it). The direct table / gm_apply_update grant path is outside this RPC.
  IF NOT COALESCE(v_from IN ('pending', 'needs_review') AND p->'update'->>'review_status' IN ('acknowledged', 'flagged', 'borrowed'), false)
     AND (COALESCE((p->'update'->>'applied_to_status')::boolean, false)
          OR (p->'update' ? 'prior_detachment_id' AND jsonb_typeof(p->'update'->'prior_detachment_id') <> 'null')
          OR (p->'update' ? 'prior_status' AND jsonb_typeof(p->'update'->'prior_status') <> 'null'
              AND COALESCE(p->'update'->>'review_status', '') IS DISTINCT FROM 'approved_back_to_duty')) THEN
    RAISE EXCEPTION 'gm_commit_transition: only the call that applies the guard may set the movement''s applied flag or prior state' USING ERRCODE = '22023';
  END IF;

  -- ---- 1b'. (R5-B2) a REVERTING transition writes only the movement's OWN guard ---------------------------------------------------------------
  -- v_reverting comes from the status pair alone, so a revert patch naming another guard was written. guard_id of an applied movement is write-once (trg_guard_movement_reports_snapshot_guard, R10-B3), so the row read here is the one the patch must match.
  IF v_emp IS NOT NULL AND v_reverting THEN
    SELECT r.guard_id INTO v_mguard FROM public.guard_movement_reports r WHERE r.id = v_id;
    IF v_mguard IS DISTINCT FROM (v_emp->>'id')::uuid THEN
      RAISE EXCEPTION 'gm_commit_transition: the employee patch is for another guard than the movement''s' USING ERRCODE = '22023';
    END IF;
  END IF;

  -- ---- 1c. (#2885) an employee patch is only for an edge that APPLIES or REVERTS a movement ---------------------------------------------------
  -- Step 1b judges the applying edges and step 0 computed v_reverting; any other edge (a notes-only update with no review_status, pending -> needs_review, pending -> cancelled ...)
  -- used to reach step 2 and write whatever patch the payload carried: another guard's, with no apply witness and, for a service-role call with no user, no ledger note
  -- (system:unnoted). The app builds a patch only for an applying or a reverting plan (planEmployeePatch), so nothing legitimate is refused. After the step-1 UPDATE so a stale
  -- `from` still answers 'conflict'; raising here rolls that UPDATE back (22023, nothing written). It only refuses: no write was added.
  -- COALESCE: a notes-only update leaves v_to NULL, so the applying test answers NULL and NOT NULL would skip the refusal (fail OPEN).
  -- check_only (R2-B1) is exempt: its employee object is a status compare, not a patch (step 0 allowed only id + expected_status and skipped 0b, so v_reverting is false), and
  -- the cancel it guards is neither an applying nor a reverting edge.
  IF v_emp IS NOT NULL AND NOT v_check_only AND NOT v_reverting
     AND NOT COALESCE(v_from IN ('pending', 'needs_review') AND v_to IN ('acknowledged', 'flagged', 'borrowed'), false) THEN
    RAISE EXCEPTION 'gm_commit_transition: an employee patch is only for an edge that applies or reverts a movement' USING ERRCODE = '22023';
  END IF;

  -- ---- 2. the employee flip / revert (the row is already locked by step 0; any failure here rolls step 1 back) --------------
  -- check_only: nothing to write (no employees UPDATE, no licence ledger note).
  IF v_emp IS NOT NULL AND NOT v_check_only THEN
    -- NB: this UPDATE always lists detachment_id in SET (unchanged value when the key is absent), so any future
    -- `UPDATE OF detachment_id` trigger on employees would fire on every status-only transition. None exists today.
    IF NOT v_reverting THEN
      PERFORM public.licence_note_applied_op(v_id, NULL, (v_emp->>'id')::uuid);   -- provenance ledger: which operation made the change
    END IF;
    UPDATE public.employees e SET
      status        = CASE WHEN v_emp ? 'status'        THEN v_emp->>'status'                   ELSE e.status END,
      detachment_id = CASE WHEN v_unassigned IS NOT NULL      THEN NULL
                           WHEN v_emp ? 'detachment_id' THEN (v_emp->>'detachment_id')::uuid    ELSE e.detachment_id END
    WHERE e.id = (v_emp->>'id')::uuid;
    GET DIAGNOSTICS v_rows = ROW_COUNT;
    IF v_rows = 0 THEN
      -- Missing guard OR an RLS refusal (a 0-row UPDATE never says which): either way the transition must not half-apply.
      RAISE EXCEPTION 'gm_commit_transition: the guard record was not updated' USING ERRCODE = 'P0002';
    END IF;
  END IF;

  -- ---- 3. the linked RBTD walk-back (AO cancel): 0 rows is a result, not an error --------------------------------------
  IF v_linked IS NOT NULL THEN
    IF public.gm_apply_update(v_lid, 'back_to_duty', v_linked->'update') = 0 THEN
      -- R10-B1: the precheck above reads the linked row unlocked, so an editor can move it to back_to_duty after that check. For a caller the
      -- policy refuses (admin tier without Deployment edit), a 0-row result for a row that still exists as a back-to-duty request is that refusal,
      -- not a missing link: raise (rolls the parent back). A plain read, no lock (an RLS-filtered FOR UPDATE would skip the row).
      IF public.is_admin_tier() AND NOT public.can_edit_deployment_section() AND EXISTS (SELECT 1 FROM public.guard_movement_reports r WHERE r.id = v_lid AND r.movement_type = 'request_back_to_duty') THEN
        RAISE EXCEPTION 'gm_commit_transition: changing a back-to-duty request needs Deployment edit access' USING ERRCODE = '42501';
      END IF;
      v_link_result := 'not_found';
    ELSE
      v_link_result := 'updated';
      INSERT INTO public.guard_movement_transition_audit (movement_id, from_status, to_status, actor_id, actor_role, reason)
      VALUES (v_lid, v_laudit->>'from_status', v_laudit->>'to_status', (v_laudit->>'actor_id')::uuid,
              v_laudit->>'actor_role', v_laudit->>'reason');
    END IF;
  END IF;

  -- ---- 4. the parent's transition-audit row, same transaction ----------------------------------------------------------
  INSERT INTO public.guard_movement_transition_audit (movement_id, from_status, to_status, actor_id, actor_role, reason)
  VALUES (v_id, v_audit->>'from_status', v_audit->>'to_status', (v_audit->>'actor_id')::uuid,
          v_audit->>'actor_role',
          CASE WHEN v_lover AND v_reverting THEN concat_ws(' ', v_audit->>'reason', 'Licence override: ' || v_lreason) ELSE v_audit->>'reason' END);
  IF v_lover AND NOT v_reverting THEN
    UPDATE public.guard_movement_reports SET licence_override_reason = v_lreason, licence_override_by = auth.uid(), licence_override_at = now() WHERE id = v_id;   -- display only (D7)
    INSERT INTO public.guard_movement_transition_audit (movement_id, from_status, to_status, actor_id, actor_role, reason)
    VALUES (v_id, v_audit->>'from_status', v_audit->>'to_status', (v_audit->>'actor_id')::uuid, v_audit->>'actor_role', 'Licence override: ' || v_lreason);
  END IF;

  RETURN jsonb_build_object('status', 'committed', 'linked', v_link_result)
         || CASE WHEN v_unassigned IS NOT NULL THEN jsonb_build_object('store_closed_unassigned', v_unassigned) ELSE '{}'::jsonb END;
END
$function$;

REVOKE ALL ON FUNCTION public.gm_commit_transition(jsonb) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.gm_commit_transition(jsonb) TO service_role, authenticated;

-- ---------------------------------------------------------------------------------------------------------------------------------
-- 2. postcondition: the effect, or everything rolls back
-- ---------------------------------------------------------------------------------------------------------------------------------
-- replay-ok: reads the catalog only (pg_proc, aclexplode); no table rows are counted.
DO $post_gm_commit_guard_check_only$
DECLARE
  v_bad  text := '';
  r record;
BEGIN
  FOR r IN SELECT p.oid::regprocedure AS sig, p.proconfig, p.proacl, p.prosecdef, md5(p.prosrc) AS m FROM pg_proc p
            WHERE p.pronamespace = 'public'::regnamespace AND p.proname = 'gm_commit_transition' LOOP
    IF r.m <> 'b928d52290f30c9d0079b2e43a1374af' THEN v_bad := v_bad || r.sig || ' is not the new body; '; END IF;
    IF r.prosecdef THEN v_bad := v_bad || r.sig || ' became SECURITY DEFINER; '; END IF;
    IF r.proconfig IS NULL OR NOT (r.proconfig @> ARRAY['search_path=public, pg_temp', 'lock_timeout=5s']) THEN v_bad := v_bad || r.sig || ' lost a SET clause; '; END IF;
    IF r.proacl IS NOT NULL AND EXISTS (SELECT 1 FROM aclexplode(r.proacl) a WHERE a.grantee = 0 OR a.grantee IN (SELECT oid FROM pg_roles WHERE rolname = 'anon')) THEN
      v_bad := v_bad || r.sig || ' is executable by PUBLIC or anon; ';
    END IF;
    IF NOT has_function_privilege('authenticated', r.sig, 'EXECUTE') THEN v_bad := v_bad || r.sig || ' lost its authenticated EXECUTE; '; END IF;
    IF NOT has_function_privilege('service_role', r.sig, 'EXECUTE') THEN v_bad := v_bad || r.sig || ' lost its service_role EXECUTE; '; END IF;
  END LOOP;
  IF (SELECT count(*) FROM pg_proc WHERE pronamespace = 'public'::regnamespace AND proname = 'gm_commit_transition') <> 1 THEN
    v_bad := v_bad || 'gm_commit_transition is missing or overloaded; ';
  END IF;
  IF v_bad <> '' THEN
    RAISE EXCEPTION 'gm_commit_guard_check_only postcondition failed: %', v_bad;
  END IF;
END
$post_gm_commit_guard_check_only$;
