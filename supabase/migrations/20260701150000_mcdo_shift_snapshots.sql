-- Daily shift-mix snapshots for the McDonald's Stores tab trend line.
-- One row per (snapshot_date, client, region); region ∈ {NCR, Region 3, Combined}.
-- Additive + append-forward; a daily Vercel cron upserts "today".

create table if not exists public.mcdo_shift_snapshots (
  snapshot_date   date        not null,
  client_name     text        not null default 'McDonalds',
  region          text        not null,
  total_posts     integer     not null default 0,
  day_posts       integer     not null default 0,
  night_posts     integer     not null default 0,
  man_hours       numeric     not null default 0,
  auth_man_hours  numeric     not null default 0,
  net_relievers   numeric     not null default 0,
  distinct_stores integer     not null default 0,
  vacancies       integer     not null default 0,
  dq_count        integer     not null default 0,
  created_at      timestamptz not null default now(),
  primary key (snapshot_date, client_name, region)
);

create index if not exists mcdo_shift_snapshots_client_date_idx
  on public.mcdo_shift_snapshots (client_name, snapshot_date desc);

alter table public.mcdo_shift_snapshots enable row level security;

-- Read for any authenticated staff (the tab is admin/supervisor/SA gated in-app);
-- writes only via the service-role cron.
drop policy if exists mcdo_shift_snapshots_read on public.mcdo_shift_snapshots;
create policy mcdo_shift_snapshots_read on public.mcdo_shift_snapshots
  for select to authenticated using (true);

grant select, insert, update, delete on public.mcdo_shift_snapshots to authenticated;
grant all on public.mcdo_shift_snapshots to service_role;
