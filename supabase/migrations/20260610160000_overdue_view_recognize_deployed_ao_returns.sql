-- 20260610160000_overdue_view_recognize_deployed_ao_returns.sql
-- Fix: v_overdue_movements never recognised an admin-filed Assignment Order
-- return as a closing movement, so a guard who came back from leave via an AO
-- kept emitting from this view once their leave's expected_return passed.
--
-- Root cause: the closing NOT EXISTS gated the closing row on
-- `r.review_status = 'acknowledged'`, but admin-filed Assignment Orders are
-- ALWAYS written as review_status = 'deployed' (submitMovement: admin AO →
-- 'deployed'); they are never 'acknowledged'. Verified on live data:
-- assignment_order rows are 100% 'deployed' or 'cancelled', never 'acknowledged'.
-- The `assignment_order` entry in the closing array was therefore dead code — it
-- matched nothing — so every AO return failed to close its leave. 35 guards
-- DB-wide currently sit in this view despite a live employees.status='on_duty'
-- (the AWOL-unverified sweep's selectFlipTargets status-guard saved them from a
-- spurious flip, but v_employee_effective_status still mislabelled them).
--
-- Fix: split the closing match so a *deployed* assignment_order closes a leave,
-- while every other closing type keeps its 'acknowledged' applied state. A
-- *cancelled* AO correctly does NOT close (it's not 'deployed'). request_back_to_duty
-- stays in the acknowledged set unchanged — it never reaches 'acknowledged'
-- (RBTD lifecycle is pending → approved_back_to_duty → back_to_duty) and an RBTD
-- alone must NOT close a leave (the guard hasn't actually returned until the AO
-- redeploys them; that AO is the 'deployed' row this fix now recognises).
--
-- Faithful reproduction of the live definition (migration
-- 20260606210200_overdue_view_awol_closing) — same column list, same ordering,
-- same PHT-today comparison, same primary movement_type array — with ONLY the
-- closing review_status condition broadened for assignment_order.
-- security_invoker = true is re-asserted (CREATE OR REPLACE replaces the view
-- wholesale; re-asserting keeps the view RLS-respecting).

CREATE OR REPLACE VIEW public.v_overdue_movements AS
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
  AND expected_return < (now() AT TIME ZONE 'Asia/Manila')::date
  AND movement_type = ANY (ARRAY[
        'on_sick_leave', 'on_emergency_leave', 'on_vacation_leave',
        'on_paternity_leave', 'on_maternity_leave',
        'on_201_completion_leave', 'on_training_leave',
        'on_educational_leave', 'under_investigation'
      ]::text[])
  AND NOT EXISTS (
    SELECT 1
    FROM guard_movement_reports r
    WHERE r.guard_id = m.guard_id
      AND r.created_at > m.created_at
      AND (
        -- Admin Assignment Order returns are 'deployed', never 'acknowledged'.
        (r.review_status = 'deployed' AND r.movement_type = 'assignment_order')
        -- All other closing types are filed/applied as 'acknowledged'.
        OR (r.review_status = 'acknowledged' AND r.movement_type = ANY (ARRAY[
              'request_back_to_duty', 'awol_confirmed', 'resigned',
              'dismissed', 'deceased', 'backout', 'awol_unverified'
            ]::text[]))
      )
  );

ALTER VIEW public.v_overdue_movements SET (security_invoker = true);
