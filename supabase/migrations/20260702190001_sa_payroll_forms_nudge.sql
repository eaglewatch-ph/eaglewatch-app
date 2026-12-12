-- supabase/migrations/20260702190000_sa_payroll_forms_nudge.sql
-- SA Payroll PR 3 (input forms & nudge):
--   1. sa_critical_incidents.time_spent_mins — optional minutes; when present
--      the duty ledger uses it instead of the flat point-event credit.
--   2. app_settings seed: sa_payroll_open_duty_nudge_hours (default 14) —
--      open duty older than this → hourly personal nudge to the SA.
--   3. notification_registry kind sa_payroll.open_duty_nudge (personal,
--      kill-switch = enabled flag, email channel toggleable, opt-out-able).
-- No new tables (no GRANTs needed); sa_soundoffs deliberately untouched.

alter table public.sa_critical_incidents
  add column if not exists time_spent_mins integer;

insert into public.app_settings (key, value) values
  ('sa_payroll_open_duty_nudge_hours', '14')
on conflict (key) do nothing;

insert into public.notification_registry
  (source, key, label, description, topic, severity, action_required, enabled,
   channels, mandatory, audience, route_via_registry, added_on)
values
  ('personal', 'sa_payroll.open_duty_nudge',
   'Open duty reminder',
   'Hourly check: a Security Assistant whose duty Start has no matching End (or an orphan End with no Start) older than the configured threshold gets a personal reminder. One reminder per open duty per PHT day. Open duties count 0 payroll hours until fixed.',
   'Arrival / Sound-off', 'medium', true, true,
   ARRAY['in_app','email']::text[], false,
   '[{"t":"subject_guard"}]'::jsonb, false, '2026-07-02')
on conflict (source, key) do nothing;
