-- 20260914110000_uir_stats_when_cards_incident_pinned.sql
--
-- Pin the UIR "When" cards to the incident date -- the follow-up that
-- 20260914100000_uir_stats_basis_contract.sql recorded in its own header rather than
-- rushing, and the last open half of the owner ruling of 2026-09-11 ("the date it
-- HAPPENED is the default basis for every card ... no card may pick a basis silently").
--
-- THE DEFECT. `dow`, `hour_dow` and `holidays` have always PLACED rows by incident time:
-- inp.incident_day / incident_hour / incident_dow are derived off b.incident_date whatever
-- the page toggle says. But their MEMBERSHIP came from the page basis. So on any basis but
-- 'incident' the grids draw a set whose rows can fall outside the very window the page
-- describes. Measured on prod for 2026-06-01..2026-08-31:
--
--   incident basis   7,687 rows   hour_counts sum 7,687
--   submitted basis  7,636 rows   hour_counts sum 7,636   <- a DIFFERENT population
--   decided basis    7,667 rows   hour_counts sum 7,667
--
--   ...and of the 7,636 submitted-basis rows, 27 have an incident date OUTSIDE the range,
--   so they are placed on days the grid does not draw. They vanish from the chart and
--   were still counted by the section headline above it.
--
-- This is exactly what ci_stats' inc_w fixed on the Critical Incident page
-- (20260911170000): "a calendar that took its MEMBERSHIP from the page basis but its
-- PLACEMENT from the incident date drew an August incident nowhere on a September grid
-- and disagreed with its own table twin".
--
-- THE FIX. An `inc_w` CTE -- the incident window -- and an `agg_inc` materialised pass
-- over it carrying the holiday split, all 24 hourly counters and the `total` they must sum
-- to. `dow`, `hour_dow`, `holidays` and `headlines.hour_counts` read those instead of the
-- cohort pass. `agg` loses its hd join and gets narrower.
--
-- WHY total LIVES ON agg_inc. The old assertion was "the 24 hourly counts sum to
-- kpis.total". Once the counters are pinned that is simply FALSE on a non-incident basis,
-- and correctly so -- kpis is the cohort. The assertion has to be against the population
-- the counters were drawn from, computed in the same pass, or it is asserting a
-- coincidence. That coupling is what 20260914100000 named as the reason to defer this.
--
-- WHAT IS NOT CHANGED, deliberately: the `calendar` card. It reads `daily`, which is keyed
-- on basis_day at BOTH ends -- membership and placement agree -- so it is an honest cohort
-- card, not an instance of this defect, and `daily` also feeds the volume trend and the
-- compare column. It stays `{ kind: 'cohort' }` in lib/uir-stats/basis.ts.
--
-- FIRST PAINT. `headlines` is tier 1 (UIR_SHELL_KEYS), so a naive second uir_stats_base
-- call would land on the blocking path: +17.8 ms on a 94.7 ms shell, measured on prod.
-- `inc_w` short-circuits instead -- on the page's DEFAULT basis the incident window and the
-- page window are the same set, so arm 1 reads the already-materialised `inp` and the
-- second scan does not happen at all. Only a deliberate toggle pays for it.
--
-- MEASURED ON PROD AFTER APPLYING (shell keys only, 3 calls, 2026-06-01..08-31):
--
--                     before    after
--   default basis     94.7 ms   85.7 ms   <- did NOT grow; the short-circuit holds, and
--                                            'agg' lost its hd join on top
--   submitted basis   82.9 ms  111.9 ms   <- arm 2 really does run when the user toggles
--
-- That split is the whole argument for the two-arm CTE: the cost lands only on the
-- deliberate, non-default action, and first paint is untouched.
--
-- VERIFIED LIVE AFTER APPLYING. md5(prosrc) = cba67f0f96e79895d8f653c90f07c6a9, which is
-- the md5 of this file's own dollar-quoted body, and proconfig is
-- {search_path=public, plan_cache_mode=force_custom_plan} -- both pins survived the
-- replace. Over 2026-06-01..08-31:
--
--   kpis.total        7687 / 7636 / 7667   (incident / submitted / decided -- the COHORT,
--                                           correctly still basis-dependent)
--   hour_counts sum   7687 / 7687 / 7687   (PINNED -- was 7687 / 7636 / 7667)
--   dow and hour_dow arrays are byte-identical across all three bases.
--
-- THE PINS ARE REPEATED IN THE DEFINITION ON PURPOSE. `CREATE OR REPLACE FUNCTION ... SET
-- search_path = public` REPLACES the whole proconfig array rather than merging into it, so
-- restating this body without plan_cache_mode = 'force_custom_plan' would silently drop
-- the pin from 20260907230000 -- measured on prod at 1,567 ms custom vs 16,094 ms on the
-- sixth execution of a generic plan. `npm run lint:plan-cache` replays proconfig over the
-- whole migration history for exactly this reason.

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
  -- p.keys (design section 4a). Absent => v_keys stays NULL and every arm below is
  -- taken, which is byte for byte the previous behaviour. Present => only the named
  -- keys are BUILT (the untaken CASE arms are folded at plan time under
  -- force_custom_plan, and their CTEs are never materialised), and v_skip removes the
  -- resulting SQL NULLs from the object so an unasked key is ABSENT, never null.
  v_keys    text[];
  v_skip    text[] := '{}'::text[];
  v_unknown text[];
  -- The top-level key set is a contract with lib/uir-stats/types.ts and with
  -- lib/uir-stats/keys.ts, which npm run lint:stats-keys reads. Order is page order.
  v_known constant text[] := array[
    'meta','kpis','status_split','headlines','guard_days','series_status','series_risk',
    'series_type','series_area','series_client','type_totals','top_sites','backlog_age',
    'turnaround','daily','pareto','by_area_city','by_region_pc','sites','repeat_issues',
    'controllable_by_type','dow','holidays','hour_dow','quality','markers','backlog',
    'rejection_reasons','by_sa','by_reviewer','guards','data_quality','streaks'];
  v_result jsonb;
begin
  if v_from_d is null or v_to_d is null then
    raise exception 'uir_stats: from and to are required (YYYY-MM-DD)';
  end if;

  -- p.keys: build and return exactly the named top-level keys. An unknown name RAISES
  -- rather than being ignored -- silently dropping a typo ships a card that renders
  -- empty instead of loading, which is the failure mode this whole design exists to
  -- remove (design section 4a).
  if p ? 'keys' then
    if jsonb_typeof(p->'keys') <> 'array' then
      raise exception 'uir_stats: p.keys must be a jsonb array of key names, got %',
        coalesce(jsonb_typeof(p->'keys'), 'null');
    end if;
    select array_agg(distinct x) into v_keys from jsonb_array_elements_text(p->'keys') x;
    if v_keys is null then
      raise exception 'uir_stats: p.keys is empty -- omit it to ask for every key';
    end if;
    select array_agg(x order by x) into v_unknown
      from unnest(v_keys) x where not (x = any(v_known));
    if v_unknown is not null then
      raise exception 'uir_stats: unknown key(s) in p.keys: %', array_to_string(v_unknown, ', ');
    end if;
    select coalesce(array_agg(x), '{}'::text[]) into v_skip
      from unnest(v_known) x where not (x = any(v_keys));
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
           -- "Decided" is a STATUS, not the presence of a timestamp: spec §5 says for
           -- revision counts as neither pending nor decided. decided_at is
           -- coalesce(approved_at, rejected_at, reviewed_at), and the status writer
           -- (lib/uir/bulk.ts) stamps reviewed_at for EVERY action including
           -- for_revision -- so `decided_at is not null` also matches a report still
           -- sitting with the guard. Using that as the turnaround / within-24h filter
           -- counted rows in the numerator that `decided` excludes from the
           -- denominator, so "decided within 24 h" could exceed 100 %.
           (b.review_status in ('approved','rejected')) as is_decided,
           b.client_id, b.client_name, b.area, b.city, b.site_name,
           b.mcdo_region, b.mcdo_pc, b.sa_id,
           (date_trunc(v_by, b.basis_ts at time zone 'Asia/Manila'))::date as bucket,
           (b.basis_ts at time zone 'Asia/Manila')::date as basis_day,
           (b.incident_date at time zone 'Asia/Manila')::date as incident_day,
           extract(hour   from (b.incident_date at time zone 'Asia/Manila'))::int as incident_hour,
           extract(isodow from (b.incident_date at time zone 'Asia/Manila'))::int as incident_dow
    from public.uir_stats_base(p) b
  ),
  -- ===================================================================================
  -- THE BASIS/DATE CONTRACT (lib/stats/basis.ts; owner ruling 2026-09-11).
  --
  -- `inp` above is the COHORT set: the page's window on the page's own basis (default
  -- incident). "Time to a decision" is the ruling's own example of a card that measures
  -- STAFF WORK, so its cohort is the reports DECIDED in the window -- not the reports that
  -- happened in it, of which the decided ones happen to be a subset. Its duration math
  -- already read decided_at - created_at whatever the page basis was, so on any basis but
  -- 'decided' the card mixed two definitions: a window on one date and a measure on
  -- another.
  --
  -- One more uir_stats_base call with the same filters and basis 'decided', which keeps it
  -- index-eligible on decided_at rather than filtering a wider scan. An ordinary CTE:
  -- Postgres does not execute a CTE nothing references, so a p.keys request that does not
  -- ask for `turnaround` pays nothing for it.
  --
  -- The review_status filter is the same one `inp.is_decided` applies, and it is load-
  -- bearing: bulk review stamps reviewed_at for EVERY action including for_revision, so
  -- decided_at alone also matches a report still sitting with the guard.
  dec_w as (
    select b.review_status, b.decided_at - b.created_at as t
    from public.uir_stats_base(p || jsonb_build_object('basis', 'decided')) b
    where b.review_status in ('approved','rejected')
  ),
  -- The WHEN cards are PINNED to the incident date (the twin of ci_stats' `inc_w`).
  -- They always PLACED rows by incident time -- incident_day / incident_hour /
  -- incident_dow are derived off b.incident_date whatever the toggle says -- but took
  -- their MEMBERSHIP from the page basis. So on a non-incident basis the hour and
  -- day-of-week grids drew a set whose rows can fall outside the very window the page
  -- describes: measured on prod for 2026-06-01..08-31, basis 'submitted' draws 7,636
  -- rows of which 27 have an incident date outside the range, while 7,687 incidents
  -- actually happened in it. Those 27 are placed on days the grid does not draw, and the
  -- section headline counted them anyway.
  --
  -- THE SHORT-CIRCUIT IS LOAD-BEARING, not a micro-optimisation. `headlines` is tier 1
  -- (UIR_SHELL_KEYS), so a second uir_stats_base call would land on the BLOCKING first
  -- paint: measured on prod at +17.8 ms on a 94.7 ms shell, ~19 %. But the page's default
  -- basis IS 'incident', and on that basis the incident window and the page window are
  -- the same set -- so arm 1 reads the already-materialised `inp` and the extra scan is
  -- not merely cheap, it does not happen. Only a deliberate toggle to submitted/decided
  -- pays for arm 2.
  --
  -- Both arms carry a constant predicate on the plpgsql local `v_basis`. The function is
  -- pinned to plan_cache_mode = 'force_custom_plan', so the value is known at plan time
  -- and the dead arm collapses to a One-Time Filter: false -- uir_stats_base is never
  -- executed under it. The postcondition block below asserts the PIN itself rather than a
  -- wall clock -- a timing assertion would be flaky on a cold CI container, and the pin is
  -- the behaviour that matters.
  inc_w as (
    select i.incident_day, i.incident_hour, i.incident_dow, i.incident_type
    from inp i
    where v_basis = 'incident'
    union all
    select (b.incident_date at time zone 'Asia/Manila')::date,
           extract(hour   from (b.incident_date at time zone 'Asia/Manila'))::int,
           extract(isodow from (b.incident_date at time zone 'Asia/Manila'))::int,
           b.incident_type
    from public.uir_stats_base(p || jsonb_build_object('basis', 'incident')) b
    where v_basis <> 'incident'
  ),
  sa_of_det as (
    select ds.detachment_id, (array_agg(ds.employee_id order by e.full_name))[1] as sa_id
    from public.detachment_supervisors ds
    join public.employees e on e.id = ds.employee_id
    where ds.position = 'Security Assistant'
    group by ds.detachment_id
  ),
  -- Start sound-offs in scope with the same place/people filters as the UIRs.
  -- Soft-deleted sound-offs are EXCLUDED. They used to be kept, copying
  -- v_uir_shortfall_daily (which this migration also fixes): measured on prod,
  -- 283 of 15,725 guard-days in 90 days existed only because of a deleted start,
  -- and 276 of those 283 have no dtr_entries row at all -- so DTR, the attendance
  -- record payroll runs on, already treats them as days nobody worked.
  gd_rows as (
    select gs.guard_id, gs.detachment_id, (gs.submitted_at at time zone 'Asia/Manila')::date as d
    from public.guard_soundoffs gs
    left join public.detachments dd on dd.id = gs.detachment_id
    left join public.mcdo_stores mm on mm.detachment_id = gs.detachment_id
    left join sa_of_det ss on ss.detachment_id = gs.detachment_id
    where gs.type = 'start'
      and gs.deleted_at is null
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
        filter (where i.is_decided) as turnaround_p50_h,
      percentile_cont(0.9) within group
        (order by extract(epoch from i.decided_at - i.created_at) / 3600)
        filter (where i.is_decided) as turnaround_p90_h,
      count(*) filter (where i.is_decided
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
      -- ---------------------------------------------------------- headline scalars
      -- Two collapsed-section headlines each pin a whole grouped key above the fold
      -- (tiered-load design section 2a / D1). Both reduce to figures this pass can
      -- carry, so the key itself becomes deferrable at ~zero marginal cost: `agg` is
      -- already ONE materialised pass over `inp`, and these are filters on it, not
      -- another scan. Each is agreement-tested against the key it stands in for --
      -- scripts/test_uir_stats_headline_scalars.sql.
      --
      -- sa_count == jsonb_array_length(by_sa). by_sa groups `inp` by sa_id and folds
      -- the null group into ONE "No SA on record" row, so it is the number of distinct
      -- non-null SAs plus one when any row has no SA. count(distinct) skips nulls,
      -- which is exactly why the null group has to be added back by hand; the left
      -- join to employees in by_sa cannot add or drop a row.
      (count(distinct i.sa_id)
        + case when count(*) filter (where i.sa_id is null) > 0 then 1 else 0 end)::int as sa_count
    from inp i
  ),
  -- The incident-pinned twin of `agg`: ONE materialised pass over `inc_w` carrying the
  -- holiday split, all 24 hourly counters AND the total they must sum to. `total` is here
  -- rather than read off `kpis` precisely because kpis is the COHORT total -- on a
  -- non-incident basis the two legitimately differ, and the assertion has to be against
  -- the population the counters were actually drawn from, off the same pass.
  --
  -- hour_counts (h00..h23) == heatmapGrid(hour_dow).hourTotals. The `when` headline is
  -- peakWindow(hour_dow, 4), a 4-hour window slid over 24 CIRCULAR start positions
  -- (lib/uir-stats/where-when.ts) -- NOT a fixed set of bands, so it does not reduce to a
  -- handful of filtered counts the way CI's hour_bands does. All 24 hourly totals are
  -- needed; the argmax and the share stay client-side, computed from this array alone
  -- (share = best / sum(hour_counts)).
  -- incident_date is NOT NULL on guard_uirs, so every row falls in exactly one of these
  -- filters and the 24 sum to agg_inc.total -- asserted below, so a future nullable
  -- incident_date raises here instead of silently moving the headline.
  agg_inc as materialized (
    select
      count(*)::int as total,
      count(*) filter (where h.d is not null) as hol_n,
      count(*) filter (where h.d is null) as hol_other_n,
      count(*) filter (where i.incident_hour = 0)::int as h00,
      count(*) filter (where i.incident_hour = 1)::int as h01,
      count(*) filter (where i.incident_hour = 2)::int as h02,
      count(*) filter (where i.incident_hour = 3)::int as h03,
      count(*) filter (where i.incident_hour = 4)::int as h04,
      count(*) filter (where i.incident_hour = 5)::int as h05,
      count(*) filter (where i.incident_hour = 6)::int as h06,
      count(*) filter (where i.incident_hour = 7)::int as h07,
      count(*) filter (where i.incident_hour = 8)::int as h08,
      count(*) filter (where i.incident_hour = 9)::int as h09,
      count(*) filter (where i.incident_hour = 10)::int as h10,
      count(*) filter (where i.incident_hour = 11)::int as h11,
      count(*) filter (where i.incident_hour = 12)::int as h12,
      count(*) filter (where i.incident_hour = 13)::int as h13,
      count(*) filter (where i.incident_hour = 14)::int as h14,
      count(*) filter (where i.incident_hour = 15)::int as h15,
      count(*) filter (where i.incident_hour = 16)::int as h16,
      count(*) filter (where i.incident_hour = 17)::int as h17,
      count(*) filter (where i.incident_hour = 18)::int as h18,
      count(*) filter (where i.incident_hour = 19)::int as h19,
      count(*) filter (where i.incident_hour = 20)::int as h20,
      count(*) filter (where i.incident_hour = 21)::int as h21,
      count(*) filter (where i.incident_hour = 22)::int as h22,
      count(*) filter (where i.incident_hour = 23)::int as h23
    from inc_w i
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
  -- The last three CALENDAR buckets of the selected range, NOT the last three that
  -- happen to hold a UIR. `select distinct bucket ... limit 3` skipped empty periods,
  -- so a "streak" could jump a gap and still claim three consecutive ones. Fewer than
  -- three buckets in range still yields an empty streak list, which is correct.
  last3 as (
    select array_agg(b order by b desc) as bs
    from (select (date_trunc(v_by, (v_to_d::timestamp - (('1 ' || v_by)::interval * g))))::date as b
          from generate_series(0, 2) g) x
    where b >= (date_trunc(v_by, v_from_d::timestamp))::date
  ),
  -- The qualifying repeat-issue set (spec §5): same type at the same site, >= 3 UIRs
  -- in the period, first and last >= 14 days apart. Lifted out of the `repeat_issues`
  -- key so `streaks` can require membership -- without it a streak was any pair
  -- present in three buckets, e.g. three UIRs on three ADJACENT days, which fails the
  -- 14-day span the spec requires.
  -- MATERIALIZED deliberately. Referenced twice when both keys are asked for, but
  -- only ONCE when the page asks for `streaks` alone -- and an inlined aggregate CTE
  -- inside a correlated EXISTS is re-evaluated per row. This function has already
  -- cost one 10-50x plan cliff; do not let the planner choose here.
  rep_issue as materialized (
    select detachment_id, coalesce(site_name, 'Unknown') site, incident_type type,
           coalesce(mode() within group (order by risk_category), 'none') risk,
           count(*) n, min(incident_day) first_day, max(incident_day) last_day,
           (max(incident_day) - min(incident_day)) span
    from inp
    where detachment_id is not null and incident_type is not null
    group by 1, 2, 3
    having count(*) >= 3 and (max(incident_day) - min(incident_day)) >= 14
  )
  select jsonb_build_object(
    'meta', case when v_keys is null or 'meta' = any(v_keys) then jsonb_build_object(
      'from', v_from_d, 'to', v_to_d, 'basis', v_basis, 'by', v_by,
      'generated_at', now(),
      'row_count', (select total from agg)) end,
    'kpis', case when v_keys is null or 'kpis' = any(v_keys) then (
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
        'with_photo',  a.with_photo,
        'with_gps',    a.with_gps,
        'agency_notified', a.agency_notified,
        'red_blue',    a.red_blue,
        'red_blue_agency', a.red_blue_agency
      ) from agg a) end,
    'status_split', case when v_keys is null or 'status_split' = any(v_keys) then (
      select jsonb_build_object(
        'pending', a.pending, 'for_revision', a.for_revision,
        'approved', a.approved, 'rejected', a.rejected)
      from agg a) end,
    -- Guard-days, lifted out of kpis so the shell tier can ask for kpis without it.
    -- This is the one figure on the page whose cost scales with the DATE WINDOW rather
    -- than the incident count: gd_rows scans guard_soundoffs across the whole range, so
    -- it is 34 % of UIR's shell (95 ms) and 67 % of CI's (155 ms) -- on CI's 90-day
    -- default it costs more than all of the incident work put together (design D9).
    -- Three above-the-fold consumers therefore show a placeholder until it lands:
    -- SummaryCard, NotableChanges and the "Guards filing >= 2 a day" KPI tile.
    'guard_days', case when v_keys is null or 'guard_days' = any(v_keys) then (
      select jsonb_build_object('days', count(*), 'ge2', count(*) filter (where n >= 2))
      from gd) end,
    -- Collapsed-section headlines, so a collapsed section no longer holds its grouped
    -- key above the fold (design section 2a / D1). Always in the shell tier: <Section>
    -- renders its headline WHILE COLLAPSED (components/uir-stats/Section.tsx), so these
    -- are read on every request whatever the viewer has open. Both come off `agg`.
    'headlines', case when v_keys is null or 'headlines' = any(v_keys) then (
      select jsonb_build_object(
        -- stands in for jsonb_array_length(by_sa)
        'sa_count', a.sa_count,
        -- stands in for heatmapGrid(hour_dow).hourTotals; index = PHT hour, 0..23
        -- ...off agg_inc, not agg: this array IS the hour grid's column totals, and that
        -- grid is incident-pinned. Reading it off the cohort pass is what let the
        -- section headline describe a different population from the card beneath it.
        'hour_counts', jsonb_build_array(
          w.h00, w.h01, w.h02, w.h03, w.h04, w.h05, w.h06, w.h07,
          w.h08, w.h09, w.h10, w.h11, w.h12, w.h13, w.h14, w.h15,
          w.h16, w.h17, w.h18, w.h19, w.h20, w.h21, w.h22, w.h23))
      from agg a cross join agg_inc w) end,
    'series_status', case when v_keys is null or 'series_status' = any(v_keys) then (
      select coalesce(jsonb_agg(jsonb_build_object('bucket', bucket, 'status', review_status, 'n', n) order by bucket, review_status), '[]'::jsonb)
      from (select bucket, review_status, count(*) n from inp group by 1, 2) t) end,
    'series_risk', case when v_keys is null or 'series_risk' = any(v_keys) then (
      select coalesce(jsonb_agg(jsonb_build_object('bucket', bucket, 'risk', risk, 'n', n) order by bucket, risk), '[]'::jsonb)
      from (select bucket, coalesce(risk_category, 'none') risk, count(*) n from inp group by 1, 2) t) end,
    'series_type', case when v_keys is null or 'series_type' = any(v_keys) then (
      select coalesce(jsonb_agg(jsonb_build_object('bucket', bucket, 'type', type, 'risk', risk, 'n', n) order by bucket, n desc), '[]'::jsonb)
      from (
        select i.bucket,
               case when tt.type is not null then i.incident_type else '__other' end as type,
               case when tt.type is not null then coalesce(i.risk_category, 'none') else 'none' end as risk,
               count(*) n
        from inp i left join top_types tt on tt.type = i.incident_type
        group by 1, 2, 3) t) end,
    'series_area', case when v_keys is null or 'series_area' = any(v_keys) then (
      select coalesce(jsonb_agg(jsonb_build_object('bucket', bucket, 'area', area, 'n', n) order by bucket, area), '[]'::jsonb)
      from (select bucket, coalesce(area, 'Unknown') area, count(*) n from inp group by 1, 2) t) end,
    'series_client', case when v_keys is null or 'series_client' = any(v_keys) then (
      select coalesce(jsonb_agg(jsonb_build_object('bucket', bucket, 'client', client, 'n', n) order by bucket, client), '[]'::jsonb)
      from (select bucket, coalesce(client_name, 'Unknown') client, count(*) n from inp group by 1, 2) t) end,
    'type_totals', case when v_keys is null or 'type_totals' = any(v_keys) then (
      select coalesce(jsonb_agg(jsonb_build_object('type', type, 'risk', risk, 'n', n) order by n desc, type), '[]'::jsonb)
      from type_totals) end,
    'top_sites', case when v_keys is null or 'top_sites' = any(v_keys) then (
      select coalesce(jsonb_agg(jsonb_build_object('detachment_id', detachment_id, 'site', site_name, 'n', n) order by n desc), '[]'::jsonb)
      from (select detachment_id, site_name, count(*) n from inp group by 1, 2 order by n desc limit 10) t) end,
    'backlog_age', case when v_keys is null or 'backlog_age' = any(v_keys) then (
      select jsonb_build_object(
        'lt1d', a.age_lt1d, 'd1_3', a.age_d1_3, 'd3_7', a.age_d3_7, 'gt7', a.age_gt7)
      from agg a) end,
    'turnaround', case when v_keys is null or 'turnaround' = any(v_keys) then (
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
        ) y group by k, ord) z) end,

    -- ============================ PR2 keys ============================
    -- One row per PHT day in range (zero days included, so the calendar has a
    -- square for every day). n is on the BASIS day, gd = guard-days that day.
    'daily', case when v_keys is null or 'daily' = any(v_keys) then (
      select coalesce(jsonb_agg(jsonb_build_object('day', day, 'n', n, 'gd', gd, 'avg7', round(avg7::numeric, 2)) order by day), '[]'::jsonb)
      from (
        select ds.day, coalesce(c.n, 0) as n, coalesce(g.gd, 0) as gd,
               avg(coalesce(c.n, 0)) over (order by ds.day rows between 6 preceding and current row) as avg7
        from days ds
        left join (select basis_day, count(*) n from inp group by 1) c on c.basis_day = ds.day
        left join (select d, count(*) gd from gd group by 1) g on g.d = ds.day
      ) t) end,
    -- Every type, descending, with the running share (the 80 % cut is drawn client-side).
    'pareto', case when v_keys is null or 'pareto' = any(v_keys) then (
      select coalesce(jsonb_agg(jsonb_build_object('type', type, 'risk', risk, 'n', n, 'cum_share', round(cum::numeric / greatest(tot, 1), 4)) order by n desc, type), '[]'::jsonb)
      from (select type, risk, n, sum(n) over (order by n desc, type) cum, sum(n) over () tot from type_totals) t) end,
    -- Flat area/city/site rows; the client nests them (lib/uir-stats/where-when.ts nestAreaCity).
    'by_area_city', case when v_keys is null or 'by_area_city' = any(v_keys) then (
      select coalesce(jsonb_agg(jsonb_build_object('area', area, 'city', city, 'detachment_id', detachment_id, 'site', site, 'n', n, 'red_blue', rb, 'rejected', rej) order by n desc), '[]'::jsonb)
      from (select coalesce(area, 'Unknown') area, coalesce(city, 'Unknown') city, detachment_id, coalesce(site_name, 'Unknown') site,
                   count(*) n, count(*) filter (where risk_category in ('red','blue')) rb, count(*) filter (where review_status = 'rejected') rej
            from inp group by 1, 2, 3, 4) t) end,
    -- McDonald's only. Rows with region/pc null are the "no store record linked" bucket.
    'by_region_pc', case when v_keys is null or 'by_region_pc' = any(v_keys) then (
      select coalesce(jsonb_agg(jsonb_build_object('region', region, 'pc', pc, 'n', n, 'red_blue', rb, 'rejected', rej, 'sites', sites) order by n desc), '[]'::jsonb)
      from (select mcdo_region region, mcdo_pc pc, count(*) n,
                   count(*) filter (where risk_category in ('red','blue')) rb,
                   count(*) filter (where review_status = 'rejected') rej,
                   count(distinct detachment_id) sites
            from inp where v_mcdo is not null and client_id = v_mcdo group by 1, 2) t) end,
    -- Every site in the filter, with what the ranking, quadrant, evidence and
    -- compare cards need. weighted = Blue 4 · Red 3 · Orange 2 · Green 1 (spec §5).
    'sites', case when v_keys is null or 'sites' = any(v_keys) then (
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
               percentile_cont(0.5) within group (order by extract(epoch from decided_at - created_at) / 3600) filter (where is_decided) median_h
        from inp group by 1, 2, 3, 4, 5) s
      left join (select detachment_id, count(*) gd, count(distinct guard_id) guards from gd_det group by 1) g
        on g.detachment_id = s.detachment_id) end,
    -- Same type at the same site, >= 3 UIRs, first and last >= 14 days apart (spec §5).
    'repeat_issues', case when v_keys is null or 'repeat_issues' = any(v_keys) then (
      select coalesce(jsonb_agg(jsonb_build_object('detachment_id', detachment_id, 'site', site, 'type', type, 'risk', risk, 'n', n,
                                                   'first', first_day, 'last', last_day, 'span_days', span) order by n desc, span desc, site), '[]'::jsonb)
      from rep_issue) end,
    -- guard_controllable is nullable: guard = true, store = false, unknown = null.
    'controllable_by_type', case when v_keys is null or 'controllable_by_type' = any(v_keys) then (
      select coalesce(jsonb_agg(jsonb_build_object('type', type, 'risk', risk, 'guard', g, 'store', s, 'unknown', u) order by (g + s + u) desc, type), '[]'::jsonb)
      from (select incident_type type, coalesce(mode() within group (order by risk_category), 'none') risk,
                   count(*) filter (where guard_controllable = true) g,
                   count(*) filter (where guard_controllable = false) s,
                   count(*) filter (where guard_controllable is null) u
            from inp group by 1) t) end,
    -- ISO day of week 1 (Mon) .. 7 (Sun) on the incident time; guard-days per weekday alongside.
    'dow', case when v_keys is null or 'dow' = any(v_keys) then (
      select coalesce(jsonb_agg(jsonb_build_object('dow', d.dow, 'n', coalesce(c.n, 0), 'guard_days', coalesce(g.gd, 0)) order by d.dow), '[]'::jsonb)
      from generate_series(1, 7) d(dow)
      left join (select incident_dow dow, count(*) n from inc_w group by 1) c on c.dow = d.dow
      left join (select extract(isodow from d)::int dow, count(*) gd from gd group by 1) g on g.dow = d.dow) end,
    -- Holiday vs non-holiday split, both sides with their guard-days so the client
    -- can compare per guard-day. top_types = what gets filed on holidays.
    'holidays', case when v_keys is null or 'holidays' = any(v_keys) then (
      select jsonb_build_object(
        'days',       (select count(*) from hd),
        'n',          (select hol_n from agg_inc),
        'guard_days', (select count(*) from gd g where exists (select 1 from hd where hd.d = g.d)),
        'other_days', (select count(*) from days) - (select count(*) from hd),
        'other_n',    (select hol_other_n from agg_inc),
        'other_guard_days', (select count(*) from gd g where not exists (select 1 from hd where hd.d = g.d)),
        'top_types',  (select coalesce(jsonb_agg(jsonb_build_object('type', type, 'n', n) order by n desc), '[]'::jsonb)
                       from (select incident_type type, count(*) n from inc_w i
                             where exists (select 1 from hd where hd.d = i.incident_day)
                             group by 1 order by n desc limit 3) t))) end,
    -- Non-zero cells only; the client lays out the 7 x 24 grid.
    'hour_dow', case when v_keys is null or 'hour_dow' = any(v_keys) then (
      select coalesce(jsonb_agg(jsonb_build_object('dow', incident_dow, 'hour', incident_hour, 'n', n) order by incident_dow, incident_hour), '[]'::jsonb)
      from (select incident_dow, incident_hour, count(*) n from inc_w group by 1, 2) t) end,
    -- Report-quality counts. filed_within_2h = created_at - incident_date in [0, 2 h] (spec §5).
    'quality', case when v_keys is null or 'quality' = any(v_keys) then (
      select jsonb_build_object(
        'total', a.total,
        'agency_notified', a.agency_notified,
        'with_photo', a.with_photo,
        'with_gps', a.with_gps,
        'filed_within_2h', a.filed_within_2h,
        'red_blue', a.red_blue,
        'red_blue_agency', a.red_blue_agency)
      from agg a) end,
    -- Reference-line markers for the daily trend: site go-lives (detachments.start_date,
    -- same place filters) and holidays in range.
    'markers', case when v_keys is null or 'markers' = any(v_keys) then jsonb_build_object(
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
     end,
    -- ============================ PR3 keys ============================
    -- The backlog IGNORES the status chips by design (see the header). `other` is the
    -- residual that a for_revision row carrying a reviewed_at would create; it is 0 today
    -- and the card hides the bar when it is 0, but an unbalanced chart must never be silent.
    'backlog', case when v_keys is null or 'backlog' = any(v_keys) then jsonb_build_object(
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
        from bl_per_day)) end,
    -- Keyword groups in the spec's order of precedence. Rejected rows with a blank reason
    -- get their own group, so the groups always sum to kpis.rejected.
    'rejection_reasons', case when v_keys is null or 'rejection_reasons' = any(v_keys) then (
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
        group by 1) t) end,
    -- One row per Security Assistant in charge of at least one site in the filter.
    -- sa_id null (a site with no SA) is folded into a single "No SA on record" row so the
    -- numbers reconcile to kpis.total; it carries a null sa_id and cannot be drilled.
    'by_sa', case when v_keys is null or 'by_sa' = any(v_keys) then (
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
               count(*) filter (where is_decided and decided_at - created_at <= interval '24 hours')::int within_24h,
               count(distinct detachment_id)::int sites,
               percentile_cont(0.5) within group (order by extract(epoch from decided_at - created_at) / 3600)
                 filter (where is_decided) median_h
        from inp group by 1) t
      left join public.employees e on e.id = t.sa_id
      left join (select sa_id, count(*)::int gd, count(*) filter (where n >= 2)::int gd2
                 from gd_sa_counts group by 1) g on g.sa_id = t.sa_id) end,
    -- ADMIN ONLY. An empty array when the caller did not ask for reviewers. A name the
    -- viewer's RLS hides comes back null and the card renders "Reviewer" (spec §6) — an
    -- absent name means "hidden", never "no such person".
    'by_reviewer', case when v_keys is null or 'by_reviewer' = any(v_keys) then case when not v_reviewers then '[]'::jsonb else (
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
        from inp where is_decided and decider_id is not null group by 1) t
      left join public.profiles pr on pr.id = t.decider_id) end end,
    -- Three leaderboards, ten rows each. `below_2` is built from g_all (guard-days), not
    -- from the filed rows, so a guard who filed NOTHING still appears — that is the point.
    -- The five-guard-day floor keeps a single day's stand-in off the top of the list.
    'guards', case when v_keys is null or 'guards' = any(v_keys) then jsonb_build_object(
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
        left join g_filed f on f.guard_id = t.guard_id)) end,
    -- Spec §5 "Data quality rows". Every count is inside the current filter, so the card
    -- reads "in this view" and never claims to be an org-wide audit.
    'data_quality', case when v_keys is null or 'data_quality' = any(v_keys) then jsonb_build_object(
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
      'pending_without_sa', (select pending_without_sa::int from agg)) end,
    -- A repeat issue present in EACH of the three most recent buckets (spec §5 "streak").
    -- Empty when the range holds fewer than three buckets, which is correct, not a bug.
    'streaks', case when v_keys is null or 'streaks' = any(v_keys) then (
      select coalesce(jsonb_agg(jsonb_build_object(
          'detachment_id', detachment_id, 'site', site, 'type', type, 'n', n) order by n desc, site), '[]'::jsonb)
      from (
        select i.detachment_id, coalesce(i.site_name, 'Unknown') site, i.incident_type type, count(*)::int n
        from inp i, last3 l
        where i.detachment_id is not null and i.incident_type is not null
          and array_length(l.bs, 1) = 3 and i.bucket = any(l.bs)
          -- EXISTS rather than a join: rep_issue holds one row per (site, type) today,
          -- so a join would not multiply -- but EXISTS cannot inflate count(*) if that
          -- ever stops being true.
          and exists (select 1 from rep_issue ri
                       where ri.detachment_id = i.detachment_id and ri.type = i.incident_type)
        group by 1, 2, 3
        having count(distinct i.bucket) = 3
        order by count(*) desc, 2
        limit 10) t) end
  ) - v_skip into v_result;

  return v_result;
end;
$fn$;


-- ======================================================================================
-- POSTCONDITIONS. Accumulated into problems[] and raised ONCE, so a red log is a complete
-- worklist rather than one finding per CI round-trip. Every append is typed via format().
--
-- replay-ok: smoke calls and shape assertions only -- every arm compares figures returned
--            by uir_stats calls made in this same block, so an empty database satisfies
--            all of them (0 = 0) instead of raising. The all-zeros UUIDs the guard sees
--            are deliberately NON-existent sentinels that exercise each filter's code
--            path; nothing here is keyed to a production row. The corruption control
--            still fires from zero, which is the part worth checking: it increments
--            hour_counts[0], so on an empty database it compares 1 against 0 and is
--            caught, rather than passing vacuously the way an empty-vs-empty control would.
-- ======================================================================================
do $$
declare
  k text;
  v_case int;
  v_expect int;
  v_got int;
  v_local text[];
  v_from date := (now() at time zone 'Asia/Manila')::date - 89;
  v_to   date := (now() at time zone 'Asia/Manila')::date;
  v_p jsonb;
  v_keys jsonb := jsonb_build_array('kpis','headlines','dow','hour_dow','holidays');
  j_inc jsonb;
  j_oth jsonb;
  jx jsonb;
  problems text[] := '{}';
begin
  -- 1. Every grouping and every basis, so inc_w and agg_inc are name-resolved and typed on
  --    all of them. A plpgsql body is NOT resolved at CREATE time.
  foreach k in array array['day','week','month'] loop
    perform public.uir_stats(jsonb_build_object(
      'from','2026-01-01','to','2026-01-31','by',k,'basis','incident'));
  end loop;
  foreach k in array array['incident','submitted','decided'] loop
    perform public.uir_stats(jsonb_build_object(
      'from','2026-01-01','to','2026-01-31','by','week','basis',k));
  end loop;

  -- 2. Every filter family, so each reference inc_w resolves is typed.
  perform public.uir_stats(('{"from":"2026-01-01","to":"2026-01-31"}'::jsonb)
    || jsonb_build_object(
         'client','00000000-0000-0000-0000-000000000000',
         'area','x','city','x','region','x','pc','x',
         'det','00000000-0000-0000-0000-000000000000',
         'store','00000000-0000-0000-0000-000000000000',
         'sa','00000000-0000-0000-0000-000000000000',
         'guard','00000000-0000-0000-0000-000000000000',
         'risk', jsonb_build_array('red'), 'type', jsonb_build_array('x'),
         'agency', true, 'ctrl', false, 'photos', true, 'gps', false,
         'hour', 3, 'dow', 5,
         'status', jsonb_build_array('approved','rejected')));

  -- 3. Each When key on its own, which is how the tiered loader asks for them -- and
  --    `headlines` alone, which is how the SHELL asks for hour_counts.
  foreach k in array array['dow','hour_dow','holidays','headlines'] loop
    perform public.uir_stats(jsonb_build_object(
      'from', v_from::text, 'to', v_to::text, 'by','week','basis','incident',
      'keys', jsonb_build_array(k)));
  end loop;

  -- 4. THE CONTRACT ARM. Ask for the When keys on a NON-incident basis; every one of them
  --    must describe the INCIDENT window. That is the whole pin, and it is only
  --    observable off-default -- on the default basis the two windows coincide and any
  --    implementation, including the broken one, passes.
  --
  --    Run twice: once clean, once against a deliberately corrupted result which MUST be
  --    caught. An arm that has never failed has not been shown to measure anything.
  v_p := jsonb_build_object('from', v_from::text, 'to', v_to::text, 'by','day');
  j_inc := public.uir_stats(v_p || jsonb_build_object('basis','incident',  'keys', v_keys));
  j_oth := public.uir_stats(v_p || jsonb_build_object('basis','submitted', 'keys', v_keys));

  if not (j_oth ? 'headlines') or not (j_oth ? 'dow') or not (j_oth ? 'hour_dow') or not (j_oth ? 'holidays') then
    problems := problems || 'uir_stats lost one of the When keys'::text;
  else
    v_expect := (j_inc->'kpis'->>'total')::int;

    for v_case in 0..1 loop
      if v_case = 0 then
        jx := j_oth;
      else
        -- Corrupt hour 0 of the headline array. This control can always fire, even on an
        -- empty database, because 0 + 1 is still distinguishable from 0.
        jx := jsonb_set(j_oth, '{headlines,hour_counts,0}',
                        to_jsonb(coalesce((j_oth->'headlines'->'hour_counts'->>0)::int, 0) + 1));
      end if;
      v_local := '{}';

      -- a. the section headline's 24 hourly totals
      v_got := coalesce((select sum(e::text::int)::int
                         from jsonb_array_elements_text(jx->'headlines'->'hour_counts') e), 0);
      if v_got is distinct from v_expect then
        v_local := v_local || format('headlines.hour_counts sums to %s on the submitted basis but the incident window holds %s rows', v_got, v_expect);
      end if;

      -- b. the day-of-week bars
      v_got := coalesce((select sum((e->>'n')::int)::int from jsonb_array_elements(jx->'dow') e), 0);
      if v_got is distinct from v_expect then
        v_local := v_local || format('dow sums to %s but the incident window holds %s rows', v_got, v_expect);
      end if;

      -- c. the hour x day-of-week grid
      v_got := coalesce((select sum((e->>'n')::int)::int from jsonb_array_elements(jx->'hour_dow') e), 0);
      if v_got is distinct from v_expect then
        v_local := v_local || format('hour_dow sums to %s but the incident window holds %s rows', v_got, v_expect);
      end if;

      -- d. the holiday split is a partition of the same window
      v_got := (jx->'holidays'->>'n')::int + (jx->'holidays'->>'other_n')::int;
      if v_got is distinct from v_expect then
        v_local := v_local || format('holidays n + other_n = %s but the incident window holds %s rows', v_got, v_expect);
      end if;

      -- e. the pin stated directly: the arrays themselves must be IDENTICAL to the ones
      --    the incident basis returns, not merely equal in total.
      if (jx->'dow') is distinct from (j_inc->'dow') then
        v_local := v_local || 'dow differs between the submitted and incident bases -- it is not pinned'::text;
      end if;
      if (jx->'hour_dow') is distinct from (j_inc->'hour_dow') then
        v_local := v_local || 'hour_dow differs between the submitted and incident bases -- it is not pinned'::text;
      end if;

      if v_case = 0 and array_length(v_local, 1) > 0 then
        problems := problems || v_local;
      elsif v_case = 1 and coalesce(array_length(v_local, 1), 0) = 0 then
        problems := problems || 'the When-card control was not caught -- the contract arms measure nothing'::text;
      end if;
    end loop;

    -- f. Non-vacuity, and ONLY where the data can show it. If the two bases happen to
    --    hold the same rows (an empty database, or a window nothing straddles) then arms
    --    a-e are satisfied by any implementation and prove nothing -- so say that in the
    --    log rather than reporting a pass that was never tested.
    if (j_oth->'kpis'->>'total')::int = (j_inc->'kpis'->>'total')::int then
      raise notice 'uir_stats When pin: the submitted and incident windows hold the same % rows here, so arms a-e were not discriminating (expected off-prod)', v_expect;
    else
      raise notice 'uir_stats When pin: discriminating -- cohort total % vs incident total %',
        (j_oth->'kpis'->>'total')::int, v_expect;
    end if;
  end if;

  if array_length(problems, 1) > 0 then
    raise exception E'uir_stats When-card pin: % postcondition(s) failed:\n  - %',
      array_length(problems, 1), array_to_string(problems, E'\n  - ');
  end if;
  raise notice 'uir_stats When-card pin: all postconditions passed';
end $$;
