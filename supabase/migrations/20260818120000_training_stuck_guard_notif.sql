-- LMS "you have training waiting" — guard-personal notification.
-- Registers the PERSONAL sibling of the existing supervisor/admin kind
-- training.guard_stuck. Fired by the SAME daily training-stuck-sweep cron
-- (lib/training/stuck-sweep.ts) via a direct `notifications` insert to the person's own
-- login(s), with an email fallback for those who have no login but do have an address.
--
-- Why it exists: training.guard_stuck notifies the guard's SUPERVISORS and HR admins —
-- i.e. other people. Nobody ever told the person who actually owes the training. That is
-- the 2026-08-17 activation gap: of the 203 employees targeted by the EWI Supervisor
-- track, 81 had an app account and 60 of those had no enrollment at all because they had
-- never opened "My Training" — a track had been assigned to them and there was no channel
-- that would ever say so.
--
-- Copy lives in lib/notifications/render-personal.ts (in-app) and
-- lib/training/stuck-guard-email.ts (email); keep the two in sync. Both have a
-- never-started variant that INTRODUCES the track, because for a newly-targeted
-- curriculum "you have stalled" would be the wrong thing to say to someone who was
-- never told about it.
--
-- mandatory:false → optional (user-toggleable), matching training.refresher_due_personal.
-- The SUPERVISOR sibling stays mandatory: an admin must not be able to mute the chase-up
-- for somebody else's training. Channels in_app + email; the email leg is a FALLBACK for
-- people with no login. route_via_registry stays false — the producer does its own
-- insert, so this row is the informational/kill-switch record (getNotificationMeta +
-- resolveDispatch still read it, so disabling the kind here silences both legs).
insert into public.notification_registry
  (source, key, label, description, topic, severity, action_required, enabled, channels, mandatory, audience, route_via_registry, added_on)
values
  ('personal','training.guard_stuck_personal',
   'You have training waiting',
   'Sent to the employee themselves when an enrollment has had no activity past the stuck threshold — including a newly assigned track they have never opened. The supervisor/HR sibling is training.guard_stuck.',
   'Onboarding & Training','medium',true,true,
   ARRAY['in_app','email']::text[], false,
   '[{"t":"subject_guard"}]'::jsonb, false, '2026-08-18')
on conflict (source, key) do nothing;
