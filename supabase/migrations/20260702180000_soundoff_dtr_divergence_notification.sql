-- Weekly sound-off <-> DTR day-off divergence sweep notification.
-- 1 notification_registry kind for the weekly cron (app/api/cron/soundoff-dtr-divergence).
-- No new tables -> no GRANT/RLS needed (inherits notification_registry policies).
-- Apostrophes in text are SQL-escaped as ''.
insert into public.notification_registry
  (source, key, label, description, topic, severity, action_required, enabled,
   channels, mandatory, audience, route_via_registry, added_on)
values
  ('admin','soundoff.dtr_divergence','DTR disagrees with sound-offs',
   'Weekly sweep result: DTR cells whose status disagrees with the guard''s underlying sound-offs (worked shift marked day-off, or day-off marked present).',
   'Manpower & Manhour','high',true,true,array['in_app','email'],false,
   -- Audience is manhour-scoped to match the anomaly rule's classification and
   -- the drill page's gate (/dashboard/admin/manhour/dtr-divergence is behind
   -- requireAdminSection('manhour')): deployment-only admins would get an alert
   -- whose deep-link they can't open. owner + department_manager_global bypass
   -- classification, so they keep access.
   '[{"t":"owner"},{"t":"department_manager_global"},{"t":"class_admin","c":"manhour"},{"t":"class_manager","c":"manhour"}]'::jsonb,
   true,'2026-07-02')
on conflict (source, key) do nothing;
