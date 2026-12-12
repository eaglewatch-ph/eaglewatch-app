-- Weekly Travel Grades flagged digest — notification-registry row.
-- Audience: deployment class admins only (owner decision 2026-08-18).
-- Editable later from /dashboard/admin/notifications/settings.

insert into public.notification_registry
  (source, key, label, description, topic, severity, action_required, enabled,
   channels, mandatory, audience, route_via_registry, email_digest_cadence, added_on)
values
  ('admin', 'travel.flagged_digest',
   'Travel grades flagged digest',
   'Weekly list of guards newly flagged for a commute claim that disagrees with the routed/estimated travel time by 2+ bands. Fires only when the flagged set gains new guards.',
   'Deployment', 'medium', true, true,
   ARRAY['in_app','email']::text[], false,
   '[{"t":"class_admin","c":"deployment"}]'::jsonb,
   false, 'weekly', '2026-08-18')
on conflict (source, key) do nothing;
