-- ================================================================
-- Migration 039: Expand guard_movement_reports movement_type CHECK
--
-- Adds 13 new movement types beyond the original 11, covering the
-- full lifecycle: recruiting, assignment, operational absences,
-- and termination events.
-- ================================================================

ALTER TABLE public.guard_movement_reports
  DROP CONSTRAINT IF EXISTS guard_movement_reports_movement_type_check;

ALTER TABLE public.guard_movement_reports
  ADD CONSTRAINT guard_movement_reports_movement_type_check
  CHECK (movement_type IN (
    -- leaves
    'on_educational_leave',
    'on_vacation_leave',
    'on_paternity_leave',
    'on_maternity_leave',
    'on_201_completion_leave',
    'on_training_leave',
    'on_emergency_leave',
    'on_sick_leave',
    -- disciplinary / status
    'under_investigation',
    'suspended',
    'awol_confirmed',
    -- recruiting / assignment
    'new_guard',
    'for_interview',
    'for_ojt',
    'assignment_order',
    'reserve',
    'floating',
    -- operational absence
    'quarantine',
    'lockdown',
    'no_transportation',
    -- separation
    'back_out',
    'resignation',
    'deceased',
    'dismissal'
  ));
