-- supabase/migrations/20260518101100_notifications_email_tracking.sql
--
-- Track which notifications have had their email channel fired. Two
-- write paths today:
--
--   1. fanOutNotifications (JS) — fires Resend inline post-insert and
--      stamps email_sent_at on success. The cron processor below skips
--      rows it already handled.
--   2. cron_materialize_due_requests (SQL) — inserts notifications
--      with email_sent_at = NULL. A separate Vercel-Cron-triggered
--      route processes the backlog every 15 min so guards still get
--      "your VL starts today" emails for cron-materialized rows.
--
-- Partial index keeps the worker's "find pending" query O(pending_rows)
-- regardless of inbox size — without it the periodic worker would scan
-- the full notifications table every 15 minutes.

ALTER TABLE public.notifications
  ADD COLUMN IF NOT EXISTS email_sent_at timestamptz;

CREATE INDEX IF NOT EXISTS idx_notifications_pending_email
  ON public.notifications (created_at)
  WHERE email_sent_at IS NULL
    AND kind IN ('request_materialized', 'request_auto_returned');

COMMENT ON COLUMN public.notifications.email_sent_at IS
  'When the email channel was fired for this notification. NULL means the email path has not run yet (either fanOutNotifications has not stamped it, or the cron-triggered worker has not picked it up).';
