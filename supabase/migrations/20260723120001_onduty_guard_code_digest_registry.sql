-- Admin notification kind for the daily on-duty-missing-guard-code digest.
-- Fired by notifyAdmins() inside app/api/cron/onduty-guard-code-digest/route.ts
-- ONLY when a NEW on-/borrowed-duty guard appears with a blank guard_code (the
-- cursor lives in app_settings, seeded below). guard_code keys every attendance
-- record, so a deployed guard without one silently loses manhours until fixed.
-- route_via_registry:true — notifyAdmins resolves the audience straight from the
-- registry `audience` JSON (owner + global department managers + deployment
-- admins). channels include email so the cron's email-channel gate passes and
-- the nudge actually reaches an inbox (the actual send is still gated by
-- EMAIL_NOTIFICATIONS_ENABLED inside notifyAdmins). Does NOT touch the
-- guard-requests NOTIFICATION_KINDS/recipientsForEvent matrix (precedent:
-- manhour.idof_hours_drift_digest, detachment.data_completeness_digest).
insert into public.notification_registry
  (source, key, label, description, topic, severity, action_required, enabled,
   channels, mandatory, audience, route_via_registry, added_on)
values
  ('admin','deployment.onduty_missing_guard_code_digest','On-duty guards without a guard code',
   'Fires when a guard appears on duty (or borrowed) with no guard code. The code keys biometrics, sound-offs, DTR and payroll, so their manhours do not count until it is filled in.',
   'Deployment','high',true,true,array['in_app','email'],false,
   '[{"t":"owner"},{"t":"department_manager_global"},{"t":"class_admin","c":"deployment"}]'::jsonb,
   true,'2026-07-23')
on conflict (source, key) do nothing;

-- Digest cursor: sorted set of currently-flagged employee ids. Empty = never run
-- yet (first run treats every current blank-code guard as newly appeared).
insert into public.app_settings (key, value)
  values ('deployment.onduty_guard_code_digest.last_fingerprint','')
on conflict (key) do nothing;
