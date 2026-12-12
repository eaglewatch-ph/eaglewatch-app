-- Cached Google Routes results, one row per directed home→detachment
-- coordinate pair (~1,614 distinct pairs today). pair_key format is defined by
-- lib/geo/route-pair.ts (lat/lng rounded to 4 dp). Changed coordinates produce
-- a new key, so rows never go stale in place — abandoned pairs are just dead
-- weight. status 'error' is NEVER written: quota/auth failures must not be
-- recorded as knowledge (see lib/geo/routes.ts).

create table if not exists public.travel_route_cache (
  pair_key         text        primary key,
  origin_lat       double precision not null,
  origin_lng       double precision not null,
  dest_lat         double precision not null,
  dest_lng         double precision not null,
  road_km          numeric,
  freeflow_minutes integer,
  status           text        not null check (status in ('ok', 'no_route')),
  computed_at      timestamptz not null default now()
);

alter table public.travel_route_cache enable row level security;

-- Read for authenticated staff (surfaces are section-gated in-app);
-- writes only via service-role (cron, backfill script, admin actions).
drop policy if exists travel_route_cache_read on public.travel_route_cache;
create policy travel_route_cache_read on public.travel_route_cache
  for select to authenticated using (true);

grant select on public.travel_route_cache to authenticated;
grant all on public.travel_route_cache to service_role;
