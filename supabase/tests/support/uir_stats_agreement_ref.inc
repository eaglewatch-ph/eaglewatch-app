-- supabase/tests/support/uir_stats_agreement_ref.inc
--
-- SHARED PRIVILEGED SETUP of the uir_stats agreement check: the uir_stats_agreement schema, diff_keys, guards_tied_cutoff, the control table and the REFERENCE
-- implementation uir_stats_ref (the restated pre-fix body). Included with psql \ir by BOTH
--   scripts/test_uir_stats_agreement.sql         (the hand-run, every-shape comparison on a private stack), and
--   supabase/tests/uir_stats_agreement_smoke.test.sql   (the CI smoke over a few shapes)
-- so there is ONE copy of the reference to keep in step with the live uir_stats. When a migration changes uir_stats' results, restate the CTE here.
-- Not a test: the extension is .inc on purpose, because `supabase test db` runs every *.sql / *.pg under supabase/tests with pg_prove and an include file
-- (no plan) would fail the run. Only supabase/tests is mounted into that container, which is why the file lives here and not under scripts/.

create schema if not exists uir_stats_agreement;

-- diff_keys(a, b, requested): the sorted, comma-joined list of top-level keys whose values differ over the UNION of both key sets (so a key present on one
-- side only is reported, with SQL NULL distinct from a jsonb null), plus '#keyset' when `requested` is given and b's key set is not exactly that set.
create or replace function uir_stats_agreement.diff_keys(a jsonb, b jsonb, requested text[] default null)
returns text language sql immutable
as $dk$
  select nullif(concat_ws(',',
    (select string_agg(k, ',' order by k)
       from (select jsonb_object_keys(coalesce(a, '{}'::jsonb) || coalesce(b, '{}'::jsonb)) k) u
      where (a -> k) is distinct from (b -> k)),
    case when requested is not null
          and (select coalesce(array_agg(k order by k), '{}') from jsonb_object_keys(coalesce(b, '{}'::jsonb)) k)
              is distinct from (select coalesce(array_agg(distinct x order by x), '{}') from unnest(requested) x)
         then '#keyset' end), '')
$dk$;
-- guards_tied_cutoff(a, b): true ONLY when every difference between the `guards` of a and b is a TIED CUTOFF. The three top-10 lists (most_filed by n;
-- most_rejected by rejected, n; below_2 by per_duty_day, guard_days) cut at LIMIT 10 over a sort key that can tie, and neither the reference nor the live body adds
-- a unique tie-break, so which of several tied rows makes the cutoff is arbitrary. A difference is accepted per list, position by position, ONLY when: both lists
-- are full (10 rows, so a cutoff exists) and the same length; each differing position holds a member the OTHER list does not contain at all (a different
-- member, never the same guard with other values, never a reordering); and both differing rows carry the very same sort keys as the 10th (cutoff) row of BOTH
-- lists. Anything else (a different value, a missing key, a different sort key, a short list, a reorder, another key under `guards`) is NOT a tie: false.
create or replace function uir_stats_agreement.guards_tied_cutoff(a jsonb, b jsonb) returns boolean language sql immutable as $tc$
  with lists(nm, k) as (values ('most_filed', array['n']), ('most_rejected', array['rejected', 'n']), ('below_2', array['per_duty_day', 'guard_days'])),
  ra as (select l.nm, e.o, e.x, (select jsonb_agg(e.x -> t.kk order by t.ord) from unnest(l.k) with ordinality t(kk, ord)) sk
           from lists l cross join lateral jsonb_array_elements(coalesce(a -> 'guards' -> l.nm, '[]'::jsonb)) with ordinality e(x, o)),
  rb as (select l.nm, e.o, e.x, (select jsonb_agg(e.x -> t.kk order by t.ord) from unnest(l.k) with ordinality t(kk, ord)) sk
           from lists l cross join lateral jsonb_array_elements(coalesce(b -> 'guards' -> l.nm, '[]'::jsonb)) with ordinality e(x, o))
  select ((a -> 'guards') - 'most_filed' - 'most_rejected' - 'below_2') is not distinct from ((b -> 'guards') - 'most_filed' - 'most_rejected' - 'below_2')
     and coalesce((
       select bool_and(
         (select count(*) from ra where ra.nm = l.nm) = (select count(*) from rb where rb.nm = l.nm)
         and not exists (
           select 1 from ra join rb on rb.nm = ra.nm and rb.o = ra.o
            where ra.nm = l.nm and ra.x is distinct from rb.x
              and not ((select count(*) from ra c where c.nm = l.nm) = 10
                       and not exists (select 1 from rb m where m.nm = l.nm and m.x -> 'guard_id' = ra.x -> 'guard_id')
                       and not exists (select 1 from ra m where m.nm = l.nm and m.x -> 'guard_id' = rb.x -> 'guard_id')
                       and ra.sk = rb.sk
                       and ra.sk = (select c.sk from ra c where c.nm = l.nm and c.o = 10)
                       and rb.sk = (select c.sk from rb c where c.nm = l.nm and c.o = 10))))
       from lists l), false)
$tc$;
create table if not exists uir_stats_agreement.control(name text primary key, fired boolean not null);

-- ---------------------------------------------------------------- reference (pre-fix)
create or replace function uir_stats_agreement.uir_stats_ref(p jsonb)
returns jsonb
language plpgsql stable security invoker set search_path = public
set plan_cache_mode = 'force_custom_plan'
as $ref$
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
    -- Explicit column list (as the live function), not b.*: RESTATED against the current definition.
    select b.id, b.guard_id, b.detachment_id,
           b.review_status, b.risk_category, b.incident_type,
           b.incident_date, b.created_at, b.decided_at,
           b.agency_notified, b.guard_controllable, b.has_photo, b.has_gps,
           b.rejection_reason, b.decider_id,
           (b.review_status in ('approved','rejected')) as is_decided,
           b.client_id, b.client_name, b.area, b.city, b.site_name,
           b.mcdo_region, b.mcdo_pc, b.sa_id,
           (date_trunc(v_by, b.basis_ts at time zone 'Asia/Manila'))::date as bucket,
           (b.basis_ts at time zone 'Asia/Manila')::date as basis_day,
           (b.incident_date at time zone 'Asia/Manila')::date as incident_day,
           -- Guard-days count a UIR on its DUTY day (public.v_uir_duty_day: a night-shift UIR before 08:00 counts for the night before).
           coalesce(udd.duty_date, (b.incident_date at time zone 'Asia/Manila')::date) as duty_day,
           extract(hour   from (b.incident_date at time zone 'Asia/Manila'))::int as incident_hour,
           extract(isodow from (b.incident_date at time zone 'Asia/Manila'))::int as incident_dow
    from public.uir_stats_base(p) b
    left join public.v_uir_duty_day udd on udd.uir_id = b.id
  ),
  -- Guard-day input, three arms (the shape of 20261125130000). A guard-day is a DUTY day, but uir_stats_base cuts `dow` by the INCIDENT weekday, so:
  --   no `dow`: inp (the period's rows);  `dow` set: the period read WITHOUT `dow` (the weekday cut is the guard-day's own, via the joins below);
  --   plus, on the incident basis, the single day AFTER the period (same filters, no `dow`). inp stops at the period's last incident day, so a
  --   night shift on the last day would otherwise lose its 00:00-07:59 UIRs of the next morning; the joins below only match
  --   guard-days inside the period, so extra rows with a duty date after it never count.
  -- RESTATED (20261211+): the turnaround cohort is the reports DECIDED in the window (basis 'decided'), whatever the page basis; a decision is a STATUS.
  dec_w as (
    select b.review_status, b.decided_at - b.created_at as t
    from public.uir_stats_base(p || jsonb_build_object('basis', 'decided')) b
    where b.review_status in ('approved','rejected')
  ),
  -- RESTATED: the WHEN cards (day-of-week / hour grids, headline hour counts) are pinned to the INCIDENT date: one fresh incident-basis read, never the page basis.
  inc_w as (
    select (b.incident_date at time zone 'Asia/Manila')::date as incident_day,
           extract(hour   from (b.incident_date at time zone 'Asia/Manila'))::int as incident_hour,
           extract(isodow from (b.incident_date at time zone 'Asia/Manila'))::int as incident_dow
    from public.uir_stats_base(p || jsonb_build_object('basis', 'incident')) b
  ),
  inp_gd_src as (
    select i.id, i.guard_id, i.duty_day from inp i where v_dow is null
    union all
    select b.id, b.guard_id, coalesce(udd.duty_date, (b.incident_date at time zone 'Asia/Manila')::date)
    from public.uir_stats_base(p - 'dow') b
    left join public.v_uir_duty_day udd on udd.uir_id = b.id
    where v_dow is not null
    union all
    select b.id, b.guard_id, coalesce(udd.duty_date, (b.incident_date at time zone 'Asia/Manila')::date)
    from public.uir_stats_base((p - 'dow') || jsonb_build_object('from', (v_to_d + 1)::text, 'to', (v_to_d + 1)::text)) b
    left join public.v_uir_duty_day udd on udd.uir_id = b.id
    -- Incident basis only: on 'submitted' / 'decided' the cohort is the period's own submissions / decisions.
    where v_basis not in ('submitted', 'decided')
  ),
  -- Per guard: the UIRs attributed to a duty day inside the period (and on the dow's weekday when set). What g_all compares with gd.
  inp_gd_n as (
    select guard_id, count(*)::int as n_duty
    from inp_gd_src
    where guard_id is not null and duty_day between v_from_d and v_to_d
      and (v_dow is null or extract(isodow from duty_day)::int = v_dow)
    group by 1
  ),
  sa_of_det as (
    select ds.detachment_id, (array_agg(ds.employee_id order by e.full_name))[1] as sa_id
    from public.detachment_supervisors ds
    join public.employees e on e.id = ds.employee_id
    where ds.position = 'Security Assistant'
    group by ds.detachment_id
  ),
  -- RESTATED: shared worked-day evidence, read through public.v_uir_guard_attendance (live starts, confirmed manual attendance, unambiguous
  -- same-day ends; deleted starts never qualify), with the same place/people filters as the UIRs. The window is the view's report_date AND the
  -- evidence_at range, exactly as the live body has it since 20261219100200 (the range lets the planner use the evidence_at index; report_date is the PHT
  -- date of evidence_at in both arms of the view, so it narrows the scan without changing the guard-day set).
  gd_rows as (
    select gs.guard_id, gs.detachment_id, gs.report_date as d
    from public.v_uir_guard_attendance gs
    left join public.detachments dd on dd.id = gs.detachment_id
    left join public.mcdo_stores mm on mm.detachment_id = gs.detachment_id
    left join sa_of_det ss on ss.detachment_id = gs.detachment_id
    where gs.report_date between v_from_d and v_to_d
      and gs.evidence_at >= (v_from_d::timestamp at time zone 'Asia/Manila')
      and gs.evidence_at <  ((v_to_d + 1)::timestamp at time zone 'Asia/Manila')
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
      and (v_dow    is null or extract(isodow from gs.report_date)::int = v_dow)
  ),
  -- guard-days: one row per (guard, PHT date)
  gd as (select guard_id, d from gd_rows group by 1, 2),
  -- guard-days per site: one row per (site, guard, PHT date)
  gd_det as (select detachment_id, guard_id, d from gd_rows group by 1, 2, 3),
  gd_counts as (
    select g.guard_id, g.d, count(i.id) as n
    from gd g
    left join inp_gd_src i on i.guard_id = g.guard_id and i.duty_day = g.d
    group by 1, 2
  ),
  type_totals as (
    select incident_type as type,
           coalesce(mode() within group (order by risk_category), 'none') as risk,
           count(*) as n
    from inp group by 1
  ),
  top_types as (select type from type_totals order by n desc, type limit 10),
  days as (select d::date as day from generate_series(v_from_d, v_to_d, interval '1 day') d)
  ,
  -- ---------------------------------------------------------------- backlog base
  -- Same filters as `inp` EXCEPT the period (opened to the left) and the status chips
  -- (neutralised). See the header note: a waterfall needs rows `inp` cannot contain.
  bl as (
    select b.id, b.created_at, b.decided_at, b.review_status
    from public.uir_stats_base(
      p || jsonb_build_object(
        'basis',  'submitted',
        'from',   '2000-01-01',
        'to',     v_to_d::text,
        'status', jsonb_build_array('pending','for_revision','approved','rejected'))) b
  ),
  -- +1 the PHT day a UIR was filed, -1 the PHT day it was decided. The running sum over
  -- these is "pending at end of day" exactly as spec §5 defines it.
  bl_ev as (
    select (created_at at time zone 'Asia/Manila')::date as day, 1 as delta from bl
    union all
    select (decided_at at time zone 'Asia/Manila')::date, -1 from bl where decided_at is not null   -- RESTATED: leaves the backlog the day it is decided_at-stamped (approved, rejected OR sent back for revision)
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
  gd_sa_counts as (
    select g.sa_id, g.guard_id, g.d, count(i.id) as n
    from gd_sa g
    left join inp_gd_src i on i.guard_id = g.guard_id and i.duty_day = g.d
    group by 1, 2, 3
  ),
  -- Every guard with a guard-day in range, whether or not they filed anything. A guard
  -- who sounded off twenty days and filed nothing is exactly who "below two a day" is
  -- for, and `inp` does not contain them.
  g_all as (
    select g.guard_id,
           count(*)::int as gd,
           coalesce(c.n, 0)::int as n,
           coalesce(cd.n_duty, 0)::int as n_duty,
           coalesce(c.rejected, 0)::int as rejected,
           coalesce(c.with_photo, 0)::int as with_photo
    from gd g
    left join (
      select guard_id, count(*) n,
             count(*) filter (where review_status = 'rejected') rejected,
             count(*) filter (where has_photo) with_photo
      from inp group by 1) c on c.guard_id = g.guard_id
    left join inp_gd_n cd on cd.guard_id = g.guard_id
    group by g.guard_id, c.n, c.rejected, c.with_photo, cd.n_duty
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
  dq_gps as (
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
  ),
  -- The three most recent buckets in range; a streak needs a row in all three.
  -- RESTATED: the three most recent bucket STARTS of the range counted back from its end (a bucket with no rows still counts), not the three latest buckets that hold rows.
  last3 as (select array_agg(b order by b desc) as bs
              from (select (date_trunc(v_by, (v_to_d::timestamp - (('1 ' || v_by)::interval * g))))::date as b from generate_series(0, 2) g) x
             where b >= (date_trunc(v_by, v_from_d::timestamp))::date)
  select jsonb_build_object(
    'meta', jsonb_build_object(
      'from', v_from_d, 'to', v_to_d, 'basis', v_basis, 'by', v_by,
      'generated_at', now(),
      'row_count', (select count(*) from inp)),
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
                              filter (where review_status in ('approved','rejected')),
        'turnaround_p90_h', percentile_cont(0.9) within group
                              (order by extract(epoch from decided_at - created_at) / 3600)
                              filter (where review_status in ('approved','rejected')),
        'within_24h', count(*) filter (where review_status in ('approved','rejected') and decided_at - created_at <= interval '24 hours'),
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
      select coalesce(jsonb_agg(jsonb_build_object('bucket', bucket, 'client', client, 'client_id', client_id, 'n', n) order by bucket, client), '[]'::jsonb)
      from (select bucket, client_id, coalesce(client_name, 'Unknown') client, count(*) n from inp group by 1, 2, 3) t),
    'guard_days', (select jsonb_build_object('days', (select count(*) from gd), 'ge2', (select count(*) from gd_counts where n >= 2))),
    'headlines', (select jsonb_build_object(
        'sa_count', (select count(*) from (select 1 from inp group by sa_id) q),
        'hour_counts', (select jsonb_agg(coalesce(c.n, 0) order by h.hr) from generate_series(0, 23) h(hr) left join (select incident_hour, count(*) n from inc_w group by 1) c on c.incident_hour = h.hr))),
    'type_totals', (
      select coalesce(jsonb_agg(jsonb_build_object('type', type, 'risk', risk, 'n', n) order by n desc, type), '[]'::jsonb)
      from type_totals),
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
          from dec_w x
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
               percentile_cont(0.5) within group (order by extract(epoch from decided_at - created_at) / 3600) filter (where review_status in ('approved','rejected')) median_h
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
      left join (select incident_dow dow, count(*) n from inc_w group by 1) c on c.dow = d.dow
      left join (select extract(isodow from d)::int dow, count(*) gd from gd group by 1) g on g.dow = d.dow),
    -- Non-zero cells only; the client lays out the 7 x 24 grid.
    'hour_dow', (
      select coalesce(jsonb_agg(jsonb_build_object('dow', incident_dow, 'hour', incident_hour, 'n', n) order by incident_dow, incident_hour), '[]'::jsonb)
      from (select incident_dow, incident_hour, count(*) n from inc_w group by 1, 2) t),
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
    -- same place filters).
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
          and (v_det    is null or d.id = v_det)))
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
               count(*) filter (where review_status in ('approved','rejected') and decided_at - created_at <= interval '24 hours')::int within_24h,
               count(distinct detachment_id)::int sites,
               percentile_cont(0.5) within group (order by extract(epoch from decided_at - created_at) / 3600)
                 filter (where review_status in ('approved','rejected')) median_h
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
        from inp where review_status in ('approved','rejected') and decider_id is not null group by 1) t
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
            'per_duty_day', case when coalesce(a.gd, 0) = 0 then null else round((a.n_duty::numeric / a.gd), 2) end)
          order by t.n desc, e.guard_code), '[]'::jsonb)
        from (select * from g_filed order by n desc limit 10) t
        left join public.employees e on e.id = t.guard_id
        left join g_all a on a.guard_id = t.guard_id),
      'most_rejected', (
        select coalesce(jsonb_agg(jsonb_build_object(
            'guard_id', t.guard_id, 'guard_code', e.guard_code, 'guard', e.full_name, 'site', t.site,
            'n', t.n, 'rejected', t.rejected, 'with_photo', t.with_photo,
            'guard_days', coalesce(a.gd, 0),
            'per_duty_day', case when coalesce(a.gd, 0) = 0 then null else round((a.n_duty::numeric / a.gd), 2) end)
          order by t.rejected desc, t.n desc), '[]'::jsonb)
        from (select * from g_filed where rejected > 0 order by rejected desc, n desc limit 10) t
        left join public.employees e on e.id = t.guard_id
        left join g_all a on a.guard_id = t.guard_id),
      'below_2', (
        select coalesce(jsonb_agg(jsonb_build_object(
            'guard_id', t.guard_id, 'guard_code', e.guard_code, 'guard', e.full_name, 'site', f.site,
            'n', t.n, 'rejected', t.rejected, 'with_photo', t.with_photo,
            'guard_days', t.gd,
            'per_duty_day', round((t.n_duty::numeric / t.gd), 2))
          order by (t.n_duty::numeric / t.gd), t.gd desc), '[]'::jsonb)
        from (select * from g_all where gd >= 5 and n_duty < 2 * gd order by (n_duty::numeric / gd), gd desc limit 10) t
        left join public.employees e on e.id = t.guard_id
        left join g_filed f on f.guard_id = t.guard_id)),
    -- Spec §5 "Data quality rows". Every count is inside the current filter, so the card
    -- reads "in this view" and never claims to be an org-wide audit.
    'data_quality', jsonb_build_object(
      'total',            (select count(*)::int from inp),
      'no_risk',          (select count(*)::int from inp where risk_category is null),
      'no_gps',           (select count(*)::int from inp where not has_gps),
      'gps_measured',     (select count(*)::int from dq_gps),
      'gps_far',          (select count(*)::int from dq_gps where m > 500),
      'late_gt24h',       (select count(*)::int from inp where created_at - incident_date > interval '24 hours'),
      'future_incident',  (select count(*)::int from inp where incident_date - created_at > interval '5 minutes'),
      'unlinked_mcdo_sites', (
        select count(distinct i.detachment_id)::int from inp i
        where v_mcdo is not null and i.client_id = v_mcdo and i.detachment_id is not null
          and not exists (select 1 from public.mcdo_stores m where m.detachment_id = i.detachment_id)),
      'unlinked_mcdo_uirs', (
        select count(*)::int from inp i
        where v_mcdo is not null and i.client_id = v_mcdo and i.detachment_id is not null
          and not exists (select 1 from public.mcdo_stores m where m.detachment_id = i.detachment_id)),
      'sites_without_sa',   (select count(distinct detachment_id)::int from inp where sa_id is null and detachment_id is not null),
      'pending_without_sa', (select count(*)::int from inp where sa_id is null and review_status = 'pending')),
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
          -- RESTATED: a streak needs a repeat issue behind it (>= 3 UIRs of that type at that site spanning >= 14 days, over the whole period)
          and (i.detachment_id, i.incident_type) in (
                select r.detachment_id, r.incident_type from inp r
                 where r.detachment_id is not null and r.incident_type is not null
                 group by 1, 2, coalesce(r.site_name, 'Unknown')
                having count(*) >= 3 and (max(r.incident_day) - min(r.incident_day)) >= 14)
        group by 1, 2, 3
        having count(distinct i.bucket) = 3
        order by count(*) desc, 2
        limit 10) t)
  ) into v_result;

  -- p.keys: exactly the requested top-level keys (nested nulls preserved), written independently of the live function's v_known/v_skip logic.
  if p ? 'keys' then
    v_result := (select jsonb_object_agg(k, coalesce(v_result -> k, 'null'::jsonb)) from (select distinct x as k from jsonb_array_elements_text(p -> 'keys') x) q);
  end if;
  return v_result;
end;
$ref$;
