-- 20260905150000_ci_stats_last_day.sql
--
-- Fixes spec §5 (docs/superpowers/specs/2026-09-04-ci-stats-design.md, line
-- 106) notable-change rule L6: "a site with ≥ 2 incidents in the last 30
-- days". lib/ci-stats/insights.ts computed the repeat_sites arm of L6 off
-- span_days (max(incident_day) - min(incident_day)) alone, which tests
-- CLUSTERING, not RECENCY — two long-resolved incidents 60 days apart, both
-- inside a wide viewed window, would pass span_days <= 30 and fire a false
-- "2 incidents in 30 days" alert on the flagship "Notable changes" panel.
--
-- The repeat_sites payload carried no last-incident date, so this could not
-- be fixed in TypeScript alone. This migration adds one key — last_day, the
-- max(incident_day) already computed inside the span_days expression — to
-- the repeat_sites rows. lib/ci-stats/insights.ts then gates L6 on last_day
-- falling within 30 days of cur.meta.to (the end of the viewed period, not
-- today), keeping the existing span_days <= 30 clustering condition.
--
-- supabase/migrations/20260905130000_ci_stats_rpc.sql (which first defined
-- ci_stats) is already applied to production, so this is a NEW migration
-- doing create or replace function, not an edit of that file. Per this
-- repo's CLAUDE.md ("migrations are not the whole schema"), the body below
-- was built from the LIVE definition (pg_get_functiondef on prod, project
-- rpsofnajoxtapqclvfyp), not from the original migration file — confirmed
-- byte-identical to the live function (md5 765db9028e0b05038c6c374789e12545,
-- length 29260 chars) before this one change was applied. The only diff from
-- live is the single 'last_day' key/value pair added to the repeat_sites
-- jsonb_build_object and its supporting max(incident_day) ld in the subquery.
--
-- create or replace preserves the function's existing GRANTs (authenticated,
-- postgres, service_role only — no anon, no public), so no GRANT/REVOKE
-- statements are added here.
--
-- The definition also pins plan_cache_mode = 'force_custom_plan'. ci_stats is
-- a plpgsql function whose filters are all plan parameters, so from the SIXTH
-- execution on a pooled PostgREST connection Postgres switches to a generic
-- plan, nothing folds, estimates collapse to rows=1 and it picks per-row
-- nested loops. Measured on prod against the real 90-day default payload as
-- role authenticated: custom 379-576 ms vs generic 5,413-6,683 ms (~15x,
-- ~6 s). Its three siblings were measured too and are NOT pinned because they
-- do not regress: ci_stats_base 33 vs 30 ms, ci_stats_now 50 vs 22 ms,
-- ci_stats_rows 51 vs 26 ms (custom vs generic). See
-- 20260908090000_ci_stats_force_custom_plan.sql, which re-asserts this for
-- the already-applied production function.
--
-- Dry-run verified inside a rolled-back transaction against prod (rollback
-- itself probed first with a throwaway table) — see PR notes. This migration
-- is intentionally NOT applied here; it ships with the deploy.

create or replace function public.ci_stats(p jsonb)
returns jsonb
language plpgsql stable security invoker
  set search_path = public
  set plan_cache_mode = 'force_custom_plan'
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
    'repeat_sites', (select coalesce(jsonb_agg(jsonb_build_object('detachment_id', detachment_id, 'site', site, 'n', n, 'open', o, 'same_type', st, 'top_type', tt, 'span_days', sd, 'last_day', ld) order by n desc), '[]'::jsonb)
        from (select detachment_id, site_name site, count(*) n, count(*) filter (where stage = 'open') o,
                     (max(tc) >= 2) st, (array_agg(incident_type order by tc desc))[1] tt,
                     (max(incident_day) - min(incident_day)) sd, max(incident_day) ld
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
