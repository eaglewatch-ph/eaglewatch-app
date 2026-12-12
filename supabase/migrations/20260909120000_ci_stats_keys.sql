-- 20260909120000_ci_stats_keys.sql
--
-- Critical Incident Statistics, tiered loading (design section 9, Task 6): the same three
-- changes 20260909110000 made to uir_stats, applied to ci_stats -- p.keys, guard-days out
-- of kpis, and the collapsed-section headlines reduced to scalars.
--
-- WHY IT MATTERS MORE HERE. ci_stats returns 38 top-level keys, and its shell tier is
-- dominated by ONE of them. `gd` scans guard_soundoffs across the whole date range, so its
-- cost tracks the WINDOW, not the incident count -- and this page's default window is 90
-- days over about 69 incident rows. Measured on production 2026-09-08:
--
--                       gd      shell    gd share
--   UIR, 30 days      ~95 ms   282 ms      34 %
--   CI,  90 days     ~155 ms   231 ms      67 %
--
-- On CI, guard-days costs more than all 38 keys' incident work put together. Moving it out
-- of `kpis` into its own key takes the shell to roughly 76 ms; the "per 100 guard-days" KPI
-- tile and the same figure in the volume headline show a placeholder until it lands.
--
-- SIX HEADLINES HELD SIX GROUPED KEYS ABOVE THE FOLD. `components/uir-stats/Section.tsx`
-- renders a section's headline WHILE IT IS COLLAPSED -- the shell is always mounted even
-- when its children are not -- so every headline is read on every request whatever the
-- viewer has open. On this page that is six of them (CiStatsDashboard.tsx):
--
--   types       type_totals.length, and a red sum over series_risk
--   where       repeat_sites.length
--   when        an argmax over hour_bands
--   people      by_resolver.length
--   dq          the data-quality gap count
--
-- Five reduce to figures the `kpis` pass can carry, and are returned as a new `headlines`
-- key. `dq` is the one that cannot (design D8): the gap count is computed by the same
-- dataQualityRows() the card uses, including its admin-only row, and a headline that
-- disagreed with the card underneath it would be worse than one that arrives late. It
-- defers with its section.
--
-- COST. `kpis` is already one pass over `inp`; type_count, red_n, resolver_count and the
-- six hour bands are filtered aggregates on that same pass, so they add no scan.
-- repeat_site_count is the exception -- it counts GROUPS, not rows -- but it is a plain
-- group-by, without the per-(site, type) window function `repeat_sites` itself must run.
--
-- TWO KEYS DROPPED. `top_sites` is built by ci_stats and read by nothing -- not the
-- dashboard, not a helper, not the export route (which returns the object whole, so it
-- simply stops appearing there). `meta.guard_days` has no reader either; `kpis.guard_days`
-- was what everything read, and it is what became the `guard_days` key.
--
-- HOW THE SKIP WORKS, and why it is not fragile: proved on production against uir_stats,
-- 32 keys 1,267-1,291 ms vs a 4-key shell 282-421 ms. Each arm becomes
--     '<key>', case when v_keys is null or '<key>' = any(v_keys) then ( ... ) end
-- and the object has the unasked names subtracted. The arm is folded at PLAN time
-- (plan_cache_mode = force_custom_plan means the planner sees v_keys as a constant, so
-- planning time itself drops) and again at EXECUTION time (a top-level scalar subquery
-- compiles to an InitPlan, which Postgres evaluates lazily on first use); a CTE reached
-- only through unexecuted CTE Scan nodes is never materialised.
--
-- NOT jsonb_strip_nulls, which the design body asked for: it strips nulls RECURSIVELY,
-- including inside arrays, and `sites`, `by_sa`, `by_region_pc` and `quadrant` all
-- legitimately carry them. `- v_skip` removes named TOP-LEVEL keys and nothing else.
--
-- THE PINS ARE REPEATED IN THE DEFINITION ON PURPOSE. `CREATE OR REPLACE FUNCTION ... SET
-- search_path = public` REPLACES the whole proconfig array rather than merging into it, so
-- restating this body without plan_cache_mode = 'force_custom_plan' would silently drop the
-- pin from 20260908090000 -- measured there at 421 ms custom vs 6,485 ms generic -- and here
-- it would also delete the plan-time half of the skip this migration is built on.
-- `npm run lint:plan-cache` replays proconfig over the whole migration history for exactly
-- this reason.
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
  -- p.keys (design section 4a), identical in shape to uir_stats (20260909110000).
  -- Absent => v_keys stays NULL, every arm is taken, and the result is byte for byte
  -- what it was before. Present => only the named keys are BUILT, and v_skip removes the
  -- resulting SQL NULLs so an unasked key is ABSENT rather than null.
  v_keys    text[];
  v_skip    text[] := '{}'::text[];
  v_unknown text[];
  -- The key set is a contract with lib/ci-stats/types.ts and lib/ci-stats/keys.ts,
  -- which npm run lint:stats-keys reads. Order is page order.
  v_known constant text[] := array[
    'meta','kpis','guard_days','headlines','stage_split','series_stage','series_risk',
    'series_type','series_type_all','series_area','series_client','type_totals','crit_hist',
    'agency_hist','guard_hist','crit_by_period','quadrant','guard_ctrl_by_type','cctv',
    'resolution','delivery','by_area_city','by_region_pc','sites','repeat_sites','calendar',
    'hour_bands','hour_dow','dow','holidays','quality','filing_lag_hist','evidence_by_site',
    'by_sa','calibration','by_resolver','effort','data_quality','markers'];
  v_result jsonb;
begin
  if v_from_d is null or v_to_d is null then
    raise exception 'ci_stats: from and to are required (YYYY-MM-DD)';
  end if;
  if (v_to_d - v_from_d) > 3660 then
    raise exception 'ci_stats: date range too wide (% days, max 3660)', v_to_d - v_from_d;
  end if;
  if v_by not in ('day','week','month') then v_by := 'month'; end if;

  -- p.keys: build and return exactly the named top-level keys. An unknown name RAISES
  -- rather than being ignored -- a silently dropped typo ships a card that renders empty
  -- instead of loading, which is the failure mode this design exists to remove.
  if p ? 'keys' then
    if jsonb_typeof(p->'keys') <> 'array' then
      raise exception 'ci_stats: p.keys must be a jsonb array of key names, got %',
        coalesce(jsonb_typeof(p->'keys'), 'null');
    end if;
    select array_agg(distinct x) into v_keys from jsonb_array_elements_text(p->'keys') x;
    if v_keys is null then
      raise exception 'ci_stats: p.keys is empty -- omit it to ask for every key';
    end if;
    select array_agg(x order by x) into v_unknown
      from unnest(v_keys) x where not (x = any(v_known));
    if v_unknown is not null then
      raise exception 'ci_stats: unknown key(s) in p.keys: %', array_to_string(v_unknown, ', ');
    end if;
    select coalesce(array_agg(x), '{}'::text[]) into v_skip
      from unnest(v_known) x where not (x = any(v_keys));
  end if;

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
    'meta', case when v_keys is null or 'meta' = any(v_keys) then jsonb_build_object(
      'from', v_from_d, 'to', v_to_d, 'basis', v_basis, 'by', v_by, 'generated_at', now(),
      'row_count', (select count(*) from inp),
      'targets', jsonb_build_object('resolve_days', v_resolve_days, 'email_days', v_email_days, 'delivery_lag_from', v_lag_from),
      'no_site_excluded', case when v_client is null then 0 else
        (select count(*) from public.sa_critical_incidents x where x.deleted_at is null and x.detachment_id is null) end) end,
    'kpis', case when v_keys is null or 'kpis' = any(v_keys) then (
      select jsonb_build_object(
        'total',          count(*),
        'open',           count(*) filter (where stage = 'open'),
        'resolved',       count(*) filter (where stage = 'resolved'),
        'emailed',        count(*) filter (where stage = 'emailed'),
        'resolved_any',   count(*) filter (where stage <> 'open'),
        'sites',          count(distinct detachment_id),
        'sas',            count(distinct sa_id),
        'red_blue',       count(*) filter (where risk in ('red','blue')),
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
      ) from inp) end,
    -- Guard-days, lifted out of kpis so the shell tier can ask for kpis without it.
    -- Its cost scales with the DATE WINDOW rather than the incident count, and on this
    -- page that is the whole story: on the 90-day default, with only 69 incident rows,
    -- gd is 155 ms of a 231 ms shell -- more than all 38 keys' incident work put
    -- together (design D9). Two consumers show a placeholder until it lands: the
    -- "per 100 guard-days" KPI tile and the same figure in the volume headline.
    -- One field, not uir_stats' two: this page has no ">= 2 a day" rule, and ci_stats'
    -- gd CTE carries only (guard, PHT day) -- it never joined the incident count on.
    'guard_days', case when v_keys is null or 'guard_days' = any(v_keys) then (select jsonb_build_object('days', count(*)) from gd) end,
    -- Collapsed-section headlines. <Section> renders its headline WHILE COLLAPSED
    -- (components/uir-stats/Section.tsx), so each of these is read on every request
    -- whatever the viewer has open -- which is what held six grouped keys above the
    -- fold here (design section 2a / D1). Five of the six reduce; `dq` is the one that
    -- cannot (D8) and arrives with its own section.
    'headlines', case when v_keys is null or 'headlines' = any(v_keys) then (
      select jsonb_build_object(
        -- stands in for type_totals.length. count(distinct) SKIPS nulls and type_totals
        -- gives a null incident_type a group of its own, so that branch is added back --
        -- the same correction sa_count needed on uir_stats (20260909100000).
        'type_count', (count(distinct incident_type)
                       + case when count(*) filter (where incident_type is null) > 0 then 1 else 0 end)::int,
        -- stands in for the red sum over series_risk, which the `types` headline shows
        -- as a share of kpis.total. series_risk does not coalesce risk, so neither does this.
        'red_n', count(*) filter (where risk = 'red')::int,
        -- stands in for by_resolver.length. by_resolver groups the same rows by
        -- resolved_by and takes its name from a join on that id, so one resolver cannot
        -- produce two groups.
        'resolver_count', count(distinct resolved_by) filter (where resolved_by is not null and ttr_d is not null)::int,
        -- stands in for hour_bands, which the `when` headline reduces to an argmax. Six
        -- filtered counts, not UIR's twenty-four: CI's bands really are bands.
        'hour_bands', jsonb_build_array(
          count(*) filter (where floor(extract(hour from incident_local) / 4)::int = 0)::int,
          count(*) filter (where floor(extract(hour from incident_local) / 4)::int = 1)::int,
          count(*) filter (where floor(extract(hour from incident_local) / 4)::int = 2)::int,
          count(*) filter (where floor(extract(hour from incident_local) / 4)::int = 3)::int,
          count(*) filter (where floor(extract(hour from incident_local) / 4)::int = 4)::int,
          count(*) filter (where floor(extract(hour from incident_local) / 4)::int = 5)::int),
        -- stands in for repeat_sites.length. The only one that is not a single-row
        -- aggregate -- it counts GROUPS -- but it is a plain group-by, without the
        -- per-(site, type) window function the full key has to run.
        'repeat_site_count', (select count(*)::int from (
            select 1 from inp where detachment_id is not null
             group by detachment_id, site_name having count(*) >= 2) t))
      from inp) end,
    'stage_split', case when v_keys is null or 'stage_split' = any(v_keys) then (select jsonb_build_object(
        'open', count(*) filter (where stage = 'open'), 'resolved', count(*) filter (where stage = 'resolved'), 'emailed', count(*) filter (where stage = 'emailed')) from inp) end,
    'series_stage', case when v_keys is null or 'series_stage' = any(v_keys) then (select coalesce(jsonb_agg(jsonb_build_object('bucket', bucket, 'stage', stage, 'n', n) order by bucket, stage), '[]'::jsonb)
        from (select bucket, stage, count(*) n from inp group by 1, 2) t) end,
    'series_risk', case when v_keys is null or 'series_risk' = any(v_keys) then (select coalesce(jsonb_agg(jsonb_build_object('bucket', bucket, 'risk', risk, 'n', n) order by bucket, risk), '[]'::jsonb)
        from (select bucket, risk, count(*) n from inp group by 1, 2) t) end,
    'series_type', case when v_keys is null or 'series_type' = any(v_keys) then (select coalesce(jsonb_agg(jsonb_build_object('bucket', bucket, 'type', type, 'risk', risk, 'n', n) order by bucket, n desc), '[]'::jsonb)
        from (select i.bucket, case when tt.type is not null then i.incident_type else '__other' end as type,
                     case when tt.type is not null then i.risk else 'none' end as risk, count(*) n
              from inp i left join top_types tt on tt.type = i.incident_type group by 1, 2, 3) t) end,
    'series_type_all', case when v_keys is null or 'series_type_all' = any(v_keys) then (select coalesce(jsonb_agg(jsonb_build_object('bucket', bucket, 'type', incident_type, 'risk', risk, 'n', n) order by bucket, n desc), '[]'::jsonb)
        from (select bucket, incident_type, risk, count(*) n from inp group by 1, 2, 3) t) end,
    'series_area', case when v_keys is null or 'series_area' = any(v_keys) then (select coalesce(jsonb_agg(jsonb_build_object('bucket', bucket, 'area', area, 'n', n) order by bucket, area), '[]'::jsonb)
        from (select bucket, coalesce(area, 'Unknown') area, count(*) n from inp group by 1, 2) t) end,
    'series_client', case when v_keys is null or 'series_client' = any(v_keys) then (select coalesce(jsonb_agg(jsonb_build_object('bucket', bucket, 'client', client, 'n', n) order by bucket, client), '[]'::jsonb)
        from (select bucket, coalesce(client_name, 'Unknown') client, count(*) n from inp group by 1, 2) t) end,
    'type_totals', case when v_keys is null or 'type_totals' = any(v_keys) then (select coalesce(jsonb_agg(jsonb_build_object('type', type, 'risk', risk, 'n', n) order by n desc, type), '[]'::jsonb) from type_totals) end,
    'crit_hist', case when v_keys is null or 'crit_hist' = any(v_keys) then   (select jsonb_build_object('counts', (select jsonb_agg(coalesce(c, 0) order by v) from generate_series(1, 10) v left join (select criticality k, count(*) c from inp group by 1) h on h.k = v),
                                              'median', percentile_cont(0.5) within group (order by criticality) filter (where criticality is not null), 'n', count(criticality)) from inp) end,
    'agency_hist', case when v_keys is null or 'agency_hist' = any(v_keys) then (select jsonb_build_object('counts', (select jsonb_agg(coalesce(c, 0) order by v) from generate_series(1, 10) v left join (select agency_rating k, count(*) c from inp group by 1) h on h.k = v),
                                              'median', percentile_cont(0.5) within group (order by agency_rating) filter (where agency_rating is not null), 'n', count(agency_rating)) from inp) end,
    'guard_hist', case when v_keys is null or 'guard_hist' = any(v_keys) then  (select jsonb_build_object('counts', (select jsonb_agg(coalesce(c, 0) order by v) from generate_series(1, 10) v left join (select guard_rating k, count(*) c from inp group by 1) h on h.k = v),
                                              'median', percentile_cont(0.5) within group (order by guard_rating) filter (where guard_rating is not null), 'n', count(guard_rating)) from inp) end,
    'crit_by_period', case when v_keys is null or 'crit_by_period' = any(v_keys) then (select coalesce(jsonb_agg(jsonb_build_object('bucket', bucket, 'median', med, 'n', n) order by bucket), '[]'::jsonb)
        from (select bucket, percentile_cont(0.5) within group (order by criticality) med, count(criticality) n from inp group by 1) t) end,
    'quadrant', case when v_keys is null or 'quadrant' = any(v_keys) then (select coalesce(jsonb_agg(jsonb_build_object('id', id, 'ref', incident_ref, 'crit', criticality, 'agency', agency_rating, 'type', incident_type, 'site', site_name, 'detachment_id', detachment_id, 'risk', risk) order by created_at), '[]'::jsonb)
        from (select * from inp where criticality is not null and agency_rating is not null limit 5000) q) end,
    'guard_ctrl_by_type', case when v_keys is null or 'guard_ctrl_by_type' = any(v_keys) then (select coalesce(jsonb_agg(jsonb_build_object('type', type, 'n', n, 'controllable', c) order by n desc), '[]'::jsonb)
        from (select incident_type type, count(*) n, count(*) filter (where guard_rating >= 7) c from inp where guard_rating is not null group by 1) t) end,
    'cctv', case when v_keys is null or 'cctv' = any(v_keys) then jsonb_build_object(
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
    ) end,
    'resolution', case when v_keys is null or 'resolution' = any(v_keys) then jsonb_build_object(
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
    ) end,
    'delivery', case when v_keys is null or 'delivery' = any(v_keys) then jsonb_build_object(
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
    ) end,
    'by_area_city', case when v_keys is null or 'by_area_city' = any(v_keys) then (select coalesce(jsonb_agg(jsonb_build_object('area', area, 'city', city, 'n', n, 'open', o) order by area, n desc), '[]'::jsonb)
        from (select coalesce(area, 'No site') area, coalesce(city, '—') city, count(*) n, count(*) filter (where stage = 'open') o from inp group by 1, 2) t) end,
    'by_region_pc', case when v_keys is null or 'by_region_pc' = any(v_keys) then (select coalesce(jsonb_agg(jsonb_build_object('region', region, 'pc', pc, 'n', n, 'open', o) order by region nulls last, n desc), '[]'::jsonb)
        from (select mcdo_region region, mcdo_pc pc, count(*) n, count(*) filter (where stage = 'open') o from inp group by 1, 2) t) end,
    'sites', case when v_keys is null or 'sites' = any(v_keys) then (select coalesce(jsonb_agg(jsonb_build_object('detachment_id', detachment_id, 'site', site, 'n', n, 'open', o, 'median_crit', mc, 'oldest_open_days', od, 'photo_rate', pr) order by n desc), '[]'::jsonb)
        from (select detachment_id, coalesce(site_name, 'No site') site, count(*) n, count(*) filter (where stage = 'open') o,
                     percentile_cont(0.5) within group (order by criticality) mc, coalesce(max(age_d) filter (where stage = 'open'), 0) od,
                     round(count(*) filter (where photo_count > 0)::numeric / count(*), 2) pr
              from inp group by 1, 2) t) end,
    'repeat_sites', case when v_keys is null or 'repeat_sites' = any(v_keys) then (select coalesce(jsonb_agg(jsonb_build_object('detachment_id', detachment_id, 'site', site, 'n', n, 'open', o, 'same_type', st, 'top_type', tt, 'span_days', sd, 'last_day', ld) order by n desc), '[]'::jsonb)
        from (select detachment_id, site_name site, count(*) n, count(*) filter (where stage = 'open') o,
                     (max(tc) >= 2) st, (array_agg(incident_type order by tc desc))[1] tt,
                     (max(incident_day) - min(incident_day)) sd, max(incident_day) ld
              from (select i.*, count(*) over (partition by i.detachment_id, i.incident_type) tc from inp i where i.detachment_id is not null) x
              group by 1, 2 having count(*) >= 2) t) end,
    'calendar', case when v_keys is null or 'calendar' = any(v_keys) then (select coalesce(jsonb_agg(jsonb_build_object('day', d, 'n', n) order by d), '[]'::jsonb) from (select incident_day d, count(*) n from inp group by 1) t) end,
    'hour_bands', case when v_keys is null or 'hour_bands' = any(v_keys) then (select jsonb_agg(coalesce(c, 0) order by b) from generate_series(0, 5) b
        left join (select floor(extract(hour from incident_local) / 4)::int k, count(*) c from inp group by 1) h on h.k = b) end,
    'hour_dow', case when v_keys is null or 'hour_dow' = any(v_keys) then (select coalesce(jsonb_agg(jsonb_build_object('dow', dow, 'hour', hr, 'n', n)), '[]'::jsonb)
        from (select extract(isodow from incident_local)::int dow, extract(hour from incident_local)::int hr, count(*) n from inp group by 1, 2) t) end,
    'dow', case when v_keys is null or 'dow' = any(v_keys) then (select jsonb_agg(coalesce(c, 0) order by d) from generate_series(1, 7) d left join (select extract(isodow from incident_local)::int k, count(*) c from inp group by 1) h on h.k = d) end,
    'holidays', case when v_keys is null or 'holidays' = any(v_keys) then (select jsonb_build_object(
        'holiday_n', (select count(*) from inp where incident_day in (select date from hol)),
        'holiday_days', (select count(*) from hol),
        'other_n', (select count(*) from inp where incident_day not in (select date from hol)),
        'other_days', greatest(0, (v_to_d - v_from_d + 1) - (select count(*) from hol)))) end,
    'quality', case when v_keys is null or 'quality' = any(v_keys) then (select jsonb_build_object(
        'filed_within_24h', count(*) filter (where filing_lag_h <= 24), 'photos', count(*) filter (where photo_count > 0), 'video', count(*) filter (where video_count > 0),
        'gps', count(*) filter (where has_gps), 'time_spent', count(*) filter (where time_spent_mins is not null),
        'cctv_form_num', count(*) filter (where cctv_requested and cctv_form), 'cctv_form_den', count(*) filter (where cctv_requested), 'total', count(*)) from inp) end,
    'filing_lag_hist', case when v_keys is null or 'filing_lag_hist' = any(v_keys) then (select jsonb_build_object('lt2h', count(*) filter (where filing_lag_h < 2), 'h2_24', count(*) filter (where filing_lag_h >= 2 and filing_lag_h <= 24),
        'd1_3', count(*) filter (where filing_lag_h > 24 and filing_lag_h <= 72), 'd3_7', count(*) filter (where filing_lag_h > 72 and filing_lag_h <= 168), 'gt7', count(*) filter (where filing_lag_h > 168)) from inp) end,
    'evidence_by_site', case when v_keys is null or 'evidence_by_site' = any(v_keys) then (select coalesce(jsonb_agg(jsonb_build_object('detachment_id', detachment_id, 'site', site, 'n', n, 'photo_rate', pr, 'video_rate', vr, 'gps_rate', gr) order by n desc), '[]'::jsonb)
        from (select detachment_id, coalesce(site_name, 'No site') site, count(*) n,
                     round(count(*) filter (where photo_count > 0)::numeric / count(*), 2) pr, round(count(*) filter (where video_count > 0)::numeric / count(*), 2) vr, round(count(*) filter (where has_gps)::numeric / count(*), 2) gr
              from inp group by 1, 2) t) end,
    'by_sa', case when v_keys is null or 'by_sa' = any(v_keys) then (select coalesce(jsonb_agg(jsonb_build_object('sa_id', sa_id, 'name', nm, 'filed', n, 'open', o, 'lag_p50_h', lp, 'over_24h', o24, 'cctv_requested', cr, 'form_missing', fm,
          'crit_med', cm, 'agency_med', am, 'guard_med', gm, 'hours', hrs, 'time_missing', tm) order by n desc), '[]'::jsonb)
        from (select i.sa_id, ns.full_name nm, count(*) n, count(*) filter (where stage = 'open') o, percentile_cont(0.5) within group (order by filing_lag_h) lp,
                     count(*) filter (where filing_lag_h > 24) o24, count(*) filter (where cctv_requested) cr, count(*) filter (where cctv_requested and not cctv_form) fm,
                     percentile_cont(0.5) within group (order by criticality) cm, percentile_cont(0.5) within group (order by agency_rating) am, percentile_cont(0.5) within group (order by guard_rating) gm,
                     round(coalesce(sum(time_spent_mins), 0) / 60.0, 1) hrs, count(*) filter (where time_spent_mins is null) tm
              from inp i left join names_sa ns on ns.id = i.sa_id group by 1, 2) t) end,
    'calibration', case when v_keys is null or 'calibration' = any(v_keys) then (select coalesce(jsonb_agg(jsonb_build_object('sa_id', sa_id, 'name', nm, 'n', n, 'crit_med', cm, 'agency_med', am, 'guard_med', gm) order by am nulls last), '[]'::jsonb)
        from (select i.sa_id, ns.full_name nm, count(*) n, percentile_cont(0.5) within group (order by criticality) cm, percentile_cont(0.5) within group (order by agency_rating) am, percentile_cont(0.5) within group (order by guard_rating) gm
              from inp i left join names_sa ns on ns.id = i.sa_id group by 1, 2 having count(*) >= 5) t) end,
    'by_resolver', case when v_keys is null or 'by_resolver' = any(v_keys) then (select coalesce(jsonb_agg(jsonb_build_object('user_id', uid, 'name', nm, 'resolved', n, 'p50_d', p50, 'within_target', w, 'owned_now', ow, 'last_resolved', lr) order by n desc), '[]'::jsonb)
        from (select i.resolved_by uid, nu.full_name nm, count(*) n, percentile_cont(0.5) within group (order by ttr_d) p50, count(*) filter (where ttr_d <= v_resolve_days) w,
                     (select count(*) from public.sa_critical_incidents o where o.deleted_at is null and not o.is_resolved and o.assigned_to = i.resolved_by) ow, max(resolved_at) lr
              from inp i left join names_u nu on nu.id = i.resolved_by where i.resolved_by is not null and i.ttr_d is not null group by 1, 2) t) end,
    'effort', case when v_keys is null or 'effort' = any(v_keys) then jsonb_build_object(
      'hours_total', (select round(coalesce(sum(time_spent_mins), 0) / 60.0, 1) from inp),
      'by_period', (select coalesce(jsonb_agg(jsonb_build_object('bucket', bucket, 'hours', h) order by bucket), '[]'::jsonb) from (select bucket, round(coalesce(sum(time_spent_mins), 0) / 60.0, 1) h from inp group by 1) t),
      'by_type', (select coalesce(jsonb_agg(jsonb_build_object('type', type, 'hours', h) order by h desc), '[]'::jsonb) from (select incident_type type, round(coalesce(sum(time_spent_mins), 0) / 60.0, 1) h from inp where time_spent_mins is not null group by 1) t),
      'median_h', (select round((percentile_cont(0.5) within group (order by time_spent_mins) / 60.0)::numeric, 1) from inp where time_spent_mins is not null),
      'missing', (select count(*) from inp where time_spent_mins is null),
      'suspicious', (select count(*) from inp where time_spent_mins between 0 and 1),
      'missing_list', (select coalesce(jsonb_agg(jsonb_build_object('id', i.id, 'ref', i.incident_ref, 'site', i.site_name, 'sa', ns.full_name) order by i.created_at desc), '[]'::jsonb)
          from (select * from inp where time_spent_mins is null order by created_at desc limit 50) i left join names_sa ns on ns.id = i.sa_id)
    ) end,
    'data_quality', case when v_keys is null or 'data_quality' = any(v_keys) then jsonb_build_object(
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
    ) end,
    'markers', case when v_keys is null or 'markers' = any(v_keys) then jsonb_build_object(
      'holidays', (select coalesce(jsonb_agg(jsonb_build_object('date', date, 'name', name) order by date), '[]'::jsonb) from hol),
      'go_lives', (select coalesce(jsonb_agg(jsonb_build_object('date', d.start_date, 'site', d.name, 'detachment_id', d.id) order by d.start_date), '[]'::jsonb)
          from public.detachments d where d.start_date between v_from_d and v_to_d and d.id in (select detachment_id from inp))) end
  ) - v_skip into v_result;

  return v_result;
end;
$fn$;
-- create or replace keeps the existing grants; restated so a from-zero replay is explicit.
grant execute on function public.ci_stats(jsonb) to authenticated, service_role;

-- replay-ok: smoke calls and shape assertions only -- every arm compares two figures
--            returned by the SAME call, so an empty database satisfies all of them
--            (0 = 0) instead of raising. Nothing here is keyed to a production row.
--
-- Self-verification. ci_stats is plpgsql, so its body is NOT name-resolved at CREATE
-- time: a mistyped column in the new `headlines` arm would be accepted here and would
-- only raise when the page called it. These calls force every branch to resolve, and
-- then check the invariants this migration is responsible for.
--
-- Every failure is ACCUMULATED and raised once at the end. A block that raises on the
-- first bad arm reports one problem per CI run, and migration-replay.yml costs about
-- 2.5 minutes a round trip; a red log here is meant to be a complete worklist.
do $$
declare
  j  jsonb;
  jk jsonb;
  jx jsonb;
  v_keys text[] := array[
    'meta','kpis','guard_days','headlines','stage_split','series_stage','series_risk',
    'series_type','series_type_all','series_area','series_client','type_totals','crit_hist',
    'agency_hist','guard_hist','crit_by_period','quadrant','guard_ctrl_by_type','cctv',
    'resolution','delivery','by_area_city','by_region_pc','sites','repeat_sites','calendar',
    'hour_bands','hour_dow','dow','holidays','quality','filing_lag_hist','evidence_by_site',
    'by_sa','calibration','by_resolver','effort','data_quality','markers'];
  k text;
  b int;
  v_case int;
  v_sub  text[];
  v_last text;
  v_got_keys  text[];
  v_want_keys text[];
  v_expect int;
  v_got int;
  v_local text[];
  v_from date := (now() at time zone 'Asia/Manila')::date - 89;
  v_to   date := (now() at time zone 'Asia/Manila')::date;
  v_p jsonb;
  problems text[] := '{}';
begin
  -- 1. Every grouping and every basis, so date_trunc and the bucket column resolve on
  --    all three paths and each basis arm is compiled.
  foreach k in array array['day','week','month'] loop
    perform public.ci_stats(jsonb_build_object(
      'from','2026-01-01','to','2026-01-31','by',k,'basis','incident'));
  end loop;
  perform public.ci_stats('{"from":"2026-01-01","to":"2026-01-31","basis":"created"}'::jsonb);

  -- 2. Every filter family, so each reference the new arms resolve is typed.
  perform public.ci_stats(('{"from":"2026-01-01","to":"2026-01-31"}'::jsonb)
    || jsonb_build_object(
         'client','00000000-0000-0000-0000-000000000000',
         'area','x','city','x','region','x','pc','x',
         'det','00000000-0000-0000-0000-000000000000',
         'sa','00000000-0000-0000-0000-000000000000',
         'stage', jsonb_build_array('open','resolved'),
         'detachment_ids', jsonb_build_array('00000000-0000-0000-0000-000000000000'),
         'store_ids', jsonb_build_array()));

  -- 3. The key set is a contract with lib/ci-stats/types.ts. Losing one is silent: the
  --    card renders empty rather than erroring. 39 keys after this migration --
  --    top_sites and meta.guard_days go, guard_days and headlines arrive.
  v_p := jsonb_build_object('from', v_from::text, 'to', v_to::text, 'by', 'week', 'basis', 'incident');
  j := public.ci_stats(v_p);
  foreach k in array v_keys loop
    if not (j ? k) then problems := problems || format('ci_stats lost key %L', k); end if;
  end loop;

  -- 4. The five headline scalars against the grouped keys they stand in for. Run three
  --    times over the SAME grouped keys: once on the real result, which must come back
  --    clean, and twice on a deliberately corrupted `headlines` object, each of which
  --    MUST be caught. An arm that has never failed has not been shown to measure
  --    anything, and both mutations are ones a wrong aggregate could produce -- an
  --    off-by-one type group, and two hour bands transposed. The second CONSERVES the
  --    total on purpose, so only the per-band comparison can catch it.
  for v_case in 0..2 loop
    if v_case = 0 then
      jx := j;
    elsif v_case = 1 then
      jx := jsonb_set(j, '{headlines,type_count}',
                      to_jsonb(((j->'headlines'->>'type_count')::int) + 1));
    else
      jx := jsonb_set(
              jsonb_set(j, '{headlines,hour_bands,0}',
                        to_jsonb(((j->'headlines'->'hour_bands'->>0)::int) + 1)),
              '{headlines,hour_bands,1}',
              to_jsonb(((j->'headlines'->'hour_bands'->>1)::int) - 1));
    end if;
    v_local := '{}';

    v_expect := jsonb_array_length(j->'type_totals');
    v_got    := (jx->'headlines'->>'type_count')::int;
    if v_got is distinct from v_expect then
      v_local := v_local || format('headlines.type_count = %s but type_totals has %s rows', v_got, v_expect);
    end if;

    v_expect := coalesce((select sum((e->>'n')::int)::int from jsonb_array_elements(j->'series_risk') e
                          where e->>'risk' = 'red'), 0);
    v_got    := (jx->'headlines'->>'red_n')::int;
    if v_got is distinct from v_expect then
      v_local := v_local || format('headlines.red_n = %s but series_risk sums to %s for red', v_got, v_expect);
    end if;

    v_expect := jsonb_array_length(j->'by_resolver');
    v_got    := (jx->'headlines'->>'resolver_count')::int;
    if v_got is distinct from v_expect then
      v_local := v_local || format('headlines.resolver_count = %s but by_resolver has %s rows', v_got, v_expect);
    end if;

    v_expect := jsonb_array_length(j->'repeat_sites');
    v_got    := (jx->'headlines'->>'repeat_site_count')::int;
    if v_got is distinct from v_expect then
      v_local := v_local || format('headlines.repeat_site_count = %s but repeat_sites has %s rows', v_got, v_expect);
    end if;

    -- Band by band, not just in total: a transposition conserves the sum and moves the
    -- argmax, which is the entire headline.
    for b in 0..5 loop
      v_expect := coalesce((j->'hour_bands'->>b)::int, 0);
      v_got    := (jx->'headlines'->'hour_bands'->>b)::int;
      if v_got is distinct from v_expect then
        v_local := v_local || format('headlines.hour_bands[%s] = %s but hour_bands is %s there', b, v_got, v_expect);
      end if;
    end loop;

    if v_case = 0 then
      problems := problems || v_local;
    elsif coalesce(array_length(v_local, 1), 0) = 0 then
      problems := problems || format(
        'positive control %s was NOT caught -- the headline comparison above measures nothing', v_case);
    end if;
  end loop;

  if jsonb_array_length(j->'headlines'->'hour_bands') <> 6 then
    problems := problems || format('headlines.hour_bands has %s entries, expected 6',
                                   jsonb_array_length(j->'headlines'->'hour_bands'));
  end if;

  -- 5. p.keys. Same three properties as uir_stats: the returned key set is EXACTLY the
  --    requested one, every key it returns carries the same VALUE the full call gives,
  --    and both comparisons are positive-controlled. `meta` is compared with
  --    generated_at removed, because now() legitimately moves between two calls.
  for v_case in 1..5 loop
    v_sub := case v_case
      when 1 then array['meta','kpis','stage_split','headlines']
      when 2 then array['guard_days']
      when 3 then array['sites','by_sa','by_region_pc','quadrant']
      when 4 then array['data_quality','delivery','effort']
      else v_keys
    end;
    jk := public.ci_stats(v_p || jsonb_build_object('keys', to_jsonb(v_sub)));

    select coalesce(array_agg(x order by x), '{}'::text[]) into v_got_keys from jsonb_object_keys(jk) x;
    select array_agg(x order by x) into v_want_keys from unnest(v_sub) x;
    if v_got_keys is distinct from v_want_keys then
      problems := problems || format('p.keys case %s returned {%s} but asked for {%s}',
        v_case, array_to_string(v_got_keys, ','), array_to_string(v_want_keys, ','));
    end if;
    -- Expecting a name that is not a key at all must trip the "asked for but missing" arm.
    if (select coalesce(array_agg(x order by x), '{}'::text[]) from jsonb_object_keys(jk) x)
       is not distinct from (select array_agg(x order by x) from unnest(v_sub || '__not_a_key'::text) x) then
      problems := problems || format(
        'positive control (key set, case %s) was NOT caught -- the key-set comparison measures nothing', v_case);
    end if;

    foreach k in array v_sub loop
      if k = 'meta' then
        if (jk->'meta') - 'generated_at' is distinct from (j->'meta') - 'generated_at' then
          problems := problems || format('p.keys case %s: meta differs from the full call', v_case);
        end if;
      elsif jk->k is distinct from j->k then
        problems := problems || format('p.keys case %s: key %L differs from the full call', v_case, k);
      end if;
    end loop;
    v_last := v_sub[array_length(v_sub, 1)];
    if jsonb_set(jk, array[v_last], '"tampered"'::jsonb)->v_last is not distinct from j->v_last then
      problems := problems || format(
        'positive control (values, case %s) was NOT caught -- the value comparison measures nothing', v_case);
    end if;
  end loop;

  -- The design's section 4b correction, on a synthetic object so it holds on an empty
  -- database too: subtracting a top-level name must NOT touch nulls nested inside the
  -- keys that remain. jsonb_strip_nulls would have emptied the right-hand side.
  if (jsonb_build_object('keep', jsonb_build_array(jsonb_build_object('city', null::jsonb)), 'drop', 1)
      - array['drop'])
     is distinct from jsonb_build_object('keep', jsonb_build_array(jsonb_build_object('city', null::jsonb))) then
    problems := problems || 'the top-level key subtraction is not null-preserving -- did jsonb_strip_nulls come back?'::text;
  end if;

  -- A bad p.keys must RAISE, not be quietly ignored.
  begin
    perform public.ci_stats(v_p || jsonb_build_object('keys', jsonb_build_array('kpis','nope')));
    problems := problems || 'an unknown name in p.keys did not raise'::text;
  exception when others then
    if sqlerrm not like '%unknown key(s) in p.keys: nope%' then
      problems := problems || format('an unknown name in p.keys raised the wrong error: %s', sqlerrm);
    end if;
  end;
  begin
    perform public.ci_stats(v_p || jsonb_build_object('keys', jsonb_build_array()));
    problems := problems || 'an empty p.keys did not raise'::text;
  exception when others then
    if sqlerrm not like '%p.keys is empty%' then
      problems := problems || format('an empty p.keys raised the wrong error: %s', sqlerrm);
    end if;
  end;
  begin
    perform public.ci_stats(v_p || jsonb_build_object('keys', 'kpis'));
    problems := problems || 'a non-array p.keys did not raise'::text;
  exception when others then
    if sqlerrm not like '%must be a jsonb array%' then
      problems := problems || format('a non-array p.keys raised the wrong error: %s', sqlerrm);
    end if;
  end;

  -- 6. The invariants the page depends on, restated because this migration restates the
  --    whole body. Absolute counts are NOT asserted: a reopened incident legitimately
  --    moves a closed month's figures.
  if (j->'kpis'->>'total')::int <> (j->'meta'->>'row_count')::int then
    problems := problems || format('kpis.total %s <> meta.row_count %s',
      j->'kpis'->>'total', j->'meta'->>'row_count');
  end if;
  foreach k in array array['open','resolved','emailed'] loop
    if (j->'kpis'->>k)::int <> (j->'stage_split'->>k)::int then
      problems := problems || format('stage_split.%s %s <> kpis.%s %s',
        k, j->'stage_split'->>k, k, j->'kpis'->>k);
    end if;
  end loop;
  -- gd is one row per (guard, PHT day) in the window, so it can never be negative and
  -- it must be zero exactly when nothing sounded off in scope.
  if (j->'guard_days'->>'days')::int < 0 then
    problems := problems || format('guard_days.days is %s', j->'guard_days'->>'days');
  end if;
  if coalesce((select sum(v::int)::int from jsonb_array_elements_text(j->'hour_bands') v), 0)
     <> (j->'kpis'->>'total')::int then
    problems := problems || format('hour_bands sums to %s but kpis.total is %s',
      (select sum(v::int) from jsonb_array_elements_text(j->'hour_bands') v), j->'kpis'->>'total');
  end if;

  if array_length(problems, 1) > 0 then
    raise exception E'% postcondition(s) failed:\n  - %',
      array_length(problems, 1), array_to_string(problems, E'\n  - ');
  end if;

  raise notice 'ci_stats: % keys; five headline scalars agree with the grouped keys they replace; p.keys returns exactly the requested set with identical values; every positive control caught',
    array_length(v_keys, 1);
end $$;
