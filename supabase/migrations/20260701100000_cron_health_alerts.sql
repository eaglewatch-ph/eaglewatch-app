-- 20260701100000_cron_health_alerts.sql
-- Cron Health Alerts: the active-alert notification kind + DDO threshold seeds.
-- No new table — dedup state + run-outcome live in app_settings; the alert is a
-- single notification_registry row. notifyAdmins self-gates on `enabled`
-- (the master kill-switch) and emails the `audience` service-role (works headless).

-- 1) The alert kind. resource_type='cron' on the fired notification deep-links to
--    /dashboard/admin/cron-health (existing inbox-href routing). Audience = owner
--    (super_admin) + all department managers.
INSERT INTO public.notification_registry
  (source, key, label, description, topic, severity, action_required, enabled,
   channels, mandatory, audience, route_via_registry, added_on)
VALUES
  ('admin', 'cron.health_alert',
   'Cron health alert',
   'A scheduled job has stalled (no recent run) or its runs keep failing. Open Cron Health to investigate.',
   'System', 'high', true, true,
   ARRAY['in_app','email']::text[], true,
   '[{"t":"owner"},{"t":"department_manager_global"}]'::jsonb,
   false, '2026-06-30')
ON CONFLICT (source, key) DO UPDATE SET
  label = EXCLUDED.label, description = EXCLUDED.description, topic = EXCLUDED.topic,
  severity = EXCLUDED.severity, action_required = EXCLUDED.action_required,
  channels = EXCLUDED.channels, mandatory = EXCLUDED.mandatory,
  audience = EXCLUDED.audience, route_via_registry = EXCLUDED.route_via_registry;
  -- NB: enabled intentionally NOT overwritten on re-apply — preserves a manual kill.

-- 2) DDO threshold defaults. DO NOTHING so re-apply never clobbers a tuned value.
INSERT INTO public.app_settings (key, value)
VALUES
  ('cron.health.ddo-automation.stale_hours', '30'),
  ('cron.health.ddo-automation.fail_streak', '2')
ON CONFLICT (key) DO NOTHING;
