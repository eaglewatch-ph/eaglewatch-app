-- 20260520_030300_admin_notifications_payload.sql
-- Add payload jsonb to admin_notifications so DAR-domain notifications can
-- carry structured fields (work_date, dar_url, idof_url, counts). Aligns
-- with the per-user `notifications.payload` shape; drops the text-parse-
-- from-body kludge for the admin inbox deep-link.

ALTER TABLE public.admin_notifications
  ADD COLUMN payload jsonb NOT NULL DEFAULT '{}'::jsonb;
