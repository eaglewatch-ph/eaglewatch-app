-- Perf (Tier 1): the supervisor notification center lists ALL of a recipient's
-- notifications newest-first (read and unread). The only (recipient_user_id,
-- created_at DESC) index is partial — WHERE read_at IS NULL AND dismissed_at
-- IS NULL — so the full listing seq-scans the table on every poll. Add the
-- unpartialed composite; the partial unread index stays for the badge count.

CREATE INDEX IF NOT EXISTS idx_supervisor_notifications_recipient_created
  ON public.supervisor_notifications (recipient_user_id, created_at DESC);
