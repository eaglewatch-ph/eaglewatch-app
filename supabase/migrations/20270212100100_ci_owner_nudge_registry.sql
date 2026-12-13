-- 20270212100100_ci_owner_nudge_registry.sql
-- Registry kind for the Critical Incidents "Nudge owner": an admin reminds the OWNER of an unresolved incident (assigned_to, else the
-- filer when nobody owns it). source=personal -> one row for that one person, in-app + email. Mandatory: it is an action-required
-- reminder from an admin, like the discipline nudge. Routed like critical_incident.assigned: the caller names the single recipient
-- (the `assignee` audience), so route_via_registry is true and the Settings toggle / audience editor apply.
-- DATA ONLY; lib/notifications/__fixtures__/registry-audience.json mirrors it.

INSERT INTO public.notification_registry
  (source, key, label, description, topic, severity, action_required, enabled,
   channels, mandatory, audience, route_via_registry, added_on)
VALUES
  ('personal', 'critical_incident.nudge',
   'A critical incident needs your attention',
   'An admin reminded you (the owner, or the filer when nobody owns it) about a critical incident that is still unresolved.',
   'Reports & Incidents', 'high', true, true,
   ARRAY['in_app','email']::text[], true,
   '[{"t":"assignee"}]'::jsonb,
   true, '2026-12-13')
ON CONFLICT (source, key) DO NOTHING;
