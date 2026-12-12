-- 20260907210000_uir_stats_aggregation_pipeline.sql
--
-- UIR Statistics: cut the uir_stats aggregation pipeline's cost. Same output, fewer
-- passes over the same rows.
--
-- Measured on production, 7 Sep 2026, warm (two consecutive calls, second reported;
-- EXPLAIN ANALYZE inflates by roughly 1.5x and is not the number quoted here).
--
-- What the profile actually showed. uir_stats is plpgsql, so it is opaque to EXPLAIN;
-- the statement was reconstructed with its declare-block values as literals and proved
-- byte-identical to the function's own output (32/32 keys) before being profiled. The
-- dominant cost was not any single join:
--
--   * `inp` -- the 30-column materialised CTE every key reads -- was scanned
--     44 TIMES, 329 ms of leaf self-time. Nine of those scans were single-row
--     aggregates (kpis, status_split, quality, backlog_age, meta.row_count, the
--     holiday split, seven data_quality counts) that all come off the same rows.
--   * data_quality's two "unlinked McDonald's" counts were byte-for-byte identical
--     anti-joins, each probing mcdo_stores once per row of `inp`.
--   * dq_gps was consumed twice, so the haversine projection and the tuplestore read
--     both happened twice for two numbers.
--   * `bl` (9k rows) carried 4 columns to use 3, and was scanned three times.
--   * the "incidents per guard per day" join was built twice, once for the KPI and
--     once for by_sa.
--
-- Fix, five changes, none of which alters a single figure:
--   1. `agg` -- one materialised pass over `inp` for every single-row aggregate.
--   2. `dq_unlinked` -- count per site FIRST, then anti-join once per distinct site.
--   3. `dq_gps_agg` -- both GPS counts from one pass.
--   4. `bl` -- narrowed to the three columns the backlog actually reads.
--   5. `gd` -- carries each guard-day's incident count, derived once and read by both
--      the KPI and by_sa.
-- Plus: `inp` and `bl` project explicit column lists, dropping columns no key reads
-- (store_id, basis_ts, bl.id), because the cost of these CTEs is per row PER SCAN.
--
-- Four further changes were built and MEASURED, and are NOT here because they did not
-- pay (each timed against this same statement, interleaved, medians of 8+ runs):
--   * one lateral VALUES pass over `bl` instead of the UNION ALL -- 196 ms vs 40 ms.
--   * the four series_* keys folded into one GROUPING SETS pass -- no gain (1,506 vs
--     1,427 ms); the cost is the per-row scan, not the grouping.
--   * dq_gps's guard_uirs pkey lookup forced to a hash join via a materialised CTE --
--     slightly worse (1,718 vs 1,683 ms).
--   * `sites`' gd_det roll-up pre-aggregated into its own CTE -- worse (1,741 ms).
-- `gd_rows` also keeps its shape: the site-dimension treatment that fixed
-- uir_stats_base makes it slower here (measured in PR #1065). A partial covering index
-- on guard_soundoffs(submitted_at) where type='start' turns its seq scan into an
-- index-only scan and is worth about 30 ms, but it puts another index on a
-- high-write table and belongs in its own change, not this one.
--
-- Result (production, warm, both arms custom-planned and interleaved in the same
-- session, medians of 8 runs; output byte-identical on all 18 shapes):
--   30-day default window   1,746 ms -> 1,574 ms   (-10%)
--   full year, by month     3,529 ms -> 3,520 ms   (no change: that shape's cost is the
--                                                   all-history base call and the ~20
--                                                   grouped keys, neither of which this
--                                                   migration touches)
--
-- This does NOT on its own bring the page under the 1,500 ms budget of spec section 6.
-- Profiling for it turned up the reason the budget was never being met in production,
-- which is a plan-cache cliff rather than anything in this pipeline; that is fixed
-- separately in 20260907230000_uir_stats_force_custom_plan.sql, and the two together
-- hold the RPC at a 1,297 ms median on a hot connection.
--
-- 🚨 That pin is repeated in the DEFINITION below, added 2026-09-08. It is not
-- redundant with the `alter function` in 20260907230000: `CREATE OR REPLACE
-- FUNCTION ... SET search_path = public` REPLACES the whole proconfig array
-- rather than merging into it, so an alter-only pin evaporates the next time any
-- migration restates this body — silently, with no error and no visible change
-- until the sixth page load on a pooled connection weeks later. Proven on prod
-- inside a rolled-back transaction: after create {search_path}, after alter
-- {search_path, plan_cache_mode}, after replace {search_path}. The trailing
-- migration still re-asserts both pins against the deployed function; the two
-- halves answer different questions, and this one is what a from-zero replay
-- gets. Enforced from here on by `npm run lint:plan-cache`.
--
create or replace function public.uir_stats(p jsonb)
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
  -- Reviewer names are admin-only (spec §6). The server action sets this flag; the
  -- client can never reach the RPC directly, and profiles RLS is the second line.
  v_reviewers boolean := coalesce(nullif(p->>'include_reviewers','')::boolean, false);
  v_result jsonb;
begin
  if v_from_d is null or v_to_d is null then
    raise exception 'uir_stats: from and to are required (YYYY-MM-DD)';
  end if;
  if v_by not in ('day','week','month') then v_by := 'month'; end if;
  v_from := (v_from_d::text || 'T00:00:00+08:00')::timestamptz;
  v_to   := (v_to_d::text   || 'T23:59:59.999+08:00')::timestamptz;

  with inp as materialized (
    -- Explicit column list, not b.*: this CTE is scanned by every key below, and
    -- store_id and basis_ts are not read by any of them (basis_ts only feeds the two
    -- derived columns on the next lines). Narrower tuples make every scan cheaper.
    select b.id, b.guard_id, b.detachment_id,
           b.review_status, b.risk_category, b.incident_type,
           b.incident_date, b.created_at, b.decided_at,
           b.agency_notified, b.guard_controllable, b.has_photo, b.has_gps,
           b.rejection_reason, b.decider_id,
           b.client_id, b.client_name, b.area, b.city, b.site_name,
           b.mcdo_region, b.mcdo_pc, b.sa_id,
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
  -- Incidents per guard per PHT day, derived ONCE and carried on the guard-day row.
  -- The KPI (guard_days_ge2) and by_sa (gd_sa_counts) each used to build this same
  -- join independently, so `inp` was scanned twice for one figure.
  inp_gd as (
    select guard_id, incident_day, count(*)::int as n
    from inp where guard_id is not null group by 1, 2
  ),
  -- guard-days: one row per (guard, PHT date), plus that day's incident count.
  -- MATERIALIZED on purpose: eight consumers read it, and a CTE scan cannot be
  -- nested-looped, so the shape does not depend on the planner's estimates.
  gd as materialized (
    select r.guard_id, r.d, coalesce(c.n, 0)::int as n
    from (select guard_id, d from gd_rows group by 1, 2) r
    left join inp_gd c on c.guard_id = r.guard_id and c.incident_day = r.d
  ),
  -- guard-days per site: one row per (site, guard, PHT date)
  gd_det as (select detachment_id, guard_id, d from gd_rows group by 1, 2, 3),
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
  ,
  -- ---------------------------------------------------------------- backlog base
  -- Same filters as `inp` EXCEPT the period (opened to the left) and the status chips
  -- (neutralised). See the header note: a waterfall needs rows `inp` cannot contain.
  bl as (
    -- b.id is not read by anything below; this CTE is scanned per key, so it is narrow.
    select b.created_at, b.decided_at, b.review_status
    from public.uir_stats_base(
      p || jsonb_build_object(
        'basis',  'submitted',
        'from',   '2000-01-01',
        'to',     v_to_d::text,
        'status', jsonb_build_array('pending','for_revision','approved','rejected'))) b
  ),
  -- +1 the PHT day a UIR was filed, -1 the PHT day it was decided. The running sum over
  -- these is "pending at end of day" exactly as spec §5 defines it.
  -- Kept as a two-scan UNION ALL on purpose. Collapsing it to one pass with a
  -- `lateral (values ...)` was tried and MEASURED: it turns into a nested loop over
  -- 9k outer rows and cost 196 ms against 40 ms for the two scans. The win here was
  -- narrowing `bl` above, not reducing the number of passes over it.
  bl_ev as (
    select (created_at at time zone 'Asia/Manila')::date as day, 1 as delta from bl
    union all
    select (decided_at at time zone 'Asia/Manila')::date, -1 from bl where decided_at is not null
  ),
  bl_ev_day as (select day, sum(delta)::int as delta from bl_ev group by 1),
  bl_open   as (select coalesce(sum(delta), 0)::int as n from bl_ev_day where day < v_from_d),
  bl_days   as (select d::date as day from generate_series(v_from_d, v_to_d, interval '1 day') d),
  bl_per_day as (
    select ds.day,
           ((select n from bl_open) + sum(coalesce(e.delta, 0)) over (order by ds.day))::int as pending
    from bl_days ds
    left join bl_ev_day e on e.day = ds.day
  ),
  -- ---------------------------------------------------------------- people
  -- gd_rows already carries detachment_id; resolve its SA once so per-SA guard-days and
  -- the "two a day" share can be computed. A guard-day is attributed to the SA of the
  -- site the guard sounded off at.
  gd_sa as (
    select ss.sa_id, gr.guard_id, gr.d
    from gd_rows gr
    join sa_of_det ss on ss.detachment_id = gr.detachment_id
    where ss.sa_id is not null
    group by 1, 2, 3
  ),
  -- Reads `gd`'s count instead of re-deriving it. Every gd_sa row is a (guard, day)
  -- that gd_rows produced, so it is always present in gd; the left join and the
  -- coalesce keep that a fact the query does not have to rely on.
  gd_sa_counts as (
    select s.sa_id, s.guard_id, s.d, coalesce(c.n, 0) as n
    from gd_sa s
    left join gd c on c.guard_id = s.guard_id and c.d = s.d
  ),
  -- Every guard with a guard-day in range, whether or not they filed anything. A guard
  -- who sounded off twenty days and filed nothing is exactly who "below two a day" is
  -- for, and `inp` does not contain them.
  g_all as (
    select g.guard_id,
           count(*)::int as gd,
           coalesce(c.n, 0)::int as n,
           coalesce(c.rejected, 0)::int as rejected,
           coalesce(c.with_photo, 0)::int as with_photo
    from gd g
    left join (
      select guard_id, count(*) n,
             count(*) filter (where review_status = 'rejected') rejected,
             count(*) filter (where has_photo) with_photo
      from inp group by 1) c on c.guard_id = g.guard_id
    group by g.guard_id, c.n, c.rejected, c.with_photo
  ),
  -- Per-guard figures from the filed side, plus the site they most recently filed from.
  g_filed as (
    select i.guard_id,
           count(*)::int as n,
           count(*) filter (where i.review_status = 'rejected')::int as rejected,
           count(*) filter (where i.has_photo)::int as with_photo,
           (array_agg(coalesce(i.site_name, 'Unknown') order by i.incident_date desc))[1] as site
    from inp i where i.guard_id is not null group by 1
  ),
  -- ---------------------------------------------------------------- data quality
  -- Great-circle metres between the filed GPS point and the site's coordinates.
  -- earthdistance/cube are NOT installed on this project, so this is a plain haversine.
  -- Only 'rooftop' sites are measured: the column's live values are null/failed/manual/
  -- rooftop, there is no 'exact', and hand-placed 'manual' pins are not trustworthy.
  -- Consumed ONCE: gps_measured and gps_far used to be two scalar subqueries over
  -- this CTE, which meant evaluating the haversine projection and re-reading the
  -- tuplestore twice for two numbers off the same rows.
  dq_gps_agg as materialized (
    select count(*)::int as measured, count(*) filter (where m > 500)::int as far
    from (
      select 6371000.0 * 2 * asin(sqrt(
             power(sin(radians(u.latitude::float8 - d.latitude::float8) / 2), 2)
             + cos(radians(d.latitude::float8)) * cos(radians(u.latitude::float8))
             * power(sin(radians(u.longitude::float8 - d.longitude::float8) / 2), 2))) as m
    from inp i
    join public.guard_uirs u on u.id = i.id
    join public.detachments d on d.id = i.detachment_id
    where u.latitude is not null and u.longitude is not null
      and d.latitude is not null and d.longitude is not null
      and d.geocode_precision = 'rooftop'
    ) z
  ),
  -- Every single-row aggregate over `inp` in ONE pass. kpis, status_split, quality,
  -- backlog_age, meta.row_count, the holiday split and seven of the data_quality
  -- counts were nine separate scalar subqueries, i.e. nine scans of a wide
  -- materialised CTE for figures that all come off the same rows. Same figures.
  -- `hd` is distinct on d, so the left join cannot fan a row out.
  agg as materialized (
    select
      count(*) as total,
      count(*) filter (where i.review_status = 'pending') as pending,
      count(*) filter (where i.review_status = 'for_revision') as for_revision,
      count(*) filter (where i.review_status = 'approved') as approved,
      count(*) filter (where i.review_status = 'rejected') as rejected,
      count(*) filter (where i.review_status in ('approved','rejected')) as decided,
      count(distinct i.guard_id) as guards,
      count(distinct i.detachment_id) as sites,
      count(*) filter (where i.review_status = 'pending'
                         and i.created_at < now() - interval '7 days') as pending_over_7d,
      coalesce(max(extract(epoch from now() - i.created_at) / 86400)
               filter (where i.review_status = 'pending'), 0) as oldest_pending_days,
      percentile_cont(0.5) within group
        (order by extract(epoch from i.decided_at - i.created_at) / 3600)
        filter (where i.decided_at is not null) as turnaround_p50_h,
      percentile_cont(0.9) within group
        (order by extract(epoch from i.decided_at - i.created_at) / 3600)
        filter (where i.decided_at is not null) as turnaround_p90_h,
      count(*) filter (where i.decided_at is not null
                         and i.decided_at - i.created_at <= interval '24 hours') as within_24h,
      count(*) filter (where i.has_photo) as with_photo,
      count(*) filter (where i.has_gps) as with_gps,
      count(*) filter (where i.agency_notified) as agency_notified,
      count(*) filter (where i.risk_category in ('red','blue')) as red_blue,
      count(*) filter (where i.risk_category in ('red','blue') and i.agency_notified) as red_blue_agency,
      count(*) filter (where i.created_at - i.incident_date
                             between interval '0' and interval '2 hours') as filed_within_2h,
      count(*) filter (where i.review_status = 'pending'
                         and now() - i.created_at < interval '1 day') as age_lt1d,
      count(*) filter (where i.review_status = 'pending'
                         and now() - i.created_at >= interval '1 day'
                         and now() - i.created_at <  interval '3 days') as age_d1_3,
      count(*) filter (where i.review_status = 'pending'
                         and now() - i.created_at >= interval '3 days'
                         and now() - i.created_at <  interval '7 days') as age_d3_7,
      count(*) filter (where i.review_status = 'pending'
                         and now() - i.created_at >= interval '7 days') as age_gt7,
      count(*) filter (where i.risk_category is null) as no_risk,
      count(*) filter (where not i.has_gps) as no_gps,
      count(*) filter (where i.created_at - i.incident_date > interval '24 hours') as late_gt24h,
      count(*) filter (where i.incident_date - i.created_at > interval '5 minutes') as future_incident,
      count(distinct i.detachment_id)
        filter (where i.sa_id is null and i.detachment_id is not null) as sites_without_sa,
      count(*) filter (where i.sa_id is null and i.review_status = 'pending') as pending_without_sa,
      count(*) filter (where h.d is not null) as hol_n,
      count(*) filter (where h.d is null) as hol_other_n
    from inp i
    left join hd h on h.d = i.incident_day
  ),
  -- unlinked_mcdo_sites and unlinked_mcdo_uirs were byte-for-byte identical anti-joins
  -- run twice, each probing mcdo_stores once per row of `inp`. Counting per site FIRST
  -- makes it one probe per distinct site, and both figures now come off one CTE.
  -- Grouping before the anti-join is exact because the NOT EXISTS depends only on
  -- detachment_id: every row of a site is kept or dropped together.
  dq_unlinked as materialized (
    select t.detachment_id, t.n
    from (
      select i.detachment_id, count(*)::int as n
      from inp i
      where v_mcdo is not null and i.client_id = v_mcdo and i.detachment_id is not null
      group by 1) t
    where not exists (select 1 from public.mcdo_stores m where m.detachment_id = t.detachment_id)
  ),
  -- The three most recent buckets in range; a streak needs a row in all three.
  last3 as (select array_agg(b order by b desc) as bs from (select distinct bucket b from inp order by b desc limit 3) x)
  select jsonb_build_object(
    'meta', jsonb_build_object(
      'from', v_from_d, 'to', v_to_d, 'basis', v_basis, 'by', v_by,
      'generated_at', now(),
      'row_count', (select total from agg),
      'guard_days', (select count(*) from gd)),
    'kpis', (
      select jsonb_build_object(
        'total',        a.total,
        'pending',      a.pending,
        'for_revision', a.for_revision,
        'approved',     a.approved,
        'rejected',     a.rejected,
        'decided',      a.decided,
        'guards',       a.guards,
        'sites',        a.sites,
        'pending_over_7d', a.pending_over_7d,
        'oldest_pending_days', a.oldest_pending_days,
        'turnaround_p50_h', a.turnaround_p50_h,
        'turnaround_p90_h', a.turnaround_p90_h,
        'within_24h', a.within_24h,
        'guard_days',     (select count(*) from gd),
        'guard_days_ge2', (select count(*) from gd where n >= 2),
        'with_photo',  a.with_photo,
        'with_gps',    a.with_gps,
        'agency_notified', a.agency_notified,
        'red_blue',    a.red_blue,
        'red_blue_agency', a.red_blue_agency
      ) from agg a),
    'status_split', (
      select jsonb_build_object(
        'pending', a.pending, 'for_revision', a.for_revision,
        'approved', a.approved, 'rejected', a.rejected)
      from agg a),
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
        'lt1d', a.age_lt1d, 'd1_3', a.age_d1_3, 'd3_7', a.age_d3_7, 'gt7', a.age_gt7)
      from agg a),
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
        'n',          (select hol_n from agg),
        'guard_days', (select count(*) from gd g where exists (select 1 from hd where hd.d = g.d)),
        'other_days', (select count(*) from days) - (select count(*) from hd),
        'other_n',    (select hol_other_n from agg),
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
        'total', a.total,
        'agency_notified', a.agency_notified,
        'with_photo', a.with_photo,
        'with_gps', a.with_gps,
        'filed_within_2h', a.filed_within_2h,
        'red_blue', a.red_blue,
        'red_blue_agency', a.red_blue_agency)
      from agg a),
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
    ,
    -- ============================ PR3 keys ============================
    -- The backlog IGNORES the status chips by design (see the header). `other` is the
    -- residual that a for_revision row carrying a reviewed_at would create; it is 0 today
    -- and the card hides the bar when it is 0, but an unbalanced chart must never be silent.
    'backlog', jsonb_build_object(
      'waterfall', (
        select jsonb_build_object(
          'opening',  (select n from bl_open),
          'new',      count(*) filter (where created_at between v_from and v_to)::int,
          'approved', count(*) filter (where decided_at between v_from and v_to and review_status = 'approved')::int,
          'rejected', count(*) filter (where decided_at between v_from and v_to and review_status = 'rejected')::int,
          'closing',  coalesce((select pending from bl_per_day order by day desc limit 1), (select n from bl_open)),
          'other',    coalesce((select pending from bl_per_day order by day desc limit 1), (select n from bl_open))
                      - ((select n from bl_open)
                         + count(*) filter (where created_at between v_from and v_to)::int
                         - count(*) filter (where decided_at between v_from and v_to and review_status = 'approved')::int
                         - count(*) filter (where decided_at between v_from and v_to and review_status = 'rejected')::int))
        from bl),
      -- No 'age' key here on purpose: PR1's top-level `backlog_age` already carries it.
      'per_day', (
        select coalesce(jsonb_agg(jsonb_build_object('day', day, 'pending', pending) order by day), '[]'::jsonb)
        from bl_per_day)),
    -- Keyword groups in the spec's order of precedence. Rejected rows with a blank reason
    -- get their own group, so the groups always sum to kpis.rejected.
    'rejection_reasons', (
      select coalesce(jsonb_agg(jsonb_build_object('group', grp, 'n', n) order by n desc, grp), '[]'::jsonb)
      from (
        select case
                 when r is null then 'No reason given'
                 when r ~* '(multiple|duplicate|dup|double)'           then 'Duplicate submission'
                 when r ~* '(over uir|over-uir|already 2|exceed)'      then 'Over UIR'
                 when r ~* '(invalid code|wrong code|code)'            then 'Invalid risk code'
                 when r ~* 'close'                                     then 'Already case-closed'
                 when r ~* '(wrong store|wrong detachment|wrong site)' then 'Wrong site'
                 else 'Other' end as grp,
               count(*)::int as n
        from (select nullif(btrim(rejection_reason), '') as r from inp where review_status = 'rejected') x
        group by 1) t),
    -- One row per Security Assistant in charge of at least one site in the filter.
    -- sa_id null (a site with no SA) is folded into a single "No SA on record" row so the
    -- numbers reconcile to kpis.total; it carries a null sa_id and cannot be drilled.
    'by_sa', (
      select coalesce(jsonb_agg(jsonb_build_object(
          'sa_id', t.sa_id, 'sa', coalesce(e.full_name, 'No SA on record'),
          'n', t.n, 'pending', t.pending, 'approved', t.approved, 'rejected', t.rejected,
          'decided', t.decided, 'within_24h', t.within_24h, 'sites', t.sites,
          'median_h', case when t.median_h is null then null else round(t.median_h::numeric, 1) end,
          'guard_days', coalesce(g.gd, 0), 'guard_days_ge2', coalesce(g.gd2, 0)
        ) order by t.n desc, coalesce(e.full_name, 'No SA on record')), '[]'::jsonb)
      from (
        select sa_id,
               count(*)::int n,
               count(*) filter (where review_status = 'pending')::int pending,
               count(*) filter (where review_status = 'approved')::int approved,
               count(*) filter (where review_status = 'rejected')::int rejected,
               count(*) filter (where review_status in ('approved','rejected'))::int decided,
               count(*) filter (where decided_at is not null and decided_at - created_at <= interval '24 hours')::int within_24h,
               count(distinct detachment_id)::int sites,
               percentile_cont(0.5) within group (order by extract(epoch from decided_at - created_at) / 3600)
                 filter (where decided_at is not null) median_h
        from inp group by 1) t
      left join public.employees e on e.id = t.sa_id
      left join (select sa_id, count(*)::int gd, count(*) filter (where n >= 2)::int gd2
                 from gd_sa_counts group by 1) g on g.sa_id = t.sa_id),
    -- ADMIN ONLY. An empty array when the caller did not ask for reviewers. A name the
    -- viewer's RLS hides comes back null and the card renders "Reviewer" (spec §6) — an
    -- absent name means "hidden", never "no such person".
    'by_reviewer', case when not v_reviewers then '[]'::jsonb else (
      select coalesce(jsonb_agg(jsonb_build_object(
          'reviewer_id', t.decider_id, 'reviewer', pr.full_name,
          'decided', t.n, 'approved', t.approved, 'rejected', t.rejected,
          'within_24h', t.within_24h,
          'median_h', case when t.median_h is null then null else round(t.median_h::numeric, 1) end
        ) order by t.n desc), '[]'::jsonb)
      from (
        select decider_id,
               count(*)::int n,
               count(*) filter (where review_status = 'approved')::int approved,
               count(*) filter (where review_status = 'rejected')::int rejected,
               count(*) filter (where decided_at - created_at <= interval '24 hours')::int within_24h,
               percentile_cont(0.5) within group (order by extract(epoch from decided_at - created_at) / 3600) median_h
        from inp where decided_at is not null and decider_id is not null group by 1) t
      left join public.profiles pr on pr.id = t.decider_id) end,
    -- Three leaderboards, ten rows each. `below_2` is built from g_all (guard-days), not
    -- from the filed rows, so a guard who filed NOTHING still appears — that is the point.
    -- The five-guard-day floor keeps a single day's stand-in off the top of the list.
    'guards', jsonb_build_object(
      'most_filed', (
        select coalesce(jsonb_agg(jsonb_build_object(
            'guard_id', t.guard_id, 'guard_code', e.guard_code, 'guard', e.full_name, 'site', t.site,
            'n', t.n, 'rejected', t.rejected, 'with_photo', t.with_photo,
            'guard_days', coalesce(a.gd, 0),
            'per_duty_day', case when coalesce(a.gd, 0) = 0 then null else round((t.n::numeric / a.gd), 2) end)
          order by t.n desc, e.guard_code), '[]'::jsonb)
        from (select * from g_filed order by n desc limit 10) t
        left join public.employees e on e.id = t.guard_id
        left join g_all a on a.guard_id = t.guard_id),
      'most_rejected', (
        select coalesce(jsonb_agg(jsonb_build_object(
            'guard_id', t.guard_id, 'guard_code', e.guard_code, 'guard', e.full_name, 'site', t.site,
            'n', t.n, 'rejected', t.rejected, 'with_photo', t.with_photo,
            'guard_days', coalesce(a.gd, 0),
            'per_duty_day', case when coalesce(a.gd, 0) = 0 then null else round((t.n::numeric / a.gd), 2) end)
          order by t.rejected desc, t.n desc), '[]'::jsonb)
        from (select * from g_filed where rejected > 0 order by rejected desc, n desc limit 10) t
        left join public.employees e on e.id = t.guard_id
        left join g_all a on a.guard_id = t.guard_id),
      'below_2', (
        select coalesce(jsonb_agg(jsonb_build_object(
            'guard_id', t.guard_id, 'guard_code', e.guard_code, 'guard', e.full_name, 'site', f.site,
            'n', t.n, 'rejected', t.rejected, 'with_photo', t.with_photo,
            'guard_days', t.gd,
            'per_duty_day', round((t.n::numeric / t.gd), 2))
          order by (t.n::numeric / t.gd), t.gd desc), '[]'::jsonb)
        from (select * from g_all where gd >= 5 and n < 2 * gd order by (n::numeric / gd), gd desc limit 10) t
        left join public.employees e on e.id = t.guard_id
        left join g_filed f on f.guard_id = t.guard_id)),
    -- Spec §5 "Data quality rows". Every count is inside the current filter, so the card
    -- reads "in this view" and never claims to be an org-wide audit.
    'data_quality', jsonb_build_object(
      'total',            (select total::int from agg),
      'no_risk',          (select no_risk::int from agg),
      'no_gps',           (select no_gps::int from agg),
      'gps_measured',     (select measured from dq_gps_agg),
      'gps_far',          (select far from dq_gps_agg),
      'late_gt24h',       (select late_gt24h::int from agg),
      'future_incident',  (select future_incident::int from agg),
      'unlinked_mcdo_sites', (select count(*)::int from dq_unlinked),
      'unlinked_mcdo_uirs',  (select coalesce(sum(n), 0)::int from dq_unlinked),
      'sites_without_sa',   (select sites_without_sa::int from agg),
      'pending_without_sa', (select pending_without_sa::int from agg)),
    -- A repeat issue present in EACH of the three most recent buckets (spec §5 "streak").
    -- Empty when the range holds fewer than three buckets, which is correct, not a bug.
    'streaks', (
      select coalesce(jsonb_agg(jsonb_build_object(
          'detachment_id', detachment_id, 'site', site, 'type', type, 'n', n) order by n desc, site), '[]'::jsonb)
      from (
        select i.detachment_id, coalesce(i.site_name, 'Unknown') site, i.incident_type type, count(*)::int n
        from inp i, last3 l
        where i.detachment_id is not null and i.incident_type is not null
          and array_length(l.bs, 1) = 3 and i.bucket = any(l.bs)
        group by 1, 2, 3
        having count(distinct i.bucket) = 3
        order by count(*) desc, 2
        limit 10) t)
  ) into v_result;

  return v_result;
end;
$fn$;

-- create or replace keeps the PR1/PR2/PR3 grants; restated so a from-zero replay is explicit.
grant execute on function public.uir_stats(jsonb) to authenticated;

-- replay-ok: smoke calls only. Every assertion below is about the SHAPE of the result
--             (which keys exist, and that figures derived two ways agree with each
--             other), never about a row existing, so the block is a no-op on an empty
--             database rather than a prod-keyed repair.
--
-- Self-verification. uir_stats is plpgsql, so its body is NOT name-resolved at CREATE
-- time (see 20260907180000): a mistyped column in any of the five rewritten CTEs would
-- be accepted here and only raise when the page called it. These calls force every
-- branch to resolve, and then re-check the invariants the aggregation must hold.
do $$
declare
  j jsonb;
  v_keys text[] := array[
    'meta','kpis','status_split','series_status','series_risk','series_type',
    'series_area','series_client','type_totals','series_type_all','top_sites',
    'backlog_age','turnaround','daily','pareto','by_area_city','by_region_pc','sites',
    'repeat_issues','controllable_by_type','dow','holidays','hour_dow','quality',
    'markers','backlog','rejection_reasons','by_sa','by_reviewer','guards',
    'data_quality','streaks'];
  k text;
  v_from date := (now() at time zone 'Asia/Manila')::date - 29;
  v_to   date := (now() at time zone 'Asia/Manila')::date;
  v_p jsonb;
  v_days int;
begin
  -- 1. Every grouping, so date_trunc and the bucket column resolve on all three paths,
  --    and the admin-only by_reviewer branch is compiled as well as the '[]' branch.
  foreach k in array array['day','week','month'] loop
    perform public.uir_stats(jsonb_build_object(
      'from','2026-01-01','to','2026-01-31','by',k,'basis','incident'));
  end loop;
  perform public.uir_stats(
    '{"from":"2026-01-01","to":"2026-01-31","basis":"submitted","include_reviewers":true}'::jsonb);
  perform public.uir_stats('{"from":"2026-01-01","to":"2026-01-31","basis":"decided"}'::jsonb);

  -- 2. Every filter family, so each reference resolved by the rewritten CTEs is typed.
  perform public.uir_stats(('{"from":"2026-01-01","to":"2026-01-31"}'::jsonb)
    || jsonb_build_object(
         'client','00000000-0000-0000-0000-000000000000',
         'area','x','city','x','region','x','pc','x',
         'det','00000000-0000-0000-0000-000000000000',
         'store','00000000-0000-0000-0000-000000000000',
         'sa','00000000-0000-0000-0000-000000000000',
         'guard','00000000-0000-0000-0000-000000000000',
         'reviewer','00000000-0000-0000-0000-000000000000',
         'dow','3',
         'status', jsonb_build_array('pending','approved'),
         'detachment_ids', jsonb_build_array('00000000-0000-0000-0000-000000000000'),
         'store_ids', jsonb_build_array()));

  -- 3. The key set is a contract with lib/uir-stats/types.ts. Losing one is silent:
  --    the card renders empty rather than erroring.
  v_p := jsonb_build_object('from', v_from::text, 'to', v_to::text, 'by', 'day',
                            'basis', 'incident', 'include_reviewers', true);
  j := public.uir_stats(v_p);
  foreach k in array v_keys loop
    if not (j ? k) then raise exception 'uir_stats lost key %', k; end if;
  end loop;

  -- 4. The invariants the rewrite could break, each tying a figure that moved to one
  --    that did not. Absolute counts are NOT asserted: a return-to-pending clears the
  --    decision timestamps, so a closed month's figures legitimately move (spec section 5).
  if (j->'kpis'->>'total')::int <> (j->'meta'->>'row_count')::int then
    raise exception 'kpis.total % <> meta.row_count %',
      j->'kpis'->>'total', j->'meta'->>'row_count';
  end if;
  if (j->'kpis'->>'total')::int <> (j->'quality'->>'total')::int
     or (j->'kpis'->>'total')::int <> (j->'data_quality'->>'total')::int then
    raise exception 'total disagrees across kpis / quality / data_quality: % / % / %',
      j->'kpis'->>'total', j->'quality'->>'total', j->'data_quality'->>'total';
  end if;
  -- status_split now reads the same pass as kpis; they must still agree key for key.
  foreach k in array array['pending','for_revision','approved','rejected'] loop
    if (j->'kpis'->>k)::int <> (j->'status_split'->>k)::int then
      raise exception 'status_split.% % <> kpis.% %', k, j->'status_split'->>k, k, j->'kpis'->>k;
    end if;
  end loop;
  -- backlog_age is bucketed from the same pending set status_split counts.
  if (j->'backlog_age'->>'lt1d')::int + (j->'backlog_age'->>'d1_3')::int
   + (j->'backlog_age'->>'d3_7')::int + (j->'backlog_age'->>'gt7')::int
     <> (j->'status_split'->>'pending')::int then
    raise exception 'backlog_age buckets do not sum to status_split.pending (%)',
      j->'status_split'->>'pending';
  end if;
  -- gps_far is a subset of gps_measured; both now come off one pass.
  if (j->'data_quality'->>'gps_far')::int > (j->'data_quality'->>'gps_measured')::int then
    raise exception 'gps_far % > gps_measured %',
      j->'data_quality'->>'gps_far', j->'data_quality'->>'gps_measured';
  end if;
  -- The two unlinked counts now come off one CTE: sites can never exceed UIRs.
  if (j->'data_quality'->>'unlinked_mcdo_sites')::int
     > (j->'data_quality'->>'unlinked_mcdo_uirs')::int then
    raise exception 'unlinked_mcdo_sites % > unlinked_mcdo_uirs %',
      j->'data_quality'->>'unlinked_mcdo_sites', j->'data_quality'->>'unlinked_mcdo_uirs';
  end if;
  -- The holiday split is one pass now; the two sides must still cover every row.
  if (j->'holidays'->>'n')::int + (j->'holidays'->>'other_n')::int
     <> (j->'kpis'->>'total')::int then
    raise exception 'holidays n + other_n % <> kpis.total %',
      (j->'holidays'->>'n')::int + (j->'holidays'->>'other_n')::int, j->'kpis'->>'total';
  end if;
  -- by_sa is attributed from the shared gd; its rows must still cover every UIR.
  if coalesce((select sum((e->>'n')::int) from jsonb_array_elements(j->'by_sa') e), 0)
     <> (j->'kpis'->>'total')::int then
    raise exception 'by_sa n sum % <> kpis.total %',
      (select sum((e->>'n')::int) from jsonb_array_elements(j->'by_sa') e), j->'kpis'->>'total';
  end if;
  -- guard_days_ge2 now reads gd's own column instead of a second derivation.
  if (j->'kpis'->>'guard_days_ge2')::int > (j->'kpis'->>'guard_days')::int then
    raise exception 'guard_days_ge2 % > guard_days %',
      j->'kpis'->>'guard_days_ge2', j->'kpis'->>'guard_days';
  end if;
  -- The waterfall must still conserve, 'other' must still be zero, and the last
  -- per_day must still equal the closing balance (spec section 5).
  if (j->'backlog'->'waterfall'->>'other')::int <> 0 then
    raise exception 'backlog waterfall does not conserve; other = %',
      j->'backlog'->'waterfall'->>'other';
  end if;
  if (j->'backlog'->'waterfall'->>'opening')::int
   + (j->'backlog'->'waterfall'->>'new')::int
   - (j->'backlog'->'waterfall'->>'approved')::int
   - (j->'backlog'->'waterfall'->>'rejected')::int
     <> (j->'backlog'->'waterfall'->>'closing')::int then
    raise exception 'backlog waterfall arithmetic broken: %', j->'backlog'->'waterfall';
  end if;
  v_days := (v_to - v_from) + 1;
  if jsonb_array_length(j->'backlog'->'per_day') <> v_days then
    raise exception 'backlog.per_day has % entries, window is % days',
      jsonb_array_length(j->'backlog'->'per_day'), v_days;
  end if;
  if (j->'backlog'->'per_day'->-1->>'pending')::int
     <> (j->'backlog'->'waterfall'->>'closing')::int then
    raise exception 'last per_day % <> waterfall closing %',
      j->'backlog'->'per_day'->-1->>'pending', j->'backlog'->'waterfall'->>'closing';
  end if;
end $$;
