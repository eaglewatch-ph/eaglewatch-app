-- 20260629120000_discipline_stalled_nudge_registry.sql
-- Registry kind for the Discipline Cases "Nudge" — an admin nudges the discipline
-- team because an IAS case has had no action recorded for over 2 days (stalled).
-- source=personal → one row per discipline-classified admin (NOT a broadcast).
-- in_app only for PR2 (email is a planned fast-follow). Fired by a direct insert in
-- nudge-actions.ts via resolveAudience, so route_via_registry is irrelevant (false);
-- the registry row supplies metadata + the enabled kill-switch + read-time render.

INSERT INTO public.notification_registry
  (source, key, label, description, topic, severity, action_required, enabled,
   channels, mandatory, audience, route_via_registry, added_on)
VALUES
  ('personal', 'discipline.stalled_case_nudge',
   'Stalled IAS case — action needed',
   'An admin nudged the discipline team because an IAS case has had no action recorded for over 2 days.',
   'Compliance & Discipline', 'high', true, true,
   ARRAY['in_app']::text[], true,
   '[{"t":"class_admin","c":"discipline"},{"t":"class_manager","c":"discipline"}]'::jsonb,
   false, '2026-06-29')
ON CONFLICT (source, key) DO UPDATE SET
  label = EXCLUDED.label, description = EXCLUDED.description, topic = EXCLUDED.topic,
  severity = EXCLUDED.severity, action_required = EXCLUDED.action_required,
  enabled = EXCLUDED.enabled, channels = EXCLUDED.channels, mandatory = EXCLUDED.mandatory,
  audience = EXCLUDED.audience, route_via_registry = EXCLUDED.route_via_registry;
