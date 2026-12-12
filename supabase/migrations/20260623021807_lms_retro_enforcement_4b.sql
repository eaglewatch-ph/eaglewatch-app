-- PR4b — retro enforcement operational surfaces (additive).
-- 1. Personal-warning dedup ledger (one episode per (guard, curriculum, grace anchor)).
create table if not exists training_retro_warnings (
  employee_id   uuid not null references employees(id) on delete cascade,
  curriculum_id uuid not null references training_curricula(id) on delete cascade,
  anchor_at     timestamptz not null,        -- the dueAt / assigned_at the warning was keyed to
  warned_at     timestamptz not null default now(),
  primary key (employee_id, curriculum_id, anchor_at)
);
alter table training_retro_warnings enable row level security;
grant select, insert, update, delete on training_retro_warnings to authenticated;
grant all on training_retro_warnings to service_role;

-- 2. Register the personal notification kind (informational row; the cron does the
--    actual notifications insert directly). Mirrors 20260621150000_training_recert_pr2.sql.
insert into public.notification_registry
  (source, key, label, description, topic, severity, action_required, enabled, channels, mandatory, audience, route_via_registry, added_on)
values
  ('personal','training.retro_warning',
   'Your enforced training access will be restricted soon',
   'Sent to a guard when an enforced curriculum is non-compliant and the grace period is about to end.',
   'Onboarding & Training','low',false,true,
   ARRAY['in_app']::text[], false,
   '[{"t":"subject_guard"}]'::jsonb, false, '2026-06-22')
on conflict (source, key) do nothing;
