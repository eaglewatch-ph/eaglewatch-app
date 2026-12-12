-- Phase 9 / PR7b — forward-accruing recert compliance-rate snapshots: one row per
-- (day × scope), scope ∈ global | client | curriculum. Mirrors kpi_daily_snapshots,
-- extended for per-cohort series (surrogate id + nulls-not-distinct unique, like
-- training_cadence_overrides). Written daily by the training-recert-snapshot cron
-- (service-role); read by the Analytics rate line + dashboard scorecard sparkline.
create table if not exists training_recert_compliance_snapshots (
  id         uuid primary key default gen_random_uuid(),
  day        date not null,
  scope      text not null check (scope in ('global','client','curriculum')),
  scope_id   uuid,                                   -- null for 'global'
  compliant  int  not null,
  due_soon   int  not null,
  overdue    int  not null,
  total      int  not null,
  created_at timestamptz not null default now()
);

create unique index if not exists training_recert_compliance_snapshots_uidx
  on training_recert_compliance_snapshots (day, scope, scope_id) nulls not distinct;

create index if not exists training_recert_compliance_snapshots_read_idx
  on training_recert_compliance_snapshots (scope, scope_id, day);

alter table training_recert_compliance_snapshots enable row level security;

-- Admin-tier read — predicate copied verbatim from kpi_daily_snapshots_admin_read.
create policy training_recert_compliance_snapshots_admin_read
  on training_recert_compliance_snapshots for select to authenticated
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

-- Writes are service-role only (the cron). authenticated gets read (RLS-gated above).
grant select on training_recert_compliance_snapshots to authenticated;
grant all    on training_recert_compliance_snapshots to service_role;
