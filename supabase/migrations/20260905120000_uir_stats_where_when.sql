-- 20260905120000_uir_stats_where_when.sql
-- UIR Statistics PR2 (spec §5, §7 Where / When / Report quality).
-- Replaces uir_stats_base (adds hour, dow, gps filters) and uir_stats (adds the
-- where/when/quality keys). Every PR1 key is kept byte-for-byte; the CSV pager
-- uir_stats_rows is untouched and picks the new filters up through the base.

create or replace function public.uir_stats_base(p jsonb)
returns table (
  id uuid, guard_id uuid, store_id uuid, detachment_id uuid,
  review_status text, risk_category text, incident_type text,
  incident_date timestamptz, created_at timestamptz, decided_at timestamptz,
  basis_ts timestamptz,
  agency_notified boolean, guard_controllable boolean, has_photo boolean, has_gps boolean,
  rejection_reason text, decider_id uuid,
  client_id uuid, client_name text, area text, city text, site_name text,
  mcdo_region text, mcdo_pc text, sa_id uuid
)
language sql stable security invoker set search_path = public
as $fn$
  with sa_of_det as (
    select ds.detachment_id, (array_agg(ds.employee_id order by e.full_name))[1] as sa_id
    from public.detachment_supervisors ds
    join public.employees e on e.id = ds.employee_id
    where ds.position = 'Security Assistant'
    group by ds.detachment_id
  ),
  args as (
    select
      ((p->>'from') || 'T00:00:00+08:00')::timestamptz   as v_from,
      ((p->>'to')   || 'T23:59:59.999+08:00')::timestamptz as v_to,
      coalesce(nullif(p->>'basis',''), 'incident')          as v_basis,
      coalesce((select array_agg(x) from jsonb_array_elements_text(p->'status') x),
               array['pending','for_revision','approved','rejected'])  as v_statuses,
      (select array_agg(x) from jsonb_array_elements_text(p->'risk') x) as v_risk,
      (select array_agg(x) from jsonb_array_elements_text(p->'type') x) as v_types,
      (select array_agg(x::uuid) from jsonb_array_elements_text(p->'store_ids') x)      as v_store_ids,
      (select array_agg(x::uuid) from jsonb_array_elements_text(p->'detachment_ids') x) as v_det_ids,
      ((p ? 'store_ids') or (p ? 'detachment_ids')) as v_scoped,
      nullif(p->>'client','')::uuid as v_client,
      nullif(p->>'area','')   as v_area,
      nullif(p->>'city','')   as v_city,
      nullif(p->>'region','') as v_region,
      nullif(p->>'pc','')     as v_pc,
      nullif(p->>'det','')::uuid      as v_det,
      nullif(p->>'store','')::uuid    as v_store,
      nullif(p->>'sa','')::uuid       as v_sa,
      nullif(p->>'guard','')::uuid    as v_guard,
      nullif(p->>'reviewer','')::uuid as v_reviewer,
      nullif(p->>'agency','')::boolean as v_agency,
      nullif(p->>'ctrl','')::boolean   as v_ctrl,
      nullif(p->>'photos','')::boolean as v_photos,
      -- PR2: drill-only filters. hour/dow are on the INCIDENT time in PHT (the
      -- When section's clock), gps mirrors agency/ctrl/photos.
      nullif(p->>'gps','')::boolean    as v_gps,
      nullif(p->>'hour','')::int       as v_hour,
      nullif(p->>'dow','')::int        as v_dow
  )
  select
    u.id, u.guard_id, u.store_id, u.detachment_id,
    u.review_status, u.risk_category, u.incident_type,
    u.incident_date, u.created_at,
    coalesce(u.approved_at, u.rejected_at, u.reviewed_at) as decided_at,
    case a.v_basis
      when 'submitted' then u.created_at
      when 'decided'   then coalesce(u.approved_at, u.rejected_at, u.reviewed_at)
      else u.incident_date end as basis_ts,
    u.agency_notified, u.guard_controllable,
    (coalesce(array_length(u.photo_urls, 1), 0) > 0 or u.photo_url is not null) as has_photo,
    (u.latitude is not null) as has_gps,
    u.rejection_reason,
    coalesce(u.approved_by, u.rejected_by, u.reviewer_id) as decider_id,
    d.client_id, c.name as client_name, d.area, d.city, d.name as site_name,
    m.region as mcdo_region, m.pc as mcdo_pc,
    s.sa_id
  from public.guard_uirs u
  cross join args a
  left join public.detachments d on d.id = u.detachment_id
  left join public.clients     c on c.id = d.client_id
  left join public.mcdo_stores m on m.detachment_id = u.detachment_id
  left join sa_of_det          s on s.detachment_id = u.detachment_id
  where u.deleted_at is null
    and (not a.v_scoped
         or u.store_id = any(coalesce(a.v_store_ids, '{}'::uuid[]))
         or u.detachment_id = any(coalesce(a.v_det_ids, '{}'::uuid[])))
    and u.review_status = any(a.v_statuses)
    and (a.v_risk  is null or coalesce(u.risk_category, 'none') = any(a.v_risk))
    and (a.v_types is null or u.incident_type = any(a.v_types))
    and (a.v_client   is null or d.client_id = a.v_client)
    and (a.v_area     is null or d.area = a.v_area)
    and (a.v_city     is null or d.city = a.v_city)
    and (a.v_region   is null or m.region = a.v_region)
    and (a.v_pc       is null or m.pc = a.v_pc)
    and (a.v_det      is null or u.detachment_id = a.v_det)
    and (a.v_store    is null or u.store_id = a.v_store)
    and (a.v_sa       is null or s.sa_id = a.v_sa)
    and (a.v_guard    is null or u.guard_id = a.v_guard)
    and (a.v_reviewer is null or coalesce(u.approved_by, u.rejected_by, u.reviewer_id) = a.v_reviewer)
    and (a.v_agency   is null or u.agency_notified = a.v_agency)
    and (a.v_ctrl     is null or u.guard_controllable = a.v_ctrl)
    and (a.v_photos   is null or
         (coalesce(array_length(u.photo_urls, 1), 0) > 0 or u.photo_url is not null) = a.v_photos)
    and (a.v_gps      is null or (u.latitude is not null) = a.v_gps)
    and (a.v_hour     is null or extract(hour   from (u.incident_date at time zone 'Asia/Manila'))::int = a.v_hour)
    and (a.v_dow      is null or extract(isodow from (u.incident_date at time zone 'Asia/Manila'))::int = a.v_dow)
    and (case a.v_basis
           when 'submitted' then u.created_at
           when 'decided'   then coalesce(u.approved_at, u.rejected_at, u.reviewed_at)
           else u.incident_date end) between a.v_from and a.v_to;
$fn$;

create or replace function public.uir_stats(p jsonb)
returns jsonb
language plpgsql stable security invoker set search_path = public
as $fn$
declare
  v_from_d date := (p->>'from')::date;
  v_to_d   date := (p->>'to')::date;
  v_from   timestamptz;
  v_to     timestamptz;
  v_by     text := coalesce(nullif(p->>'by',''), 'month');
  v_basis  text := coalesce(nullif(p->>'basis',''), 'incident');
  v_store_ids uuid[] := (select array_agg(x::uuid) from jsonb_array_elements_text(p->'store_ids') x);
  v_det_ids   uuid[] := (select array_agg(x::uuid) from jsonb_array_elements_text(p->'detachment_ids') x);
  v_scoped boolean := (p ? 'store_ids') or (p ? 'detachment_ids');
  v_client uuid := nullif(p->>'client','')::uuid;
  v_area   text := nullif(p->>'area','');
  v_city   text := nullif(p->>'city','');
  v_region text := nullif(p->>'region','');
  v_pc     text := nullif(p->>'pc','');
  v_det    uuid := nullif(p->>'det','')::uuid;
  v_store  uuid := nullif(p->>'store','')::uuid;
  v_sa     uuid := nullif(p->>'sa','')::uuid;
  v_guard  uuid := nullif(p->>'guard','')::uuid;
  v_dow    int  := nullif(p->>'dow','')::int;
  -- McDonald's is the only client with a store directory (mcdo_stores), so the
  -- region/PC cut is restricted to its rows; the same name lookup lives in
  -- lib/uir-stats/options.ts (mcdoClientId).
  v_mcdo   uuid := (select id from public.clients where name = 'McDonalds' limit 1);
  v_result jsonb;
begin
  if v_from_d is null or v_to_d is null then
    raise exception 'uir_stats: from and to are required (YYYY-MM-DD)';
  end if;
  if v_by not in ('day','week','month') then v_by := 'month'; end if;
  v_from := (v_from_d::text || 'T00:00:00+08:00')::timestamptz;
  v_to   := (v_to_d::text   || 'T23:59:59.999+08:00')::timestamptz;

  with inp as materialized (
    select b.*,
           (date_trunc(v_by, b.basis_ts at time zone 'Asia/Manila'))::date as bucket,
           (b.basis_ts at time zone 'Asia/Manila')::date as basis_day,
           (b.incident_date at time zone 'Asia/Manila')::date as incident_day,
           extract(hour   from (b.incident_date at time zone 'Asia/Manila'))::int as incident_hour,
           extract(isodow from (b.incident_date at time zone 'Asia/Manila'))::int as incident_dow
    from public.uir_stats_base(p) b
  ),
  sa_of_det as (
    select ds.detachment_id, (array_agg(ds.employee_id order by e.full_name))[1] as sa_id
    from public.detachment_supervisors ds
    join public.employees e on e.id = ds.employee_id
    where ds.position = 'Security Assistant'
    group by ds.detachment_id
  ),
  -- Start sound-offs in scope with the same place/people filters as the UIRs.
  -- Deliberately NOT filtered on guard_soundoffs.deleted_at — the live
  -- v_uir_shortfall_daily view this rule copies does not either (PR1 note).
  gd_rows as (
    select gs.guard_id, gs.detachment_id, (gs.submitted_at at time zone 'Asia/Manila')::date as d
    from public.guard_soundoffs gs
    left join public.detachments dd on dd.id = gs.detachment_id
    left join public.mcdo_stores mm on mm.detachment_id = gs.detachment_id
    left join sa_of_det ss on ss.detachment_id = gs.detachment_id
    where gs.type = 'start'
      and gs.submitted_at between v_from and v_to
      and (not v_scoped
           or gs.store_id = any(coalesce(v_store_ids, '{}'::uuid[]))
           or gs.detachment_id = any(coalesce(v_det_ids, '{}'::uuid[])))
      and (v_client is null or dd.client_id = v_client)
      and (v_area   is null or dd.area = v_area)
      and (v_city   is null or dd.city = v_city)
      and (v_region is null or mm.region = v_region)
      and (v_pc     is null or mm.pc = v_pc)
      and (v_det    is null or gs.detachment_id = v_det)
      and (v_store  is null or gs.store_id = v_store)
      and (v_sa     is null or ss.sa_id = v_sa)
      and (v_guard  is null or gs.guard_id = v_guard)
      and (v_dow    is null or extract(isodow from (gs.submitted_at at time zone 'Asia/Manila'))::int = v_dow)
  ),
  -- guard-days: one row per (guard, PHT date)
  gd as (select guard_id, d from gd_rows group by 1, 2),
  -- guard-days per site: one row per (site, guard, PHT date)
  gd_det as (select detachment_id, guard_id, d from gd_rows group by 1, 2, 3),
  gd_counts as (
    select g.guard_id, g.d, count(i.id) as n
    from gd g
    left join inp i on i.guard_id = g.guard_id and i.incident_day = g.d
    group by 1, 2
  ),
  type_totals as (
    select incident_type as type,
           coalesce(mode() within group (order by risk_category), 'none') as risk,
           count(*) as n
    from inp group by 1
  ),
  top_types as (select type from type_totals order by n desc, type limit 10),
  -- Holidays in range: national (client_id null) plus the selected client's own.
  hd as (
    select distinct h.date as d
    from public.holidays h
    where h.date between v_from_d and v_to_d
      and (h.client_id is null or h.client_id = v_client)
  ),
  days as (select d::date as day from generate_series(v_from_d, v_to_d, interval '1 day') d)
  select jsonb_build_object(
    'meta', jsonb_build_object(
      'from', v_from_d, 'to', v_to_d, 'basis', v_basis, 'by', v_by,
      'generated_at', now(),
      'row_count', (select count(*) from inp),
      'guard_days', (select count(*) from gd)),
    'kpis', (
      select jsonb_build_object(
        'total',        count(*),
        'pending',      count(*) filter (where review_status = 'pending'),
        'for_revision', count(*) filter (where review_status = 'for_revision'),
        'approved',     count(*) filter (where review_status = 'approved'),
        'rejected',     count(*) filter (where review_status = 'rejected'),
        'decided',      count(*) filter (where review_status in ('approved','rejected')),
        'guards',       count(distinct guard_id),
        'sites',        count(distinct detachment_id),
        'pending_over_7d', count(*) filter (where review_status = 'pending' and created_at < now() - interval '7 days'),
        'oldest_pending_days', coalesce(max(extract(epoch from now() - created_at) / 86400)
                                        filter (where review_status = 'pending'), 0),
        'turnaround_p50_h', percentile_cont(0.5) within group
                              (order by extract(epoch from decided_at - created_at) / 3600)
                              filter (where decided_at is not null),
        'turnaround_p90_h', percentile_cont(0.9) within group
                              (order by extract(epoch from decided_at - created_at) / 3600)
                              filter (where decided_at is not null),
        'within_24h', count(*) filter (where decided_at is not null and decided_at - created_at <= interval '24 hours'),
        'guard_days',     (select count(*) from gd),
        'guard_days_ge2', (select count(*) from gd_counts where n >= 2),
        'with_photo',  count(*) filter (where has_photo),
        'with_gps',    count(*) filter (where has_gps),
        'agency_notified', count(*) filter (where agency_notified),
        'red_blue',    count(*) filter (where risk_category in ('red','blue')),
        'red_blue_agency', count(*) filter (where risk_category in ('red','blue') and agency_notified)
      ) from inp),
    'status_split', (
      select jsonb_build_object(
        'pending',      count(*) filter (where review_status = 'pending'),
        'for_revision', count(*) filter (where review_status = 'for_revision'),
        'approved',     count(*) filter (where review_status = 'approved'),
        'rejected',     count(*) filter (where review_status = 'rejected'))
      from inp),
    'series_status', (
      select coalesce(jsonb_agg(jsonb_build_object('bucket', bucket, 'status', review_status, 'n', n) order by bucket, review_status), '[]'::jsonb)
      from (select bucket, review_status, count(*) n from inp group by 1, 2) t),
    'series_risk', (
      select coalesce(jsonb_agg(jsonb_build_object('bucket', bucket, 'risk', risk, 'n', n) order by bucket, risk), '[]'::jsonb)
      from (select bucket, coalesce(risk_category, 'none') risk, count(*) n from inp group by 1, 2) t),
    'series_type', (
      select coalesce(jsonb_agg(jsonb_build_object('bucket', bucket, 'type', type, 'risk', risk, 'n', n) order by bucket, n desc), '[]'::jsonb)
      from (
        select i.bucket,
               case when tt.type is not null then i.incident_type else '__other' end as type,
               case when tt.type is not null then coalesce(i.risk_category, 'none') else 'none' end as risk,
               count(*) n
        from inp i left join top_types tt on tt.type = i.incident_type
        group by 1, 2, 3) t),
    'series_area', (
      select coalesce(jsonb_agg(jsonb_build_object('bucket', bucket, 'area', area, 'n', n) order by bucket, area), '[]'::jsonb)
      from (select bucket, coalesce(area, 'Unknown') area, count(*) n from inp group by 1, 2) t),
    'series_client', (
      select coalesce(jsonb_agg(jsonb_build_object('bucket', bucket, 'client', client, 'n', n) order by bucket, client), '[]'::jsonb)
      from (select bucket, coalesce(client_name, 'Unknown') client, count(*) n from inp group by 1, 2) t),
    'type_totals', (
      select coalesce(jsonb_agg(jsonb_build_object('type', type, 'risk', risk, 'n', n) order by n desc, type), '[]'::jsonb)
      from type_totals),
    'series_type_all', (
      select coalesce(jsonb_agg(jsonb_build_object('bucket', bucket, 'type', incident_type, 'risk', risk, 'n', n) order by bucket, n desc), '[]'::jsonb)
      from (select bucket, incident_type, coalesce(risk_category, 'none') risk, count(*) n from inp group by 1, 2, 3) t),
    'top_sites', (
      select coalesce(jsonb_agg(jsonb_build_object('detachment_id', detachment_id, 'site', site_name, 'n', n) order by n desc), '[]'::jsonb)
      from (select detachment_id, site_name, count(*) n from inp group by 1, 2 order by n desc limit 10) t),
    'backlog_age', (
      select jsonb_build_object(
        'lt1d', count(*) filter (where age < interval '1 day'),
        'd1_3', count(*) filter (where age >= interval '1 day' and age < interval '3 days'),
        'd3_7', count(*) filter (where age >= interval '3 days' and age < interval '7 days'),
        'gt7',  count(*) filter (where age >= interval '7 days'))
      from (select now() - created_at as age from inp where review_status = 'pending') t),
    'turnaround', (
      select jsonb_build_object('buckets', coalesce(jsonb_agg(jsonb_build_object('k', k, 'approved', a, 'rejected', r) order by ord), '[]'::jsonb))
      from (
        select k, ord,
               count(*) filter (where review_status = 'approved') a,
               count(*) filter (where review_status = 'rejected') r
        from (
          select review_status,
                 case when t < interval '4 hours' then 'lt4h'
                      when t < interval '24 hours' then 'h4_24'
                      when t < interval '3 days' then 'd1_3'
                      when t < interval '7 days' then 'd3_7'
                      else 'gt7d' end as k,
                 case when t < interval '4 hours' then 1
                      when t < interval '24 hours' then 2
                      when t < interval '3 days' then 3
                      when t < interval '7 days' then 4
                      else 5 end as ord
          from (select review_status, decided_at - created_at as t from inp where decided_at is not null) x
        ) y group by k, ord) z),

    -- ============================ PR2 keys ============================
    -- One row per PHT day in range (zero days included, so the calendar has a
    -- square for every day). n is on the BASIS day, gd = guard-days that day.
    'daily', (
      select coalesce(jsonb_agg(jsonb_build_object('day', day, 'n', n, 'gd', gd, 'avg7', round(avg7::numeric, 2)) order by day), '[]'::jsonb)
      from (
        select ds.day, coalesce(c.n, 0) as n, coalesce(g.gd, 0) as gd,
               avg(coalesce(c.n, 0)) over (order by ds.day rows between 6 preceding and current row) as avg7
        from days ds
        left join (select basis_day, count(*) n from inp group by 1) c on c.basis_day = ds.day
        left join (select d, count(*) gd from gd group by 1) g on g.d = ds.day
      ) t),
    -- Every type, descending, with the running share (the 80 % cut is drawn client-side).
    'pareto', (
      select coalesce(jsonb_agg(jsonb_build_object('type', type, 'risk', risk, 'n', n, 'cum_share', round(cum::numeric / greatest(tot, 1), 4)) order by n desc, type), '[]'::jsonb)
      from (select type, risk, n, sum(n) over (order by n desc, type) cum, sum(n) over () tot from type_totals) t),
    -- Flat area/city/site rows; the client nests them (lib/uir-stats/where-when.ts nestAreaCity).
    'by_area_city', (
      select coalesce(jsonb_agg(jsonb_build_object('area', area, 'city', city, 'detachment_id', detachment_id, 'site', site, 'n', n, 'red_blue', rb, 'rejected', rej) order by n desc), '[]'::jsonb)
      from (select coalesce(area, 'Unknown') area, coalesce(city, 'Unknown') city, detachment_id, coalesce(site_name, 'Unknown') site,
                   count(*) n, count(*) filter (where risk_category in ('red','blue')) rb, count(*) filter (where review_status = 'rejected') rej
            from inp group by 1, 2, 3, 4) t),
    -- McDonald's only. Rows with region/pc null are the "no store record linked" bucket.
    'by_region_pc', (
      select coalesce(jsonb_agg(jsonb_build_object('region', region, 'pc', pc, 'n', n, 'red_blue', rb, 'rejected', rej, 'sites', sites) order by n desc), '[]'::jsonb)
      from (select mcdo_region region, mcdo_pc pc, count(*) n,
                   count(*) filter (where risk_category in ('red','blue')) rb,
                   count(*) filter (where review_status = 'rejected') rej,
                   count(distinct detachment_id) sites
            from inp where v_mcdo is not null and client_id = v_mcdo group by 1, 2) t),
    -- Every site in the filter, with what the ranking, quadrant, evidence and
    -- compare cards need. weighted = Blue 4 · Red 3 · Orange 2 · Green 1 (spec §5).
    'sites', (
      select coalesce(jsonb_agg(jsonb_build_object(
          'detachment_id', s.detachment_id, 'site', s.site, 'client', s.client, 'area', s.area, 'city', s.city,
          'n', s.n, 'red_blue', s.rb, 'rejected', s.rej, 'decided', s.dec, 'approved', s.appr, 'with_photo', s.ph,
          'store_side', s.store_side, 'weighted', s.weighted,
          'median_h', case when s.median_h is null then null else round(s.median_h::numeric, 1) end,
          'guard_days', coalesce(g.gd, 0), 'guards', coalesce(g.guards, 0)) order by s.n desc, s.site), '[]'::jsonb)
      from (
        select detachment_id, coalesce(site_name, 'Unknown') site, client_name client, area, city, count(*) n,
               count(*) filter (where risk_category in ('red','blue')) rb,
               count(*) filter (where review_status = 'rejected') rej,
               count(*) filter (where review_status in ('approved','rejected')) dec,
               count(*) filter (where review_status = 'approved') appr,
               count(*) filter (where has_photo) ph,
               count(*) filter (where guard_controllable = false) store_side,
               sum(case risk_category when 'blue' then 4 when 'red' then 3 when 'orange' then 2 when 'green' then 1 else 0 end) weighted,
               percentile_cont(0.5) within group (order by extract(epoch from decided_at - created_at) / 3600) filter (where decided_at is not null) median_h
        from inp group by 1, 2, 3, 4, 5) s
      left join (select detachment_id, count(*) gd, count(distinct guard_id) guards from gd_det group by 1) g
        on g.detachment_id = s.detachment_id),
    -- Same type at the same site, >= 3 UIRs, first and last >= 14 days apart (spec §5).
    'repeat_issues', (
      select coalesce(jsonb_agg(jsonb_build_object('detachment_id', detachment_id, 'site', site, 'type', type, 'risk', risk, 'n', n,
                                                   'first', first_day, 'last', last_day, 'span_days', span) order by n desc, span desc, site), '[]'::jsonb)
      from (select detachment_id, coalesce(site_name, 'Unknown') site, incident_type type,
                   coalesce(mode() within group (order by risk_category), 'none') risk,
                   count(*) n, min(incident_day) first_day, max(incident_day) last_day, (max(incident_day) - min(incident_day)) span
            from inp
            where detachment_id is not null and incident_type is not null
            group by 1, 2, 3
            having count(*) >= 3 and (max(incident_day) - min(incident_day)) >= 14) t),
    -- guard_controllable is nullable: guard = true, store = false, unknown = null.
    'controllable_by_type', (
      select coalesce(jsonb_agg(jsonb_build_object('type', type, 'risk', risk, 'guard', g, 'store', s, 'unknown', u) order by (g + s + u) desc, type), '[]'::jsonb)
      from (select incident_type type, coalesce(mode() within group (order by risk_category), 'none') risk,
                   count(*) filter (where guard_controllable = true) g,
                   count(*) filter (where guard_controllable = false) s,
                   count(*) filter (where guard_controllable is null) u
            from inp group by 1) t),
    -- ISO day of week 1 (Mon) .. 7 (Sun) on the incident time; guard-days per weekday alongside.
    'dow', (
      select coalesce(jsonb_agg(jsonb_build_object('dow', d.dow, 'n', coalesce(c.n, 0), 'guard_days', coalesce(g.gd, 0)) order by d.dow), '[]'::jsonb)
      from generate_series(1, 7) d(dow)
      left join (select incident_dow dow, count(*) n from inp group by 1) c on c.dow = d.dow
      left join (select extract(isodow from d)::int dow, count(*) gd from gd group by 1) g on g.dow = d.dow),
    -- Holiday vs non-holiday split, both sides with their guard-days so the client
    -- can compare per guard-day. top_types = what gets filed on holidays.
    'holidays', (
      select jsonb_build_object(
        'days',       (select count(*) from hd),
        'n',          (select count(*) from inp i where exists (select 1 from hd where hd.d = i.incident_day)),
        'guard_days', (select count(*) from gd g where exists (select 1 from hd where hd.d = g.d)),
        'other_days', (select count(*) from days) - (select count(*) from hd),
        'other_n',    (select count(*) from inp i where not exists (select 1 from hd where hd.d = i.incident_day)),
        'other_guard_days', (select count(*) from gd g where not exists (select 1 from hd where hd.d = g.d)),
        'top_types',  (select coalesce(jsonb_agg(jsonb_build_object('type', type, 'n', n) order by n desc), '[]'::jsonb)
                       from (select incident_type type, count(*) n from inp i
                             where exists (select 1 from hd where hd.d = i.incident_day)
                             group by 1 order by n desc limit 3) t))),
    -- Non-zero cells only; the client lays out the 7 x 24 grid.
    'hour_dow', (
      select coalesce(jsonb_agg(jsonb_build_object('dow', incident_dow, 'hour', incident_hour, 'n', n) order by incident_dow, incident_hour), '[]'::jsonb)
      from (select incident_dow, incident_hour, count(*) n from inp group by 1, 2) t),
    -- Report-quality counts. filed_within_2h = created_at - incident_date in [0, 2 h] (spec §5).
    'quality', (
      select jsonb_build_object(
        'total', count(*),
        'agency_notified', count(*) filter (where agency_notified),
        'with_photo', count(*) filter (where has_photo),
        'with_gps', count(*) filter (where has_gps),
        'filed_within_2h', count(*) filter (where created_at - incident_date between interval '0' and interval '2 hours'),
        'red_blue', count(*) filter (where risk_category in ('red','blue')),
        'red_blue_agency', count(*) filter (where risk_category in ('red','blue') and agency_notified))
      from inp),
    -- Reference-line markers for the daily trend: site go-lives (detachments.start_date,
    -- same place filters) and holidays in range.
    'markers', jsonb_build_object(
      'go_lives', (
        select coalesce(jsonb_agg(jsonb_build_object('day', d.start_date, 'site', d.name, 'detachment_id', d.id) order by d.start_date, d.name), '[]'::jsonb)
        from public.detachments d
        left join public.mcdo_stores m on m.detachment_id = d.id
        where d.start_date between v_from_d and v_to_d
          and (not v_scoped or d.id = any(coalesce(v_det_ids, '{}'::uuid[])))
          and (v_client is null or d.client_id = v_client)
          and (v_area   is null or d.area = v_area)
          and (v_city   is null or d.city = v_city)
          and (v_region is null or m.region = v_region)
          and (v_pc     is null or m.pc = v_pc)
          and (v_det    is null or d.id = v_det)),
      'holidays', (
        select coalesce(jsonb_agg(jsonb_build_object('day', h.date, 'name', h.name) order by h.date, h.name), '[]'::jsonb)
        from public.holidays h
        where h.date between v_from_d and v_to_d
          and (h.client_id is null or h.client_id = v_client)))
  ) into v_result;

  return v_result;
end;
$fn$;

-- create or replace keeps the PR1 grants; restated so a from-zero replay is explicit.
grant execute on function public.uir_stats_base(jsonb) to authenticated;
grant execute on function public.uir_stats(jsonb) to authenticated;
