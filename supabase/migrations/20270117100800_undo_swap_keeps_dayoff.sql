-- Undoing a swap hands the guard back to a still-approved consecutive day-off that covers today (#2795), and a movement stamped with an applied_seq is the newer one when the
-- other has none (#2703).
--
-- #2795. BEFORE: gm_restore_guard_after_request_revert always wrote on_duty. A guard on an approved Monday-Tuesday consecutive day-off whose Tuesday swap was cancelled (or whose
-- approval was undone) was put on duty although the Monday request stayed approved and covered Tuesday; with an expired licence the same cancel was first judged by the day-off
-- return proof (licence_grant_reversal_request), a two-step proof of a return to duty. Owner rule, 2026-12-01: the undo returns the guard to a STILL-APPROVED consecutive day-off
-- request that covers today, whatever the licence state.
-- NOW:
--  1. gm_dayoff_restore_target (NEW, STABLE, SECURITY INVOKER): 'consecutive_day_off' when the request being reverted is a swap_day_off of the guard, the guard is on a day-off status now
--     (swap_day_off, or already consecutive_day_off when that request materialized after the swap: the write is then a no-op), the caller names no other store than the guard's own, and
--     ANOTHER consecutive_day_off request of the guard is approved, materialized (its movement applied and not cancelled / withdrawn) and covers today: start_date <= today <= start_date + 1
--     (PHT), the window the nightly return keeps a consecutive day-off for whatever end_date says. When the guard is on swap_day_off and a NEWER approved, materialized swap of the guard
--     owns that status (R1-B1: the status belongs to it, not to the swap being undone), the answer is 'swap_day_off': the undo leaves the newer swap's status alone. Else NULL. A request
--     that ended yesterday, or was cancelled, is not a target: those undos are unchanged (on_duty).
--  2. gm_revert_request_restoring_guard: after the licence issuer, it locks the guard row and, when the target is not NULL, writes status = that target (the store stays) and replies
--     {"status":"restored"}; else it calls gm_restore_guard_after_request_revert exactly as before. The movement delete, the audit row and the request update that follow are untouched.
--     gm_restore_guard_after_request_revert itself is NOT re-created: its signature, grants and body stay as they are (it still decides every other undo, always on_duty).
--  3. licence_grant_reversal_request: asks the same helper first and answers 'proceed' for a day-off destination: going back to a day-off is not a posting (licence_is_posting is false
--     for it), so nothing is proved, nothing is granted and an expired licence cannot refuse it. Everything else in it is unchanged.
-- WRITER INVENTORY (#2834): gm_revert_request_restoring_guard now UPDATEs employees.status itself (swap_day_off -> consecutive_day_off, status only). licence_status_change_mark records it
-- with prior_status = swap_day_off (the write is a no-op, and unrecorded, when the guard is already on consecutive_day_off); K3 (licence_dayoff_record_proof) accepts only a record whose
-- prior_status is on_duty, so this record can never prove a return: it fails closed, never open. The pgTAP writer-inventory sets of licence_guard_request_override.test.sql name it.
-- The ledger needs no write of its own: when the swap owns the live row, the status write swap_day_off -> consecutive_day_off is its exact inverse, so rule 2 of the licence trigger
-- on employees spends it and re-activates the consecutive request's row, which the nightly return later proves as before.
--
-- #2703. BEFORE: gm_commit_revert_checked (the single cancel) and bulk_undo_guard_movement_rows (the bulk undo) compared applied_seq only when BOTH movements carried one and otherwise
-- fell back to the audit time, which is the START of the writing transaction. A transaction that began before 20270109100240 but committed after it leaves an unstamped movement A whose
-- audit time is later than a stamped movement B that really applied after it, so cancelling A passed (and B was skipped for the live A). NOW: with exactly one side stamped the stamped
-- movement is the newer one; both stamped: the sequence decides (unchanged); both NULL: the audit-time rule (unchanged). The same rule is in lib/movements/status-transitions.ts
-- (newerLiveMovement, the application's own precheck).
--
-- #2885. BEFORE: a movement update that neither APPLIES nor REVERTS a movement (a pending movement updated with reviewer_notes only: no review_status; pending -> needs_review or
-- pending -> cancelled with a patch ...) still ran step 2 of gm_commit_transition's employee patch unchecked: it wrote the patch (even one naming ANOTHER guard), created no apply
-- witness and, for a service-role call with no user, no ledger note (system:unnoted). NOW: a new step 1c, after the step-1 optimistic-lock UPDATE (so a stale `from` still answers
-- 'conflict'), raises 22023 for an employee patch on an edge that is neither applying (step 1b's condition) nor v_reverting; the whole call rolls back. The body is the one of
-- 20270117100500 verbatim plus that check: it only refuses, it writes nothing new. The app builds a patch only for an applying or a reverting plan, so no caller is refused.
--
-- #2953 R9 (owner decision 2026-12-04): the snapshot columns of a movement (applied_to_status, prior_status, prior_detachment_id) are guarded by ONE BEFORE INSERT OR UPDATE trigger on the table
-- (section 5b), not by more predicates in gm_commit_transition: the same columns are written through gm_apply_update, a direct admin UPDATE and the linked update of step 3. Plus one step-1b
-- condition: an applying assignment_order / loan patch must carry detachment_id (R9-B4). gm_commit_transition's body changes by that condition only.
--
-- LIVE ORDER. Database objects only, no application dependency: the TypeScript change is a stricter read of the same rule and reads no new column. Apply with the owner's go (dry run
-- first inside begin; ... rollback;; never supabase db push).
--
-- BACKOUT (separate owner script, one transaction, md5-guarded): CREATE OR REPLACE the five functions below with the statements of their predecessors (gm_revert_request_restoring_guard:
-- 20261227100100, licence_grant_reversal_request: 20270113100200, gm_commit_revert_checked: 20270109100250, bulk_undo_guard_movement_rows: 20270112100000, gm_commit_transition:
-- 20270117100500, md5 f56a4350a44c9031035f9d9832497bfb), then DROP FUNCTION
-- public.gm_dayoff_restore_target(uuid, uuid, uuid, boolean) AFTER the two callers are replaced.
--
-- ONE transaction (SET LOCAL lock_timeout). Section 0 is a predecessor guard: it raises, changing nothing, unless the five replaced functions are exactly the bodies this migration
-- was written against (or the bodies this file writes: a re-run).
SET LOCAL lock_timeout = '5s';

-- ---- 0. predecessor guard ---------------------------------------------------------------------------------------------------------
-- replay-ok: compares the bodies of functions this repo's own migrations define; it names no production row and holds on a from-zero replay.
DO $guard_undo_swap_keeps_dayoff$
DECLARE
  r record;
  v_md5 text;
  v_n int;
BEGIN
  FOR r IN SELECT * FROM (VALUES
    ('gm_revert_request_restoring_guard', '35bd49ebeb7cdd65302e8dbbd260999e', '8610ddd48f9eacea68fbc5d3843a3755'),
    ('licence_grant_reversal_request', '795295930f1dfbea7c68c1ea0c759563', '054413a328a85c8851698a75695eb260'),
    ('gm_commit_revert_checked', '6dc4519d9cb3a8df05badbbfb33ba6bf', '7172234a6b39a48736e55dda6396f4c5'),
    ('bulk_undo_guard_movement_rows', '9b824e543df8c348bbf42acc679a8813', '90eb51b8081c7bd8a36c4500b164d4ca'),
    -- md5 of the text between the $function$ quotes (what pg_proc.prosrc holds): old = 20270117100500's body, new = this file's section 5 body (plus step 1c)
    ('gm_commit_transition', 'f56a4350a44c9031035f9d9832497bfb', '3bfc3298cf79e00707eec78e468627e8')
  ) AS t(fname, old_md5, new_md5)
  LOOP
    SELECT count(*), max(md5(p.prosrc)) INTO v_n, v_md5 FROM pg_proc p WHERE p.pronamespace = 'public'::regnamespace AND p.proname = r.fname;
    IF v_n <> 1 THEN
      RAISE EXCEPTION 'undo_swap_keeps_dayoff: % is missing or overloaded (nothing changed)', r.fname;
    END IF;
    IF v_md5 NOT IN (r.old_md5, r.new_md5) THEN
      RAISE EXCEPTION 'undo_swap_keeps_dayoff: % is not the body this migration was written against (md5 %): something else changed it, nothing was touched', r.fname, v_md5;
    END IF;
  END LOOP;
END
$guard_undo_swap_keeps_dayoff$;

-- ---------------------------------------------------------------------------------------------------------------------------------
-- 1. gm_dayoff_restore_target: where the undo of a swap sends the guard (NEW; INVOKER, so the caller's RLS applies to every read)
-- ---------------------------------------------------------------------------------------------------------------------------------
-- One row at most: the guard's own row (status swap_day_off or consecutive_day_off now, the store the caller names, if any, equal to it), the swap request being reverted, and a
-- materialized approved consecutive request of the guard, another request than the swap, that covers the PHT day (licence_posting_today, the day every licence path uses) as the
-- nightly return reads it: start_date .. start_date + 1. A cancelled request is not 'approved'; one that ended yesterday does not cover today; one whose movement was cancelled or
-- never applied did not put the guard on leave. The status answer keeps a NEWER live swap's ownership: (start_date, id) later than the swap being undone, approved, materialized, movement live; or a standalone
-- swap movement (no request needed) applied, live, not a duplicate, effective after the swap's start_date (licence_dayoff_owns_status with p_with_movements; the nightly #2663 skip). A newer swap owns the status only while it RUNS today (R3-B1): a swap request that
-- started today, a standalone swap effective today (effective_date <= today AND > yesterday, the nightly skip's own bound); one that ended yesterday leaves the status to the day-off covering today.
CREATE OR REPLACE FUNCTION public.gm_dayoff_restore_target(p_guard_id uuid, p_request_id uuid, p_restore_det uuid, p_restore_det_given boolean)
 RETURNS text
 LANGUAGE sql
 STABLE
 SET search_path TO 'public', 'pg_temp'
AS $function$
  SELECT CASE WHEN e.status = 'swap_day_off' AND (EXISTS (
                SELECT 1
                FROM   public.guard_requests n
                JOIN   public.guard_movement_reports nmv ON nmv.id = n.materialized_movement_id
                WHERE  n.subject_guard_id = e.id AND n.request_type = 'swap_day_off' AND n.status = 'approved'
                AND    (n.start_date, n.id) > (s.start_date, s.id)
                AND    n.start_date >= public.licence_posting_today()
                AND    nmv.guard_id = e.id AND nmv.applied_to_status AND nmv.review_status NOT IN ('cancelled', 'withdrawn'))
              OR  EXISTS (
                SELECT 1
                FROM   public.guard_movement_reports smv
                WHERE  smv.guard_id = e.id AND smv.movement_type = 'swap_day_off'
                AND    smv.applied_to_status AND smv.review_status NOT IN ('cancelled', 'withdrawn') AND smv.duplicate_of IS NULL
                AND    smv.effective_date > s.start_date
                AND    smv.effective_date <= public.licence_posting_today() AND smv.effective_date > public.licence_posting_today() - 1))
              THEN 'swap_day_off' ELSE 'consecutive_day_off' END
  FROM   public.employees e
  JOIN   public.guard_requests s ON s.id = p_request_id AND s.subject_guard_id = e.id AND s.request_type = 'swap_day_off'
  WHERE  e.id = p_guard_id
  AND    e.status IN ('swap_day_off', 'consecutive_day_off')
  AND    (NOT COALESCE(p_restore_det_given, false) OR p_restore_det IS NOT DISTINCT FROM e.detachment_id)
  AND    EXISTS (
           SELECT 1
           FROM   public.guard_requests c
           JOIN   public.guard_movement_reports mv ON mv.id = c.materialized_movement_id
           WHERE  c.subject_guard_id = e.id AND c.id <> s.id
           AND    c.request_type = 'consecutive_day_off' AND c.status = 'approved'
           AND    c.start_date <= public.licence_posting_today()
           AND    c.start_date + 1 >= public.licence_posting_today()
           AND    mv.guard_id = e.id AND mv.applied_to_status AND mv.review_status NOT IN ('cancelled', 'withdrawn'));
$function$;

-- ---------------------------------------------------------------------------------------------------------------------------------
-- 2. licence_grant_reversal_request: a day-off destination is not a posting (the statement of 20270113100200 plus one early answer)
-- ---------------------------------------------------------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.licence_grant_reversal_request(
  p_request_id uuid, p_guard_id uuid, p_restore_det uuid, p_restore_det_given boolean, p_unassign_if_store_closed boolean,
  p_reason text DEFAULT NULL, p_path text DEFAULT 'licence_grant_reversal_request')
RETURNS text
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = public, pg_temp
AS $$
DECLARE
  v_cs   text;
  v_cd   uuid;
  v_new  uuid;
  v_conf jsonb;
  v_type text;
  v_state text;
BEGIN
  IF (SELECT auth.uid()) IS NULL OR NOT public.is_active_user() OR NOT (SELECT public.is_admin_tier()) OR p_request_id IS NULL OR p_guard_id IS NULL THEN
    RETURN 'proceed';
  END IF;
  SELECT e.status, e.detachment_id INTO v_cs, v_cd FROM public.employees e WHERE e.id = p_guard_id FOR UPDATE;   -- guard first, the order of every writer
  IF NOT FOUND OR public.is_permanent_out_status(v_cs) THEN
    RETURN 'proceed';
  END IF;
  -- #2795: the swap's undo goes back to a consecutive day-off the guard is still approved for (the wrapper writes it): not a posting to duty, nothing to prove, no grant
  IF public.gm_dayoff_restore_target(p_guard_id, p_request_id, p_restore_det, p_restore_det_given) IS NOT NULL THEN
    RETURN 'proceed';
  END IF;
  v_new := CASE WHEN COALESCE(p_restore_det_given, false) THEN p_restore_det ELSE v_cd END;
  v_conf := public.gm_closed_store_conflict(v_cs, v_cd, 'on_duty', v_new);
  IF v_conf IS NOT NULL THEN
    IF NOT COALESCE(p_unassign_if_store_closed, false) THEN
      RETURN 'proceed';
    END IF;
    v_new := NULL;
  END IF;
  SELECT r.request_type INTO v_type FROM public.guard_requests r WHERE r.id = p_request_id;
  IF v_type IS NOT NULL AND v_type IN ('swap_day_off', 'consecutive_day_off') THEN
    IF NOT public.licence_is_posting(v_cs, v_cd, 'on_duty', v_new, false) THEN
      RETURN 'proceed';
    END IF;
    IF public.licence_dayoff_return_grant(p_request_id, p_guard_id, v_new, 'undo', p_path, (SELECT auth.uid())) = 'ok' THEN
      RETURN 'reversal';
    END IF;
    -- unproven (and defer, which counts as unproven here): the tail of licence_grant_reversal
    IF public.licence_posting_mode() <> 'enforce' THEN
      RETURN 'proceed';
    END IF;
    SELECT s.state INTO v_state FROM public.licence_posting_state(p_guard_id, public.licence_posting_today()) s;
    IF v_state IS NULL OR v_state NOT IN ('expired', 'missing') THEN
      RETURN 'proceed';
    END IF;
    RETURN CASE WHEN public.licence_grant_override(p_guard_id, 'on_duty', v_new, p_reason, p_path) = 'override' THEN 'override' ELSE 'refused' END;
  END IF;
  RETURN public.licence_grant_reversal(NULL, p_request_id, p_guard_id, 'on_duty', v_new, p_reason, p_path);
END
$$;

-- ---------------------------------------------------------------------------------------------------------------------------------
-- 3. gm_revert_request_restoring_guard: the restore step may write the covering day-off (the statement of 20261227100100 plus the branch)
-- ---------------------------------------------------------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.gm_revert_request_restoring_guard(p_request_id uuid, p_from_status text, p_update jsonb, p_audit jsonb, p_guard_id uuid, p_restore_det uuid, p_restore_det_given boolean, p_unassign_if_store_closed boolean DEFAULT false, p_licence_override_reason text DEFAULT NULL)
 RETURNS jsonb
 LANGUAGE plpgsql
 SET search_path TO 'public', 'pg_temp'
 SET lock_timeout TO '5s'
AS $function$
DECLARE
  v_to    text;
  v_key   text;
  v_set   text;
  v_rows  integer;
  v_reply jsonb;
  v_mid   uuid;
  v_kept  boolean := false;
  v_lres  text;
  v_lstate text;
  v_ldate date;
  v_dst   text;
BEGIN
  IF p_request_id IS NULL OR p_from_status IS NULL OR p_guard_id IS NULL THEN
    RAISE EXCEPTION 'gm_revert_request_restoring_guard: request, from status and guard are required' USING ERRCODE = '22023';
  END IF;
  IF p_update IS NULL OR jsonb_typeof(p_update) <> 'object' OR p_audit IS NULL OR jsonb_typeof(p_audit) <> 'object' THEN
    RAISE EXCEPTION 'gm_revert_request_restoring_guard: update and audit must be JSON objects' USING ERRCODE = '22023';
  END IF;
  SELECT k INTO v_key FROM jsonb_object_keys(p_update) AS k
   WHERE k <> ALL (ARRAY['status', 'approved_at', 'approved_by', 'cancelled_at', 'cancelled_by', 'cancelled_actor_role']) LIMIT 1;
  IF FOUND THEN
    RAISE EXCEPTION 'gm_revert_request_restoring_guard: column "%" is not updatable', v_key USING ERRCODE = '22023';
  END IF;
  v_to := p_update->>'status';
  IF NOT COALESCE((p_from_status, v_to) IN (('pending', 'cancelled'), ('flagged', 'cancelled'), ('approved', 'cancelled'), ('approved', 'pending')), false) THEN
    RAISE EXCEPTION 'gm_revert_request_restoring_guard: % -> % is not a reverting transition', p_from_status, v_to USING ERRCODE = '22023';
  END IF;
  SELECT string_agg(format('%I = n.%I', k, k), ', ') INTO v_set FROM jsonb_object_keys(p_update) AS k;

  BEGIN
    -- expired-licence duty block: the restore is a reversal, proven from the provenance ledger only; the issuer derives the FINAL tuple exactly as the
    -- inner function does (the inner function is unchanged and gets no grant). Refused: nothing written, the request keeps its status.
    v_lres := public.licence_grant_reversal_request(p_request_id, p_guard_id, p_restore_det, p_restore_det_given, p_unassign_if_store_closed, p_licence_override_reason, 'gm_revert_request_restoring_guard');
    IF v_lres = 'refused' THEN
      SELECT s.state, s.licence_expiry_date INTO v_lstate, v_ldate FROM public.licence_posting_state(p_guard_id, public.licence_posting_today()) s;
      RETURN jsonb_build_object('status', 'conflict', 'reason', 'licence_unprovable', 'licence_state', v_lstate, 'licence_expiry_date', v_ldate, 'can_override', public.licence_can_override());
    END IF;
    -- #2795 (owner rule 2026-12-01): undoing a swap gives the guard back to a still-approved consecutive day-off that covers today, not to duty. The guard row is locked
    -- first, the order of the inner function; a missing or RLS-hidden row leaves the answer to the inner function (P0002). Only the status is written: a day-off never moves the store.
    PERFORM 1 FROM public.employees e WHERE e.id = p_guard_id FOR UPDATE;
    IF FOUND THEN
      v_dst := public.gm_dayoff_restore_target(p_guard_id, p_request_id, p_restore_det, p_restore_det_given);
    END IF;
    IF v_dst IS NOT NULL THEN
      UPDATE public.employees e SET status = v_dst WHERE e.id = p_guard_id;
      GET DIAGNOSTICS v_rows = ROW_COUNT;
      IF v_rows = 0 THEN
        RAISE EXCEPTION 'gm_revert_request_restoring_guard: the guard record was not updated' USING ERRCODE = 'P0002';
      END IF;
      v_reply := jsonb_build_object('status', 'restored');
    ELSE
      v_reply := public.gm_restore_guard_after_request_revert(p_guard_id, p_restore_det, p_restore_det_given, p_unassign_if_store_closed);
    END IF;
    -- COALESCE: a NULL reply or status must fail CLOSED (return it, change nothing); a bare NOT IN would be NULL and fall through (R2-F4)
    IF COALESCE(v_reply->>'status', '') NOT IN ('restored', 'guard_out') THEN
      RETURN v_reply;   -- refused (store_closed): nothing was written, the request keeps its status
    END IF;

    EXECUTE format(
      'UPDATE public.guard_requests r SET %s FROM jsonb_populate_record(NULL::public.guard_requests, $1) n WHERE r.id = $2 AND r.status = $3', v_set)
      USING p_update, p_request_id, p_from_status;
    GET DIAGNOSTICS v_rows = ROW_COUNT;
    IF v_rows = 0 THEN
      RAISE EXCEPTION 'gm_revert_request_restoring_guard: the request is not in the expected state' USING ERRCODE = 'GM001';
    END IF;

    INSERT INTO public.guard_request_audit (request_id, from_status, to_status, actor_id, actor_role, reason)
    VALUES (p_request_id, p_from_status, v_to, (p_audit->>'actor_id')::uuid, p_audit->>'actor_role',
            CASE WHEN v_lres = 'override' THEN concat_ws(' ', p_audit->>'reason', 'Licence override: ' || btrim(p_licence_override_reason)) ELSE p_audit->>'reason' END);

    -- X1: the guard really was restored, so the movement the request had materialized goes too, and the request forgets it, in this same
    -- transaction. A guard_out reply keeps both (the movement is the record of what happened to a guard who is no longer active). Under the caller's
    -- RLS; a failing delete raises out of the call and rolls the restore and the request change back with it.
    IF v_reply->>'status' = 'restored' THEN
      SELECT r.materialized_movement_id INTO v_mid FROM public.guard_requests r WHERE r.id = p_request_id;
      IF v_mid IS NOT NULL THEN
        -- R1-F1: only a foreign_key_violation (an AWOL case or an arrival escalation still points at the movement) is absorbed, and only for this
        -- delete (the sub-block's implicit savepoint): the movement is kept, the revert commits, the reply says so. Anything else still rolls back all.
        v_rows := 0;
        BEGIN
          DELETE FROM public.guard_movement_reports m WHERE m.id = v_mid;
          GET DIAGNOSTICS v_rows = ROW_COUNT;
        EXCEPTION WHEN foreign_key_violation THEN
          v_kept := true;
        END;
        IF NOT v_kept OR v_to = 'pending' THEN
          UPDATE public.guard_requests r SET materialized_movement_id = NULL WHERE r.id = p_request_id AND r.materialized_movement_id IS NOT NULL;
        END IF;
        IF v_kept THEN
          v_reply := v_reply || jsonb_build_object('movement_kept', v_mid);
        ELSIF v_rows > 0 THEN
          v_reply := v_reply || jsonb_build_object('movement_deleted', v_mid);
        END IF;
      END IF;
    END IF;

    RETURN v_reply;
  EXCEPTION WHEN SQLSTATE 'GM001' THEN
    RETURN jsonb_build_object('status', 'conflict', 'reason', 'request_state');   -- the block's writes (the restore) were rolled back
  END;
END
$function$;

-- ---------------------------------------------------------------------------------------------------------------------------------
-- 4. #2703: gm_commit_revert_checked and bulk_undo_guard_movement_rows: with exactly one applied_seq, the stamped movement is the newer one
-- ---------------------------------------------------------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.gm_commit_revert_checked(p jsonb)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY INVOKER
SET search_path = public, pg_temp
SET lock_timeout = '5s'
AS $$
DECLARE
  v_mid        uuid;
  v_guard      uuid;
  v_created    timestamptz;
  v_seq        bigint;
  v_rev        timestamptz;
  v_applied    boolean;
  v_at         timestamptz;
  v_cur_status text;
  v_cur_det    uuid;
  v_ntype      text;
  v_ndate      date;
  v_mtype      text;
  v_mdet       uuid;
  v_mborrow    uuid;
  v_mguard     uuid;
  v_exp        jsonb := p->'expected_movement';
BEGIN
  IF auth.uid() IS NULL OR NOT COALESCE(public.is_active_user() AND public.is_admin_tier(), false) THEN
    RAISE EXCEPTION 'gm_commit_revert_checked: not authorized' USING ERRCODE = '42501';
  END IF;
  IF p IS NULL OR jsonb_typeof(p) IS DISTINCT FROM 'object' OR jsonb_typeof(p->'employee') IS DISTINCT FROM 'object' THEN
    RAISE EXCEPTION 'gm_commit_revert_checked: the payload must be a commit plan with an employee object' USING ERRCODE = '22023';
  END IF;
  v_mid := (p->>'id')::uuid;
  v_guard := (p->'employee'->>'id')::uuid;
  IF v_mid IS NULL OR v_guard IS NULL THEN
    RAISE EXCEPTION 'gm_commit_revert_checked: the payload must name a movement and a guard' USING ERRCODE = '22023';
  END IF;

  -- lock order: the guard's employees row first, then the movement rows (gm_commit_transition's own order)
  SELECT e.status, e.detachment_id INTO v_cur_status, v_cur_det FROM public.employees e WHERE e.id = v_guard FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'gm_commit_revert_checked: the guard record was not updated' USING ERRCODE = 'P0002';
  END IF;

  -- R2-B1 lock order: the movement row is locked AFTER the guard's employees row. A report edit that committed after the app read the record is seen
  -- here: the plan was built from the tuple in p.expected_movement, and a locked row that differs means the record was edited (nothing is written).
  SELECT r.created_at, r.reviewed_at, r.applied_to_status, r.movement_type, r.detachment_id, r.borrowed_to_detachment_id, r.guard_id, r.applied_seq
    INTO v_created, v_rev, v_applied, v_mtype, v_mdet, v_mborrow, v_mguard, v_seq
    FROM public.guard_movement_reports r WHERE r.id = v_mid FOR UPDATE;
  IF FOUND AND jsonb_typeof(v_exp) = 'object'
     AND (v_mtype IS DISTINCT FROM (v_exp->>'movement_type')
          OR v_mdet::text IS DISTINCT FROM (v_exp->>'detachment_id')
          OR v_mborrow::text IS DISTINCT FROM (v_exp->>'borrowed_to_detachment_id')
          OR v_mguard::text IS DISTINCT FROM (v_exp->>'guard_id')
          -- R3-B1: the apply order of the application the plan was built from. A report sent back to pending, moved elsewhere and acknowledged again
          -- leaves every field above unchanged but takes a new applied_seq (a legacy NULL that was re-applied is caught too: IS DISTINCT FROM).
          -- R4-B1: the key must be present (a plan without it skipped this comparison: fail closed); an explicit JSON null still matches a NULL row.
          OR NOT (v_exp ? 'applied_seq')
          OR v_seq::text IS DISTINCT FROM (v_exp->>'applied_seq')) THEN
    RETURN jsonb_build_object('status', 'conflict', 'reason', 'record_edited', 'current_status', v_cur_status, 'current_detachment_id', v_cur_det);   -- nothing was written
  END IF;
  IF FOUND AND v_applied IS TRUE AND v_created IS NOT NULL THEN
    SELECT coalesce(max(au.changed_at), v_rev, v_created) INTO v_at
      FROM public.guard_movement_audit au
     WHERE au.movement_id = v_mid
       AND ((au.op = 'insert' AND au.new_row->>'applied_to_status' = 'true')
            OR (au.op = 'update' AND au.old_row->>'applied_to_status' IS DISTINCT FROM 'true' AND au.new_row->>'applied_to_status' = 'true'));
    SELECT o.movement_type, o.effective_date INTO v_ntype, v_ndate
      FROM public.guard_movement_reports o
      CROSS JOIN LATERAL (
        SELECT coalesce((SELECT max(au.changed_at) FROM public.guard_movement_audit au
                          WHERE au.movement_id = o.id
                            AND ((au.op = 'insert' AND au.new_row->>'applied_to_status' = 'true')
                                 OR (au.op = 'update' AND au.old_row->>'applied_to_status' IS DISTINCT FROM 'true' AND au.new_row->>'applied_to_status' = 'true'))),
                        o.reviewed_at, o.created_at) AS t) a
     WHERE o.guard_id = v_guard AND o.id <> v_mid AND o.applied_to_status = true
       AND o.review_status NOT IN ('cancelled', 'withdrawn')
       AND (CASE WHEN o.applied_seq IS NOT NULL AND v_seq IS NOT NULL THEN o.applied_seq > v_seq   -- R2-B2: both carry the apply order: it decides
               WHEN o.applied_seq IS NOT NULL OR v_seq IS NOT NULL THEN o.applied_seq IS NOT NULL   -- #2703: exactly one is stamped: the stamped application followed the unstamped one
               ELSE a.t > v_at OR (a.t = v_at AND (o.created_at > v_created OR (o.created_at = v_created AND o.id > v_mid))) END)
     ORDER BY o.applied_seq DESC NULLS LAST, a.t DESC, o.created_at DESC, o.id DESC
     LIMIT 1;
    IF FOUND THEN
      RETURN jsonb_build_object('status', 'conflict', 'reason', 'newer_movement', 'newer_type', v_ntype, 'newer_date', v_ndate,
                                'current_status', v_cur_status, 'current_detachment_id', v_cur_det);   -- nothing was written
    END IF;
  END IF;

  RETURN public.gm_commit_transition(p);
END
$$;

CREATE OR REPLACE FUNCTION public.bulk_undo_guard_movement_rows(p_movement_ids uuid[], p_episode_ids uuid[], p_unassign_if_store_closed boolean DEFAULT false, p_licence_override_reason text DEFAULT NULL)
 RETURNS TABLE(o_movement_id uuid, o_undone boolean, o_skip_reason text, o_unassigned boolean, o_closed_store_id uuid, o_guard_id uuid)
 LANGUAGE plpgsql
 SET search_path TO 'public'
AS $function$
declare
  v_actor uuid := auth.uid();
  i int;
  v_mid uuid;
  v_epi uuid;
  v_guard uuid;
  v_prior_status text;
  v_prior_det uuid;
  v_mtype text;
  v_locked uuid[];
  v_stores uuid[];
  v_prev_lt text;
  v_cur_status text;
  v_cur_det uuid;
  v_conf jsonb;
  v_unassign boolean := coalesce(p_unassign_if_store_closed, false);
  v_lres text;
  v_fdet uuid;
  v_target text;
  v_adet uuid;
  v_bdet uuid;
  v_rev timestamptz;
  v_created timestamptz;
  v_applied_at timestamptz;
  v_seq bigint;
  v_moved boolean;
begin
  if v_actor is null then raise exception 'not authenticated'; end if;

  -- #1713: lock every guard this call can touch, in id order, BEFORE any movement row (the employee-then-movement order of every other writer).
  select array_agg(e.id order by e.id) into v_locked
    from (select e.id from public.employees e
           where e.id in (select r.guard_id from public.guard_movement_reports r where r.id = any(p_movement_ids))
           order by e.id for update) e;

  -- 3b-1: then the old stores the per-row check can lock, in id order (guard -> store -> movement, as every writer). The prior store of an
  -- assignment order is the one that would be restored; a guard who is permanently out and still names a store is the legacy arm of the check.
  -- Bounded to 5s for this one statement (restored right after): a store held by a termination in flight fails the whole call with 55P03.
  select array_agg(distinct s.det) into v_stores
    from (select r.prior_detachment_id as det
            from public.guard_movement_reports r
           where r.id = any(p_movement_ids) and r.movement_type = 'assignment_order' and r.review_status = 'acknowledged'
             and r.applied_to_status = true and r.prior_status is not null and r.prior_detachment_id is not null
          union
          select e.detachment_id
            from public.employees e
           where e.id in (select r.guard_id from public.guard_movement_reports r
                           where r.id = any(p_movement_ids) and r.review_status = 'acknowledged' and r.applied_to_status = true and r.prior_status is not null)
             and e.detachment_id is not null and public.is_permanent_out_status(e.status)) s;
  if cardinality(v_stores) > 0 then
    v_prev_lt := current_setting('lock_timeout');
    perform set_config('lock_timeout', '5s', true);
    perform 1 from public.detachments d where d.id = any(v_stores) order by d.id for share;
    perform set_config('lock_timeout', v_prev_lt, true);
  end if;

  for i in 1 .. coalesce(array_length(p_movement_ids, 1), 0) loop
    v_mid := p_movement_ids[i];
    v_epi := p_episode_ids[i];
    o_movement_id := v_mid; o_undone := false; o_skip_reason := null; o_unassigned := false; o_closed_store_id := null; o_guard_id := null;

    select r.guard_id, r.prior_status, r.prior_detachment_id, r.movement_type, r.detachment_id, r.borrowed_to_detachment_id, r.reviewed_at, r.created_at, r.applied_seq
      into v_guard, v_prior_status, v_prior_det, v_mtype, v_adet, v_bdet, v_rev, v_created, v_seq
      from public.guard_movement_reports r
     where r.id = v_mid and r.review_status = 'acknowledged' and r.applied_to_status = true
     for update;
    if not found then
      o_skip_reason := 'not_undoable';
      return next; continue;
    end if;
    o_guard_id := v_guard;   -- the movement row is deleted below, so the caller's audit trail needs the guard from here (R1-F2)

    -- A guard that was not locked above (edited between the read and this lock) is refused: never lock an employee after a movement.
    if v_guard is not null and v_guard <> all(coalesce(v_locked, '{}')) then
      raise exception using errcode = '55000', message = 'bulk undo: movement changed during the call, reload and try again';
    end if;

    -- #1752: skip a row whose guard has moved on. The guard is locked (above), so these reads are stable; nothing is written for a skipped row, and the
    -- check runs BEFORE the closed-store, licence, episode and delete steps. Three reasons, mirroring lib/movements/status-transitions.ts:
    --   (1) the guard no longer shows the state THIS movement left (appliedStateOf: status, plus the store for an assignment order / a loan);
    --   (2) the record was edited after it was applied (appliedStateEvidence 'edited': a post-apply update of movement_type / guard_id, or, ONLY for an
    --       assignment order / a loan, of detachment_id / borrowed_to_detachment_id, or an apply-time snapshot that differs from the row now in those
    --       fields; a status-only type never moved the store, so a store edit proves nothing there, #2685; only audit rows at or after the latest apply event count);
    --   (3) a newer live movement of the same guard exists (newerLiveMovement: applied, not cancelled / withdrawn, applied_seq higher when both carry it, else applied later; ties by created_at, id).
    if v_guard is not null then
      select e.status, e.detachment_id into v_cur_status, v_cur_det from public.employees e where e.id = v_guard;
      -- this movement's application time: its latest apply event on file, else reviewed_at, else created_at (R1-B3)
      select coalesce(max(au.changed_at), v_rev, v_created) into v_applied_at
        from public.guard_movement_audit au
       where au.movement_id = v_mid
         and ((au.op = 'insert' and au.new_row->>'applied_to_status' = 'true')
              or (au.op = 'update' and au.old_row->>'applied_to_status' is distinct from 'true' and au.new_row->>'applied_to_status' = 'true'));
      v_target := case v_mtype when 'request_back_to_duty' then null when 'assignment_order' then 'on_duty' when 'on_duty_borrowed' then 'borrowed' else v_mtype end;
      v_moved := (v_target is not null and v_cur_status is distinct from v_target)
              or (v_mtype = 'assignment_order' and v_cur_det is distinct from v_adet)
              or (v_mtype = 'on_duty_borrowed' and v_cur_det is distinct from coalesce(v_bdet, v_prior_det));
      if not v_moved then
        with a as (
          select au.op, au.changed_fields,
                 au.old_row->>'applied_to_status' as old_applied, au.new_row->>'applied_to_status' as new_applied,
                 au.new_row->>'movement_type' as n_type, au.new_row->>'detachment_id' as n_det, au.new_row->>'borrowed_to_detachment_id' as n_bor, au.new_row->>'guard_id' as n_guard,
                 row_number() over (order by au.changed_at, case au.op when 'insert' then 0 when 'update' then 1 else 2 end, au.id) as rn
            from public.guard_movement_audit au where au.movement_id = v_mid),
        k as (
          select max(a.rn) as rn from a
           where (a.op = 'insert' and a.new_applied = 'true') or (a.op = 'update' and a.old_applied is distinct from 'true' and a.new_applied = 'true'))
        select exists (select 1 from a, k where a.rn >= k.rn and a.op = 'update' and a.old_applied = 'true'
                          and (a.changed_fields && array['movement_type', 'guard_id']
                               or (v_mtype in ('assignment_order', 'on_duty_borrowed') and a.changed_fields && array['detachment_id', 'borrowed_to_detachment_id'])))
            or exists (select 1 from a, k where a.rn = k.rn
                          and (a.n_type is distinct from v_mtype
                               or (v_mtype in ('assignment_order', 'on_duty_borrowed') and (a.n_det is distinct from v_adet::text or a.n_bor is distinct from v_bdet::text))
                               or a.n_guard is distinct from v_guard::text))
          into v_moved;
      end if;
      if not v_moved then
        select exists (select 1 from public.guard_movement_reports o
                        where o.guard_id = v_guard and o.id <> v_mid and o.applied_to_status = true
                          and o.review_status not in ('cancelled', 'withdrawn')
                          and (case when o.applied_seq is not null and v_seq is not null then o.applied_seq > v_seq   -- R2-B2: both carry the apply order: it decides
                               when o.applied_seq is not null or v_seq is not null then o.applied_seq is not null   -- #2703: exactly one is stamped: the stamped application followed the unstamped one
                               else (coalesce((select max(au.changed_at) from public.guard_movement_audit au
                                          where au.movement_id = o.id
                                            and ((au.op = 'insert' and au.new_row->>'applied_to_status' = 'true')
                                                 or (au.op = 'update' and au.old_row->>'applied_to_status' is distinct from 'true' and au.new_row->>'applied_to_status' = 'true'))),
                                        o.reviewed_at, o.created_at) > v_applied_at
                               or (coalesce((select max(au.changed_at) from public.guard_movement_audit au
                                              where au.movement_id = o.id
                                                and ((au.op = 'insert' and au.new_row->>'applied_to_status' = 'true')
                                                     or (au.op = 'update' and au.old_row->>'applied_to_status' is distinct from 'true' and au.new_row->>'applied_to_status' = 'true'))),
                                            o.reviewed_at, o.created_at) = v_applied_at
                                   and (o.created_at > v_created or (o.created_at = v_created and o.id > v_mid)))) end))
          into v_moved;
      end if;
      if v_moved then
        o_skip_reason := 'guard_moved';
        return next; continue;
      end if;
    end if;

    -- Would restoring prior_status (and, for an assignment order, the prior store) NEWLY put the guard on a terminated store?
    v_conf := null;
    if v_prior_status is not null then
      select e.status, e.detachment_id into v_cur_status, v_cur_det from public.employees e where e.id = v_guard;
      v_conf := public.gm_closed_store_conflict(v_cur_status, v_cur_det, v_prior_status,
                                                case when v_mtype = 'assignment_order' then v_prior_det else v_cur_det end);
    end if;
    if v_conf is not null then
      o_closed_store_id := (v_conf->>'detachment_id')::uuid;
      if not v_unassign then
        -- nothing is changed for this row: no employee write, no episode repair, no movement delete
        o_skip_reason := 'store_closed';
        return next; continue;
      end if;
      o_unassigned := true;
    end if;

    -- expired-licence duty block: the restore is a reversal, proven from the provenance ledger only (never from the movement row). A blocked person
    -- with no provenance and no valid batch reason is skipped (nothing written for the row), never an error for the batch.
    if v_prior_status is not null then
      v_fdet := case when o_unassigned then null when v_mtype = 'assignment_order' then v_prior_det else v_cur_det end;
      v_lres := public.licence_grant_reversal(v_mid, null, v_guard, v_prior_status, v_fdet, p_licence_override_reason, 'bulk_undo_guard_movement_rows');
      if v_lres = 'refused' then
        o_unassigned := false;
        o_skip_reason := 'licence_blocked';
        return next; continue;
      end if;
    end if;

    if v_prior_status is not null then
      if o_unassigned then
        update public.employees set status = v_prior_status, detachment_id = null where id = v_guard;
      elsif v_mtype = 'assignment_order' then
        update public.employees set status = v_prior_status, detachment_id = v_prior_det where id = v_guard;
      else
        update public.employees set status = v_prior_status where id = v_guard;
      end if;
    end if;

    if v_epi is not null then
      delete from public.employee_employment_episodes
       where employee_id = v_guard and exit_reason is null;
      update public.employee_employment_episodes
         set exit_reason = null, end_date = null, detachment_id = null, position = null,
             exit_sub_reason = null, exit_movement_id = null
       where id = v_epi;
    end if;

    delete from public.guard_movement_reports where id = v_mid;
    o_undone := true;
    return next;
  end loop;
end;
$function$;

-- ---------------------------------------------------------------------------------------------------------------------------------
-- 5. #2885: gm_commit_transition refuses an employee patch on an edge that neither applies nor reverts (the statement of 20270117100500 plus step 1c)
-- ---------------------------------------------------------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.gm_commit_transition(p jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SET search_path TO 'public', 'pg_temp'
 SET lock_timeout TO '5s'
AS $function$
DECLARE
  v_allowed_employee constant text[] := ARRAY['id', 'status', 'detachment_id', 'expected_status', 'expected_detachment_id',
                                         'unassign_if_store_closed', 'licence_override_reason'];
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
  IF v_emp IS NOT NULL AND NOT v_reverting
     AND NOT COALESCE(v_from IN ('pending', 'needs_review') AND v_to IN ('acknowledged', 'flagged', 'borrowed'), false) THEN
    RAISE EXCEPTION 'gm_commit_transition: an employee patch is only for an edge that applies or reverts a movement' USING ERRCODE = '22023';
  END IF;

  -- ---- 2. the employee flip / revert (the row is already locked by step 0; any failure here rolls step 1 back) --------------
  IF v_emp IS NOT NULL THEN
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

-- ---------------------------------------------------------------------------------------------------------------------------------
-- 5b. R9-B1/B2/B3 (#2953, owner decision 2026-12-04): the snapshot columns are guarded in the TABLE
-- ---------------------------------------------------------------------------------------------------------------------------------
-- applied_to_status / prior_status / prior_detachment_id are what a later cancel trusts to put the guard back. They are writable by gm_commit_transition (step 1 and the linked update of
-- step 3, both through gm_apply_update), by gm_apply_update itself (SECURITY INVOKER, granted to authenticated) and by a direct UPDATE under "gmv: admin update", so every per-edge predicate
-- added to the RPC left another route open (R9-B1: a notes edit clearing the flag; R9-B2: the back-to-duty approval exception replacing an applied movement's prior_status; R9-B3: the
-- linked update marking a request applied). One rule in the table instead. Writer inventory: every legit session writer is one of (UPDATE) the applying edge, the undo to pending, the
-- request_back_to_duty approval / undo of the approval; (INSERT) gm_file_movement, bulk_apply_guard_movement, createEmployee's new_guard row.
-- WHO IS JUDGED: current_user in (authenticated, anon), the born-state gate's pattern for an INVOKER guard (20270115100300): every SECURITY DEFINER writer (materialize_one_request, the roster
-- reseed, apply_awol_unverified, close_stale_leave_returns ...), service_role and migrations / the owner's SQL pass. gm_commit_transition and gm_apply_update are INVOKER, so a session caller of
-- either is judged on every write they make.
-- UPDATE (only when one of the three columns or guard_id changes; the trigger is UPDATE OF those columns): guard_id of an APPLIED movement is write-once for a session role (R10-B3); the snapshot is refused unless it is
--   (a) the undo to pending: acknowledged / flagged -> pending with the flag false and both prior columns null (all three cleared together);
--   (b) the applying edge: pending / needs_review -> acknowledged / flagged / borrowed, the flag turning true, prior_status and prior_detachment_id EQUAL to the guard's employees row now
--       (gm_commit_transition holds that row's lock and writes the employee after this UPDATE, so it is the state the movement applies from);
--   (c) a request_back_to_duty with the flag untouched (false) and prior_detachment_id untouched: pending / flagged / back_to_duty -> approved_back_to_duty (any prior_status: the leave it
--       returns from; buildLinkedReversal sets it on the AO-cancel walk-back), or approved_back_to_duty -> pending clearing prior_status.
-- Everything else is refused (22023, the code the RPC's own checks raise): clearing the flag on a notes edit, changing the prior state of an applied row, a prior_status on any other type,
-- a flag set off the applying edge, a snapshot that is not the guard's.
-- INSERT: no snapshot, or the flag true on an acknowledged / flagged / deployed / borrowed row whose prior_status and prior_detachment_id equal the guard's row now (gm_file_movement,
-- bulk_apply_guard_movement), or a new_guard with the flag true and no prior state (createEmployee); a prior state without the flag is refused.
-- BACKOUT: DROP TRIGGER trg_guard_movement_reports_snapshot_guard ON public.guard_movement_reports; DROP FUNCTION public.guard_movement_reports_snapshot_guard();
CREATE OR REPLACE FUNCTION public.guard_movement_reports_snapshot_guard()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_oa     boolean;
  v_na     boolean;
  v_status text;
  v_det    uuid;
  v_found  boolean;
BEGIN
  IF current_user NOT IN ('authenticated', 'anon') THEN
    RETURN NEW;   -- definer functions, service_role, migrations and the owner's SQL
  END IF;

  v_na := COALESCE(NEW.applied_to_status, false);

  IF TG_OP = 'INSERT' THEN
    IF NOT v_na AND NEW.prior_status IS NULL AND NEW.prior_detachment_id IS NULL THEN RETURN NEW; END IF;
    IF v_na AND NEW.review_status IN ('acknowledged', 'flagged', 'deployed', 'borrowed') THEN
      IF NEW.movement_type = 'new_guard' AND NEW.prior_status IS NULL AND NEW.prior_detachment_id IS NULL THEN RETURN NEW; END IF;
      SELECT true, e.status, e.detachment_id INTO v_found, v_status, v_det FROM public.employees e WHERE e.id = NEW.guard_id;
      IF COALESCE(v_found, false) AND NEW.prior_status IS NOT DISTINCT FROM v_status AND NEW.prior_detachment_id IS NOT DISTINCT FROM v_det THEN RETURN NEW; END IF;
    END IF;
    RAISE EXCEPTION '%', 'guard_movement_snapshot: a movement may carry the applied flag and a prior state only when it records the guard''s own state at the time it applies' USING ERRCODE = '22023';
  END IF;

  v_oa := COALESCE(OLD.applied_to_status, false);

  -- (R10-B3) the snapshot of an applied movement belongs to ITS guard: re-pointing the row would let a cancel write that guard's prior status onto another (write-once while applied; a pending row stays editable)
  IF v_oa AND NEW.guard_id IS DISTINCT FROM OLD.guard_id THEN
    RAISE EXCEPTION '%', 'guard_movement_snapshot: the guard of an applied movement cannot be changed (its prior state belongs to that guard)' USING ERRCODE = '22023';
  END IF;

  IF v_na = v_oa AND NEW.prior_status IS NOT DISTINCT FROM OLD.prior_status AND NEW.prior_detachment_id IS NOT DISTINCT FROM OLD.prior_detachment_id THEN
    RETURN NEW;   -- the snapshot is not changing (false <-> null is not a change)
  END IF;

  -- (a) the undo to pending clears all three together
  IF OLD.review_status IN ('acknowledged', 'flagged') AND NEW.review_status = 'pending'
     AND NOT v_na AND NEW.prior_status IS NULL AND NEW.prior_detachment_id IS NULL THEN
    RETURN NEW;
  END IF;

  -- (b) the applying edge records the guard's row as it is now
  IF NOT v_oa AND v_na AND OLD.review_status IN ('pending', 'needs_review') AND NEW.review_status IN ('acknowledged', 'flagged', 'borrowed') THEN
    SELECT true, e.status, e.detachment_id INTO v_found, v_status, v_det FROM public.employees e WHERE e.id = NEW.guard_id;
    IF COALESCE(v_found, false) AND NEW.prior_status IS NOT DISTINCT FROM v_status AND NEW.prior_detachment_id IS NOT DISTINCT FROM v_det THEN
      RETURN NEW;
    END IF;
  END IF;

  -- (c) a request_back_to_duty keeps the leave it returns from on its approval, never an applied flag and never a store
  IF NOT v_oa AND NOT v_na AND OLD.movement_type = 'request_back_to_duty' AND NEW.movement_type = 'request_back_to_duty'
     AND NEW.prior_detachment_id IS NOT DISTINCT FROM OLD.prior_detachment_id THEN
    IF OLD.review_status IN ('pending', 'flagged', 'back_to_duty') AND NEW.review_status = 'approved_back_to_duty' THEN RETURN NEW; END IF;
    IF OLD.review_status = 'approved_back_to_duty' AND NEW.review_status = 'pending' AND NEW.prior_status IS NULL THEN RETURN NEW; END IF;
  END IF;

  RAISE EXCEPTION '%', 'guard_movement_snapshot: the applied flag and the prior state of a movement change only when it is applied, undone to pending or (a back-to-duty request) approved' USING ERRCODE = '22023';
END
$$;
REVOKE ALL ON FUNCTION public.guard_movement_reports_snapshot_guard() FROM PUBLIC, anon, authenticated, service_role;   -- trigger-only: no EXECUTE for anybody (the firing needs none)
COMMENT ON FUNCTION public.guard_movement_reports_snapshot_guard() IS 'BEFORE INSERT OR UPDATE OF (applied_to_status, prior_status, prior_detachment_id, guard_id) guard on guard_movement_reports (#2953 R9, R10-B3): guard_id of an applied movement is write-once for a session role (22023; a pending row stays editable); a session role (authenticated / anon) may change the snapshot a cancel trusts only on the applying edge (prior = the guard''s row now), the undo to pending (all three cleared) or a request_back_to_duty approval / undo of it (prior_status only); inserts only as gm_file_movement / bulk apply / new_guard write them; else 22023. SECURITY INVOKER (current_user is the caller): definer functions, service_role and migrations pass.';

DO $trg_snapshot$
BEGIN
  DROP TRIGGER IF EXISTS trg_guard_movement_reports_snapshot_guard ON public.guard_movement_reports;
  CREATE TRIGGER trg_guard_movement_reports_snapshot_guard
    BEFORE INSERT OR UPDATE OF applied_to_status, prior_status, prior_detachment_id, guard_id ON public.guard_movement_reports
    FOR EACH ROW EXECUTE FUNCTION public.guard_movement_reports_snapshot_guard();
END
$trg_snapshot$;

-- ---------------------------------------------------------------------------------------------------------------------------------
-- 6. grants (CREATE OR REPLACE keeps them and the comments; restated so the file stands alone)
-- ---------------------------------------------------------------------------------------------------------------------------------
REVOKE ALL ON FUNCTION public.gm_dayoff_restore_target(uuid, uuid, uuid, boolean) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.gm_dayoff_restore_target(uuid, uuid, uuid, boolean) TO authenticated, service_role;
COMMENT ON FUNCTION public.gm_dayoff_restore_target(uuid, uuid, uuid, boolean) IS 'Where the undo of a swap sends the guard (#2795): consecutive_day_off when the request being reverted is a swap_day_off of the guard, the guard is on swap_day_off or consecutive_day_off, the caller names no other store than the guard''s own, and another consecutive_day_off request of the guard is approved, materialized (movement applied, not cancelled / withdrawn) and covers today (PHT, start_date .. start_date + 1, as the nightly return); swap_day_off when a newer approved, materialized swap owns the guard''s status (left alone); else NULL (the undo goes on duty as before). SECURITY INVOKER, STABLE: read by gm_revert_request_restoring_guard and licence_grant_reversal_request.';
REVOKE ALL ON FUNCTION public.licence_grant_reversal_request(uuid, uuid, uuid, boolean, boolean, text, text) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.licence_grant_reversal_request(uuid, uuid, uuid, boolean, boolean, text, text) TO authenticated, service_role;
REVOKE ALL ON FUNCTION public.gm_revert_request_restoring_guard(uuid, text, jsonb, jsonb, uuid, uuid, boolean, boolean, text) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.gm_revert_request_restoring_guard(uuid, text, jsonb, jsonb, uuid, uuid, boolean, boolean, text) TO service_role, authenticated;
REVOKE ALL ON FUNCTION public.gm_commit_revert_checked(jsonb) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.gm_commit_revert_checked(jsonb) TO authenticated;
REVOKE ALL ON FUNCTION public.bulk_undo_guard_movement_rows(uuid[], uuid[], boolean, text) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.bulk_undo_guard_movement_rows(uuid[], uuid[], boolean, text) TO service_role, authenticated;
REVOKE ALL ON FUNCTION public.gm_commit_transition(jsonb) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.gm_commit_transition(jsonb) TO service_role, authenticated;

-- ---------------------------------------------------------------------------------------------------------------------------------
-- 7. postcondition: the effect, or everything rolls back
-- ---------------------------------------------------------------------------------------------------------------------------------
-- replay-ok: reads the catalog only (pg_proc, aclexplode); no table rows are counted.
DO $post_undo_swap_keeps_dayoff$
DECLARE
  v_bad  text := '';
  v_me   oid := (SELECT oid FROM pg_roles WHERE rolname = current_user);
  r record;
  v_src text;
BEGIN
  FOR r IN SELECT p.oid::regprocedure AS sig, p.proname, p.proconfig, p.proacl, p.prosecdef, p.proowner FROM pg_proc p
            WHERE p.pronamespace = 'public'::regnamespace
              AND p.proname IN ('gm_dayoff_restore_target', 'licence_grant_reversal_request', 'gm_revert_request_restoring_guard', 'gm_commit_revert_checked', 'bulk_undo_guard_movement_rows', 'gm_commit_transition') LOOP
    IF r.prosecdef IS DISTINCT FROM (r.proname = 'licence_grant_reversal_request') THEN v_bad := v_bad || r.sig || ' changed its SECURITY DEFINER / INVOKER mode; '; END IF;
    IF r.proconfig IS NULL OR NOT EXISTS (SELECT 1 FROM unnest(r.proconfig) c WHERE c LIKE 'search_path=%') THEN v_bad := v_bad || r.sig || ' lost its search_path; '; END IF;
    IF r.proowner <> v_me THEN v_bad := v_bad || r.sig || ' is not owned by the migration role; '; END IF;
    IF r.proacl IS NOT NULL AND EXISTS (SELECT 1 FROM aclexplode(r.proacl) a WHERE a.grantee = 0 OR a.grantee IN (SELECT oid FROM pg_roles WHERE rolname = 'anon')) THEN
      v_bad := v_bad || r.sig || ' is executable by PUBLIC or anon; ';
    END IF;
    IF NOT has_function_privilege('authenticated', r.sig, 'EXECUTE') THEN v_bad := v_bad || r.sig || ' lost its authenticated EXECUTE; '; END IF;
    IF r.proname = 'gm_commit_revert_checked' AND has_function_privilege('service_role', r.sig, 'EXECUTE') THEN v_bad := v_bad || r.sig || ' is executable by service_role; '; END IF;
    IF r.proname <> 'gm_commit_revert_checked' AND NOT has_function_privilege('service_role', r.sig, 'EXECUTE') THEN v_bad := v_bad || r.sig || ' lost its service_role EXECUTE; '; END IF;
  END LOOP;
  IF (SELECT count(*) FROM pg_proc WHERE pronamespace = 'public'::regnamespace
        AND proname IN ('gm_dayoff_restore_target', 'licence_grant_reversal_request', 'gm_revert_request_restoring_guard', 'gm_commit_revert_checked', 'bulk_undo_guard_movement_rows', 'gm_commit_transition')) <> 6 THEN
    v_bad := v_bad || 'a function is missing or overloaded; ';
  END IF;
  SELECT prosrc INTO v_src FROM pg_proc WHERE pronamespace = 'public'::regnamespace AND proname = 'gm_revert_request_restoring_guard';
  IF v_src NOT LIKE '%gm_dayoff_restore_target(p_guard_id, p_request_id, p_restore_det, p_restore_det_given)%' THEN v_bad := v_bad || 'gm_revert_request_restoring_guard is not the new body; '; END IF;
  SELECT prosrc INTO v_src FROM pg_proc WHERE pronamespace = 'public'::regnamespace AND proname = 'licence_grant_reversal_request';
  IF v_src NOT LIKE '%gm_dayoff_restore_target(p_guard_id, p_request_id, p_restore_det, p_restore_det_given) IS NOT NULL%' THEN v_bad := v_bad || 'licence_grant_reversal_request is not the new body; '; END IF;
  SELECT prosrc INTO v_src FROM pg_proc WHERE pronamespace = 'public'::regnamespace AND proname = 'gm_commit_revert_checked';
  IF v_src NOT LIKE '%#2703%' THEN v_bad := v_bad || 'gm_commit_revert_checked is not the new body; '; END IF;
  SELECT prosrc INTO v_src FROM pg_proc WHERE pronamespace = 'public'::regnamespace AND proname = 'bulk_undo_guard_movement_rows';
  IF v_src NOT LIKE '%#2703%' THEN v_bad := v_bad || 'bulk_undo_guard_movement_rows is not the new body; '; END IF;
  SELECT prosrc INTO v_src FROM pg_proc WHERE pronamespace = 'public'::regnamespace AND proname = 'gm_commit_transition';
  IF v_src NOT LIKE '%an employee patch is only for an edge that applies or reverts a movement%' THEN v_bad := v_bad || 'gm_commit_transition is not the new body; '; END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_trigger tg JOIN pg_proc p ON p.oid = tg.tgfoid
                  WHERE tg.tgrelid = 'public.guard_movement_reports'::regclass AND tg.tgname = 'trg_guard_movement_reports_snapshot_guard' AND tg.tgenabled = 'O'
                    AND (tg.tgtype & 1) = 1 AND (tg.tgtype & 2) = 2 AND (tg.tgtype & 4) = 4 AND (tg.tgtype & 16) = 16
                    AND NOT p.prosecdef AND p.proconfig @> ARRAY['search_path=public, pg_temp']) THEN
    v_bad := v_bad || 'the snapshot guard trigger is missing, disabled or not an INVOKER BEFORE INSERT OR UPDATE row trigger; ';
  END IF;
  IF has_function_privilege('authenticated', 'public.guard_movement_reports_snapshot_guard()', 'EXECUTE') OR has_function_privilege('anon', 'public.guard_movement_reports_snapshot_guard()', 'EXECUTE') THEN
    v_bad := v_bad || 'the snapshot guard function is executable by authenticated / anon; ';
  END IF;
  IF v_bad <> '' THEN
    RAISE EXCEPTION 'undo_swap_keeps_dayoff postcondition failed: %', v_bad;
  END IF;
END
$post_undo_swap_keeps_dayoff$;
