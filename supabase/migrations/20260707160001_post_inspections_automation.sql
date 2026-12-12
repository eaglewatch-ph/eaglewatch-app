-- Post Inspections PR6 (Automation). No new tables:
--   (1) add 'missed_round' to the inspection_findings.kind CHECK constraint;
--   (2) seed 4 notification_registry kinds (admin+supervisor digest, admin
--       serious-finding alert [default OFF], supervisor missed-round nudge);
--   (3) seed the shift-digest idempotency cursor in app_settings.
-- Registry kinds route_via_registry=true so the headless cron resolves
-- recipients via resolveAudience (service-role) — a cron has no auth.uid().

-- (1) Extend the findings kind CHECK to include the new 'missed_round' kind.
ALTER TABLE public.inspection_findings DROP CONSTRAINT IF EXISTS inspection_findings_kind_check;
ALTER TABLE public.inspection_findings ADD CONSTRAINT inspection_findings_kind_check
  CHECK (kind IN ('equipment','visitation','turnover','pattern','distance','custom','missed_round'));

-- (2) Registry kinds.
INSERT INTO public.notification_registry
  (source, key, label, description, topic, severity, action_required, enabled,
   channels, mandatory, audience, route_via_registry, added_on)
VALUES
  -- End-of-shift digest — admin copy (in_app + email).
  ('admin','post_inspections.shift_digest','Post inspections — end-of-shift digest',
   'Summary at each shift close: areas below the inspection target and new findings for the shift.',
   'Post Inspections','medium',true,true,
   ARRAY['in_app','email']::text[],false,
   '[{"t":"owner"},{"t":"department_manager_global"},{"t":"class_admin","c":"deployment"},{"t":"class_manager","c":"deployment"}]'::jsonb,
   true,'2026-07-07'),

  -- End-of-shift digest — supervisor copy (in_app + email; email leg added this PR).
  ('supervisor','post_inspections.shift_digest','Post inspections — end-of-shift digest',
   'Summary at your shift close: areas below target and new findings for the shift you cover.',
   'Post Inspections','medium',true,true,
   ARRAY['in_app','email']::text[],false,
   '[{"t":"detachment_supervisor"}]'::jsonb,
   true,'2026-07-07'),

  -- Immediate serious-finding alert — admin, DEFAULT OFF (opt-in).
  ('admin','post_inspections.serious_finding','Post inspections — serious finding',
   'Immediate alert when a submitted inspection produces a serious finding. Off by default — enable in notification settings.',
   'Post Inspections','high',true,false,
   ARRAY['in_app','email']::text[],false,
   '[{"t":"owner"},{"t":"class_admin","c":"deployment"},{"t":"class_manager","c":"deployment"}]'::jsonb,
   true,'2026-07-07'),

  -- Missed-round nudge — supervisor, in_app, mandatory.
  ('supervisor','post_inspections.missed_round','Post inspections — missed round',
   'You are behind on inspection rounds for your area this shift.',
   'Post Inspections','high',true,true,
   ARRAY['in_app']::text[],true,
   '[{"t":"detachment_supervisor"}]'::jsonb,
   true,'2026-07-07')
ON CONFLICT (source, key) DO NOTHING;

-- (3) Shift-digest idempotency cursor (JSON map "<detId>:<shift>" -> "<lastEffDate>").
INSERT INTO public.app_settings (key, value)
VALUES ('post_inspections.shift_digest_cursor','{}')
ON CONFLICT (key) DO NOTHING;
