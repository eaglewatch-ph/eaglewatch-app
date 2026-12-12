-- 20260610130000_training_dashboard_settings_notifs.sql

-- (a) Stuck-digest dedup: which day-tiers have already alerted for this enrollment.
alter table public.training_enrollments
  add column if not exists stuck_notified_days int[] not null default '{}';

-- (b) Owner-tunable thresholds (admin-only RLS already on app_settings).
insert into public.app_settings (key, value) values
  ('training.stuck_threshold_days', '7'),    -- no activity for N days ⇒ "stuck" digest + overdue state
  ('training.soft_deadline_days',   '14')    -- assigned longer ago than this & incomplete ⇒ overdue
on conflict (key) do nothing;

-- (c) Notification kinds (registry = source of truth).
insert into public.notification_registry
  (source, key, label, topic, severity, action_required, enabled, channels, mandatory, audience, route_via_registry, added_on)
values
  -- Onboarding completed → HR + training admins (in-app + email).
  ('admin','training.onboarding_completed','Guard completed onboarding training','Onboarding & Training','low',false,true,
    ARRAY['in_app','email']::text[], false,
    '[{"t":"class_admin","c":"human-resources"},{"t":"class_admin","c":"training"}]'::jsonb, true, '2026-06-08'),
  -- Stuck > N days → supervisor (digest) ...
  ('supervisor','training.guard_stuck','Guard stuck in onboarding training','Onboarding & Training','high',true,true,
    ARRAY['in_app']::text[], true,
    '[{"t":"detachment_supervisor"}]'::jsonb, true, '2026-06-08'),
  -- ... and HR/training admins.
  ('admin','training.guard_stuck','Guard stuck in onboarding training','Onboarding & Training','high',true,true,
    ARRAY['in_app','email']::text[], true,
    '[{"t":"class_admin","c":"human-resources"},{"t":"class_admin","c":"training"}]'::jsonb, true, '2026-06-08')
on conflict (source, key) do nothing;
