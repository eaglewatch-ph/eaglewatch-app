-- Adds 'new_guard' to the employees.status CHECK so newly-created employees
-- can default to 'new_guard' and so existing guard-movement code that flips
-- employees.status to 'new_guard' (statusForMovement in admin/deployment/
-- guard-movement/actions.ts) no longer fails the constraint.

ALTER TABLE public.employees DROP CONSTRAINT IF EXISTS employees_status_check;

ALTER TABLE public.employees
  ADD CONSTRAINT employees_status_check
  CHECK (status IN (
    'new_guard',
    'for_interview','for_ojt',
    'issued_assignment_order','on_duty','borrowed',
    'on_sick_leave','on_emergency_leave','on_vacation_leave','on_maternity_leave',
    'on_paternity_leave','on_201_completion_leave','on_training_leave','on_educational_leave',
    'under_investigation','suspended','awol_unverified','awol_confirmed','awol_notice_sent',
    'reserve','floating','quarantine','on_lockdown','no_transportation',
    'deceased','dismissed','awol_permanent','resigned','backout'
  ));
