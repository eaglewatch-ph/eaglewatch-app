-- Add awol_permanent to the guard_movement_reports movement_type CHECK constraint.
-- awol_notice_sent is already present in the live constraint.
ALTER TABLE public.guard_movement_reports DROP CONSTRAINT IF EXISTS guard_movement_reports_movement_type_check;
ALTER TABLE public.guard_movement_reports
  ADD CONSTRAINT guard_movement_reports_movement_type_check CHECK (movement_type IN (
    'new_guard','for_interview','for_ojt','assignment_order',
    'on_educational_leave','on_vacation_leave','on_paternity_leave','on_maternity_leave',
    'on_201_completion_leave','on_training_leave','on_emergency_leave','on_sick_leave',
    'under_investigation','suspended','awol_confirmed','awol_unverified','awol_notice_sent','awol_permanent',
    'reserve','floating','quarantine','on_lockdown','no_transportation',
    'on_duty_borrowed','backout','resigned','deceased','dismissed','request_back_to_duty',
    'swap_day_off','consecutive_day_off'
  ));
