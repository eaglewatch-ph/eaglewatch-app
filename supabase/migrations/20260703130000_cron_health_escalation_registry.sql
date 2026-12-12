-- 20260703130000_cron_health_escalation_registry.sql
-- Item 9 (cron-health PR3): louder follow-up when a cron.health_alert inbox row
-- stays UNACKNOWLEDGED past cron.health.escalation_hours (app_settings, default
-- 6h). Fired by the existing hourly watchdog — no new cron, no new table.
-- Deliberately uses registry-default audience/channels (not the per-cron
-- overrides): escalation means the scoped alert was ignored, so it goes loud.
-- Kill switch = this row's `enabled` flag.
INSERT INTO public.notification_registry
  (source, key, label, description, topic, severity, action_required, enabled,
   channels, mandatory, audience, route_via_registry, added_on)
VALUES
  ('admin', 'cron.health_escalation', 'Cron health escalation',
   'A cron-health alert sat unacknowledged in the admin inbox past the escalation window. The job may still be broken — acknowledge the alert or investigate in Cron Health.',
   'System', 'high', true, true,
   ARRAY['in_app','email']::text[], true,
   '[{"t":"owner"},{"t":"department_manager_global"}]'::jsonb,
   false, '2026-07-03')
ON CONFLICT (source, key) DO UPDATE SET
  label = EXCLUDED.label, description = EXCLUDED.description, topic = EXCLUDED.topic,
  severity = EXCLUDED.severity, action_required = EXCLUDED.action_required,
  channels = EXCLUDED.channels, mandatory = EXCLUDED.mandatory,
  audience = EXCLUDED.audience, route_via_registry = EXCLUDED.route_via_registry;
  -- NB: enabled intentionally NOT overwritten on re-apply — preserves a manual kill.
