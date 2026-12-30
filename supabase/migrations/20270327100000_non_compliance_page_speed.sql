-- supabase/migrations/20270327100000_non_compliance_page_speed.sql
-- Non-Compliance: the page stayed slow for a viewer who sees every site (issue 648).
--
-- WHY. After 20270322100000 four reads still did far more work than the period asked for, read from plans on a local stack:
--   * late starts: incident_date comes from submitted_at through a function that is not leakproof, so under row security every start was read;
--   * current duty streaks: v_dtr_duty_streak_current sorts the whole history to keep one row per guard;
--   * the "client requires UIRs" rule was joined once per duty day, and a generic plan (which expects a handful of days) looped over the lists;
--   * v_uir_guard_attendance's NOT EXISTS was costed as a tie between two indexes, and for some periods read each guard's whole history.
--
-- WHAT. (1) view public.v_uir_guard_attendance, restated from 20270322100000: the "no live start or day-off that day" check is
-- 0 = (select count(*) ...) instead of NOT EXISTS, so it is planned on its own cost. Same columns, order, types and rows; security_invoker,
-- grants and comment restated.
-- (2) public.non_compliance_rows, restated from 20270322100000: late starts are read on their own with a plain range on incident_at, and the
-- client rule is resolved once per store and once per detachment into two keyed jsonb maps (CTE `req`).
-- (3) public.get_current_duty_streaks, restated from 20270314110000: one recursive walk of the unique (guard_id, work_date) index of
-- v_dtr_consecutive_streaks, for all guards or for one, instead of reading v_dtr_duty_streak_current.
-- Signatures, columns, attributes and grants are unchanged.
--
-- TWO PLACES, ONE RULE. The client rule in `lack` is the rule of v_uir_shortfall_daily, and the current-streak rule in
-- get_current_duty_streaks is the rule of v_dtr_duty_streak_current: change each pair together. Both pairs are compared by pgTAP
-- (supabase/tests/non_compliance_view.test.sql and supabase/tests/streaks_row_scope.test.sql).
--
-- BENCHMARK (private local stack, busy machine: ranges, not exact figures, and no claim about any other system). The page call
-- (non_compliance_view), admin who sees every site, last three of four timed calls; old = the shipped bodies AND the shipped view.
--                milliseconds, old -> new                                        shared buffers, old -> new
--   period       custom              generic             auto                    custom                generic               auto
--   no data      36-38   -> 12-13    36-38   -> 6-7      36-52   -> 12-13        16,197  -> 3,302      5,795   -> 5,977      16,197  -> 3,302
--   1 day        53-66   -> 30-35    48-50   -> 22-27    45-56   -> 25-26        26,452  -> 11,042     16,222  -> 14,100     16,064  -> 11,069
--   30 days      175-229 -> 129-147  172-208 -> 109-116  173-185 -> 100-141      226,520 -> 118,826    213,322 -> 141,006    214,198 -> 141,882
--   59 days      313-329 -> 209-231  319-358 -> 202-225  320-509 -> 183-248      373,441 -> 214,028    406,272 -> 267,296    408,223 -> 269,247
-- Old and new results had identical fingerprints: the page call in all twelve cells; non_compliance_rows and v_uir_guard_attendance as an
-- admin and as a Security Assistant over 30 and 245 days; get_current_duty_streaks for both, including every guard asked for alone; and
-- uir_shortfall_by_guard, uir_shortfall_by_day and uir_guard_day_counts. uir_stats also reads the view and was not timed or compared.
--
-- NO plan_cache_mode PIN: forced custom, forced generic and auto plans (auto = one connection, well past the sixth call) are all faster than
-- the old bodies in every cell, with no cliff.
--
-- ROLLBACK: re-run the `create or replace view public.v_uir_guard_attendance` statement of
-- 20270322100000_non_compliance_rows_date_range.sql plus its revoke / grant / comment lines, the
-- `CREATE OR REPLACE FUNCTION public.non_compliance_rows` statement of the same file, and the
-- `create or replace function public.get_current_duty_streaks` statement of 20270314110000_unfiled_day_off_evidence.sql.
--
-- admin-tier-ok: non_compliance_rows — gated on is_admin_tier() itself; the only legacy call is get_consecutive_streaks(), a DEFINER helper with its own gate, exactly as non_compliance_load calls it
-- admin-tier-ok: get_current_duty_streaks — unchanged page gate (is_active_user() and is_sa_supervisor_or_admin()); scoping decided by is_admin_tier()

set local lock_timeout = '5s';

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
-- The Manila day of the duty row, as plain columns. OFFSET 0 keeps it from being folded back into the count below (issue 581).
cross join lateral (
  select (d.work_date::timestamp at time zone 'Asia/Manila') as day_start,
         ((d.work_date + 1)::timestamp at time zone 'Asia/Manila') as day_end
  offset 0
) b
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
  -- A fallback cannot add a second site/day or contradict a live day-off. A count, not NOT EXISTS (issue 648): as an anti-join its cost
  -- disappears in the cost of reading the duty rows (the planner treats totals within 1% as equal), so for some periods it picked the index
  -- on guard_id alone and read each guard's whole history for every duty row. As its own subquery it is planned on its own cost.
  and 0 = (
    select count(*) from public.guard_soundoffs live
    where live.guard_id = d.guard_id and live.deleted_at is null
      and live.type in ('start', 'day_off')
      -- b's columns, not the timezone() calls: those are not leakproof, so under row security the range could not reach the index and every
      -- duty row read all the guard's starts and day-offs.
      and live.submitted_at >= b.day_start
      and live.submitted_at < b.day_end
  );

revoke all on public.v_uir_guard_attendance from public, anon, authenticated;
grant select on public.v_uir_guard_attendance to authenticated, service_role;
comment on view public.v_uir_guard_attendance is
  'UIR eligibility: live starts, confirmed manual positive attendance, or live same-day DS ends. Orphan NS ends and conflicting day-off evidence never qualify as fallbacks. evidence_at is a timestamp that always lies inside the row''s report_date (the sound-off''s submitted_at, or the Manila start of the DTR work day), so a reader can add a redundant evidence_at range to a report_date predicate and reach an index under RLS.';

CREATE OR REPLACE FUNCTION public.non_compliance_rows(
    p_detachment_ids uuid[], p_period_start date, p_period_end date, p_client_kind text, p_guard_id uuid DEFAULT NULL)
 RETURNS TABLE(category text, kind text, row_key text, row_uid text, guard_id uuid, guard_name text, guard_code text,
               detachment_id uuid, detachment_name text, sa_id uuid, sa_name text, row_date date, row_at timestamptz, shift text,
               duty_streak_days int, off_streak_days int, streak_start_evidence jsonb, uir_id uuid, uir_count int, inspection_id uuid)
 LANGUAGE plpgsql
 STABLE
 ROWS 40000
 SET search_path TO 'public'
AS $function$
#variable_conflict use_column
begin
  if not (public.is_active_user() and ((SELECT public.is_admin_tier())
          or exists (select 1 from public.profiles p where p.id = auth.uid() and p.roles && array['supervisor', 'sa']::text[]))) then
    raise exception 'Not authorized' using errcode = '42501';
  end if;
  -- get_consecutive_streaks(NULL ids) means "every detachment": never let a NULL scope reach it.
  p_detachment_ids := coalesce(p_detachment_ids, '{}'::uuid[]);

  return query
  with
  -- alphabetically-first SA per detachment (DISTINCT ON tie-break: name, then id)
  sa as (
    select distinct on (ds.detachment_id) ds.detachment_id as det_id, e.id as sa_id,
           coalesce(e.full_name, '(unnamed SA)') as sa_name
      from public.detachment_supervisors ds
      join public.employees e on e.id = ds.employee_id
     where e.employee_type = 'sa' and ds.detachment_id = any(p_detachment_ids)
     order by ds.detachment_id, coalesce(e.full_name, '(unnamed SA)'), e.id
  ),
  unm as (
    select 'attendance'::text as category, 'unmanned'::text as kind,
           'unmanned:' || u.id::text as row_key, 'unmanned:' || u.id::text as row_uid,
           null::uuid as g_id, null::text as raw_name, u.detachment_id as det_id, null::uuid as insp_sa_id, false as is_insp,
           u.work_date as r_date, null::timestamptz as r_at, u.shift as shift,
           null::bigint as duty_d, null::bigint as off_d, null::text as evid, null::uuid as uir, null::int as ucount, null::uuid as insp
      from public.unmanned_post_reviews u
     where u.detachment_id = any(p_detachment_ids)
       and u.work_date between p_period_start and p_period_end
       and u.review_status = 'approved'
  ),
  inc as (
    select 'attendance'::text, v.incident_type,
           v.incident_type || ':' || v.guard_id::text || ':' || to_char(v.incident_date, 'YYYY-MM-DD'),
           'inc:' || v.incident_type || ':' || v.source_id::text,
           v.guard_id, null::text, v.detachment_id, null::uuid, false,
           v.incident_date, v.incident_at, v.shift,
           null::bigint, null::bigint, null::text, null::uuid, null::int, null::uuid
      from public.v_dtr_noncompliance_incidents v
     where v.detachment_id = any(p_detachment_ids)
       and v.incident_date between p_period_start and p_period_end
       and v.incident_type = 'missing_end'
       and (p_guard_id is null or v.guard_id = p_guard_id)
    union all
    -- Late starts are read on their own (issue 648): their incident_date is computed from submitted_at by a function that is not leakproof, so
    -- under row security it cannot reach an index and every start ever filed was read. incident_at is that submitted_at, so the range is
    -- redundant with the incident_date line and does reach the index. The other kinds have no incident_at: never add the range to them.
    select 'attendance'::text, v.incident_type,
           v.incident_type || ':' || v.guard_id::text || ':' || to_char(v.incident_date, 'YYYY-MM-DD'),
           'inc:' || v.incident_type || ':' || v.source_id::text,
           v.guard_id, null::text, v.detachment_id, null::uuid, false,
           v.incident_date, v.incident_at, v.shift,
           null::bigint, null::bigint, null::text, null::uuid, null::int, null::uuid
      from public.v_dtr_noncompliance_incidents v
     where v.detachment_id = any(p_detachment_ids)
       and v.incident_date between p_period_start and p_period_end
       and v.incident_at >= (p_period_start::timestamp at time zone 'Asia/Manila')
       and v.incident_at <  ((p_period_end + 1)::timestamp at time zone 'Asia/Manila')
       and v.incident_type = 'late_start'
       and (p_guard_id is null or v.guard_id = p_guard_id)
  ),
  stk as (
    select 'attendance'::text, f.kind,
           f.kind || ':' || s.guard_id::text || ':' || to_char(s.work_date, 'YYYY-MM-DD'),
           'streak:' || f.kind || ':' || s.guard_id::text || ':' || s.detachment_id::text || ':' || to_char(s.work_date, 'YYYY-MM-DD'),
           s.guard_id, null::text, s.detachment_id, null::uuid, false,
           s.work_date, null::timestamptz, s.shift,
           s.duty_streak_days, s.off_streak_days, s.streak_start_evidence, null::uuid, null::int, null::uuid
      from public.get_consecutive_streaks(p_guard_id, p_detachment_ids, p_period_start, p_period_end) s
     cross join lateral (values ('seven_day'::text, s.duty_streak_days >= 7),
                                ('two_off'::text,   s.off_streak_days >= 2)) f(kind, ok)
     where f.ok
  ),
  -- UIR, lacking (issue 411): the duty days of these detachments at a client that requires UIRs, each with the count of UIRs filed at ANY site.
  -- The days are read from v_uir_guard_attendance, not from v_uir_shortfall_daily (issue 581): that view counts UIRs nobody uses here, and it
  -- hides evidence_at. The evidence_at range is redundant with the report_date line on purpose: it is leakproof, so under row security the
  -- sound-off arm can use the submitted_at indexes instead of reading the whole history. The joins and the CASE are the view's rule for "this
  -- client requires UIRs": change both together (supabase/tests/non_compliance_view.test.sql compares the two).
  -- Every listed day is asked about, not only the short ones; a day the function returns no row for is dropped (a hidden live start cancels it),
  -- never read as 0.
  -- The rule is resolved once per store and once per detachment (issue 648), not once per duty day: a store that is a key of by_store decides,
  -- even when its client does not require UIRs (its value is null); otherwise the row's detachment decides. Two keyed maps on purpose, not
  -- joins: with a generic plan the planner expects 2 duty days where a month has thousands, and loops over a joined list for each of them.
  req as materialized (
    select coalesce((select jsonb_object_agg(st.id, case when c.uirs_required then coalesce(c.uirs_required_since, '-infinity'::date) end)
                       from public.stores st
                       left join public.detachments sd on sd.id = st.detachment_id
                       join public.clients c on c.id = coalesce(st.client_id, sd.client_id)), '{}'::jsonb) as by_store,
           coalesce((select jsonb_object_agg(d.id, case when c.uirs_required then coalesce(c.uirs_required_since, '-infinity'::date) end)
                       from public.detachments d
                       join public.clients c on c.id = d.client_id
                      where d.id = any(p_detachment_ids)), '{}'::jsonb) as by_det
  ),
  lack as materialized (
    select distinct a.guard_id, a.detachment_id, a.store_id, a.report_date, a.shift
      from public.v_uir_guard_attendance a
     where a.detachment_id = any(p_detachment_ids)
       and a.report_date between p_period_start and p_period_end
       and a.evidence_at >= (p_period_start::timestamp at time zone 'Asia/Manila')
       and a.evidence_at <  ((p_period_end + 1)::timestamp at time zone 'Asia/Manila')
       and (p_guard_id is null or a.guard_id = p_guard_id)
       and (case when (select r.by_store from req r) ? a.store_id::text then (select r.by_store from req r) ->> a.store_id::text
                 else (select r.by_det from req r) ->> a.detachment_id::text end)::date <= a.report_date
  ),
  dc as (
    select c.guard_id, c.duty_date, c.uir_count
      from public.uir_guard_day_counts(
             (select coalesce(array_agg(distinct l.guard_id), '{}'::uuid[]) from lack l), p_period_start, p_period_end) c
  ),
  dev as (
    select l.guard_id, l.detachment_id, l.store_id, l.report_date as deviation_date, 'lacking'::text as kind, null::uuid as uir_id,
           dc.uir_count, null::timestamptz as deviation_at, l.shift
      from lack l
      join dc on dc.guard_id = l.guard_id and dc.duty_date = l.report_date
     where dc.uir_count < 2
    union all
    select f.guard_id, f.detachment_id, f.store_id, f.deviation_date, f.kind, f.uir_id, f.uir_count, f.deviation_at, f.shift
      from public.v_uir_deviations f
     where f.kind in ('for_revision', 'rejected')
       and f.detachment_id = any(p_detachment_ids)
       and f.deviation_date between p_period_start and p_period_end
       -- redundant with the line above and leakproof, as in lack: deviation_at is the UIR's incident_date for these two kinds
       and f.deviation_at >= (p_period_start::timestamp at time zone 'Asia/Manila')
       and f.deviation_at <  ((p_period_end + 1)::timestamp at time zone 'Asia/Manila')
       and (p_guard_id is null or f.guard_id = p_guard_id)
  ),
  uir as (
    select 'uir'::text, v.kind,
           'uir-' || v.kind || ':' || coalesce(v.uir_id::text, v.guard_id::text || ':' || v.detachment_id::text)
             || ':' || to_char(v.deviation_date, 'YYYY-MM-DD'),
           'uir:' || v.kind || ':' || coalesce(v.uir_id::text,
             concat_ws(':', v.guard_id::text, v.detachment_id::text, coalesce(v.store_id::text, ''),
                       to_char(v.deviation_date, 'YYYY-MM-DD'), coalesce(v.shift, ''))),
           v.guard_id, null::text, v.detachment_id, null::uuid, false,
           v.deviation_date, v.deviation_at, v.shift,
           null::bigint, null::bigint, null::text, v.uir_id, v.uir_count::int, null::uuid
      from dev v
  ),
  -- inspections: PHT period bounds, exclusive upper bound
  insp as materialized (
    select i.*
      from public.v_inspection_deviations i
     where i.client_kind = p_client_kind
       and i.detachment_id = any(p_detachment_ids)
       and i.submitted_at >= (p_period_start::timestamp at time zone 'Asia/Manila')
       and i.submitted_at <  ((p_period_end + 1)::timestamp at time zone 'Asia/Manila')
  ),
  -- each distinct typed name is resolved ONCE, SET-BASED, with the semantics of inspection_guard_name_match (kept above as the public
  -- scalar; its pgTAP parity proof pins the two together). The scalar costs ~30 ms a call (two ILIKE prefix scans of employees), i.e.
  -- ~22 s for 689 names; here the guards are hash-joined on the last-name part (full_name up to the first ', ') and the original ILIKE
  -- stays as the final predicate on the few candidates, so the result is exact. a and b hold no whitespace, comma or wildcard, so
  -- "full_name ILIKE a || ', ' || b || '%'" implies "lower(split_part(full_name, ', ', 1)) = lower(a)" (the join key is a pure prefilter).
  nm_names as (
    select distinct i.guard_name as nm from insp i
     where i.guard_id is null and i.guard_name is not null and i.guard_name <> ''
  ),
  nm_parts as (
    select n.nm,
           translate(t.toks[1], E'%_"\\', '') as a,
           translate(t.toks[2], E'%_"\\', '') as b
      from nm_names n
     cross join lateral (
       select array(select w.t
                      from regexp_split_to_table(
                             replace(regexp_replace(n.nm, '^(Sg\.?\s+|Sgt\.?\s+|PSO\.?\s+)', '', 'i'), ',', ' '), '\s+') as w(t)
                     where w.t <> '') as toks) t
     where coalesce(array_length(t.toks, 1), 0) >= 2
  ),
  nm_guards as materialized (
    select e.id, e.full_name, lower(split_part(e.full_name, ', ', 1)) as last_key
      from public.employees e
     where e.employee_type = 'guard' and e.full_name is not null
  ),
  nm as materialized (
    select c.nm, case when count(*) = 1 then (array_agg(c.id))[1] end as gid
      from (
        -- UNION (not ALL): a guard matching both orders counts once
        select p.nm, g.id
          from nm_parts p
          join nm_guards g on g.last_key = lower(p.a)
         where p.a <> '' and p.b <> '' and g.full_name ilike p.a || ', ' || p.b || '%'
        union
        select p.nm, g.id
          from nm_parts p
          join nm_guards g on g.last_key = lower(p.b)
         where p.a <> '' and p.b <> '' and g.full_name ilike p.b || ', ' || p.a || '%'
      ) c
     group by c.nm
  ),
  ins as (
    select 'inspection'::text, f.kind,
           'insp-' || f.kind || ':' || i.id::text,
           'insp:' || f.kind || ':' || i.id::text,
           coalesce(i.guard_id, nm.gid), i.guard_name, i.detachment_id, i.sa_id, true,
           (i.submitted_at at time zone 'Asia/Manila')::date, i.submitted_at, null::text,
           null::bigint, null::bigint, null::text, null::uuid, null::int, i.id
      from insp i
      left join nm on i.guard_id is null and nm.nm = i.guard_name
     cross join lateral (values ('haircut'::text,        i.haircut_flagged),
                                ('uniform'::text,        i.uniform_flagged),
                                ('bearing'::text,        i.bearing_low),
                                ('attitude'::text,       i.attitude_low),
                                ('logbook'::text,        i.logbook_flagged),
                                ('sec_procedures'::text, i.sec_procedures_low)) f(kind, ok)
     where f.ok
       and (p_guard_id is null or coalesce(i.guard_id, nm.gid) = p_guard_id)
  ),
  base as (
    select * from unm union all select * from inc union all select * from stk
    union all select * from uir union all select * from ins
  )
  select b.category, b.kind, b.row_key, b.row_uid, b.g_id,
         case when e.id is not null then coalesce(e.full_name, '') else b.raw_name end,
         e.guard_code,
         b.det_id, coalesce(d.name, ''),
         case when b.is_insp then b.insp_sa_id else sa.sa_id end,
         case when b.is_insp then (case when se.id is not null then coalesce(se.full_name, '') end) else sa.sa_name end,
         b.r_date, b.r_at, b.shift,
         b.duty_d::int, b.off_d::int, to_jsonb(b.evid), b.uir, b.ucount, b.insp
    from base b
    left join public.employees e  on e.id = b.g_id
    left join public.detachments d on d.id = b.det_id
    left join sa on sa.det_id = b.det_id
    left join public.employees se on se.id = b.insp_sa_id;
end;
$function$;

-- definer-grant-ok: non_compliance_rows is SECURITY INVOKER, not DEFINER; the revoke/grant below is the explicit grant h28 asks for.
REVOKE EXECUTE ON FUNCTION public.non_compliance_rows(uuid[], date, date, text, uuid) FROM PUBLIC, anon;
GRANT  EXECUTE ON FUNCTION public.non_compliance_rows(uuid[], date, date, text, uuid) TO authenticated, service_role;

create or replace function public.get_current_duty_streaks(
  p_detachment_ids uuid[] default null::uuid[],
  p_guard_id uuid default null::uuid,
  p_min_streak integer default null::integer,
  p_since date default null::date,
  p_bounded_only boolean default null::boolean,
  p_evidence_in text[] default null::text[])
 returns table(guard_id uuid, detachment_id uuid, latest_work_date date, current_duty_streak bigint, shift text, streak_bounded boolean, streak_start_evidence text)
 language plpgsql
 stable security definer
 set search_path to 'public'
as $function$
declare
  v_scoped boolean := false;
  v_scope  uuid[]  := '{}'::uuid[];
  v_cov_d  uuid[]  := '{}'::uuid[];
  v_cov_f  date[]  := '{}'::date[];
  v_cov_u  date[]  := '{}'::date[];
begin
  if auth.uid() is not null then
    if not (public.is_active_user() and public.is_sa_supervisor_or_admin()) then
      raise exception 'Not authorized' using errcode = '42501';
    end if;
    if not public.is_admin_tier() then
      v_scoped := true;
      v_scope  := public.viewer_scope_detachment_ids();
      v_cov_d  := public.viewer_coverage_window_detachments();
      v_cov_f  := public.viewer_coverage_window_froms();
      v_cov_u  := public.viewer_coverage_window_untils();
    end if;
  end if;
  return query
    -- The rule of v_dtr_duty_streak_current (each guard's latest row, kept when it is a duty day), read guard by guard from the unique
    -- (guard_id, work_date) index (issue 648): the view sorts every row of the history to keep one per guard. One guard = one step.
    -- Change both together: supabase/tests/streaks_row_scope.test.sql compares them.
    with recursive g(gid) as (
      select coalesce(p_guard_id, (select s.guard_id from public.v_dtr_consecutive_streaks s order by s.guard_id limit 1))
      union all
      select (select s.guard_id from public.v_dtr_consecutive_streaks s where s.guard_id > g.gid order by s.guard_id limit 1)
        from g where p_guard_id is null and g.gid is not null
    )
    select d.guard_id, d.detachment_id, d.latest_work_date,
           d.current_duty_streak, d.shift, d.streak_bounded, p.evidence
    from g
    cross join lateral (
      select s.guard_id, s.detachment_id, s.work_date as latest_work_date, s.duty_streak_days as current_duty_streak, s.shift,
             s.streak_bounded, s.streak_start_evidence
        from public.v_dtr_consecutive_streaks s
       where s.guard_id = g.gid
       order by s.work_date desc
       limit 1) d
    -- what this caller may be told; p_evidence_in filters on this, never on the stored value
    cross join lateral (select
           case when v_scoped and d.streak_start_evidence in ('absent', 'after_break', 'unfiled_off') then 'no_duty'
                else d.streak_start_evidence end as evidence) p
    where d.current_duty_streak is not null
      and (not v_scoped or d.detachment_id = any(v_scope)
           or exists (select 1 from unnest(v_cov_d, v_cov_f, v_cov_u) as w(cd, cf, cu)
                       where w.cd = d.detachment_id and d.latest_work_date between w.cf and w.cu))
      and (p_detachment_ids is null or d.detachment_id = any(p_detachment_ids))
      and (p_min_streak   is null or d.current_duty_streak >= p_min_streak)
      and (p_since        is null or d.latest_work_date >= p_since)
      and (p_bounded_only is null or d.streak_bounded = p_bounded_only)
      and (p_evidence_in  is null or p.evidence = any(p_evidence_in));
end;
$function$;

revoke execute on function public.get_current_duty_streaks(uuid[], uuid, integer, date, boolean, text[]) from public, anon;
grant execute on function public.get_current_duty_streaks(uuid[], uuid, integer, date, boolean, text[]) to authenticated, service_role;

-- ---- postconditions (every run; pg_catalog only) --------------------------------------------------------------------------------------------
DO $verify$
DECLARE
  v_oid oid := 'public.non_compliance_rows(uuid[], date, date, text, uuid)'::regprocedure::oid;
BEGIN
  IF has_function_privilege('anon', v_oid, 'execute') THEN
    RAISE EXCEPTION 'anon can execute non_compliance_rows';
  END IF;
  IF NOT has_function_privilege('authenticated', v_oid, 'execute')
     OR NOT has_function_privilege('service_role', v_oid, 'execute') THEN
    RAISE EXCEPTION 'authenticated / service_role cannot execute non_compliance_rows';
  END IF;
  IF (SELECT p.prosecdef OR p.provolatile <> 's' OR NOT (coalesce(p.proconfig, '{}') @> ARRAY['search_path=public']) OR p.prorows <> 40000
        FROM pg_proc p WHERE p.oid = v_oid) THEN
    RAISE EXCEPTION 'non_compliance_rows must be SECURITY INVOKER, STABLE, ROWS 40000, search_path public';
  END IF;
END
$verify$;

DO $verify$
DECLARE
  offender text;
BEGIN
  IF NOT coalesce((SELECT c.reloptions @> ARRAY['security_invoker=true'] FROM pg_class c WHERE c.oid = 'public.v_uir_guard_attendance'::regclass), false) THEN
    RAISE EXCEPTION 'v_uir_guard_attendance lost security_invoker';
  END IF;
  -- Allowlist read from the ACL: PUBLIC (grantee 0) and anon hold nothing, authenticated holds SELECT only.
  SELECT string_agg(format('%s (%s)', CASE WHEN a.grantee = 0 THEN 'PUBLIC' ELSE pg_get_userbyid(a.grantee)::text END, a.privilege_type), ', ')
    INTO offender
    FROM pg_class c
   CROSS JOIN LATERAL aclexplode(c.relacl) a
   WHERE c.oid = 'public.v_uir_guard_attendance'::regclass
     AND (a.grantee = 0 OR pg_get_userbyid(a.grantee) IN ('anon', 'authenticated'))
     AND NOT (pg_get_userbyid(a.grantee) = 'authenticated' AND a.privilege_type = 'SELECT');
  IF offender IS NOT NULL THEN
    RAISE EXCEPTION 'v_uir_guard_attendance has unexpected privileges: %', offender;
  END IF;
  -- The ACL list names direct table entries; these also see column and inherited privileges.
  IF has_table_privilege('anon', 'public.v_uir_guard_attendance', 'select, insert, update, delete, truncate, references, trigger, maintain')
     OR has_table_privilege('authenticated', 'public.v_uir_guard_attendance', 'insert, update, delete, truncate, references, trigger, maintain')
     OR has_any_column_privilege('anon', 'public.v_uir_guard_attendance', 'select, insert, update, references')
     OR has_any_column_privilege('authenticated', 'public.v_uir_guard_attendance', 'insert, update, references') THEN
    RAISE EXCEPTION 'v_uir_guard_attendance has unexpected effective privileges for anon or authenticated';
  END IF;
  IF NOT has_table_privilege('authenticated', 'public.v_uir_guard_attendance', 'select')
     OR NOT has_table_privilege('service_role', 'public.v_uir_guard_attendance', 'select') THEN
    RAISE EXCEPTION 'v_uir_guard_attendance is not readable by authenticated and service_role';
  END IF;
END
$verify$;
