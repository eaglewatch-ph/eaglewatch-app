-- "Guards with no UIR" for SAs: bound the work to the window and make the night-shift probe indexable.
--
-- Cause (measured on prod 2026-11-13, SA identity, read-only). uir_shortfall_by_guard read v_uir_shortfall_daily, whose uir_counts CTE
-- groups EVERY non-deleted UIR in the table through v_uir_duty_day (one v_uir_guard_attendance EXISTS per UIR); the p_from / p_to filter
-- only reached the starts side of the LEFT JOIN. The dominant cost is v_uir_duty_day's night-shift EXISTS: the planner pushes
-- `report_date = D - 1` into the sound-off arm as `(submitted_at at time zone 'Asia/Manila')::date = D - 1`, no index covers
-- (guard_id, that expression) for a session caller (timezone() is not leakproof, so under RLS the clause stays a Filter instead of an
-- Index Cond even where idx_guard_soundoffs_start_report_date exists), and each pre-08:00 UIR scans all of that guard's sound-offs.
--
-- 1. v_uir_guard_attendance: ONE trailing column, evidence_at timestamptz. Sound-off arm: submitted_at. DTR arm: the Manila start of
--    the work day. It always lies inside the row's report_date (exact: Manila has no DST). Same rows, same existing columns.
-- 2. v_uir_duty_day: appends incident_date (readers can bound the scan by it) and adds to the NS EXISTS the range implied by
--    `report_date = D - 1` on evidence_at. The range is redundant (same truth value for every row) but its comparisons
--    (timestamptz_ge / _lt) ARE leakproof, so on the sound-off arm it becomes `guard_id` + `submitted_at` range on the EXISTING
--    idx_guard_soundoffs_guard_submitted, an Index Cond under RLS. The rule stays in ONE place. No new index, no table change.
-- 3. uir_shortfall_by_guard: same signature, result columns and order. It stops reading v_uir_shortfall_daily and inlines its two
--    halves, both bounded: `starts` (+ the same redundant evidence_at range) and the counted side `dd` (the duty-day view, evaluated
--    ONCE per UIR, bounded by incident_date). v_uir_shortfall_daily / v_uir_deviations are NOT changed; they stay the reference.
--
-- Recovery: restore the 20261122110000 body of uir_shortfall_by_guard (the appended columns are additive and can stay).
-- h28 / h31 / h33: security_invoker restated on both views, grants repeated (SELECT only; PUBLIC and anon revoked), function header
-- restated (search_path is its only SET), and every one of those is asserted at the end.

create or replace view public.v_uir_guard_attendance
with (security_invoker = true) as
select gs.guard_id, gs.store_id, gs.detachment_id, gs.shift,
       (gs.submitted_at at time zone 'Asia/Manila')::date as report_date,
       gs.submitted_at as evidence_at
from public.guard_soundoffs gs
where gs.type = 'start' and gs.deleted_at is null
union all
select d.guard_id, d.store_id, d.detachment_id, d.shift, d.work_date as report_date,
       (d.work_date::timestamp at time zone 'Asia/Manila') as evidence_at
from public.dtr_entries d
where d.status = 'present'
  and coalesce(d.hours_worked, d.hours_rendered, 0) > 0
  and (d.store_id is not null or d.detachment_id is not null)
  and (
    -- Confirmation must cover the latest manual edit, not an earlier value.
    (d.manually_edited_at is not null and d.manually_edited_by is not null
      and d.confirmed_by is not null and d.confirmed_at >= d.manually_edited_at)
    or (
      d.manually_edited_at is null and d.shift = 'DS'
      and exists (
        select 1 from public.guard_soundoffs ending
        where ending.guard_id = d.guard_id
          and ending.type = 'end' and ending.deleted_at is null
          and ending.shift = 'DS' and ending.submitted_at = d.time_out
          and ending.store_id is not distinct from d.store_id
          and ending.detachment_id is not distinct from d.detachment_id
          and ending.hours_rendered > 0 and ending.hours_rendered <= 24
          and (ending.submitted_at at time zone 'Asia/Manila')::date = d.work_date
          and ((ending.submitted_at at time zone 'Asia/Manila')
               - ending.hours_rendered * interval '1 hour')::date = d.work_date
      )
    )
  )
  -- A fallback cannot add a second site/day or contradict a live day-off.
  and not exists (
    select 1 from public.guard_soundoffs live
    where live.guard_id = d.guard_id and live.deleted_at is null
      and live.type in ('start', 'day_off')
      and live.submitted_at >= (d.work_date::timestamp at time zone 'Asia/Manila')
      and live.submitted_at < ((d.work_date + 1)::timestamp at time zone 'Asia/Manila')
  );

revoke all on public.v_uir_guard_attendance from public, anon;
grant select on public.v_uir_guard_attendance to authenticated, service_role;
comment on view public.v_uir_guard_attendance is
  'UIR eligibility: live starts, confirmed manual positive attendance, or live same-day DS ends. Orphan NS ends and conflicting day-off evidence never qualify as fallbacks. evidence_at is a timestamp that always lies inside the row''s report_date (the sound-off''s submitted_at, or the Manila start of the DTR work day), so a reader can add a redundant evidence_at range to a report_date predicate and reach an index under RLS.';

create or replace view public.v_uir_duty_day
with (security_invoker = true) as
select u.id as uir_id,
       u.guard_id,
       case
         when extract(hour from (u.incident_date at time zone 'Asia/Manila')) < 8
          and exists (
            select 1
            from public.v_uir_guard_attendance a
            where a.guard_id = u.guard_id
              and a.shift = 'NS'
              and a.report_date = (u.incident_date at time zone 'Asia/Manila')::date - 1
              -- Redundant with the report_date line above (every row of the view has evidence_at inside its report_date), kept
              -- on purpose: these comparisons are leakproof, so under RLS the sound-off arm reaches guard_id + submitted_at on
              -- idx_guard_soundoffs_guard_submitted as an Index Cond; the timezone()-cast report_date clause is not leakproof.
              and a.evidence_at >= (((u.incident_date at time zone 'Asia/Manila')::date - 1)::timestamp at time zone 'Asia/Manila')
              and a.evidence_at <  ((u.incident_date at time zone 'Asia/Manila')::date::timestamp at time zone 'Asia/Manila')
          )
         then (u.incident_date at time zone 'Asia/Manila')::date - 1
         else (u.incident_date at time zone 'Asia/Manila')::date
       end as duty_date,
       u.deleted_at,
       u.incident_date
from public.guard_uirs u;

revoke all on public.v_uir_duty_day from public, anon;
grant select on public.v_uir_duty_day to authenticated, service_role;
comment on view public.v_uir_duty_day is
  'The duty day a UIR counts for: a UIR before 08:00 Manila counts for the previous day when the guard has an NS duty row then, else its own Manila date. The one place the night-shift attribution rule lives. The evidence_at range in the NS EXISTS is redundant with the report_date line on purpose (leakproof, so the sound-off probe uses idx_guard_soundoffs_guard_submitted under RLS); incident_date lets a reader bound the scan.';

create or replace function public.uir_shortfall_by_guard(
  p_store_ids      uuid[],
  p_detachment_ids uuid[],
  p_from           date,
  p_to             date,
  p_store_id       uuid default null
)
returns table (
  guard_id         uuid,
  zero_days        integer,
  one_days         integer,
  last_missed_date date,
  last_store_id    uuid,
  last_detachment_id uuid,
  home_detachment_id uuid
)
language sql
stable
security invoker
set search_path = public
as $fn$
  with starts as (
    -- The guard-days in the window and scope. The evidence_at range is redundant with the report_date line (see
    -- v_uir_guard_attendance) and lets the sound-off arm use its submitted_at indexes under RLS.
    select a.guard_id, a.store_id, a.detachment_id, a.report_date
    from public.v_uir_guard_attendance a
    where a.report_date between p_from and p_to
      and a.evidence_at >= (p_from::timestamp at time zone 'Asia/Manila')
      and a.evidence_at <  ((p_to + 1)::timestamp at time zone 'Asia/Manila')
      and (a.store_id = any(p_store_ids) or a.detachment_id = any(p_detachment_ids))
      and (p_store_id is null or a.store_id = p_store_id)
  ), dd as materialized (
    -- Evaluate the duty-day CASE (and its NS EXISTS) ONCE per UIR, not once per predicate and group key.
    select v.guard_id, v.duty_date
    from public.v_uir_duty_day v
    where v.deleted_at is null
      and v.incident_date >= (p_from::timestamp at time zone 'Asia/Manila')
      and v.incident_date <  ((p_to + 1)::timestamp at time zone 'Asia/Manila') + interval '8 hours'
  ), counts as (
    -- A UIR counts for its duty day (v_uir_duty_day). A duty day inside [p_from, p_to] can only come from an incident between
    -- p_from 00:00 and p_to + 1 08:00 Manila (the night-shift rule moves a UIR back by at most one day, and only when it is
    -- before 08:00), so `dd` is bounded by that window and then cut to the duty days themselves.
    select dd.guard_id, dd.duty_date, count(*)::integer as uir_count
    from dd
    where dd.duty_date between p_from and p_to
    group by 1, 2
  ), days as (
    select s.guard_id, s.store_id, s.detachment_id, s.report_date, coalesce(c.uir_count, 0) as uir_count
    from starts s
    left join counts c on c.guard_id = s.guard_id and c.duty_date = s.report_date
  ), agg as (
    select v.guard_id,
           (count(distinct v.report_date) filter (where v.uir_count = 0))::integer as zero_days,
           (count(distinct v.report_date) filter (where v.uir_count = 1))::integer as one_days,
           max(v.report_date) as last_missed_date,
           -- Both picks use the SAME order, so they come from the same (latest, then lowest store/detachment id) row.
           (array_agg(v.store_id order by v.report_date desc, v.store_id nulls last, v.detachment_id nulls last))[1] as last_store_id,
           (array_agg(v.detachment_id order by v.report_date desc, v.store_id nulls last, v.detachment_id nulls last))[1] as last_detachment_id
    from days v
    where v.uir_count < 2
    group by v.guard_id
  )
  select a.guard_id, a.zero_days, a.one_days, a.last_missed_date, a.last_store_id, a.last_detachment_id,
         e.detachment_id as home_detachment_id
  from agg a
  left join public.employees e on e.id = a.guard_id
  order by a.guard_id;
$fn$;

revoke all on function public.uir_shortfall_by_guard(uuid[], uuid[], date, date, uuid) from public, anon;
grant execute on function public.uir_shortfall_by_guard(uuid[], uuid[], date, date, uuid) to authenticated, service_role;

-- Postconditions (run on every apply): columns, reloptions, grants, comments, function header and grants.
do $post$
declare
  v_cols text;
  v_fn pg_proc%rowtype;
begin
  select string_agg(a.attname, ',' order by a.attnum) into v_cols from pg_attribute a
   where a.attrelid = 'public.v_uir_guard_attendance'::regclass and a.attnum > 0 and not a.attisdropped;
  if v_cols <> 'guard_id,store_id,detachment_id,shift,report_date,evidence_at' then
    raise exception 'v_uir_guard_attendance columns are %', v_cols;
  end if;
  select string_agg(a.attname, ',' order by a.attnum) into v_cols from pg_attribute a
   where a.attrelid = 'public.v_uir_duty_day'::regclass and a.attnum > 0 and not a.attisdropped;
  if v_cols <> 'uir_id,guard_id,duty_date,deleted_at,incident_date' then
    raise exception 'v_uir_duty_day columns are %', v_cols;
  end if;
  if exists (select 1 from pg_class c where c.oid in ('public.v_uir_guard_attendance'::regclass, 'public.v_uir_duty_day'::regclass)
              and not coalesce(c.reloptions, '{}') @> array['security_invoker=true']) then
    raise exception 'a UIR attendance / duty-day view lost security_invoker';
  end if;
  if has_table_privilege('anon', 'public.v_uir_guard_attendance', 'select') or has_table_privilege('anon', 'public.v_uir_duty_day', 'select')
     or not has_table_privilege('authenticated', 'public.v_uir_guard_attendance', 'select') or not has_table_privilege('authenticated', 'public.v_uir_duty_day', 'select')
     or not has_table_privilege('service_role', 'public.v_uir_guard_attendance', 'select') or not has_table_privilege('service_role', 'public.v_uir_duty_day', 'select')
     or has_table_privilege('authenticated', 'public.v_uir_guard_attendance', 'insert, update, delete, truncate')
     or has_table_privilege('authenticated', 'public.v_uir_duty_day', 'insert, update, delete, truncate') then
    raise exception 'view grants are not SELECT-only for authenticated + service_role';
  end if;
  if obj_description('public.v_uir_guard_attendance'::regclass, 'pg_class') is null or obj_description('public.v_uir_duty_day'::regclass, 'pg_class') is null then
    raise exception 'a view comment went missing';
  end if;

  select * into v_fn from pg_proc where oid = 'public.uir_shortfall_by_guard(uuid[],uuid[],date,date,uuid)'::regprocedure;
  if v_fn.prosecdef or v_fn.provolatile <> 's' or v_fn.proconfig is distinct from array['search_path=public']
     or v_fn.prolang <> (select oid from pg_language where lanname = 'sql') then
    raise exception 'uir_shortfall_by_guard is not language sql stable security invoker with search_path=public as its only SET (proconfig=%)', v_fn.proconfig;
  end if;
  if position('v_uir_shortfall_daily' in v_fn.prosrc) > 0 or position('materialized' in v_fn.prosrc) = 0 or position('evidence_at' in v_fn.prosrc) = 0 then
    raise exception 'uir_shortfall_by_guard is not the bounded body';
  end if;
  if has_function_privilege('anon', v_fn.oid, 'execute') or not has_function_privilege('authenticated', v_fn.oid, 'execute')
     or not has_function_privilege('service_role', v_fn.oid, 'execute')
     or exists (select 1 from aclexplode(v_fn.proacl) a where a.grantee = 0) then
    raise exception 'uir_shortfall_by_guard grants are not authenticated + service_role only';
  end if;
end;
$post$;
