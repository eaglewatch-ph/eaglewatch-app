-- 20260903120000_uir_stats_rpc.sql
-- UIR Statistics (spec: docs/superpowers/specs/2026-09-03-uir-stats-design.md §5-§6).
-- One SECURITY INVOKER function returns every aggregate for a filter set; a sibling
-- pages the same filtered rows for the CSV export. RLS on guard_uirs applies.

create index if not exists guard_uirs_incident_date_live_idx
  on public.guard_uirs (incident_date) where deleted_at is null;
create index if not exists guard_uirs_created_at_live_idx
  on public.guard_uirs (created_at) where deleted_at is null;

insert into public.app_settings (key, value) values
  ('uir_stats.target.per_guard_day',     '2'),
  ('uir_stats.target.within_24h',        '0.8'),
  ('uir_stats.target.photo_rate',        '0.9'),
  ('uir_stats.target.agency_notified_rb','1'),
  ('uir_stats.target.pending_alert',     '50')
on conflict (key) do nothing;

-- The filtered base set. Every filter in the spec's §4 table is applied here and
-- nowhere else, so the aggregates and the CSV rows can never disagree.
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
      nullif(p->>'photos','')::boolean as v_photos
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
           (b.incident_date at time zone 'Asia/Manila')::date as incident_day
    from public.uir_stats_base(p) b
  ),
  sa_of_det as (
    select ds.detachment_id, (array_agg(ds.employee_id order by e.full_name))[1] as sa_id
    from public.detachment_supervisors ds
    join public.employees e on e.id = ds.employee_id
    where ds.position = 'Security Assistant'
    group by ds.detachment_id
  ),
  -- guard-days: one row per (guard, PHT date) with a start sound-off, same scope + place filters
  gd as (
    select gs.guard_id, (gs.submitted_at at time zone 'Asia/Manila')::date as d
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
    group by 1, 2
  ),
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
  top_types as (select type from type_totals order by n desc, type limit 10)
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
        ) y group by k, ord) z)
  ) into v_result;

  return v_result;
end;
$fn$;

-- Rows for the CSV export: same filters, keyset-paged by id.
create or replace function public.uir_stats_rows(p jsonb, p_after uuid default null, p_limit int default 1000)
returns setof jsonb
language sql stable security invoker set search_path = public
as $fn$
  select jsonb_build_object(
    'id', b.id, 'uir_ref', u.uir_ref,
    'incident_at', b.incident_date, 'submitted_at', b.created_at, 'decided_at', b.decided_at,
    'status', b.review_status, 'risk', coalesce(b.risk_category, 'none'), 'type', b.incident_type,
    'client', b.client_name, 'area', b.area, 'city', b.city, 'region', b.mcdo_region, 'pc', b.mcdo_pc,
    'site', b.site_name, 'sa', sa.full_name, 'guard_code', e.guard_code,
    'agency_notified', b.agency_notified, 'guard_controllable', b.guard_controllable,
    'photo_count', coalesce(array_length(u.photo_urls, 1), 0) + (case when u.photo_url is not null then 1 else 0 end),
    'latitude', u.latitude, 'longitude', u.longitude,
    'turnaround_hours', case when b.decided_at is null then null else round(extract(epoch from b.decided_at - b.created_at) / 3600.0, 1) end,
    'rejection_reason', b.rejection_reason,
    'who', u.who_text, 'what', u.what_text, 'when', u.when_text, 'where', u.where_text, 'why', u.why_text, 'how', u.how_text,
    'actions_taken', u.actions_taken)
  from public.uir_stats_base(p) b
  join public.guard_uirs u on u.id = b.id
  left join public.employees e  on e.id = b.guard_id
  left join public.employees sa on sa.id = b.sa_id
  where (p_after is null or b.id > p_after)
  order by b.id
  limit greatest(1, least(p_limit, 1000));
$fn$;

-- Distinct deciders with names (admin filter). SECURITY INVOKER; profiles RLS applies.
create or replace function public.uir_stats_reviewers()
returns table (id uuid, name text)
language sql stable security invoker set search_path = public
as $fn$
  select p.id, p.full_name as name
  from public.profiles p
  where p.id in (
    select coalesce(u.approved_by, u.rejected_by, u.reviewer_id)
    from public.guard_uirs u where u.deleted_at is null and u.review_status <> 'pending')
  order by p.full_name;
$fn$;
grant execute on function public.uir_stats_reviewers() to authenticated;

grant execute on function public.uir_stats_base(jsonb) to authenticated;
grant execute on function public.uir_stats(jsonb) to authenticated;
grant execute on function public.uir_stats_rows(jsonb, uuid, int) to authenticated;
