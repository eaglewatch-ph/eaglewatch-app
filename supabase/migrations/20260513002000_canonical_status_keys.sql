-- Canonicalize the duplicate movement-type / employee-status keys.
-- The DB CHECK constraint on employees.status enforces the legacy form
-- ('backout', 'resigned', 'dismissed'), and ~8K rows already use those.
-- Movement records and app code had been drifting to a parallel form
-- ('back_out', 'resignation', 'dismissal') from MOVEMENT_LABEL — which
-- meant acknowledging a back_out movement would silently fail the
-- CHECK constraint when writing to employees.status.
--
-- Standardizing on the DB form (one source of truth) — zero data
-- migration needed (no movement records exist with the deprecated
-- spellings, confirmed via query). Just refresh the one view that
-- filtered on the old spellings.

CREATE OR REPLACE VIEW public.v_overdue_movements AS
SELECT m.*
FROM public.guard_movement_reports m
WHERE m.review_status = 'acknowledged'
  AND m.expected_return IS NOT NULL
  AND m.expected_return < CURRENT_DATE
  AND m.movement_type = ANY (ARRAY[
    'on_sick_leave','on_emergency_leave','on_vacation_leave',
    'on_paternity_leave','on_maternity_leave','on_201_completion_leave',
    'on_training_leave','on_educational_leave',
    'under_investigation','on_duty_borrowed'
  ])
  AND NOT EXISTS (
    SELECT 1
    FROM public.guard_movement_reports r
    WHERE r.guard_id = m.guard_id
      AND r.review_status = 'acknowledged'
      AND r.created_at > m.created_at
      AND r.movement_type = ANY (ARRAY[
        'assignment_order','request_back_to_duty','awol_confirmed',
        'resigned','dismissed','deceased','backout'
      ])
  );
