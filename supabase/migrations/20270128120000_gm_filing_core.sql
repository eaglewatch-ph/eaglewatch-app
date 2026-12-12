-- #2900 PR 5, file A (compatible; applied BEFORE the merge with the owner's go; the new app changes no call): the single-filing core split, the Deployment / Manhour gates on every filing entry point, relief
-- restated DEFINER, the input list, the readiness predicate, and the Manhour direct-insert exception dropped. Also closes #3285 (an assignment order for a guard with an unresolved blocking tag).
--   1. gm_input_columns(p_op, p_type) IMMUTABLE: the columns a row may carry. Op 'file' only here (op 'submit' is PR 6). The list is the union of the keys the call sites serialize today
--      (lib/movements/file-input-columns.ts is its twin, pinned both ways by a vitest). NULL for a type that cannot be filed (request_back_to_duty, an unknown type).
--   2. _gm_file_movement_core(jsonb), owner-only (EXECUTE revoked from every role): today's gm_file_movement body (20270109100200) moved in with ONLY these additions: the positive input list
--      (22023 for a key outside gm_input_columns('file', type); owned columns are still refused by name first), the accepted facts validated (photo_urls: array of at most 50 strings;
--      training_warning: an assignment order's object with exactly the 8 snapshot keys), and the assignment-order blocking-tag check (#3285: has_blocking_tag, FAIL CLOSED on NULL, the guard's tags
--      FOR SHARE under the guard lock, refused as 'blocking_tag' 22023 with nothing written, before the duplicate check as the app's pre-check is). SECURITY DEFINER, search_path = public, pg_temp,
--      lock_timeout 5s; a non-READ COMMITTED transaction is refused (P0001) before any lock, and a permanently-out guard is refused (22023 'terminal_guard') for every type but the exit corrections and the
--      re-enrolment types (the SQL twin of TERMINAL_FILABLE_MOVEMENT_TYPES). Closed-store check, 'deployed' assignment order, duplicate parked as a needs_review row: unchanged.
--   3. gm_file_movement(jsonb) and gm_file_movement_if_unassigned(jsonb): same signatures, now DEFINER thin wrappers: _gm_require('deployment_edit') first, then the core (the if_unassigned one keeps its
--      guard-row lock, status and no-store checks). A read-only-Deployment admin, an HR-only or Manhour-only editor, a supervisor with a leftover classification: 42501.
--   4. bulk_apply_guard_movement: its OWN body, byte for byte (acknowledged assignment order, a duplicate is SKIPPED with o_skip_reason 'duplicate' and no row, episode capture, the same return table), plus
--      only SECURITY DEFINER, search_path = public, pg_temp, _gm_require('deployment_edit') as the first statement and the guard's tags read FOR SHARE before the blocking-tag check (as the single core does). NOT routed through the core. ACL unchanged (authenticated, service_role).
--   5. gm_file_relief_coverage: same signature, DEFINER, _gm_require('section:manhour') ONLY. Order: guard lock, the idempotency step unchanged (a retry answers already_recorded), the other-open-loan
--      refusal unchanged, then on the non-retry path only: the named dar_entries row is read FOR SHARE (the loan's borrowed_to_detachment_id must equal its detachment, and effective_date and expected_return its
--      work_date, else 22023) and the relief guard's source detachment must be its current home (22023); then the core directly.
--   6. gm_admin_insert_allowed restated WITHOUT the Manhour branch (the only Manhour writer is now the DEFINER relief function) and with the blocking-tag refusal on a Deployment editor's direct insert of an applied
--      assignment order (#3285; the rest of that role's direct writes stay for the later PRs). The body restated is PR 7's (20270128100400, #3379), not PR 0's: its HR new_guard branch (the revoke-time created_at cutoff and the permanent-out
--      exclusion) is kept byte-identical, the cutoff literal being read from the live function and written back, never resampled. The HR branch stays, as the old-app create in flight may still insert its new_guard row directly.
--   7. detachment_auto_close_writer_guard_ready() rewritten: ready only when gm_closed_store_conflict exists, _gm_file_movement_core and gm_commit_transition both reference it, and gm_file_movement,
--      gm_file_movement_if_unassigned and gm_file_relief_coverage all reference the core. Same migration as the split, or the nightly auto-close would hold writer_guard_missing from the moment this applies.
--
-- PREVIOUS DEPLOY keeps working: the same names, the same payloads. Every honest call of today's app is inside gm_input_columns (the vitest serializes the real builders); the app callers of the filing
-- functions are all Deployment-gated (requireSectionEdit('deployment')) and the DAR relief caller is Manhour-gated. The relief function no longer needs the Deployment right.
-- md5 PINS (md5(prosrc)), before -> after:
--   gm_file_movement: 8434849e12f8e85b1bb4e3e546ff6cde -> 54659b3beb8cbe9e3f970453bcdfef1d
--   gm_file_movement_if_unassigned: dbff07859ee6647f3c1d2559037cd665 -> 42c606a7d5d53bf67f6dd9714dba45f7
--   gm_file_relief_coverage: adb85fb9971676469417e815468916ff -> 7444258dda4971343355f08609384c17
--   bulk_apply_guard_movement: 918930902f114ce17d37aa08154e20cf -> 7ad986a0990c51915c82e5ad4d96deaa
--   gm_admin_insert_allowed: PR 7's body is not byte-stable (the cutoff literal is the clock of the database that ran 20270128100400), so this one pin is md5(prosrc) with that literal replaced by '@' (the regexp in the prelude):
--     1504d23b3287073ae4e1466f1af58546 -> 4a1c966f3098acca2d16d0a4b2efc8b9
--   detachment_auto_close_writer_guard_ready: da335bb2fad336dda12ad75ca8fc86f9 -> 9ecd45707d114e80a0e1bc522cd920e8
-- BACKOUT (owner script, ONE transaction, md5-guarded; revert the app commit FIRST (it changes no call, so only the vitest list goes)): BEGIN; SET LOCAL lock_timeout = '5s'; a DO block that raises unless each
--   of the six functions above has its 'after' md5; then, verbatim, in this order: gm_file_relief_coverage (20261118120000 lines 62-235) and gm_file_movement (20270109100200 lines 291-561) as INVOKER
--   statements, then gm_file_movement_if_unassigned (20261128100000 lines 534-569), bulk_apply_guard_movement (20270109100000 lines 27-202), gm_admin_insert_allowed (20270128100400's function, its created_at cutoff literal read from the live body first),
--   detachment_auto_close_writer_guard_ready (20261119110000 lines 18-29), each followed by its REVOKE ALL ... FROM PUBLIC, anon, authenticated, service_role and the GRANT of its previous ACL; then
--   DROP FUNCTION public._gm_file_movement_core(jsonb), public.gm_input_columns(text, text); a DO block that checks the 'before' md5s; COMMIT.
--   (The wrappers go back to INVOKER bodies first so nothing calls the dropped core.)
SET LOCAL lock_timeout = '5s';

-- ---- 0. prelude: raises, changing nothing, unless everything this file relies on exists with the right ACL and each function it restates is exactly the body it was written against (or the one it writes: a re-run) ---
-- replay-ok: compares the bodies and ACLs of functions this repo's own migrations define; it names no production row and holds on a from-zero replay.
DO $pre_gmfc$
DECLARE
  r record;
  v_n int;
  v_md5 text;
BEGIN
  FOR r IN SELECT * FROM (VALUES
    ('_gm_require(text, uuid, uuid)'), ('_gm_actor_role(uuid)'), ('can_edit_admin_section(text)'), ('gm_closed_store_conflict(text, uuid, text, uuid, boolean)'),
    ('has_blocking_tag(uuid)'), ('gm_commit_transition(jsonb)')) AS t(sig)
  LOOP
    IF to_regprocedure('public.' || r.sig) IS NULL THEN
      RAISE EXCEPTION 'gm_filing_core: public.% is missing (an earlier #2900 migration is not applied); nothing changed', r.sig;
    END IF;
  END LOOP;
  -- the owner-only helpers stay owner-only (a grant to a session role would make the Deployment gate callable as a function of its own)
  IF has_function_privilege('authenticated', 'public._gm_require(text, uuid, uuid)', 'EXECUTE') OR has_function_privilege('anon', 'public._gm_require(text, uuid, uuid)', 'EXECUTE') THEN
    RAISE EXCEPTION 'gm_filing_core: _gm_require is executable by a session role; nothing changed';
  END IF;
  IF NOT has_function_privilege('authenticated', 'public.can_edit_admin_section(text)', 'EXECUTE') OR has_function_privilege('anon', 'public.can_edit_admin_section(text)', 'EXECUTE') THEN
    RAISE EXCEPTION 'gm_filing_core: can_edit_admin_section has not the ACL this file relies on (authenticated yes, anon no); nothing changed';
  END IF;
  IF (SELECT prosrc FROM pg_proc WHERE oid = 'public.gm_commit_transition(jsonb)'::regprocedure) NOT LIKE '%gm_closed_store_conflict%' THEN
    RAISE EXCEPTION 'gm_filing_core: gm_commit_transition no longer references gm_closed_store_conflict (the readiness predicate below needs it); nothing changed';
  END IF;
  FOR r IN SELECT * FROM (VALUES
    ('gm_file_movement', '8434849e12f8e85b1bb4e3e546ff6cde', '54659b3beb8cbe9e3f970453bcdfef1d'),
    ('gm_file_movement_if_unassigned', 'dbff07859ee6647f3c1d2559037cd665', '42c606a7d5d53bf67f6dd9714dba45f7'),
    ('gm_file_relief_coverage', 'adb85fb9971676469417e815468916ff', '7444258dda4971343355f08609384c17'),
    ('bulk_apply_guard_movement', '918930902f114ce17d37aa08154e20cf', '7ad986a0990c51915c82e5ad4d96deaa'),
    ('gm_admin_insert_allowed', '1504d23b3287073ae4e1466f1af58546', '4a1c966f3098acca2d16d0a4b2efc8b9'),   -- md5 of prosrc with the created_at cutoff literal masked (see the loop)
    ('detachment_auto_close_writer_guard_ready', 'da335bb2fad336dda12ad75ca8fc86f9', '9ecd45707d114e80a0e1bc522cd920e8')
  ) AS t(fname, old_md5, new_md5)
  LOOP
    SELECT count(*), max(md5(CASE WHEN p.proname = 'gm_admin_insert_allowed'
                                                       THEN regexp_replace(p.prosrc, 'e\.created_at < ''[^'']+''::timestamptz', 'e.created_at < ''@''::timestamptz')   -- PR 7's cutoff literal differs per database
                                                       ELSE p.prosrc END)) INTO v_n, v_md5 FROM pg_proc p WHERE p.pronamespace = 'public'::regnamespace AND p.proname = r.fname;
    IF v_n <> 1 OR v_md5 NOT IN (r.old_md5, r.new_md5) THEN
      RAISE EXCEPTION 'gm_filing_core: % is missing, overloaded or not the body this migration was written against (md5 %); nothing was touched', r.fname, v_md5;
    END IF;
  END LOOP;
END
$pre_gmfc$;

-- ---- 1. gm_input_columns ---------------------------------------------------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.gm_input_columns(p_op text, p_type text)
RETURNS text[]
LANGUAGE plpgsql
IMMUTABLE
SET search_path = public, pg_temp
AS $fn$
BEGIN
  IF p_op IS DISTINCT FROM 'file' THEN
    RETURN NULL;   -- op 'submit' belongs to PR 6; any other op has no list
  END IF;
  RETURN CASE p_type
    WHEN 'new_guard' THEN ARRAY['guard_id', 'detachment_id', 'movement_type', 'effective_date', 'expected_return', 'notes', 'reviewer_notes', 'shift', 'photo_urls', 'recalled_guard_data', 'extended_guard_data', 'pl_marriage_cert_url', 'ml_birth_cert_url', 'vl_proof_ticket_url', 'tl_attachment_url', 'el_attachment_url', 'sl_attachment_url', 'ui_explanation_url', 'ui_ias_url', 'ui_others_url', 'awol_attachment_url']
    WHEN 'for_interview' THEN ARRAY['guard_id', 'detachment_id', 'movement_type', 'effective_date', 'expected_return', 'notes', 'reviewer_notes', 'shift', 'photo_urls', 'recalled_guard_data', 'extended_guard_data', 'pl_marriage_cert_url', 'ml_birth_cert_url', 'vl_proof_ticket_url', 'tl_attachment_url', 'el_attachment_url', 'sl_attachment_url', 'ui_explanation_url', 'ui_ias_url', 'ui_others_url', 'awol_attachment_url', 'ao_report_time', 'ao_shift', 'ao_sounded_off', 'ao_sounded_off_at', 'ao_sic_id', 'ao_firearm_kind', 'ao_firearm_make_cal', 'ao_firearm_serial', 'ao_firearm_lic_validity', 'ao_control_no']
    WHEN 'for_ojt' THEN ARRAY['guard_id', 'detachment_id', 'movement_type', 'effective_date', 'expected_return', 'notes', 'reviewer_notes', 'shift', 'photo_urls', 'recalled_guard_data', 'extended_guard_data', 'pl_marriage_cert_url', 'ml_birth_cert_url', 'vl_proof_ticket_url', 'tl_attachment_url', 'el_attachment_url', 'sl_attachment_url', 'ui_explanation_url', 'ui_ias_url', 'ui_others_url', 'awol_attachment_url', 'ao_report_time', 'ao_shift', 'ao_sounded_off', 'ao_sounded_off_at', 'ao_sic_id', 'ao_firearm_kind', 'ao_firearm_make_cal', 'ao_firearm_serial', 'ao_firearm_lic_validity', 'ao_control_no']
    WHEN 'assignment_order' THEN ARRAY['guard_id', 'detachment_id', 'movement_type', 'effective_date', 'expected_return', 'notes', 'reviewer_notes', 'shift', 'photo_urls', 'recalled_guard_data', 'extended_guard_data', 'pl_marriage_cert_url', 'ml_birth_cert_url', 'vl_proof_ticket_url', 'tl_attachment_url', 'el_attachment_url', 'sl_attachment_url', 'ui_explanation_url', 'ui_ias_url', 'ui_others_url', 'awol_attachment_url', 'ao_report_time', 'ao_shift', 'ao_sounded_off', 'ao_sounded_off_at', 'ao_sic_id', 'ao_firearm_kind', 'ao_firearm_make_cal', 'ao_firearm_serial', 'ao_firearm_lic_validity', 'ao_control_no', 'training_warning']
    WHEN 'on_educational_leave' THEN ARRAY['guard_id', 'detachment_id', 'movement_type', 'effective_date', 'expected_return', 'notes', 'reviewer_notes', 'shift', 'photo_urls', 'recalled_guard_data', 'extended_guard_data', 'pl_marriage_cert_url', 'ml_birth_cert_url', 'vl_proof_ticket_url', 'tl_attachment_url', 'el_attachment_url', 'sl_attachment_url', 'ui_explanation_url', 'ui_ias_url', 'ui_others_url', 'awol_attachment_url']
    WHEN 'on_vacation_leave' THEN ARRAY['guard_id', 'detachment_id', 'movement_type', 'effective_date', 'expected_return', 'notes', 'reviewer_notes', 'shift', 'photo_urls', 'recalled_guard_data', 'extended_guard_data', 'pl_marriage_cert_url', 'ml_birth_cert_url', 'vl_proof_ticket_url', 'tl_attachment_url', 'el_attachment_url', 'sl_attachment_url', 'ui_explanation_url', 'ui_ias_url', 'ui_others_url', 'awol_attachment_url', 'vl_location_during_leave']
    WHEN 'on_paternity_leave' THEN ARRAY['guard_id', 'detachment_id', 'movement_type', 'effective_date', 'expected_return', 'notes', 'reviewer_notes', 'shift', 'photo_urls', 'recalled_guard_data', 'extended_guard_data', 'pl_marriage_cert_url', 'ml_birth_cert_url', 'vl_proof_ticket_url', 'tl_attachment_url', 'el_attachment_url', 'sl_attachment_url', 'ui_explanation_url', 'ui_ias_url', 'ui_others_url', 'awol_attachment_url', 'scr_texted_supv', 'scr_texted_at', 'scr_texted_person', 'scr_texted_attachment_url', 'scr_called_supv', 'scr_called_at', 'scr_called_person', 'scr_called_attachment_url', 'scr_proof_presented', 'scr_proof_attachment_url']
    WHEN 'on_maternity_leave' THEN ARRAY['guard_id', 'detachment_id', 'movement_type', 'effective_date', 'expected_return', 'notes', 'reviewer_notes', 'shift', 'photo_urls', 'recalled_guard_data', 'extended_guard_data', 'pl_marriage_cert_url', 'ml_birth_cert_url', 'vl_proof_ticket_url', 'tl_attachment_url', 'el_attachment_url', 'sl_attachment_url', 'ui_explanation_url', 'ui_ias_url', 'ui_others_url', 'awol_attachment_url', 'scr_texted_supv', 'scr_texted_at', 'scr_texted_person', 'scr_texted_attachment_url', 'scr_called_supv', 'scr_called_at', 'scr_called_person', 'scr_called_attachment_url', 'scr_proof_presented', 'scr_proof_attachment_url']
    WHEN 'on_201_completion_leave' THEN ARRAY['guard_id', 'detachment_id', 'movement_type', 'effective_date', 'expected_return', 'notes', 'reviewer_notes', 'shift', 'photo_urls', 'recalled_guard_data', 'extended_guard_data', 'pl_marriage_cert_url', 'ml_birth_cert_url', 'vl_proof_ticket_url', 'tl_attachment_url', 'el_attachment_url', 'sl_attachment_url', 'ui_explanation_url', 'ui_ias_url', 'ui_others_url', 'awol_attachment_url']
    WHEN 'on_training_leave' THEN ARRAY['guard_id', 'detachment_id', 'movement_type', 'effective_date', 'expected_return', 'notes', 'reviewer_notes', 'shift', 'photo_urls', 'recalled_guard_data', 'extended_guard_data', 'pl_marriage_cert_url', 'ml_birth_cert_url', 'vl_proof_ticket_url', 'tl_attachment_url', 'el_attachment_url', 'sl_attachment_url', 'ui_explanation_url', 'ui_ias_url', 'ui_others_url', 'awol_attachment_url', 'tl_course_type', 'tl_training_school']
    WHEN 'on_emergency_leave' THEN ARRAY['guard_id', 'detachment_id', 'movement_type', 'effective_date', 'expected_return', 'notes', 'reviewer_notes', 'shift', 'photo_urls', 'recalled_guard_data', 'extended_guard_data', 'pl_marriage_cert_url', 'ml_birth_cert_url', 'vl_proof_ticket_url', 'tl_attachment_url', 'el_attachment_url', 'sl_attachment_url', 'ui_explanation_url', 'ui_ias_url', 'ui_others_url', 'awol_attachment_url', 'el_time_texted_supv', 'el_time_called_supv', 'el_called_by', 'el_answered_by', 'el_called_at', 'el_emergency', 'el_planned_medicine', 'el_used_medicine', 'el_count_3mo', 'el_duty_count_before_leave', 'el_kailangan', 'el_evidence', 'scr_texted_supv', 'scr_texted_at', 'scr_texted_person', 'scr_texted_attachment_url', 'scr_called_supv', 'scr_called_at', 'scr_called_person', 'scr_called_attachment_url', 'scr_proof_presented', 'scr_proof_attachment_url']
    WHEN 'on_sick_leave' THEN ARRAY['guard_id', 'detachment_id', 'movement_type', 'effective_date', 'expected_return', 'notes', 'reviewer_notes', 'shift', 'photo_urls', 'recalled_guard_data', 'extended_guard_data', 'pl_marriage_cert_url', 'ml_birth_cert_url', 'vl_proof_ticket_url', 'tl_attachment_url', 'el_attachment_url', 'sl_attachment_url', 'ui_explanation_url', 'ui_ias_url', 'ui_others_url', 'awol_attachment_url', 'sl_time_texted_supv', 'sl_time_called_supv', 'sl_called_by', 'sl_answered_by', 'sl_called_at', 'sl_sakit', 'sl_planned_medicine', 'sl_used_medicine', 'sl_count_3mo', 'sl_duty_count_before_leave', 'sl_kailangan', 'sl_evidence', 'scr_texted_supv', 'scr_texted_at', 'scr_texted_person', 'scr_texted_attachment_url', 'scr_called_supv', 'scr_called_at', 'scr_called_person', 'scr_called_attachment_url', 'scr_proof_presented', 'scr_proof_attachment_url']
    WHEN 'under_investigation' THEN ARRAY['guard_id', 'detachment_id', 'movement_type', 'effective_date', 'expected_return', 'notes', 'reviewer_notes', 'shift', 'photo_urls', 'recalled_guard_data', 'extended_guard_data', 'pl_marriage_cert_url', 'ml_birth_cert_url', 'vl_proof_ticket_url', 'tl_attachment_url', 'el_attachment_url', 'sl_attachment_url', 'ui_explanation_url', 'ui_ias_url', 'ui_others_url', 'awol_attachment_url', 'ui_deviation', 'ui_recommended_return_date']
    WHEN 'suspended' THEN ARRAY['guard_id', 'detachment_id', 'movement_type', 'effective_date', 'expected_return', 'notes', 'reviewer_notes', 'shift', 'photo_urls', 'recalled_guard_data', 'extended_guard_data', 'pl_marriage_cert_url', 'ml_birth_cert_url', 'vl_proof_ticket_url', 'tl_attachment_url', 'el_attachment_url', 'sl_attachment_url', 'ui_explanation_url', 'ui_ias_url', 'ui_others_url', 'awol_attachment_url', 'susp_deviation', 'susp_return_after']
    WHEN 'awol_confirmed' THEN ARRAY['guard_id', 'detachment_id', 'movement_type', 'effective_date', 'expected_return', 'notes', 'reviewer_notes', 'shift', 'photo_urls', 'recalled_guard_data', 'extended_guard_data', 'pl_marriage_cert_url', 'ml_birth_cert_url', 'vl_proof_ticket_url', 'tl_attachment_url', 'el_attachment_url', 'sl_attachment_url', 'ui_explanation_url', 'ui_ias_url', 'ui_others_url', 'awol_attachment_url', 'exit_sub_reason']
    WHEN 'awol_unverified' THEN ARRAY['guard_id', 'detachment_id', 'movement_type', 'effective_date', 'expected_return', 'notes', 'reviewer_notes', 'shift', 'photo_urls', 'recalled_guard_data', 'extended_guard_data', 'pl_marriage_cert_url', 'ml_birth_cert_url', 'vl_proof_ticket_url', 'tl_attachment_url', 'el_attachment_url', 'sl_attachment_url', 'ui_explanation_url', 'ui_ias_url', 'ui_others_url', 'awol_attachment_url']
    WHEN 'awol_notice_sent' THEN ARRAY['guard_id', 'detachment_id', 'movement_type', 'effective_date', 'expected_return', 'notes', 'reviewer_notes', 'shift', 'photo_urls', 'recalled_guard_data', 'extended_guard_data', 'pl_marriage_cert_url', 'ml_birth_cert_url', 'vl_proof_ticket_url', 'tl_attachment_url', 'el_attachment_url', 'sl_attachment_url', 'ui_explanation_url', 'ui_ias_url', 'ui_others_url', 'awol_attachment_url']
    WHEN 'awol_permanent' THEN ARRAY['guard_id', 'detachment_id', 'movement_type', 'effective_date', 'expected_return', 'notes', 'reviewer_notes', 'shift', 'photo_urls', 'recalled_guard_data', 'extended_guard_data', 'pl_marriage_cert_url', 'ml_birth_cert_url', 'vl_proof_ticket_url', 'tl_attachment_url', 'el_attachment_url', 'sl_attachment_url', 'ui_explanation_url', 'ui_ias_url', 'ui_others_url', 'awol_attachment_url', 'exit_sub_reason']
    WHEN 'reserve' THEN ARRAY['guard_id', 'detachment_id', 'movement_type', 'effective_date', 'expected_return', 'notes', 'reviewer_notes', 'shift', 'photo_urls', 'recalled_guard_data', 'extended_guard_data', 'pl_marriage_cert_url', 'ml_birth_cert_url', 'vl_proof_ticket_url', 'tl_attachment_url', 'el_attachment_url', 'sl_attachment_url', 'ui_explanation_url', 'ui_ias_url', 'ui_others_url', 'awol_attachment_url']
    WHEN 'floating' THEN ARRAY['guard_id', 'detachment_id', 'movement_type', 'effective_date', 'expected_return', 'notes', 'reviewer_notes', 'shift', 'photo_urls', 'recalled_guard_data', 'extended_guard_data', 'pl_marriage_cert_url', 'ml_birth_cert_url', 'vl_proof_ticket_url', 'tl_attachment_url', 'el_attachment_url', 'sl_attachment_url', 'ui_explanation_url', 'ui_ias_url', 'ui_others_url', 'awol_attachment_url']
    WHEN 'quarantine' THEN ARRAY['guard_id', 'detachment_id', 'movement_type', 'effective_date', 'expected_return', 'notes', 'reviewer_notes', 'shift', 'photo_urls', 'recalled_guard_data', 'extended_guard_data', 'pl_marriage_cert_url', 'ml_birth_cert_url', 'vl_proof_ticket_url', 'tl_attachment_url', 'el_attachment_url', 'sl_attachment_url', 'ui_explanation_url', 'ui_ias_url', 'ui_others_url', 'awol_attachment_url']
    WHEN 'on_lockdown' THEN ARRAY['guard_id', 'detachment_id', 'movement_type', 'effective_date', 'expected_return', 'notes', 'reviewer_notes', 'shift', 'photo_urls', 'recalled_guard_data', 'extended_guard_data', 'pl_marriage_cert_url', 'ml_birth_cert_url', 'vl_proof_ticket_url', 'tl_attachment_url', 'el_attachment_url', 'sl_attachment_url', 'ui_explanation_url', 'ui_ias_url', 'ui_others_url', 'awol_attachment_url']
    WHEN 'no_transportation' THEN ARRAY['guard_id', 'detachment_id', 'movement_type', 'effective_date', 'expected_return', 'notes', 'reviewer_notes', 'shift', 'photo_urls', 'recalled_guard_data', 'extended_guard_data', 'pl_marriage_cert_url', 'ml_birth_cert_url', 'vl_proof_ticket_url', 'tl_attachment_url', 'el_attachment_url', 'sl_attachment_url', 'ui_explanation_url', 'ui_ias_url', 'ui_others_url', 'awol_attachment_url']
    WHEN 'on_duty_borrowed' THEN ARRAY['guard_id', 'detachment_id', 'movement_type', 'effective_date', 'expected_return', 'notes', 'reviewer_notes', 'shift', 'photo_urls', 'recalled_guard_data', 'extended_guard_data', 'pl_marriage_cert_url', 'ml_birth_cert_url', 'vl_proof_ticket_url', 'tl_attachment_url', 'el_attachment_url', 'sl_attachment_url', 'ui_explanation_url', 'ui_ias_url', 'ui_others_url', 'awol_attachment_url', 'borrowed_to_detachment_id']
    WHEN 'backout' THEN ARRAY['guard_id', 'detachment_id', 'movement_type', 'effective_date', 'expected_return', 'notes', 'reviewer_notes', 'shift', 'photo_urls', 'recalled_guard_data', 'extended_guard_data', 'pl_marriage_cert_url', 'ml_birth_cert_url', 'vl_proof_ticket_url', 'tl_attachment_url', 'el_attachment_url', 'sl_attachment_url', 'ui_explanation_url', 'ui_ias_url', 'ui_others_url', 'awol_attachment_url', 'exit_sub_reason']
    WHEN 'resigned' THEN ARRAY['guard_id', 'detachment_id', 'movement_type', 'effective_date', 'expected_return', 'notes', 'reviewer_notes', 'shift', 'photo_urls', 'recalled_guard_data', 'extended_guard_data', 'pl_marriage_cert_url', 'ml_birth_cert_url', 'vl_proof_ticket_url', 'tl_attachment_url', 'el_attachment_url', 'sl_attachment_url', 'ui_explanation_url', 'ui_ias_url', 'ui_others_url', 'awol_attachment_url', 'exit_sub_reason', 'desirable']
    WHEN 'deceased' THEN ARRAY['guard_id', 'detachment_id', 'movement_type', 'effective_date', 'expected_return', 'notes', 'reviewer_notes', 'shift', 'photo_urls', 'recalled_guard_data', 'extended_guard_data', 'pl_marriage_cert_url', 'ml_birth_cert_url', 'vl_proof_ticket_url', 'tl_attachment_url', 'el_attachment_url', 'sl_attachment_url', 'ui_explanation_url', 'ui_ias_url', 'ui_others_url', 'awol_attachment_url']
    WHEN 'dismissed' THEN ARRAY['guard_id', 'detachment_id', 'movement_type', 'effective_date', 'expected_return', 'notes', 'reviewer_notes', 'shift', 'photo_urls', 'recalled_guard_data', 'extended_guard_data', 'pl_marriage_cert_url', 'ml_birth_cert_url', 'vl_proof_ticket_url', 'tl_attachment_url', 'el_attachment_url', 'sl_attachment_url', 'ui_explanation_url', 'ui_ias_url', 'ui_others_url', 'awol_attachment_url', 'exit_sub_reason', 'may_reapply']
    WHEN 'swap_day_off' THEN ARRAY['guard_id', 'detachment_id', 'movement_type', 'effective_date', 'expected_return', 'notes', 'reviewer_notes', 'shift', 'photo_urls', 'recalled_guard_data', 'extended_guard_data', 'pl_marriage_cert_url', 'ml_birth_cert_url', 'vl_proof_ticket_url', 'tl_attachment_url', 'el_attachment_url', 'sl_attachment_url', 'ui_explanation_url', 'ui_ias_url', 'ui_others_url', 'awol_attachment_url']
    WHEN 'consecutive_day_off' THEN ARRAY['guard_id', 'detachment_id', 'movement_type', 'effective_date', 'expected_return', 'notes', 'reviewer_notes', 'shift', 'photo_urls', 'recalled_guard_data', 'extended_guard_data', 'pl_marriage_cert_url', 'ml_birth_cert_url', 'vl_proof_ticket_url', 'tl_attachment_url', 'el_attachment_url', 'sl_attachment_url', 'ui_explanation_url', 'ui_ias_url', 'ui_others_url', 'awol_attachment_url']
    ELSE NULL
  END;
END
$fn$;
COMMENT ON FUNCTION public.gm_input_columns(text, text) IS 'The columns a row may carry into a movement write: op file (single filing), per movement type; NULL when the type cannot be filed there. The union of the keys the call sites serialize (#2900 PR 5); twin of lib/movements/file-input-columns.ts.';
REVOKE ALL ON FUNCTION public.gm_input_columns(text, text) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.gm_input_columns(text, text) TO authenticated;

-- ---- 2. _gm_file_movement_core ---------------------------------------------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public._gm_file_movement_core(p jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
 SET lock_timeout TO '5s'
AS $function$
DECLARE
  v_system_actor constant uuid   := '00000000-0000-0000-0000-0000000005a5';  -- lib/system-actor.ts SYSTEM_ACTOR_ID
  v_top_allowed  constant text[] := ARRAY['row', 'expected_status', 'dup_notes', 'licence_override_reason', 'require_no_tracker_report', 'assign_ao_control_no'];
  -- Columns this function owns; a row carrying any of them is refused.
  v_owned        constant text[] := ARRAY[
    'id', 'created_at', 'submitted_by', 'review_status', 'reviewer_id', 'reviewed_at', 'applied_to_status',
    'prior_status', 'prior_detachment_id', 'duplicate_of', 'cancelled_at', 'cancelled_by', 'cancel_reason',
    'withdrawn_at', 'withdrawn_by', 'withdrawn_reason', 'resulting_movement_id',
    'licence_override_reason', 'licence_override_by', 'licence_override_at'
  ];
  v_actor     uuid;
  v_row       jsonb;
  v_key       text;
  v_guard     uuid;
  v_row_det   uuid;
  v_type      text;
  v_eff       date;
  v_target    text;
  v_new_det   uuid;
  v_review    text;
  v_status    text;
  v_cur_det   uuid;
  v_dup       uuid;
  v_dup_notes text;
  v_all       jsonb;
  v_cols      text;
  v_id        uuid;
  v_rows      integer;
  v_conf      jsonb;
  v_lstate    text;
  v_ldate     date;
  v_lkind     text;
  v_lreason   text;
  v_lover     boolean := false;
  v_assign    boolean := false;
  v_ao_no     text;
  v_allowed   text[];
  v_tag       boolean;
BEGIN
  -- ---- 1. authorization (RLS judges the writes too; this is the explicit first line) ------------------------------------
  v_actor := auth.uid();
  IF v_actor IS NULL OR NOT COALESCE(public.is_active_user() AND public.is_admin_tier(), false) THEN
    RAISE EXCEPTION 'gm_file_movement: not authorized' USING ERRCODE = '42501';
  END IF;

  -- ---- 1b. (#2900 PR 5, R1-B3) every 'lock, then re-read' step below (the tag check, the status compare) needs a fresh snapshot per statement: a tag insert never rewrites the employee row, so a
  -- repeatable-read caller would read the guard's tags on a snapshot older than the lock and miss a blocking tag committed meanwhile (the sibling entry points refuse the same way) ---
  IF current_setting('transaction_isolation') <> 'read committed' THEN
    RAISE EXCEPTION 'gm_file_movement: run the filing on its own, not inside a repeatable-read or serializable transaction' USING ERRCODE = 'P0001';
  END IF;

  -- ---- 2. validation (22023, before any write) --------------------------------------------------------------------------
  IF p IS NULL OR jsonb_typeof(p) <> 'object' THEN
    RAISE EXCEPTION 'gm_file_movement: payload must be a JSON object' USING ERRCODE = '22023';
  END IF;
  SELECT k INTO v_key FROM jsonb_object_keys(p) AS k WHERE k <> ALL (v_top_allowed) LIMIT 1;
  IF FOUND THEN
    RAISE EXCEPTION 'gm_file_movement: top-level key "%" is not allowed', v_key USING ERRCODE = '22023';
  END IF;

  v_row := p->'row';
  IF jsonb_typeof(v_row) IS DISTINCT FROM 'object' THEN
    RAISE EXCEPTION 'gm_file_movement: row must be a JSON object' USING ERRCODE = '22023';
  END IF;
  IF NOT (p ? 'expected_status') OR jsonb_typeof(p->'expected_status') NOT IN ('string', 'null') THEN
    RAISE EXCEPTION 'gm_file_movement: expected_status is required (text or null)' USING ERRCODE = '22023';
  END IF;
  IF p ? 'dup_notes' AND jsonb_typeof(p->'dup_notes') NOT IN ('string', 'null') THEN
    RAISE EXCEPTION 'gm_file_movement: dup_notes must be text' USING ERRCODE = '22023';
  END IF;
  IF jsonb_typeof(v_row->'guard_id') IS DISTINCT FROM 'string'
     OR jsonb_typeof(v_row->'movement_type') IS DISTINCT FROM 'string'
     OR jsonb_typeof(v_row->'detachment_id') IS DISTINCT FROM 'string'
     OR jsonb_typeof(v_row->'effective_date') IS DISTINCT FROM 'string' THEN
    RAISE EXCEPTION 'gm_file_movement: row needs guard_id, movement_type, detachment_id and effective_date' USING ERRCODE = '22023';
  END IF;

  SELECT k INTO v_key FROM jsonb_object_keys(v_row) AS k WHERE k = ANY (v_owned) LIMIT 1;
  IF FOUND THEN
    RAISE EXCEPTION 'gm_file_movement: column "%" is set by the function and may not be supplied', v_key USING ERRCODE = '22023';
  END IF;
  -- Every key must be a real, live column, so the %I quoting in the INSERT below only ever sees catalog names.
  SELECT k INTO v_key
    FROM jsonb_object_keys(v_row) AS k
   WHERE NOT EXISTS (SELECT 1 FROM pg_catalog.pg_attribute a
                      WHERE a.attrelid = 'public.guard_movement_reports'::regclass
                        AND a.attname = k AND a.attnum > 0 AND NOT a.attisdropped)
   LIMIT 1;
  IF FOUND THEN
    RAISE EXCEPTION 'gm_file_movement: "%" is not a column of guard_movement_reports', v_key USING ERRCODE = '22023';
  END IF;
  -- ---- 2b. positive input list (#2900 PR 5): a key the type's list does not name is refused. request_back_to_duty has no list (it applies no status; refused below).
  IF v_row->>'movement_type' IS DISTINCT FROM 'request_back_to_duty' THEN
    v_allowed := public.gm_input_columns('file', v_row->>'movement_type');
    IF v_allowed IS NULL THEN
      RAISE EXCEPTION 'gm_file_movement: movement type "%" cannot be filed here', v_row->>'movement_type' USING ERRCODE = '22023';
    END IF;
    SELECT k INTO v_key FROM jsonb_object_keys(v_row) AS k WHERE k <> ALL (v_allowed) LIMIT 1;
    IF FOUND THEN
      RAISE EXCEPTION 'gm_file_movement: column "%" is not accepted for this movement type', v_key USING ERRCODE = '22023';
    END IF;
    -- accepted facts, validated and never derived: photo_urls (an array of at most 50 strings) and training_warning (an assignment order's object with exactly the 8 keys the call sites send)
    IF jsonb_typeof(v_row->'photo_urls') NOT IN ('array', 'null') OR jsonb_typeof(v_row->'photo_urls') IS NULL AND v_row ? 'photo_urls'
       OR (jsonb_typeof(v_row->'photo_urls') = 'array' AND (jsonb_array_length(v_row->'photo_urls') > 50
            OR EXISTS (SELECT 1 FROM jsonb_array_elements(v_row->'photo_urls') AS e WHERE jsonb_typeof(e) <> 'string'))) THEN
      RAISE EXCEPTION 'gm_file_movement: photo_urls must be an array of at most 50 strings' USING ERRCODE = '22023';
    END IF;
    IF v_row ? 'training_warning' AND jsonb_typeof(v_row->'training_warning') <> 'null' THEN
      IF v_row->>'movement_type' <> 'assignment_order' OR jsonb_typeof(v_row->'training_warning') <> 'object'
         OR (SELECT array_agg(k ORDER BY k) FROM jsonb_object_keys(v_row->'training_warning') AS k)
            IS DISTINCT FROM ARRAY['checked_at', 'curriculum_id', 'curriculum_name', 'grace_ends_at', 'mode', 'past_grace', 'reason', 'worst_due_at'] THEN
        RAISE EXCEPTION 'gm_file_movement: training_warning must be an object with exactly the 8 snapshot keys, on an assignment order' USING ERRCODE = '22023';
      END IF;
    END IF;
  END IF;
  -- Only the roster import may carry its provenance note (roster_import_movement_record keys on this prefix).
  IF (v_row->>'notes') LIKE 'Auto-filed by roster reseed%' THEN
    RAISE EXCEPTION 'gm_file_movement: the roster-import note prefix is reserved' USING ERRCODE = '22023';
  END IF;

  v_guard   := (v_row->>'guard_id')::uuid;        -- a malformed value raises 22P02 before any write
  v_row_det := (v_row->>'detachment_id')::uuid;
  v_type    := v_row->>'movement_type';
  v_eff     := (v_row->>'effective_date')::date;

  -- Derived apply (D13, D14): inline mirror of public._movement_target_status(); that function is service_role-only.
  v_target := CASE v_type
                WHEN 'request_back_to_duty' THEN NULL
                WHEN 'assignment_order'     THEN 'on_duty'
                WHEN 'on_duty_borrowed'     THEN 'borrowed'
                ELSE v_type
              END;
  IF v_target IS NULL THEN
    RAISE EXCEPTION 'gm_file_movement: movement type "%" applies no status', v_type USING ERRCODE = '22023';
  END IF;
  v_new_det := CASE v_type
                 WHEN 'assignment_order' THEN v_row_det
                 WHEN 'on_duty_borrowed' THEN (v_row->>'borrowed_to_detachment_id')::uuid
               END;
  v_review  := CASE v_type
                 WHEN 'assignment_order' THEN 'deployed'
                 WHEN 'on_duty_borrowed' THEN 'borrowed'
                 ELSE 'acknowledged'
               END;
  -- Opt-in (#1751): the database hands out the AO control number; the row must not carry one (the day's counter is the only source).
  IF p ? 'assign_ao_control_no' THEN
    IF jsonb_typeof(p->'assign_ao_control_no') IS DISTINCT FROM 'boolean' THEN
      RAISE EXCEPTION 'gm_file_movement: assign_ao_control_no must be a boolean' USING ERRCODE = '22023';
    END IF;
    v_assign := (p->>'assign_ao_control_no')::boolean;
  END IF;
  IF v_assign AND v_type NOT IN ('assignment_order', 'for_interview', 'for_ojt') THEN
    RAISE EXCEPTION 'gm_file_movement: assign_ao_control_no applies to assignment-order-like movements only' USING ERRCODE = '22023';
  END IF;
  IF v_assign AND v_row ? 'ao_control_no' THEN
    RAISE EXCEPTION 'gm_file_movement: assign_ao_control_no and a row ao_control_no cannot be combined' USING ERRCODE = '22023';
  END IF;
  v_dup_notes := p->>'dup_notes';
  v_lreason := btrim(p->>'licence_override_reason');

  -- ---- 3. lock the guard (a wait longer than 5 s raises 55P03 with nothing written) --------------------------------------
  SELECT e.status, e.detachment_id INTO v_status, v_cur_det
    FROM public.employees e WHERE e.id = v_guard FOR UPDATE;
  IF NOT FOUND THEN
    -- Missing guard OR an RLS refusal (a locking SELECT never says which): either way nothing is filed.
    RAISE EXCEPTION 'gm_file_movement: the guard record was not found' USING ERRCODE = 'P0002';
  END IF;

  -- ---- 4. the status the app read must still be the status ---------------------------------------------------------------
  IF v_status IS DISTINCT FROM (p->>'expected_status') THEN
    RETURN jsonb_build_object('status', 'conflict', 'current_status', v_status);   -- nothing was written
  END IF;

  -- ---- 4a-i. a permanently-out guard (is_permanent_out_status) takes only the exit corrections and the re-enrolment types (R1-B6; twin of TERMINAL_FILABLE_MOVEMENT_TYPES in lib/quick-file/available-types.ts,
  -- pinned by lib/movements/__tests__/file-input-columns.test.ts; the locked status is the authority) ----
  IF public.is_permanent_out_status(v_status)
     AND v_type NOT IN ('resigned', 'dismissed', 'backout', 'deceased', 'awol_permanent', 'new_guard', 'for_interview', 'for_ojt') THEN
    RAISE EXCEPTION 'terminal_guard' USING ERRCODE = '22023', HINT = 'The guard''s record is permanently out: re-enrol the guard as a new guard (New Guard, For Interview or For OJT) before filing this movement.';
  END IF;

  -- ---- 4a. an assignment order is refused while the guard carries an unresolved blocking tag (#3285; the app's pre-check, now under the guard lock; fail closed on NULL) ----
  IF v_type = 'assignment_order' THEN
    PERFORM 1 FROM public.non_conforming_tags t WHERE t.employee_id = v_guard FOR SHARE;   -- HR flips blocks_assignment_orders on a tag without the employee lock: this holds the flag steady to the commit
    v_tag := public.has_blocking_tag(v_guard);
    IF COALESCE(v_tag, true) THEN
      RAISE EXCEPTION 'blocking_tag' USING ERRCODE = '22023', HINT = 'The guard has an unresolved non-conforming tag that blocks Assignment Orders.';
    END IF;
  END IF;

  -- ---- 4b. opt-in (bulk backfill): the guard must still have NO tracker report --------------------------------------------------
  -- A backfill documents the status the guard already holds, so two admins filing it for the same guard both pass the status compare above
  -- (the first filing keeps the status) and, with different effective dates, the duplicate check below as well. Under the guard's lock the
  -- second one finds the first one's report here. The statuses and types mirror, exactly, the app re-check in
  -- app/dashboard/admin/deployment/guard-movement/tracker/backfill-actions.ts (review_status set) and ALL_TRACKER_MOVEMENTS in
  -- tracker/categories.ts (ON_LEAVE + DISCIPLINE + OVERDUE + AWOL_NOTICE_SENT movements): keep the three in step.
  IF p->>'require_no_tracker_report' = 'true' AND EXISTS (
       SELECT 1 FROM public.guard_movement_reports r
        WHERE r.guard_id = v_guard
          AND r.review_status IN ('pending', 'needs_review', 'acknowledged', 'flagged', 'approved_back_to_duty')
          AND r.movement_type IN (
            'on_sick_leave', 'on_emergency_leave', 'on_vacation_leave', 'on_educational_leave', 'on_paternity_leave', 'on_maternity_leave',
            'on_201_completion_leave', 'on_training_leave',
            'under_investigation', 'awol_confirmed', 'request_back_to_duty', 'suspended',
            'awol_unverified',
            'awol_notice_sent')) THEN
    RETURN jsonb_build_object('status', 'conflict', 'reason', 'report_exists');   -- nothing was written
  END IF;

  -- ---- 5. duplicate under the lock ---------------------------------------------------------------------------------------
  -- ONE predicate with lib/movements/duplicate.ts findDuplicateMovement (pinned by duplicate-predicate-parity.test.ts): canonical
  -- rows only, never a cancelled or withdrawn one (Q-A), never a system-filed assignment_order / on_duty_borrowed (the roster
  -- import's returns, the stale-leave sweep's closers: DB mirror of KEEP_NON_SYSTEM_FILED_AOS_OR). Oldest wins (h17: id tiebreak).
  SELECT r.id INTO v_dup
    FROM public.guard_movement_reports r
   WHERE r.guard_id = v_guard
     AND r.movement_type = v_type
     AND r.effective_date = v_eff
     AND r.detachment_id = v_row_det
     AND r.duplicate_of IS NULL
     AND r.review_status NOT IN ('cancelled', 'withdrawn')
     AND NOT (r.submitted_by = v_system_actor AND r.movement_type IN ('assignment_order', 'on_duty_borrowed'))
   ORDER BY r.created_at, r.id
   LIMIT 1;

  -- ---- 5b. closed-store guard (#1778), AFTER the duplicate check and BEFORE the INSERT ----------------------------------------
  -- The store the guard will have is COALESCE(v_new_det, v_cur_det): a status-only filing keeps the current store. A duplicate only
  -- parks the row and writes nothing to the employee, so it is not asked. No confirm flag here: filing onto a closed store is a mistake.
  IF v_dup IS NULL THEN
    v_conf := public.gm_closed_store_conflict(v_status, v_cur_det, v_target, COALESCE(v_new_det, v_cur_det));
    IF v_conf IS NOT NULL THEN
      RETURN jsonb_build_object('status', 'conflict', 'reason', 'store_closed') || v_conf;   -- nothing was written (the INSERT has not run)
    END IF;
  END IF;

  -- ---- 5c. expired-licence duty block (plan 2026-11-17): only a filing that POSTS the guard is judged. Report mode labels every posting for the
  -- coverage count and never refuses; enforce refuses a blocked person unless a Deployment editor gave a reason (the issuer decides, never this code).
  IF v_dup IS NULL AND public.licence_is_posting(v_status, v_cur_det, v_target, COALESCE(v_new_det, v_cur_det), false) THEN
    SELECT s.state, s.licence_expiry_date INTO v_lstate, v_ldate FROM public.licence_posting_state(v_guard, public.licence_posting_today()) s;
    IF public.licence_posting_mode() = 'report' OR v_lstate IN ('expired', 'missing') THEN
      v_lkind := public.licence_grant_override(v_guard, v_target, COALESCE(v_new_det, v_cur_det), v_lreason, 'gm_file_movement');
    END IF;
    IF v_lstate IN ('expired', 'missing') THEN
      IF v_lkind = 'override' THEN
        v_lover := true;
      ELSIF public.licence_posting_mode() = 'enforce' THEN
        SELECT s.state, s.licence_expiry_date INTO v_lstate, v_ldate FROM public.licence_posting_state(v_guard, public.licence_posting_today()) s;
        RETURN jsonb_build_object('status', 'conflict', 'reason', 'licence_blocked', 'licence_state', v_lstate, 'licence_expiry_date', v_ldate, 'can_override', public.licence_can_override());   -- nothing was written
      END IF;
    END IF;
  END IF;

  -- ---- 5d. the AO control number, AFTER every refusal (a refused filing never takes a number) and BEFORE the INSERT ----------------
  -- Serialised on the day's counter row inside _assign_ao_control_no (lock order: guard employee row -> day counter -> movement rows).
  IF v_assign THEN
    v_ao_no := public._assign_ao_control_no(v_eff);
  END IF;

  -- ---- 6. INSERT with a projection that keeps column defaults -------------------------------------------------------------
  -- jsonb_populate_record(NULL::table, ...) alone yields NULL for every omitted column and would override defaults (created_at,
  -- id, updated_at, photo_urls), so only the keys present and non-null are written.
  v_all := (SELECT COALESCE(jsonb_object_agg(e.key, e.value), '{}'::jsonb)
              FROM jsonb_each(v_row) AS e WHERE jsonb_typeof(e.value) <> 'null');
  IF v_dup IS NULL THEN
    v_all := v_all || jsonb_build_object(
      'submitted_by', v_actor, 'reviewer_id', v_actor, 'reviewed_at', now(),
      'review_status', v_review, 'applied_to_status', true,
      'prior_status', v_status, 'prior_detachment_id', v_cur_det);
    IF v_lover THEN
      v_all := v_all || jsonb_build_object('licence_override_reason', v_lreason, 'licence_override_by', v_actor, 'licence_override_at', now());   -- display only (D7)
    END IF;
  ELSE
    -- Parked: nothing applied, the employee is untouched, prior_* stay null.
    v_all := v_all || jsonb_build_object(
      'submitted_by', v_actor, 'reviewer_id', v_actor, 'reviewed_at', now(),
      'review_status', 'needs_review', 'applied_to_status', false, 'duplicate_of', v_dup);
    IF v_dup_notes IS NOT NULL THEN
      v_all := v_all || jsonb_build_object('reviewer_notes', v_dup_notes);
    END IF;
  END IF;

  -- the number is added AFTER the projection above (it rebuilds v_all from v_row), for the applied and the parked branch alike
  IF v_ao_no IS NOT NULL THEN
    v_all := v_all || jsonb_build_object('ao_control_no', v_ao_no);
  END IF;

  SELECT string_agg(quote_ident(k), ', ' ORDER BY k) INTO v_cols FROM jsonb_object_keys(v_all) AS k;
  EXECUTE format(
    'INSERT INTO public.guard_movement_reports (%1$s) SELECT %1$s FROM jsonb_populate_record(NULL::public.guard_movement_reports, $1) RETURNING id',
    v_cols)
    INTO v_id USING v_all;
  IF v_lover THEN
    INSERT INTO public.guard_movement_transition_audit (movement_id, from_status, to_status, actor_id, actor_role, reason)
    VALUES (v_id, NULL, v_review, v_actor, 'deployment_editor', 'Licence override: ' || v_lreason);
  END IF;

  -- ---- 7. apply, AFTER the INSERT (awol_auto_offramp points closing_movement_id at the newest movement of the last hour) ----
  IF v_dup IS NULL THEN
    PERFORM public.licence_note_applied_op(v_id, NULL, v_guard);   -- provenance ledger: which operation made the change
    IF v_new_det IS NOT NULL THEN
      UPDATE public.employees SET status = v_target, detachment_id = v_new_det WHERE id = v_guard;
    ELSE
      UPDATE public.employees SET status = v_target WHERE id = v_guard;
    END IF;
    GET DIAGNOSTICS v_rows = ROW_COUNT;
    IF v_rows = 0 THEN
      -- A zero-row UPDATE returns no error (RLS, or a trigger that returns NULL): the filing must not half-apply.
      RAISE EXCEPTION 'gm_file_movement: the guard record was not updated' USING ERRCODE = 'P0002';
    END IF;
  END IF;

  RETURN jsonb_build_object('status', 'committed', 'id', v_id, 'duplicate_of', v_dup, 'applied', v_dup IS NULL, 'ao_control_no', v_ao_no);
END
$function$;
REVOKE ALL ON FUNCTION public._gm_file_movement_core(jsonb) FROM PUBLIC, anon, authenticated, service_role;
COMMENT ON FUNCTION public._gm_file_movement_core(jsonb) IS $cmt$Owner-only single-filing core (#2900 PR 5): the body of gm_file_movement (#1623, #1751) plus the positive input list (gm_input_columns), validated photo_urls / training_warning and the assignment-order blocking-tag refusal (#3285). Callers: gm_file_movement, gm_file_movement_if_unassigned, gm_file_relief_coverage, each behind its own gate. SECURITY DEFINER, lock_timeout 5s, EXECUTE for nobody.$cmt$;

-- ---- 3. the wrappers --------------------------------------------------------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.gm_file_movement(p jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 VOLATILE
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
 SET lock_timeout TO '5s'
AS $function$
BEGIN
  PERFORM public._gm_require('deployment_edit');   -- the gate is the first statement, before any lock
  RETURN public._gm_file_movement_core(p);
END
$function$;
REVOKE ALL ON FUNCTION public.gm_file_movement(jsonb) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.gm_file_movement(jsonb) TO authenticated;
COMMENT ON FUNCTION public.gm_file_movement(jsonb) IS $cmt$Atomic admin movement filing (#1623): the Deployment gate (_gm_require('deployment_edit')) and then _gm_file_movement_core, in one transaction. Payload {row, expected_status, dup_notes, licence_override_reason, require_no_tracker_report, assign_ao_control_no}; the core derives status, review status and the RPC-owned columns and refuses any key outside gm_input_columns('file', type). SECURITY DEFINER, lock_timeout 5s, EXECUTE for authenticated only.$cmt$;

CREATE OR REPLACE FUNCTION public.gm_file_movement_if_unassigned(p jsonb)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = public, pg_temp
SET lock_timeout = '5s'
AS $$
DECLARE
  v_guard  uuid;
  v_status text;
  v_det    uuid;
BEGIN
  PERFORM public._gm_require('deployment_edit');   -- the gate is the first statement, before any lock
  IF p IS NULL OR jsonb_typeof(p) <> 'object' OR jsonb_typeof(p->'row') IS DISTINCT FROM 'object'
     OR jsonb_typeof(p->'row'->'guard_id') IS DISTINCT FROM 'string'
     OR NOT (p ? 'expected_status') OR jsonb_typeof(p->'expected_status') NOT IN ('string', 'null') THEN
    RAISE EXCEPTION 'gm_file_movement_if_unassigned: payload needs row.guard_id and expected_status' USING ERRCODE = '22023';
  END IF;
  v_guard := (p->'row'->>'guard_id')::uuid;   -- a malformed value raises 22P02 before any write

  SELECT e.status, e.detachment_id INTO v_status, v_det FROM public.employees e WHERE e.id = v_guard FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'gm_file_movement_if_unassigned: the guard record was not found' USING ERRCODE = 'P0002';
  END IF;
  IF v_status IS DISTINCT FROM (p->>'expected_status') THEN
    RETURN jsonb_build_object('status', 'conflict', 'current_status', v_status);   -- nothing was written
  END IF;
  IF v_det IS NOT NULL THEN
    RETURN jsonb_build_object('status', 'conflict', 'reason', 'store_set', 'current_status', v_status);   -- another admin gave the guard a store: nothing was written
  END IF;
  RETURN public._gm_file_movement_core(p);   -- same transaction, the guard row lock is already held
END
$$;
REVOKE ALL ON FUNCTION public.gm_file_movement_if_unassigned(jsonb) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.gm_file_movement_if_unassigned(jsonb) TO authenticated;
COMMENT ON FUNCTION public.gm_file_movement_if_unassigned(jsonb) IS
  'Step (b) of "Reassign to an open store" (#1778, R1-B1): the Deployment gate, then locks the guard employees row, refuses (conflict, nothing written) unless the guard still has expected_status AND no store, then files through _gm_file_movement_core in the same transaction. SECURITY DEFINER, lock_timeout 5s, EXECUTE for authenticated only.';

-- ---- 4. bulk_apply_guard_movement: its own body, DEFINER + the Deployment gate ---------------------------------------------------------------------
-- admin-tier-ok: bulk_apply_guard_movement — the gate is _gm_require('deployment_edit') (admin tier inside).
CREATE OR REPLACE FUNCTION public.bulk_apply_guard_movement(p_guard_ids uuid[], p_movement_type text, p_effective_date date, p_reason text, p_detachment_id uuid, p_expected_return date)
 RETURNS TABLE(o_guard_id uuid, o_movement_id uuid, o_applied boolean, o_skip_reason text, o_episode_closed_id uuid)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
declare
  v_actor       uuid := auth.uid();
  v_terminal    text[] := array['resigned','dismissed','backout','awol_permanent','deceased'];
  v_leave_from  text[] := array['on_duty','issued_assignment_order','reserve','floating','quarantine','on_lockdown','no_transportation'];
  v_assignable  text[] := array['on_duty','for_interview','for_ojt','new_guard','reserve'];
  v_requires_end boolean := p_movement_type in
    ('suspended','under_investigation','on_vacation_leave','on_sick_leave','on_emergency_leave','on_training_leave','on_201_completion_leave');
  v_target      text := case when p_movement_type = 'assignment_order' then 'on_duty' else p_movement_type end;
  g       uuid;
  v_status text;
  v_det   uuid;
  v_legal boolean;
  v_dup   uuid;
  v_block boolean;
  v_eff_det uuid;
  v_epi   uuid;
  v_new   uuid;
  v_locked uuid[];
  v_stores uuid[];
  v_prev_lt text;
  v_conf  jsonb;
  v_lstate text;
begin
  perform public._gm_require('deployment_edit');   -- #2900 PR 5: the Deployment gate, first, before any lock
  if v_actor is null then raise exception 'not authenticated'; end if;
  -- (R2-B3) the tag lock-then-read below needs a fresh snapshot per statement: a tag insert never rewrites the employee row, so a repeatable-read caller would miss a blocking tag committed after its snapshot (same refusal as the single filing core)
  if current_setting('transaction_isolation') <> 'read committed' then
    raise exception 'bulk_apply_guard_movement: run the filing on its own, not inside a repeatable-read or serializable transaction' using errcode = 'P0001';
  end if;

  if p_movement_type not in
    ('resigned','dismissed','backout','assignment_order','suspended','under_investigation',
     'on_vacation_leave','on_sick_leave','on_emergency_leave','on_training_leave','on_201_completion_leave')
  then raise exception 'movement type % not allowed for bulk apply', p_movement_type; end if;

  if coalesce(array_length(p_guard_ids, 1), 0) > 200 then
    raise exception 'too many guards (%) -- refine the filter to <= 200', array_length(p_guard_ids, 1);
  end if;
  if p_movement_type = 'assignment_order' and p_detachment_id is null then
    raise exception 'assignment_order requires a target detachment';
  end if;
  if v_requires_end and p_expected_return is null then
    raise exception 'this movement type requires an end date';
  end if;
  if p_expected_return is not null and p_expected_return < p_effective_date then
    raise exception 'end date must be on or after the effective date';
  end if;

  -- X1: lock every guard of this call in employees.id order BEFORE any per-row work (the order bulk_undo_guard_movement uses; the loop below
  -- keeps the caller's array order for processing and results). A guard the caller cannot see (RLS) is simply not locked, as before.
  select array_agg(e.id order by e.id) into v_locked
    from (select e.id from public.employees e
           where e.id = any(p_guard_ids)
           order by e.id for update) e;

  -- 3b-1: then the store the per-row check can lock (an assignment order's target), in id order, so the lock order is guard -> store like every
  -- other writer. Bounded to 5s for this one statement (restored right after): a store held by a termination in flight fails the whole call with
  -- 55P03 (nothing applied) instead of queueing without limit.
  v_stores := case when p_movement_type = 'assignment_order' and p_detachment_id is not null and coalesce(array_length(p_guard_ids, 1), 0) > 0
                   then array[p_detachment_id] else '{}'::uuid[] end;
  if cardinality(v_stores) > 0 then
    v_prev_lt := current_setting('lock_timeout');
    perform set_config('lock_timeout', '5s', true);
    perform 1 from public.detachments d where d.id = any(v_stores) order by d.id for share;
    perform set_config('lock_timeout', v_prev_lt, true);
  end if;

  foreach g in array p_guard_ids loop
    select e.status, e.detachment_id into v_status, v_det
      from public.employees e where e.id = g for update;

    -- A guard that is visible now but was not locked above (it appeared between the pre-lock and this statement) is refused: no unlocked-order lock.
    if found and g <> all(coalesce(v_locked, '{}')) then
      raise exception using errcode = '55000', message = 'bulk apply: guard changed during the call, reload and try again';
    end if;

    if not found then
      o_guard_id := g; o_movement_id := null; o_applied := false; o_skip_reason := 'not_found'; o_episode_closed_id := null;
      return next; continue;
    end if;

    if v_status = any(v_terminal) then
      o_guard_id := g; o_movement_id := null; o_applied := false; o_skip_reason := 'terminal'; o_episode_closed_id := null;
      return next; continue;
    end if;

    v_legal := case
      when p_movement_type = 'assignment_order' then v_status = any(v_assignable)
      when p_movement_type in ('on_vacation_leave','on_sick_leave','on_emergency_leave','on_training_leave','on_201_completion_leave')
        then v_status = any(v_leave_from)
      when p_movement_type in ('suspended','under_investigation') then v_status <> p_movement_type
      else true   -- offboarding: any non-terminal
    end;
    if not v_legal then
      o_guard_id := g; o_movement_id := null; o_applied := false; o_skip_reason := 'illegal:' || v_status; o_episode_closed_id := null;
      return next; continue;
    end if;

    if p_movement_type = 'assignment_order' then v_eff_det := p_detachment_id; else v_eff_det := v_det; end if;
    if v_eff_det is null then
      o_guard_id := g; o_movement_id := null; o_applied := false; o_skip_reason := 'no_detachment'; o_episode_closed_id := null;
      return next; continue;
    end if;

    select r.id into v_dup
      from public.guard_movement_reports r
     where r.guard_id = g and r.movement_type = p_movement_type
       and r.effective_date = p_effective_date and r.detachment_id = v_eff_det
       and r.duplicate_of is null
       and r.review_status not in ('cancelled', 'withdrawn')
       and not (r.submitted_by = '00000000-0000-0000-0000-0000000005a5'::uuid and r.movement_type in ('assignment_order', 'on_duty_borrowed'))
     order by r.created_at asc, r.id asc limit 1;
    if v_dup is not null then
      o_guard_id := g; o_movement_id := null; o_applied := false; o_skip_reason := 'duplicate'; o_episode_closed_id := null;
      return next; continue;
    end if;

    if p_movement_type = 'assignment_order' then
      perform 1 from public.non_conforming_tags t where t.employee_id = g for share;   -- #2900 PR 5 (R1-B2): HR flips blocks_assignment_orders without the employee lock; hold the flag steady to the commit, as the single core does
      select public.has_blocking_tag(g) into v_block;
      if v_block then
        o_guard_id := g; o_movement_id := null; o_applied := false; o_skip_reason := 'blocking_tag'; o_episode_closed_id := null;
        return next; continue;
      end if;
    end if;

    -- expired-licence duty block: only a row that POSTS the guard is judged (a guard already on duty at the target store is a no-change, not skipped).
    -- A blocked person is skipped (nothing written), never an error for the batch; no bulk override. Report mode labels every posting.
    if p_movement_type = 'assignment_order' and public.licence_is_posting(v_status, v_det, 'on_duty', p_detachment_id, false) then
      select s.state into v_lstate from public.licence_posting_state(g, public.licence_posting_today()) s;
      if public.licence_posting_mode() = 'enforce' and v_lstate in ('expired', 'missing') then
        o_guard_id := g; o_movement_id := null; o_applied := false; o_skip_reason := 'licence_' || v_lstate; o_episode_closed_id := null;
        return next; continue;
      elsif public.licence_posting_mode() = 'report' then
        perform public.licence_grant_override(g, 'on_duty', p_detachment_id, null, 'bulk_apply_guard_movement');
      end if;
    end if;

    -- 3b-1: would this write NEWLY put the guard on a terminated store? Then nothing is written for this row (no movement, no employee update).
    v_conf := public.gm_closed_store_conflict(v_status, v_det, v_target, v_eff_det);
    if v_conf is not null then
      o_guard_id := g; o_movement_id := null; o_applied := false; o_skip_reason := 'store_closed'; o_episode_closed_id := null;
      return next; continue;
    end if;

    -- For offboarding, capture the open episode the status flip will CLOSE,
    -- so undo can reopen it (the lifecycle trigger would otherwise leave it
    -- closed + create a spurious new open episode).
    v_epi := null;
    if v_target = any(v_terminal) then
      select ep.id into v_epi from public.employee_employment_episodes ep
       where ep.employee_id = g and ep.exit_reason is null limit 1;
    end if;

    insert into public.guard_movement_reports (
      guard_id, movement_type, detachment_id, effective_date, expected_return,
      submitted_by, review_status, reviewer_id, reviewed_at, applied_to_status,
      prior_status, prior_detachment_id, reviewer_notes
    ) values (
      g, p_movement_type, v_eff_det, p_effective_date,
      case when v_requires_end then p_expected_return else null end,
      v_actor, 'acknowledged', v_actor, now(), true,
      v_status, v_det, p_reason
    ) returning id into v_new;

    perform public.licence_note_applied_op(v_new, null, g);   -- provenance ledger (exits included): which operation made the change
    if p_movement_type = 'assignment_order' then
      update public.employees set status = 'on_duty', detachment_id = p_detachment_id where id = g;
    else
      update public.employees set status = v_target where id = g;
    end if;

    o_guard_id := g; o_movement_id := v_new; o_applied := true; o_skip_reason := null; o_episode_closed_id := v_epi;
    return next;
  end loop;
end;
$function$;
REVOKE ALL ON FUNCTION public.bulk_apply_guard_movement(uuid[],text,date,text,uuid,date) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.bulk_apply_guard_movement(uuid[],text,date,text,uuid,date) TO authenticated, service_role;

-- ---- 5. gm_file_relief_coverage: DEFINER, the Manhour right only, the DAR entry bound, the core directly -------------------------------------------
-- admin-tier-ok: gm_file_relief_coverage — the gate is _gm_require('section:manhour') (admin tier inside).
CREATE OR REPLACE FUNCTION public.gm_file_relief_coverage(p_movement jsonb, p_coverage jsonb)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = public, pg_temp
SET lock_timeout = '5s'
AS $$
DECLARE
  v_system_actor constant uuid   := '00000000-0000-0000-0000-0000000005a5';  -- lib/system-actor.ts SYSTEM_ACTOR_ID
  v_cov_allowed  constant text[] := ARRAY[
    'dar_entry_id', 'relief_guard_id', 'source_detachment_id', 'source_post_id', 'relief_dispatched_at', 'relief_expected_at',
    'relief_arrived_at', 'relief_departed_at', 'relief_lateness_reason', 'notes'
  ];
  -- Columns this function owns; a coverage payload carrying any of them is refused.
  v_cov_owned    constant text[] := ARRAY[
    'id', 'relief_movement_id', 'created_by', 'created_at', 'updated_at', 'relief_lateness_minutes'
  ];
  v_actor     uuid;
  v_row       jsonb;
  v_key       text;
  v_guard     uuid;
  v_source    uuid;
  v_row_det   uuid;
  v_dest      uuid;
  v_eff       date;
  v_dar       uuid;
  v_arrived   timestamptz;
  v_e_id      uuid;
  v_e_link    uuid;
  v_live      boolean;
  v_relink    uuid;
  v_reply     jsonb;
  v_mv_id     uuid;
  v_cov_id    uuid;
  v_rows      integer;
  v_cur_det   uuid;
  v_dar_det   uuid;
  v_dar_date  date;
BEGIN
  -- ---- 1. authorization (RLS judges the writes too; this is the explicit first line) ------------------------------------
  PERFORM public._gm_require('section:manhour');   -- #2900 PR 5: the Manhour right ONLY (a Deployment-read-only Manhour editor files relief), first, before any lock
  v_actor := auth.uid();

  -- ---- 2. validation (22023, before any write) --------------------------------------------------------------------------
  IF p_movement IS NULL OR jsonb_typeof(p_movement) <> 'object' OR p_coverage IS NULL OR jsonb_typeof(p_coverage) <> 'object' THEN
    RAISE EXCEPTION 'gm_file_relief_coverage: arguments must be JSON objects' USING ERRCODE = '22023';
  END IF;
  v_row := p_movement->'row';
  IF jsonb_typeof(v_row) IS DISTINCT FROM 'object' THEN
    RAISE EXCEPTION 'gm_file_relief_coverage: the movement needs a row object' USING ERRCODE = '22023';
  END IF;

  SELECT k INTO v_key FROM jsonb_object_keys(p_coverage) AS k WHERE k = ANY (v_cov_owned) LIMIT 1;
  IF FOUND THEN
    RAISE EXCEPTION 'gm_file_relief_coverage: coverage key "%" is set by the function and may not be supplied', v_key USING ERRCODE = '22023';
  END IF;
  SELECT k INTO v_key FROM jsonb_object_keys(p_coverage) AS k WHERE k <> ALL (v_cov_allowed) LIMIT 1;
  IF FOUND THEN
    RAISE EXCEPTION 'gm_file_relief_coverage: coverage key "%" is not allowed', v_key USING ERRCODE = '22023';
  END IF;
  IF jsonb_typeof(p_coverage->'dar_entry_id') IS DISTINCT FROM 'string'
     OR jsonb_typeof(p_coverage->'relief_guard_id') IS DISTINCT FROM 'string'
     OR jsonb_typeof(p_coverage->'source_detachment_id') IS DISTINCT FROM 'string'
     OR jsonb_typeof(p_coverage->'relief_arrived_at') IS DISTINCT FROM 'string' THEN
    RAISE EXCEPTION 'gm_file_relief_coverage: coverage needs dar_entry_id, relief_guard_id, source_detachment_id and relief_arrived_at'
      USING ERRCODE = '22023';
  END IF;

  -- The movement must be the loan for this relief guard from its home (the shape the DAR action sends). Everything else about the
  -- movement is gm_file_movement's own validation.
  IF v_row->>'movement_type' IS DISTINCT FROM 'on_duty_borrowed' THEN
    RAISE EXCEPTION 'gm_file_relief_coverage: the movement must be an on_duty_borrowed loan' USING ERRCODE = '22023';
  END IF;
  IF jsonb_typeof(v_row->'guard_id') IS DISTINCT FROM 'string'
     OR jsonb_typeof(v_row->'detachment_id') IS DISTINCT FROM 'string'
     OR jsonb_typeof(v_row->'effective_date') IS DISTINCT FROM 'string' THEN
    RAISE EXCEPTION 'gm_file_relief_coverage: the movement row needs guard_id, detachment_id and effective_date' USING ERRCODE = '22023';
  END IF;

  v_guard   := (p_coverage->>'relief_guard_id')::uuid;       -- a malformed value raises 22P02 / 22007 before any write
  v_source  := (p_coverage->>'source_detachment_id')::uuid;
  v_dar     := (p_coverage->>'dar_entry_id')::uuid;
  v_arrived := (p_coverage->>'relief_arrived_at')::timestamptz;
  v_row_det := (v_row->>'detachment_id')::uuid;
  v_dest    := (v_row->>'borrowed_to_detachment_id')::uuid;   -- NULL when the key is absent or JSON null; a malformed value raises 22P02 before any write
  v_eff     := (v_row->>'effective_date')::date;
  IF (v_row->>'guard_id')::uuid IS DISTINCT FROM v_guard THEN
    RAISE EXCEPTION 'gm_file_relief_coverage: the movement guard must be the relief guard' USING ERRCODE = '22023';
  END IF;
  IF v_row_det IS DISTINCT FROM v_source THEN
    RAISE EXCEPTION 'gm_file_relief_coverage: the movement detachment must be the source detachment' USING ERRCODE = '22023';
  END IF;

  -- ---- 3. lock the guard first (a wait longer than 5 s raises 55P03 with nothing written) -------------------------------------
  SELECT e.detachment_id INTO v_cur_det FROM public.employees e WHERE e.id = v_guard FOR UPDATE;
  IF NOT FOUND THEN
    -- Missing guard OR an RLS refusal (a locking SELECT never says which): either way nothing is filed.
    RAISE EXCEPTION 'gm_file_relief_coverage: the guard record was not found' USING ERRCODE = 'P0002';
  END IF;

  -- ---- 4. idempotency, the M2 rule: already_recorded only for a LIVE linked movement of the same home ------------------------
  SELECT c.id, c.relief_movement_id INTO v_e_id, v_e_link
    FROM public.dar_relief_coverage c
   WHERE c.dar_entry_id = v_dar AND c.relief_guard_id = v_guard AND c.relief_arrived_at = v_arrived
   ORDER BY c.created_at, c.id
   LIMIT 1;
  IF FOUND THEN
    v_live := false;
    IF v_e_link IS NOT NULL THEN
      SELECT m.review_status NOT IN ('cancelled', 'withdrawn')
             AND m.guard_id = v_guard
             AND m.detachment_id IS NOT DISTINCT FROM v_source
             AND m.borrowed_to_detachment_id IS NOT DISTINCT FROM v_dest
        INTO v_live
        FROM public.guard_movement_reports m
       WHERE m.id = v_e_link;
    END IF;
    IF COALESCE(v_live, false) THEN
      RETURN jsonb_build_object('status', 'already_recorded', 'id', v_e_link, 'coverage_id', v_e_id);   -- nothing was written
    END IF;
    v_relink := v_e_id;
  END IF;

  -- ---- 5. O23: another open loan of this guard that the new filing would not park as a duplicate => refuse -----------------
  -- The predicate inside NOT (...) is gm_file_movement step 5 verbatim (IS NOT TRUE, so a NULL submitted_by still counts as "would
  -- not park"). An open loan is the shape the Borrowed Guards page lists: review_status 'borrowed' with no returned_at.
  IF EXISTS (
    SELECT 1
      FROM public.guard_movement_reports r
     WHERE r.guard_id = v_guard
       AND r.movement_type = 'on_duty_borrowed'
       AND r.review_status = 'borrowed'
       AND r.returned_at IS NULL
       AND (r.effective_date = v_eff
            AND r.detachment_id = v_row_det
            AND r.duplicate_of IS NULL
            AND r.borrowed_to_detachment_id IS NOT DISTINCT FROM v_dest   -- #2900 PR 5 (R1-B4): only the SAME loan (same destination) is parked as a duplicate
            AND r.review_status NOT IN ('cancelled', 'withdrawn')
            AND NOT (r.submitted_by = v_system_actor AND r.movement_type IN ('assignment_order', 'on_duty_borrowed'))) IS NOT TRUE
  ) THEN
    RETURN jsonb_build_object('status', 'other_open_loan');   -- nothing was written
  END IF;

  -- ---- 5b. (#2900 PR 5, only here: a retry has answered already_recorded above) the DAR entry the coverage names, and the guard's home, under lock -----------------
  -- The loan's destination and date are the DAR entry's (a DAR entry has no shift on the movement), and the source store is the guard's CURRENT home: the relief function is
  -- the only Manhour writer, so nothing else ties the loan to the entry the coverage row will name.
  SELECT d.detachment_id, d.work_date INTO v_dar_det, v_dar_date FROM public.dar_entries d WHERE d.id = v_dar FOR SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'gm_file_relief_coverage: the DAR entry was not found' USING ERRCODE = '22023';
  END IF;
  IF v_dest IS DISTINCT FROM v_dar_det OR v_eff IS DISTINCT FROM v_dar_date THEN
    RAISE EXCEPTION 'gm_file_relief_coverage: the loan must be for the DAR entry''s detachment and date' USING ERRCODE = '22023';
  END IF;
  -- (R1-B5) a relief loan lasts the DAR shift: expected_return is the entry's work_date, never omitted or later (cron_return_due_borrowed only returns a loan with a past, non-null date)
  IF (v_row->>'expected_return')::date IS DISTINCT FROM v_dar_date THEN
    RAISE EXCEPTION 'gm_file_relief_coverage: the loan must be expected back on the DAR entry''s date' USING ERRCODE = '22023';
  END IF;
  -- (a guard with an open loan is not at home by design: O23 above let only a same-key, same-destination loan through, and that filing is parked as a duplicate, applying nothing)
  IF v_cur_det IS DISTINCT FROM v_source
     AND NOT EXISTS (SELECT 1 FROM public.guard_movement_reports r WHERE r.guard_id = v_guard AND r.movement_type = 'on_duty_borrowed' AND r.review_status = 'borrowed' AND r.returned_at IS NULL) THEN
    RAISE EXCEPTION 'gm_file_relief_coverage: the source detachment must be the relief guard''s current detachment' USING ERRCODE = '22023';
  END IF;

  -- ---- 6. the movement, through the owner-only core (it re-locks the same employee row: a no-op inside one transaction) -------------------
  v_reply := public._gm_file_movement_core(p_movement);
  IF v_reply->>'status' IS DISTINCT FROM 'committed' THEN
    RETURN v_reply;   -- today: conflict. Nothing was written, so the existing coverage row is untouched.
  END IF;
  v_mv_id := (v_reply->>'id')::uuid;

  -- ---- 7. the coverage row: re-link the existing one (O10) or INSERT a new one --------------------------------------------
  IF v_relink IS NOT NULL THEN
    UPDATE public.dar_relief_coverage
       SET relief_movement_id = v_mv_id, source_detachment_id = v_source
     WHERE id = v_relink;
    GET DIAGNOSTICS v_rows = ROW_COUNT;
    IF v_rows = 0 THEN
      -- A zero-row UPDATE returns no error (RLS, or a trigger that returns NULL): the filing must not half-apply.
      RAISE EXCEPTION 'gm_file_relief_coverage: the coverage record was not updated' USING ERRCODE = 'P0002';
    END IF;
    RETURN v_reply || jsonb_build_object('coverage_id', v_relink, 'relinked', true);
  END IF;

  INSERT INTO public.dar_relief_coverage (
    dar_entry_id, relief_guard_id, source_detachment_id, source_post_id, relief_dispatched_at, relief_expected_at,
    relief_arrived_at, relief_departed_at, relief_movement_id, relief_lateness_reason, notes, created_by
  ) VALUES (
    v_dar, v_guard, v_source, (p_coverage->>'source_post_id')::uuid, (p_coverage->>'relief_dispatched_at')::timestamptz,
    (p_coverage->>'relief_expected_at')::timestamptz, v_arrived, (p_coverage->>'relief_departed_at')::timestamptz, v_mv_id,
    p_coverage->>'relief_lateness_reason', p_coverage->>'notes', v_actor
  ) RETURNING id INTO v_cov_id;

  RETURN v_reply || jsonb_build_object('coverage_id', v_cov_id, 'relinked', false);
END
$$;
COMMENT ON FUNCTION public.gm_file_relief_coverage(jsonb, jsonb) IS
  'Atomic relief filing (#1623 PR 4b, #2900 PR 5): the Manhour gate (_gm_require section:manhour) only; locks the relief guard FOR UPDATE; already_recorded for a LIVE linked loan of the same home and destination (retry); other_open_loan; then, on a first call, the named dar_entries row (FOR SHARE) must carry the loan''s destination and date and the guard must be at the source store; files the on_duty_borrowed movement through _gm_file_movement_core and INSERTs / re-links the dar_relief_coverage row in ONE transaction. SECURITY DEFINER, lock_timeout 5s, EXECUTE for authenticated only.';
REVOKE ALL ON FUNCTION public.gm_file_relief_coverage(jsonb, jsonb) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.gm_file_relief_coverage(jsonb, jsonb) TO authenticated;

-- ---- 6. gm_admin_insert_allowed without the Manhour branch -------------------------------------------------------------------------------------------
-- Restated from PR 7's body (20270128100400): its HR branch (the revoke-time created_at cutoff literal, the permanent-out exclusion) is kept as it is. That literal is the clock_timestamp() PR 7's file ran at,
-- so it differs per database: it is read from the live function (the prelude has already proved the body is PR 7's, or this file's own) and written back unchanged, never resampled.
-- replay-ok: restates a function; reads the catalog only, no table rows are read or counted.
DO $restate_gmfc$
DECLARE
  v_cutoff text := (SELECT (regexp_match(p.prosrc, 'e\.created_at < ''([^'']+)''::timestamptz'))[1]
                      FROM pg_proc p WHERE p.oid = 'public.gm_admin_insert_allowed(uuid, uuid, text, text, boolean, text, uuid, uuid, uuid, date, uuid)'::regprocedure);
BEGIN
  IF v_cutoff IS NULL THEN
    RAISE EXCEPTION 'gm_filing_core: gm_admin_insert_allowed carries no created_at cutoff literal to keep (20270128100400 not applied); nothing changed';
  END IF;
  EXECUTE format($def$
CREATE OR REPLACE FUNCTION public.gm_admin_insert_allowed(
  p_guard_id uuid, p_detachment_id uuid, p_movement_type text, p_review_status text, p_applied_to_status boolean,
  p_prior_status text, p_prior_detachment_id uuid, p_submitted_by uuid, p_reviewer_id uuid, p_effective_date date, p_borrowed_to_detachment_id uuid)
RETURNS boolean
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
SET lock_timeout = '5s'
AS $fn$
DECLARE
  v_uid   uuid := (SELECT auth.uid());
  v_today date := (now() AT TIME ZONE 'Asia/Manila')::date;
BEGIN
  -- outside the admin tier: unchanged (the born-state trigger governs a supervisor's insert)
  IF NOT COALESCE((SELECT public.is_admin_tier()), false) THEN
    RETURN true;
  END IF;
  -- a Deployment editor keeps direct writes (authorised; the status quo for that role)
  IF public.can_edit_admin_section('deployment') THEN
    -- (R1-B1, #3285) the filing core refuses an assignment order for a guard with an unresolved blocking tag; a direct insert of an APPLIED one must not be a way around it (fail closed on NULL)
    IF p_movement_type = 'assignment_order' AND p_applied_to_status IS TRUE THEN
      -- (R2-B2) same lock-then-check as the HR branch below: HR flips blocks_assignment_orders without the employee lock, and a tag insert never rewrites the employee row
      IF current_setting('transaction_isolation') <> 'read committed' THEN
        RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'movement_insert_isolation: Filing this movement needs a READ COMMITTED transaction.';
      END IF;
      PERFORM 1 FROM public.employees e WHERE e.id = p_guard_id FOR UPDATE;
      PERFORM 1 FROM public.non_conforming_tags t WHERE t.employee_id = p_guard_id FOR SHARE;
      IF COALESCE(public.has_blocking_tag(p_guard_id), true) THEN
        RETURN false;
      END IF;
    END IF;
    RETURN true;
  END IF;
  -- born unapplied and awaiting review: what a supervisor may already file
  IF p_applied_to_status IS NOT TRUE AND p_review_status IN ('pending', 'needs_review') THEN
    RETURN true;
  END IF;
  -- narrowed HR shape: the new_guard row createEmployee writes for the guard it has just created
  IF p_movement_type = 'new_guard' AND p_review_status = 'acknowledged' AND p_applied_to_status IS TRUE
     AND p_prior_status IS NULL AND p_prior_detachment_id IS NULL
     AND v_uid IS NOT NULL AND p_submitted_by = v_uid AND p_reviewer_id = v_uid
     AND p_effective_date IN (v_today, v_today - 1)
     AND public.can_edit_admin_section('human-resources')
  THEN
    IF current_setting('transaction_isolation') <> 'read committed' THEN
      RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'movement_insert_isolation: Filing this movement needs a READ COMMITTED transaction.';
    END IF;
    PERFORM 1 FROM public.employees e WHERE e.id = p_guard_id FOR UPDATE;   -- serialises filings for this guard; the checks below run after it
    IF EXISTS (SELECT 1 FROM public.employees e
                WHERE e.id = p_guard_id AND e.created_at >= now() - interval '15 minutes' AND e.created_at <= now() AND e.created_at < %L::timestamptz   -- R2-B2: only an employee created before the cutoff (the moment the old function was already revoked); upper bound: a future-dated row (kept by a definer /
                  AND e.detachment_id = p_detachment_id                                                                    -- service_role path, or older than 3b) never qualifies
                  AND NOT public.is_permanent_out_status(e.status))                                                        -- R3-B2: v2 records no new_guard for a permanent-out create (owner decision 2026-12-09), so that employee has empty history and would otherwise admit an HR-only direct new_guard row
       AND NOT EXISTS (SELECT 1 FROM public.guard_movement_reports m WHERE m.guard_id = p_guard_id)
    THEN
      RETURN true;
    END IF;
  END IF;
  -- (the relief-loan shape is gone: gm_file_relief_coverage is DEFINER since #2900 PR 5 and files the loan itself, so no session needs a direct insert of an applied loan)
  RETURN false;
END
$fn$;
$def$, v_cutoff);
END $restate_gmfc$;
COMMENT ON FUNCTION public.gm_admin_insert_allowed(uuid, uuid, text, text, boolean, text, uuid, uuid, uuid, date, uuid) IS
  'WITH CHECK of "gmv: admin insert needs deployment edit or narrowed shape" (#2900 PR 0, PR 5, PR 7): true outside the admin tier, for a Deployment editor (except an applied assignment order for a guard with a blocking tag, #3285), for a row born unapplied as pending / needs_review, and for the narrowed HR shape (new_guard for a guard created in the last 15 minutes, before the legacy-create cutoff, not permanent-out, with no other movement). The Manhour relief shape is gone (gm_file_relief_coverage is DEFINER). VOLATILE: the HR branch and the Deployment editor applied-assignment-order check refuse a non-READ COMMITTED transaction (P0001), lock the guard row (the assignment order also reads its tags FOR SHARE), then check. SECURITY DEFINER, EXECUTE authenticated only.';
REVOKE ALL ON FUNCTION public.gm_admin_insert_allowed(uuid, uuid, text, text, boolean, text, uuid, uuid, uuid, date, uuid) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.gm_admin_insert_allowed(uuid, uuid, text, text, boolean, text, uuid, uuid, uuid, date, uuid) TO authenticated;

-- ---- 7. the readiness predicate -----------------------------------------------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.detachment_auto_close_writer_guard_ready()
RETURNS boolean
LANGUAGE sql STABLE SECURITY INVOKER
SET search_path = public, pg_temp
AS $$
  SELECT to_regprocedure('public.gm_closed_store_conflict(text,uuid,text,uuid,boolean)') IS NOT NULL
     AND to_regprocedure('public.gm_commit_transition(jsonb)') IS NOT NULL
     AND to_regprocedure('public._gm_file_movement_core(jsonb)') IS NOT NULL
     AND to_regprocedure('public.gm_file_movement(jsonb)') IS NOT NULL
     AND to_regprocedure('public.gm_file_movement_if_unassigned(jsonb)') IS NOT NULL
     AND to_regprocedure('public.gm_file_relief_coverage(jsonb,jsonb)') IS NOT NULL
     AND NOT EXISTS (SELECT 1 FROM pg_proc p
                     WHERE p.oid IN (to_regprocedure('public._gm_file_movement_core(jsonb)')::oid, to_regprocedure('public.gm_commit_transition(jsonb)')::oid)
                       AND p.prosrc NOT LIKE '%gm_closed_store_conflict%')
     AND NOT EXISTS (SELECT 1 FROM pg_proc p
                     WHERE p.oid IN (to_regprocedure('public.gm_file_movement(jsonb)')::oid, to_regprocedure('public.gm_file_movement_if_unassigned(jsonb)')::oid,
                                     to_regprocedure('public.gm_file_relief_coverage(jsonb,jsonb)')::oid)
                       AND p.prosrc NOT LIKE '%_gm_file_movement_core%')
$$;
COMMENT ON FUNCTION public.detachment_auto_close_writer_guard_ready() IS
  'Read-only twin of the writer-guard gate in auto_close_ended_detachment (hold key writer_guard_missing): true only when gm_closed_store_conflict exists, _gm_file_movement_core and gm_commit_transition both reference it, and gm_file_movement, gm_file_movement_if_unassigned and gm_file_relief_coverage all reference the core (#2900 PR 5). Takes no lock, writes nothing; the Anomalies card asks this instead of calling the close function.';
REVOKE ALL ON FUNCTION public.detachment_auto_close_writer_guard_ready() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.detachment_auto_close_writer_guard_ready() TO service_role;

-- ---- postcondition: the effect, not the ledger; every defect accumulated, raised once ---------------------------------------------------------------
-- replay-ok: reads the catalog only (pg_proc, aclexplode); no table rows are counted.
DO $post_gmfc$
DECLARE
  problems text[] := ARRAY[]::text[];
  r record;
BEGIN
  FOR r IN SELECT * FROM (VALUES
    ('public._gm_file_movement_core(jsonb)', true, false, false),
    ('public.gm_input_columns(text, text)', false, true, false),
    ('public.gm_file_movement(jsonb)', true, true, false),
    ('public.gm_file_movement_if_unassigned(jsonb)', true, true, false),
    ('public.gm_file_relief_coverage(jsonb, jsonb)', true, true, false),
    ('public.bulk_apply_guard_movement(uuid[], text, date, text, uuid, date)', true, true, true)
  ) AS t(sig, definer, auth_exec, svc_exec)
  LOOP
    IF r.definer AND NOT EXISTS (SELECT 1 FROM pg_proc p WHERE p.oid = r.sig::regprocedure AND p.prosecdef AND p.proconfig @> ARRAY['search_path=public, pg_temp']) THEN
      problems := problems || format('%s is not SECURITY DEFINER with search_path = public, pg_temp', r.sig);
    END IF;
    IF has_function_privilege('authenticated', r.sig::regprocedure, 'EXECUTE') IS DISTINCT FROM r.auth_exec THEN
      problems := problems || format('%s: authenticated EXECUTE should be %s', r.sig, r.auth_exec);
    END IF;
    IF has_function_privilege('service_role', r.sig::regprocedure, 'EXECUTE') IS DISTINCT FROM r.svc_exec THEN
      problems := problems || format('%s: service_role EXECUTE should be %s', r.sig, r.svc_exec);
    END IF;
    IF has_function_privilege('anon', r.sig::regprocedure, 'EXECUTE')
       OR EXISTS (SELECT 1 FROM pg_proc p, aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) x WHERE p.oid = r.sig::regprocedure AND x.grantee = 0) THEN
      problems := problems || format('%s is executable by anon or PUBLIC', r.sig);
    END IF;
  END LOOP;
  IF public.detachment_auto_close_writer_guard_ready() IS NOT TRUE THEN
    problems := problems || 'detachment_auto_close_writer_guard_ready() is not true after the split'::text;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_proc p WHERE p.oid = 'public.gm_admin_insert_allowed(uuid, uuid, text, text, boolean, text, uuid, uuid, uuid, date, uuid)'::regprocedure AND p.prosrc ~* 'manhour') THEN
    problems := problems || 'gm_admin_insert_allowed still names the Manhour shape'::text;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_proc p WHERE p.oid = 'public.gm_admin_insert_allowed(uuid, uuid, text, text, boolean, text, uuid, uuid, uuid, date, uuid)'::regprocedure
                AND (p.prosrc !~ 'e\.created_at < ''[^'']+''::timestamptz' OR p.prosrc !~ 'NOT public\.is_permanent_out_status\(e\.status\)')) THEN
    problems := problems || 'gm_admin_insert_allowed lost PR 7''s HR cutoff or its permanent-out exclusion'::text;
  END IF;
  IF cardinality(problems) > 0 THEN
    RAISE EXCEPTION 'gm_filing_core: % postcondition(s) failed:%', cardinality(problems), E'\n  - ' || array_to_string(problems, E'\n  - ');
  END IF;
END
$post_gmfc$;
