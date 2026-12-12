-- Turn OFF the email channel for the arrival no-show alert chain, keeping the
-- in-app inbox copy. Owner decision (2026-07-23): the overdue + escalation emails
-- flood staff inboxes and are no longer useful as email; the in-app notification
-- is enough for now. sendArrivalEmails() (lib/deployment-soundoff/notifications.ts)
-- already gates on `channels ∋ 'email'`, so dropping it here suppresses the email
-- while the per-recipient `notifications` row still writes.
--
-- Untouched on purpose:
--   personal:arrival_soundoff_reminder  — the guard-facing nudge (different audience,
--                                          already optional; owner kept email).
--   admin:arrival.escalate_ias          — a disciplinary milestone, not a no-show ping.
update notification_registry
set channels = ARRAY['in_app']::text[]
where source = 'personal'
  and key in (
    'arrival_soundoff_overdue',
    'arrival_soundoff_officer_escalation',
    'arrival_soundoff_manager_escalation'
  );
