-- Daily Travel Grades snapshot: band counts + flagged/coverage for the
-- sparklines, plus the flagged guard-id list for weekly-digest history.
-- Additive + append-forward; the daily Vercel cron upserts "today".

create table if not exists public.travel_grade_snapshots (
  snapshot_date date        primary key,
  band_counts   jsonb       not null default '{}'::jsonb,
  graded        integer     not null default 0,
  ungraded      integer     not null default 0,
  flagged       integer     not null default 0,
  coverage_pct  integer     not null default 0,
  flagged_ids   jsonb       not null default '[]'::jsonb,
  created_at    timestamptz not null default now()
);

alter table public.travel_grade_snapshots enable row level security;

drop policy if exists travel_grade_snapshots_read on public.travel_grade_snapshots;
create policy travel_grade_snapshots_read on public.travel_grade_snapshots
  for select to authenticated using (true);

grant select on public.travel_grade_snapshots to authenticated;
grant all on public.travel_grade_snapshots to service_role;
