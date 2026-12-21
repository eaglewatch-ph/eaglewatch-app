-- #265: a failing notification email no longer blocks every newer email.
--
-- BEFORE: the two email sweeps (app/api/cron/process-notification-emails, lib/seven-day/deliver-run.ts sweepSevenDayEmails) read the OLDEST 50 unsent notifications (email_sent_at is null) every run and never stamped a hard send
-- failure, so 50 permanently failing rows were the whole batch for ever and no newer email was sent.
-- NOW: each hard failure counts on its row and parks it. Two columns on public.notifications:
--   email_attempts  smallint not null default 0   unsuccessful sends so far
--   email_retry_at  timestamptz                   null = due now; else not before this time
-- Policy (lib/notifications/email-retry-policy.ts): after unsuccessful attempt 1..4 the next try waits 30 min, 2 h, 6 h, 12 h; the 5th failure gives up (the row stays email_sent_at is null, email_attempts = 5, and is never selected again).
-- The sweeps read `email_attempts < 5 and (email_retry_at is null or email_retry_at <= now())` ordered by email_attempts, created_at, id, limit 50: fresh rows first.
--
-- Protection: nothing to add. A session role (authenticated may UPDATE its own rows to mark them read) is held to read_at only by trg_notifications_guard_user_columns (20261012100100), which compares the WHOLE row as jsonb minus read_at,
-- so the two new columns are protected from the day they exist; only service_role, crons and SECURITY DEFINER functions can write them. supabase/tests/notifications_insert_hardening.test.sql proves it (deny as authenticated, allow as service_role).
-- Grants: table-level, already in place (authenticated SELECT/UPDATE under RLS and the guard, service_role ALL, anon none); a column adds no grant.
-- Index: none added. The only index serving the sweeps is idx_notifications_pending_email (created_at, partial on email_sent_at is null and the two request kinds); the seven_day.% sweep never used an index and the unsent set is a handful of
-- rows (everything not sent is stamped, suppressed rows included), so the extra ordering columns sort a tiny set. A partial index on (email_attempts, created_at) would be one more write per notification for no measured gain.
--
-- ROLLOUT ORDER: apply this migration BEFORE the PR's code is live (the owner's go before the merge, or this file shipped first). Both sweeps select and filter on email_attempts / email_retry_at: on a build that is live while the columns do not exist,
-- every run of both crons errors on the unknown column and no notification email goes out until the columns are there. Adding the columns first is harmless to the old build (it neither reads nor writes them).
--
-- ROLLBACK: alter table public.notifications drop column email_retry_at, drop column email_attempts;  (the sweeps of this PR must be rolled back first: they select the columns.)

-- A DO block so lock_timeout applies when the file is sent statement by statement: the ADD COLUMNs take a brief ACCESS EXCLUSIVE lock on the live table (a constant default is metadata only, no rewrite); waiting longer than 5 s
-- applies nothing (re-apply in a quiet minute). Both statements are idempotent.
DO $cols$
BEGIN
  PERFORM set_config('lock_timeout', '5s', true);
  ALTER TABLE public.notifications ADD COLUMN IF NOT EXISTS email_attempts smallint NOT NULL DEFAULT 0;
  ALTER TABLE public.notifications ADD COLUMN IF NOT EXISTS email_retry_at timestamptz;
END
$cols$;

COMMENT ON COLUMN public.notifications.email_attempts IS
  'How many sends of this notification''s email was refused or errored (a suppressed or skipped send does not count). 5 = given up: the sweeps never select the row again. Written by the email sweeps only (service role).';
COMMENT ON COLUMN public.notifications.email_retry_at IS
  'Not before this time may the email sweeps try this notification again after an unsuccessful send (30 min, 2 h, 6 h, 12 h). NULL = due now.';
