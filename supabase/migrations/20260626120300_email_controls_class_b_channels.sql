-- Email Notification Controls PR2 — honest wiring.
-- Append 'email' to channels for the Class-B kinds that already email today
-- (gated only on EMAIL_NOTIFICATIONS_ENABLED). Paired atomically with
-- getNotificationMeta() email guards added to each sender in the same PR so the
-- panel's Email switch becomes honest. Idempotent: only appends where absent.
-- awol_unverified_flip already has 'email' in channels — intentionally excluded.
update notification_registry
set channels = array_append(channels, 'email'),
    updated_at = now()
where source = 'personal'
  and key in (
    'arrival_soundoff_overdue',
    'arrival_soundoff_reminder',
    'arrival_soundoff_officer_escalation',
    'arrival_soundoff_manager_escalation',
    'movement_acknowledged',
    'movement_flagged',
    'movement_approved_back_to_duty',
    'movement_back_to_duty',
    'request_materialized',
    'request_auto_returned'
  )
  and not ('email' = any(channels));
