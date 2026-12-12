-- 20260701120100_discipline_escalation_registry.sql
-- PR3b: registry kind for the auto-escalation of a stalled IAS case to the
-- department manager (the case was auto-nudged and still has no action past the
-- escalation window). source=personal → one row per recipient, rendered at read
-- time by renderPersonalNotif. Fired by a direct notifications insert in the cron
-- via resolveAudience, so route_via_registry is irrelevant (false); the registry
-- row supplies metadata + the enabled kill-switch + the email channel.

INSERT INTO public.notification_registry
  (source, key, label, description, topic, severity, action_required, enabled,
   channels, mandatory, audience, route_via_registry, added_on)
VALUES
  ('personal', 'discipline.stalled_case_escalation',
   'Stalled IAS case escalated',
   'An IAS case was auto-nudged and still has no action recorded past the escalation window; escalated to the department manager.',
   'Compliance & Discipline', 'critical', true, true,
   ARRAY['in_app','email']::text[], true,
   '[{"t":"class_manager","c":"discipline"},{"t":"department_manager_global"}]'::jsonb,
   false, '2026-07-01')
ON CONFLICT (source, key) DO UPDATE SET
  label = EXCLUDED.label, description = EXCLUDED.description, topic = EXCLUDED.topic,
  severity = EXCLUDED.severity, action_required = EXCLUDED.action_required,
  enabled = EXCLUDED.enabled, channels = EXCLUDED.channels, mandatory = EXCLUDED.mandatory,
  audience = EXCLUDED.audience, route_via_registry = EXCLUDED.route_via_registry;
