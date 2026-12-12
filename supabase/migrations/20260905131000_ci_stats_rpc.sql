-- 20260905130000_ci_stats_rpc.sql
-- Critical Incident Statistics (spec: docs/superpowers/specs/2026-09-04-ci-stats-design.md §5–§6, §11).
-- ci_stats_base applies every §4 filter once; ci_stats (period aggregates),
-- ci_stats_now (the live board) and ci_stats_rows (keyset rows) all read it, so
-- no two numbers on the page can disagree. All SECURITY INVOKER: sa_critical_incidents
-- RLS applies as written, which today resolves to org-wide read for admin,
-- supervisor and sa roles (every SA profile on prod also carries 'supervisor')
-- and to zero rows for a plain guard — not a per-SA "own cases" scope. Do not
-- change that policy here; it is a separate PR if the owner wants SAs scoped to
-- cases they filed or own. A profile name the viewer cannot read comes back
-- null and renders as "Owner" / "SA".
-- Targets arrive in p.targets (app_settings is admin-RLS, so the page reads them
-- with the admin client and passes them in); every target defaults here.

create index if not exists sa_critical_incidents_incident_date_live_idx
  on public.sa_critical_incidents (incident_date) where deleted_at is null;
create index if not exists sa_critical_incidents_created_at_live_idx
  on public.sa_critical_incidents (created_at) where deleted_at is null;
create index if not exists sa_critical_incidents_resolved_at_live_idx
  on public.sa_critical_incidents (resolved_at) where deleted_at is null;

insert into public.app_settings (key, value) values
  ('ci_stats.target.resolve_days',          '14'),
  ('ci_stats.target.resolved_within_share', '0.8'),
  ('ci_stats.target.email_days',            '2'),
  ('ci_stats.target.filed_within_24h',      '0.8'),
  ('ci_stats.target.cctv_form',             '1'),
  ('ci_stats.target.photo_rate',            '0.9'),
  ('ci_stats.target.time_spent',            '1'),
  ('ci_stats.delivery_lag_from',            '2026-08-21')
on conflict (key) do nothing;

-- ---------------------------------------------------------------------------
-- The delivery lookup is SECURITY DEFINER on purpose. email_delivery_events is
-- readable only by super_admin/department_manager (4 of 11 admins), but every
-- real reader in the app already goes through the service role
-- (lib/notifications/delivery-status.ts, the Resend webhook, the purge cron),
-- so that policy gates a path nothing uses. Rather than widen table read — those
-- rows carry recipient addresses and bounce messages — this exposes exactly one
-- derived value. ci_stats_base stays INVOKER, so incident RLS still decides which
-- rows exist; this is only ever called with a messageId from a row the caller can
-- already see.
-- ---------------------------------------------------------------------------
create or replace function public.ci_delivery_status(p_message_id text)
returns text
language sql stable security definer set search_path = public
as $fn$
  select e.event_type
  from public.email_delivery_events e
  where p_message_id is not null and e.provider_message_id = p_message_id
  order by array_position(array['failed','bounced','complained','delivery_delayed','delivered','sent'], e.event_type) nulls last,
           e.occurred_at desc
  limit 1
$fn$;
grant execute on function public.ci_delivery_status(text) to authenticated, service_role;

-- ---------------------------------------------------------------------------
-- The filtered set. Every §4 filter is applied here and nowhere else.
-- Stage: unresolved → open, resolved → resolved (awaiting email), email_sent → emailed.
-- Delivery status: the latest email_delivery_events row for the last send's
-- messageId, precedence failed > bounced > complained > delivery_delayed > delivered > sent;
-- 'no_record' for an emailed row with no event (sends before 17 Aug 2026).
-- ---------------------------------------------------------------------------
create or replace function public.ci_stats_base(p jsonb)
returns table (
  id uuid, incident_ref text, status text, stage text, review_status text,
  risk text, incident_type text, criticality int, agency_rating int, guard_rating int,
  incident_date timestamptz, created_at timestamptz, resolved_at timestamptz, reviewed_at timestamptz, last_emailed_at timestamptz,
  cctv_requested_at timestamptz, cctv_form_uploaded_at timestamptz, cctv_given_at timestamptz,
  basis_ts timestamptz,
  cctv_requested boolean, cctv_form boolean, cctv_given boolean,
  photo_count int, video_count int, has_gps boolean, time_spent_mins int,
  sa_id uuid, submitted_by uuid, assigned_to uuid, resolved_by uuid,
  client_id uuid, client_name text, area text, city text, detachment_id uuid, site_name text,
  mcdo_region text, mcdo_pc text, delivery_status text, resent boolean
)
language sql stable security invoker set search_path = public
as $fn$
  with args as (
    select
      ((p->>'from') || 'T00:00:00+08:00')::timestamptz     as v_from,
      ((p->>'to')   || 'T23:59:59.999+08:00')::timestamptz as v_to,
      coalesce(nullif(p->>'basis',''), 'incident')         as v_basis,
      coalesce((select array_agg(x) from jsonb_array_elements_text(p->'stage') x), array['open','resolved','emailed']) as v_stages,
      (select array_agg(x) from jsonb_array_elements_text(p->'risk') x)  as v_risk,
      coalesce(nullif(p->>'crit_min','')::int, 1)  as v_crit_min,
      coalesce(nullif(p->>'crit_max','')::int, 10) as v_crit_max,
      (select array_agg(x) from jsonb_array_elements_text(p->'type') x)  as v_types,
      nullif(p->>'client','')::uuid   as v_client,
      nullif(p->>'area','')           as v_area,
      nullif(p->>'city','')           as v_city,
      nullif(p->>'region','')         as v_region,
      nullif(p->>'pc','')             as v_pc,
      nullif(p->>'det','')::uuid      as v_det,
      nullif(p->>'sa','')::uuid       as v_sa,
      nullif(p->>'owner','')::uuid    as v_owner,
      nullif(p->>'resolver','')::uuid as v_resolver,
      nullif(p->>'cctv','')           as v_cctv,
      nullif(p->>'photos','')::boolean as v_photos,
      nullif(p->>'video','')::boolean  as v_video
  ),
  base as (
    select c.id, c.incident_ref, c.status, c.review_status, c.risk_category, c.incident_type,
           c.criticality_rating, c.agency_rating, c.guard_rating,
           c.incident_date, c.created_at, c.resolved_at, c.reviewed_at, c.last_emailed_at,
           c.cctv_requested_at, c.cctv_form_uploaded_at, c.cctv_given_at,
           c.cctv_requested, (c.cctv_form_url is not null) as cctv_form, c.cctv_given_to_police,
           coalesce(array_length(c.photo_urls, 1), 0) as photo_n,
           coalesce(array_length(c.video_urls, 1), 0) as video_n,
           (c.latitude is not null) as has_gps, c.time_spent_mins,
           c.sa_id, c.submitted_by, c.assigned_to, c.resolved_by, c.detachment_id,
           case c.status when 'unresolved' then 'open' when 'resolved' then 'resolved' else 'emailed' end as stage,
           d.client_id, cl.name as client_name, d.area, d.city, d.name as site_name,
           m.region as mcdo_region, m.pc as mcdo_pc,
           case when c.status <> 'email_sent' then null
                else coalesce(public.ci_delivery_status(c.last_email_recipients->>'messageId'), 'no_record') end as delivery_status,
           (c.last_emailed_at is not null and c.reviewed_at is not null
              and c.last_emailed_at > c.reviewed_at + interval '1 minute') as resent
    from public.sa_critical_incidents c
    left join public.detachments d on d.id = c.detachment_id
    left join public.clients cl on cl.id = d.client_id
    left join public.mcdo_stores m on m.detachment_id = c.detachment_id
    where c.deleted_at is null
  )
  select b.id, b.incident_ref, b.status, b.stage, b.review_status,
         b.risk_category, b.incident_type, b.criticality_rating::int, b.agency_rating::int, b.guard_rating::int,
         b.incident_date, b.created_at, b.resolved_at, b.reviewed_at, b.last_emailed_at,
         b.cctv_requested_at, b.cctv_form_uploaded_at, b.cctv_given_at,
         case a.v_basis when 'filed' then b.created_at when 'resolved' then b.resolved_at
                        when 'emailed' then b.reviewed_at else b.incident_date end as basis_ts,
         b.cctv_requested, b.cctv_form, b.cctv_given_to_police,
         b.photo_n, b.video_n, b.has_gps, b.time_spent_mins,
         b.sa_id, b.submitted_by, b.assigned_to, b.resolved_by,
         b.client_id, b.client_name, b.area, b.city, b.detachment_id, b.site_name,
         b.mcdo_region, b.mcdo_pc, b.delivery_status, b.resent
  from base b cross join args a
  where b.stage = any(a.v_stages)
    and (a.v_risk  is null or b.risk_category = any(a.v_risk))
    and ((a.v_crit_min <= 1 and a.v_crit_max >= 10) or b.criticality_rating between a.v_crit_min and a.v_crit_max)
    and (a.v_types is null or b.incident_type = any(a.v_types))
    and (a.v_client   is null or b.client_id = a.v_client)
    and (a.v_area     is null or b.area = a.v_area)
    and (a.v_city     is null or b.city = a.v_city)
    and (a.v_region   is null or b.mcdo_region = a.v_region)
    and (a.v_pc       is null or b.mcdo_pc = a.v_pc)
    and (a.v_det      is null or b.detachment_id = a.v_det)
    and (a.v_sa       is null or b.sa_id = a.v_sa)
    and (a.v_owner    is null or coalesce(b.assigned_to, b.resolved_by) = a.v_owner)
    and (a.v_resolver is null or b.resolved_by = a.v_resolver)
    and (a.v_cctv is null
         or (a.v_cctv = 'requested'   and b.cctv_requested)
         or (a.v_cctv = 'form'        and b.cctv_form)
         or (a.v_cctv = 'given'       and b.cctv_given_to_police)
         or (a.v_cctv = 'outstanding' and b.cctv_requested and not b.cctv_given_to_police))
    and (a.v_photos is null or (b.photo_n > 0) = a.v_photos)
    and (a.v_video  is null or (b.video_n > 0) = a.v_video)
    and (case a.v_basis when 'filed' then b.created_at when 'resolved' then b.resolved_at
                        when 'emailed' then b.reviewed_at else b.incident_date end) between a.v_from and a.v_to;
$fn$;

-- ---------------------------------------------------------------------------
-- Every period aggregate for a filter set, in one call.
-- ---------------------------------------------------------------------------
create or replace function public.ci_stats(p jsonb)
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
  v_client uuid := nullif(p->>'client','')::uuid;
  v_area   text := nullif(p->>'area','');
  v_city   text := nullif(p->>'city','');
  v_region text := nullif(p->>'region','');
  v_pc     text := nullif(p->>'pc','');
  v_det    uuid := nullif(p->>'det','')::uuid;
  v_sa     uuid := nullif(p->>'sa','')::uuid;
  v_resolve_days numeric := coalesce(nullif(p->'targets'->>'resolve_days','')::numeric, 14);
  v_email_days   numeric := coalesce(nullif(p->'targets'->>'email_days','')::numeric, 2);
  v_lag_from     date    := coalesce(nullif(p->'targets'->>'delivery_lag_from','')::date, '2026-08-21');
  v_result jsonb;
begin
  if v_from_d is null or v_to_d is null then
    raise exception 'ci_stats: from and to are required (YYYY-MM-DD)';
  end if;
  if (v_to_d - v_from_d) > 3660 then
    raise exception 'ci_stats: date range too wide (% days, max 3660)', v_to_d - v_from_d;
  end if;
  if v_by not in ('day','week','month') then v_by := 'month'; end if;
  v_from := (v_from_d::text || 'T00:00:00+08:00')::timestamptz;
  v_to   := (v_to_d::text   || 'T23:59:59.999+08:00')::timestamptz;

  with inp as materialized (
    select b.*,
           (date_trunc(v_by, b.basis_ts at time zone 'Asia/Manila'))::date as bucket,
           (b.incident_date at time zone 'Asia/Manila')          as incident_local,
           (b.incident_date at time zone 'Asia/Manila')::date    as incident_day,
           extract(epoch from b.resolved_at - b.created_at) / 86400.0 as ttr_d,
           extract(epoch from now() - b.created_at) / 86400.0         as age_d,
           case when b.resolved_at is not null and b.reviewed_at is not null and b.resolved_at >= v_lag_from
                then extract(epoch from b.reviewed_at - b.resolved_at) / 86400.0 end as lag_d,
           extract(epoch from b.created_at - b.incident_date) / 3600.0 as filing_lag_h,
           case when b.criticality is null then null when b.criticality <= 3 then 'minor' when b.criticality <= 6 then 'moderate'
                when b.criticality <= 8 then 'serious' else 'severe' end as band,
           coalesce(b.assigned_to, b.resolved_by) as owner_id
    from public.ci_stats_base(p) b
  ),
  sa_of_det as (
    select ds.detachment_id, (array_agg(ds.employee_id order by e.full_name))[1] as sa_id
    from public.detachment_supervisors ds
    join public.employees e on e.id = ds.employee_id
    where ds.position = 'Security Assistant'
    group by ds.detachment_id
  ),
  -- guard-days: one (guard, PHT date) with a start sound-off, same place filters (UIR rule)
  gd as (
    select gs.guard_id, (gs.submitted_at at time zone 'Asia/Manila')::date as d
    from public.guard_soundoffs gs
    left join public.detachments dd on dd.id = gs.detachment_id
    left join public.mcdo_stores mm on mm.detachment_id = gs.detachment_id
    left join sa_of_det ss on ss.detachment_id = gs.detachment_id
    where gs.type = 'start'
      and gs.submitted_at between v_from and v_to
      and (v_client is null or dd.client_id = v_client)
      and (v_area   is null or dd.area = v_area)
      and (v_city   is null or dd.city = v_city)
      and (v_region is null or mm.region = v_region)
      and (v_pc     is null or mm.pc = v_pc)
      and (v_det    is null or gs.detachment_id = v_det)
      and (v_sa     is null or ss.sa_id = v_sa)
    group by 1, 2
  ),
  names_sa as (select e.id, e.full_name from public.employees e where e.id in (select sa_id from inp)),
  names_u  as (select pr.id, pr.full_name from public.profiles pr where pr.id in (select owner_id from inp union select resolved_by from inp)),
  type_totals as (
    select incident_type as type, coalesce(mode() within group (order by risk), 'none') as risk, count(*) as n
    from inp group by 1
  ),
  top_types as (select type from type_totals order by n desc, type limit 6),
  periods as (
    select distinct bucket from inp
  ),
  hol as (
    select h.date, h.name from public.holidays h
    where h.date between v_from_d and v_to_d and (h.client_id is null or h.client_id = v_client)
  ),
  site_recipient as (
    select d.id as detachment_id,
           (coalesce(array_length(d.client_email_recipients, 1), 0) > 0
            or coalesce(array_length(cl.client_email_recipients, 1), 0) > 0) as has_recipient
    from public.detachments d left join public.clients cl on cl.id = d.client_id
    where d.id in (select detachment_id from inp where detachment_id is not null)
  )
  select jsonb_build_object(
    'meta', jsonb_build_object(
      'from', v_from_d, 'to', v_to_d, 'basis', v_basis, 'by', v_by, 'generated_at', now(),
      'row_count', (select count(*) from inp), 'guard_days', (select count(*) from gd),
      'targets', jsonb_build_object('resolve_days', v_resolve_days, 'email_days', v_email_days, 'delivery_lag_from', v_lag_from),
      'no_site_excluded', case when v_client is null then 0 else
        (select count(*) from public.sa_critical_incidents x where x.deleted_at is null and x.detachment_id is null) end),
    'kpis', (
      select jsonb_build_object(
        'total',          count(*),
        'open',           count(*) filter (where stage = 'open'),
        'resolved',       count(*) filter (where stage = 'resolved'),
        'emailed',        count(*) filter (where stage = 'emailed'),
        'resolved_any',   count(*) filter (where stage <> 'open'),
        'sites',          count(distinct detachment_id),
        'sas',            count(distinct sa_id),
        'red_blue',       count(*) filter (where risk in ('red','blue')),
        'guard_days',     (select count(*) from gd),
        'resolved_n',     count(*) filter (where ttr_d is not null),
        'ttr_p50_d',      percentile_cont(0.5) within group (order by ttr_d) filter (where ttr_d is not null),
        'ttr_p90_d',      percentile_cont(0.9) within group (order by ttr_d) filter (where ttr_d is not null),
        'within_target',  count(*) filter (where ttr_d is not null and ttr_d <= v_resolve_days),
        'lag_n',          count(*) filter (where lag_d is not null),
        'lag_p50_d',      percentile_cont(0.5) within group (order by lag_d) filter (where lag_d is not null),
        'lag_within',     count(*) filter (where lag_d is not null and lag_d <= v_email_days),
        'filed_within_24h', count(*) filter (where filing_lag_h <= 24),
        'filing_lag_p50_h', percentile_cont(0.5) within group (order by filing_lag_h),
        'with_photo',     count(*) filter (where photo_count > 0),
        'with_video',     count(*) filter (where video_count > 0),
        'with_gps',       count(*) filter (where has_gps),
        'time_spent_filled', count(*) filter (where time_spent_mins is not null),
        'hours_claimed',  round(coalesce(sum(time_spent_mins), 0) / 60.0, 1),
        'median_crit',    percentile_cont(0.5) within group (order by criticality) filter (where criticality is not null),
        'median_agency',  percentile_cont(0.5) within group (order by agency_rating) filter (where agency_rating is not null),
        'median_guard',   percentile_cont(0.5) within group (order by guard_rating) filter (where guard_rating is not null),
        'serious',        count(*) filter (where criticality >= 7),
        'serious_no_response', count(*) filter (where criticality >= 7 and agency_rating <= 3),
        'guard_controllable',  count(*) filter (where guard_rating >= 7),
        'cctv_requested', count(*) filter (where cctv_requested),
        'cctv_form',      count(*) filter (where cctv_form),
        'cctv_given',     count(*) filter (where cctv_given),
        'cctv_outstanding', count(*) filter (where cctv_requested and not cctv_given),
        'given_no_form',  count(*) filter (where cctv_given and not cctv_form),
        'open_past_target', count(*) filter (where stage = 'open' and age_d > v_resolve_days),
        'open_past_30d',  count(*) filter (where stage = 'open' and age_d > 30),
        'oldest_open_days', coalesce(max(age_d) filter (where stage = 'open'), 0),
        'oldest_open_ref',  (select incident_ref from inp where stage = 'open' order by created_at limit 1),
        'oldest_open_site', (select site_name from inp where stage = 'open' order by created_at limit 1),
        'median_open_age_d', percentile_cont(0.5) within group (order by age_d) filter (where stage = 'open')
      ) from inp),
    'stage_split', (select jsonb_build_object(
        'open', count(*) filter (where stage = 'open'), 'resolved', count(*) filter (where stage = 'resolved'), 'emailed', count(*) filter (where stage = 'emailed')) from inp),
    'series_stage', (select coalesce(jsonb_agg(jsonb_build_object('bucket', bucket, 'stage', stage, 'n', n) order by bucket, stage), '[]'::jsonb)
        from (select bucket, stage, count(*) n from inp group by 1, 2) t),
    'series_risk', (select coalesce(jsonb_agg(jsonb_build_object('bucket', bucket, 'risk', risk, 'n', n) order by bucket, risk), '[]'::jsonb)
        from (select bucket, risk, count(*) n from inp group by 1, 2) t),
    'series_type', (select coalesce(jsonb_agg(jsonb_build_object('bucket', bucket, 'type', type, 'risk', risk, 'n', n) order by bucket, n desc), '[]'::jsonb)
        from (select i.bucket, case when tt.type is not null then i.incident_type else '__other' end as type,
                     case when tt.type is not null then i.risk else 'none' end as risk, count(*) n
              from inp i left join top_types tt on tt.type = i.incident_type group by 1, 2, 3) t),
    'series_type_all', (select coalesce(jsonb_agg(jsonb_build_object('bucket', bucket, 'type', incident_type, 'risk', risk, 'n', n) order by bucket, n desc), '[]'::jsonb)
        from (select bucket, incident_type, risk, count(*) n from inp group by 1, 2, 3) t),
    'series_area', (select coalesce(jsonb_agg(jsonb_build_object('bucket', bucket, 'area', area, 'n', n) order by bucket, area), '[]'::jsonb)
        from (select bucket, coalesce(area, 'Unknown') area, count(*) n from inp group by 1, 2) t),
    'series_client', (select coalesce(jsonb_agg(jsonb_build_object('bucket', bucket, 'client', client, 'n', n) order by bucket, client), '[]'::jsonb)
        from (select bucket, coalesce(client_name, 'Unknown') client, count(*) n from inp group by 1, 2) t),
    'type_totals', (select coalesce(jsonb_agg(jsonb_build_object('type', type, 'risk', risk, 'n', n) order by n desc, type), '[]'::jsonb) from type_totals),
    'crit_hist',   (select jsonb_build_object('counts', (select jsonb_agg(coalesce(c, 0) order by v) from generate_series(1, 10) v left join (select criticality k, count(*) c from inp group by 1) h on h.k = v),
                                              'median', percentile_cont(0.5) within group (order by criticality) filter (where criticality is not null), 'n', count(criticality)) from inp),
    'agency_hist', (select jsonb_build_object('counts', (select jsonb_agg(coalesce(c, 0) order by v) from generate_series(1, 10) v left join (select agency_rating k, count(*) c from inp group by 1) h on h.k = v),
                                              'median', percentile_cont(0.5) within group (order by agency_rating) filter (where agency_rating is not null), 'n', count(agency_rating)) from inp),
    'guard_hist',  (select jsonb_build_object('counts', (select jsonb_agg(coalesce(c, 0) order by v) from generate_series(1, 10) v left join (select guard_rating k, count(*) c from inp group by 1) h on h.k = v),
                                              'median', percentile_cont(0.5) within group (order by guard_rating) filter (where guard_rating is not null), 'n', count(guard_rating)) from inp),
    'crit_by_period', (select coalesce(jsonb_agg(jsonb_build_object('bucket', bucket, 'median', med, 'n', n) order by bucket), '[]'::jsonb)
        from (select bucket, percentile_cont(0.5) within group (order by criticality) med, count(criticality) n from inp group by 1) t),
    'quadrant', (select coalesce(jsonb_agg(jsonb_build_object('id', id, 'ref', incident_ref, 'crit', criticality, 'agency', agency_rating, 'type', incident_type, 'site', site_name, 'detachment_id', detachment_id, 'risk', risk) order by created_at), '[]'::jsonb)
        from (select * from inp where criticality is not null and agency_rating is not null limit 5000) q),
    'guard_ctrl_by_type', (select coalesce(jsonb_agg(jsonb_build_object('type', type, 'n', n, 'controllable', c) order by n desc), '[]'::jsonb)
        from (select incident_type type, count(*) n, count(*) filter (where guard_rating >= 7) c from inp where guard_rating is not null group by 1) t),
    'cctv', jsonb_build_object(
      'funnel', (select jsonb_build_object('requested', count(*) filter (where cctv_requested), 'form', count(*) filter (where cctv_requested and cctv_form), 'given', count(*) filter (where cctv_given)) from inp),
      'by_type', (select coalesce(jsonb_agg(jsonb_build_object('type', type, 'requested', r, 'form', f, 'given', g) order by r desc), '[]'::jsonb)
          from (select incident_type type, count(*) filter (where cctv_requested) r, count(*) filter (where cctv_requested and cctv_form) f, count(*) filter (where cctv_given) g from inp group by 1 having count(*) filter (where cctv_requested) > 0) t),
      'by_period', (select coalesce(jsonb_agg(jsonb_build_object('bucket', bucket, 'requested', r, 'given', g) order by bucket), '[]'::jsonb)
          from (select bucket, count(*) filter (where cctv_requested) r, count(*) filter (where cctv_given) g from inp group by 1) t),
      'lag_form_p50_d',  (select percentile_cont(0.5) within group (order by extract(epoch from cctv_form_uploaded_at - cctv_requested_at) / 86400.0) from inp where cctv_form_uploaded_at is not null and cctv_requested_at is not null),
      'lag_given_p50_d', (select percentile_cont(0.5) within group (order by extract(epoch from cctv_given_at - cctv_requested_at) / 86400.0) from inp where cctv_given_at is not null and cctv_requested_at is not null),
      'unknown_dates', (select count(*) from inp where cctv_requested and cctv_requested_at is null),
      'outstanding', (select coalesce(jsonb_agg(jsonb_build_object('id', id, 'ref', incident_ref, 'site', site_name, 'detachment_id', detachment_id, 'stage', stage, 'requested_at', cctv_requested_at,
            'days_since', case when cctv_requested_at is null then null else round(extract(epoch from now() - cctv_requested_at) / 86400.0) end, 'form', cctv_form) order by cctv_requested_at nulls first), '[]'::jsonb)
          from inp where cctv_requested and not cctv_given),
      'given_no_form', (select coalesce(jsonb_agg(jsonb_build_object('id', id, 'ref', incident_ref, 'site', site_name, 'detachment_id', detachment_id) order by created_at), '[]'::jsonb) from inp where cctv_given and not cctv_form)
    ),
    'resolution', jsonb_build_object(
      'ttr_buckets', (select jsonb_build_object(
          'lt1', count(*) filter (where ttr_d < 1), 'd1_3', count(*) filter (where ttr_d >= 1 and ttr_d < 3), 'd3_7', count(*) filter (where ttr_d >= 3 and ttr_d < 7),
          'd7_14', count(*) filter (where ttr_d >= 7 and ttr_d < 14), 'd14_30', count(*) filter (where ttr_d >= 14 and ttr_d < 30), 'gt30', count(*) filter (where ttr_d >= 30)) from inp where ttr_d is not null),
      'by_band', (select coalesce(jsonb_agg(jsonb_build_object('band', band, 'n', n, 'p50', p50, 'within_target', w) order by array_position(array['minor','moderate','serious','severe'], band)), '[]'::jsonb)
          from (select band, count(*) n, percentile_cont(0.5) within group (order by ttr_d) p50, count(*) filter (where ttr_d <= v_resolve_days) w from inp where ttr_d is not null and band is not null group by 1) t),
      'flow', (select coalesce(jsonb_agg(jsonb_build_object('bucket', pb.bucket, 'new', nw.n, 'resolved', rs.n, 'open_at_end', oe.n) order by pb.bucket), '[]'::jsonb)
          from (select generate_series(date_trunc(v_by, v_from_d::timestamp), date_trunc(v_by, v_to_d::timestamp), ('1 ' || v_by)::interval)::date as bucket) pb
          cross join lateral (select count(*) n from inp i where date_trunc(v_by, i.created_at at time zone 'Asia/Manila')::date = pb.bucket) nw
          cross join lateral (select count(*) n from inp i where i.resolved_at is not null and date_trunc(v_by, i.resolved_at at time zone 'Asia/Manila')::date = pb.bucket) rs
          cross join lateral (
            select count(*) n from public.sa_critical_incidents x
            where x.deleted_at is null
              and x.created_at < (pb.bucket + ('1 ' || v_by)::interval)::timestamp at time zone 'Asia/Manila'
              and (x.resolved_at is null or x.resolved_at >= (pb.bucket + ('1 ' || v_by)::interval)::timestamp at time zone 'Asia/Manila')
              and (v_client is null or exists (select 1 from public.detachments d where d.id = x.detachment_id and d.client_id = v_client))
              and (v_det is null or x.detachment_id = v_det)) oe)
    ),
    'delivery', jsonb_build_object(
      'status', (select jsonb_build_object('delivered', count(*) filter (where delivery_status = 'delivered'), 'sent', count(*) filter (where delivery_status = 'sent'),
          'delivery_delayed', count(*) filter (where delivery_status = 'delivery_delayed'), 'bounced', count(*) filter (where delivery_status = 'bounced'),
          'complained', count(*) filter (where delivery_status = 'complained'),
          'failed', count(*) filter (where delivery_status = 'failed'), 'no_record', count(*) filter (where delivery_status = 'no_record')) from inp where stage = 'emailed'),
      'resends', (select count(*) from inp where resent),
      'awaiting', (select coalesce(jsonb_agg(jsonb_build_object('id', id, 'ref', incident_ref, 'site', site_name, 'detachment_id', detachment_id, 'resolved_at', resolved_at,
          'days', round(extract(epoch from now() - resolved_at) / 86400.0, 1)) order by resolved_at), '[]'::jsonb) from inp where stage = 'resolved'),
      'share_issued', (select count(*) from public.ci_share_tokens t where t.critical_incident_id in (select id from inp)),
      'share_opened', (select count(*) from public.ci_share_tokens t where t.last_seen_at is not null and t.critical_incident_id in (select id from inp)),
      'sites_without_recipient', (select count(*) from site_recipient where not has_recipient)
    ),
    'by_area_city', (select coalesce(jsonb_agg(jsonb_build_object('area', area, 'city', city, 'n', n, 'open', o) order by area, n desc), '[]'::jsonb)
        from (select coalesce(area, 'No site') area, coalesce(city, '—') city, count(*) n, count(*) filter (where stage = 'open') o from inp group by 1, 2) t),
    'by_region_pc', (select coalesce(jsonb_agg(jsonb_build_object('region', region, 'pc', pc, 'n', n, 'open', o) order by region nulls last, n desc), '[]'::jsonb)
        from (select mcdo_region region, mcdo_pc pc, count(*) n, count(*) filter (where stage = 'open') o from inp group by 1, 2) t),
    'sites', (select coalesce(jsonb_agg(jsonb_build_object('detachment_id', detachment_id, 'site', site, 'n', n, 'open', o, 'median_crit', mc, 'oldest_open_days', od, 'photo_rate', pr) order by n desc), '[]'::jsonb)
        from (select detachment_id, coalesce(site_name, 'No site') site, count(*) n, count(*) filter (where stage = 'open') o,
                     percentile_cont(0.5) within group (order by criticality) mc, coalesce(max(age_d) filter (where stage = 'open'), 0) od,
                     round(count(*) filter (where photo_count > 0)::numeric / count(*), 2) pr
              from inp group by 1, 2) t),
    'repeat_sites', (select coalesce(jsonb_agg(jsonb_build_object('detachment_id', detachment_id, 'site', site, 'n', n, 'open', o, 'same_type', st, 'top_type', tt, 'span_days', sd) order by n desc), '[]'::jsonb)
        from (select detachment_id, site_name site, count(*) n, count(*) filter (where stage = 'open') o,
                     (max(tc) >= 2) st, (array_agg(incident_type order by tc desc))[1] tt,
                     (max(incident_day) - min(incident_day)) sd
              from (select i.*, count(*) over (partition by i.detachment_id, i.incident_type) tc from inp i where i.detachment_id is not null) x
              group by 1, 2 having count(*) >= 2) t),
    'calendar', (select coalesce(jsonb_agg(jsonb_build_object('day', d, 'n', n) order by d), '[]'::jsonb) from (select incident_day d, count(*) n from inp group by 1) t),
    'hour_bands', (select jsonb_agg(coalesce(c, 0) order by b) from generate_series(0, 5) b
        left join (select floor(extract(hour from incident_local) / 4)::int k, count(*) c from inp group by 1) h on h.k = b),
    'hour_dow', (select coalesce(jsonb_agg(jsonb_build_object('dow', dow, 'hour', hr, 'n', n)), '[]'::jsonb)
        from (select extract(isodow from incident_local)::int dow, extract(hour from incident_local)::int hr, count(*) n from inp group by 1, 2) t),
    'dow', (select jsonb_agg(coalesce(c, 0) order by d) from generate_series(1, 7) d left join (select extract(isodow from incident_local)::int k, count(*) c from inp group by 1) h on h.k = d),
    'holidays', (select jsonb_build_object(
        'holiday_n', (select count(*) from inp where incident_day in (select date from hol)),
        'holiday_days', (select count(*) from hol),
        'other_n', (select count(*) from inp where incident_day not in (select date from hol)),
        'other_days', greatest(0, (v_to_d - v_from_d + 1) - (select count(*) from hol)))),
    'quality', (select jsonb_build_object(
        'filed_within_24h', count(*) filter (where filing_lag_h <= 24), 'photos', count(*) filter (where photo_count > 0), 'video', count(*) filter (where video_count > 0),
        'gps', count(*) filter (where has_gps), 'time_spent', count(*) filter (where time_spent_mins is not null),
        'cctv_form_num', count(*) filter (where cctv_requested and cctv_form), 'cctv_form_den', count(*) filter (where cctv_requested), 'total', count(*)) from inp),
    'filing_lag_hist', (select jsonb_build_object('lt2h', count(*) filter (where filing_lag_h < 2), 'h2_24', count(*) filter (where filing_lag_h >= 2 and filing_lag_h <= 24),
        'd1_3', count(*) filter (where filing_lag_h > 24 and filing_lag_h <= 72), 'd3_7', count(*) filter (where filing_lag_h > 72 and filing_lag_h <= 168), 'gt7', count(*) filter (where filing_lag_h > 168)) from inp),
    'evidence_by_site', (select coalesce(jsonb_agg(jsonb_build_object('detachment_id', detachment_id, 'site', site, 'n', n, 'photo_rate', pr, 'video_rate', vr, 'gps_rate', gr) order by n desc), '[]'::jsonb)
        from (select detachment_id, coalesce(site_name, 'No site') site, count(*) n,
                     round(count(*) filter (where photo_count > 0)::numeric / count(*), 2) pr, round(count(*) filter (where video_count > 0)::numeric / count(*), 2) vr, round(count(*) filter (where has_gps)::numeric / count(*), 2) gr
              from inp group by 1, 2) t),
    'by_sa', (select coalesce(jsonb_agg(jsonb_build_object('sa_id', sa_id, 'name', nm, 'filed', n, 'open', o, 'lag_p50_h', lp, 'over_24h', o24, 'cctv_requested', cr, 'form_missing', fm,
          'crit_med', cm, 'agency_med', am, 'guard_med', gm, 'hours', hrs, 'time_missing', tm) order by n desc), '[]'::jsonb)
        from (select i.sa_id, ns.full_name nm, count(*) n, count(*) filter (where stage = 'open') o, percentile_cont(0.5) within group (order by filing_lag_h) lp,
                     count(*) filter (where filing_lag_h > 24) o24, count(*) filter (where cctv_requested) cr, count(*) filter (where cctv_requested and not cctv_form) fm,
                     percentile_cont(0.5) within group (order by criticality) cm, percentile_cont(0.5) within group (order by agency_rating) am, percentile_cont(0.5) within group (order by guard_rating) gm,
                     round(coalesce(sum(time_spent_mins), 0) / 60.0, 1) hrs, count(*) filter (where time_spent_mins is null) tm
              from inp i left join names_sa ns on ns.id = i.sa_id group by 1, 2) t),
    'calibration', (select coalesce(jsonb_agg(jsonb_build_object('sa_id', sa_id, 'name', nm, 'n', n, 'crit_med', cm, 'agency_med', am, 'guard_med', gm) order by am nulls last), '[]'::jsonb)
        from (select i.sa_id, ns.full_name nm, count(*) n, percentile_cont(0.5) within group (order by criticality) cm, percentile_cont(0.5) within group (order by agency_rating) am, percentile_cont(0.5) within group (order by guard_rating) gm
              from inp i left join names_sa ns on ns.id = i.sa_id group by 1, 2 having count(*) >= 5) t),
    'by_resolver', (select coalesce(jsonb_agg(jsonb_build_object('user_id', uid, 'name', nm, 'resolved', n, 'p50_d', p50, 'within_target', w, 'owned_now', ow, 'last_resolved', lr) order by n desc), '[]'::jsonb)
        from (select i.resolved_by uid, nu.full_name nm, count(*) n, percentile_cont(0.5) within group (order by ttr_d) p50, count(*) filter (where ttr_d <= v_resolve_days) w,
                     (select count(*) from public.sa_critical_incidents o where o.deleted_at is null and not o.is_resolved and o.assigned_to = i.resolved_by) ow, max(resolved_at) lr
              from inp i left join names_u nu on nu.id = i.resolved_by where i.resolved_by is not null and i.ttr_d is not null group by 1, 2) t),
    'effort', jsonb_build_object(
      'hours_total', (select round(coalesce(sum(time_spent_mins), 0) / 60.0, 1) from inp),
      'by_period', (select coalesce(jsonb_agg(jsonb_build_object('bucket', bucket, 'hours', h) order by bucket), '[]'::jsonb) from (select bucket, round(coalesce(sum(time_spent_mins), 0) / 60.0, 1) h from inp group by 1) t),
      'by_type', (select coalesce(jsonb_agg(jsonb_build_object('type', type, 'hours', h) order by h desc), '[]'::jsonb) from (select incident_type type, round(coalesce(sum(time_spent_mins), 0) / 60.0, 1) h from inp where time_spent_mins is not null group by 1) t),
      'median_h', (select round((percentile_cont(0.5) within group (order by time_spent_mins) / 60.0)::numeric, 1) from inp where time_spent_mins is not null),
      'missing', (select count(*) from inp where time_spent_mins is null),
      'suspicious', (select count(*) from inp where time_spent_mins between 0 and 1),
      -- Qualify every column with i.: names_sa also has an `id`, so a bare `id`
      -- here is 42702 "column reference is ambiguous". plpgsql does not validate
      -- a function body at CREATE time, so this only fails on the first call.
      'missing_list', (select coalesce(jsonb_agg(jsonb_build_object('id', i.id, 'ref', i.incident_ref, 'site', i.site_name, 'sa', ns.full_name) order by i.created_at desc), '[]'::jsonb)
          from (select * from inp where time_spent_mins is null order by created_at desc limit 50) i left join names_sa ns on ns.id = i.sa_id)
    ),
    'data_quality', jsonb_build_object(
      'unlinked_mcdo_sites', (select jsonb_build_object('sites', count(distinct i.detachment_id), 'n', count(*)) from inp i join public.detachments d on d.id = i.detachment_id join public.clients cl on cl.id = d.client_id
          where cl.name = 'McDonalds' and not exists (select 1 from public.mcdo_stores m where m.detachment_id = i.detachment_id)),
      'no_site', (select count(*) from inp where detachment_id is null),
      'time_missing', (select count(*) from inp where time_spent_mins is null),
      'time_suspicious', (select count(*) from inp where time_spent_mins between 0 and 1),
      'filed_over_24h', (select count(*) from inp where filing_lag_h > 24),
      'incident_after_filing', (select count(*) from inp where incident_date > created_at + interval '5 minutes'),
      'no_photos', (select count(*) from inp where photo_count = 0), 'no_video', (select count(*) from inp where video_count = 0), 'no_gps', (select count(*) from inp where not has_gps),
      'given_no_form', (select count(*) from inp where cctv_given and not cctv_form),
      'cctv_dates_unknown', (select count(*) from inp where cctv_requested and cctv_requested_at is null),
      'open_over_30d', (select count(*) from inp where stage = 'open' and age_d > 30),
      'no_delivery_record', (select count(*) from inp where delivery_status = 'no_record'),
      'bounced_failed', (select count(*) from inp where delivery_status in ('bounced','failed')),
      'low_agency_sas', (select count(*) from (select sa_id from inp where agency_rating is not null group by 1 having count(*) >= 5 and percentile_cont(0.5) within group (order by agency_rating) <= 1.5) t),
      'sites_without_recipient', (select count(*) from site_recipient where not has_recipient)
    ),
    'top_sites', (select coalesce(jsonb_agg(jsonb_build_object('detachment_id', detachment_id, 'site', site, 'n', n) order by n desc), '[]'::jsonb)
        from (select detachment_id, site_name site, count(*) n from inp group by 1, 2 order by n desc limit 10) t),
    'markers', jsonb_build_object(
      'holidays', (select coalesce(jsonb_agg(jsonb_build_object('date', date, 'name', name) order by date), '[]'::jsonb) from hol),
      'go_lives', (select coalesce(jsonb_agg(jsonb_build_object('date', d.start_date, 'site', d.name, 'detachment_id', d.id) order by d.start_date), '[]'::jsonb)
          from public.detachments d where d.start_date between v_from_d and v_to_d and d.id in (select detachment_id from inp)))
  ) into v_result;

  return v_result;
end;
$fn$;

-- ---------------------------------------------------------------------------
-- The live board. Ignores from/to/by/basis/stage/cmp; honours every place,
-- people, type, risk and criticality filter. The morning digest and the home
-- pill call this same function so the board and the email cannot disagree.
-- ---------------------------------------------------------------------------
create or replace function public.ci_stats_now(p jsonb)
returns jsonb
language plpgsql stable security invoker set search_path = public
as $fn$
declare
  v_resolve_days numeric := coalesce(nullif(p->'targets'->>'resolve_days','')::numeric, 14);
  v_email_days   numeric := coalesce(nullif(p->'targets'->>'email_days','')::numeric, 2);
  v_p jsonb := (p - 'from' - 'to' - 'by' - 'basis' - 'stage' - 'cmp')
               || jsonb_build_object('from', '2000-01-01', 'to', '2100-12-31', 'basis', 'filed', 'stage', jsonb_build_array('open', 'resolved'));
  v_result jsonb;
begin
  with live as materialized (
    select b.*, extract(epoch from now() - b.created_at) / 86400.0 as age_d,
           case when b.cctv_given then 'given' when b.cctv_form then 'form' when b.cctv_requested then 'requested' else 'none' end as cctv_state
    from public.ci_stats_base(v_p) b
  ),
  opn as (select * from live where stage = 'open'),
  names_u as (select pr.id, pr.full_name from public.profiles pr where pr.id in (select assigned_to from opn where assigned_to is not null)),
  names_sa as (select e.id, e.full_name from public.employees e where e.id in (select sa_id from opn))
  select jsonb_build_object(
    'generated_at', now(),
    'targets', jsonb_build_object('resolve_days', v_resolve_days, 'email_days', v_email_days),
    'tiles', jsonb_build_object(
      'open',            (select count(*) from opn),
      'past_target',     (select count(*) from opn where age_d > v_resolve_days),
      'past_30d',        (select count(*) from opn where age_d > 30),
      'oldest_days',     (select coalesce(round(max(age_d)), 0) from opn),
      'oldest_ref',      (select incident_ref from opn order by created_at limit 1),
      'oldest_id',       (select id from opn order by created_at limit 1),
      'median_age_days', (select round(coalesce(percentile_cont(0.5) within group (order by age_d), 0)::numeric, 1) from opn),
      'awaiting_email',  (select count(*) from live where stage = 'resolved'),
      'awaiting_past_target', (select count(*) from live where stage = 'resolved' and extract(epoch from now() - resolved_at) / 86400.0 > v_email_days),
      'cctv_outstanding', (select count(*) from opn where cctv_requested and not cctv_given),
      'cctv_no_form',     (select count(*) from opn where cctv_requested and not cctv_form)),
    'owners', (select coalesce(jsonb_agg(jsonb_build_object('user_id', uid, 'name', nm, 'open', n, 'oldest_days', od, 'past_target', pt) order by n desc, nm), '[]'::jsonb)
        from (select o.assigned_to uid, nu.full_name nm, count(*) n, round(max(age_d)) od, count(*) filter (where age_d > v_resolve_days) pt
              from opn o left join names_u nu on nu.id = o.assigned_to group by 1, 2) t),
    'age_buckets', (select jsonb_build_object('lt7', count(*) filter (where age_d < 7), 'd7_14', count(*) filter (where age_d >= 7 and age_d < 14),
        'd14_30', count(*) filter (where age_d >= 14 and age_d < 30), 'gt30', count(*) filter (where age_d >= 30)) from opn),
    'cases', (select coalesce(jsonb_agg(jsonb_build_object(
        'id', o.id, 'ref', o.incident_ref, 'age_days', round(o.age_d), 'criticality', o.criticality, 'risk', o.risk, 'type', o.incident_type,
        'site', o.site_name, 'detachment_id', o.detachment_id, 'owner_id', o.assigned_to, 'owner_name', nu.full_name, 'sa_name', ns.full_name,
        'cctv_state', o.cctv_state, 'created_at', o.created_at,
        'blockers', (select coalesce(jsonb_agg(x), '[]'::jsonb) from unnest(array[
            case when o.photo_count = 0 then 'no_photos' end,
            case when o.time_spent_mins is null then 'no_time_spent' end,
            case when o.time_spent_mins between 0 and 1 then 'time_spent_suspicious' end,
            case when o.cctv_requested and not o.cctv_form then 'cctv_form_missing' end,
            case when o.cctv_requested and not o.cctv_given then 'cctv_not_given' end,
            case when o.cctv_given and not o.cctv_form then 'cctv_given_no_form' end,
            case when o.detachment_id is null then 'no_site' end]) x where x is not null)
      ) order by o.created_at), '[]'::jsonb)
      from (select * from opn order by created_at limit 200) o
      left join names_u nu on nu.id = o.assigned_to
      left join names_sa ns on ns.id = o.sa_id),
    'awaiting', (select coalesce(jsonb_agg(jsonb_build_object('id', id, 'ref', incident_ref, 'site', site_name, 'detachment_id', detachment_id, 'type', incident_type, 'risk', risk, 'criticality', criticality,
        'resolved_at', resolved_at, 'days', round(extract(epoch from now() - resolved_at) / 86400.0, 1)) order by resolved_at), '[]'::jsonb) from live where stage = 'resolved')
  ) into v_result;
  return v_result;
end;
$fn$;

-- ---------------------------------------------------------------------------
-- Rows for the CSV and the detail panel: same filters, keyset-paged by id.
-- ---------------------------------------------------------------------------
create or replace function public.ci_stats_rows(p jsonb, p_after uuid default null, p_limit int default 1000)
returns setof jsonb
language sql stable security invoker set search_path = public
as $fn$
  select jsonb_build_object(
    'id', b.id, 'ref', b.incident_ref,
    'incident_at', b.incident_date, 'filed_at', b.created_at, 'resolved_at', b.resolved_at, 'first_emailed_at', b.reviewed_at, 'last_emailed_at', b.last_emailed_at,
    'stage', b.stage, 'review_status', b.review_status, 'risk', b.risk, 'type', b.incident_type,
    'criticality', b.criticality, 'agency_response', b.agency_rating, 'guard_controllability', b.guard_rating,
    'client', b.client_name, 'area', b.area, 'city', b.city, 'region', b.mcdo_region, 'pc', b.mcdo_pc, 'site', b.site_name, 'detachment_id', b.detachment_id,
    'sa', sa.full_name, 'sa_id', b.sa_id, 'owner', ow.full_name, 'owner_id', coalesce(b.assigned_to, b.resolved_by), 'resolver', rs.full_name, 'resolver_id', b.resolved_by)
  -- Split into two concatenated objects on purpose: the CSV row has 52 key/value
  -- pairs = 104 arguments, and Postgres hard-caps ANY function at 100 arguments
  -- (54023 "cannot pass more than 100 arguments to a function"). Do not merge
  -- these back into one jsonb_build_object — it fails at CREATE FUNCTION time.
  || jsonb_build_object(
    'cctv_requested', b.cctv_requested, 'cctv_requested_at', b.cctv_requested_at, 'cctv_form', b.cctv_form, 'cctv_form_uploaded_at', b.cctv_form_uploaded_at,
    'cctv_given', b.cctv_given, 'cctv_given_at', b.cctv_given_at,
    'photo_count', b.photo_count, 'video_count', b.video_count, 'gps', b.has_gps, 'time_spent_mins', b.time_spent_mins,
    'delivery_status', b.delivery_status, 'resent', b.resent,
    'days_to_resolve', case when b.resolved_at is null then null else round(extract(epoch from b.resolved_at - b.created_at) / 86400.0, 1) end,
    'days_resolved_to_emailed', case when b.resolved_at is null or b.reviewed_at is null then null else round(extract(epoch from b.reviewed_at - b.resolved_at) / 86400.0, 1) end,
    'filing_lag_hours', round(extract(epoch from b.created_at - b.incident_date) / 3600.0, 1),
    'who', c.who_text, 'what', c.what_text, 'when', c.when_text, 'where', c.where_text, 'why', c.why_text, 'how', c.how_text,
    'actions_taken', c.actions_taken, 'investigation_result', c.investigation_result, 'recommendation', c.recommendation, 'resolution_notes', c.resolution_notes)
  from public.ci_stats_base(p) b
  join public.sa_critical_incidents c on c.id = b.id
  left join public.employees sa on sa.id = b.sa_id
  left join public.profiles ow on ow.id = coalesce(b.assigned_to, b.resolved_by)
  left join public.profiles rs on rs.id = b.resolved_by
  where (p_after is null or b.id > p_after)
  order by b.id
  limit greatest(1, least(p_limit, 1000));
$fn$;

-- ---------------------------------------------------------------------------
-- Map heat metric (spec §11): CIs per site in a PHT date range, plus how many
-- are still open. SECURITY INVOKER — the table's own RLS is the right scope.
-- ---------------------------------------------------------------------------
create or replace function public.map_heat_critical_incidents(p_from date, p_to date)
returns table (detachment_id uuid, n bigint, open_n bigint)
language sql stable security invoker set search_path = public
as $fn$
  select c.detachment_id, count(*)::bigint, count(*) filter (where not c.is_resolved)::bigint
  from public.sa_critical_incidents c
  where c.deleted_at is null and c.detachment_id is not null
    and (c.incident_date at time zone 'Asia/Manila')::date between p_from and p_to
  group by c.detachment_id;
$fn$;

grant execute on function public.ci_stats_base(jsonb) to authenticated, service_role;
grant execute on function public.ci_stats(jsonb) to authenticated, service_role;
grant execute on function public.ci_stats_now(jsonb) to authenticated, service_role;
grant execute on function public.ci_stats_rows(jsonb, uuid, int) to authenticated, service_role;
grant execute on function public.map_heat_critical_incidents(date, date) to authenticated, service_role;

-- Postgres's default privileges grant EXECUTE on every new function to PUBLIC
-- (and therefore anon, the browser key) unless revoked here — the grants above
-- add authenticated/service_role but remove nothing. ci_delivery_status is
-- SECURITY DEFINER owned by postgres (bypassrls); left un-revoked it is an
-- unauthenticated oracle over email_delivery_events. Precedent:
-- 20260619160000_map_heat_activity.sql.
revoke execute on function public.ci_delivery_status(text) from public, anon;
revoke execute on function public.ci_stats_base(jsonb) from public, anon;
revoke execute on function public.ci_stats(jsonb) from public, anon;
revoke execute on function public.ci_stats_now(jsonb) from public, anon;
revoke execute on function public.ci_stats_rows(jsonb, uuid, int) from public, anon;
revoke execute on function public.map_heat_critical_incidents(date, date) from public, anon;

-- Notification registry rows (spec §9). Registry-routed from day one.
insert into public.notification_registry (source, key, label, description, topic, severity, action_required, enabled, channels, mandatory, audience, route_via_registry, added_on) values
  ('admin', 'critical_incident.ops_digest', 'Critical incidents — morning board',
   'Every day at 07:00 PHT when anything is outstanding: open cases past target, resolved cases awaiting the client email, CCTV hand-overs not yet given to police. One line per case with its owner and blockers.',
   'Reports & Incidents', 'high', true, true, array['in_app','email']::text[], false,
   '[{"t":"owner"},{"t":"class_admin","c":"operations"}]'::jsonb, true, current_date),
  ('personal', 'critical_incident.owner_digest', 'Your critical incident cases past target',
   'Sent with the morning board to each case owner who has a case past the resolve target or a CCTV hand-over outstanding.',
   'Reports & Incidents', 'medium', true, true, array['in_app','email']::text[], false,
   '[{"t":"assignee"}]'::jsonb, true, current_date)
on conflict (source, key) do nothing;
