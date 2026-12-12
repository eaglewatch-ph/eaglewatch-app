-- Regression test: public.uir_stats_base(jsonb) still returns exactly the row set
-- the pre-fix definition returned, for every filter shape the page can build.
--
-- WHY THIS EXISTS
-- Migration 20260907180000_uir_stats_base_query_shape.sql rewrote uir_stats_base
-- for speed: LANGUAGE sql -> plpgsql, the ~25 filter values moved out of a
-- CROSS JOINed `args` CTE into locals, the basis CASE split into three arms over
-- plain columns, and the detachment/client/mcdo_store/SA joins folded into one
-- materialized `site` dimension. None of that was meant to change a single row.
--
-- uir_stats_base is the shared row source under uir_stats (called twice) and
-- uir_stats_rows (drill-down panel + CSV export), so a silent semantic drift here
-- shows up as wrong numbers on every card of the UIR Statistics page at once, and
-- nothing else would catch it. The pre-fix definition is kept below as the
-- reference implementation, exactly as duty_streak_is_bounded() is kept beside
-- v_dtr_consecutive_streaks in scripts/test_streak_bounds_agreement.sql.
--
-- The trap this guards against is specific: the fix moved five filters
-- (client/area/city/region/pc/sa) from correlated left joins onto a single
-- pre-joined dimension. That is only equivalent because guard_uirs.detachment_id
-- is NOT NULL with an FK to detachments, mcdo_stores.detachment_id is unique, and
-- the SA sub-select is grouped by detachment_id. Arm D re-checks those three facts,
-- so if the data ever stops honouring them this test says so instead of drifting.
--
-- HOW TO RUN
--   Supabase MCP: mcp__plugin_supabase_supabase__execute_sql against the LIVE
--   prod ref rpsofnajoxtapqclvfyp ("EWI App (Singapore)"). Paste this whole file
--   as one query -- the statements share a session and the temp objects must too.
--   psql: \i scripts/test_uir_stats_base_agreement.sql
--
--   PASS  -> a one-row summary whose `verdict` column starts with PASS.
--   FAIL  -> the run ERRORs; the message names the arm and the counts.
--
-- WHAT THE POSITIVE CONTROL SHOWED (2026-09-07)
-- Breaking the live function three deliberate ways: dropping a filter predicate is
-- caught by ARM A; a junk `basis` is caught only because of the `basis_garbage`
-- shape below; and turning the `left join site` into an inner join is a genuine
-- no-op on today's data, because no guard_uirs row has a null or orphan
-- detachment_id. ARM D is what guards THAT precondition -- so if arm D ever fires,
-- re-read the join too, not just the data.
--
-- RUNNING IT AGAINST A DELIBERATELY BROKEN FUNCTION
-- This file opens its own transaction. Do NOT paste it inside an outer
-- begin/rollback -- its literal `commit;` would commit your modification. Strip
-- the `begin isolation level repeatable read;` / `commit;` lines instead.
--
-- SAFETY
-- Read-only against every real table. It creates one pg_temp function and three
-- TEMP tables, all of which die with the session. It writes nothing.
--
-- COST
-- ~45 shapes evaluated twice (once per implementation) over guard_uirs, then one
-- two-way EXCEPT ALL over the ~150k resulting rows. Roughly 30-40s on the current
-- ~9k-row table. If it ever outgrows the MCP tool's client-side timeout again,
-- split it at the `create temp table _uirbase_diff` line -- everything above is
-- the expensive half and everything below only reads that one row.

-- ---------------------------------------------------------------------------
-- The PRE-FIX definition, verbatim, as the reference implementation.
-- Do not "tidy" this to match the live one -- the whole point is that it is the
-- independent second opinion. If a future change to uir_stats_base is a
-- deliberate semantic change, update this copy in the SAME commit and say why.
-- ---------------------------------------------------------------------------
-- This test builds two temp tables from live public.guard_uirs in two separate
-- statements. Under the default READ COMMITTED isolation each statement takes
-- its own fresh snapshot, so a concurrent write on prod between them (e.g. an
-- admin approving a UIR) makes the two "copies" of the same row disagree on
-- purpose -- a false ARM A failure that has nothing to do with uir_stats_base.
-- REPEATABLE READ pins one snapshot for the whole script so both temp tables
-- see identical data. Read-only: no real object is touched or written.
begin isolation level repeatable read;

-- (the temp schema must exist before a pg_temp function can be created)
create temp table _uirbase_shapes(k text, p jsonb);

create function pg_temp.uir_stats_base_prev(p jsonb)
 returns table(id uuid, guard_id uuid, store_id uuid, detachment_id uuid,
   review_status text, risk_category text, incident_type text,
   incident_date timestamptz, created_at timestamptz, decided_at timestamptz,
   basis_ts timestamptz, agency_notified boolean, guard_controllable boolean,
   has_photo boolean, has_gps boolean, rejection_reason text, decider_id uuid,
   client_id uuid, client_name text, area text, city text, site_name text,
   mcdo_region text, mcdo_pc text, sa_id uuid)
 language sql stable security invoker set search_path to 'public'
as $prev$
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
$prev$;

-- ---------------------------------------------------------------------------
-- The shape matrix. Values are pulled from LIVE data wherever possible, so the
-- test keeps biting as the data moves -- a shape hard-coded to a value that has
-- since disappeared would return zero rows on both sides and prove nothing.
-- Arm B below is what stops that silently happening.
-- ---------------------------------------------------------------------------
-- a wide window, so the filtered shapes have something to match
insert into _uirbase_shapes
  select 'basis_' || b,
         jsonb_build_object('from','2026-01-01','to','2026-12-31','basis', b)
  from unnest(array['incident','submitted','decided']) b;
-- an ABSENT basis must behave exactly like 'incident'
insert into _uirbase_shapes values
  ('basis_absent', '{"from":"2026-01-01","to":"2026-12-31"}'::jsonb),
  ('basis_blank',  '{"from":"2026-01-01","to":"2026-12-31","basis":""}'::jsonb),
  -- A basis outside the enum. This is the ONLY shape that separates the live
  -- function's `v_basis not in ('submitted','decided')` third arm from a narrower
  -- `v_basis = 'incident'`: the two behave identically for submitted / decided /
  -- incident / absent / blank, because v_basis is coalesced to 'incident' before the
  -- WHERE clause ever runs. The pre-fix CASE fell through its ELSE for a junk basis
  -- and returned rows, so the rewrite must too -- narrowing that arm would silently
  -- return ZERO rows for any caller who hand-posts a bad basis. The app's toRpcInput
  -- can only emit the three enum values, so this is a robustness arm, not a live bug.
  -- Found by positive-controlling this test, not by reading the code.
  ('basis_garbage','{"from":"2026-01-01","to":"2026-12-31","basis":"not-a-real-basis"}'::jsonb),
  ('all_history',  '{"from":"2000-01-01","to":"2026-12-31","basis":"incident"}'::jsonb),
  ('backlog_pass', '{"from":"2000-01-01","to":"2026-12-31","basis":"submitted","status":["pending","for_revision","approved","rejected"]}'::jsonb);

-- every risk bucket, including the coalesced 'none'
insert into _uirbase_shapes
  select 'risk_' || coalesce(rk,'none'),
         jsonb_build_object('from','2026-01-01','to','2026-12-31','risk', jsonb_build_array(coalesce(rk,'none')))
  from (select distinct risk_category rk from public.guard_uirs) z;
-- the top incident types
insert into _uirbase_shapes
  select 'type_' || t, jsonb_build_object('from','2026-01-01','to','2026-12-31','type', jsonb_build_array(t))
  from (select incident_type t from public.guard_uirs where incident_type is not null
        group by 1 order by count(*) desc limit 8) z;
-- every review status
insert into _uirbase_shapes
  select 'status_' || st, jsonb_build_object('from','2026-01-01','to','2026-12-31','status', jsonb_build_array(st))
  from unnest(array['pending','for_revision','approved','rejected']) st;

-- the site-dimension filters -- the five this rewrite actually moved
insert into _uirbase_shapes
  select 'site_' || f.k, jsonb_build_object('from','2026-01-01','to','2026-12-31') || f.v
  from (
    select 'client' k, jsonb_build_object('client', (select d.client_id from public.guard_uirs u join public.detachments d on d.id=u.detachment_id where d.client_id is not null group by 1 order by count(*) desc limit 1)) v
    union all select 'area',   jsonb_build_object('area',   (select d.area from public.guard_uirs u join public.detachments d on d.id=u.detachment_id where d.area is not null group by 1 order by count(*) desc limit 1))
    union all select 'city',   jsonb_build_object('city',   (select d.city from public.guard_uirs u join public.detachments d on d.id=u.detachment_id where d.city is not null group by 1 order by count(*) desc limit 1))
    union all select 'region', jsonb_build_object('region', (select m.region from public.guard_uirs u join public.mcdo_stores m on m.detachment_id=u.detachment_id where m.region is not null group by 1 order by count(*) desc limit 1))
    union all select 'pc',     jsonb_build_object('pc',     (select m.pc from public.guard_uirs u join public.mcdo_stores m on m.detachment_id=u.detachment_id where m.pc is not null group by 1 order by count(*) desc limit 1))
    union all select 'sa',     jsonb_build_object('sa',     (select b.sa_id from public.uir_stats_base('{"from":"2026-01-01","to":"2026-12-31"}'::jsonb) b where b.sa_id is not null group by 1 order by count(*) desc limit 1))
    union all select 'det',    jsonb_build_object('det',    (select detachment_id from public.guard_uirs where detachment_id is not null group by 1 order by count(*) desc limit 1))
    union all select 'guard',  jsonb_build_object('guard',  (select guard_id from public.guard_uirs where guard_id is not null group by 1 order by count(*) desc limit 1))
  ) f;
-- reviewer, on the decided basis where it is meaningful
insert into _uirbase_shapes
  select 'reviewer', jsonb_build_object('from','2026-01-01','to','2026-12-31','basis','decided',
    'reviewer', (select coalesce(approved_by, rejected_by, reviewer_id) r from public.guard_uirs
                 where coalesce(approved_by, rejected_by, reviewer_id) is not null
                 group by 1 order by count(*) desc limit 1));

-- the tri-state booleans, hour/dow, and both scope shapes
insert into _uirbase_shapes values
  ('tri_true',  '{"from":"2026-01-01","to":"2026-12-31","agency":"true","ctrl":"true","photos":"true","gps":"true"}'::jsonb),
  ('tri_false', '{"from":"2026-01-01","to":"2026-12-31","agency":"false","ctrl":"false","photos":"false","gps":"false"}'::jsonb),
  ('photos_only','{"from":"2026-01-01","to":"2026-12-31","photos":"true"}'::jsonb),
  ('gps_only',  '{"from":"2026-01-01","to":"2026-12-31","gps":"true"}'::jsonb);
insert into _uirbase_shapes
  select 'hour_' || h, jsonb_build_object('from','2026-01-01','to','2026-12-31','hour', h::text)
  from (select extract(hour from (incident_date at time zone 'Asia/Manila'))::int h
        from public.guard_uirs group by 1 order by count(*) desc limit 2) z;
insert into _uirbase_shapes
  select 'dow_' || dw, jsonb_build_object('from','2026-01-01','to','2026-12-31','dow', dw::text)
  from (select extract(isodow from (incident_date at time zone 'Asia/Manila'))::int dw
        from public.guard_uirs group by 1 order by count(*) desc limit 2) z;
insert into _uirbase_shapes
  select 'scope_dets', jsonb_build_object('from','2026-01-01','to','2026-12-31',
    'store_ids', jsonb_build_array(),
    'detachment_ids', (select jsonb_agg(d) from (select detachment_id d from public.guard_uirs
      where detachment_id is not null group by 1 order by count(*) desc limit 3) z));
insert into _uirbase_shapes values
  ('scope_none_match', '{"from":"2026-01-01","to":"2026-12-31","store_ids":["00000000-0000-0000-0000-000000000000"]}'::jsonb),
  ('empty_window',     '{"from":"1999-01-01","to":"1999-01-02","basis":"incident"}'::jsonb);

create temp table _uirbase_old as select s.k, b.* from _uirbase_shapes s, lateral pg_temp.uir_stats_base_prev(s.p) b;
create temp table _uirbase_new as select s.k, b.* from _uirbase_shapes s, lateral public.uir_stats_base(s.p)      b;

-- ---------------------------------------------------------------------------
-- The comparison itself, computed ONCE.
--
-- Both EXCEPT ALL passes sweep ~150k rows x 25 wide columns, so they are the
-- expensive part of this script. The arms below and the final verdict row both
-- need the same six numbers; computing them inline in each place ran the whole
-- comparison FOUR times and pushed the script past the Supabase MCP tool's
-- client-side timeout -- i.e. past its own documented way of being run. Landing
-- them here once halves the work and asserts exactly the same things.
-- ---------------------------------------------------------------------------
create temp table _uirbase_diff as
select
  (select count(*) from _uirbase_shapes)                          as shapes,
  (select count(*) from (select k from _uirbase_old group by k) z) as shapes_nonempty,
  (select count(*) from _uirbase_old)                             as rows_old,
  (select count(*) from _uirbase_new)                             as rows_new,
  (select count(*) from (select * from _uirbase_old except all select * from _uirbase_new) z) as only_in_old,
  (select count(*) from (select * from _uirbase_new except all select * from _uirbase_old) z) as only_in_new,
  (select count(*) from (
     select k, count(*) n from _uirbase_old group by k
     except
     select k, count(*) n from _uirbase_new group by k) z)        as shape_diff;

-- ---------------------------------------------------------------------------
-- Arms
-- ---------------------------------------------------------------------------
do $$
declare
  v_shapes int; v_nonempty int; v_old bigint; v_new bigint;
  v_only_old bigint; v_only_new bigint; v_shape_diff int;
  v_sig text; v_bad int;
begin
  select shapes, shapes_nonempty, rows_old, rows_new, only_in_old, only_in_new, shape_diff
    into v_shapes, v_nonempty, v_old, v_new, v_only_old, v_only_new, v_shape_diff
    from _uirbase_diff;

  -- ARM A -- the row sets are identical, checked BOTH ways. EXCEPT ALL keeps
  -- duplicate multiplicity, so a row appearing twice on one side and once on the
  -- other still fails.
  if v_only_old <> 0 or v_only_new <> 0 then
    raise exception 'ARM A FAILED - uir_stats_base disagrees with the pre-fix definition: % row(s) only in old, % row(s) only in new (old total %, new total %)',
      v_only_old, v_only_new, v_old, v_new;
  end if;

  -- ARM B -- CONSERVATION / anti-blindness. Two implementations that both return
  -- nothing agree perfectly and prove nothing, so require that most shapes
  -- actually matched rows, and that per-shape counts line up.
  if v_shape_diff <> 0 then
    raise exception 'ARM B FAILED - % shape(s) return a different ROW COUNT between the two implementations', v_shape_diff;
  end if;
  if v_nonempty < v_shapes - 3 then
    raise exception 'ARM B FAILED - only % of % shapes matched any row; the matrix has gone stale and is no longer testing anything (expected at most 3 deliberately-empty shapes)',
      v_nonempty, v_shapes;
  end if;
  if v_old = 0 then
    raise exception 'ARM B FAILED - the whole comparison returned zero rows';
  end if;

  -- ARM C -- the 25-column result signature is a contract for uir_stats and
  -- uir_stats_rows. A dropped or reordered column breaks both.
  v_sig := pg_get_function_result('public.uir_stats_base(jsonb)'::regprocedure);
  if v_sig is distinct from pg_get_function_result('pg_temp.uir_stats_base_prev(jsonb)'::regprocedure) then
    raise exception 'ARM C FAILED - result signature drifted from the reference: %', v_sig;
  end if;

  -- ARM D -- the three data facts that make the `site` dimension rewrite
  -- equivalent to the original correlated left joins. If any stops holding, the
  -- live function can start dropping or duplicating rows even though arm A passed
  -- on today's data.
  select count(*) into v_bad from public.guard_uirs u
    where u.detachment_id is null
       or not exists (select 1 from public.detachments d where d.id = u.detachment_id);
  if v_bad <> 0 then
    raise exception 'ARM D FAILED - % guard_uirs row(s) have a null or orphan detachment_id; the site dimension would drop their client/area/city/region/pc/sa values', v_bad;
  end if;
  select count(*) into v_bad from (
    select detachment_id from public.mcdo_stores where detachment_id is not null
    group by 1 having count(*) > 1) z;
  if v_bad <> 0 then
    raise exception 'ARM D FAILED - % detachment(s) now have more than one mcdo_store; the site dimension would fan out rows', v_bad;
  end if;

  raise notice 'PASS - % shapes (% non-empty), % rows compared both ways, 0 differences', v_shapes, v_nonempty, v_old;
end $$;

select 'PASS - uir_stats_base agrees with the pre-fix reference implementation' as verdict,
       shapes, shapes_nonempty, rows_old as rows_compared, only_in_old, only_in_new
from _uirbase_diff;

commit;
