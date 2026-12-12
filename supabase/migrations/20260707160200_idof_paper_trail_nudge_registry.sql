-- PR3 deliverable 3: weekly IDOF paper-trail nudge. Admin digest of app-created
-- IDOF entries ≥7 days old still missing reported_by / received_by / accounting
-- confirmation. Fired by the Vercel cron /api/cron/idof-paper-trail-nudge, gated
-- on this registry row (enabled + email channel). No new tables.
insert into public.notification_registry
  (source, key, label, description, topic, severity, action_required, enabled,
   channels, mandatory, audience, route_via_registry, added_on)
values
  ('admin', 'idof.paper_trail_nudge', 'IDOF paper-trail nudge',
   'Weekly digest of IDOF entries older than a week still missing their paper trail (reported by / received by / accounting confirmation).',
   'Deployment', 'low', true, true, array['in_app','email'], false,
   '[{"t":"owner"},{"t":"department_manager_global"},{"t":"class_admin","c":"clients"},{"t":"class_manager","c":"clients"}]'::jsonb,
   true, '2026-07-07')
on conflict (source, key) do nothing;
