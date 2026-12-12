-- Guard Fatigue notifications — state table + two registry kinds.
--
-- The Guard Fatigue alarm (14+ consecutive duty days) has existed as a
-- dashboard anomaly card since PR #857/#863, but nothing has ever *pushed* it:
-- somebody has to open the dashboard to learn a guard is on day 21. This adds
-- the two notification kinds that push it, plus the dedup ledger they need.
--
-- Why a ledger at all: fatigue is a STANDING CONDITION, not an event. A guard
-- at 14 days today is at 15 tomorrow and 16 the day after. A naive daily sweep
-- would re-alert the same seven guards every morning until somebody gave them
-- a rest day, which is precisely the shape of alert nobody reads by week two.
-- guard_fatigue_alerts remembers, per *streak episode*, the highest streak we
-- have already alerted at, so the daily cron fires once on crossing and then
-- only on escalation (see FATIGUE_REALERT_EVERY in lib/fatigue/fatigue-rules.ts).
--
-- The episode key is (guard_id, streak_start_date), NOT (guard_id, date).
-- streak_start_date is derived as latest_work_date - (streak - 1), so it is
-- stable while a streak grows and changes the moment the guard actually rests
-- — which is exactly when a fresh episode should be allowed to alert again.

-- ---------------------------------------------------------------------------
-- 1. The dedup ledger
-- ---------------------------------------------------------------------------
create table if not exists public.guard_fatigue_alerts (
  guard_id          uuid not null references public.employees(id) on delete cascade,
  streak_start_date date not null,
  detachment_id     uuid references public.detachments(id) on delete set null,
  -- Highest consecutive-day count this episode has already been alerted at.
  -- The cron re-alerts only once the streak reaches this + FATIGUE_REALERT_EVERY.
  alerted_at_streak int not null,
  first_alerted_at  timestamptz not null default now(),
  last_alerted_at   timestamptz not null default now(),
  primary key (guard_id, streak_start_date)
);

comment on table public.guard_fatigue_alerts is
  'Dedup ledger for the Guard Fatigue admin alert. One row per guard per streak episode; alerted_at_streak is the highest day-count already alerted, so a standing streak escalates instead of re-firing daily.';
comment on column public.guard_fatigue_alerts.streak_start_date is
  'Episode key — latest_work_date - (current_duty_streak - 1). Stable as the streak grows; a real rest day starts a new episode and re-arms the alert.';

create index if not exists guard_fatigue_alerts_last_alerted_idx
  on public.guard_fatigue_alerts (last_alerted_at desc);

alter table public.guard_fatigue_alerts enable row level security;

-- Read-only for admins (the cron writes as service_role). Mirrors the
-- admin_notifications select idiom.
drop policy if exists guard_fatigue_alerts_admin_read on public.guard_fatigue_alerts;
create policy guard_fatigue_alerts_admin_read on public.guard_fatigue_alerts
  for select to authenticated
  using (
    (select public.is_active_user())
    and (select profiles.roles from public.profiles where profiles.id = (select auth.uid()))
        @> array['admin'::text]
  );

-- Post-2026-10-30 Supabase no longer auto-exposes new public tables.
grant select on public.guard_fatigue_alerts to authenticated;
grant all    on public.guard_fatigue_alerts to service_role;

-- ---------------------------------------------------------------------------
-- 2. Registry kinds
-- ---------------------------------------------------------------------------
-- Both are seeded route_via_registry = TRUE. For a net-new kind there is no
-- legacy recipient set to reach parity with first (the PR2 playbook's reason to
-- start false), and the supervisor kind is fired by a headless cron — where
-- legacy resolution runs as `authenticated` with no session and resolves to
-- zero supervisors. Registry routing resolves via service-role instead, which
-- is the only path that works from a cron.
insert into public.notification_registry
  (source, key, label, description, topic, severity, action_required, enabled,
   channels, mandatory, audience, route_via_registry, added_on)
values
  ('admin', 'guard.fatigue_alert',
   'Guard fatigue alert',
   'A guard has reached 14 or more consecutive duty days. Fires once when the streak crosses the threshold and again every 7 further days it continues, not daily.',
   'Deployment', 'high', true, true,
   array['in_app','email']::text[], true,
   '[{"t":"owner"},{"t":"department_manager_global"},{"c":"deployment","t":"class_admin"},{"c":"deployment","t":"class_manager"}]'::jsonb,
   true, '2026-08-18'),

  ('supervisor', 'guard.fatigue_digest',
   'Guard fatigue digest (your detachment)',
   'Weekly Monday summary of guards at your sites on long consecutive-duty runs — those already past 14 days, and a 7-13 day watch list you can still schedule a rest day for.',
   'Deployment', 'medium', true, true,
   array['in_app','email']::text[], false,
   '[{"t":"detachment_supervisor"}]'::jsonb,
   true, '2026-08-18')
on conflict (source, key) do update set
  label              = excluded.label,
  description        = excluded.description,
  topic              = excluded.topic,
  severity           = excluded.severity,
  action_required    = excluded.action_required,
  channels           = excluded.channels,
  mandatory          = excluded.mandatory,
  audience           = excluded.audience,
  route_via_registry = excluded.route_via_registry,
  added_on           = excluded.added_on;
  -- `enabled` deliberately NOT refreshed — a manual kill in Settings must
  -- survive a re-apply of this migration.
