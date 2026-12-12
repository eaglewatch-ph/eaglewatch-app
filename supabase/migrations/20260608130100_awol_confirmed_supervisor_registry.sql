-- 20260608130100_awol_confirmed_supervisor_registry.sql
-- PR4b #8: notify the guard's supervisor + SA when an admin CONFIRMS a guard
-- AWOL (post effectively vacated → request a reliever). Fires once from
-- confirmAwolCase via notifySupervisors. route_via_registry=true so recipients
-- resolve through the service-role client. Mirrors supervisor:awol_unverified_flip.
INSERT INTO public.notification_registry
  (source, key, label, description, topic, severity, action_required, enabled,
   channels, mandatory, audience, route_via_registry, added_on)
VALUES
  ('supervisor', 'awol_confirmed',
   'A guard was confirmed AWOL',
   'A guard at your detachment was confirmed AWOL by Deployment. The post is effectively vacated — arrange a reliever / augmentation.',
   'Compliance & Discipline', 'high', true, true,
   ARRAY['in_app']::text[], true,
   '[{"t":"detachment_supervisor"},{"t":"class_admin","c":"deployment"},{"t":"class_manager","c":"deployment"},{"t":"class_admin","c":"discipline"},{"t":"class_manager","c":"discipline"}]'::jsonb,
   true, '2026-06-07')
ON CONFLICT (source, key) DO UPDATE SET
  label = EXCLUDED.label, description = EXCLUDED.description, topic = EXCLUDED.topic,
  severity = EXCLUDED.severity, action_required = EXCLUDED.action_required,
  enabled = EXCLUDED.enabled, channels = EXCLUDED.channels, mandatory = EXCLUDED.mandatory,
  audience = EXCLUDED.audience, route_via_registry = EXCLUDED.route_via_registry;
