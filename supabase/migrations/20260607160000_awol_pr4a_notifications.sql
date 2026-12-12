-- 20260607160000_awol_pr4a_notifications.sql
-- AWOL Notices PR4a: notifications + Resolved page support.
--
-- (1) awol_batches.ready_notified_at — gates the "batch ready for approval"
--     notification so re-running Generate (idempotent) doesn't re-spam admins.
-- (2) Four admin-source notification_registry kinds (dotted-namespace admin
--     pattern, like dar.* / manhour.* / arrival.*). Fired via notifyAdmins:
--       awol.candidate_surfaced — daily sweep surfaced new candidate(s)
--       awol.batch_ready        — weekly batch generated, awaiting approval
--       awol.batch_approved     — weekly batch approved (ready for transmittal)
--       awol.guard_permanent    — guard reached 4th notice → AWOL Permanent
--     Audience = deployment admins/managers + dept-manager + owner. In-app is a
--     broadcast to all admins (admin_notifications has no per-row targeting);
--     the audience only scopes EMAIL recipients, which stay dormant until
--     EMAIL_NOTIFICATIONS_ENABLED is turned on. route_via_registry is set true
--     for parity with the other admin rows (notifyAdmins doesn't read it; it is
--     read by resolveDispatch on the supervisor/guard-request path).

ALTER TABLE public.awol_batches
  ADD COLUMN IF NOT EXISTS ready_notified_at timestamptz;

INSERT INTO public.notification_registry
  (source, key, label, description, topic, severity, action_required, enabled,
   channels, mandatory, audience, route_via_registry, added_on)
VALUES
  ('admin', 'awol.candidate_surfaced',
   'New AWOL candidate(s) detected',
   'The daily AWOL sweep surfaced one or more new candidates. Review and confirm in AWOL Notices → Review.',
   'Compliance & Discipline', 'medium', true, true,
   ARRAY['in_app','email']::text[], true,
   '[{"t":"class_admin","c":"deployment"},{"t":"class_manager","c":"deployment"},{"t":"department_manager_global"},{"t":"owner"}]'::jsonb,
   true, '2026-06-07'),
  ('admin', 'awol.batch_ready',
   'Weekly AWOL batch ready for approval',
   'A weekly AWOL notice batch has its letters generated and is awaiting Deployment Manager approval before the mailing deadline.',
   'Compliance & Discipline', 'high', true, true,
   ARRAY['in_app','email']::text[], true,
   '[{"t":"class_admin","c":"deployment"},{"t":"class_manager","c":"deployment"},{"t":"department_manager_global"},{"t":"owner"}]'::jsonb,
   true, '2026-06-07'),
  ('admin', 'awol.batch_approved',
   'Weekly AWOL batch approved',
   'A weekly AWOL notice batch was approved and is ready for the post-office transmittal / printing.',
   'Compliance & Discipline', 'low', false, true,
   ARRAY['in_app','email']::text[], true,
   '[{"t":"class_admin","c":"deployment"},{"t":"class_manager","c":"deployment"},{"t":"department_manager_global"},{"t":"owner"}]'::jsonb,
   true, '2026-06-07'),
  ('admin', 'awol.guard_permanent',
   'Guard advanced to AWOL Permanent',
   'A guard reached the 4th notice and was advanced to AWOL Permanent. The case is closed — view it in AWOL Notices → Resolved.',
   'Compliance & Discipline', 'high', false, true,
   ARRAY['in_app','email']::text[], true,
   '[{"t":"class_admin","c":"deployment"},{"t":"class_manager","c":"deployment"},{"t":"department_manager_global"},{"t":"owner"}]'::jsonb,
   true, '2026-06-07')
ON CONFLICT (source, key) DO UPDATE SET
  label = EXCLUDED.label, description = EXCLUDED.description, topic = EXCLUDED.topic,
  severity = EXCLUDED.severity, action_required = EXCLUDED.action_required,
  enabled = EXCLUDED.enabled, channels = EXCLUDED.channels, mandatory = EXCLUDED.mandatory,
  audience = EXCLUDED.audience, route_via_registry = EXCLUDED.route_via_registry;
