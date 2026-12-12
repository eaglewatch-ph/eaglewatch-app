-- ================================================================
-- Guard Movement Forms Revision
--
-- Per-type form fields for the 11 movement types covered by the
-- supervisor / admin forms (AWOL, UI, Suspension, SL, EL, VL, Training,
-- Paternity, Maternity, On Duty - Borrowed, Request Back to Duty).
--
-- Also folds the existing leave_3rd_day_status feature into the same
-- guard_movement_reports row via parent_movement_id, and surfaces
-- `awol_unverified` as a derived "Out Guards" bucket via
-- v_overdue_movements.
-- ================================================================

-- ----------------------------------------------------------------
-- 1. guard_movement_reports — widen movement_type, add typed cols
-- ----------------------------------------------------------------

ALTER TABLE public.guard_movement_reports
  DROP CONSTRAINT IF EXISTS guard_movement_reports_movement_type_check;

ALTER TABLE public.guard_movement_reports
  ADD CONSTRAINT guard_movement_reports_movement_type_check
  CHECK (movement_type IN (
    'on_educational_leave',
    'on_vacation_leave',
    'on_paternity_leave',
    'on_maternity_leave',
    'on_201_completion_leave',
    'on_training_leave',
    'on_emergency_leave',
    'on_sick_leave',
    'under_investigation',
    'suspended',
    'awol_confirmed',
    'awol_unverified',
    'new_guard',
    'for_interview',
    'for_ojt',
    'assignment_order',
    'reserve',
    'floating',
    'quarantine',
    'lockdown',
    'no_transportation',
    'on_duty_borrowed',
    'back_out',
    'resignation',
    'deceased',
    'dismissal',
    'request_back_to_duty'
  ));

-- Common
ALTER TABLE public.guard_movement_reports
  ADD COLUMN IF NOT EXISTS shift text CHECK (shift IN ('DS','NS'));

-- Under Investigation
ALTER TABLE public.guard_movement_reports
  ADD COLUMN IF NOT EXISTS ui_deviation                text,
  ADD COLUMN IF NOT EXISTS ui_recommended_return_date  date;

-- Suspension
ALTER TABLE public.guard_movement_reports
  ADD COLUMN IF NOT EXISTS susp_deviation              text,
  ADD COLUMN IF NOT EXISTS susp_return_after           boolean;

-- Sick Leave (A. Leave Report time stamps + D. Screening Criteria)
ALTER TABLE public.guard_movement_reports
  ADD COLUMN IF NOT EXISTS sl_time_texted_supv         timestamptz,
  ADD COLUMN IF NOT EXISTS sl_time_called_supv         timestamptz,
  ADD COLUMN IF NOT EXISTS sl_called_by                text,
  ADD COLUMN IF NOT EXISTS sl_answered_by              text,
  ADD COLUMN IF NOT EXISTS sl_called_at                timestamptz,
  ADD COLUMN IF NOT EXISTS sl_sakit                    text,
  ADD COLUMN IF NOT EXISTS sl_planned_medicine         text,
  ADD COLUMN IF NOT EXISTS sl_used_medicine            text,
  ADD COLUMN IF NOT EXISTS sl_count_3mo                int,
  ADD COLUMN IF NOT EXISTS sl_duty_count_before_leave  text,
  ADD COLUMN IF NOT EXISTS sl_kailangan                text,
  ADD COLUMN IF NOT EXISTS sl_evidence                 text;

-- Emergency Leave (mirror of SL screening)
ALTER TABLE public.guard_movement_reports
  ADD COLUMN IF NOT EXISTS el_time_texted_supv         timestamptz,
  ADD COLUMN IF NOT EXISTS el_time_called_supv         timestamptz,
  ADD COLUMN IF NOT EXISTS el_called_by                text,
  ADD COLUMN IF NOT EXISTS el_answered_by              text,
  ADD COLUMN IF NOT EXISTS el_called_at                timestamptz,
  ADD COLUMN IF NOT EXISTS el_emergency                text,
  ADD COLUMN IF NOT EXISTS el_planned_medicine         text,
  ADD COLUMN IF NOT EXISTS el_used_medicine            text,
  ADD COLUMN IF NOT EXISTS el_count_3mo                int,
  ADD COLUMN IF NOT EXISTS el_duty_count_before_leave  text,
  ADD COLUMN IF NOT EXISTS el_kailangan                text,
  ADD COLUMN IF NOT EXISTS el_evidence                 text;

-- Vacation Leave
ALTER TABLE public.guard_movement_reports
  ADD COLUMN IF NOT EXISTS vl_location_during_leave    text,
  ADD COLUMN IF NOT EXISTS vl_proof_ticket_url         text;

-- Training Leave
ALTER TABLE public.guard_movement_reports
  ADD COLUMN IF NOT EXISTS tl_course_type              text,
  ADD COLUMN IF NOT EXISTS tl_training_school          text;

-- Paternity / Maternity attachments
ALTER TABLE public.guard_movement_reports
  ADD COLUMN IF NOT EXISTS pl_marriage_cert_url        text,
  ADD COLUMN IF NOT EXISTS ml_birth_cert_url           text;

-- On Duty - Borrowed (the detachment the guard is borrowed BY)
ALTER TABLE public.guard_movement_reports
  ADD COLUMN IF NOT EXISTS borrowed_to_detachment_id   uuid REFERENCES public.detachments(id);

-- Request Back to Duty
ALTER TABLE public.guard_movement_reports
  ADD COLUMN IF NOT EXISTS rbtd_leave_type             text,
  ADD COLUMN IF NOT EXISTS rbtd_duty_count_before_leave text,
  ADD COLUMN IF NOT EXISTS rbtd_sl_el_count_30d        int,
  ADD COLUMN IF NOT EXISTS rbtd_leave_start            date,
  ADD COLUMN IF NOT EXISTS rbtd_leave_end              date,
  ADD COLUMN IF NOT EXISTS rbtd_leave_reason           text,
  ADD COLUMN IF NOT EXISTS rbtd_time_texted_supv       timestamptz,
  ADD COLUMN IF NOT EXISTS rbtd_time_called_supv       timestamptz,
  ADD COLUMN IF NOT EXISTS rbtd_third_day_update_count int,
  ADD COLUMN IF NOT EXISTS rbtd_proof_presented        text,
  ADD COLUMN IF NOT EXISTS rbtd_violation              text,
  ADD COLUMN IF NOT EXISTS rbtd_recommendation         text;

ALTER TABLE public.guard_movement_reports
  DROP CONSTRAINT IF EXISTS guard_movement_reports_rbtd_recommendation_check;
ALTER TABLE public.guard_movement_reports
  ADD CONSTRAINT guard_movement_reports_rbtd_recommendation_check
  CHECK (rbtd_recommendation IS NULL OR rbtd_recommendation IN ('back_to_duty','do_not_return'));

-- Sub-data (Recalled / Extended)
ALTER TABLE public.guard_movement_reports
  ADD COLUMN IF NOT EXISTS recalled_guard_data         jsonb,
  ADD COLUMN IF NOT EXISTS extended_guard_data         jsonb;

-- ----------------------------------------------------------------
-- 2. employees — recruitment_benefit_used flag for VL screening
-- ----------------------------------------------------------------

ALTER TABLE public.employees
  ADD COLUMN IF NOT EXISTS recruitment_benefit_used    boolean NOT NULL DEFAULT false;

-- ----------------------------------------------------------------
-- 3. leave_3rd_day_status — link to parent movement, widen leave_type
-- ----------------------------------------------------------------

-- contacted_by / contact_number columns are already present in prod
-- (added via Studio / older migration), but ensure they exist before
-- the supervisor flow tries to read them.
ALTER TABLE public.leave_3rd_day_status
  ADD COLUMN IF NOT EXISTS contacted_by    text,
  ADD COLUMN IF NOT EXISTS contact_number  text,
  ADD COLUMN IF NOT EXISTS parent_movement_id uuid REFERENCES public.guard_movement_reports(id) ON DELETE CASCADE;

ALTER TABLE public.leave_3rd_day_status
  DROP CONSTRAINT IF EXISTS leave_3rd_day_status_leave_type_check;
ALTER TABLE public.leave_3rd_day_status
  ADD CONSTRAINT leave_3rd_day_status_leave_type_check
  CHECK (leave_type IN ('sick','emergency','paternity','maternity'));

CREATE INDEX IF NOT EXISTS leave_3rd_day_status_movement_idx
  ON public.leave_3rd_day_status (parent_movement_id);

-- ----------------------------------------------------------------
-- 4. v_overdue_movements — derived AWOL Unverified bucket
-- ----------------------------------------------------------------

CREATE OR REPLACE VIEW public.v_overdue_movements
WITH (security_invoker = true)
AS
SELECT m.*
FROM public.guard_movement_reports m
WHERE m.review_status = 'acknowledged'
  AND m.expected_return IS NOT NULL
  AND m.expected_return < CURRENT_DATE
  AND m.movement_type IN (
    'on_sick_leave','on_emergency_leave','on_vacation_leave',
    'on_paternity_leave','on_maternity_leave','on_201_completion_leave',
    'on_training_leave','on_educational_leave','under_investigation',
    'on_duty_borrowed'
  )
  AND NOT EXISTS (
    SELECT 1
    FROM public.guard_movement_reports r
    WHERE r.guard_id = m.guard_id
      AND r.review_status = 'acknowledged'
      AND r.created_at > m.created_at
      AND r.movement_type IN (
        'assignment_order','request_back_to_duty','awol_confirmed',
        'resignation','dismissal','deceased','back_out'
      )
  );

GRANT SELECT ON public.v_overdue_movements TO authenticated;
