-- Notification kind for the dmc-drift-sweep cron. In-app ON, email OFF by
-- default: the owner turns email on from the notification settings page once
-- they've seen the in-app volume, which for now is one chart.
INSERT INTO notification_registry (
  source, key, label, description, topic, severity, action_required,
  enabled, channels, mandatory, audience, route_via_registry, added_on
) VALUES (
  'admin', 'manhour.dmc_snapshot_drift',
  'Signed DMC no longer matches the DTR',
  'A Detachment Manhour Chart the client already countersigned no longer matches the timekeeping behind it. The signature vouches for numbers the database has since changed, so each one needs a decision: re-issue the chart, or accept the difference.',
  -- Existing topic vocabulary, NOT a new one: the settings page groups by this
  -- string, so a bespoke "Manhour & DMC" would strand this kind in its own group.
  'Manpower & Manhour', 'high', true,
  true, ARRAY['in_app']::text[], false,
  '[{"t":"owner"},{"t":"department_manager_global"},{"t":"class_admin","c":"manhour"}]'::jsonb,
  -- route_via_registry = true: the audience above IS how notifyAdmins resolves
  -- recipients for this kind (the cron passes no audienceOverride). Declaring it
  -- also opts the row into the notification-misconfig anomaly rule, which flags a
  -- route_via_registry row whose audience has been emptied.
  true, '2026-08-28'
)
ON CONFLICT (source, key) DO NOTHING;

-- Self-heal the flag if an earlier apply of this migration seeded it as false.
-- No-op on a fresh replay (the INSERT above already set it), so this needs no
-- replay guard: it asserts nothing about row counts.
UPDATE notification_registry
   SET route_via_registry = true
 WHERE source = 'admin'
   AND key = 'manhour.dmc_snapshot_drift'
   AND route_via_registry IS DISTINCT FROM true;
