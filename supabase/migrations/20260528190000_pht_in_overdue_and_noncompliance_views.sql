-- supabase/migrations/20260528_190000_pht_in_overdue_and_noncompliance_views.sql
--
-- Replaces bare `CURRENT_DATE` (UTC) with PHT-today in two views and one
-- trigger function. Symptom that surfaced the bug: a vacation leave whose
-- expected_return was yesterday-PHT didn't appear in the overdue tracker
-- between PHT 00:00 and 08:00 because UTC was still on the same calendar
-- day. The acknowledged section of the Queue page had the symmetric bug;
-- it's fixed in app code by routing the date filter through the new
-- `phtDayBoundsUtc` helper in `lib/datetime/pht.ts`.
--
-- Eaglewatch runs only in Asia/Manila (no DST), so a static AT TIME ZONE
-- conversion is safe and matches CLAUDE.md invariant #5 (PHT everywhere).
--
-- Scope:
--   1. v_overdue_movements          — was driving the AWOL Unverified bucket
--                                     to 0 every PHT morning.
--   2. v_dtr_noncompliance_incidents — `missing_end` branch suppressed
--                                     yesterday-PHT incidents until UTC
--                                     midnight (= PHT 08:00).
--   3. _episode_lifecycle_on_status_change() — episode start/end stamps
--                                     could land on the wrong PHT calendar
--                                     day if the status change happened in
--                                     the 0–8 AM PHT window.
--
-- Both views are CREATE OR REPLACE (no schema drift; same column list +
-- same ordering); ALTER VIEW SET security_invoker = true is reapplied on
-- v_overdue_movements out of paranoia (CREATE OR REPLACE should preserve
-- options, but this makes the migration self-contained).
--
-- v_dtr_consecutive_streaks depends on v_overdue_movements indirectly via
-- the streak window calc — verified the dependency holds across replace.

-- ─────────────────────────────────────────────────────────────────────────
-- 1. v_overdue_movements: PHT-today comparison
-- ─────────────────────────────────────────────────────────────────────────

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

ALTER VIEW public.v_overdue_movements SET (security_invoker = true);

-- ─────────────────────────────────────────────────────────────────────────
-- 2. v_dtr_noncompliance_incidents: PHT-today on the missing_end branch
-- ─────────────────────────────────────────────────────────────────────────

CREATE OR REPLACE VIEW public.v_dtr_noncompliance_incidents AS
 SELECT d.guard_id,
    d.detachment_id,
    d.work_date AS incident_date,
    'missing_start'::text AS incident_type,
    NULL::timestamp with time zone AS incident_at,
    d.shift
   FROM dtr_entries d
  WHERE d.status = 'present'::text AND d.time_in IS NULL AND d.time_out IS NOT NULL
UNION ALL
 SELECT d.guard_id,
    d.detachment_id,
    d.work_date AS incident_date,
    'missing_end'::text AS incident_type,
    NULL::timestamp with time zone AS incident_at,
    d.shift
   FROM dtr_entries d
  WHERE d.status = 'present'::text AND d.time_in IS NOT NULL AND d.time_out IS NULL
    AND d.work_date < (now() AT TIME ZONE 'Asia/Manila')::date
UNION ALL
 SELECT d.guard_id,
    d.detachment_id,
    d.work_date AS incident_date,
    'sa_corrected_no_soundoff'::text AS incident_type,
    NULL::timestamp with time zone AS incident_at,
    d.shift
   FROM dtr_entries d
  WHERE d.edit_reason_code = 'no_soundoff_submitted'::text
UNION ALL
 SELECT s.guard_id,
    s.detachment_id,
    s.submitted_at::date AS incident_date,
    'late_start'::text AS incident_type,
    s.submitted_at AS incident_at,
    s.shift
   FROM guard_soundoffs s
  WHERE s.type = 'start'::text
    AND ((s.shift = 'DS'::text AND (EXTRACT(hour FROM s.submitted_at) * 60::numeric + EXTRACT(minute FROM s.submitted_at)) > 510::numeric)
      OR (s.shift = 'NS'::text AND (EXTRACT(hour FROM s.submitted_at) * 60::numeric + EXTRACT(minute FROM s.submitted_at)) > 1230::numeric))
UNION ALL
 SELECT d.guard_id,
    d.detachment_id,
    d.work_date AS incident_date,
    'missed_day_off_soundoff'::text AS incident_type,
    NULL::timestamp with time zone AS incident_at,
    d.shift
   FROM dtr_entries d
     LEFT JOIN guard_soundoffs s
       ON s.guard_id = d.guard_id
      AND s.submitted_at::date = d.work_date
      AND s.type = 'day_off'::text
  WHERE d.status = 'day_off'::text AND s.id IS NULL;

-- ─────────────────────────────────────────────────────────────────────────
-- 3. _episode_lifecycle_on_status_change(): PHT-today as the default
--    start/end stamp when the row didn't supply one.
-- ─────────────────────────────────────────────────────────────────────────

CREATE OR REPLACE FUNCTION public._episode_lifecycle_on_status_change()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
DECLARE
  v_terminal text[] := ARRAY['resigned','dismissed','backout','awol_permanent','deceased'];
  v_was_terminal boolean := OLD.status = ANY(v_terminal);
  v_is_terminal  boolean := NEW.status = ANY(v_terminal);
  v_today_pht    date    := (now() AT TIME ZONE 'Asia/Manila')::date;
BEGIN
  IF v_is_terminal AND NOT v_was_terminal THEN
    UPDATE public.employee_employment_episodes
       SET end_date      = COALESCE(NEW.end_date, v_today_pht),
           exit_reason   = NEW.status,
           detachment_id = NEW.detachment_id,
           position      = NEW.position
     WHERE employee_id = NEW.id AND exit_reason IS NULL;
  END IF;

  IF v_was_terminal AND NOT v_is_terminal THEN
    INSERT INTO public.employee_employment_episodes
      (employee_id, guard_code, start_date, source)
    VALUES
      (NEW.id, NEW.guard_code, COALESCE(NEW.start_date, v_today_pht), 'movement');
  END IF;

  RETURN NEW;
END;
$function$;
