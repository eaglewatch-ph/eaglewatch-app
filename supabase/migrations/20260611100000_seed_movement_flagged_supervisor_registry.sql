-- 20260611100000_seed_movement_flagged_supervisor_registry.sql
-- GM Batch D: supervisor-portal copy of the movement-flagged filer notice.
--
-- The personal:movement_flagged row (seeded 20260604182000) lands in the
-- per-user `notifications` table — but the supervisors-portal bell, tab
-- badge, and inbox read ONLY supervisor_notifications, so a filing
-- supervisor never saw the flag (or its reason) in their portal. Mirrors the
-- awol_unverified_flip dual-row precedent.
--
-- route_via_registry = TRUE with audience [{"t":"filer"}]: the filer is a
-- CONTEXTUAL target resolved from ctx.filerUserId (no DB lookup), so the
-- notice goes to exactly the supervisor who filed the movement — not every
-- supervisor of the detachment. Degradation is safe: under the
-- NOTIF_REGISTRY_SUPERVISOR_OFF kill-switch or a missing filerUserId
-- (empty-audience floor), notifySupervisors falls back to its legacy
-- resolution = all detachment supervisors + active coverage, a superset
-- that includes the filer.
INSERT INTO public.notification_registry
  (source, key, label, description, topic, severity, action_required, enabled,
   channels, mandatory, audience, route_via_registry, added_on)
VALUES
  ('supervisor', 'movement_flagged',
   'A movement you filed was flagged',
   'An admin flagged a guard movement you filed and recorded a reason. Review the reason, then correct and refile or coordinate with the deployment office.',
   'Movements', 'high', true, true,
   ARRAY['in_app']::text[], true,
   '[{"t":"filer"}]'::jsonb,
   true, '2026-06-11')
ON CONFLICT (source, key) DO UPDATE SET
  label = EXCLUDED.label, description = EXCLUDED.description, topic = EXCLUDED.topic,
  severity = EXCLUDED.severity, action_required = EXCLUDED.action_required,
  enabled = EXCLUDED.enabled, channels = EXCLUDED.channels, mandatory = EXCLUDED.mandatory,
  audience = EXCLUDED.audience, route_via_registry = EXCLUDED.route_via_registry;
