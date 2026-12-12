-- #2900 PR 6, file A (compatible; applied BEFORE the merge with the owner's go): gm_submit_movement, the one door for a pending movement row (a supervisor's filing of any supervisor-filable
-- type, an admin's request_back_to_duty). It replaces the direct INSERT of lib/movements/submit.ts (the non-RPC branch). The table INSERT grant and policies are NOT touched (PR 8).
--   1. gm_input_columns(p_op, p_type) gains op 'submit', edited IN PLACE (the 'file' lists PR 5 wrote stay byte for byte): new_guard has no list; request_back_to_duty has its own (BASE + attachments +
--      the rbtd_* keys parseMovementPayload serializes, incl. the two derived ones); every other type = its 'file' list without any ao_* column (so ao_control_no is refused; training_warning stays).
--   2. gm_supervisor_filable_type(text): SQL twin of SUPERVISOR_FILABLE_MOVEMENT_TYPES / canSupervisorFileMovement (vitest pins the two lists equal). Owner-only.
--   3. _gm_rbtd_discipline(jsonb): SQL twin of countRbtdViolations + requiredThirdDayUpdates + mapLeaveTypeForCompliance (lib/leave/compliance.ts), the duration rule of submit.ts (rbtdLeaveDurationDays) and the
--      prior-AWOL fact (an acknowledged awol_confirmed row of the guard). Owner-only. Parity pinned by supabase/tests/gm_submit_movement.test.sql and lib/movements/__tests__/file-input-columns.test.ts (both read one case table).
--   4. gm_submit_movement(p_row jsonb): gate FIRST (admin tier: _gm_require('deployment_edit'); anyone else: _gm_require('supervisor_file', guard, detachment) AND a supervisor-filable type
--      AND, for request_back_to_duty, can_file_rbtd_for_guard), then the guard row FOR UPDATE and every fact from the locked rows (the gate is repeated after the lock for admins too, R1-B5). Positive key list (gm_input_columns('submit', type)), owned columns refused
--      by name (22023: duplicate_of, source_leave_application_id, applied_seq, reviewer_id, ...), any applied state refused, new_guard / ao_control_no refused. Accepted facts: photo_urls, training_warning (AO only,
--      exactly 8 keys), rbtd_ias_record_id (null passes; otherwise an unvoided ias_records row of the SAME guard). The type-specific rules of parseMovementPayload are repeated in SQL (R1-B4: end date required, end not before start,
--      paternity / maternity caps, the back-to-duty recommendation; pinned by a vitest). Derived, a caller value overwritten: submitted_by = auth.uid(), created_at = clock_timestamp() (R1-B2), the standard duplicate note
--      (R1-B6: no note argument), the RBTD leave type / start / end / third-day update count (R1-B1: from the guard's active leave and its own leave_3rd_day_status rows, the source the form reads; the leave may be flagged while still applied, a closer counts by application order: R2-B1, R2-B2, R2-B3), review_status (pending, or
--      needs_review when the duplicate probe or an enforced licence hold says so), applied_to_status = false, duplicate_of (oldest canonical live match by created_at, id: same guard / type / date / store, not a
--      system-filed AO or loan; never a chain, never itself, never another guard's row), rbtd_violation_count and rbtd_is_discipline_case. Kept: terminal-guard block and the assignment-order blocking-tag check (tags FOR
--      SHARE under the guard lock, fail closed). The one-open-RBTD unique index still raises 23505. Rev 3.4 of the plan: a caller duplicate_of key is refused, so no chain, no self-original, no foreign original.
--      The movement_submit quota (lib/rate-limit/limits.ts: 300 per 3600 s per user, bucket 'movement_submit:user:<uid>') is consumed HERE, once per committed filing (R1-B7); a spent quota raises 54000 'rate_limited'.
--      SECURITY DEFINER, search_path = public, pg_temp, lock_timeout 5s, EXECUTE for authenticated only (PUBLIC and anon revoked).
--   5. gm_rbtd_active_leave(uuid) (R2-B2, R3-B1, R3-B2, R3-F1: the guard's active leave, one DEFINER rule shared with the back-to-duty form) and the trigger guard_leave_3rd_day_same_guard (R2-B3: a leave_3rd_day_status row names its parent's guard; new writes only).
-- PREVIOUS DEPLOY: unaffected (nothing it calls changes; it direct-INSERTs until PR 8). BACKOUT (revert the app commit first): DROP FUNCTION public.gm_submit_movement(jsonb), public._gm_rbtd_discipline(jsonb),
--   public.gm_supervisor_filable_type(text), public.gm_rbtd_active_leave(uuid); DROP TRIGGER trg_leave_3rd_day_same_guard ON public.leave_3rd_day_status + DROP FUNCTION public.guard_leave_3rd_day_same_guard(); gm_input_columns: restore PR 5's 'IF p_op IS DISTINCT FROM ''file''' block (20270128120000 lines 95-97).
SET LOCAL lock_timeout = '5s';

-- ---- 0. prelude: raises, changing nothing, unless everything this file relies on exists ----
-- replay-ok: reads only functions this repo's own migrations define.
DO $pre_gsm$
DECLARE
  r record;
BEGIN
  FOR r IN SELECT * FROM (VALUES
    ('_gm_require(text, uuid, uuid)'), ('can_file_movement_for_guard(uuid, uuid)'), ('can_file_rbtd_for_guard(uuid)'), ('has_blocking_tag(uuid)'), ('is_permanent_out_status(text)'),
    ('licence_is_posting(text, uuid, text, uuid, boolean)'), ('licence_posting_state(uuid, date)'), ('licence_posting_mode()'), ('licence_posting_today()'), ('gm_input_columns(text, text)'),
    ('is_active_user()'), ('is_admin_tier()'), ('gm_movement_applied_after(uuid, uuid)')) AS t(sig)
  LOOP
    IF to_regprocedure('public.' || r.sig) IS NULL THEN
      RAISE EXCEPTION 'gm_submit_movement: public.% is missing (an earlier #2900 migration is not applied); nothing changed', r.sig;
    END IF;
  END LOOP;
  IF has_function_privilege('authenticated', 'public._gm_require(text, uuid, uuid)', 'EXECUTE') THEN
    RAISE EXCEPTION 'gm_submit_movement: _gm_require is executable by a session role; nothing changed';
  END IF;
END
$pre_gsm$;

-- ---- 1. gm_input_columns: op 'submit', edited in place -----------------------------------------------------------------------------------------
-- replay-ok: edits a function this repo's own migration defines; names no production row.
DO $rebuild_gic$
DECLARE
  v_src text;
  v_out text;
  v_anchor constant text := $anchor$  IF p_op IS DISTINCT FROM 'file' THEN
    RETURN NULL;   -- op 'submit' belongs to PR 6; any other op has no list
  END IF;
$anchor$;
  v_edit constant text := $edit$  IF p_op = 'submit' THEN
    IF p_type = 'new_guard' THEN
      RETURN NULL;   -- enrolment is hr_create_employee_v2's, or a Deployment editor's gm_file_movement
    END IF;
    IF p_type = 'request_back_to_duty' THEN
      RETURN ARRAY['guard_id', 'detachment_id', 'movement_type', 'effective_date', 'expected_return', 'notes', 'reviewer_notes', 'shift', 'photo_urls', 'recalled_guard_data', 'extended_guard_data', 'pl_marriage_cert_url', 'ml_birth_cert_url', 'vl_proof_ticket_url', 'tl_attachment_url', 'el_attachment_url', 'sl_attachment_url', 'ui_explanation_url', 'ui_ias_url', 'ui_others_url', 'awol_attachment_url', 'rbtd_attachment_url', 'rbtd_leave_type', 'rbtd_duty_count_before_leave', 'rbtd_sl_el_count_30d', 'rbtd_leave_start', 'rbtd_leave_end', 'rbtd_leave_reason', 'rbtd_time_texted_supv', 'rbtd_time_called_supv', 'rbtd_third_day_update_count', 'rbtd_proof_presented', 'rbtd_violation', 'rbtd_recommendation', 'rbtd_uniform_ppe_ok', 'rbtd_grooming_ok', 'rbtd_texted_supv', 'rbtd_texted_person_name', 'rbtd_texted_attachment_url', 'rbtd_called_supv', 'rbtd_called_person_name', 'rbtd_called_attachment_url', 'rbtd_proof_presented_bool', 'rbtd_proof_attachment_url', 'rbtd_ias_record_id', 'rbtd_guard_explanation_url', 'rbtd_eligible_hazard_pay', 'rbtd_atd_attachment_url', 'rbtd_return_to_office_at', 'rbtd_violation_count', 'rbtd_is_discipline_case'];
    END IF;
    -- every other type: its 'file' list without any ao_* column (submitMovement never serializes one; ao_control_no stays the database's); a type with no 'file' list has none here
    RETURN (SELECT CASE WHEN s.f IS NULL THEN NULL ELSE ARRAY(SELECT c FROM unnest(s.f) AS c WHERE left(c, 3) <> 'ao_') END
              FROM (SELECT public.gm_input_columns('file', p_type) AS f) AS s);
  END IF;
  IF p_op IS DISTINCT FROM 'file' THEN
    RETURN NULL;   -- any other op has no list
  END IF;
$edit$;
BEGIN
  SELECT prosrc INTO v_src FROM pg_proc WHERE oid = 'public.gm_input_columns(text, text)'::regprocedure;
  IF position($probe$IF p_op = 'submit' THEN$probe$ IN v_src) > 0 THEN
    RAISE NOTICE 'gm_input_columns already has op submit - skipping';
    RETURN;
  END IF;
  IF position(v_anchor IN v_src) = 0 THEN
    RAISE EXCEPTION 'gm_input_columns: the op anchor is not in the live body - it has been edited since this migration was written; regenerate the edit rather than forcing it';
  END IF;
  v_out := replace(v_src, v_anchor, v_edit);
  IF v_out = v_src THEN
    RAISE EXCEPTION 'gm_input_columns: the replacement was a no-op';
  END IF;
  EXECUTE $head$CREATE OR REPLACE FUNCTION public.gm_input_columns(p_op text, p_type text)
RETURNS text[]
LANGUAGE plpgsql
IMMUTABLE
SET search_path = public, pg_temp$head$ || ' AS ' || quote_literal(v_out);
END
$rebuild_gic$;
COMMENT ON FUNCTION public.gm_input_columns(text, text) IS 'The columns a row may carry into a movement write: op file (single filing) and op submit (a supervisor''s or the admin back-to-duty submission), per movement type; NULL when the type cannot be filed there. The union of the keys the call sites serialize (#2900 PR 5, PR 6); twin of lib/movements/file-input-columns.ts.';
REVOKE ALL ON FUNCTION public.gm_input_columns(text, text) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.gm_input_columns(text, text) TO authenticated;

-- ---- 2. gm_supervisor_filable_type ---------------------------------------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.gm_supervisor_filable_type(p_type text)
RETURNS boolean
LANGUAGE sql
IMMUTABLE
SET search_path = public, pg_temp
AS $fn$
  SELECT coalesce(p_type = ANY (ARRAY['on_sick_leave', 'on_emergency_leave', 'on_educational_leave', 'on_paternity_leave', 'on_maternity_leave', 'on_201_completion_leave', 'on_training_leave', 'under_investigation', 'awol_confirmed', 'on_duty_borrowed', 'request_back_to_duty', 'backout']), false)
$fn$;
COMMENT ON FUNCTION public.gm_supervisor_filable_type(text) IS 'SQL twin of SUPERVISOR_FILABLE_MOVEMENT_TYPES (lib/quick-file/available-types.ts), pinned equal by a vitest. Owner only.';
REVOKE ALL ON FUNCTION public.gm_supervisor_filable_type(text) FROM PUBLIC, anon, authenticated, service_role;

-- ---- 3. _gm_rbtd_discipline ----------------------------------------------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public._gm_rbtd_discipline(p_row jsonb)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $fn$
DECLARE
  r       public.guard_movement_reports;
  v_days  integer := 0;
  v_req   integer;
  v_n     integer := 0;
  v_prior boolean;
BEGIN
  SELECT * INTO r FROM jsonb_populate_record(NULL::public.guard_movement_reports, p_row);   -- the values exactly as they will be stored
  -- lib/movements/submit.ts rbtdLeaveDurationDays: both ends present -> max(1, whole days), else 0
  IF r.rbtd_leave_start IS NOT NULL AND r.rbtd_leave_end IS NOT NULL THEN
    v_days := greatest(1, r.rbtd_leave_end - r.rbtd_leave_start);
  END IF;
  -- countRbtdViolations: missing text, missing call, 3rd-day shortfall (sick / emergency only), no proof
  IF NOT coalesce(r.rbtd_texted_supv, false) THEN v_n := v_n + 1; END IF;
  IF NOT coalesce(r.rbtd_called_supv, false) THEN v_n := v_n + 1; END IF;
  IF r.rbtd_leave_type IN ('on_sick_leave', 'on_emergency_leave') THEN
    v_req := CASE WHEN v_days < 3 THEN 0 ELSE v_days / 3 END;   -- requiredThirdDayUpdates: floor(days / 3)
    IF v_req > 0 AND coalesce(r.rbtd_third_day_update_count, 0) < v_req THEN v_n := v_n + 1; END IF;
  END IF;
  IF NOT coalesce(r.rbtd_proof_presented_bool, false) THEN v_n := v_n + 1; END IF;
  v_prior := EXISTS (SELECT 1 FROM public.guard_movement_reports a
                      WHERE a.guard_id = r.guard_id AND a.movement_type = 'awol_confirmed' AND a.review_status = 'acknowledged');
  RETURN jsonb_build_object('rbtd_violation_count', v_n, 'rbtd_is_discipline_case', v_n > 0 OR v_prior);
END
$fn$;
COMMENT ON FUNCTION public._gm_rbtd_discipline(jsonb) IS 'SQL twin of countRbtdViolations + the prior-AWOL fact (an acknowledged awol_confirmed row of the guard); pinned by a shared case table. Owner only.';
REVOKE ALL ON FUNCTION public._gm_rbtd_discipline(jsonb) FROM PUBLIC, anon, authenticated, service_role;

-- ---- 3b. gm_rbtd_active_leave (R2-B2, R3-B1, R3-B2, R3-F1) ----------------------------------------------------------------------------------------
-- The ONE rule for "the leave a back-to-duty request answers for": the guard's active leave (sick / emergency / paternity / maternity), or null. Read by gm_submit_movement and by the back-to-duty form
-- (RequestBackToDutyForm.tsx), so the form and the discipline count judge the same leave.
--   * applied leave (R2-B1): acknowledged, or flagged and still applied. Of those, the one no other applied leave of the guard was applied after, in application order (gm_movement_applied_after,
--     R3-B2), never by the day it was filed.
--   * not active once a closer was applied after it (R2-B2): an assignment order, back-to-duty request, AWOL or exit that is APPLIED (acknowledged, deployed, or flagged and still applied; R3-B1: the
--     admin filing path records an assignment order as 'deployed'), applied after the leave in application order.
-- SECURITY DEFINER (R3-F1): gm_movement_applied_after reads guard_movement_audit, which only an admin tier may read, so a supervisor's form would otherwise order rows differently from this function. Gated first
-- on the caller being allowed to file back-to-duty for the guard (an admin: Deployment edit; anyone else: can_file_rbtd_for_guard), as gm_submit_movement is. Returns the leave fields the form needs and the three yes/no screening answers; the other scr_* details (names, times, attachment refs) only to a caller who could read the row (R4-B1, R5-B2).
CREATE OR REPLACE FUNCTION public.gm_rbtd_active_leave(p_guard uuid)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $fn$
DECLARE
  v_res jsonb;
BEGIN
  IF auth.uid() IS NULL OR NOT COALESCE(public.is_active_user(), false) THEN
    RAISE EXCEPTION 'gm_rbtd_active_leave: not authorized' USING ERRCODE = '42501';
  END IF;
  IF COALESCE(public.is_admin_tier(), false) THEN
    PERFORM public._gm_require('deployment_edit');
  ELSIF p_guard IS NULL OR NOT COALESCE(public.can_file_rbtd_for_guard(p_guard), false) THEN
    RAISE EXCEPTION 'gm_rbtd_active_leave: not allowed to file a back-to-duty request for this guard' USING ERRCODE = '42501';
  END IF;
  -- R4-B1, R5-B2: id / type / dates / detachment and the three yes/no screening answers (scr_texted_supv, scr_called_supv, scr_proof_presented) go to every allowed caller (the server and the form need them: an
  -- answer withheld would be filed as a violation); the rest of the screening details (scr_*: contact names, times, attachment refs) only when the caller could read the leave row itself under
  -- "gmv: read scoped" (20261214100000): the row's submitter, an admin tier, or a supervisor of the row's detachment (the policy's own predicate, linked user ids included).
  SELECT jsonb_build_object('id', l.id, 'movement_type', l.movement_type, 'effective_date', l.effective_date, 'expected_return', l.expected_return, 'detachment_id', l.detachment_id,
                            'scr_texted_supv', l.scr_texted_supv, 'scr_called_supv', l.scr_called_supv, 'scr_proof_presented', l.scr_proof_presented)
         || CASE WHEN l.submitted_by = auth.uid() OR COALESCE(public.is_admin_tier(), false)
                   OR ((SELECT pr.roles FROM public.profiles pr WHERE pr.id = auth.uid()) @> ARRAY['supervisor'::text]
                       AND EXISTS (SELECT 1 FROM public.detachment_supervisors ds JOIN public.employees e ON e.id = ds.employee_id
                                    WHERE ds.detachment_id = l.detachment_id AND (e.user_id = auth.uid() OR auth.uid() = ANY (e.linked_user_ids))))
                 THEN jsonb_build_object(
                   'scr_texted_at', l.scr_texted_at, 'scr_texted_person', l.scr_texted_person, 'scr_texted_attachment_url', l.scr_texted_attachment_url,
                   'scr_called_at', l.scr_called_at, 'scr_called_person', l.scr_called_person, 'scr_called_attachment_url', l.scr_called_attachment_url,
                   'scr_proof_attachment_url', l.scr_proof_attachment_url)
                 ELSE '{}'::jsonb END
    INTO v_res
    FROM public.guard_movement_reports l
   WHERE l.guard_id = p_guard
     AND l.movement_type IN ('on_sick_leave', 'on_emergency_leave', 'on_paternity_leave', 'on_maternity_leave')
     AND (l.review_status = 'acknowledged' OR (l.review_status = 'flagged' AND l.applied_to_status))
     AND NOT EXISTS (SELECT 1 FROM public.guard_movement_reports o
                      WHERE o.guard_id = l.guard_id AND o.id <> l.id
                        AND o.movement_type IN ('on_sick_leave', 'on_emergency_leave', 'on_paternity_leave', 'on_maternity_leave')
                        AND (o.review_status = 'acknowledged' OR (o.review_status = 'flagged' AND o.applied_to_status))
                        AND public.gm_movement_applied_after(o.id, l.id))
     AND NOT EXISTS (SELECT 1 FROM public.guard_movement_reports c
                      WHERE c.guard_id = l.guard_id
                        AND c.movement_type IN ('assignment_order', 'request_back_to_duty', 'awol_confirmed', 'resigned', 'dismissed', 'deceased', 'backout')
                        AND (c.review_status IN ('acknowledged', 'deployed') OR (c.review_status = 'flagged' AND c.applied_to_status))
                        AND public.gm_movement_applied_after(c.id, l.id));
  RETURN v_res;
END
$fn$;
COMMENT ON FUNCTION public.gm_rbtd_active_leave(uuid) IS 'The guard''s active leave for a back-to-duty request, as json, or null: the applied leave (acknowledged, or flagged and still applied) that no other applied leave was applied after, unless a closer (assignment order, back-to-duty request, AWOL, resigned, dismissed, deceased, backout; acknowledged, deployed, or flagged and still applied) was applied after it; all by gm_movement_applied_after (#2900 PR 6 R2-B2, R3-B1, R3-B2, R3-F1). Gated like gm_submit_movement. SECURITY DEFINER, STABLE, EXECUTE for authenticated only.';
REVOKE ALL ON FUNCTION public.gm_rbtd_active_leave(uuid) FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION public.gm_rbtd_active_leave(uuid) TO authenticated;

-- ---- 3c. a third-day update names its parent's guard (R2-B3) ---------------------------------------------------------------------------------------
-- New writes only: the trigger fires on INSERT and on an UPDATE of guard_id / parent_movement_id, never on an existing row left alone. service_role and an absent claim (repairs, migrations) pass, as
-- guard_leave_3rd_day_parent does. DEFINER: the parent is read whatever the caller's RLS shows of it.
CREATE OR REPLACE FUNCTION public.guard_leave_3rd_day_same_guard()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'pg_temp'
AS $fn$
DECLARE
  v_role text := coalesce(nullif(current_setting('request.jwt.claims', true), '')::json ->> 'role', '');
  v_parent_guard uuid;
BEGIN
  IF v_role IN ('', 'service_role') OR NEW.parent_movement_id IS NULL THEN
    RETURN NEW;
  END IF;
  SELECT m.guard_id INTO v_parent_guard FROM public.guard_movement_reports m WHERE m.id = NEW.parent_movement_id;
  IF FOUND AND v_parent_guard IS DISTINCT FROM NEW.guard_id THEN
    RAISE EXCEPTION 'A 3rd-day update must name the guard of its parent movement.' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END
$fn$;
REVOKE ALL ON FUNCTION public.guard_leave_3rd_day_same_guard() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS trg_leave_3rd_day_same_guard ON public.leave_3rd_day_status;
CREATE TRIGGER trg_leave_3rd_day_same_guard
  BEFORE INSERT OR UPDATE OF guard_id, parent_movement_id ON public.leave_3rd_day_status
  FOR EACH ROW EXECUTE FUNCTION public.guard_leave_3rd_day_same_guard();

-- ---- 4. gm_submit_movement -----------------------------------------------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.gm_submit_movement(p_row jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 VOLATILE
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
 SET lock_timeout TO '5s'
AS $function$
DECLARE
  v_system_actor constant uuid   := '00000000-0000-0000-0000-0000000005a5';  -- lib/system-actor.ts SYSTEM_ACTOR_ID
  -- Columns this function owns or never takes from a caller: refused by name (a clearer error than the list). submitted_by, review_status and applied_to_status are handled apart (overwritten).
  v_owned constant text[] := ARRAY[
    'id', 'created_at', 'reviewer_id', 'reviewed_at', 'prior_status', 'prior_detachment_id', 'duplicate_of', 'cancelled_at', 'cancelled_by', 'cancel_reason',
    'withdrawn_at', 'withdrawn_by', 'withdrawn_reason', 'resulting_movement_id', 'licence_override_reason', 'licence_override_by', 'licence_override_at',
    'applied_seq', 'source_leave_application_id', 'returned_by', 'returned_at'
  ];
  -- The standard duplicate note: the literal of DUP_AUTOFLAG_NOTES (lib/movements/duplicate.ts), pinned equal by a vitest. Written here, never taken from a caller (R1-B6).
  v_dup_note constant text := 'Auto-detected duplicate guard movement (same guard, type, effective date, and detachment) — parked in Needs Review. Admin to resolve.';
  -- The type-specific rules of parseMovementPayload (lib/movements/payload.ts REQUIRES_END, form-validation.ts PATERNITY_LEAVE_MAX_DAYS / MATERNITY_LEAVE_MAX_DAYS), pinned equal by a vitest (R1-B4).
  v_requires_end constant text[] := ARRAY['under_investigation', 'suspended', 'on_sick_leave', 'on_emergency_leave', 'on_vacation_leave', 'on_paternity_leave', 'on_maternity_leave', 'on_training_leave', 'on_201_completion_leave', 'on_educational_leave', 'on_duty_borrowed'];
  v_paternity_max constant integer := 7;
  v_maternity_max constant integer := 105;
  v_actor     uuid;
  v_admin     boolean;
  v_end_txt   text;
  v_end       date;
  v_leave     jsonb;
  v_leave_n   integer;
  v_quota_ok  boolean;
  v_retry     integer;
  v_row       jsonb;
  v_key       text;
  v_allowed   text[];
  v_guard     uuid;
  v_det       uuid;
  v_type      text;
  v_eff       date;
  v_status    text;
  v_cur_det   uuid;
  v_target    text;
  v_new_det   uuid;
  v_dup       uuid;
  v_hold      boolean := false;
  v_lstate    text;
  v_ldate     date;
  v_note      text;
  v_notes     text;
  v_review    text;
  v_all       jsonb;
  v_cols      text;
  v_id        uuid;
  v_disc      jsonb;
  v_tag       boolean;
BEGIN
  -- ---- 1. the gate, FIRST (before any lock or read of a movement) ----------------------------------------------------------
  v_actor := auth.uid();
  IF v_actor IS NULL OR NOT COALESCE(public.is_active_user(), false) THEN
    RAISE EXCEPTION 'gm_submit_movement: not authorized' USING ERRCODE = '42501';
  END IF;
  IF p_row IS NULL OR jsonb_typeof(p_row) <> 'object' THEN
    RAISE EXCEPTION 'gm_submit_movement: row must be a JSON object' USING ERRCODE = '22023';
  END IF;
  v_admin := COALESCE(public.is_admin_tier(), false);
  IF v_admin THEN
    PERFORM public._gm_require('deployment_edit');
  ELSE
    IF jsonb_typeof(p_row->'guard_id') IS DISTINCT FROM 'string' OR jsonb_typeof(p_row->'detachment_id') IS DISTINCT FROM 'string'
       OR jsonb_typeof(p_row->'movement_type') IS DISTINCT FROM 'string' THEN
      RAISE EXCEPTION 'gm_submit_movement: row needs guard_id, movement_type and detachment_id' USING ERRCODE = '22023';
    END IF;
    PERFORM public._gm_require('supervisor_file', (p_row->>'guard_id')::uuid, (p_row->>'detachment_id')::uuid);
    IF NOT public.gm_supervisor_filable_type(p_row->>'movement_type') THEN
      RAISE EXCEPTION 'gm_submit_movement: a supervisor cannot file this movement type' USING ERRCODE = '42501';
    END IF;
    IF p_row->>'movement_type' = 'request_back_to_duty' AND NOT COALESCE(public.can_file_rbtd_for_guard((p_row->>'guard_id')::uuid), false) THEN
      RAISE EXCEPTION 'gm_submit_movement: not allowed to file a back-to-duty request for this guard' USING ERRCODE = '42501';
    END IF;
  END IF;

  -- a tag check and a duplicate probe need a fresh snapshot per statement (same reason as the filing core)
  IF current_setting('transaction_isolation') <> 'read committed' THEN
    RAISE EXCEPTION 'gm_submit_movement: run the submission on its own, not inside a repeatable-read or serializable transaction' USING ERRCODE = 'P0001';
  END IF;

  -- ---- 2. validation (22023, before any write) --------------------------------------------------------------------------------
  IF jsonb_typeof(p_row->'guard_id') IS DISTINCT FROM 'string' OR jsonb_typeof(p_row->'movement_type') IS DISTINCT FROM 'string'
     OR jsonb_typeof(p_row->'detachment_id') IS DISTINCT FROM 'string' OR jsonb_typeof(p_row->'effective_date') IS DISTINCT FROM 'string' THEN
    RAISE EXCEPTION 'gm_submit_movement: row needs guard_id, movement_type, detachment_id and effective_date' USING ERRCODE = '22023';
  END IF;
  v_row := p_row;
  SELECT k INTO v_key FROM jsonb_object_keys(v_row) AS k WHERE k = ANY (v_owned) LIMIT 1;
  IF FOUND THEN
    RAISE EXCEPTION 'gm_submit_movement: column "%" is set by the function and may not be supplied', v_key USING ERRCODE = '22023';
  END IF;
  -- derived columns a caller may still send (the previous app does): refused when they claim an applied state, else dropped (overwritten below)
  IF v_row ? 'review_status' THEN
    IF jsonb_typeof(v_row->'review_status') <> 'null' AND v_row->>'review_status' NOT IN ('pending', 'needs_review') THEN
      RAISE EXCEPTION 'gm_submit_movement: an applied review status may not be supplied' USING ERRCODE = '22023';
    END IF;
    v_row := v_row - 'review_status';
  END IF;
  IF v_row ? 'applied_to_status' THEN
    IF jsonb_typeof(v_row->'applied_to_status') NOT IN ('null', 'boolean') OR v_row->>'applied_to_status' = 'true' THEN
      RAISE EXCEPTION 'gm_submit_movement: an applied state may not be supplied' USING ERRCODE = '22023';
    END IF;
    v_row := v_row - 'applied_to_status';
  END IF;
  v_row := v_row - 'submitted_by';
  v_type := v_row->>'movement_type';
  v_allowed := public.gm_input_columns('submit', v_type);
  IF v_allowed IS NULL THEN
    RAISE EXCEPTION 'gm_submit_movement: movement type "%" cannot be submitted here', v_type USING ERRCODE = '22023';
  END IF;
  SELECT k INTO v_key FROM jsonb_object_keys(v_row) AS k WHERE k <> ALL (v_allowed) LIMIT 1;
  IF FOUND THEN
    RAISE EXCEPTION 'gm_submit_movement: column "%" is not accepted for this movement type', v_key USING ERRCODE = '22023';
  END IF;
  -- accepted facts: photo_urls (an array of at most 50 strings) and training_warning (an assignment order's object with exactly the 8 snapshot keys)
  IF v_row ? 'photo_urls' AND (jsonb_typeof(v_row->'photo_urls') NOT IN ('array', 'null')
       OR (jsonb_typeof(v_row->'photo_urls') = 'array' AND (jsonb_array_length(v_row->'photo_urls') > 50
            OR EXISTS (SELECT 1 FROM jsonb_array_elements(v_row->'photo_urls') AS e WHERE jsonb_typeof(e) <> 'string')))) THEN
    RAISE EXCEPTION 'gm_submit_movement: photo_urls must be an array of at most 50 strings' USING ERRCODE = '22023';
  END IF;
  IF v_row ? 'training_warning' AND jsonb_typeof(v_row->'training_warning') <> 'null' THEN
    IF v_type <> 'assignment_order' OR jsonb_typeof(v_row->'training_warning') <> 'object'
       OR (SELECT array_agg(k ORDER BY k) FROM jsonb_object_keys(v_row->'training_warning') AS k)
          IS DISTINCT FROM ARRAY['checked_at', 'curriculum_id', 'curriculum_name', 'grace_ends_at', 'mode', 'past_grace', 'reason', 'worst_due_at'] THEN
      RAISE EXCEPTION 'gm_submit_movement: training_warning must be an object with exactly the 8 snapshot keys, on an assignment order' USING ERRCODE = '22023';
    END IF;
  END IF;
  IF (v_row->>'notes') LIKE 'Auto-filed by roster reseed%' OR (v_row->>'reviewer_notes') LIKE 'Auto-filed by roster reseed%' THEN
    RAISE EXCEPTION 'gm_submit_movement: the roster-import note prefix is reserved' USING ERRCODE = '22023';
  END IF;

  v_guard := (v_row->>'guard_id')::uuid;        -- a malformed value raises 22P02 before any write
  v_det   := (v_row->>'detachment_id')::uuid;
  v_eff   := (v_row->>'effective_date')::date;
  v_new_det := CASE v_type
                 WHEN 'assignment_order' THEN v_det
                 WHEN 'on_duty_borrowed' THEN (v_row->>'borrowed_to_detachment_id')::uuid
               END;
  v_target := CASE v_type WHEN 'request_back_to_duty' THEN NULL WHEN 'assignment_order' THEN 'on_duty' WHEN 'on_duty_borrowed' THEN 'borrowed' ELSE v_type END;

  -- R1-B4: the type-specific rules of parseMovementPayload, before any lock or write (an incomplete back-to-duty request would hold the guard's one open slot)
  v_end_txt := NULLIF(v_row->>'expected_return', '');
  IF v_type = ANY (v_requires_end) AND v_end_txt IS NULL THEN
    RAISE EXCEPTION 'gm_submit_movement: an end date is required for this movement type' USING ERRCODE = '22023';
  END IF;
  IF v_end_txt IS NOT NULL THEN
    v_end := v_end_txt::date;
    IF v_end < v_eff THEN
      RAISE EXCEPTION 'gm_submit_movement: the end date must be on or after the start date' USING ERRCODE = '22023';
    END IF;
    IF (v_type = 'on_paternity_leave' AND (v_end - v_eff) + 1 > v_paternity_max) OR (v_type = 'on_maternity_leave' AND (v_end - v_eff) + 1 > v_maternity_max) THEN
      RAISE EXCEPTION 'gm_submit_movement: the leave is longer than the legal cap' USING ERRCODE = '22023';
    END IF;
  END IF;
  IF v_type = 'request_back_to_duty' AND COALESCE(v_row->>'rbtd_recommendation', '') NOT IN ('back_to_duty', 'do_not_return') THEN
    RAISE EXCEPTION 'gm_submit_movement: a recommendation is required for a back-to-duty request' USING ERRCODE = '22023';
  END IF;

  -- ---- 3. lock the guard (canonical order: the guard first; a wait over 5 s raises 55P03 with nothing written) -------------------
  SELECT e.status, e.detachment_id INTO v_status, v_cur_det FROM public.employees e WHERE e.id = v_guard FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'gm_submit_movement: the guard record was not found' USING ERRCODE = 'P0002';
  END IF;
  -- the gate again under the lock: a revocation that committed while this call waited for the guard lock is honoured (R1-B5; each statement reads a fresh snapshot)
  IF NOT COALESCE(public.is_active_user(), false) THEN
    RAISE EXCEPTION 'gm_submit_movement: not authorized' USING ERRCODE = '42501';
  END IF;
  IF v_admin THEN
    PERFORM public._gm_require('deployment_edit');
  ELSE
    -- the roster fact, read again under the lock
    IF NOT COALESCE(public.can_file_movement_for_guard(v_guard, v_det), false) THEN
      RAISE EXCEPTION 'gm_submit_movement: not allowed to file for this guard and detachment' USING ERRCODE = '42501';
    END IF;
  END IF;

  -- a permanently-out guard takes only the exit corrections and the re-enrolment types (twin of TERMINAL_FILABLE_MOVEMENT_TYPES; pinned by a vitest)
  IF public.is_permanent_out_status(v_status)
     AND v_type NOT IN ('resigned', 'dismissed', 'backout', 'deceased', 'awol_permanent', 'new_guard', 'for_interview', 'for_ojt') THEN
    RAISE EXCEPTION 'terminal_guard' USING ERRCODE = '22023', HINT = 'The guard''s record is permanently out: re-enrol the guard as a new guard (New Guard, For Interview or For OJT) before filing this movement.';
  END IF;

  -- an assignment order is refused while the guard carries an unresolved blocking tag (fail closed on NULL; the tags held FOR SHARE to the commit)
  IF v_type = 'assignment_order' THEN
    PERFORM 1 FROM public.non_conforming_tags t WHERE t.employee_id = v_guard FOR SHARE;
    v_tag := public.has_blocking_tag(v_guard);
    IF COALESCE(v_tag, true) THEN
      RAISE EXCEPTION 'blocking_tag' USING ERRCODE = '22023', HINT = 'The guard has an unresolved non-conforming tag that blocks Assignment Orders.';
    END IF;
  END IF;

  -- the IAS record a back-to-duty request names: the same guard's, not voided
  IF v_type = 'request_back_to_duty' AND jsonb_typeof(v_row->'rbtd_ias_record_id') IS NOT NULL AND jsonb_typeof(v_row->'rbtd_ias_record_id') <> 'null' THEN
    IF jsonb_typeof(v_row->'rbtd_ias_record_id') <> 'string' THEN
      RAISE EXCEPTION 'gm_submit_movement: rbtd_ias_record_id must be an id' USING ERRCODE = '22023';
    END IF;
    PERFORM 1 FROM public.ias_records i WHERE i.id = (v_row->>'rbtd_ias_record_id')::uuid AND i.guard_id = v_guard AND i.voided_at IS NULL FOR SHARE;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'gm_submit_movement: rbtd_ias_record_id is not an open IAS record of this guard' USING ERRCODE = '22023';
    END IF;
  END IF;

  -- R1-B1: the leave facts of a back-to-duty request are the database's, from the source the form reads: the guard's active leave (gm_rbtd_active_leave: applied, the last applied in application order, not
  -- closed by a closer applied after it; R2-B1, R2-B2, R3-B1, R3-B2), and the guard's own leave_3rd_day_status rows filed against it (R2-B3).
  -- A caller's rbtd_leave_type / start / end / third-day count is dropped (it would otherwise move the discipline count).
  IF v_type = 'request_back_to_duty' THEN
    v_row := v_row - ARRAY['rbtd_leave_type', 'rbtd_leave_start', 'rbtd_leave_end', 'rbtd_third_day_update_count'];
    v_leave := public.gm_rbtd_active_leave(v_guard);
    IF v_leave IS NOT NULL THEN
      SELECT count(*)::integer INTO v_leave_n FROM public.leave_3rd_day_status u WHERE u.parent_movement_id = (v_leave->>'id')::uuid AND u.guard_id = v_guard;
      v_row := v_row || jsonb_build_object('rbtd_leave_type', v_leave->>'movement_type', 'rbtd_leave_start', v_leave->>'effective_date', 'rbtd_leave_end', v_leave->>'expected_return', 'rbtd_third_day_update_count', v_leave_n);
    END IF;
  END IF;

  -- ---- 4. the duplicate probe under the lock: ONE predicate with _gm_file_movement_core step 5 (oldest canonical live match) ------------
  SELECT r.id INTO v_dup
    FROM public.guard_movement_reports r
   WHERE r.guard_id = v_guard
     AND r.movement_type = v_type
     AND r.effective_date = v_eff
     AND r.detachment_id = v_det
     AND r.duplicate_of IS NULL
     AND r.review_status NOT IN ('cancelled', 'withdrawn')
     AND NOT (r.submitted_by = v_system_actor AND r.movement_type IN ('assignment_order', 'on_duty_borrowed'))
   ORDER BY r.created_at, r.id
   LIMIT 1
   FOR SHARE OF r;   -- R1-B3: as gm_review_movement reads its original: a Deployment editor's direct UPDATE of that row (date, store, status) waits for this call, and the row is re-checked after the wait (a row that no longer matches is skipped)

  -- ---- 5. an enforced licence hold (a supervisor's posting of a person whose licence is expired / missing waits for an admin) ----------
  IF NOT v_admin AND v_target IS NOT NULL
     AND public.licence_is_posting(v_status, v_cur_det, v_target, COALESCE(v_new_det, v_cur_det), false)
     AND public.licence_posting_mode() = 'enforce' THEN
    SELECT s.state, s.licence_expiry_date INTO v_lstate, v_ldate FROM public.licence_posting_state(v_guard, public.licence_posting_today()) s;
    IF v_lstate IN ('expired', 'missing') THEN
      v_hold := true;
      v_note := CASE WHEN v_lstate = 'missing' OR v_ldate IS NULL THEN 'No licence expiry date on file' ELSE 'Licence expired on ' || to_char(v_ldate, 'FMDD Mon YYYY') END
                || ': held for review. An admin can complete it with a reason.';
    END IF;
  END IF;

  v_review := CASE WHEN v_dup IS NOT NULL OR v_hold THEN 'needs_review' ELSE 'pending' END;
  v_notes  := CASE WHEN v_dup IS NOT NULL THEN v_dup_note END;
  IF v_hold THEN
    v_notes := CASE WHEN v_notes IS NULL THEN v_note ELSE v_notes || ' ' || v_note END;
  END IF;

  -- R1-B7: the movement_submit quota (lib/rate-limit/limits.ts, pinned by a vitest), consumed here once per committed filing; the app path that ends in this function does not spend its own token.
  -- A refusal rolls this count back with the call (nothing was written); the app maps the 54000 'rate_limited' pair to its usual rate-limit sentence.
  SELECT q.allowed, q.retry_after_seconds INTO v_quota_ok, v_retry FROM public.consume_rate_limit('movement_submit:user:' || v_actor::text, 3600, 300) AS q;
  IF NOT COALESCE(v_quota_ok, false) THEN
    RAISE EXCEPTION 'rate_limited' USING ERRCODE = '54000', HINT = format('try again in about %s seconds', COALESCE(v_retry, 60));
  END IF;

  -- ---- 6. INSERT with a projection that keeps column defaults (only keys present and non-null are written) ---------------------------
  v_all := (SELECT COALESCE(jsonb_object_agg(e.key, e.value), '{}'::jsonb) FROM jsonb_each(v_row) AS e WHERE jsonb_typeof(e.value) <> 'null');
  IF v_type = 'request_back_to_duty' THEN
    v_disc := public._gm_rbtd_discipline(v_row);   -- v_row now carries the derived leave facts
    v_all := v_all || v_disc;
  END IF;
  -- R1-B2: created_at is stamped here, after the guard lock (the table default is the transaction START, and the born-state trigger that stamps clock_timestamp() returns early for a definer owner): a duplicate must never sort before the original it follows
  v_all := v_all || jsonb_build_object('submitted_by', v_actor, 'review_status', v_review, 'applied_to_status', false, 'created_at', clock_timestamp());
  IF v_dup IS NOT NULL THEN v_all := v_all || jsonb_build_object('duplicate_of', v_dup); END IF;
  IF v_notes IS NOT NULL THEN v_all := v_all || jsonb_build_object('reviewer_notes', v_notes); END IF;
  SELECT string_agg(quote_ident(k), ', ' ORDER BY k) INTO v_cols FROM jsonb_object_keys(v_all) AS k;
  EXECUTE format(
    'INSERT INTO public.guard_movement_reports (%1$s) SELECT %1$s FROM jsonb_populate_record(NULL::public.guard_movement_reports, $1) RETURNING id',
    v_cols)
    INTO v_id USING v_all;   -- the one-open-RBTD unique index raises 23505 here and is NOT caught

  RETURN jsonb_build_object('status', 'committed', 'id', v_id, 'duplicate_of', v_dup, 'review_status', v_review,
                            'licence_hold', CASE WHEN v_hold THEN jsonb_build_object('state', v_lstate, 'date', v_ldate) END,
                            'rbtd_violation_count', v_disc->'rbtd_violation_count', 'rbtd_is_discipline_case', v_disc->'rbtd_is_discipline_case');
END
$function$;
COMMENT ON FUNCTION public.gm_submit_movement(jsonb) IS $cmt$The one door for a pending movement row (#2900 PR 6): a supervisor's filing of a supervisor-filable type for a guard on their roster, an admin's request_back_to_duty. Gate first and again under the guard lock, every fact from the locked rows; submitted_by, created_at, review_status, duplicate_of, the duplicate note, applied_to_status, the RBTD leave facts and discipline fields are derived; the movement_submit quota is consumed here. SECURITY DEFINER, lock_timeout 5s, EXECUTE for authenticated only.$cmt$;
REVOKE ALL ON FUNCTION public.gm_submit_movement(jsonb) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.gm_submit_movement(jsonb) TO authenticated;

-- ---- postcondition: shape only (catalog; no rows) ------------------------------------------------------------------------------------------------
-- replay-ok: shape assertions over objects this migration just wrote.
DO $post_gsm$
DECLARE
  problems text[] := ARRAY[]::text[];
BEGIN
  IF NOT (SELECT prosecdef FROM pg_proc WHERE oid = 'public.gm_submit_movement(jsonb)'::regprocedure) THEN problems := problems || format('gm_submit_movement is not SECURITY DEFINER'); END IF;
  IF has_function_privilege('anon', 'public.gm_submit_movement(jsonb)', 'EXECUTE') THEN problems := problems || format('anon can execute gm_submit_movement'); END IF;
  IF NOT has_function_privilege('authenticated', 'public.gm_submit_movement(jsonb)', 'EXECUTE') THEN problems := problems || format('authenticated cannot execute gm_submit_movement'); END IF;
  IF has_function_privilege('anon', 'public.gm_rbtd_active_leave(uuid)', 'EXECUTE') OR has_function_privilege('authenticated', 'public.guard_leave_3rd_day_same_guard()', 'EXECUTE') THEN
    problems := problems || format('the active-leave lookup is open to anon or the 3rd-day trigger function to authenticated');
  END IF;
  IF has_function_privilege('authenticated', 'public._gm_rbtd_discipline(jsonb)', 'EXECUTE') OR has_function_privilege('authenticated', 'public.gm_supervisor_filable_type(text)', 'EXECUTE') THEN
    problems := problems || format('an owner-only helper is executable by authenticated');
  END IF;
  IF public.gm_input_columns('submit', 'new_guard') IS NOT NULL OR public.gm_input_columns('submit', 'on_sick_leave') IS NULL
     OR 'ao_control_no' = ANY (public.gm_input_columns('submit', 'assignment_order')) OR public.gm_input_columns('file', 'assignment_order') IS NULL THEN
    problems := problems || format('gm_input_columns submit lists are wrong');
  END IF;
  IF array_length(problems, 1) > 0 THEN
    RAISE EXCEPTION E'gm_submit_movement postcondition failed (% problem(s)):\n  - %', array_length(problems, 1), array_to_string(problems, E'\n  - ');
  END IF;
END
$post_gsm$;
