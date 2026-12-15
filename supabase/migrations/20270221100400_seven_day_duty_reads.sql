-- 7th-Day Duty approval, PR A task 5: the read routines and the activation function. Nothing changes behaviour until seven_day_control.activated_at is set (a later PR activates it).
--
--   seven_day_page(client, status[], detachment, sa, guard, search, overdue_only, offset, limit)   the tab's list: streak groups (one per guard + streak start), their days with live AND
--                       superseded links and evidence snapshots, the open advance requests in scope, the total group count and the counts per status / overdue / advance for approval.
--                       Order: last work date of the group desc, guard id, streak start (unique, so paging is stable with ties). The read-time "3+ streaks this month" count rides on every group.
--   seven_day_lookup(keys)                  Non-Compliance: which of up to 500 (guard, work date) keys have a case, and why not when they have none (case / pre_floor / awaiting_sync / inactive).
--   seven_day_by_id(duty)                   the group a deep link (?case=) points at; P0002 when the day is not readable.
--   seven_day_pending_count(client)         the tab badge: an SA counts pending_sa + returned days of their own sites; an approver counts for_approval days + advance requests for approval.
--   seven_day_activate()                    service_role only: the one-time switch-on (floor = earliest start of the payroll periods covering today, PHT). Idempotent; never moves the floor.
--   helpers (INVOKER too): seven_day_group_json, seven_day_submission_json, seven_day_decision_json.
--
-- Every read routine is SECURITY INVOKER: the RLS of the seven_day tables decides what the caller sees (the authorization matrix and the former-site rule live in ONE place, the policies of
-- 20270221100000). A service_role call bypasses RLS like every service call. Grants: authenticated + service_role, never anon or PUBLIC (h28); seven_day_activate: service_role only.
-- The page and the lookup read nothing but the seven_day tables, the guard's name / code, the detachment supervisors (SA filter) and seven_day_status().
--
-- ROLLBACK: drop function if exists public.seven_day_page(text, text[], uuid, uuid, uuid, text, boolean, int, int), public.seven_day_lookup(jsonb), public.seven_day_by_id(uuid),
--   public.seven_day_pending_count(text), public.seven_day_activate(), public.seven_day_group_json(uuid, date, text, boolean), public.seven_day_submission_json(uuid), public.seven_day_decision_json(uuid);

-- 1. one submission / one decision as the pages show them (null when not readable)
create or replace function public.seven_day_submission_json(p_id uuid)
returns jsonb
language sql stable security invoker set search_path = ''
as $fn$
  select jsonb_build_object('id', s.id, 'reason_preset', s.reason_preset, 'reason_text', s.reason_text, 'submitted_by_login', s.submitted_by_login,
                            'submitted_by_employee', s.submitted_by_employee, 'on_behalf', s.on_behalf, 'created_at', s.created_at)
    from public.seven_day_submissions s where s.id = p_id
$fn$;
revoke all on function public.seven_day_submission_json(uuid) from public, anon;
grant execute on function public.seven_day_submission_json(uuid) to authenticated, service_role;

create or replace function public.seven_day_decision_json(p_id uuid)
returns jsonb
language sql stable security invoker set search_path = ''
as $fn$
  select jsonb_build_object('id', x.id, 'submission_id', x.submission_id, 'outcome', x.outcome, 'note', x.note, 'decided_by_login', x.decided_by_login,
                            'decided_by_employee', x.decided_by_employee, 'created_at', x.created_at)
    from public.seven_day_decisions x where x.id = p_id
$fn$;
revoke all on function public.seven_day_decision_json(uuid) from public, anon;
grant execute on function public.seven_day_decision_json(uuid) to authenticated, service_role;

-- 2. one streak group: every day the caller can read (void ones only on request), each with its live and superseded links. null when the caller reads none of its days.
--    repeat_this_month = distinct non-void streaks of the guard with a day in the CURRENT PHT month, days still waiting out their void clock (missing_since) left out as the reconcile leaves them out (read time; the discipline notice is the reconcile `repeat` event).
create or replace function public.seven_day_group_json(p_guard_id uuid, p_streak_start date, p_client_kind text, p_include_void boolean)
returns jsonb
language sql stable security invoker set search_path = ''
as $fn$
  with d as (
    select x.* from public.seven_day_duties x
     where x.guard_id = p_guard_id and x.streak_start = p_streak_start
       and (p_client_kind is null or x.client_kind = p_client_kind)
       and (coalesce(p_include_void, false) or x.status <> 'void')
  ), m as (
    select date_trunc('month', (now() at time zone 'Asia/Manila'))::date as first_day
  )
  select case when not exists (select 1 from d) then null else
    jsonb_build_object(
      'guard_id', p_guard_id,
      'guard_full_name', (select e.full_name from public.employees e where e.id = p_guard_id),
      'guard_last_name', (select e.last_name from public.employees e where e.id = p_guard_id),
      'guard_first_name', (select e.first_name from public.employees e where e.id = p_guard_id),
      'guard_code', (select e.guard_code from public.employees e where e.id = p_guard_id),
      'streak_start', p_streak_start,
      'streak_bounded', (select bool_and(d.streak_bounded) from d),
      'client_kind', (select d.client_kind from d order by d.work_date, d.id limit 1),
      'first_work_date', (select min(d.work_date) from d),
      'last_work_date', (select max(d.work_date) from d),
      'day_count', (select count(*) from d),
      'repeat_this_month', (select count(distinct r.streak_start) from public.seven_day_duties r, m
                             where r.guard_id = p_guard_id and r.status <> 'void' and r.missing_since is null and r.work_date >= m.first_day and r.work_date < (m.first_day + interval '1 month')::date),
      'days', (select jsonb_agg(
                 jsonb_build_object(
                   'id', d.id, 'work_date', d.work_date, 'detachment_id', d.detachment_id, 'client_kind', d.client_kind, 'shift', d.shift,
                   'day_number', d.day_number, 'status', d.status, 'version', d.version, 'pending_since', d.pending_since,
                   'overdue', (d.status in ('pending_sa', 'returned') and now() - d.pending_since > interval '48 hours'),
                   'rejected', (d.status = 'rejected'),
                   'missing_since', d.missing_since,
                   'current_submission', public.seven_day_submission_json(d.current_submission_id),
                   'current_decision', public.seven_day_decision_json(d.current_decision_id),
                   'links', (select coalesce(jsonb_agg(
                               jsonb_build_object(
                                 'id', l.id, 'submission_id', l.submission_id, 'decision_id', l.decision_id, 'work_date', l.work_date,
                                 'detachment_id_snapshot', l.detachment_id_snapshot, 'detachment_name_snapshot', l.detachment_name_snapshot,
                                 'client_kind_snapshot', l.client_kind_snapshot, 'day_number_snapshot', l.day_number_snapshot,
                                 'streak_start_snapshot', l.streak_start_snapshot, 'shift_snapshot', l.shift_snapshot,
                                 'linked_at', l.linked_at, 'superseded_at', l.superseded_at, 'superseded_reason', l.superseded_reason,
                                 'live', (l.superseded_at is null),
                                 'submission', public.seven_day_submission_json(l.submission_id),
                                 'decision', public.seven_day_decision_json(l.decision_id)) order by l.id), '[]'::jsonb)
                              from public.seven_day_duty_links l where l.duty_id = d.id)
                 ) order by d.work_date, d.id) from d)
    ) end
$fn$;
revoke all on function public.seven_day_group_json(uuid, date, text, boolean) from public, anon;
grant execute on function public.seven_day_group_json(uuid, date, text, boolean) to authenticated, service_role;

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
     or p_offset is null or p_offset < 0 or p_limit is null or p_limit not between 1 and 100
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
  )
  select jsonb_build_object(
           'groups', coalesce((select jsonb_agg(public.seven_day_group_json(pg.guard_id, pg.streak_start, p_client_kind, 'void' = any (v_statuses))
                                                order by pg.last_day desc, pg.guard_id, pg.streak_start) from pg), '[]'::jsonb),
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
                          'current_submission', public.seven_day_submission_json(a.current_submission_id),
                          'current_decision', public.seven_day_decision_json(a.current_decision_id))
                        order by a.expected_date, a.id)
                      from (select * from adv order by adv.expected_date, adv.id limit 200) a), '[]'::jsonb))
    into v_result;
  return v_result;
end;
$fn$;
revoke all on function public.seven_day_page(text, text[], uuid, uuid, uuid, text, boolean, int, int) from public, anon;
grant execute on function public.seven_day_page(text, text[], uuid, uuid, uuid, text, boolean, int, int) to authenticated, service_role;

-- 4. Non-Compliance lookup. keys = [{"guard_id": uuid, "work_date": "YYYY-MM-DD"}, ...] (at most 500, duplicates folded).
--    case = a readable, non-void duty row; inactive = the feature is not activated; pre_floor = no row and the day is before the floor; awaiting_sync = no row yet (reconcile will create it).
create or replace function public.seven_day_lookup(p_keys jsonb)
returns table (guard_id uuid, work_date date, duty_id uuid, status text, client_kind text, eligible text)
language plpgsql stable security invoker set search_path = ''
as $fn$
#variable_conflict use_column
declare
  v_active boolean;
  v_floor  date;
begin
  if p_keys is null or jsonb_typeof(p_keys) <> 'array' or jsonb_array_length(p_keys) > 500
     or exists (select 1 from jsonb_array_elements(p_keys) e
                 where jsonb_typeof(e) <> 'object' or (e ->> 'guard_id') is null or (e ->> 'work_date') is null) then
    raise exception 'Invalid input' using errcode = '22023';
  end if;
  select coalesce(s.active, false), s.floor into v_active, v_floor from public.seven_day_status() s;
  v_active := coalesce(v_active, false);
  begin
    return query
      with k as (select distinct (e ->> 'guard_id')::uuid as g, (e ->> 'work_date')::date as w from jsonb_array_elements(p_keys) e)
      select k.g, k.w, d.id, d.status, d.client_kind,
             case when not v_active then 'inactive'
                  when d.id is not null and d.status <> 'void' then 'case'
                  when v_floor is not null and k.w < v_floor then 'pre_floor'
                  else 'awaiting_sync' end
        from k
        left join public.seven_day_duties d on d.guard_id = k.g and d.work_date = k.w
       order by k.g, k.w;
  exception when invalid_text_representation or invalid_datetime_format or datetime_field_overflow then
    raise exception 'Invalid input' using errcode = '22023';
  end;
end;
$fn$;
revoke all on function public.seven_day_lookup(jsonb) from public, anon;
grant execute on function public.seven_day_lookup(jsonb) to authenticated, service_role;

-- 5. the group of one day (the ?case= deep link): every readable day of its streak, void ones too. P0002 when the day itself is not readable.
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
  return public.seven_day_group_json(v_guard, v_streak, null, true);
end;
$fn$;
revoke all on function public.seven_day_by_id(uuid) from public, anon;
grant execute on function public.seven_day_by_id(uuid) to authenticated, service_role;

-- 6. the tab badge. Admin tier: an approver (reports-sa view + edit) counts days for approval + advance requests for approval; any other admin counts 0.
--    Non-admin: an `sa` counts the pending_sa + returned days of their OWN sites (a coverage window never makes work for the coverer); anyone else counts 0.
--    p_client_kind null = both clients.
create or replace function public.seven_day_pending_count(p_client_kind text default null)
returns int
language plpgsql stable security invoker set search_path = ''
as $fn$
declare
  v_uid uuid := (select auth.uid());
  v_n   int := 0;
begin
  if p_client_kind is not null and p_client_kind not in ('mcdonalds', 'planet-sports') then
    raise exception 'Invalid input' using errcode = '22023';
  end if;
  if v_uid is null or not (select public.is_active_user()) then
    return 0;
  end if;
  if (select public.is_admin_tier()) then
    if not ((select public.can_view_reports_sa_section()) and coalesce((select public.can_edit_reports_sa_section()), false)) then
      return 0;
    end if;
    select (select count(*) from public.seven_day_duties d where d.status = 'for_approval' and (p_client_kind is null or d.client_kind = p_client_kind))
         + (select count(*) from public.seven_day_advance_requests q where q.status = 'for_approval' and (p_client_kind is null or q.client_kind = p_client_kind))
      into v_n;
    return v_n;
  end if;
  if not exists (select 1 from public.profiles p where p.id = v_uid and 'sa' = any (coalesce(p.roles, '{}'::text[]))) then
    return 0;
  end if;
  select count(*) into v_n from public.seven_day_duties d
   where d.status in ('pending_sa', 'returned') and (p_client_kind is null or d.client_kind = p_client_kind)
     and d.detachment_id = any ((select public.viewer_scope_detachment_ids())::uuid[]);
  return v_n;
end;
$fn$;
revoke all on function public.seven_day_pending_count(text) from public, anon;
grant execute on function public.seven_day_pending_count(text) to authenticated, service_role;

-- 7. activation (service_role only; PR B ships the call in an `apply-after-deploy` migration).
--    Already activated: returns the stored floor, changes nothing. No payroll periods at all (a clean replay): a NOTICE and null, nothing activated. Periods exist but none covers today
--    (PHT): raises P0002. Otherwise floor = the earliest start_date among every period covering today (that covers each batch's current period) and the switch is set once.
create or replace function public.seven_day_activate()
returns date
language plpgsql volatile security definer set search_path = ''
as $fn$
declare
  v_today date := (now() at time zone 'Asia/Manila')::date;
  v_c     record;
  v_floor date;
begin
  select c.activated_at, c.floor into v_c from public.seven_day_control c where c.id for update;
  if v_c.activated_at is not null then
    return v_c.floor;
  end if;
  if not exists (select 1 from public.payroll_periods) then
    raise notice '7th-day duty not activated: payroll_periods is empty (a clean replay)';
    return null;
  end if;
  select min(p.start_date) into v_floor from public.payroll_periods p where v_today between p.start_date and p.end_date;
  if v_floor is null then
    raise exception 'No payroll period covers today' using errcode = 'P0002';
  end if;
  update public.seven_day_control set activated_at = now(), floor = v_floor where id;
  return v_floor;
end;
$fn$;
revoke all on function public.seven_day_activate() from public, anon, authenticated;
grant execute on function public.seven_day_activate() to service_role;
