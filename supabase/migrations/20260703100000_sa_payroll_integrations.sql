-- supabase/migrations/20260703100000_sa_payroll_integrations.sql
-- SA Payroll PR 4 (integrations):
--   1. sa_coverup_reviews — pay-status sidecar for cover-up guard duties
--      (keyed 1:1 on the dtr_entries row the ledger already reads).
--      Default 'via_guard_payroll' = paid through guard payroll, nothing to do.
--   2. app_settings seeds: sa_payroll_idle_anomaly_pct (default 60; 0 = off)
--      + the period-digest cursor (empty until first fire).
--   3. notification_registry kind sa_payroll.period_digest (admin digest,
--      kill-switch = enabled flag, mirrors ddo.overdue_digest).

create table if not exists public.sa_coverup_reviews (
  dtr_entry_id uuid primary key references public.dtr_entries(id) on delete cascade,
  pay_status text not null default 'via_guard_payroll'
    check (pay_status in ('via_guard_payroll', 'needs_adjustment', 'resolved')),
  notes text,
  noted_by uuid references public.profiles(id),
  noted_at timestamptz not null default now()
);

alter table public.sa_coverup_reviews enable row level security;

-- Read: any active signed-in user (the SA sees the chip on their own grid;
-- admins see all). Rows are only meaningful joined to ledger cover-ups.
create policy sa_coverup_reviews_read on public.sa_coverup_reviews
  for select to authenticated
  using (public.is_active_user());

-- Write: admins only (same roles-array gate ~30 existing policies use).
create policy sa_coverup_reviews_admin_write on public.sa_coverup_reviews
  for all to authenticated
  using (exists (
    select 1 from public.profiles p
    where p.id = auth.uid() and p.roles @> array['admin']
  ))
  with check (exists (
    select 1 from public.profiles p
    where p.id = auth.uid() and p.roles @> array['admin']
  ));

-- Post-2026-10-30 rule: new public tables need explicit GRANTs.
grant select, insert, update, delete on public.sa_coverup_reviews to authenticated;
grant all on public.sa_coverup_reviews to service_role;

insert into public.app_settings (key, value) values
  ('sa_payroll_idle_anomaly_pct', '60'),
  ('sa_payroll.period_digest.last_period_end', '')
on conflict (key) do nothing;

insert into public.notification_registry
  (source, key, label, description, topic, severity, action_required, enabled,
   channels, mandatory, audience, route_via_registry, added_on)
values
  ('admin', 'sa_payroll.period_digest', 'SA payroll period digest',
   'Day-after summary when an SA payroll period closes: per-SA worked/OT/idle/day-offs/cover-ups and any incomplete duties still blocking submission.',
   'Manpower & Manhour', 'high', false, true,
   array['in_app','email']::text[], false,
   '[{"t":"owner"},{"t":"department_manager_global"},{"t":"class_admin","c":"manhour"},{"t":"class_manager","c":"manhour"}]'::jsonb,
   true, '2026-07-03')
on conflict (source, key) do nothing;
