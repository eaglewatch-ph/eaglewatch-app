-- 20261014140100_sa_payroll_correction_notification_registry.sql
-- Registry rows for the SA correction request flow (PR 4b). DATA ONLY.
--
-- sa_payroll.correction_requested (admin): an SA asked for a sound-off fix; sent by
-- the SA's Request action through notifyAdmins. The in-app admin notification is a
-- broadcast to the admin bell; this audience scopes the EMAIL leg and is
-- owner-tunable in Notification Settings. Same audience as sa_payroll.period_digest.
-- sa_payroll.correction_decided (personal): the reviewer approved or declined the
-- request; sent to the SA's login(s) (subject_guard) with the reviewer's note.
-- WHY SEEDED: the registry fails open (a missing kind reads as enabled, in-app only,
-- legacy routing, empty audience; lib/notifications/registry-types.ts metaOrDefault),
-- so an unseeded kind would still deliver in-app but with no owner switch. Applying
-- this before or after the code is therefore harmless; before is the intended order.
-- Both are meant to be ON; in-app + email, mandatory=false so a person can mute.
insert into public.notification_registry
  (source, key, label, description, topic, severity, action_required, enabled,
   channels, mandatory, audience, route_via_registry, added_on)
values
  ('admin', 'sa_payroll.correction_requested', 'SA correction requested',
   'A Security Assistant asked a reviewer to fix an open duty (add the missing End or Start, correct a time, mark a day off or trash a duplicate). Review it on SA Payroll → Corrections.',
   'Manpower & Manhour', 'medium', true, true,
   array['in_app','email']::text[], false,
   '[{"t":"owner"},{"t":"department_manager_global"},{"t":"class_admin","c":"manhour"},{"t":"class_manager","c":"manhour"}]'::jsonb,
   true, '2026-10-14'),
  ('personal', 'sa_payroll.correction_decided', 'Payroll correction decided',
   'Tells a Security Assistant that their request to fix a sound-off was approved or not approved, with the reviewer''s note. Sent when a reviewer decides the request on SA Payroll → Corrections.',
   'Arrival / Sound-off', 'medium', false, true,
   array['in_app','email']::text[], false,
   '[{"t":"subject_guard"}]'::jsonb,
   true, '2026-10-14')
on conflict (source, key) do nothing;
