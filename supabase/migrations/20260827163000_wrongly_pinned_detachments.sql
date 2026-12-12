-- Store-level guard for the `gps-misfiled-soundoffs` anomaly card.
--
-- The card compares every sound-off to the pin of the store it was filed
-- against and reports guards who are consistently far away. That test cannot,
-- on its own, tell two very different failures apart — they look IDENTICAL
-- row by row ("this guard's phone is N km from the post they filed at"):
--
--   1. The guard filed against the wrong store  → repair `guard_soundoffs`.
--   2. The STORE's own pin is wrong             → repair `detachments`.
--
-- The discriminator is at the store level, not the row level: if essentially
-- EVERY guard at a store is far, by the same distance, in the same direction,
-- then the store's pin is wrong and the guards are fine. "Repairing" those
-- sound-offs would move real duty to a store the guards were never at.
--
-- 🚨 The naive form of that test has a trap, and it fires on the exact case the
-- card was built for. "Abercrombie & Fitch - Mall of Asia" is the alphabetically
-- first detachment, so a mis-tap lands there and the sticky picker default locks
-- the guard in — 9 of its 12 guards are far, which passes a plain
-- far-guards/guards ratio and would have suppressed the card's four REAL
-- clusters ([name removed], [name removed], [name removed], [name removed]). What separates them is SPREAD:
--
--   * bad pin      → every guard stands in ONE place. Median spread 1–27 m.
--   * magnet store → the far guards are scattered across Luzon. Spread 15.7 KM.
--
-- Measured on the live fleet 2026-08-27, so the 300 m cut has ~60x of margin on
-- both sides. Without it this function returns A&F and the card goes blind.
--
-- `confirmed` vs suspected: one guard at a store can never distinguish the two
-- failures — Planet Sports Tagum City (pinned to Davao, guard really in Tagum)
-- and Accenture Cybergate One (a genuine misfile by Gonzales, who is really near
-- Pulilan) are indistinguishable from the data alone. Single-guard sites are
-- returned as `confirmed = false` and are deliberately NOT suppressed from the
-- misfile card, so nothing is lost — they are surfaced as "needs a second guard
-- to tell". Only `confirmed` rows suppress.

create or replace function public.wrongly_pinned_detachments(
  p_days int default 45,
  p_min_km numeric default 1,
  p_guard_far_pct numeric default 60,
  p_far_guard_pct numeric default 70,
  p_max_spread_m numeric default 300,
  p_min_rows int default 3,
  p_confirm_min_guards int default 2
)
returns table (
  detachment_id uuid,
  detachment_name text,
  client_name text,
  city text,
  geocode_precision text,
  geocode_source text,
  pin_lat double precision,
  pin_lng double precision,
  suggested_lat double precision,
  suggested_lng double precision,
  guards int,
  far_guards int,
  total_rows bigint,
  median_km numeric,
  spread_m numeric,
  confirmed boolean,
  last_row_date date
)
language sql
stable
security invoker
set search_path = public
as $$
  with base as (
    -- Distance from each sound-off to the pin of the store it was filed against.
    -- `day_off` rows are filed from home and are far BY DESIGN — including them
    -- would manufacture a pin error at every site whose guards live off-site.
    select
      gs.guard_id                                        as g_id,
      gs.detachment_id                                   as d_id,
      gs.latitude                                        as la,
      gs.longitude                                       as lo,
      (gs.submitted_at at time zone 'Asia/Manila')::date  as work_d,
      6371 * 2 * asin(sqrt(
        power(sin(radians(gs.latitude - fd.latitude) / 2), 2)
        + cos(radians(fd.latitude)) * cos(radians(gs.latitude))
        * power(sin(radians(gs.longitude - fd.longitude) / 2), 2)
      )) as km
    from guard_soundoffs gs
    join detachments fd on fd.id = gs.detachment_id
    where gs.deleted_at is null
      and gs.submitted_at >= now() - make_interval(days => p_days)
      and gs.type in ('start', 'end')
      and gs.latitude is not null
      and gs.longitude is not null
      -- 0,0 is Null Island: the classic "GPS returned nothing" sentinel.
      and not (gs.latitude = 0 and gs.longitude = 0)
      and fd.latitude is not null
      and fd.longitude is not null
      and fd.status <> 'terminated'
      -- A roving post is mobile by definition, so "far from the pin" is its
      -- normal state, not a defect.
      and fd.name not ilike '%roving%'
  ),
  per_guard as (
    select d_id, g_id,
           count(*) as n,
           100.0 * count(*) filter (where km >= p_min_km) / count(*) as far_pct
    from base
    group by d_id, g_id
  ),
  per_store as (
    select d_id,
           count(*)::int as guards,
           count(*) filter (where far_pct >= p_guard_far_pct)::int as far_guards,
           sum(n) as total_rows
    from per_guard
    group by d_id
  ),
  store_stats as (
    -- The suggested pin is the MEDIAN of the guards' own readings, not the mean:
    -- one stray row filed from home would drag a mean hundreds of metres.
    select d_id,
           percentile_cont(0.5) within group (order by km) as median_km,
           percentile_cont(0.5) within group (order by la) as mlat,
           percentile_cont(0.5) within group (order by lo) as mlng,
           max(work_d) as last_row_date
    from base
    group by d_id
  ),
  spread as (
    -- How tightly the readings cluster around that suggested point. This is the
    -- magnet-store discriminator described in the header.
    select b.d_id,
           percentile_cont(0.5) within group (order by
             6371 * 2 * asin(sqrt(
               power(sin(radians(b.la - s.mlat) / 2), 2)
               + cos(radians(s.mlat)) * cos(radians(b.la))
               * power(sin(radians(b.lo - s.mlng) / 2), 2)
             ))) as spread_km
    from base b
    join store_stats s on s.d_id = b.d_id
    group by b.d_id
  )
  select
    d.id,
    d.name,
    c.name,
    d.city,
    d.geocode_precision,
    d.geocode_source,
    d.latitude,
    d.longitude,
    s.mlat,
    s.mlng,
    p.guards,
    p.far_guards,
    p.total_rows,
    round(s.median_km::numeric, 2),
    round((sp.spread_km * 1000)::numeric, 0),
    p.guards >= p_confirm_min_guards,
    s.last_row_date
  from per_store p
  join store_stats s on s.d_id = p.d_id
  join spread sp on sp.d_id = p.d_id
  join detachments d on d.id = p.d_id
  left join clients c on c.id = d.client_id
  where p.total_rows >= p_min_rows
    and (100.0 * p.far_guards / nullif(p.guards, 0)) >= p_far_guard_pct
    and s.median_km > p_min_km
    and (sp.spread_km * 1000) <= p_max_spread_m
  order by s.median_km desc;
$$;

comment on function public.wrongly_pinned_detachments(int, numeric, numeric, numeric, numeric, int, int) is
  'Detachments whose own latitude/longitude is wrong: every guard filing there stands together, far from the pin. Powers the wrongly-pinned-detachments anomaly rule and suppresses false positives in gps_misfiled_soundoff_clusters.';

grant execute on function public.wrongly_pinned_detachments(int, numeric, numeric, numeric, numeric, int, int) to authenticated;
grant execute on function public.wrongly_pinned_detachments(int, numeric, numeric, numeric, numeric, int, int) to service_role;


-- ---------------------------------------------------------------------------
-- Re-issue gps_misfiled_soundoff_clusters with the store-level guard applied.
-- Signature is UNCHANGED on purpose: the live app calls the 4-arg form, and a
-- dropped/re-signed function would blank the card between migration and deploy.
-- Two behaviour changes:
--   1. `day_off` rows are excluded (filed from home, far by design).
--   2. Clusters at a CONFIRMED wrongly-pinned store are suppressed — that store
--      is reported by the wrongly-pinned-detachments rule instead.
-- ---------------------------------------------------------------------------

create or replace function public.gps_misfiled_soundoff_clusters(
  p_days int default 45,
  p_min_km numeric default 10,
  p_min_rows int default 3,
  p_min_far_pct numeric default 60
)
returns table (
  guard_id uuid,
  guard_code text,
  guard_name text,
  filed_detachment_id uuid,
  filed_detachment_name text,
  nearest_detachment_id uuid,
  nearest_detachment_name text,
  far_rows bigint,
  total_rows bigint,
  far_pct numeric,
  median_km numeric,
  last_far_date date
)
language sql
stable
security invoker
set search_path = public
as $$
  with base as (
    -- Distance from each sound-off to the store it was FILED against. Cheap:
    -- one haversine per row, no cross join.
    select
      gs.guard_id                                   as g_id,
      gs.detachment_id                              as d_id,
      gs.latitude                                   as la,
      gs.longitude                                  as lo,
      (gs.submitted_at at time zone 'Asia/Manila')::date as work_d,
      6371 * 2 * asin(sqrt(
        power(sin(radians(gs.latitude - fd.latitude) / 2), 2)
        + cos(radians(fd.latitude)) * cos(radians(gs.latitude))
        * power(sin(radians(gs.longitude - fd.longitude) / 2), 2)
      )) as km
    from guard_soundoffs gs
    join detachments fd on fd.id = gs.detachment_id
    where gs.deleted_at is null
      and gs.submitted_at >= now() - make_interval(days => p_days)
      -- A day-off sound-off is filed from home. It is far from the post by
      -- design, so counting it inflates far_pct for every guard who lives away
      -- from their site.
      and gs.type in ('start', 'end')
      and gs.latitude is not null
      and gs.longitude is not null
      -- 0,0 is Null Island: the classic "GPS returned nothing" sentinel.
      and not (gs.latitude = 0 and gs.longitude = 0)
      and fd.latitude is not null
      and fd.longitude is not null
      -- A roving post is mobile by definition, so "far from the detachment
      -- pin" is its normal state, not a defect.
      and fd.name not ilike '%roving%'
  ),
  bad_pins as (
    -- The store-level guard. Only CONFIRMED rows (2+ guards) suppress; a
    -- single-guard site is genuinely ambiguous and stays on this card.
    select w.detachment_id
    from public.wrongly_pinned_detachments(p_days) w
    where w.confirmed
  ),
  totals as (
    select g_id, d_id,
           count(*) as total_rows,
           percentile_cont(0.5) within group (order by km) as median_km
    from base
    group by g_id, d_id
  ),
  far as (
    -- Resolve "where were they really?" ONLY for rows already known to be far.
    -- Running the nearest-store lateral over every row would be ~309x the whole
    -- 45-day window; scoping it here keeps the card fast.
    select base.*, n.id as near_id, n.name as near_name
    from base
    cross join lateral (
      select d2.id, d2.name,
             6371 * 2 * asin(sqrt(
               power(sin(radians(base.la - d2.latitude) / 2), 2)
               + cos(radians(d2.latitude)) * cos(radians(base.la))
               * power(sin(radians(base.lo - d2.longitude) / 2), 2)
             )) as km2
      from detachments d2
      where d2.latitude is not null
        and d2.longitude is not null
        and d2.status <> 'terminated'
        and d2.id <> base.d_id          -- never suggest the store they picked
      order by km2
      limit 1
    ) n
    where base.km >= p_min_km
  ),
  clusters as (
    select g_id, d_id,
           count(*) as far_rows,
           mode() within group (order by near_id)   as near_id,
           mode() within group (order by near_name) as near_name,
           max(work_d) as last_far_date
    from far
    group by g_id, d_id
  )
  select
    c.g_id,
    e.guard_code,
    e.full_name,
    c.d_id,
    fd.name,
    c.near_id,
    c.near_name,
    c.far_rows,
    t.total_rows,
    round(100.0 * c.far_rows / nullif(t.total_rows, 0), 0),
    round(t.median_km::numeric, 1),
    c.last_far_date
  from clusters c
  join totals t on t.g_id = c.g_id and t.d_id = c.d_id
  join employees e on e.id = c.g_id
  join detachments fd on fd.id = c.d_id
  where c.far_rows >= p_min_rows
    -- A guard who files mostly AT the store and occasionally travels is not
    -- misfiling. Requiring most of the cluster to be far is what separates the
    -- locked-in wrong default from ordinary movement — it cut a 29-row result
    -- set to 8, dropping every rover and one-off without losing a real case.
    and (100.0 * c.far_rows / nullif(t.total_rows, 0)) >= p_min_far_pct
    -- The store-level guard: a wrongly-pinned store is not a misfiling guard.
    and not exists (select 1 from bad_pins bp where bp.detachment_id = c.d_id)
  order by c.far_rows desc;
$$;

comment on function public.gps_misfiled_soundoff_clusters(int, numeric, int, numeric) is
  'Guards whose sound-offs consistently land >p_min_km from the store they filed against, excluding stores whose own pin is wrong. Powers the gps-misfiled-soundoffs anomaly rule.';

grant execute on function public.gps_misfiled_soundoff_clusters(int, numeric, int, numeric) to authenticated;
grant execute on function public.gps_misfiled_soundoff_clusters(int, numeric, int, numeric) to service_role;
