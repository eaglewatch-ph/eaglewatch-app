-- supabase/migrations/20260621150000_training_recert_pr2.sql
-- LMS Module Re-certification PR2 (Phases 3+4): recert-sweep dedup + notification kind + tunable cap.

-- (a) Per-cycle dedup for the recert sweep. Mirrors training_enrollments.stuck_notified_days.
--     Tiers: 1 = due_soon notice, 2 = overdue notice. A fresh cycle (reopen/retake) gets the
--     default '{}' so it's eligible for a new round of notices.
alter table public.training_module_completions
  add column if not exists refresher_notified_tiers smallint[] not null default '{}';

-- (b) Owner-tunable per-run notification cap (ramps a cadence-shortening blast; admin-only
--     RLS already on app_settings). The due-soon WINDOW stays the shared DUE_SOON_DAYS=14
--     constant in lib/training/recert.ts so the portal badge and the sweep never disagree.
insert into public.app_settings (key, value) values
  ('training.refresher_sweep_max_per_run', '500')
on conflict (key) do nothing;

-- (c) Supervisor-routed "refresher due" notification (registry = source of truth).
--     mandatory:false → optional (user-toggleable); route_via_registry:true → resolvable from
--     the headless cron (service-role audience resolve); in_app only (routine reminder).
insert into public.notification_registry
  (source, key, label, topic, severity, action_required, enabled, channels, mandatory, audience, route_via_registry, added_on)
values
  ('supervisor','training.refresher_due','A guard''s training refresher is due','Onboarding & Training','medium',false,true,
    ARRAY['in_app']::text[], false,
    '[{"t":"detachment_supervisor"}]'::jsonb, true, '2026-06-21')
on conflict (source, key) do nothing;
