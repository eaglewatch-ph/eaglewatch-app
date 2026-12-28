-- supabase/migrations/20270311100000_uir_guard_day_counts.sql
-- A UIR filed at any site counts toward the guard's duty day (issue 405).
--
-- WHY. The 2-UIR target is per guard and duty day, at ANY site. uir_shortfall_by_guard and uir_shortfall_by_day are SECURITY INVOKER, so on an
-- SA session row security hid what sits at another SA's site: the UIR filed there (a complete day read short), the night-shift start there that
-- moves an early-morning UIR back one day (a short day read complete), and the live start there that cancels a DTR-only day.
--
-- WHAT.
--   1. public.uir_guard_day_counts(guard_ids, from, to), SECURITY DEFINER: one row per guard-day the caller may see, with that day's non-deleted
--      UIR count at any site (0 when none). A guard-day the caller may not see returns NO row, so the function tells nothing about it.
--      "May see" = the caller has a duty row (sound-off start or qualifying DTR day) for that guard and day under the read rules of
--      guard_soundoffs / dtr_entries (20261201100100). Which rows qualify, and which duty day a UIR belongs to, are read with no row security,
--      so every viewer gets the same attribution.
--   2. Both readers keep their own session-level `starts` (site scope, client filter, UIRs-required switch, all unchanged from 20270113100600)
--      and take the counts from that function. A start with no returned row is dropped, never read as 0. They stay SECURITY INVOKER with the
--      same signatures and grants.
--
-- BENCHMARK (local stack, 31 and 366 days, 47k starts / 33k UIRs / 48k DTR rows, 7 calls on one connection, jit off): 0.94x to 1.47x of the old
-- bodies; worst = by-day for a 15-site SA over 366 days, 146 ms against 100 ms. Admin and all-site SA results are identical to the old bodies.
--
-- ROLLBACK (in this order): re-run the two `create or replace function` statements of 20270113100600_uir_required_switch.sql
-- (uir_shortfall_by_guard and uir_shortfall_by_day), then drop function public.uir_guard_day_counts(uuid[], date, date).

set local lock_timeout = '5s';

-- ---- 1. the guard-day counts ---------------------------------------------------------------------------------------------------------------
-- THE GATE mirrors the read policies of guard_soundoffs / dtr_entries (20261201100100): admin tier, own detachment, own store for a row without
-- a detachment, or a covered detachment inside a coverage window; the viewer_* helpers and is_admin_tier() all require an active account.
-- A sound-off start also gets the policy's 12 h cover tail (its own arm below, never applied to DTR rows).
-- Deliberately NOT mirrored: `submitted_by = auth.uid()` and viewer_employee_ids(), the own-row arms of those policies. Neither gives a
-- viewer a site, and the readers only ever list sites in the viewer's scope.
-- A caller with no JWT claims gets nothing (every arm is false); service_role gets everything.
create or replace function public.uir_guard_day_counts(p_guard_ids uuid[], p_from date, p_to date)
returns table (guard_id uuid, duty_date date, uir_count integer)
language sql
stable
security definer
set search_path = ''
as $fn$
  with allowed as (
    -- the guard-days the caller may see. The evidence_at range is redundant with the report_date line and reaches the submitted_at indexes.
    select a.guard_id, a.report_date
    from public.v_uir_guard_attendance a
    where a.guard_id = any(p_guard_ids)
      and a.report_date between p_from and p_to
      and a.evidence_at >= (p_from::timestamp at time zone 'Asia/Manila')
      and a.evidence_at <  ((p_to + 1)::timestamp at time zone 'Asia/Manila')
      and (
        (select coalesce(auth.role(), '') = 'service_role')
        or (select public.is_admin_tier())
        or a.detachment_id = any((select public.viewer_scope_detachment_ids())::uuid[])
        or (a.detachment_id is null and a.store_id = any((select public.viewer_scope_store_ids())::uuid[]))
        or (a.detachment_id = any((select public.viewer_coverage_detachment_ids())::uuid[])
            and exists (
              select 1
              from unnest((select public.viewer_coverage_window_detachments())::uuid[],
                          (select public.viewer_coverage_window_froms())::date[],
                          (select public.viewer_coverage_window_untils())::date[]) as w(d, f, u)
              where w.d = a.detachment_id and a.report_date between w.f and w.u))
      )
    union
    -- the 12 h cover tail: a covered start whose date 12 h earlier is still inside the window
    select gs.guard_id, (gs.submitted_at at time zone 'Asia/Manila')::date
    from public.guard_soundoffs gs
    where gs.type = 'start' and gs.deleted_at is null
      and gs.guard_id = any(p_guard_ids)
      and gs.submitted_at >= (p_from::timestamp at time zone 'Asia/Manila')
      and gs.submitted_at <  ((p_to + 1)::timestamp at time zone 'Asia/Manila')
      and gs.detachment_id = any((select public.viewer_coverage_detachment_ids())::uuid[])
      and exists (
        select 1
        from unnest((select public.viewer_coverage_window_detachments())::uuid[],
                    (select public.viewer_coverage_window_froms())::date[],
                    (select public.viewer_coverage_window_untils())::date[]) as w(d, f, u)
        where w.d = gs.detachment_id
          and ((gs.submitted_at - interval '12 hours') at time zone 'Asia/Manila')::date between w.f and w.u)
  ), dd as materialized (
    -- Evaluate the duty-day CASE (and its NS EXISTS) ONCE per UIR. A duty day inside [p_from, p_to] can only come from an incident between
    -- p_from 00:00 and p_to + 1 08:00 Manila (the night-shift rule moves a UIR back by at most one day, and only when it is before 08:00).
    select v.guard_id, v.duty_date
    from public.v_uir_duty_day v
    where v.deleted_at is null
      and v.guard_id = any(p_guard_ids)
      and v.incident_date >= (p_from::timestamp at time zone 'Asia/Manila')
      and v.incident_date <  ((p_to + 1)::timestamp at time zone 'Asia/Manila') + interval '8 hours'
  )
  -- the allowed days and the UIRs are stacked and folded by key; a key with no allowed row is not returned
  select u.guard_id, u.d, sum(u.n)::integer
  from (
    select al.guard_id, al.report_date as d, 1 as is_allowed, 0 as n from allowed al
    union all
    select dd.guard_id, dd.duty_date, 0, 1 from dd where dd.duty_date between p_from and p_to
  ) u
  group by u.guard_id, u.d
  having max(u.is_allowed) = 1
$fn$;
revoke all on function public.uir_guard_day_counts(uuid[], date, date) from public, anon;
grant execute on function public.uir_guard_day_counts(uuid[], date, date) to authenticated, service_role;
comment on function public.uir_guard_day_counts(uuid[], date, date) is
  'Per guard-day the caller may see (the read rules of guard_soundoffs / dtr_entries), the non-deleted UIR count filed at ANY site, 0 when none. A guard-day the caller may not see returns no row. SECURITY DEFINER.';

-- ---- 2. the readers: the bodies of 20270113100600 with dd / counts / days replaced by uir_guard_day_counts -----------------------------------
create or replace function public.uir_shortfall_by_guard(
  p_store_ids          uuid[],
  p_detachment_ids     uuid[],
  p_from               date,
  p_to                 date,
  p_store_id           uuid   default null,
  p_client_id          uuid   default null,
  p_exclude_client_ids uuid[] default null
)
returns table (
  guard_id           uuid,
  zero_days          integer,
  one_days           integer,
  last_missed_date   date,
  last_store_id      uuid,
  last_detachment_id uuid,
  home_detachment_id uuid
)
language sql
stable
security invoker
set search_path = public
as $fn$
  with req as materialized (
    -- UIRs-required switch, resolved once per statement (see uir_required_since_map)
    select r.store_id, r.detachment_id, r.since from public.uir_required_since_map() r
  ), starts as (
    -- The guard-days in the window and scope. The evidence_at range is redundant with the report_date line (see
    -- v_uir_guard_attendance) and lets the sound-off arm use its submitted_at indexes under RLS.
    select a.guard_id, a.store_id, a.detachment_id, a.report_date
    from public.v_uir_guard_attendance a
    left join (select q.store_id, q.since from req q where q.store_id is not null) rs on rs.store_id = a.store_id
    left join (select q.detachment_id, q.since from req q where q.detachment_id is not null) rd on rd.detachment_id = a.detachment_id
    left join public.stores rst on rst.id = a.store_id
    left join public.detachments rsd on rsd.id = rst.detachment_id
    left join public.detachments rdet on rdet.id = a.detachment_id
    where a.report_date between p_from and p_to
      and a.evidence_at >= (p_from::timestamp at time zone 'Asia/Manila')
      and a.evidence_at <  ((p_to + 1)::timestamp at time zone 'Asia/Manila')
      -- VIEWER SCOPE (12-19 row-scope rule, lib/uir/row-scope.ts): the row's HOST detachment, or, for a row without one, its store.
      and (a.detachment_id = any(p_detachment_ids) or (a.detachment_id is null and a.store_id = any(p_store_ids)))
      and (case when rs.store_id is not null then rs.since else rd.since end) <= a.report_date
      -- CLIENT OF THE ROW, a filter apart from the scope above: the compliance board's client_id rule (applyUirClientFilter semantics).
      and (p_client_id is null or coalesce(rst.client_id, rsd.client_id, rdet.client_id) = p_client_id)
      and (p_exclude_client_ids is null
           or coalesce(rst.client_id, rsd.client_id, rdet.client_id) is null
           or not (coalesce(rst.client_id, rsd.client_id, rdet.client_id) = any(p_exclude_client_ids)))
      and (p_store_id is null or a.store_id = p_store_id)
  ), counts as (
    -- the UIRs of these guards' days, filed at any site (issue 405)
    select c.guard_id, c.duty_date, c.uir_count
    from public.uir_guard_day_counts(
      (select coalesce(array_agg(distinct s.guard_id), '{}'::uuid[]) from starts s), p_from, p_to) c
  ), days as (
    -- the starts and the counts are stacked and each start takes its guard-day's count; a start with no count row is dropped, never read as 0
    select f.guard_id, f.store_id, f.detachment_id, f.report_date, f.uir_count
    from (
      select u.guard_id, u.store_id, u.detachment_id, u.report_date, u.is_start,
             max(u.n) over (partition by u.guard_id, u.report_date) as uir_count
      from (
        select s.guard_id, s.store_id, s.detachment_id, s.report_date, true as is_start, null::integer as n from starts s
        union all
        select c.guard_id, null::uuid, null::uuid, c.duty_date, false, c.uir_count from counts c
      ) u
    ) f
    where f.is_start and f.uir_count is not null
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
revoke all on function public.uir_shortfall_by_guard(uuid[], uuid[], date, date, uuid, uuid, uuid[]) from public, anon;
grant execute on function public.uir_shortfall_by_guard(uuid[], uuid[], date, date, uuid, uuid, uuid[]) to authenticated, service_role;
comment on function public.uir_shortfall_by_guard(uuid[], uuid[], date, date, uuid, uuid, uuid[]) is
  'Guards with a short UIR day (0 or 1 UIR) in the window, per guard. Scope = the 12-19 row-scope rule over the viewer''s own arrays; the section''s client is a separate filter on the row''s resolved client (p_client_id, or p_exclude_client_ids for the catch-all; both NULL = none). A direct database session without JWT claims gets no rows: set request.jwt.claims to {"role":"service_role"} first. SECURITY INVOKER.';

create or replace function public.uir_shortfall_by_day(
  p_store_ids          uuid[],
  p_detachment_ids     uuid[],
  p_from               date,
  p_to                 date,
  p_store_id           uuid   default null,
  p_guard_id           uuid   default null,
  p_exclude_guard_ids  uuid[] default '{}',
  p_client_id          uuid   default null,
  p_exclude_client_ids uuid[] default null
)
returns table (
  report_date  date,
  duty_guards  integer,
  zero_guards  integer,
  one_guards   integer
)
language sql
stable
security invoker
set search_path = public
as $fn$
  with req as materialized (
    -- UIRs-required switch, resolved once per statement (see uir_required_since_map)
    select r.store_id, r.detachment_id, r.since from public.uir_required_since_map() r
  ), starts as (
    select a.guard_id, a.store_id, a.detachment_id, a.report_date
    from public.v_uir_guard_attendance a
    left join (select q.store_id, q.since from req q where q.store_id is not null) rs on rs.store_id = a.store_id
    left join (select q.detachment_id, q.since from req q where q.detachment_id is not null) rd on rd.detachment_id = a.detachment_id
    left join public.stores rst on rst.id = a.store_id
    left join public.detachments rsd on rsd.id = rst.detachment_id
    left join public.detachments rdet on rdet.id = a.detachment_id
    where a.report_date between p_from and p_to
      and a.evidence_at >= (p_from::timestamp at time zone 'Asia/Manila')
      and a.evidence_at <  ((p_to + 1)::timestamp at time zone 'Asia/Manila')
      -- VIEWER SCOPE (12-19 row-scope rule): the row's HOST detachment, or, for a row without one, its store.
      and (a.detachment_id = any(p_detachment_ids) or (a.detachment_id is null and a.store_id = any(p_store_ids)))
      and (case when rs.store_id is not null then rs.since else rd.since end) <= a.report_date
      -- CLIENT OF THE ROW, a filter apart from the scope above: the compliance board's client_id rule (applyUirClientFilter semantics).
      and (p_client_id is null or coalesce(rst.client_id, rsd.client_id, rdet.client_id) = p_client_id)
      and (p_exclude_client_ids is null
           or coalesce(rst.client_id, rsd.client_id, rdet.client_id) is null
           or not (coalesce(rst.client_id, rsd.client_id, rdet.client_id) = any(p_exclude_client_ids)))
      and (p_store_id is null or a.store_id = p_store_id)
      and (p_guard_id is null or a.guard_id = p_guard_id)
      -- coalesce: an explicit NULL list must behave like '{}', not blank every row.
      and not (a.guard_id = any(coalesce(p_exclude_guard_ids, '{}')))
  ), counts as (
    -- the UIRs of these guards' days, filed at any site (issue 405)
    select c.guard_id, c.duty_date, c.uir_count
    from public.uir_guard_day_counts(
      (select coalesce(array_agg(distinct s.guard_id), '{}'::uuid[]) from starts s), p_from, p_to) c
  ), days as (
    -- one row per guard-day on duty, with that day's UIR count (0 when none): the starts and the counts are stacked and
    -- folded by key, so no join estimate can turn this into a per-row re-scan of the counts
    select u.guard_id, u.d as report_date, max(u.n) as uir_count
    from (
      select s.guard_id, s.report_date as d, 1 as is_start, null::integer as n from starts s
      union all
      select c.guard_id, c.duty_date, 0, c.uir_count from counts c
    ) u
    group by u.guard_id, u.d
    having max(u.is_start) = 1 and max(u.n) is not null
  )
  select d.report_date,
         count(distinct d.guard_id)::integer,
         (count(distinct d.guard_id) filter (where d.uir_count = 0))::integer,
         (count(distinct d.guard_id) filter (where d.uir_count = 1))::integer
  from days d
  group by d.report_date
  order by d.report_date;
$fn$;
revoke all on function public.uir_shortfall_by_day(uuid[], uuid[], date, date, uuid, uuid, uuid[], uuid, uuid[]) from public, anon;
grant execute on function public.uir_shortfall_by_day(uuid[], uuid[], date, date, uuid, uuid, uuid[], uuid, uuid[]) to authenticated, service_role;
comment on function public.uir_shortfall_by_day(uuid[], uuid[], date, date, uuid, uuid, uuid[], uuid, uuid[]) is
  'Per duty day: distinct guards on duty, with no UIR, with one UIR (the missed-days calendars). Same scope (12-19 row-scope rule), client filter (p_client_id / p_exclude_client_ids on the row''s resolved client), window and UIRs-required rule as uir_shortfall_by_guard; duty_guards only tells that the day had duty. A direct database session without JWT claims gets no rows: set request.jwt.claims to {"role":"service_role"} first.';

-- ---- postconditions (every run) ------------------------------------------------------------------------------------------------------------
do $post$
declare
  v_bad text[] := '{}';
  v_fn pg_proc%rowtype;
  v_name text;
  v_n integer;
begin
  -- the new function: definer, stable, empty search_path as its only SET; authenticated + service_role only
  select * into v_fn from pg_proc where oid = 'public.uir_guard_day_counts(uuid[],date,date)'::regprocedure;
  if not v_fn.prosecdef or v_fn.provolatile <> 's' or v_fn.proconfig is distinct from array['search_path=""'] then
    v_bad := v_bad || format('uir_guard_day_counts is not stable security definer with an empty search_path (definer=%s, volatility=%s, proconfig=%s)',
                             v_fn.prosecdef, v_fn.provolatile, v_fn.proconfig);
  end if;
  if has_function_privilege('anon', v_fn.oid, 'execute')
     or not has_function_privilege('authenticated', v_fn.oid, 'execute')
     or not has_function_privilege('service_role', v_fn.oid, 'execute')
     or exists (select 1 from aclexplode(v_fn.proacl) a where a.grantee = 0) then
    v_bad := v_bad || format('uir_guard_day_counts grants are not authenticated + service_role only (%s)', v_fn.proacl);
  end if;

  -- the readers: still invoker, the row-scope predicate kept, counts from the new function, the duty-day view no longer read directly
  foreach v_name in array array[
    'public.uir_shortfall_by_guard(uuid[],uuid[],date,date,uuid,uuid,uuid[])',
    'public.uir_shortfall_by_day(uuid[],uuid[],date,date,uuid,uuid,uuid[],uuid,uuid[])'] loop
    select * into v_fn from pg_proc where oid = v_name::regprocedure;
    if v_fn.prosecdef or v_fn.proconfig is distinct from array['search_path=public'] then
      v_bad := v_bad || format('%s is not security invoker with search_path=public as its only SET (definer=%s, proconfig=%s)',
                               v_name, v_fn.prosecdef, v_fn.proconfig);
    end if;
    if position('and (a.detachment_id = any(p_detachment_ids) or (a.detachment_id is null and a.store_id = any(p_store_ids)))' in v_fn.prosrc) = 0 then
      v_bad := v_bad || format('%s lost the row-scope predicate', v_name);
    end if;
    if position('uir_guard_day_counts' in v_fn.prosrc) = 0 or position('v_uir_duty_day' in v_fn.prosrc) > 0 then
      v_bad := v_bad || format('%s does not take its counts from uir_guard_day_counts only', v_name);
    end if;
  end loop;

  foreach v_name in array array['uir_guard_day_counts', 'uir_shortfall_by_guard', 'uir_shortfall_by_day'] loop
    select count(*) into v_n from pg_proc p where p.pronamespace = 'public'::regnamespace and p.proname = v_name;
    if v_n <> 1 then
      v_bad := v_bad || format('public.%s has %s overloads, expected 1', v_name, v_n);
    end if;
  end loop;

  if cardinality(v_bad) > 0 then
    raise exception 'uir_guard_day_counts postconditions: %', array_to_string(v_bad, '; ');
  end if;
end;
$post$;
