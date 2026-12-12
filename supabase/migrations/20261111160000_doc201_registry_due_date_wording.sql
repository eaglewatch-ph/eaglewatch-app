-- 201 hard copies: the notification settings page no longer says "promise" (owner 2026-11-11: "Due date set" / "Past due date" wording).
--
-- WHAT. DATA ONLY. Five public.notification_registry rows seeded by 20261109150000 carry the old wording in their label or description
-- (they render in Settings > Notifications and the admin notification list):
--   personal   doc201.hard_copy_due_soon       description
--   personal   doc201.hard_copy_due            description
--   supervisor doc201.hard_copy_due_soon       description
--   supervisor doc201.hard_copy_overdue        label + description
--   admin      doc201.overdue_promises_digest  description (the kind key keeps its name: keys are identifiers, never renamed)
-- The applied seed file is NOT edited. Each UPDATE matches (source, key) AND the exact old text, so a replay is idempotent, a row an
-- admin already reworded is left alone, and where the row is absent (a database that never ran 20261109150000's seed) it is a no-op.
--
-- DEPLOY. The app is correct without this (only the settings text lags). Apply on the owner's explicit go, dry run first.
-- ROLLBACK: swap the old and new text of each UPDATE below (nothing else depends on the wording).

UPDATE public.notification_registry
   SET description = 'Reminds a guard that the paper copy of their document is due to be handed in tomorrow. Sent by the daily due-date sweep.'
 WHERE source = 'personal' AND key = 'doc201.hard_copy_due_soon'
   AND description = 'Reminds a guard that the paper copy they promised to hand in is due tomorrow. Sent by the daily promise sweep.';

UPDATE public.notification_registry
   SET description = 'Reminds a guard that the paper copy of their document is due to be handed in today. Sent by the daily due-date sweep.'
 WHERE source = 'personal' AND key = 'doc201.hard_copy_due'
   AND description = 'Reminds a guard that the paper copy they promised to hand in is due today. Sent by the daily promise sweep.';

UPDATE public.notification_registry
   SET description = 'Reminds the accountable supervisor (they hold the original or set its due date) that the hand-over to HR is due tomorrow.'
 WHERE source = 'supervisor' AND key = 'doc201.hard_copy_due_soon'
   AND description = 'Reminds the accountable supervisor (they hold or promised the original) that the hand-over to HR is due tomorrow.';

UPDATE public.notification_registry
   SET label = 'A hard copy is past its due date'
 WHERE source = 'supervisor' AND key = 'doc201.hard_copy_overdue'
   AND label = 'A promised hard copy is overdue';

UPDATE public.notification_registry
   SET description = 'Tells the guard''s assigned and covering supervisors that a guard''s paper copy is past its due date, or the accountable supervisor that their hand-over to HR is past its due date.'
 WHERE source = 'supervisor' AND key = 'doc201.hard_copy_overdue'
   AND description = 'Tells the guard''s assigned and covering supervisors that a guard''s promised paper copy is overdue, or the accountable supervisor that their hand-over to HR is overdue.';

UPDATE public.notification_registry
   SET description = 'Monday 08:00 (PHT): how many hard copies are past their due date, which detachments carry the most and the longest wait. Counts only, no names. Sent by the daily due-date sweep, once per ISO week, and only when something is past its due date.'
 WHERE source = 'admin' AND key = 'doc201.overdue_promises_digest'
   AND description = 'Monday 08:00 (PHT): how many promised paper copies are overdue, which detachments carry the most and the longest wait. Counts only, no names. Sent by the daily promise sweep, once per ISO week, and only when something is overdue.';
