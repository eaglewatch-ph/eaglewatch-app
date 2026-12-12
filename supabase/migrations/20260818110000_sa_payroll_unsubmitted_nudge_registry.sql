-- 20260818110000_sa_payroll_unsubmitted_nudge_registry.sql
-- Registry row for the "you still owe a payroll DMC" reminder to the SA
-- (lib/sa-payroll/unsubmitted-nudge.ts).
--
-- ONE row serves BOTH senders — the admin queue's per-row Nudge button and the
-- weekly digest cron (app/api/cron/sa-payroll-unsubmitted-digest) — because they
-- send the same message about the same obligation, differing only in how many
-- periods are listed. Splitting them into two keys would give the owner two
-- switches for one thing and let a "disabled" state leak through the other.
--
-- Mirrors the sibling personal SA-payroll kind sa_payroll.open_duty_nudge:
-- subject_guard audience, mandatory=false (so an SA can opt out of the email
-- while the in-app card still lands), in_app + email channels.
insert into public.notification_registry
  (source, key, label, description, topic, severity, action_required, enabled,
   channels, mandatory, audience, route_via_registry, added_on)
values
  ('personal', 'sa_payroll.unsubmitted_nudge',
   'Payroll DMC not submitted',
   'Reminds a Security Assistant about payroll periods that have ended with no submitted Weekly Accomplishment DMC. Sent by the weekly digest cron and by the Nudge button on the SA Payroll Approval queue; at most once per SA per day.',
   'Arrival / Sound-off', 'medium', true, true,
   ARRAY['in_app','email']::text[], false,
   '[{"t":"subject_guard"}]'::jsonb,
   true, '2026-08-18')
on conflict (source, key) do nothing;
