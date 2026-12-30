-- supabase/migrations/20270402100100_timesheet_reads.sql
--
-- EW #699, part 2 of 3 (database). The reads of the timesheet: who may do what, who gets a line, the facts of one store's half month in one snapshot with a
-- stamp (md5) of them, the store list and one day's history. Adds functions only; nothing existing is replaced. Goes live with 20270402100050.
--
-- Callable by the app (service_role only; p_actor is the user id the app's gate returned):
--   timesheet_level, timesheet_cover_dates, timesheet_is_own, timesheet_roster, timesheet_read, timesheet_stores, timesheet_history.
-- Internal (no grant to anyone): timesheet__is_office, timesheet__sees, timesheet__sounded, timesheet__facts, timesheet__seen, timesheet__may_answer.
--
-- THE STAMP is md5 of timesheet__facts as built, before anything is hidden from a viewer, so a write (which builds the same facts) can compare it. The facts
-- hold no dtr_entries id and no updated_at: a record the app deletes and writes again with the same values keeps the stamp. TimeZone is pinned on the
-- function, so a timestamp reads the same in every session.
--
-- ROLLBACK (after the app that calls them is rolled back; after 20270402100200's):
--   do $rb$ begin
--     execute 'drop function if exists public.timesheet_history(uuid, uuid, uuid, date), public.timesheet_stores(uuid, date), public.timesheet_read(uuid, uuid[], date)';
--     execute 'drop function if exists public.timesheet__may_answer(uuid, text, uuid, uuid, uuid, date, text), public.timesheet__seen(jsonb, uuid, date)';
--     execute 'drop function if exists public.timesheet__facts(uuid, date), public.timesheet__sounded(uuid, date), public.timesheet__sees(uuid, uuid, date)';
--     execute 'drop function if exists public.timesheet_roster(uuid[], date, date), public.timesheet_is_own(uuid, uuid), public.timesheet_cover_dates(uuid, uuid, date, date)';
--     execute 'drop function if exists public.timesheet_level(uuid, uuid, boolean), public.timesheet__is_office(uuid, boolean)';
--   end $rb$;
--
-- replay-ok: reads only objects earlier migrations created.

-- 0. Prerequisites.
do $pre$
begin
  if to_regclass('public.timesheet_days') is null or to_regclass('public.sa_client_heads') is null or to_regclass('public.dar_supervisor_coverage') is null
     or to_regclass('public.employee_edit_history') is null or to_regclass('public.detachment_closures') is null
     or to_regprocedure('public.detachment_served_on(uuid, text, date, date)') is null or to_regprocedure('public.soundoff_work_date(uuid, text, timestamptz)') is null
     or to_regprocedure('public.is_undated_exit(date, text)') is null or to_regprocedure('public.has_admin_tier_role(text[])') is null then
    raise exception 'timesheet reads: a table or function they need is missing; nothing changed';
  end if;
end
$pre$;

-- ===== 1. who may do what =============================================================================================================================

-- Head office: active, super admin / department manager, or one classification with nothing restricting reports-sa for this use.
-- Mirrors canViewSection / canEditSection in lib/admin-rbac/access.ts.
create or replace function public.timesheet__is_office(p_actor uuid, p_write boolean)
returns boolean
language sql
stable
set search_path = public, pg_temp
as $function$
  select exists (
    select 1 from public.profiles p
     where p.id = p_actor and p.status = 'active' and public.has_admin_tier_role(p.roles)
       and (p.roles && array['super_admin', 'department_manager']::text[]
            or exists (select 1 from unnest(p.admin_classifications) as cls(c)
                        where not exists (select 1 from public.admin_section_restrictions r
                                           where r.classification = cls.c and r.section_key = 'reports-sa'
                                             and r.restricted_action in ('all', case when p_write then 'write' else 'read' end)))))
$function$;
revoke all on function public.timesheet__is_office(uuid, boolean) from public, anon, authenticated, service_role;

create or replace function public.timesheet_level(p_actor uuid, p_detachment uuid, p_write boolean)
returns text
language plpgsql
stable
security definer
set search_path = public, pg_temp
set plan_cache_mode = force_custom_plan
as $function$
declare
  c_exits  constant text[] := array['dismissed', 'backout', 'resigned', 'awol_permanent', 'deceased'];
  v_roles  text[];
  v_client uuid;
  v_emps   uuid[];
begin
  select coalesce(p.roles, '{}') into v_roles from public.profiles p where p.id = p_actor and p.status = 'active';
  if not found then
    return null;
  end if;
  select d.client_id into v_client from public.detachments d join public.timesheet_clients c on c.client_id = d.client_id where d.id = p_detachment;
  if not found then
    return null;
  end if;
  -- An admin-tier account is judged as head office only: it never falls back to its SA rights.
  if public.has_admin_tier_role(v_roles) then
    return case when public.timesheet__is_office(p_actor, p_write) then 'office' end;
  end if;
  if not 'sa' = any (v_roles) then
    return null;
  end if;
  select coalesce(array_agg(e.id), '{}') into v_emps
    from public.employees e
   where (e.user_id = p_actor or e.linked_user_ids @> array[p_actor]) and coalesce(e.status, '') <> all (c_exits);
  if exists (select 1 from public.sa_client_heads h join public.employees e on e.id = h.employee_id
              where h.client_id = v_client and h.employee_id = any (v_emps) and e.employee_type = 'sa') then
    return 'head_sa';
  end if;
  if exists (select 1 from public.detachment_supervisors s
              where s.detachment_id = p_detachment and s.position = 'Security Assistant' and s.employee_id = any (v_emps)) then
    return 'sa';
  end if;
  return null;
end
$function$;

-- The days of [p_from, p_to] the actor covers at the store. It asks the same questions as timesheet_level first, so every caller is safe.
create or replace function public.timesheet_cover_dates(p_actor uuid, p_detachment uuid, p_from date, p_to date)
returns date[]
language sql
stable
security definer
set search_path = public, pg_temp
as $function$
  select coalesce(array_agg(distinct x.d::date order by x.d::date), '{}'::date[])
    from public.profiles p
    join public.detachments s on s.id = p_detachment
    join public.timesheet_clients tc on tc.client_id = s.client_id
    join public.employees e on (e.user_id = p_actor or e.linked_user_ids @> array[p_actor])
                           and coalesce(e.status, '') not in ('dismissed', 'backout', 'resigned', 'awol_permanent', 'deceased')
    join public.dar_supervisor_coverage c on c.covering_employee_id = e.id and c.detachment_id = s.id and c.revoked_at is null
   cross join lateral generate_series(greatest(c.covering_from, p_from)::timestamp, least(coalesce(c.covering_until, p_to), p_to)::timestamp, interval '1 day') x(d)
   where p.id = p_actor and p.status = 'active' and 'sa' = any (p.roles) and not public.has_admin_tier_role(p.roles)
$function$;

create or replace function public.timesheet_is_own(p_actor uuid, p_guard uuid)
returns boolean
language sql
stable
security definer
set search_path = public, pg_temp
as $function$
  select exists (select 1 from public.employees e where e.id = p_guard and (e.user_id = p_actor or e.linked_user_ids @> array[p_actor]))
$function$;

-- May this viewer be told which store this is? A store of a client without the page is head office's to see only.
create or replace function public.timesheet__sees(p_actor uuid, p_detachment uuid, p_date date)
returns boolean
language sql
stable
set search_path = public, pg_temp
as $function$
  select public.timesheet_level(p_actor, p_detachment, false) is not null
      or (p_date is not null and p_date = any (public.timesheet_cover_dates(p_actor, p_detachment, p_date, p_date)))
      or (public.timesheet__is_office(p_actor, false)
          and not exists (select 1 from public.detachments d join public.timesheet_clients c on c.client_id = d.client_id where d.id = p_detachment))
$function$;
revoke all on function public.timesheet__sees(uuid, uuid, date) from public, anon, authenticated, service_role;

-- ===== 2. who gets a line ===============================================================================================================================
-- Per employment stint: the moves inside it say where the guard was; the stint's own store is what the record says now (or said at the exit). When the last
-- move does not match that store, both get the last span as 'unclear': one "?" too many asks a question, one too few hides a gap. Cut to the days the store
-- was served; then the guards added by hand, and single days for a record or a saved day that lies in no span.
create or replace function public.timesheet_roster(p_detachments uuid[], p_from date, p_to date)
returns table(detachment_id uuid, guard_id uuid, from_date date, to_date date, via text)
language plpgsql
stable
security definer
set search_path = public, pg_temp
set plan_cache_mode = force_custom_plan
as $function$
#variable_conflict use_column
begin
  return query
  with cand as (
    select e.id from public.employees e where e.detachment_id = any (p_detachments)
    union select x.employee_id from public.employee_employment_episodes x where x.detachment_id = any (p_detachments)
    union select m.guard_id from public.guard_movement_reports m where m.detachment_id = any (p_detachments)
    union select m.guard_id from public.guard_movement_reports m where m.prior_detachment_id = any (p_detachments)
    union select m.guard_id from public.guard_movement_reports m where m.borrowed_to_detachment_id = any (p_detachments)
  ), g as (
    select e.id, e.detachment_id as own, e.start_date, coalesce(e.status, '') in ('dismissed', 'backout', 'resigned', 'awol_permanent', 'deceased') as gone
      from public.employees e where e.id in (select c.id from cand c)
  ), closed as (
    select x.employee_id as gid, x.start_date as s, x.end_date as t, x.detachment_id as own
      from public.employee_employment_episodes x
     where x.employee_id in (select c.id from cand c) and x.exit_reason is not null and x.end_date is not null
       and public.is_undated_exit(x.end_date, x.source) is not true
  ), stint as (
    select c.gid, coalesce(c.s, lag(c.t) over (partition by c.gid order by c.t) + 1, '-infinity'::date) as s, c.t, c.own from closed c
    union all
    -- the open one: from its row, else from the hire date; never before the day after the last exit
    select g.id, greatest(coalesce(o.start_date, g.start_date, '-infinity'::date),
                          coalesce((select max(c.t) + 1 from closed c where c.gid = g.id), '-infinity'::date)), 'infinity'::date, g.own
      from g left join public.employee_employment_episodes o on o.employee_id = g.id and o.exit_reason is null
     where not g.gone
  ), st as (
    select row_number() over () as n, s.* from stint s where s.s <= p_to and s.t >= p_from
  ), loans as (
    select m.guard_id as gid, m.effective_date as d, m.applied_seq as q, m.id, m.movement_type as mt, m.prior_detachment_id as lft,
           m.detachment_id as det, m.borrowed_to_detachment_id as lent, (m.returned_at at time zone 'Asia/Manila')::date as ret, m.return_status_audit_id as audit_id
      from public.guard_movement_reports m
     where m.guard_id in (select c.id from cand c) and m.applied_to_status
       and (m.movement_type = 'assignment_order' or (m.movement_type = 'on_duty_borrowed' and m.borrowed_to_detachment_id is not null))
  ), mv as (
    select l.gid, l.d, l.q, l.id, 0 as k, l.lft, case when l.mt = 'assignment_order' then l.det else l.lent end as joined from loans l
    union all
    -- The return of a loan moved the guard only when it is linked to a status change. Where to (possibly nowhere) is in the edit history.
    select l.gid, l.ret, l.q, l.id, 1, l.lent,
           case when h.changes is not null then (h.changes -> 'detachment_id' ->> 'new')::uuid
                when exists (select 1 from public.detachment_closures c where c.detachment_id = l.lft and l.ret between c.closed_from and c.closed_to) then null
                else l.lft end
      from loans l
      join public.employees_status_audit a on a.id = l.audit_id
      left join lateral (
        select h.changes from public.employee_edit_history h
         where h.employee_id = l.gid and h.changed_at >= a.changed_at and h.changed_at <= a.changed_at + interval '15 minutes'
           and h.changes -> 'status' ->> 'old' = 'borrowed' and h.changes -> 'status' ->> 'new' = 'on_duty'
         order by h.changed_at, h.id
         limit 1) h on true
     where l.mt = 'on_duty_borrowed' and l.ret is not null
       -- a change of status that left the store alone is no move
       and (h.changes is null or h.changes ? 'detachment_id')
  ), ordered as (
    select st.n, st.gid, st.s, st.t, st.own, mv.d, mv.lft, mv.joined,
           row_number() over w as i, lead(mv.d) over w as nd
      from st join mv on mv.gid = st.gid and mv.d between st.s and st.t
    window w as (partition by st.n order by mv.d, mv.q nulls first, mv.id, mv.k)
  ), seg as (
    select st.own as det, st.gid, st.s, st.t, 'assigned'::text as via from st where not exists (select 1 from ordered o where o.n = st.n)
    union all select o.lft, o.gid, o.s, o.d - 1, 'assigned' from ordered o where o.i = 1
    union all select o.joined, o.gid, o.d, coalesce(o.nd - 1, o.t), case when o.nd is null and o.joined is distinct from o.own then 'unclear' else 'assigned' end from ordered o
    union all select o.own, o.gid, o.d, o.t, 'unclear' from ordered o where o.nd is null and o.joined is distinct from o.own
  ), spanned as (
    -- a store of null is "at no store": the join drops it
    select sg.det, sg.gid, x.d::date as d, sg.via
      from seg sg
      join public.detachments s on s.id = sg.det and s.id = any (p_detachments)
     cross join lateral generate_series(greatest(sg.s, p_from)::timestamp, least(sg.t, p_to)::timestamp, interval '1 day') x(d)
     where public.detachment_served_on(s.id, s.status, s.end_date, x.d::date) and (s.start_date is null or x.d::date >= s.start_date)
    union
    select t.detachment_id, t.guard_id, x.d::date, 'added'
      from public.timesheet_guards t
     cross join lateral generate_series(greatest(t.from_date, p_from)::timestamp, least(t.to_date, p_to)::timestamp, interval '1 day') x(d)
     where t.detachment_id = any (p_detachments) and t.from_date <= p_to and t.to_date >= p_from
  ), other as (
    select y.det, y.gid, y.d, min(y.via) as via   -- 'record' before 'saved'
      from (
        select r.detachment_id as det, r.guard_id as gid, r.work_date as d, 'record'::text as via
          from public.dtr_entries r where r.detachment_id = any (p_detachments) and r.work_date between p_from and p_to
        union all
        -- a day off saved without a store belongs to the guard's home store (as dtr_entries_with_home_store_dayoffs reads it)
        select sh.detachment_id, r.guard_id, r.work_date, 'record'
          from public.stores sh join public.dtr_entries r on r.store_id = sh.id
         where sh.detachment_id = any (p_detachments) and r.detachment_id is null and r.status = 'day_off' and r.work_date between p_from and p_to
        union all
        select t.detachment_id, t.guard_id, t.work_date, 'saved'
          from public.timesheet_days t where t.detachment_id = any (p_detachments) and t.work_date between p_from and p_to
      ) y
     where not exists (select 1 from spanned sp where sp.det = y.det and sp.gid = y.gid and sp.d = y.d)
     group by y.det, y.gid, y.d
  ), days as (
    select sp.det, sp.gid, sp.d, sp.via from spanned sp
    union all
    select o.det, o.gid, o.d, o.via from other o
  ), isl as (
    select days.det, days.gid, days.d, days.via, days.d - (row_number() over (partition by days.det, days.gid, days.via order by days.d))::int as island from days
  )
  select i.det, i.gid, min(i.d), max(i.d), i.via from isl i group by i.det, i.gid, i.via, i.island order by 1, 2, 3, 5;
end
$function$;

-- ===== 3. the facts =====================================================================================================================================

-- Did the guard sound off for a duty of this half month? Read from the sound-offs, never from the time record (the DMC writes records without one).
create or replace function public.timesheet__sounded(p_guard uuid, p_half_start date)
returns boolean
language plpgsql
stable
set search_path = public, pg_temp
set plan_cache_mode = force_custom_plan
as $function$
declare
  v_end  date := public.timesheet_half_end(p_half_start);
  v_from timestamptz := p_half_start::timestamp at time zone 'Asia/Manila';
  v_to   timestamptz := (public.timesheet_half_end(p_half_start) + 1)::timestamp at time zone 'Asia/Manila';
begin
  -- A Start's duty date is its own date: look for one first, and work out the Ends only without it.
  if exists (select 1 from public.guard_soundoffs s
              where s.guard_id = p_guard and s.type = 'start' and s.deleted_at is null and not s.filed_on_behalf
                and s.submitted_at >= v_from and s.submitted_at < v_to) then
    return true;
  end if;
  -- A duty date is never after the day it was sent: one day past the last is read.
  return exists (select 1 from public.guard_soundoffs s
                  where s.guard_id = p_guard and s.type = 'end' and s.deleted_at is null and not s.filed_on_behalf
                    and s.submitted_at >= v_from and s.submitted_at < v_to + interval '1 day'
                    and public.soundoff_work_date(s.guard_id, s.type, s.submitted_at) between p_half_start and v_end);
end
$function$;
revoke all on function public.timesheet__sounded(uuid, date) from public, anon, authenticated, service_role;

-- Everything about one store's half month, unmasked. STABLE: every query here shares the calling statement's snapshot.
create or replace function public.timesheet__facts(p_detachment uuid, p_half_start date)
returns jsonb
language plpgsql
stable
set search_path = public, pg_temp
set plan_cache_mode = force_custom_plan
set timezone = 'UTC'
as $function$
declare
  v_end       date := public.timesheet_half_end(p_half_start);
  v_prev      date := public.timesheet__half_start(p_half_start - 1);
  v_prev2     date := public.timesheet__half_start(public.timesheet__half_start(p_half_start - 1) - 1);
  v_store     jsonb;
  v_idofs     jsonb;
  v_served    jsonb;
  v_roster    jsonb;
  v_guards    uuid[];
  v_records   jsonb;
  v_elsewhere jsonb;
  v_rec_map   jsonb;
  v_else_map  jsonb;
  v_relief    jsonb;
  v_days      jsonb;
  v_posts     jsonb;
  v_requests  jsonb;
  v_period    jsonb;
  v_silent    jsonb;
begin
  select jsonb_build_object('id', d.id, 'status', d.status, 'start_date', d.start_date, 'ds_count', d.ds_count, 'ns_count', d.ns_count,
           'duty_ds_start', d.duty_ds_start, 'duty_ds_end', d.duty_ds_end, 'duty_ns_start', d.duty_ns_start, 'duty_ns_end', d.duty_ns_end,
           'shift_cutoff_time', d.shift_cutoff_time, 'client_id', d.client_id, 'dar_owns_hours_from', d.dar_owns_hours_from),
         (select coalesce(jsonb_agg(x::date order by x), '[]') from generate_series(p_half_start::timestamp, v_end::timestamp, interval '1 day') x
           where public.detachment_served_on(d.id, d.status, d.end_date, x::date) and (d.start_date is null or x::date >= d.start_date))
    into v_store, v_served
    from public.detachments d where d.id = p_detachment;
  if v_store is null then
    return null;
  end if;

  -- Only the columns the duty helpers read: an attachment or a remark changes no hour.
  select coalesce(jsonb_agg(x.j order by x.j), '[]') into v_idofs
    from (select jsonb_build_object('post_type', i.post_type, 'request_type', i.request_type, 'start_date', i.start_date, 'end_date', i.end_date,
                   'hours_per_day', i.hours_per_day,
                   'sun_ds_count', i.sun_ds_count, 'mon_ds_count', i.mon_ds_count, 'tue_ds_count', i.tue_ds_count, 'wed_ds_count', i.wed_ds_count,
                   'thu_ds_count', i.thu_ds_count, 'fri_ds_count', i.fri_ds_count, 'sat_ds_count', i.sat_ds_count,
                   'sun_ns_count', i.sun_ns_count, 'mon_ns_count', i.mon_ns_count, 'tue_ns_count', i.tue_ns_count, 'wed_ns_count', i.wed_ns_count,
                   'thu_ns_count', i.thu_ns_count, 'fri_ns_count', i.fri_ns_count, 'sat_ns_count', i.sat_ns_count) as j
            from public.idof_entries i where i.detachment_id = p_detachment) x;

  select coalesce(jsonb_agg(jsonb_build_object('guard_id', r.guard_id, 'from_date', r.from_date, 'to_date', r.to_date, 'via', r.via)
                            order by r.guard_id, r.from_date, r.via), '[]'),
         coalesce(array_agg(distinct r.guard_id), '{}')
    into v_roster, v_guards
    from public.timesheet_roster(array[p_detachment], p_half_start, v_end) r;

  -- The records here: the same rows as dtr_entries_with_home_store_dayoffs, in two indexed branches (its OR reads the whole table).
  select coalesce(jsonb_agg(jsonb_build_object('guard_id', e.guard_id, 'work_date', e.work_date, 'status', e.status, 'hours_rendered', e.hours_rendered,
                   'hours_worked', e.hours_worked, 'shift', e.shift, 'time_in', e.time_in, 'time_out', e.time_out, 'source', e.source,
                   'edited', e.manually_edited_at is not null) order by e.guard_id, e.work_date), '[]')
    into v_records
    from (select a.* from public.dtr_entries a where a.detachment_id = p_detachment and a.work_date between p_half_start and v_end
          union all
          select b.* from public.stores sh join public.dtr_entries b on b.store_id = sh.id
           where sh.detachment_id = p_detachment and b.detachment_id is null and b.status = 'day_off' and b.work_date between p_half_start and v_end) e;

  -- What other stores say about the guards on the list: one row per guard, date and store. A saved day there replaces that store's record, and a saved
  -- "worked elsewhere" there gives no row at all, so a guard nobody claims reads missing, never off.
  with live as (
    select e.guard_id, e.work_date, coalesce(e.detachment_id, sh.detachment_id) as det,
           case when e.status = 'present' then 'worked' else e.status end as kind,
           case when e.status = 'present' then coalesce(e.hours_rendered, e.hours_worked) end as hours
      from public.dtr_entries e
      left join public.stores sh on sh.id = e.store_id and e.detachment_id is null
     where e.guard_id = any (v_guards) and e.work_date between p_half_start and v_end and coalesce(e.detachment_id, sh.detachment_id) is distinct from p_detachment
  ), saved as (
    select t.guard_id, t.work_date, t.detachment_id as det, t.kind, t.hours
      from public.timesheet_days t
     where t.guard_id = any (v_guards) and t.work_date between p_half_start and v_end and t.detachment_id <> p_detachment
  ), rows as (
    select l.guard_id, l.work_date, l.det, l.kind, 'record'::text as src, l.hours from live l
     where not exists (select 1 from saved s where s.guard_id = l.guard_id and s.work_date = l.work_date and s.det = l.det)
    union all
    select s.guard_id, s.work_date, s.det, s.kind, 'saved', s.hours from saved s where s.kind <> 'other_store'
  )
  select coalesce(jsonb_agg(jsonb_build_object('guard_id', r.guard_id, 'work_date', r.work_date, 'kind', r.kind, 'from', r.src, 'hours', r.hours,
                   'detachment_id', r.det,
                   'client_has_page', case when r.det is not null then exists (select 1 from public.detachments d join public.timesheet_clients c on c.client_id = d.client_id where d.id = r.det) end)
                   order by r.guard_id, r.work_date, r.det, r.src), '[]')
    into v_elsewhere
    from rows r;

  select coalesce(jsonb_object_agg((e ->> 'guard_id') || (e ->> 'work_date'), e), '{}') into v_rec_map from jsonb_array_elements(v_records) e;
  select coalesce(jsonb_object_agg(x.k, x.a), '{}') into v_else_map
    from (select (u.e ->> 'guard_id') || (u.e ->> 'work_date') as k, jsonb_agg(u.e order by u.i) as a
            from jsonb_array_elements(v_elsewhere) with ordinality u(e, i) group by 1) x;

  select coalesce(jsonb_agg(jsonb_build_object('guard_id', y.guard_id, 'work_date', y.work_date, 'arrived', y.arrived, 'reason', y.reason)
                            order by y.guard_id, y.work_date, y.arrived, y.reason), '[]')
    into v_relief
    from (select x.guard_id, x.work_date, x.relief_arrived as arrived, x.reason from public.duty_extensions x
           where x.detachment_id = p_detachment and x.work_date between p_half_start and v_end and x.guard_id = any (v_guards)
          union
          select u.guard_id, u.work_date, u.relief_arrived, u.reason from public.undertime_reports u
           where u.detachment_id = p_detachment and u.work_date between p_half_start and v_end and u.guard_id = any (v_guards)) y;

  -- moved: what was seen at the save differs from what is there now. elsewhere_changed: the worked hours at other stores differ, and nothing else of them.
  select coalesce(jsonb_agg(jsonb_build_object('guard_id', t.guard_id, 'work_date', t.work_date, 'kind', t.kind, 'shift', t.shift, 'hours', t.hours,
                   'how', t.how, 'reason', t.reason, 'known_by', t.known_by, 'note', t.note, 'needs', t.needs, 'version', t.version,
                   'saved_by', t.saved_by, 'saved_at', t.saved_at,
                   'seen_record', t.seen -> 'record', 'seen_elsewhere', coalesce(t.seen -> 'elsewhere', '[]'),
                   'moved', coalesce(t.seen -> 'record', 'null') is distinct from coalesce(n.rec, 'null')
                            or coalesce(t.seen -> 'elsewhere', '[]') is distinct from n.others,
                   'elsewhere_changed',
                     (select coalesce(jsonb_agg(a.e -> 'hours' order by a.e -> 'hours'), '[]') from jsonb_array_elements(coalesce(t.seen -> 'elsewhere', '[]')) a(e) where a.e ->> 'kind' = 'worked')
                     is distinct from
                     (select coalesce(jsonb_agg(b.e -> 'hours' order by b.e -> 'hours'), '[]') from jsonb_array_elements(n.others) b(e) where b.e ->> 'kind' = 'worked'))
                   order by t.guard_id, t.work_date), '[]')
    into v_days
    from public.timesheet_days t
   cross join lateral (select v_rec_map -> (t.guard_id::text || t.work_date::text) as rec,
                              coalesce(v_else_map -> (t.guard_id::text || t.work_date::text), '[]') as others) n
   where t.detachment_id = p_detachment and t.work_date between p_half_start and v_end;

  select coalesce(jsonb_agg(jsonb_build_object('work_date', p.work_date, 'shift', p.shift, 'posts', p.posts, 'reason', p.reason, 'note', p.note,
                   'saved_by', p.saved_by, 'saved_at', p.saved_at, 'version', p.version) order by p.work_date, p.shift), '[]')
    into v_posts
    from public.timesheet_empty_posts p where p.detachment_id = p_detachment and p.work_date between p_half_start and v_end;

  -- A two-store request counts at both stores.
  select coalesce(jsonb_agg(to_jsonb(q) - 'batch_id' order by q.asked_at, q.id), '[]') into v_requests
    from public.timesheet_requests q
   where q.half_start = p_half_start
     and ((q.detachment_id = p_detachment and (q.status <> 'answered' or (q.answer = 'approve' and q.kind in ('over_order', 'repeat_fill'))))
          or (q.other_detachment_id = p_detachment and q.kind = 'two_stores' and q.status <> 'answered'));

  select to_jsonb(p) - 'detachment_id' - 'half_start' into v_period
    from public.timesheet_periods p where p.detachment_id = p_detachment and p.half_start = p_half_start;

  -- before[i]: that earlier half month has a worked day entered by hand that counts, and no sound-off of the guard's own. By hand = filled, or resting on no
  -- record and no worked day at another store (as the writer decides): a fill saved again with other hours is still one. Hours an answer moved here from
  -- another store rest on that store's claim.
  select coalesce(jsonb_agg(jsonb_build_object('guard_id', g.id,
                   'before', (select jsonb_agg(case when exists (select 1 from public.timesheet_days t
                                                                  where t.guard_id = g.id and t.work_date between h.s and public.timesheet_half_end(h.s)
                                                                    and t.kind = 'worked' and t.needs = '{}'
                                                                    and (t.how = 'filled' or (t.seen ->> 'record' is null
                                                                         and not exists (select 1 from jsonb_array_elements(coalesce(t.seen -> 'elsewhere', '[]')) x(e)
                                                                                          where x.e ->> 'kind' = 'worked')
                                                                         and not exists (select 1 from public.timesheet_log l
                                                                                          where l.batch_id = t.batch_id and l.guard_id = t.guard_id
                                                                                            and l.work_date = t.work_date and l.action = 'answer:here'))))
                                                    then not public.timesheet__sounded(g.id, h.s) else false end order by h.i)
                                from (values (1, v_prev), (2, v_prev2)) h(i, s)),
                   'sounded_now', public.timesheet__sounded(g.id, p_half_start)) order by g.id), '[]')
    into v_silent
    from unnest(v_guards) g(id);

  return jsonb_build_object('detachment_id', p_detachment, 'half_start', p_half_start, 'half_end', v_end, 'store', v_store, 'idofs', v_idofs,
    'served', v_served, 'roster', v_roster, 'records', v_records, 'elsewhere', v_elsewhere, 'relief', v_relief, 'days', v_days, 'empty_posts', v_posts,
    'requests', v_requests, 'period', v_period, 'silent', v_silent);
end
$function$;
revoke all on function public.timesheet__facts(uuid, date) from public, anon, authenticated, service_role;

-- What a save keeps beside a day: the record here and the other stores' rows of that guard and date, unmasked.
create or replace function public.timesheet__seen(p_facts jsonb, p_guard uuid, p_date date)
returns jsonb
language sql
immutable
set search_path = public, pg_temp
as $function$
  select jsonb_build_object(
    'record', (select e from jsonb_array_elements(p_facts -> 'records') e where e ->> 'guard_id' = p_guard::text and e ->> 'work_date' = to_char(p_date, 'YYYY-MM-DD')),
    'elsewhere', (select coalesce(jsonb_agg(u.e order by u.i), '[]') from jsonb_array_elements(p_facts -> 'elsewhere') with ordinality u(e, i)
                   where u.e ->> 'guard_id' = p_guard::text and u.e ->> 'work_date' = to_char(p_date, 'YYYY-MM-DD')))
$function$;
revoke all on function public.timesheet__seen(jsonb, uuid, date) from public, anon, authenticated, service_role;

-- May the actor answer a request of this kind about this store, guard, date and shift? Never about their own record; an over-order answer never when their
-- own record works that shift. Head office may answer every kind.
create or replace function public.timesheet__may_answer(p_actor uuid, p_kind text, p_detachment uuid, p_other uuid, p_guard uuid, p_date date, p_shift text)
returns boolean
language plpgsql
stable
set search_path = public, pg_temp
as $function$
declare
  v_level text := public.timesheet_level(p_actor, p_detachment, true);
begin
  if v_level is null or (p_guard is not null and public.timesheet_is_own(p_actor, p_guard)) then
    return false;
  end if;
  if p_kind = 'over_order' and exists (
       select 1 from public.employees e
        where (e.user_id = p_actor or e.linked_user_ids @> array[p_actor])
          and (exists (select 1 from public.timesheet_days t where t.detachment_id = p_detachment and t.guard_id = e.id and t.work_date = p_date
                          and t.kind = 'worked' and t.shift = p_shift)
               or (exists (select 1 from public.dtr_entries r where r.guard_id = e.id and r.work_date = p_date and r.detachment_id = p_detachment
                              and r.status = 'present' and r.shift = p_shift)
                   and not exists (select 1 from public.timesheet_days t where t.detachment_id = p_detachment and t.guard_id = e.id and t.work_date = p_date)))) then
    return false;
  end if;
  return v_level = 'office'
      or (v_level = 'head_sa' and (p_kind = 'sent_up' or (p_kind = 'two_stores' and public.timesheet_level(p_actor, p_other, true) is not distinct from 'head_sa')));
end
$function$;
revoke all on function public.timesheet__may_answer(uuid, text, uuid, uuid, uuid, date, text) from public, anon, authenticated, service_role;

-- ===== 4. the reads =====================================================================================================================================

create or replace function public.timesheet_read(p_actor uuid, p_detachments uuid[], p_half_start date)
returns jsonb
language plpgsql
stable
security definer
set search_path = public, pg_temp
set plan_cache_mode = force_custom_plan
as $function$
declare
  c_dated  constant text[] := array['records', 'elsewhere', 'relief', 'days', 'empty_posts', 'requests'];
  v_out    jsonb := '[]';
  v_end    date;
  v_det    uuid;
  v_level  text;
  v_cover  date[];
  v_facts  jsonb;
  v_stamp  text;
  v_write  boolean;
  v_key    text;
  v_part   jsonb;
  v_guards uuid[];
  v_names  jsonb;
  v_own    jsonb;
  v_usual  jsonb;
  v_offers jsonb;
  v_answers jsonb;
begin
  if cardinality(p_detachments) > 25 then
    raise exception 'timesheet_read: at most 25 stores in one call' using errcode = '22023';
  end if;
  if p_actor is null or p_half_start is null or extract(day from p_half_start) not in (1, 16) then
    raise exception 'timesheet_read: an actor and the first day of a half month are required' using errcode = '22023';
  end if;
  v_end := public.timesheet_half_end(p_half_start);

  for v_det in select u.d from unnest(p_detachments) with ordinality u(d, i) group by u.d order by min(u.i) loop
    v_level := public.timesheet_level(p_actor, v_det, false);
    v_cover := null;
    if v_level is null then
      v_cover := public.timesheet_cover_dates(p_actor, v_det, p_half_start, v_end);
      if cardinality(v_cover) = 0 then
        continue;   -- not theirs: no element, not an error
      end if;
      v_level := 'cover';
    end if;
    v_facts := public.timesheet__facts(v_det, p_half_start);
    if v_facts is null then
      continue;
    end if;
    v_stamp := md5(v_facts::text);
    v_write := v_level <> 'cover' and public.timesheet_level(p_actor, v_det, true) is not null
               and not coalesce((v_facts -> 'store' ->> 'dar_owns_hours_from')::date <= v_end, false);

    -- A covering SA gets the covered days only.
    if v_level = 'cover' then
      foreach v_key in array c_dated loop
        select coalesce(jsonb_agg(u.e order by u.i), '[]') into v_part
          from jsonb_array_elements(v_facts -> v_key) with ordinality u(e, i) where (u.e ->> 'work_date')::date = any (v_cover);
        v_facts := jsonb_set(v_facts, array[v_key], v_part);
      end loop;
      select coalesce(jsonb_agg(u.e order by u.i), '[]') into v_part
        from jsonb_array_elements(v_facts -> 'served') with ordinality u(e, i) where (u.e #>> '{}')::date = any (v_cover);
      v_facts := jsonb_set(v_facts, '{served}', v_part);
      select coalesce(jsonb_agg(jsonb_build_object('guard_id', z.g, 'from_date', z.f, 'to_date', z.t, 'via', z.via) order by z.g, z.f, z.via), '[]') into v_part
        from (select y.g, y.via, min(y.d) as f, max(y.d) as t
                from (select x.g, x.via, x.d, x.d - (row_number() over (partition by x.g, x.via order by x.d))::int as island
                        from (select distinct e ->> 'guard_id' as g, e ->> 'via' as via, c.d
                                from jsonb_array_elements(v_facts -> 'roster') e
                                join unnest(v_cover) c(d) on c.d between (e ->> 'from_date')::date and (e ->> 'to_date')::date) x) y
               group by y.g, y.via, y.island) z;
      v_facts := jsonb_set(v_facts, '{roster}', v_part) || jsonb_build_object('silent', '[]'::jsonb,
        'period', case when jsonb_typeof(v_facts -> 'period') = 'object' then
                    jsonb_build_object('status', v_facts -> 'period' -> 'status', 'checked_by', v_facts -> 'period' -> 'checked_by',
                                       'checked_at', v_facts -> 'period' -> 'checked_at') end);
    end if;

    -- A store the viewer may not see: guard, date and kind, the rest null.
    select coalesce(jsonb_agg(case when u.e ->> 'detachment_id' is null or public.timesheet__sees(p_actor, (u.e ->> 'detachment_id')::uuid, (u.e ->> 'work_date')::date) then u.e
                   else u.e || '{"from": null, "hours": null, "detachment_id": null, "client_has_page": null}' end order by u.i), '[]')
      into v_part from jsonb_array_elements(v_facts -> 'elsewhere') with ordinality u(e, i);
    v_facts := jsonb_set(v_facts, '{elsewhere}', v_part);
    select coalesce(jsonb_agg(u.e || jsonb_build_object('seen_elsewhere', (
             select coalesce(jsonb_agg(case when s.e ->> 'detachment_id' is null or public.timesheet__sees(p_actor, (s.e ->> 'detachment_id')::uuid, (s.e ->> 'work_date')::date) then s.e
                               else s.e || '{"from": null, "hours": null, "detachment_id": null, "client_has_page": null}' end order by s.i), '[]')
               from jsonb_array_elements(u.e -> 'seen_elsewhere') with ordinality s(e, i))) order by u.i), '[]')
      into v_part from jsonb_array_elements(v_facts -> 'days') with ordinality u(e, i);
    v_facts := jsonb_set(v_facts, '{days}', v_part);
    select coalesce(jsonb_agg(
             case when u.e ->> 'detachment_id' <> v_det::text and not public.timesheet__sees(p_actor, (u.e ->> 'detachment_id')::uuid, (u.e ->> 'work_date')::date)
                    then u.e || '{"detachment_id": null, "note": null}'
                  when u.e ->> 'other_detachment_id' <> v_det::text and not public.timesheet__sees(p_actor, (u.e ->> 'other_detachment_id')::uuid, (u.e ->> 'work_date')::date)
                    then u.e || '{"other_detachment_id": null}'
                  else u.e end order by u.i), '[]')
      into v_part from jsonb_array_elements(v_facts -> 'requests') with ordinality u(e, i);
    v_facts := jsonb_set(v_facts, '{requests}', v_part);

    select coalesce(array_agg(distinct (e ->> 'guard_id')::uuid), '{}') into v_guards
      from jsonb_array_elements((v_facts -> 'roster') || (v_facts -> 'records') || (v_facts -> 'elsewhere') || (v_facts -> 'relief')
                                || (v_facts -> 'days') || (v_facts -> 'requests')) e
     where e ->> 'guard_id' is not null;
    select coalesce(jsonb_object_agg(e.id, coalesce(e.full_name, '')), '{}') into v_names from public.employees e where e.id = any (v_guards);
    select coalesce(jsonb_agg(g.id order by g.id), '[]') into v_own from unnest(v_guards) g(id) where public.timesheet_is_own(p_actor, g.id);

    v_usual := '{}';
    v_offers := '[]';
    v_answers := '{}';
    if v_level <> 'cover' then
      select coalesce(jsonb_object_agg(x.guard_id, x.shift), '{}') into v_usual
        from (select r.guard_id, mode() within group (order by r.shift) as shift from public.dtr_entries r
               where r.guard_id = any (v_guards) and r.shift is not null
                 and r.work_date between public.timesheet__half_start(public.timesheet__half_start(p_half_start - 1) - 1) and v_end
               group by r.guard_id) x;
      -- Slots 1-4 here, and slot 5 of any store in the same group. Never the phone column.
      select coalesce(jsonb_agg(jsonb_build_object('guard_id', s.employee_id, 'name', coalesce(e.full_name, s.guard_name), 'slot', s.slot_number)
                                order by s.slot_number, coalesce(e.full_name, s.guard_name), s.employee_id), '[]')
        into v_offers
        from public.detachments d
        join public.detachments o on o.id = d.id or (o.client_id = d.client_id and o.store_group = d.store_group and o.status in ('operational', 'single_post'))
        join public.branch_guard_slots s on s.detachment_id = o.id and (s.slot_number = 5 or (o.id = d.id and s.slot_number between 1 and 4))
        left join public.employees e on e.id = s.employee_id
       where d.id = v_det and coalesce(e.full_name, s.guard_name) is not null
         and coalesce(e.status, '') not in ('dismissed', 'backout', 'resigned', 'awol_permanent', 'deceased');

      select coalesce(jsonb_object_agg(q.id, jsonb_build_object(
               'may', public.timesheet__may_answer(p_actor, q.kind, q.detachment_id, q.other_detachment_id, q.guard_id, q.work_date, q.shift),
               'by', case when q.kind in ('over_order', 'repeat_fill') then 'office'
                          when exists (select 1 from public.sa_client_heads h
                                        where h.client_id = (select d.client_id from public.detachments d where d.id = q.detachment_id)
                                          and (q.kind = 'sent_up' or exists (select 1 from public.sa_client_heads k join public.detachments o on o.client_id = k.client_id
                                                                              where k.employee_id = h.employee_id and o.id = q.other_detachment_id)))
                          then 'head_sa' else 'office' end,
               'take_back', public.timesheet_level(p_actor, q.detachment_id, true) is not null
                            and (q.asked_by = p_actor
                                 or (q.kind in ('over_order', 'repeat_fill') and exists (
                                       select 1 from public.timesheet_days t
                                        where t.detachment_id = q.detachment_id and t.saved_by = p_actor and q.kind = any (t.needs)
                                          and t.work_date between q.half_start and public.timesheet_half_end(q.half_start)
                                          and case q.kind when 'over_order' then t.work_date = q.work_date and t.shift = q.shift else t.guard_id = q.guard_id end))))), '{}')
        into v_answers
        from public.timesheet_requests q
       where q.status <> 'answered' and q.id in (select (e ->> 'id')::uuid from jsonb_array_elements(v_facts -> 'requests') e);
    end if;

    v_out := v_out || jsonb_build_array(jsonb_build_object('detachment_id', v_det, 'level', v_level, 'can_write', v_write,
      'stamp', case when v_level <> 'cover' then v_stamp end, 'facts', v_facts, 'names', v_names, 'own_guard_ids', v_own, 'usual_shift', v_usual,
      'offers', v_offers, 'answers', v_answers));
  end loop;
  return v_out;
end
$function$;

create or replace function public.timesheet_stores(p_actor uuid, p_half_start date)
returns jsonb
language sql
stable
security definer
set search_path = public, pg_temp
set plan_cache_mode = force_custom_plan
as $function$
  select coalesce(jsonb_agg(jsonb_build_object(
           'id', d.id, 'name', d.name, 'area', d.area, 'store_group', d.store_group, 'store_group_name', gn.name,
           'type', case rc.classification when 'roving' then 'roving' when 'franchise' then 'franchise' else 'company' end,
           'sas', (select coalesce(jsonb_agg(jsonb_build_object('employee_id', e.id, 'name', e.full_name) order by s.created_at, s.id), '[]')
                     from public.detachment_supervisors s join public.employees e on e.id = s.employee_id
                    where s.detachment_id = d.id and s.position = 'Security Assistant'
                      and coalesce(e.status, '') not in ('dismissed', 'backout', 'resigned', 'awol_permanent', 'deceased')),
           'compare', exists (select 1 from public.timesheet_compare_stores c where c.detachment_id = d.id),
           'level', coalesce(l.level, 'cover'),
           'can_write', l.level is not null and public.timesheet_level(p_actor, d.id, true) is not null
                        and not coalesce(d.dar_owns_hours_from <= public.timesheet_half_end(p_half_start), false),
           'cover_dates', case when l.level is null then to_jsonb(cv.dates) end,
           'served', exists (select 1 from generate_series(p_half_start::timestamp, public.timesheet_half_end(p_half_start)::timestamp, interval '1 day') x
                              where public.detachment_served_on(d.id, d.status, d.end_date, x::date) and (d.start_date is null or x::date >= d.start_date)),
           'checked_at', p.checked_at
         ) order by d.name, d.id), '[]')
    from public.timesheet_clients tc
    join public.detachments d on d.client_id = tc.client_id
   cross join lateral (select public.timesheet_level(p_actor, d.id, false) as level) l
   cross join lateral (select case when l.level is null then public.timesheet_cover_dates(p_actor, d.id, p_half_start, public.timesheet_half_end(p_half_start)) end as dates) cv
    left join public.store_group_names gn on gn.client_id = d.client_id and gn.store_group = d.store_group
    left join public.mcdo_detachment_recon rc on rc.detachment_id = d.id
    left join public.timesheet_periods p on p.detachment_id = d.id and p.half_start = p_half_start and p.status = 'checked'
   where l.level is not null or cardinality(cv.dates) > 0
$function$;

-- One day's changes, newest first, as named fields only. It reads the lines of every store merged into this one. Same rights as the read.
create or replace function public.timesheet_history(p_actor uuid, p_detachment uuid, p_guard uuid, p_work_date date)
returns jsonb
language sql
stable
security definer
set search_path = public, pg_temp
as $function$
  with recursive stores as (
    select p_detachment as id
     where public.timesheet_level(p_actor, p_detachment, false) is not null
        or p_work_date = any (public.timesheet_cover_dates(p_actor, p_detachment, p_work_date, p_work_date))
    union
    select m.src_id from public.detachment_merges m join stores s on m.dst_id = s.id
  )
  select coalesce(jsonb_agg(jsonb_build_object('at', l.at, 'who', pr.full_name, 'action', l.action, 'kind', v.j -> 'kind', 'hours', v.j -> 'hours',
                   'shift', v.j -> 'shift', 'reason', v.j -> 'reason', 'known_by', v.j -> 'known_by', 'note', v.j -> 'note') order by l.at desc, l.id desc), '[]')
    from public.timesheet_log l
   cross join lateral (select coalesce(l.new, case when l.action = 'merge_dropped' then l.old end) as j) v
    left join public.profiles pr on pr.id = l.actor
   where l.guard_id = p_guard and l.work_date = p_work_date and l.detachment_id in (select id from stores)
$function$;

revoke all on function public.timesheet_level(uuid, uuid, boolean), public.timesheet_cover_dates(uuid, uuid, date, date), public.timesheet_is_own(uuid, uuid),
  public.timesheet_roster(uuid[], date, date), public.timesheet_read(uuid, uuid[], date), public.timesheet_stores(uuid, date),
  public.timesheet_history(uuid, uuid, uuid, date) from public, anon, authenticated;
grant execute on function public.timesheet_level(uuid, uuid, boolean), public.timesheet_cover_dates(uuid, uuid, date, date), public.timesheet_is_own(uuid, uuid),
  public.timesheet_roster(uuid[], date, date), public.timesheet_read(uuid, uuid[], date), public.timesheet_stores(uuid, date),
  public.timesheet_history(uuid, uuid, uuid, date) to service_role;

-- Postconditions.
do $post$
declare
  v_bad  text[] := '{}';
  v_role text;
  f      record;
begin
  for f in select * from (values
      ('public.timesheet_level(uuid, uuid, boolean)', true, true), ('public.timesheet_cover_dates(uuid, uuid, date, date)', true, true),
      ('public.timesheet_is_own(uuid, uuid)', true, true), ('public.timesheet_roster(uuid[], date, date)', true, true),
      ('public.timesheet_read(uuid, uuid[], date)', true, true), ('public.timesheet_stores(uuid, date)', true, true),
      ('public.timesheet_history(uuid, uuid, uuid, date)', true, true),
      ('public.timesheet__is_office(uuid, boolean)', false, false), ('public.timesheet__sees(uuid, uuid, date)', false, false),
      ('public.timesheet__sounded(uuid, date)', false, false), ('public.timesheet__facts(uuid, date)', false, false),
      ('public.timesheet__may_answer(uuid, text, uuid, uuid, uuid, date, text)', false, false)) v(sig, definer, service)
  loop
    -- STABLE: a read's queries share the calling statement's snapshot, so the stamp and the facts are one moment.
    if not exists (select 1 from pg_proc p where p.oid = to_regprocedure(f.sig) and p.provolatile = 's' and p.prosecdef = f.definer
                      and p.proconfig @> array['search_path=public, pg_temp']) then
      v_bad := v_bad || format('%s is not STABLE with the expected security and search_path', f.sig);
    end if;
    foreach v_role in array array['public', 'anon', 'authenticated'] loop
      if has_function_privilege(v_role, f.sig, 'EXECUTE') then
        v_bad := v_bad || format('%s is executable by %s', f.sig, v_role);
      end if;
    end loop;
    if has_function_privilege('service_role', f.sig, 'EXECUTE') is distinct from f.service then
      v_bad := v_bad || format('%s has the wrong service_role EXECUTE', f.sig);
    end if;
  end loop;
  foreach v_role in array array['public', 'anon', 'authenticated', 'service_role'] loop
    if has_function_privilege(v_role, 'public.timesheet__seen(jsonb, uuid, date)', 'EXECUTE') then
      v_bad := v_bad || format('timesheet__seen is executable by %s', v_role);
    end if;
  end loop;
  if cardinality(v_bad) > 0 then
    raise exception 'timesheet reads postcondition not met: %', array_to_string(v_bad, '; ');
  end if;
end
$post$;
