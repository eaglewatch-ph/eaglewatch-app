-- Production's movement_type CHECK lagged behind the app code. Existing rows
-- used canonical names, but 'assignment_order', 'new_guard', 'request_back_to_duty',
-- 'back_out', 'resignation', 'dismissal', and 'lockdown' weren't allowed — so any
-- insert with those types failed. This migration drops and recreates the CHECK
-- with a superset covering both the canonical names used by NewMovementModal /
-- actions.ts AND legacy forms that may still be present in older rows.

alter table public.guard_movement_reports
  drop constraint if exists guard_movement_reports_movement_type_check;

alter table public.guard_movement_reports
  add constraint guard_movement_reports_movement_type_check
  check (movement_type in (
    -- canonical set (used by the app today)
    'new_guard', 'for_interview', 'for_ojt', 'assignment_order',
    'on_educational_leave', 'on_vacation_leave', 'on_paternity_leave', 'on_maternity_leave',
    'on_201_completion_leave', 'on_training_leave', 'on_emergency_leave', 'on_sick_leave',
    'under_investigation', 'suspended', 'awol_confirmed',
    'back_out', 'resignation', 'deceased', 'dismissal',
    'request_back_to_duty',
    -- operational statuses sometimes stored as movement_type
    'reserve', 'floating', 'quarantine', 'lockdown', 'on_lockdown', 'no_transportation',
    -- legacy / status-only variants kept for backward compatibility with older rows
    'issued_assignment_order', 'on_duty', 'borrowed',
    'awol_unverified', 'awol_notice_sent', 'awol_permanent',
    'backout', 'resigned', 'dismissed'
  ));
