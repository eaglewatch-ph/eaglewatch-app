-- accessibility_reports rows are submitted by a user immediately after sign-up
-- (middleware enforces a fresh report before /pending). If the auth account is
-- deleted, those reports are orphaned — the row exists but documents an account
-- that's gone. CASCADE deletes them along with the user.
--
-- This also unblocks admin's "× Delete account" on pending profiles. Without
-- it the delete throws "Database error deleting user" because the FK was
-- defined as NO ACTION.

ALTER TABLE public.accessibility_reports
  DROP CONSTRAINT IF EXISTS accessibility_reports_submitted_by_fkey;

ALTER TABLE public.accessibility_reports
  ADD CONSTRAINT accessibility_reports_submitted_by_fkey
  FOREIGN KEY (submitted_by) REFERENCES auth.users(id) ON DELETE CASCADE;
