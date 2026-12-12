-- 20260606210500_seed_awol_unverified_flip_registry.sql
-- Seed notification_registry meta for the AWOL (Unverified) auto-flip kind so
-- the Notification Center inbox renders it as a first-class, action-required
-- notice (severity/label/topic) instead of the metaOrDefault fallback.
--
-- TWO rows, mirroring the two recipients:
--   supervisor:awol_unverified_flip — the detachment supervisor(s) + deployment/
--     discipline admins. The reliable backbone (notifySupervisors).
--   personal:awol_unverified_flip   — the guard's own "you're now AWOL" notice.
--
-- route_via_registry:
--   supervisor row = TRUE. The sweep runs from a cron with NO user session, so
--     notifySupervisors' LEGACY path (which resolves supervisors via the
--     session/anon client) would read 0 rows against the {authenticated}-gated
--     detachment_supervisors / dar_supervisor_coverage tables and silently fall
--     to the [no supervisors] admin fallback. Routing via the registry resolves
--     recipients through resolveAudience() — which uses the SERVICE-ROLE client
--     — so supervisors are reached headless. A genuinely supervisor-less
--     detachment still resolves to 0 → resolveDispatch falls back to legacy →
--     the [no supervisors] admin floor. The insert (supervisor_notifications)
--     also uses the admin client.
--   personal row = FALSE at seed time. UPDATE (Notification Settings PR2): the
--     guard notice's in-app leg now calls resolveDispatch before inserting (see
--     lib/movements/awol-notify.ts), so this row's enabled/channels/route_via_registry
--     are no longer cosmetic — a future flip of route_via_registry to TRUE (with
--     audience [{"t":"subject_guard"}], already seeded above) will route the
--     in-app leg through the registry-resolved recipient list.
INSERT INTO public.notification_registry
  (source, key, label, description, topic, severity, action_required, enabled,
   channels, mandatory, audience, route_via_registry, added_on)
VALUES
  ('supervisor', 'awol_unverified_flip',
   'A guard was auto-flipped to AWOL (Unverified)',
   'A guard''s acknowledged leave lapsed past its expected return with no return filed — auto-flipped to AWOL (Unverified). Confirm AWOL or file Back-to-Duty.',
   'Compliance & Discipline', 'high', true, true,
   ARRAY['in_app']::text[], true,
   '[{"t":"detachment_supervisor"},{"t":"class_admin","c":"deployment"},{"t":"class_manager","c":"deployment"},{"t":"class_admin","c":"discipline"},{"t":"class_manager","c":"discipline"}]'::jsonb,
   true, '2026-06-06'),
  ('personal', 'awol_unverified_flip',
   'You are now AWOL (Unverified)',
   'Your leave lapsed with no return/update on file. File your 3rd-day update and contact your supervisor / deployment officer.',
   'Compliance & Discipline', 'high', true, true,
   ARRAY['in_app','email']::text[], true,
   '[{"t":"subject_guard"}]'::jsonb,
   false, '2026-06-06')
ON CONFLICT (source, key) DO UPDATE SET
  label = EXCLUDED.label, description = EXCLUDED.description, topic = EXCLUDED.topic,
  severity = EXCLUDED.severity, action_required = EXCLUDED.action_required,
  enabled = EXCLUDED.enabled, channels = EXCLUDED.channels, mandatory = EXCLUDED.mandatory,
  audience = EXCLUDED.audience, route_via_registry = EXCLUDED.route_via_registry;
