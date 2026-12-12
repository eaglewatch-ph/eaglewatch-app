-- Realign guard_movement_reports.movement_type CHECK with the app's canonical
-- spellings (lib/movements/labels.ts) and employees.status CHECK.
--
-- Background: the movement_type list drifted from the rest of the app. It used
-- `back_out` / `resignation` / `dismissal` / `lockdown` and lacked
-- `awol_notice_sent`, while both employees.status and labels.ts use
-- `backout` / `resigned` / `dismissed` / `on_lockdown` and include
-- `awol_notice_sent`. The mismatch made UI filing of resignation/back-out/
-- dismissal fail at the DB, and left their chips unlabeled.
--
-- This migration (1) rewrites the only existing rows carrying old spellings
-- (the 7 resignation rows backfilled 2026-05-29) and (2) replaces the CHECK
-- so movement_type matches the app. swap_day_off / consecutive_day_off and
-- every other existing value are preserved.

BEGIN;

ALTER TABLE guard_movement_reports
  DROP CONSTRAINT guard_movement_reports_movement_type_check;

UPDATE guard_movement_reports SET movement_type = 'resigned'  WHERE movement_type = 'resignation';
UPDATE guard_movement_reports SET movement_type = 'backout'   WHERE movement_type = 'back_out';
UPDATE guard_movement_reports SET movement_type = 'dismissed' WHERE movement_type = 'dismissal';
UPDATE guard_movement_reports SET movement_type = 'on_lockdown' WHERE movement_type = 'lockdown';

ALTER TABLE guard_movement_reports
  ADD CONSTRAINT guard_movement_reports_movement_type_check
  CHECK (movement_type = ANY (ARRAY[
    'on_educational_leave','on_vacation_leave','on_paternity_leave',
    'on_maternity_leave','on_201_completion_leave','on_training_leave',
    'on_emergency_leave','on_sick_leave','under_investigation','suspended',
    'awol_confirmed','awol_unverified','awol_notice_sent','new_guard',
    'for_interview','for_ojt','assignment_order','reserve','floating',
    'quarantine','on_lockdown','no_transportation','on_duty_borrowed',
    'backout','resigned','deceased','dismissed','request_back_to_duty',
    'swap_day_off','consecutive_day_off'
  ]::text[]));

COMMIT;
