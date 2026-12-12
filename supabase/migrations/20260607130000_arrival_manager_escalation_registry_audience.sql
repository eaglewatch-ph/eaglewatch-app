-- 20260607130000_arrival_manager_escalation_registry_audience.sql
--
-- Make the manager-tier arrival escalation's recipients editable from the
-- Notification Settings screen by pointing it at a real registry audience and
-- enabling registry routing (was audience=[{"t":"retain"}] → legacy hardcoded
-- resolution in lib/deployment-soundoff/notifications.ts).
--
-- Default audience = deployment-classified admins + deployment managers
-- (everyone who "owns" deployment). Today this resolves to the SAME recipients
-- the legacy path reached (the active deployment-classified admins) — verified
-- live: 5 active deployment admins, 0 inactive, 0 deployment managers — so there
-- is zero change in who is notified right now. What changes:
--   • admins can now add/remove recipients for this alert in Settings;
--   • the resolver (resolveAudience) excludes deactivated accounts
--     (status='active'), so a deployment admin whose account is later disabled
--     stops receiving it (the legacy path did not filter on status).
--
-- The empty-audience floor in lib/notifications/dispatch.ts preserves the
-- deliberate "deployment-only, NO broad-admin-pool fallback" behavior: if the
-- audience ever resolves to zero recipients, it falls back to the legacy
-- deployment-only resolver (which warns + sends nothing) rather than blasting
-- the whole admin pool.
--
-- The officer-tier escalation stays audience=[retain] (broad admin pool —
-- roles @> ['admin'] — which has no clean registry audience target).
--
-- Idempotent UPDATE; replay-safe (runs after the manager row is created by
-- 20260607120000_split_arrival_escalation_kinds.sql).

UPDATE public.notification_registry
   SET audience = '[{"t":"class_admin","c":"deployment"},{"t":"class_manager","c":"deployment"}]'::jsonb,
       route_via_registry = true
 WHERE source = 'personal' AND key = 'arrival_soundoff_manager_escalation';
