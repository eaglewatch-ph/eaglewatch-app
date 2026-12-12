-- 20260726160000_experience_drain_recalibrated_registry.sql
-- Registry row for the monthly experience-drain recalibration cron
-- (app/api/cron/experience-drain-recalibrate) actually CHANGING the stored
-- warn/danger thresholds — distinct from experience.drain_alert
-- (20260723120000), which escalates a `danger`-severity READ of the metric
-- itself. This kind fires only when decideRecalNotification
-- (lib/experience/recalibrate.ts) finds a real change vs. what the cron last
-- stored — never on a thin-data refusal, never on a no-op recompute. Purely
-- informational (an automated recalibration succeeded, not an operational
-- danger) — severity 'low', action_required false, same as the precedent
-- cron.health_digest (20260703120000). Audience mirrors drain_alert: owner +
-- HR admins/managers, the people who'd want to know the alert calibration
-- moved even though nothing is currently on fire.
insert into public.notification_registry
  (source, key, label, description, topic, severity, action_required, enabled,
   channels, mandatory, audience, route_via_registry, added_on)
values
  ('admin', 'experience.drain_recalibrated',
   'Experience drain thresholds recalibrated',
   'The monthly auto-recalibration changed the stored experience-drain warn/danger thresholds.',
   'Manpower & Manhour', 'low', false, true,
   ARRAY['in_app','email']::text[], false,
   '[{"t":"owner"},{"t":"class_admin","c":"hr"},{"t":"class_manager","c":"hr"}]'::jsonb,
   true, '2026-07-26')
on conflict (source, key) do nothing;
