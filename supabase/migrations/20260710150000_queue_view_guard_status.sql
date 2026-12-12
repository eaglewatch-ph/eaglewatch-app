-- Append `guard_status` (employees.status) to v_guard_movement_queue so the
-- movement records loader can filter "currently-out guards" directly on the
-- view (`.in('guard_status', EMPLOYEE_OUT_STATUSES)`) instead of pre-resolving
-- a capped employee-id list into a PostgREST `.in()` (URL-length hazard: the
-- out cohort is already 70+ company-wide and growing).
--
-- NOTE on the column list: the original definition (20260608130000) used
-- `gmr.*`, which Postgres froze to the base table's columns AT CREATION TIME
-- (115 columns). guard_movement_reports has since grown to 131 columns, so
-- re-issuing `gmr.*` here would re-expand it and insert the 16 newer columns
-- BEFORE guard_full_name. We therefore spell out an explicit column list and
-- append `e.status AS guard_status` at the end.
--
-- NOTE on DROP + CREATE (not CREATE OR REPLACE): the `gmr.*`-frozen column
-- ORDER is not the same on the live DB as on a fresh file-order replay
-- (`supabase db reset` in e2e CI). Live, `duplicate_of` sits at ordinal 74
-- because of when migrations were applied; on replay, `duplicate_of`
-- (20260508160000) lands AFTER the attachment-url columns (20260507145554)
-- and `edited_by` (20260507153024), so the view frozen by 20260608130000 has
-- a different order at positions ~74–84. CREATE OR REPLACE VIEW forbids ANY
-- column reordering ("cannot change name of view column") and would fail on
-- one of the two environments no matter which order this file lists.
-- DROP + CREATE is order-agnostic and succeeds on both. Verified via
-- pg_depend that no other database object depends on this view, so the drop
-- is safe. Grants do NOT survive a drop — re-asserted below.
--
-- security_invoker = true  → the view executes with the *querying* admin's
-- privileges, so base-table RLS still applies (no anon / RLS bypass; this is
-- the Supabase advisor 0010 requirement for views over RLS-protected tables).

DROP VIEW IF EXISTS public.v_guard_movement_queue;

CREATE VIEW public.v_guard_movement_queue
WITH (security_invoker = true) AS
SELECT
  gmr.id,
  gmr.submitted_by,
  gmr.guard_id,
  gmr.detachment_id,
  gmr.movement_type,
  gmr.effective_date,
  gmr.expected_return,
  gmr.notes,
  gmr.photo_urls,
  gmr.review_status,
  gmr.reviewer_id,
  gmr.reviewed_at,
  gmr.reviewer_notes,
  gmr.applied_to_status,
  gmr.created_at,
  gmr.updated_at,
  gmr.ao_report_time,
  gmr.ao_shift,
  gmr.ao_sounded_off,
  gmr.ao_sounded_off_at,
  gmr.ao_sic_id,
  gmr.ao_control_no,
  gmr.shift,
  gmr.ui_deviation,
  gmr.ui_recommended_return_date,
  gmr.susp_deviation,
  gmr.susp_return_after,
  gmr.sl_time_texted_supv,
  gmr.sl_time_called_supv,
  gmr.sl_called_by,
  gmr.sl_answered_by,
  gmr.sl_called_at,
  gmr.sl_sakit,
  gmr.sl_planned_medicine,
  gmr.sl_used_medicine,
  gmr.sl_count_3mo,
  gmr.sl_duty_count_before_leave,
  gmr.sl_kailangan,
  gmr.sl_evidence,
  gmr.el_time_texted_supv,
  gmr.el_time_called_supv,
  gmr.el_called_by,
  gmr.el_answered_by,
  gmr.el_called_at,
  gmr.el_emergency,
  gmr.el_planned_medicine,
  gmr.el_used_medicine,
  gmr.el_count_3mo,
  gmr.el_duty_count_before_leave,
  gmr.el_kailangan,
  gmr.el_evidence,
  gmr.vl_location_during_leave,
  gmr.vl_proof_ticket_url,
  gmr.tl_course_type,
  gmr.tl_training_school,
  gmr.pl_marriage_cert_url,
  gmr.ml_birth_cert_url,
  gmr.borrowed_to_detachment_id,
  gmr.rbtd_leave_type,
  gmr.rbtd_duty_count_before_leave,
  gmr.rbtd_sl_el_count_30d,
  gmr.rbtd_leave_start,
  gmr.rbtd_leave_end,
  gmr.rbtd_leave_reason,
  gmr.rbtd_time_texted_supv,
  gmr.rbtd_time_called_supv,
  gmr.rbtd_third_day_update_count,
  gmr.rbtd_proof_presented,
  gmr.rbtd_violation,
  gmr.rbtd_recommendation,
  gmr.recalled_guard_data,
  gmr.extended_guard_data,
  gmr.source_leave_application_id,
  gmr.duplicate_of,
  gmr.tl_attachment_url,
  gmr.el_attachment_url,
  gmr.sl_attachment_url,
  gmr.ui_explanation_url,
  gmr.ui_ias_url,
  gmr.ui_others_url,
  gmr.awol_attachment_url,
  gmr.rbtd_attachment_url,
  gmr.edited_by,
  gmr.cancelled_at,
  gmr.cancelled_by,
  gmr.cancel_reason,
  gmr.prior_status,
  gmr.prior_detachment_id,
  gmr.rbtd_uniform_ppe_ok,
  gmr.rbtd_grooming_ok,
  gmr.rbtd_same_type_count_30d,
  gmr.rbtd_texted_supv,
  gmr.rbtd_texted_person_id,
  gmr.rbtd_texted_attachment_url,
  gmr.rbtd_called_supv,
  gmr.rbtd_called_person_id,
  gmr.rbtd_called_attachment_url,
  gmr.rbtd_proof_presented_bool,
  gmr.rbtd_proof_attachment_url,
  gmr.rbtd_violation_count,
  gmr.rbtd_is_discipline_case,
  gmr.rbtd_ias_record_id,
  gmr.rbtd_guard_explanation_url,
  gmr.rbtd_eligible_hazard_pay,
  gmr.rbtd_atd_attachment_url,
  gmr.rbtd_return_to_office_at,
  gmr.withdrawn_at,
  gmr.withdrawn_by,
  gmr.withdrawn_reason,
  gmr.resulting_movement_id,
  gmr.arrival_overdue_notified_at,
  gmr.arrival_reminder_sent_at,
  gmr.arrival_escalated_notified_at,
  gmr.returned_at,
  gmr.arrival_escalation_supervisor_at,
  e.full_name AS guard_full_name,
  d.name      AS detachment_name,
  e.status    AS guard_status
FROM public.guard_movement_reports gmr
LEFT JOIN public.employees   e ON e.id = gmr.guard_id
LEFT JOIN public.detachments d ON d.id = gmr.detachment_id;

-- Admin-only surface: no anon read. The DROP above wiped the view's ACLs,
-- so these grants are REQUIRED (not just defensive) — same set as 20260608130000.
REVOKE ALL ON public.v_guard_movement_queue FROM anon;
GRANT SELECT ON public.v_guard_movement_queue TO authenticated;
GRANT ALL    ON public.v_guard_movement_queue TO service_role;
