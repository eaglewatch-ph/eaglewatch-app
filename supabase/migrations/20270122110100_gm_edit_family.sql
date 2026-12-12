-- #2900 PR 1, file A (additive; applied BEFORE the merge): the edit family of Guard Movement as SECURITY DEFINER entry points, so the app can stop writing guard_movement_reports directly.
--   gm_edit_movement(id, patch)         deployment_edit. A POSITIVE allowlist of columns (the c_allow literal below = every column FORM_TO_COLUMN reaches from TYPED_FORM_FIELDS, plus the report-edit
--                                       columns; the app test pins both ways). Any other key (review_status, applied_to_status, guard_id, returned_by, applied_seq, edited_by, ...) is 22023 forbidden_key.
--                                       One static UPDATE (no dynamic SQL) stamping edited_by / updated_at. A void row (withdrawn or cancelled) whose STORED or RESULTING type is an exit type (resigned / dismissed /
--                                       backout / awol_permanent / awol_confirmed) may not have exit_sub_reason / desirable / may_reapply CHANGED (the sync trigger would rewrite the episode it once closed, also
--                                       after a retype out of and back into an exit type): when both types are awol_confirmed the keys are dropped (reply "dropped"), else 22023 void_row; re-sending
--                                       the stored value passes (the report form re-sends nulls). A CHANGED movement_type must be one the report editor offers (22023 type_not_editable; a row already of another
--                                       type stays editable for other columns) and may not leave a (type, review_status) pair the type cannot be in (22023 type_pair; the #3050 R7-B1 / R8-B1 rule). Protected import-return and auto-filed resignation rows get NO rule
--                                       here: their triggers read the JWT claims and still judge the real caller inside this DEFINER function.
--   gm_extend_borrowed_return(id, date) deployment_edit. 'extended' | 'not_found' | 'not_active' (not a borrowed loan, or already returned) | 'not_later' (a current date exists and the new one is not after it).
--   gm_delete_movement(id)              super_admin. Refuses a movement listed in gm_untrusted_movements and not cleared ('provenance_unverified'); 'referenced' when a foreign key keeps the row;
--                                       otherwise deletes and returns photo_urls. Triggers that refuse a protected row keep raising.
-- Every function: _gm_require is the FIRST statement (before any lock or read); lock order guard (employees) -> [the linking guard_requests row(s), delete only] -> movement, then the guard id is rechecked
-- (55000 "changed during the call, retry"); SET search_path = public, pg_temp, lock_timeout 5s; EXECUTE for authenticated only.
-- BACKOUT: DROP FUNCTION public.gm_delete_movement(uuid), public.gm_extend_borrowed_return(uuid, date), public.gm_edit_movement(uuid, jsonb);
SET LOCAL lock_timeout = '5s';

-- replay-ok: reads the catalog only (pg_proc).
DO $pre_gmef$
BEGIN
  IF to_regprocedure('public._gm_require(text, uuid, uuid)') IS NULL OR to_regprocedure('public.can_edit_admin_section(text)') IS NULL THEN
    RAISE EXCEPTION 'gm_edit_family: _gm_require / can_edit_admin_section is missing (20270122110000 / 20270121130000 not applied)';
  END IF;
END $pre_gmef$;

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
COMMENT ON FUNCTION public.gm_edit_movement(uuid, jsonb) IS 'Deployment edit of a movement report: a positive column allowlist (forbidden_key 22023), void exit rule (void_row 22023 / dropped keys), retype rules (type_not_editable, type_pair 22023), P0002 not_found. Reply {"status":"updated","changed":[...],"dropped":[...]}. #2900 PR 1.';
REVOKE ALL ON FUNCTION public.gm_edit_movement(uuid, jsonb) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.gm_edit_movement(uuid, jsonb) TO authenticated;

CREATE OR REPLACE FUNCTION public.gm_extend_borrowed_return(p_id uuid, p_new date)
RETURNS text
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
SET lock_timeout = '5s'
AS $fn$
DECLARE
  v_guard uuid;
  v_row   public.guard_movement_reports;
BEGIN
  PERFORM public._gm_require('deployment_edit');
  IF p_id IS NULL OR p_new IS NULL THEN
    RAISE EXCEPTION 'gm_extend_borrowed_return: a movement and a date are required' USING ERRCODE = '22023';
  END IF;
  SELECT m.guard_id INTO v_guard FROM public.guard_movement_reports m WHERE m.id = p_id;
  IF NOT FOUND THEN
    RETURN 'not_found';
  END IF;
  PERFORM 1 FROM public.employees e WHERE e.id = v_guard FOR UPDATE;
  SELECT * INTO v_row FROM public.guard_movement_reports m WHERE m.id = p_id FOR UPDATE;
  IF NOT FOUND THEN
    RETURN 'not_found';
  END IF;
  IF v_row.guard_id IS DISTINCT FROM v_guard THEN
    RAISE EXCEPTION 'gm_extend_borrowed_return: changed during the call, retry' USING ERRCODE = '55000';
  END IF;
  IF v_row.review_status IS DISTINCT FROM 'borrowed' OR v_row.movement_type IS DISTINCT FROM 'on_duty_borrowed' OR v_row.returned_at IS NOT NULL THEN
    RETURN 'not_active';
  END IF;
  IF v_row.expected_return IS NOT NULL AND p_new <= v_row.expected_return THEN
    RETURN 'not_later';
  END IF;
  UPDATE public.guard_movement_reports SET expected_return = p_new, edited_by = auth.uid(), updated_at = now() WHERE id = p_id;
  RETURN 'extended';
END
$fn$;
COMMENT ON FUNCTION public.gm_extend_borrowed_return(uuid, date) IS 'Deployment edit: push an active loan''s expected return later (a NULL current date accepts any). Returns extended | not_found | not_active | not_later. #2900 PR 1.';
REVOKE ALL ON FUNCTION public.gm_extend_borrowed_return(uuid, date) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.gm_extend_borrowed_return(uuid, date) TO authenticated;

CREATE OR REPLACE FUNCTION public.gm_delete_movement(p_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
SET lock_timeout = '5s'
AS $fn$
DECLARE
  v_guard  uuid;
  v_guard2 uuid;
  v_photos text[];
  v_rows   integer;
BEGIN
  PERFORM public._gm_require('super_admin');
  IF p_id IS NULL THEN
    RAISE EXCEPTION 'gm_delete_movement: a movement is required' USING ERRCODE = '22023';
  END IF;
  SELECT m.guard_id INTO v_guard FROM public.guard_movement_reports m WHERE m.id = p_id;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('status', 'not_found');
  END IF;
  PERFORM 1 FROM public.employees e WHERE e.id = v_guard FOR UPDATE;
  -- the request(s) that link the movement: the delete sets their link to NULL, so they are locked first (the restore's order)
  PERFORM 1 FROM public.guard_requests r WHERE r.materialized_movement_id = p_id ORDER BY r.id FOR UPDATE;
  SELECT m.guard_id INTO v_guard2 FROM public.guard_movement_reports m WHERE m.id = p_id FOR UPDATE;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('status', 'not_found');
  END IF;
  IF v_guard2 IS DISTINCT FROM v_guard THEN
    RAISE EXCEPTION 'gm_delete_movement: changed during the call, retry' USING ERRCODE = '55000';
  END IF;
  IF EXISTS (SELECT 1 FROM public.gm_untrusted_movements u WHERE u.movement_id = p_id AND u.cleared_at IS NULL) THEN
    RETURN jsonb_build_object('status', 'provenance_unverified');
  END IF;
  BEGIN
    DELETE FROM public.guard_movement_reports m WHERE m.id = p_id RETURNING m.photo_urls INTO v_photos;
    GET DIAGNOSTICS v_rows = ROW_COUNT;
  EXCEPTION WHEN foreign_key_violation THEN
    RETURN jsonb_build_object('status', 'referenced');
  END;
  IF v_rows = 0 THEN
    RETURN jsonb_build_object('status', 'not_found');
  END IF;
  RETURN jsonb_build_object('status', 'deleted', 'photo_urls', to_jsonb(coalesce(v_photos, ARRAY[]::text[])));
END
$fn$;
COMMENT ON FUNCTION public.gm_delete_movement(uuid) IS 'Super admin deletes a movement report: not_found | provenance_unverified (listed untrusted, not cleared) | referenced (a foreign key keeps it) | deleted with photo_urls. Refusing triggers still raise. #2900 PR 1.';
REVOKE ALL ON FUNCTION public.gm_delete_movement(uuid) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.gm_delete_movement(uuid) TO authenticated;

-- replay-ok: reads the catalog only (pg_proc).
DO $verify_gmef$
BEGIN
  IF (SELECT count(*) FROM pg_proc p
       WHERE p.pronamespace = 'public'::regnamespace AND p.proname IN ('gm_edit_movement', 'gm_extend_borrowed_return', 'gm_delete_movement')
         AND p.prosecdef AND p.proconfig @> ARRAY['search_path=public, pg_temp', 'lock_timeout=5s'] AND cardinality(p.proconfig) = 2
         AND has_function_privilege('authenticated', p.oid, 'EXECUTE')
         AND NOT has_function_privilege('anon', p.oid, 'EXECUTE') AND NOT has_function_privilege('public', p.oid, 'EXECUTE') AND NOT has_function_privilege('service_role', p.oid, 'EXECUTE')) <> 3 THEN
    RAISE EXCEPTION 'gm_edit_family: the three functions are not SECURITY DEFINER with search_path + lock_timeout and EXECUTE for authenticated only';
  END IF;
END $verify_gmef$;
