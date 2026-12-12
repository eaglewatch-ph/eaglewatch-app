-- 20260520_030600_admin_notifications_empty_pool_unique.sql
-- Task 21 code review I2: dedupe race hardening for dar.empty_pool_blocked.
--
-- The app-level dedupe in the DAR page is SELECT-then-INSERT and not atomic.
-- Two concurrent admin tabs hitting the same (detachment, date) both see no
-- existing row and both insert — resulting in duplicate notifications.
-- Partial UNIQUE index serializes the second INSERT into a 23505 unique-violation,
-- which notifyAdmins's existing console.error path swallows cleanly.
-- Partial (WHERE type = ...) keeps the constraint scoped — other notification
-- kinds remain unconstrained.

CREATE UNIQUE INDEX IF NOT EXISTS admin_notifications_empty_pool_dedupe_idx
  ON public.admin_notifications (detachment_id, (payload->>'work_date'))
  WHERE type = 'dar.empty_pool_blocked';
