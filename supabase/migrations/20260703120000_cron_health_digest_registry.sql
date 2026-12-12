-- 20260703120000_cron_health_digest_registry.sql
-- Weekly ALWAYS-FIRE cron-health digest kind (PR2 item 6). Registry-driven
-- admin kind (precedent: manhour.idof_hours_drift_digest) — no new table, no
-- fingerprint cursor (the digest is deliberately not change-gated: the green
-- light itself is the signal). Audience mirrors cron.health_alert
-- (20260701100000): owner + all department managers.
insert into public.notification_registry
  (source, key, label, description, topic, severity, action_required, enabled,
   channels, mandatory, audience, route_via_registry, added_on)
values
  ('admin','cron.health_digest','Cron health weekly digest',
   'Every Monday: how many monitored jobs are healthy, plus a needs-attention list. Always sends — if it stops arriving, the cron layer itself is down.',
   'System','low',false,true,array['in_app','email'],false,
   '[{"t":"owner"},{"t":"department_manager_global"}]'::jsonb,
   true,'2026-07-03')
on conflict (source, key) do nothing;
