-- 7th-Day Duty (#517): the list is built in one set-based read, so the page can take it whole.
--
-- WHY. seven_day_page called seven_day_group_json once per group, and that called the submission / decision helpers once per day and per link (even for a null id). Each pins
-- search_path, so none was inlined and each was planned again on every call. With at most 100 groups per call, a long list was also read page by page, and then read again to
-- prove the pages fit together.
--
--   seven_day_submissions_json(ids) / seven_day_decisions_json(ids)   the objects of the singular helpers, many ids in one read.
--   seven_day_groups_json(guards, streak starts, client, void)        the objects of seven_day_group_json, the pairs matched by position, in one read.
--   seven_day_page / seven_day_by_id                                  same signature and output, built on those; the page takes a limit of up to 1000 (was 100).
--   seven_day_group_json / seven_day_submission_json / seven_day_decision_json   dropped: nothing else calls them.
--
-- All INVOKER as before: RLS decides the rows. ORDER: apply BEFORE the app code that goes with this file, which asks for 1000 groups at a time; the old app works with these functions.
-- BACKOUT (the app first): restore seven_day_submission_json and seven_day_decision_json from 20270312100000, then seven_day_group_json, seven_day_page and seven_day_by_id from
-- 20270221100400, each with its REVOKE / GRANT lines; then drop the three set functions.

-- 1. submissions / decisions as the pages show them, by id (an id that is not readable has no row)
create or replace function public.seven_day_submissions_json(p_ids uuid[])
returns table (id uuid, submission_json jsonb)
language sql stable security invoker set search_path = ''
as $fn$
  select s.id, jsonb_build_object('id', s.id, 'reason_preset', s.reason_preset, 'reason_text', s.reason_text, 'submitted_by_login', s.submitted_by_login,
                                  'submitted_by_employee', s.submitted_by_employee, 'on_behalf', s.on_behalf, 'created_at', s.created_at,
                                  'viewer_is_submitter', public.seven_day_viewer_is(s.submitted_by_login, s.submitted_by_employee_set))
    from public.seven_day_submissions s where s.id = any (p_ids)
$fn$;
revoke all on function public.seven_day_submissions_json(uuid[]) from public, anon;
grant execute on function public.seven_day_submissions_json(uuid[]) to authenticated, service_role;

create or replace function public.seven_day_decisions_json(p_ids uuid[])
returns table (id uuid, decision_json jsonb)
language sql stable security invoker set search_path = ''
as $fn$
  select x.id, jsonb_build_object('id', x.id, 'submission_id', x.submission_id, 'outcome', x.outcome, 'note', x.note, 'decided_by_login', x.decided_by_login,
                                  'decided_by_employee', x.decided_by_employee, 'created_at', x.created_at,
                                  'viewer_is_decider', public.seven_day_viewer_is(x.decided_by_login, x.decided_by_employee_set))
    from public.seven_day_decisions x where x.id = any (p_ids)
$fn$;
revoke all on function public.seven_day_decisions_json(uuid[]) from public, anon;
grant execute on function public.seven_day_decisions_json(uuid[]) to authenticated, service_role;

-- 2. streak groups: for each (guard, streak start) pair, every day the caller can read (void ones only on request), each with its live and superseded links. No row for a pair whose
--    days the caller cannot read. repeat_this_month = distinct non-void streaks of the guard with a day in the CURRENT PHT month, days still waiting out their void clock
--    (missing_since) left out as the reconcile leaves them out (read time; the discipline notice is the reconcile `repeat` event).
create or replace function public.seven_day_groups_json(p_guard_ids uuid[], p_streak_starts date[], p_client_kind text, p_include_void boolean)
returns table (guard_id uuid, streak_start date, group_json jsonb)
language sql stable security invoker set search_path = ''
as $fn$
  with k as (
    select distinct u.g, u.s from unnest(p_guard_ids, p_streak_starts) as u(g, s)
  ), d as materialized (
    select x.* from k join public.seven_day_duties x on x.guard_id = k.g and x.streak_start = k.s
     where (p_client_kind is null or x.client_kind = p_client_kind)
       and (coalesce(p_include_void, false) or x.status <> 'void')
  ), l as materialized (
    select y.* from public.seven_day_duty_links y where y.duty_id = any (array(select d.id from d))
  ), sub as materialized (
    select * from public.seven_day_submissions_json(array(select d.current_submission_id from d where d.current_submission_id is not null union select l.submission_id from l))
  ), dcn as materialized (
    select * from public.seven_day_decisions_json(array(select d.current_decision_id from d where d.current_decision_id is not null union select l.decision_id from l where l.decision_id is not null))
  ), lj as (
    select l.duty_id,
           jsonb_agg(jsonb_build_object(
                       'id', l.id, 'submission_id', l.submission_id, 'decision_id', l.decision_id, 'work_date', l.work_date,
                       'detachment_id_snapshot', l.detachment_id_snapshot, 'detachment_name_snapshot', l.detachment_name_snapshot,
                       'client_kind_snapshot', l.client_kind_snapshot, 'day_number_snapshot', l.day_number_snapshot,
                       'streak_start_snapshot', l.streak_start_snapshot, 'shift_snapshot', l.shift_snapshot,
                       'linked_at', l.linked_at, 'superseded_at', l.superseded_at, 'superseded_reason', l.superseded_reason,
                       'live', (l.superseded_at is null),
                       'submission', sub.submission_json,
                       'decision', dcn.decision_json) order by l.id) as links
      from l left join sub on sub.id = l.submission_id left join dcn on dcn.id = l.decision_id
     group by l.duty_id
  ), g as (
    select d.guard_id, d.streak_start, bool_and(d.streak_bounded) as streak_bounded, (array_agg(d.client_kind order by d.work_date, d.id))[1] as client_kind,
           min(d.work_date) as first_work_date, max(d.work_date) as last_work_date, count(*) as day_count,
           jsonb_agg(jsonb_build_object(
                       'id', d.id, 'work_date', d.work_date, 'detachment_id', d.detachment_id, 'client_kind', d.client_kind, 'shift', d.shift,
                       'day_number', d.day_number, 'status', d.status, 'version', d.version, 'pending_since', d.pending_since,
                       'overdue', (d.status in ('pending_sa', 'returned') and now() - d.pending_since > interval '48 hours'),
                       'rejected', (d.status = 'rejected'),
                       'missing_since', d.missing_since,
                       'current_submission', sub.submission_json,
                       'current_decision', dcn.decision_json,
                       'links', coalesce(lj.links, '[]'::jsonb)) order by d.work_date, d.id) as days
      from d left join sub on sub.id = d.current_submission_id left join dcn on dcn.id = d.current_decision_id left join lj on lj.duty_id = d.id
     group by d.guard_id, d.streak_start
  ), m as (
    select date_trunc('month', (now() at time zone 'Asia/Manila'))::date as first_day
  ), rep as (
    select r.guard_id, count(distinct r.streak_start) as n
      from public.seven_day_duties r, m
     where r.guard_id = any (p_guard_ids) and r.status <> 'void' and r.missing_since is null
       and r.work_date >= m.first_day and r.work_date < (m.first_day + interval '1 month')::date
     group by r.guard_id
  )
  select g.guard_id, g.streak_start,
         jsonb_build_object(
           'guard_id', g.guard_id, 'guard_full_name', e.full_name, 'guard_last_name', e.last_name, 'guard_first_name', e.first_name, 'guard_code', e.guard_code,
           'streak_start', g.streak_start, 'streak_bounded', g.streak_bounded, 'client_kind', g.client_kind,
           'first_work_date', g.first_work_date, 'last_work_date', g.last_work_date, 'day_count', g.day_count,
           'repeat_this_month', coalesce(rep.n, 0), 'days', g.days)
    from g left join public.employees e on e.id = g.guard_id left join rep on rep.guard_id = g.guard_id
$fn$;
revoke all on function public.seven_day_groups_json(uuid[], date[], text, boolean) from public, anon;
grant execute on function public.seven_day_groups_json(uuid[], date[], text, boolean) to authenticated, service_role;

-- 3. the list
--    groups are paged (offset / limit, total_groups); the open advance requests are one list capped at 200, advance_total is the count of all of them so a cut is visible.
create or replace function public.seven_day_page(
  p_client_kind text default null, p_status text[] default null, p_detachment_id uuid default null, p_sa_id uuid default null, p_guard_id uuid default null,
  p_search text default null, p_overdue_only boolean default false, p_offset int default 0, p_limit int default 25)
returns jsonb
language plpgsql stable security invoker set search_path = ''
as $fn$
declare
  v_statuses text[] := coalesce(p_status, array['pending_sa', 'for_approval', 'returned', 'approved', 'rejected']);
  v_search   text := lower(nullif(btrim(p_search), ''));
  v_result   jsonb;
begin
  -- input: constant message, nothing echoed. The client may be null only for the history of ONE guard (both clients).
  if (p_client_kind is null and p_guard_id is null)
     or (p_client_kind is not null and p_client_kind not in ('mcdonalds', 'planet-sports'))
     or cardinality(v_statuses) = 0 or array_ndims(v_statuses) is distinct from 1
     or exists (select 1 from unnest(v_statuses) s where s is null or s not in ('pending_sa', 'for_approval', 'returned', 'approved', 'rejected', 'void'))
     or p_offset is null or p_offset < 0 or p_limit is null or p_limit not between 1 and 1000
     or p_overdue_only is null then
    raise exception 'Invalid input' using errcode = '22023';
  end if;

  with scope as (
    select d.*, (d.status in ('pending_sa', 'returned') and now() - d.pending_since > interval '48 hours') as is_overdue
      from public.seven_day_duties d
     where (p_client_kind is null or d.client_kind = p_client_kind)
       and (p_detachment_id is null or d.detachment_id = p_detachment_id)
       and (p_guard_id is null or d.guard_id = p_guard_id)
       and (p_sa_id is null or exists (select 1 from public.detachment_supervisors ds where ds.detachment_id = d.detachment_id and ds.employee_id = p_sa_id))
       and (v_search is null or exists (select 1 from public.employees e
                                         where e.id = d.guard_id
                                           and (position(v_search in lower(coalesce(e.full_name, ''))) > 0 or position(v_search in lower(coalesce(e.guard_code, ''))) > 0)))
  ), matched as (
    select s.guard_id, s.streak_start, s.work_date from scope s
     where s.status = any (v_statuses) and (not p_overdue_only or s.is_overdue)
  ), grp as (
    select m.guard_id, m.streak_start, max(m.work_date) as last_day from matched m group by m.guard_id, m.streak_start
  ), pg as (
    select g.* from grp g order by g.last_day desc, g.guard_id, g.streak_start offset p_offset limit p_limit
  ), adv as (
    select q.* from public.seven_day_advance_requests q
     where q.status not in ('expired', 'used')
       and (p_client_kind is null or q.client_kind = p_client_kind)
       and (p_detachment_id is null or q.detachment_id = p_detachment_id)
       and (p_guard_id is null or q.guard_id = p_guard_id)
       and (p_sa_id is null or exists (select 1 from public.detachment_supervisors ds where ds.detachment_id = q.detachment_id and ds.employee_id = p_sa_id))
       and (v_search is null or exists (select 1 from public.employees e
                                         where e.id = q.guard_id
                                           and (position(v_search in lower(coalesce(e.full_name, ''))) > 0 or position(v_search in lower(coalesce(e.guard_code, ''))) > 0)))
  ), listed as (
    select * from adv order by adv.expected_date, adv.id limit 200
  )
  select jsonb_build_object(
           'groups', coalesce((select jsonb_agg(j.group_json order by pg.last_day desc, pg.guard_id, pg.streak_start)
                                 from public.seven_day_groups_json(array(select pg.guard_id from pg order by pg.guard_id, pg.streak_start),
                                                                   array(select pg.streak_start from pg order by pg.guard_id, pg.streak_start),
                                                                   p_client_kind, 'void' = any (v_statuses)) j
                                 join pg on pg.guard_id = j.guard_id and pg.streak_start = j.streak_start), '[]'::jsonb),
           'total_groups', (select count(*) from grp),
           'counts', jsonb_build_object(
             'by_status', jsonb_build_object(
               'pending_sa',   (select count(*) from scope s where s.status = 'pending_sa'),
               'for_approval', (select count(*) from scope s where s.status = 'for_approval'),
               'returned',     (select count(*) from scope s where s.status = 'returned'),
               'approved',     (select count(*) from scope s where s.status = 'approved'),
               'rejected',     (select count(*) from scope s where s.status = 'rejected'),
               'void',         (select count(*) from scope s where s.status = 'void')),
             'overdue', (select count(*) from scope s where s.is_overdue),
             'advance_for_approval', (select count(*) from adv where adv.status = 'for_approval')),
           'advance_total', (select count(*) from adv),
           'advance', coalesce((select jsonb_agg(
                        jsonb_build_object(
                          'id', a.id, 'guard_id', a.guard_id,
                          'guard_full_name', (select e.full_name from public.employees e where e.id = a.guard_id),
                          'guard_code', (select e.guard_code from public.employees e where e.id = a.guard_id),
                          'expected_date', a.expected_date, 'expected_streak_start', a.expected_streak_start, 'detachment_id', a.detachment_id,
                          'client_kind', a.client_kind, 'status', a.status, 'version', a.version, 'created_at', a.created_at,
                          'current_submission', sub.submission_json,
                          'current_decision', dcn.decision_json)
                        order by a.expected_date, a.id)
                      from listed a
                      left join public.seven_day_submissions_json(array(select x.current_submission_id from listed x)) sub on sub.id = a.current_submission_id
                      left join public.seven_day_decisions_json(array(select x.current_decision_id from listed x)) dcn on dcn.id = a.current_decision_id), '[]'::jsonb))
    into v_result;
  return v_result;
end;
$fn$;
revoke all on function public.seven_day_page(text, text[], uuid, uuid, uuid, text, boolean, int, int) from public, anon;
grant execute on function public.seven_day_page(text, text[], uuid, uuid, uuid, text, boolean, int, int) to authenticated, service_role;

-- 4. the group of one day (the ?case= deep link): every readable day of its streak, void ones too. P0002 when the day itself is not readable.
create or replace function public.seven_day_by_id(p_duty_id uuid)
returns jsonb
language plpgsql stable security invoker set search_path = ''
as $fn$
declare
  v_guard  uuid;
  v_streak date;
begin
  if p_duty_id is null then
    raise exception 'Invalid input' using errcode = '22023';
  end if;
  select d.guard_id, d.streak_start into v_guard, v_streak from public.seven_day_duties d where d.id = p_duty_id;
  if not found then
    raise exception 'Not found' using errcode = 'P0002';
  end if;
  return (select j.group_json from public.seven_day_groups_json(array[v_guard], array[v_streak], null, true) j);
end;
$fn$;
revoke all on function public.seven_day_by_id(uuid) from public, anon;
grant execute on function public.seven_day_by_id(uuid) to authenticated, service_role;

-- 5. the per-row helpers go. Each DROP sits in a DO block: a top-level DROP asks for a confirmation that never arrives.
do $$ begin drop function if exists public.seven_day_group_json(uuid, date, text, boolean); end $$;
do $$ begin drop function if exists public.seven_day_submission_json(uuid); end $$;
do $$ begin drop function if exists public.seven_day_decision_json(uuid); end $$;

-- 6. postcondition: grants, INVOKER and the pinned search_path of the five
do $$
declare
  problems text[] := '{}';
  r record;
begin
  for r in
    select p.oid, p.proname, p.prosecdef, p.proconfig, p.proacl, p.proowner
      from pg_catalog.pg_proc p
     where p.oid in ('public.seven_day_submissions_json(uuid[])'::regprocedure, 'public.seven_day_decisions_json(uuid[])'::regprocedure,
                     'public.seven_day_groups_json(uuid[], date[], text, boolean)'::regprocedure,
                     'public.seven_day_page(text, text[], uuid, uuid, uuid, text, boolean, int, int)'::regprocedure, 'public.seven_day_by_id(uuid)'::regprocedure)
  loop
    if r.prosecdef then
      problems := problems || format('%s should be SECURITY INVOKER', r.proname);
    end if;
    if r.proconfig is null or not ('search_path=""' = any (r.proconfig)) then
      problems := problems || format('%s does not pin search_path to empty', r.proname);
    end if;
    if exists (select 1 from aclexplode(coalesce(r.proacl, acldefault('f', r.proowner))) a where a.grantee = 0)
       or has_function_privilege('anon', r.oid, 'EXECUTE') then
      problems := problems || format('anon or PUBLIC can execute %s', r.proname);
    end if;
    if not has_function_privilege('authenticated', r.oid, 'EXECUTE') or not has_function_privilege('service_role', r.oid, 'EXECUTE') then
      problems := problems || format('authenticated or service_role cannot execute %s', r.proname);
    end if;
  end loop;
  if cardinality(problems) > 0 then
    raise exception '% seven_day_page_set_based problem(s): %', cardinality(problems), array_to_string(problems, '; ');
  end if;
end $$;
