-- supabase/migrations/20260518100200_employee_status_new_values.sql
--
-- Adds swap_day_off and consecutive_day_off to employees.status CHECK
-- so cron materialization can flip status when those movement types fire.
--
-- The full list below mirrors the live DB constraint (pre-migration) plus
-- the two new values. Reconciled against the plan doc which omitted
-- 'issued_assignment_order', 'borrowed', and 'awol_permanent' — keeping
-- those so this migration is additive only.

ALTER TABLE public.employees
  DROP CONSTRAINT IF EXISTS employees_status_check;

ALTER TABLE public.employees
  ADD CONSTRAINT employees_status_check CHECK (status IN (
    'new_guard',
    'for_interview',
    'for_ojt',
    'issued_assignment_order',
    'on_duty',
    'borrowed',
    'on_sick_leave',
    'on_emergency_leave',
    'on_vacation_leave',
    'on_maternity_leave',
    'on_paternity_leave',
    'on_201_completion_leave',
    'on_training_leave',
    'on_educational_leave',
    'under_investigation',
    'suspended',
    'awol_unverified',
    'awol_confirmed',
    'awol_notice_sent',
    'awol_permanent',
    'reserve',
    'floating',
    'quarantine',
    'on_lockdown',
    'no_transportation',
    'deceased',
    'dismissed',
    'resigned',
    'backout',
    'swap_day_off',
    'consecutive_day_off'
  ));
