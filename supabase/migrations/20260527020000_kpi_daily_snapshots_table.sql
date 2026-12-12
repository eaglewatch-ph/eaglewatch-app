-- KPI daily snapshots: 7-day rolling source for dashboard sparklines.
-- Populated by snapshot_kpis_for_today() RPC scheduled at 23:55 PHT via pg_cron.
-- Read by getKpiSparklines() server action for the 6 KPI tiles.
--
-- See docs/superpowers/specs/2026-05-27-v3-phase3-wedge-ab-design.md §3.

create table kpi_daily_snapshots (
  kpi_key text not null,
  day date not null,
  value numeric,
  created_at timestamptz not null default now(),
  primary key (kpi_key, day)
);

alter table kpi_daily_snapshots enable row level security;

create policy kpi_daily_snapshots_admin_read
  on kpi_daily_snapshots for select to authenticated
  using (
    exists (
      select 1 from profiles
      where id = auth.uid()
        and ('admin' = any(roles)
             or 'super_admin' = any(roles)
             or 'department_manager' = any(roles))
      limit 1
    )
  );
