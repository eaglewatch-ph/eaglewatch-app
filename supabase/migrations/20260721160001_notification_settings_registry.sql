-- Notification Settings PR1 (2026-07-21). Makes Settings authoritative for the
-- document-expiry digest + geocode-error alert, seeds the personal document
-- copies so they gain an off-switch, and removes 6 declared-but-dead rows.
-- No new tables, no columns → no GRANTs.

insert into public.notification_registry
  (source, key, label, description, topic, severity, action_required, enabled,
   channels, mandatory, audience, route_via_registry, added_on)
values
  -- Admin document-expiry digest — one email/inbox item per run (flood-proof).
  ('admin','document.expiry_digest',
   'Document expiry digest',
   'Once-a-day rollup of employee documents that crossed an expiry reminder tier (60/30/7 days + expired), grouped by detachment. Replaces the old one-email-per-document fan-out.',
   'Deployment','high',true,true,
   ARRAY['in_app','email']::text[], true,
   '[{"t":"owner"},{"t":"department_manager_global"},{"c":"deployment","t":"class_admin"},{"c":"deployment","t":"class_manager"}]'::jsonb,
   false, '2026-07-21'),
  -- Supervisor document-expiry digest — one per detachment with crossings.
  -- route_via_registry=false → legacy resolution (detachment supervisors +
  -- active coverage), same recipients as today.
  ('supervisor','document.expiry_digest',
   'Document expiry digest (your detachment)',
   'Once-a-day rollup of your detachment''s employee documents that crossed an expiry reminder tier. One notification listing the documents.',
   'Deployment','medium',true,true,
   ARRAY['in_app','email']::text[], true,
   '[{"t":"detachment_supervisor"}]'::jsonb,
   false, '2026-07-21'),
  -- Personal document copies — the employee's own in-app notice. in_app only
  -- (no placebo email toggle; wiring personal email is a listed follow-up).
  ('personal','document.expiring',
   'Your document is expiring',
   'Notice to an employee (with an account) that one of their own documents is approaching expiry.',
   'Deployment','medium',false,true,
   ARRAY['in_app']::text[], true,
   '[]'::jsonb, false, '2026-07-21'),
  ('personal','document.expired',
   'Your document has expired',
   'Notice to an employee (with an account) that one of their own documents has expired.',
   'Deployment','high',false,true,
   ARRAY['in_app']::text[], true,
   '[]'::jsonb, false, '2026-07-21'),
  -- Geocode cron write-error alert — now controllable from Settings. Owner +
  -- global department managers (equivalent to today's all-admin pool via
  -- mergeAdminRoles); owner can narrow it in Settings afterward.
  ('admin','detachment.geocode_cron_errors',
   'Geocode auto-retry write errors',
   'Alert when the nightly stale-geocode retry hits database write errors (points at a bad Google API key/billing).',
   'System / Other','high',true,true,
   ARRAY['in_app','email']::text[], true,
   '[{"t":"owner"},{"t":"department_manager_global"}]'::jsonb,
   false, '2026-07-21')
on conflict (source, key) do nothing;

-- Remove 6 declared-but-dead rows (0 call sites, confirmed live 2026-07-21).
-- Code constants that name them (e.g. MANDATORY_KINDS) stay — harmless, and the
-- rows re-seed if those features are ever built.
delete from public.notification_registry where (source, key) in (
  ('admin','dar.empty_pool_blocked'),
  ('supervisor','dar.late_submission'),
  ('supervisor','dar.deadline_missed'),
  ('supervisor','dar.relief_required'),
  ('supervisor','dar.coverage_granted'),
  ('supervisor','crosscheck.response_recorded')
);
