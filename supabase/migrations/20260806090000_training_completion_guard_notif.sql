-- LMS onboarding-completed — guard-personal notification.
-- Registers the PERSONAL sibling of the existing admin kind training.onboarding_completed.
-- Fired by lib/training/completion.ts:recomputeAndFlipEnrollment when the guard's DEFAULT
-- curriculum flips to complete, via a direct `notifications` insert to the guard's own
-- login(s) — so the guard hears "you're done" from the app instead of only noticing the
-- progress bar hit 100%. Login-less guards with an address on file get an email fallback.
--
-- Why it exists now: guards can no longer view or print their own training certificate (the
-- /dashboard/training/certificate route is admin-gated), so this notice carries the
-- "certificate is issued by the office — ask HR for a copy" line. Copy lives in
-- lib/notifications/render-personal.ts (in-app) and lib/training/completion-guard-email.ts
-- (email); keep the two in sync.
--
-- mandatory:false → optional (user-toggleable). Channels in_app + email: the email leg is a
-- FALLBACK for guards with no login, matching training.refresher_due_personal after
-- 20260701150500. route_via_registry stays false — the producer does its own insert, so this
-- row is the informational/kill-switch record (getNotificationMeta + resolveDispatch still
-- read it, so disabling the kind here silences both legs).
insert into public.notification_registry
  (source, key, label, description, topic, severity, action_required, enabled, channels, mandatory, audience, route_via_registry, added_on)
values
  ('personal','training.onboarding_completed_personal',
   'You completed your onboarding training',
   'Sent to a guard when they finish every required module of the default onboarding curriculum. Includes the note that certificates are issued by the office.',
   'Onboarding & Training','low',false,true,
   ARRAY['in_app','email']::text[], false,
   '[{"t":"subject_guard"}]'::jsonb, false, '2026-08-06')
on conflict (source, key) do nothing;
