-- Fleet-wide detector for sound-offs filed against a store the guard is nowhere
-- near, powering the `gps-misfiled-soundoffs` anomaly rule.
--
-- Why: "Abercrombie & Fitch - Mall of Asia" is the alphabetically first
-- detachment, so it sat at the top of the sound-off store picker. A mis-tap
-- filed there, and because the picker defaults to the guard's most-recently-used
-- store, that one slip became the default for every sound-off afterwards. Two
-- guards were locked in for weeks (445 hrs booked to the wrong client) before
-- anyone noticed. A misfiled sound-off and a genuinely unauthorized post look
-- IDENTICAL in duty data — GPS is the only thing that separates them.
--
-- Returns one row per (guard x filed store) CLUSTER, not per sound-off: a single
-- far row is usually a bad GPS fix, whereas a guard who is consistently 40 km
-- from the store they file at is a real misfile. `far_rows` / `total_rows` is
-- the confidence signal the drill page shows.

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
  order by c.far_rows desc;
$$;

comment on function public.gps_misfiled_soundoff_clusters(int, numeric, int, numeric) is
  'Guards whose sound-offs consistently land >p_min_km from the store they filed against. Powers the gps-misfiled-soundoffs anomaly rule.';

grant execute on function public.gps_misfiled_soundoff_clusters(int, numeric, int, numeric) to authenticated;
grant execute on function public.gps_misfiled_soundoff_clusters(int, numeric, int, numeric) to service_role;
