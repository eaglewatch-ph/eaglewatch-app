-- manhour_period_totals: per-detachment per-half-month billed vs actual hours.
-- Written daily by /api/cron/manhour-period-snapshot (service_role only).
-- billed = IDOF permanent-baseline math (period-delta.ts); actual = DTR sums.
create table if not exists public.manhour_period_totals (
  detachment_id uuid        not null references public.detachments(id) on delete cascade,
  period_start  date        not null,
  period_end    date        not null,
  billed_hours  numeric     not null default 0,
  actual_hours  numeric     not null default 0,
  computed_at   timestamptz not null default now(),
  primary key (detachment_id, period_start)
);

alter table public.manhour_period_totals enable row level security;

-- Admin-only read (mirrors kpi_daily_snapshots_admin_read).
create policy manhour_period_totals_admin_read
  on public.manhour_period_totals
  for select to authenticated
  using (
    exists (
      select 1 from public.profiles p
      where p.id = (select auth.uid())
        and (
          'admin' = any(p.roles)
          or 'super_admin' = any(p.roles)
          or 'department_manager' = any(p.roles)
        )
    )
  );
-- No INSERT/UPDATE/DELETE policy: writes are service_role only (bypasses RLS).

-- 2026-10-30 Supabase default: new public tables are not auto-exposed.
grant select on public.manhour_period_totals to authenticated;
grant all    on public.manhour_period_totals to service_role;

create index if not exists manhour_period_totals_period_idx
  on public.manhour_period_totals (period_start);

comment on table public.manhour_period_totals is
  'Per-detachment per-half-month billed (IDOF) vs actual (DTR) hours. Fed by the daily manhour-period-snapshot Vercel cron; card sums across detachments.';
