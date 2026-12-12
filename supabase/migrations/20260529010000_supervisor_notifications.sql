-- PR 3, Task 1: supervisor_notifications table.
--
-- PR 2 ships notifySupervisors as a stop-gap that inserts into admin_notifications
-- with payload.target_supervisor_user_ids — but admin_notifications RLS is admin-
-- only-SELECT, so every PR 2 DC reminder has been invisible to its supervisor
-- recipient. This migration creates the proper destination and backfills the void.

CREATE TABLE supervisor_notifications (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  recipient_user_id   uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  kind                text NOT NULL,
  priority            text NOT NULL DEFAULT 'medium'
                        CHECK (priority IN ('critical','high','medium','low')),
  detachment_id       uuid REFERENCES detachments(id) ON DELETE SET NULL,
  title               text NOT NULL,
  body                text NOT NULL,
  payload             jsonb NOT NULL DEFAULT '{}'::jsonb,
  read_at             timestamptz,
  dismissed_at        timestamptz,
  created_at          timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX idx_supervisor_notifications_recipient_unread
  ON supervisor_notifications(recipient_user_id, created_at DESC)
  WHERE read_at IS NULL AND dismissed_at IS NULL;

CREATE INDEX idx_supervisor_notifications_detachment
  ON supervisor_notifications(detachment_id, created_at DESC);

ALTER TABLE supervisor_notifications ENABLE ROW LEVEL SECURITY;

CREATE POLICY supervisor_notifications_select_own
  ON supervisor_notifications FOR SELECT TO authenticated
  USING (recipient_user_id = (SELECT auth.uid()));

CREATE POLICY supervisor_notifications_update_own
  ON supervisor_notifications FOR UPDATE TO authenticated
  USING (recipient_user_id = (SELECT auth.uid()))
  WITH CHECK (recipient_user_id = (SELECT auth.uid()));

CREATE POLICY supervisor_notifications_admin_all
  ON supervisor_notifications FOR ALL TO authenticated
  USING (EXISTS (SELECT 1 FROM profiles WHERE id = (SELECT auth.uid()) AND roles @> ARRAY['admin']));

-- Per CLAUDE.md hard rule: GRANT statements on every new-table migration.
-- Column-level UPDATE so users can only mark read/dismissed, not forge content.
GRANT SELECT, INSERT, DELETE ON supervisor_notifications TO authenticated;
GRANT UPDATE (read_at, dismissed_at) ON supervisor_notifications TO authenticated;
GRANT ALL ON supervisor_notifications TO service_role;

-- Dedup partial unique index — supports the cron's ON CONFLICT DO NOTHING (Task 17)
-- so overlapping sweepers can't duplicate deadline_missed notifications.
CREATE UNIQUE INDEX idx_supervisor_notifs_dar_deadline_dedup
  ON supervisor_notifications(
    recipient_user_id,
    kind,
    (payload->>'detachment_id'),
    (payload->>'work_date')
  )
  WHERE kind = 'dar.deadline_missed';

-- One-shot backfill: materialize a supervisor_notifications row per supervisor
-- per existing admin_notifications row that carried target_supervisor_user_ids.
-- Idempotent: NOT EXISTS guard prevents duplicates if the migration is re-applied
-- (e.g. against a branch DB clone).
-- admin_notifications uses `type` (not `kind`) and has a top-level `detachment_id`
-- column. The PR 2 stop-gap in lib/notifications/supervisor-notify.ts inserts
-- with target_supervisor_user_ids inside payload (verified by reading the file).
INSERT INTO supervisor_notifications (recipient_user_id, kind, priority, detachment_id, title, body, payload, created_at)
SELECT
  uid::uuid                              AS recipient_user_id,
  COALESCE(a.type, 'dar.dc_reminder')    AS kind,
  COALESCE(a.priority, 'medium')         AS priority,
  a.detachment_id                        AS detachment_id,
  a.title,
  a.body,
  a.payload,
  a.created_at
FROM admin_notifications a
CROSS JOIN LATERAL jsonb_array_elements_text(
  COALESCE(a.payload->'target_supervisor_user_ids', '[]'::jsonb)
) AS uid
WHERE jsonb_array_length(COALESCE(a.payload->'target_supervisor_user_ids', '[]'::jsonb)) > 0
  AND NOT EXISTS (
    SELECT 1 FROM supervisor_notifications sn
    WHERE sn.recipient_user_id = uid::uuid
      AND sn.created_at = a.created_at
      AND sn.kind = COALESCE(a.type, 'dar.dc_reminder')
  );
