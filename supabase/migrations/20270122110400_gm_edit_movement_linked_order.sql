-- #2900 PR 1 round 6 (R6-F1; additive; applied BEFORE the merge): gm_edit_movement refuses to retype an assignment order a completed back-to-duty request points at.
-- Why: the INVOKER trigger guard_movement_reports_rbtd_order_guard (20270121150000) treats a SECURITY DEFINER caller as the system (current_user = the owner), so a Deployment editor
-- going through gm_edit_movement (20270122110100) could retype such an order when its review_status is not 'deployed' (acknowledged, pending, cancelled, ...; the type_pair rule only
-- covers 'deployed'), leaving the completed request pointing at a row neither rbtd trigger covers. Before the DEFINER move the direct UPDATE was refused 22023.
-- What: the 20270122110100 body verbatim plus one check (after the type_pair rule): a CHANGED type on a stored assignment_order with a completed request pointing at it is 22023
-- type_pair (linked_order) (the app maps msg.includes('type_pair')); the trigger's READ COMMITTED precondition (42501) is mirrored. Same grants, comment updated.
-- BACKOUT: re-run the gm_edit_movement definition of 20270122110100_gm_edit_family.sql (CREATE OR REPLACE; same signature and grants).
-- BACKOUT of 20270122110000, corrected (R9-F1: the BACKOUT in that file's header misses the gm_held_movement_rekey trigger, which also runs gm_guard_held_movement_delete, so its
--   DROP FUNCTION fails 2BP01, and it leaves gm_guard_hold_target_lock behind; that file is applied live, so its bytes are not edited). After 20270122110100's functions are gone:
--   DROP TRIGGER gm_held_movement_delete ON public.guard_movement_reports; DROP TRIGGER gm_held_movement_rekey ON public.guard_movement_reports;
--   DROP FUNCTION public.gm_guard_held_movement_delete(), public.gm_adjudicate_request_link(uuid, uuid, text), public.gm_clear_untrusted_movement(uuid, text),
--   public.gm_movement_edge_allowed(text, text, text), public._gm_today_pht(), public._gm_actor_role(uuid), public._gm_require(text, uuid, uuid);
--   DROP TABLE public.gm_link_adjudications, public.gm_untrusted_movements; DROP FUNCTION public.gm_guard_hold_target_lock();
SET LOCAL lock_timeout = '5s';

-- replay-ok: reads the catalog only (pg_proc).
DO $pre_gmel$
BEGIN
  IF to_regprocedure('public.gm_edit_movement(uuid, jsonb)') IS NULL THEN
    RAISE EXCEPTION 'gm_edit_movement_linked_order: gm_edit_movement is missing (20270122110100 not applied)';
  END IF;
END $pre_gmel$;

CREATE OR REPLACE FUNCTION public.gm_edit_movement(p_id uuid, p_patch jsonb)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
SET lock_timeout = '5s'
AS $fn$
DECLARE
  -- gm_edit_movement allowlist:
  c_allow constant text[] := ARRAY[
    'ao_firearm_kind', 'ao_firearm_lic_validity', 'ao_firearm_make_cal', 'ao_firearm_serial', 'ao_report_time', 'ao_shift', 'awol_attachment_url',
    'borrowed_to_detachment_id', 'desirable', 'detachment_id', 'effective_date', 'exit_sub_reason', 'expected_return', 'extended_guard_data', 'may_reapply',
    'ml_birth_cert_url', 'movement_type', 'notes', 'pl_marriage_cert_url', 'rbtd_attachment_url', 'rbtd_called_attachment_url', 'rbtd_called_person_name',
    'rbtd_called_supv', 'rbtd_duty_count_before_leave', 'rbtd_leave_end', 'rbtd_leave_reason', 'rbtd_leave_start', 'rbtd_leave_type', 'rbtd_proof_attachment_url',
    'rbtd_proof_presented', 'rbtd_proof_presented_bool', 'rbtd_recommendation', 'rbtd_sl_el_count_30d', 'rbtd_texted_attachment_url', 'rbtd_texted_person_name',
    'rbtd_texted_supv', 'rbtd_third_day_update_count', 'rbtd_time_called_supv', 'rbtd_time_texted_supv', 'rbtd_violation', 'recalled_guard_data', 'reviewer_notes',
    'scr_called_at', 'scr_called_attachment_url', 'scr_called_person', 'scr_called_supv', 'scr_proof_attachment_url', 'scr_proof_presented', 'scr_texted_at',
    'scr_texted_attachment_url', 'scr_texted_person', 'scr_texted_supv', 'shift', 'susp_deviation', 'susp_return_after', 'tl_attachment_url', 'tl_course_type',
    'tl_training_school', 'ui_deviation', 'ui_explanation_url', 'ui_ias_url', 'ui_others_url', 'ui_recommended_return_date', 'vl_location_during_leave',
    'vl_proof_ticket_url'
  ];
  c_exit  constant text[] := ARRAY['resigned', 'dismissed', 'backout', 'awol_permanent', 'awol_confirmed'];
  -- gm_edit_movement editable types (the report editor's ALL_MOVEMENT_TYPES in guard-movement/actions.ts; the app test pins both ways):
  c_types constant text[] := ARRAY[
    'new_guard', 'for_interview', 'for_ojt', 'assignment_order', 'on_educational_leave', 'on_vacation_leave', 'on_paternity_leave', 'on_maternity_leave',
    'on_201_completion_leave', 'on_training_leave', 'on_emergency_leave', 'on_sick_leave', 'under_investigation', 'suspended', 'awol_confirmed', 'awol_unverified',
    'on_duty_borrowed', 'backout', 'resigned', 'deceased', 'dismissed', 'request_back_to_duty'
  ];
  v_guard   uuid;
  v_row     public.guard_movement_reports;
  v_rec     public.guard_movement_reports;
  v_patch   jsonb := p_patch;
  v_key     text;
  v_new     text;
  v_dropped text[] := ARRAY[]::text[];
BEGIN
  PERFORM public._gm_require('deployment_edit');
  IF p_id IS NULL OR p_patch IS NULL OR jsonb_typeof(p_patch) <> 'object' THEN
    RAISE EXCEPTION 'gm_edit_movement: the patch must be a JSON object' USING ERRCODE = '22023';
  END IF;
  SELECT k INTO v_key FROM jsonb_object_keys(p_patch) AS k WHERE k <> ALL (c_allow) ORDER BY k LIMIT 1;
  IF FOUND THEN
    RAISE EXCEPTION 'forbidden_key: %', v_key USING ERRCODE = '22023';
  END IF;

  SELECT m.guard_id INTO v_guard FROM public.guard_movement_reports m WHERE m.id = p_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'not_found' USING ERRCODE = 'P0002';
  END IF;
  PERFORM 1 FROM public.employees e WHERE e.id = v_guard FOR UPDATE;
  SELECT * INTO v_row FROM public.guard_movement_reports m WHERE m.id = p_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'not_found' USING ERRCODE = 'P0002';
  END IF;
  IF v_row.guard_id IS DISTINCT FROM v_guard THEN
    RAISE EXCEPTION 'gm_edit_movement: changed during the call, retry' USING ERRCODE = '55000';
  END IF;

  v_rec := jsonb_populate_record(NULL::public.guard_movement_reports, p_patch);
  v_new := CASE WHEN p_patch ? 'movement_type' THEN v_rec.movement_type ELSE v_row.movement_type END;
  -- a retype may only target a type the report editor offers (a row already of another type, e.g. a request's day off, stays editable)
  IF v_new IS DISTINCT FROM v_row.movement_type AND NOT COALESCE(v_new = ANY (c_types), false) THEN
    RAISE EXCEPTION 'type_not_editable' USING ERRCODE = '22023';
  END IF;
  -- void row of an exit type (stored or resulting): the exit reason of a movement that never counts is not editable
  IF v_row.review_status IN ('withdrawn', 'cancelled') AND (v_row.movement_type = ANY (c_exit) OR v_new = ANY (c_exit)) THEN
    FOREACH v_key IN ARRAY ARRAY['exit_sub_reason', 'desirable', 'may_reapply'] LOOP
      IF p_patch ? v_key AND (to_jsonb(v_rec) -> v_key) IS DISTINCT FROM (to_jsonb(v_row) -> v_key) THEN
        IF NOT (v_row.movement_type = 'awol_confirmed' AND v_new = 'awol_confirmed') THEN
          RAISE EXCEPTION 'void_row' USING ERRCODE = '22023';
        END IF;
        v_patch := v_patch - v_key;
        v_dropped := v_dropped || v_key;
      END IF;
    END LOOP;
    v_rec := jsonb_populate_record(NULL::public.guard_movement_reports, v_patch);
  END IF;
  -- a retype may not leave a pair the new type can never be in (R7-B1 / R8-B1)
  IF v_patch ? 'movement_type' AND v_rec.movement_type IS DISTINCT FROM v_row.movement_type
     AND ((v_row.review_status = 'acknowledged' AND v_rec.movement_type IN ('request_back_to_duty', 'on_duty_borrowed'))
          OR (v_row.review_status = 'borrowed' AND v_rec.movement_type IS DISTINCT FROM 'on_duty_borrowed')
          OR (v_row.review_status IN ('approved_back_to_duty', 'back_to_duty') AND v_rec.movement_type IS DISTINCT FROM 'request_back_to_duty')
          OR (v_row.review_status = 'deployed' AND v_rec.movement_type IS DISTINCT FROM 'assignment_order')) THEN
    RAISE EXCEPTION 'type_pair' USING ERRCODE = '22023';
  END IF;
  -- the guard_movement_reports_rbtd_order_guard trigger (20270121150000) is INVOKER and treats this DEFINER function as the system, so its editor branch is mirrored here:
  -- the type of an assignment order a completed back-to-duty request points at does not change (the type_pair rule above only covers a 'deployed' order)
  IF v_patch ? 'movement_type' AND v_row.movement_type = 'assignment_order' AND v_rec.movement_type IS DISTINCT FROM v_row.movement_type THEN
    -- as the trigger: the EXISTS below reads the transaction snapshot, which under REPEATABLE READ / SERIALIZABLE can predate a link another editor just committed
    IF current_setting('transaction_isolation') <> 'read committed' THEN
      RAISE EXCEPTION 'gm_edit_movement: changing the type of an assignment order needs a READ COMMITTED transaction' USING ERRCODE = '42501';
    END IF;
    IF EXISTS (SELECT 1 FROM public.guard_movement_reports r
                WHERE r.resulting_movement_id = p_id AND r.movement_type = 'request_back_to_duty' AND r.review_status = 'back_to_duty') THEN
      RAISE EXCEPTION 'gm_edit_movement: type_pair (linked_order): the type of an assignment order a completed back-to-duty request points at cannot be changed' USING ERRCODE = '22023';
    END IF;
  END IF;

  UPDATE public.guard_movement_reports SET
      ao_firearm_kind = CASE WHEN v_patch ? 'ao_firearm_kind' THEN v_rec.ao_firearm_kind ELSE ao_firearm_kind END, ao_firearm_lic_validity = CASE WHEN v_patch ? 'ao_firearm_lic_validity' THEN v_rec.ao_firearm_lic_validity ELSE ao_firearm_lic_validity END,
      ao_firearm_make_cal = CASE WHEN v_patch ? 'ao_firearm_make_cal' THEN v_rec.ao_firearm_make_cal ELSE ao_firearm_make_cal END, ao_firearm_serial = CASE WHEN v_patch ? 'ao_firearm_serial' THEN v_rec.ao_firearm_serial ELSE ao_firearm_serial END,
      ao_report_time = CASE WHEN v_patch ? 'ao_report_time' THEN v_rec.ao_report_time ELSE ao_report_time END, ao_shift = CASE WHEN v_patch ? 'ao_shift' THEN v_rec.ao_shift ELSE ao_shift END,
      awol_attachment_url = CASE WHEN v_patch ? 'awol_attachment_url' THEN v_rec.awol_attachment_url ELSE awol_attachment_url END, borrowed_to_detachment_id = CASE WHEN v_patch ? 'borrowed_to_detachment_id' THEN v_rec.borrowed_to_detachment_id ELSE borrowed_to_detachment_id END,
      desirable = CASE WHEN v_patch ? 'desirable' THEN v_rec.desirable ELSE desirable END, detachment_id = CASE WHEN v_patch ? 'detachment_id' THEN v_rec.detachment_id ELSE detachment_id END, effective_date = CASE WHEN v_patch ? 'effective_date' THEN v_rec.effective_date ELSE effective_date END,
      exit_sub_reason = CASE WHEN v_patch ? 'exit_sub_reason' THEN v_rec.exit_sub_reason ELSE exit_sub_reason END, expected_return = CASE WHEN v_patch ? 'expected_return' THEN v_rec.expected_return ELSE expected_return END,
      extended_guard_data = CASE WHEN v_patch ? 'extended_guard_data' THEN v_rec.extended_guard_data ELSE extended_guard_data END, may_reapply = CASE WHEN v_patch ? 'may_reapply' THEN v_rec.may_reapply ELSE may_reapply END,
      ml_birth_cert_url = CASE WHEN v_patch ? 'ml_birth_cert_url' THEN v_rec.ml_birth_cert_url ELSE ml_birth_cert_url END, movement_type = CASE WHEN v_patch ? 'movement_type' THEN v_rec.movement_type ELSE movement_type END, notes = CASE WHEN v_patch ? 'notes' THEN v_rec.notes ELSE notes END,
      pl_marriage_cert_url = CASE WHEN v_patch ? 'pl_marriage_cert_url' THEN v_rec.pl_marriage_cert_url ELSE pl_marriage_cert_url END, rbtd_attachment_url = CASE WHEN v_patch ? 'rbtd_attachment_url' THEN v_rec.rbtd_attachment_url ELSE rbtd_attachment_url END,
      rbtd_called_attachment_url = CASE WHEN v_patch ? 'rbtd_called_attachment_url' THEN v_rec.rbtd_called_attachment_url ELSE rbtd_called_attachment_url END, rbtd_called_person_name = CASE WHEN v_patch ? 'rbtd_called_person_name' THEN v_rec.rbtd_called_person_name ELSE rbtd_called_person_name END,
      rbtd_called_supv = CASE WHEN v_patch ? 'rbtd_called_supv' THEN v_rec.rbtd_called_supv ELSE rbtd_called_supv END, rbtd_duty_count_before_leave = CASE WHEN v_patch ? 'rbtd_duty_count_before_leave' THEN v_rec.rbtd_duty_count_before_leave ELSE rbtd_duty_count_before_leave END,
      rbtd_leave_end = CASE WHEN v_patch ? 'rbtd_leave_end' THEN v_rec.rbtd_leave_end ELSE rbtd_leave_end END, rbtd_leave_reason = CASE WHEN v_patch ? 'rbtd_leave_reason' THEN v_rec.rbtd_leave_reason ELSE rbtd_leave_reason END,
      rbtd_leave_start = CASE WHEN v_patch ? 'rbtd_leave_start' THEN v_rec.rbtd_leave_start ELSE rbtd_leave_start END, rbtd_leave_type = CASE WHEN v_patch ? 'rbtd_leave_type' THEN v_rec.rbtd_leave_type ELSE rbtd_leave_type END,
      rbtd_proof_attachment_url = CASE WHEN v_patch ? 'rbtd_proof_attachment_url' THEN v_rec.rbtd_proof_attachment_url ELSE rbtd_proof_attachment_url END, rbtd_proof_presented = CASE WHEN v_patch ? 'rbtd_proof_presented' THEN v_rec.rbtd_proof_presented ELSE rbtd_proof_presented END,
      rbtd_proof_presented_bool = CASE WHEN v_patch ? 'rbtd_proof_presented_bool' THEN v_rec.rbtd_proof_presented_bool ELSE rbtd_proof_presented_bool END, rbtd_recommendation = CASE WHEN v_patch ? 'rbtd_recommendation' THEN v_rec.rbtd_recommendation ELSE rbtd_recommendation END,
      rbtd_sl_el_count_30d = CASE WHEN v_patch ? 'rbtd_sl_el_count_30d' THEN v_rec.rbtd_sl_el_count_30d ELSE rbtd_sl_el_count_30d END, rbtd_texted_attachment_url = CASE WHEN v_patch ? 'rbtd_texted_attachment_url' THEN v_rec.rbtd_texted_attachment_url ELSE rbtd_texted_attachment_url END,
      rbtd_texted_person_name = CASE WHEN v_patch ? 'rbtd_texted_person_name' THEN v_rec.rbtd_texted_person_name ELSE rbtd_texted_person_name END, rbtd_texted_supv = CASE WHEN v_patch ? 'rbtd_texted_supv' THEN v_rec.rbtd_texted_supv ELSE rbtd_texted_supv END,
      rbtd_third_day_update_count = CASE WHEN v_patch ? 'rbtd_third_day_update_count' THEN v_rec.rbtd_third_day_update_count ELSE rbtd_third_day_update_count END, rbtd_time_called_supv = CASE WHEN v_patch ? 'rbtd_time_called_supv' THEN v_rec.rbtd_time_called_supv ELSE rbtd_time_called_supv END,
      rbtd_time_texted_supv = CASE WHEN v_patch ? 'rbtd_time_texted_supv' THEN v_rec.rbtd_time_texted_supv ELSE rbtd_time_texted_supv END, rbtd_violation = CASE WHEN v_patch ? 'rbtd_violation' THEN v_rec.rbtd_violation ELSE rbtd_violation END,
      recalled_guard_data = CASE WHEN v_patch ? 'recalled_guard_data' THEN v_rec.recalled_guard_data ELSE recalled_guard_data END, reviewer_notes = CASE WHEN v_patch ? 'reviewer_notes' THEN v_rec.reviewer_notes ELSE reviewer_notes END,
      scr_called_at = CASE WHEN v_patch ? 'scr_called_at' THEN v_rec.scr_called_at ELSE scr_called_at END, scr_called_attachment_url = CASE WHEN v_patch ? 'scr_called_attachment_url' THEN v_rec.scr_called_attachment_url ELSE scr_called_attachment_url END,
      scr_called_person = CASE WHEN v_patch ? 'scr_called_person' THEN v_rec.scr_called_person ELSE scr_called_person END, scr_called_supv = CASE WHEN v_patch ? 'scr_called_supv' THEN v_rec.scr_called_supv ELSE scr_called_supv END,
      scr_proof_attachment_url = CASE WHEN v_patch ? 'scr_proof_attachment_url' THEN v_rec.scr_proof_attachment_url ELSE scr_proof_attachment_url END, scr_proof_presented = CASE WHEN v_patch ? 'scr_proof_presented' THEN v_rec.scr_proof_presented ELSE scr_proof_presented END,
      scr_texted_at = CASE WHEN v_patch ? 'scr_texted_at' THEN v_rec.scr_texted_at ELSE scr_texted_at END, scr_texted_attachment_url = CASE WHEN v_patch ? 'scr_texted_attachment_url' THEN v_rec.scr_texted_attachment_url ELSE scr_texted_attachment_url END,
      scr_texted_person = CASE WHEN v_patch ? 'scr_texted_person' THEN v_rec.scr_texted_person ELSE scr_texted_person END, scr_texted_supv = CASE WHEN v_patch ? 'scr_texted_supv' THEN v_rec.scr_texted_supv ELSE scr_texted_supv END,
      shift = CASE WHEN v_patch ? 'shift' THEN v_rec.shift ELSE shift END, susp_deviation = CASE WHEN v_patch ? 'susp_deviation' THEN v_rec.susp_deviation ELSE susp_deviation END, susp_return_after = CASE WHEN v_patch ? 'susp_return_after' THEN v_rec.susp_return_after ELSE susp_return_after END,
      tl_attachment_url = CASE WHEN v_patch ? 'tl_attachment_url' THEN v_rec.tl_attachment_url ELSE tl_attachment_url END, tl_course_type = CASE WHEN v_patch ? 'tl_course_type' THEN v_rec.tl_course_type ELSE tl_course_type END,
      tl_training_school = CASE WHEN v_patch ? 'tl_training_school' THEN v_rec.tl_training_school ELSE tl_training_school END, ui_deviation = CASE WHEN v_patch ? 'ui_deviation' THEN v_rec.ui_deviation ELSE ui_deviation END,
      ui_explanation_url = CASE WHEN v_patch ? 'ui_explanation_url' THEN v_rec.ui_explanation_url ELSE ui_explanation_url END, ui_ias_url = CASE WHEN v_patch ? 'ui_ias_url' THEN v_rec.ui_ias_url ELSE ui_ias_url END,
      ui_others_url = CASE WHEN v_patch ? 'ui_others_url' THEN v_rec.ui_others_url ELSE ui_others_url END, ui_recommended_return_date = CASE WHEN v_patch ? 'ui_recommended_return_date' THEN v_rec.ui_recommended_return_date ELSE ui_recommended_return_date END,
      vl_location_during_leave = CASE WHEN v_patch ? 'vl_location_during_leave' THEN v_rec.vl_location_during_leave ELSE vl_location_during_leave END, vl_proof_ticket_url = CASE WHEN v_patch ? 'vl_proof_ticket_url' THEN v_rec.vl_proof_ticket_url ELSE vl_proof_ticket_url END,
      edited_by = auth.uid(), updated_at = now()
   WHERE id = p_id;
  RETURN jsonb_build_object('status', 'updated', 'changed', to_jsonb(ARRAY(SELECT k FROM jsonb_object_keys(v_patch) AS k ORDER BY k)), 'dropped', to_jsonb(v_dropped));
END
$fn$;
COMMENT ON FUNCTION public.gm_edit_movement(uuid, jsonb) IS 'Deployment edit of a movement report: a positive column allowlist (forbidden_key 22023), void exit rule (void_row 22023 / dropped keys), retype rules (type_not_editable, type_pair incl. linked_order 22023), P0002 not_found. Reply {"status":"updated","changed":[...],"dropped":[...]}. #2900 PR 1.';
REVOKE ALL ON FUNCTION public.gm_edit_movement(uuid, jsonb) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.gm_edit_movement(uuid, jsonb) TO authenticated;

-- replay-ok: reads the catalog only (pg_proc).
DO $verify_gmel$
BEGIN
  IF (SELECT count(*) FROM pg_proc p
       WHERE p.pronamespace = 'public'::regnamespace AND p.proname = 'gm_edit_movement'
         AND p.prosecdef AND p.proconfig @> ARRAY['search_path=public, pg_temp', 'lock_timeout=5s'] AND cardinality(p.proconfig) = 2
         AND p.prosrc LIKE '%type_pair (linked_order)%'
         AND has_function_privilege('authenticated', p.oid, 'EXECUTE')
         AND NOT has_function_privilege('anon', p.oid, 'EXECUTE') AND NOT has_function_privilege('public', p.oid, 'EXECUTE') AND NOT has_function_privilege('service_role', p.oid, 'EXECUTE')) <> 1 THEN
    RAISE EXCEPTION 'gm_edit_movement_linked_order: gm_edit_movement is not the SECURITY DEFINER function with the linked-order check and EXECUTE for authenticated only';
  END IF;
END $verify_gmel$;
