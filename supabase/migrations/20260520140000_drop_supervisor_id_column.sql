-- supabase/migrations/20260520140000_drop_supervisor_id_column.sql
--
-- Drops the legacy `supervisor_id` column from the three report tables
-- (guard_movement_reports, guard_mounting_reports, augmentation_reports).
--
-- Context: the β shape (NULLable + stop writing) shipped 2026-05-10 in
-- commit 3a7b687. Since then no app code reads or writes the column —
-- submitter identity flows through `submitted_by` (auth user id) and
-- is resolved to a display name via the `userIdToName` helper. Soak
-- complete; column-drop follow-up per project_supervisor_id_drop.md.
--
-- Sequence: drop the two views in dependency order, drop the column on
-- all three tables (FK constraints auto-drop as column dependencies),
-- then recreate the views. v_employee_effective_status doesn't
-- reference the column directly — it depends on v_overdue_movements —
-- but it has to be dropped to free the dependency chain, then
-- recreated unchanged. v_overdue_movements is recreated minus the one
-- column.

-- 1. Drop dependent views (reverse dependency order)
DROP VIEW IF EXISTS public.v_employee_effective_status;
DROP VIEW IF EXISTS public.v_overdue_movements;

-- 2. Drop the column on the three tables.
ALTER TABLE public.guard_movement_reports DROP COLUMN IF EXISTS supervisor_id;
ALTER TABLE public.guard_mounting_reports DROP COLUMN IF EXISTS supervisor_id;
ALTER TABLE public.augmentation_reports   DROP COLUMN IF EXISTS supervisor_id;

-- 3. Recreate v_overdue_movements without supervisor_id. WHERE clause
--    is unchanged from the original.
CREATE VIEW public.v_overdue_movements AS
SELECT id,
    submitted_by,
    guard_id,
    detachment_id,
    movement_type,
    effective_date,
    expected_return,
    notes,
    photo_urls,
    review_status,
    reviewer_id,
    reviewed_at,
    reviewer_notes,
    applied_to_status,
    created_at,
    updated_at,
    ao_report_time,
    ao_shift,
    ao_sounded_off,
    ao_sounded_off_at,
    ao_sic_id,
    ao_control_no,
    shift,
    ui_deviation,
    ui_recommended_return_date,
    susp_deviation,
    susp_return_after,
    sl_time_texted_supv,
    sl_time_called_supv,
    sl_called_by,
    sl_answered_by,
    sl_called_at,
    sl_sakit,
    sl_planned_medicine,
    sl_used_medicine,
    sl_count_3mo,
    sl_duty_count_before_leave,
    sl_kailangan,
    sl_evidence,
    el_time_texted_supv,
    el_time_called_supv,
    el_called_by,
    el_answered_by,
    el_called_at,
    el_emergency,
    el_planned_medicine,
    el_used_medicine,
    el_count_3mo,
    el_duty_count_before_leave,
    el_kailangan,
    el_evidence,
    vl_location_during_leave,
    vl_proof_ticket_url,
    tl_course_type,
    tl_training_school,
    pl_marriage_cert_url,
    ml_birth_cert_url,
    borrowed_to_detachment_id,
    rbtd_leave_type,
    rbtd_duty_count_before_leave,
    rbtd_sl_el_count_30d,
    rbtd_leave_start,
    rbtd_leave_end,
    rbtd_leave_reason,
    rbtd_time_texted_supv,
    rbtd_time_called_supv,
    rbtd_third_day_update_count,
    rbtd_proof_presented,
    rbtd_violation,
    rbtd_recommendation,
    recalled_guard_data,
    extended_guard_data,
    source_leave_application_id,
    duplicate_of,
    tl_attachment_url,
    el_attachment_url,
    sl_attachment_url,
    ui_explanation_url,
    ui_ias_url,
    ui_others_url,
    awol_attachment_url,
    rbtd_attachment_url,
    edited_by
FROM guard_movement_reports m
WHERE review_status = 'acknowledged'
  AND expected_return IS NOT NULL
  AND expected_return < CURRENT_DATE
  AND movement_type = ANY (ARRAY[
        'on_sick_leave', 'on_emergency_leave', 'on_vacation_leave',
        'on_paternity_leave', 'on_maternity_leave',
        'on_201_completion_leave', 'on_training_leave',
        'on_educational_leave', 'under_investigation', 'on_duty_borrowed'
      ]::text[])
  AND NOT EXISTS (
    SELECT 1
    FROM guard_movement_reports r
    WHERE r.guard_id = m.guard_id
      AND r.review_status = 'acknowledged'
      AND r.created_at > m.created_at
      AND r.movement_type = ANY (ARRAY[
            'assignment_order', 'request_back_to_duty', 'awol_confirmed',
            'resigned', 'dismissed', 'deceased', 'backout'
          ]::text[])
  );

GRANT ALL ON public.v_overdue_movements TO authenticated;

-- 4. Recreate v_employee_effective_status unchanged from the original.
CREATE VIEW public.v_employee_effective_status
  WITH (security_invoker = true)
AS
SELECT id AS employee_id,
    full_name,
    status AS stored_status,
    CASE
      WHEN EXISTS (
        SELECT 1 FROM v_overdue_movements o WHERE o.guard_id = e.id
      ) THEN 'awol_unverified'::text
      ELSE status
    END AS effective_status,
    (
      SELECT o.id
      FROM v_overdue_movements o
      WHERE o.guard_id = e.id
      ORDER BY o.expected_return
      LIMIT 1
    ) AS overdue_movement_id
FROM employees e;

GRANT ALL ON public.v_employee_effective_status TO authenticated;
