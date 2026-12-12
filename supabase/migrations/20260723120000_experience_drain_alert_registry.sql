-- 20260723120000_experience_drain_alert_registry.sql
-- Registry row for the experience-drain "danger" watchdog cron
-- (app/api/cron/experience-drain-watch). The experience-drain anomaly
-- (lib/dashboard/anomalies/rules/experience-drain.ts) already surfaces on the
-- admin dashboard; this escalates a `danger`-severity read to the admin inbox
-- + email so the owner/HR admins don't have to notice it on the dashboard.
insert into public.notification_registry
  (source, key, label, description, topic, severity, action_required, enabled,
   channels, mandatory, audience, route_via_registry, added_on)
values
  ('admin', 'experience.drain_alert',
   'Experience drain alert',
   'Trailing-30-day net guard experience fell into the danger band.',
   'Manpower & Manhour', 'high', true, true,
   ARRAY['in_app','email']::text[], false,
   '[{"t":"owner"},{"t":"class_admin","c":"hr"},{"t":"class_manager","c":"hr"}]'::jsonb,
   true, '2026-07-23')
on conflict (source, key) do nothing;
