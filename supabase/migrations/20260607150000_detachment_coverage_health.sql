-- Map View P3 — coverage-health snapshot.
-- One row per detachment with its most-recently-computed staffing health.
-- Populated by a Vercel-cron TS batch (lib/detachments/coverage-health-refresh.ts)
-- — NOT a matview, because the authorized-headcount math (IDOF DOW/holiday/aug
-- overlays) lives in TypeScript and must stay the single source of truth shared
-- with the Command Drawer. Read by the detachment map to colour pins.

create table if not exists public.detachment_coverage_health (
  detachment_id uuid primary key
    references public.detachments(id) on delete cascade,
  authorized    integer     not null,
  on_duty       integer     not null,
  health        text        not null
    check (health in ('green', 'amber', 'red', 'grey')),
  computed_at   timestamptz not null default now()
);

comment on table public.detachment_coverage_health is
  'Map View P3: cron-refreshed per-detachment staffing health snapshot. authorized = IDOF perm+temp day+night today (matches Command Drawer card); on_duty = employees with status on_duty/issued_assignment_order.';

alter table public.detachment_coverage_health enable row level security;

-- Read for any active authenticated user (mirrors the RLS status-gating program:
-- offboarded accounts are blocked by is_active_user()). Writes are service-role
-- only (the refresh batch uses the admin client, which bypasses RLS) — so no
-- INSERT/UPDATE/DELETE policy is granted to authenticated.
create policy "coverage_health_select_active"
  on public.detachment_coverage_health
  for select
  to authenticated
  using (public.is_active_user());

-- GRANTs: after 2026-10-30 new public tables are not auto-exposed to PostgREST.
grant select on public.detachment_coverage_health to authenticated;
grant all    on public.detachment_coverage_health to service_role;
