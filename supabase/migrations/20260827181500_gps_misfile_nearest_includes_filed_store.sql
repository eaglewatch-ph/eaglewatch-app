-- ---------------------------------------------------------------------------
-- gps_misfiled_soundoff_clusters: let the FILED store win the "actually near"
-- lookup, and report how far that nearest store actually is.
--
-- The previous definition excluded the filed store from the nearest-store
-- lateral (`d2.id <> base.d_id`, "never suggest the store they picked"). That
-- reads as a safety rail but is the opposite: it guarantees the column names
-- SOME other store no matter how absurd the distance. On a wrongly-pinned site
-- in a sparse area it named [name removed]'s cluster at Planet Sports Tagum City as
-- "actually near Planet Sports Veranza Gen San" — ~160 km away, and merely the
-- least-far row in a thin Mindanao set. Acting on that would move real duty to
-- a store the guard has never been to.
--
-- With the exclusion gone, the filed store competes like any other. That turns
-- the column into the one-query proof of a bad pin: if the store the guard
-- PICKED still comes back nearest, the guard is standing at the right place and
-- it is the pin that is far. The `wrongly_pinned_detachments` suppression only
-- covers CONFIRMED (2+ guard) sites; a single-guard site stays on this card by
-- design, and this is what makes it readable when it does.
--
-- Adding `nearest_km` is the other half: "actually near X" with no distance is
-- unfalsifiable. 0.01 km and 160 km print identically today.
--
-- Return type changes, so this must DROP rather than CREATE OR REPLACE. The
-- ARGUMENT signature is unchanged, so the deployed app's 4-arg call keeps
-- working across the migration/deploy gap — it simply ignores the new column
-- until the matching deploy lands.
-- ---------------------------------------------------------------------------

drop function if exists public.gps_misfiled_soundoff_clusters(int, numeric, int, numeric);

create function public.gps_misfiled_soundoff_clusters(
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
  nearest_km numeric,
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
    select base.*, n.id as near_id, n.name as near_name, n.km2 as near_km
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
      -- The filed store is deliberately NOT excluded: if it still wins, the
      -- guard is at the right store and the store's pin is what is wrong.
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
           percentile_cont(0.5) within group (order by near_km) as near_km,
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
    round(c.near_km::numeric, 1),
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
  'Guards whose sound-offs consistently land >p_min_km from the store they filed against, excluding stores whose own pin is CONFIRMED wrong. The nearest-store lookup includes the filed store, so nearest_detachment_id = filed_detachment_id means the guard is at the right place and the pin is far. Powers the gps-misfiled-soundoffs anomaly rule.';

grant execute on function public.gps_misfiled_soundoff_clusters(int, numeric, int, numeric) to authenticated;
grant execute on function public.gps_misfiled_soundoff_clusters(int, numeric, int, numeric) to service_role;
