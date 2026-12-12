-- AWOL PR7: weekly-batch behind-schedule reminder.
-- 1. notification_registry kind — fires from the configured start day (default
--    Wednesday) through Friday while guards are due a notice this week and the
--    weekly batch is not approved. Audience mirrors awol.batch_ready.
-- 2. app_settings seeds: feature toggle, window start day (3 = Wednesday),
--    daily dedup cursor.
-- No new tables — no GRANT statements required.

INSERT INTO public.notification_registry
  (source, key, label, description, topic, severity, action_required, enabled,
   channels, mandatory, audience, route_via_registry, added_on)
VALUES
  ('admin', 'awol.batch_reminder',
   'Weekly AWOL batch behind schedule',
   'Reminds deployment admins from the configured start day (default Wednesday) through Friday while guards are due an AWOL notice this week and the weekly batch has not been approved. Escalates as the Friday mailing deadline approaches.',
   'Compliance & Discipline', 'high', true, true,
   ARRAY['in_app','email']::text[], true,
   '[{"t":"class_admin","c":"deployment"},{"t":"class_manager","c":"deployment"},{"t":"department_manager_global"},{"t":"owner"}]'::jsonb,
   true, '2026-07-04')
ON CONFLICT (source, key) DO UPDATE SET
  label = EXCLUDED.label,
  description = EXCLUDED.description,
  topic = EXCLUDED.topic,
  severity = EXCLUDED.severity,
  action_required = EXCLUDED.action_required,
  -- enabled deliberately NOT updated: preserve an owner opt-out on re-apply
  channels = EXCLUDED.channels,
  mandatory = EXCLUDED.mandatory,
  audience = EXCLUDED.audience,
  route_via_registry = EXCLUDED.route_via_registry;

INSERT INTO public.app_settings (key, value) VALUES
  ('awol.batch_reminder.enabled', 'true'),
  ('awol.batch_reminder.start_day', '3'),
  ('awol.batch_reminder.last_nudged_on', '')
ON CONFLICT (key) DO NOTHING;
