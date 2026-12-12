-- LMS Module Re-certification — guard-personal refresher-due notification.
-- Registers the PERSONAL sibling of the existing supervisor kind training.refresher_due.
-- Fired by the SAME daily training-recert-sweep cron (lib/training/recert-sweep.ts) via a
-- direct `notifications` insert to the guard's own login(s), so the guard — not only their
-- detachment supervisor — is nudged when a module's refresher is due_soon / overdue.
--
-- mandatory:false → optional (user-toggleable). in_app only (routine reminder). The cron
-- does the `notifications` insert directly (informational registry row only, like the
-- personal training.retro_warning kind in 20260623021807_lms_retro_enforcement_4b.sql), so
-- route_via_registry stays false. audience subject_guard = the affected guard.
insert into public.notification_registry
  (source, key, label, description, topic, severity, action_required, enabled, channels, mandatory, audience, route_via_registry, added_on)
values
  ('personal','training.refresher_due_personal',
   'Your training refresher is due',
   'Sent to a guard when one of their completed modules has a refresher that is due soon or overdue.',
   'Onboarding & Training','low',false,true,
   ARRAY['in_app']::text[], false,
   '[{"t":"subject_guard"}]'::jsonb, false, '2026-07-01')
on conflict (source, key) do nothing;
