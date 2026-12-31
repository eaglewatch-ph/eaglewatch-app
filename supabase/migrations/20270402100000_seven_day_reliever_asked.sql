-- 7th-Day Duty (#638): "No reliever available" also records whether a reliever was asked for.
--
-- WHY: the reason said nobody could relieve the guard, not whether anyone was asked. The form now asks Yes / No after that reason, and the monthly summary counts the answers.
-- NOW: seven_day_submissions.reliever_asked (null = not asked in the form, which is every older row; never read it as No). Only a no_reliever row may hold an answer.
--   seven_day_submit / seven_day_advance_submit / seven_day_advance_resubmit take it as a new LAST parameter, p_reliever_asked. An answer with another reason is 22023.
--   NO answer with no_reliever is still accepted: a page opened before the app update sends none.
--   seven_day_submissions_json returns it.
-- A new parameter is a new overload, so each old signature is dropped first (inside DO, so it can be auto-applied) and the grants are restated on the new one.
--
-- The three write bodies are those of 20270330100000 (submit) and 20270221100100 (the two advance ones) with only those changes.
-- ORDER: apply BEFORE the app code that goes with this file; the old app works with these functions (it leaves the new parameter out).
-- ROLLBACK (the app first): drop the three new signatures, re-run 20270330100000 and sections 8 and 9 (the two advance functions) of 20270221100100 with their revoke / grant
-- lines, restore seven_day_submissions_json from 20270318100000, then drop the column (the answers given are lost).

alter table public.seven_day_submissions
  add column reliever_asked boolean,
  add constraint seven_day_submissions_reliever_asked_check check (reliever_asked is null or reason_preset = 'no_reliever');
comment on column public.seven_day_submissions.reliever_asked is
  'Did you ask for a reliever? Only for reason_preset no_reliever. Null = not asked in the form, never to be read as No.';

do $drop$
begin
  drop function if exists public.seven_day_submit(uuid[], int[], text, text);
  drop function if exists public.seven_day_advance_submit(uuid, date, text, text);
  drop function if exists public.seven_day_advance_resubmit(uuid, int, text, text);
end
$drop$;

-- the database accepts no answer (null) with no_reliever: an already-open old page must still be able to send its reason
create or replace function public.seven_day_submit(p_duty_ids uuid[], p_expected_versions int[], p_reason_preset text, p_reason_text text, p_reliever_asked boolean default null)
returns table (id uuid, status text, version int)
language plpgsql volatile security definer set search_path = ''
as $fn$
#variable_conflict use_column
declare
  v_uid     uuid := auth.uid();
  v_actor   record;
  v_admin   boolean;
  v_text    text := btrim(p_reason_text);
  v_n       int;
  v_guard   uuid;
  v_streak  date;
  v_first   boolean := true;
  v_r       record;
  v_sub     uuid;
begin
  if v_uid is null or not (select public.is_active_user()) then
    raise exception 'Not allowed' using errcode = '42501';
  end if;
  if not coalesce((select s.active from public.seven_day_status() s), false) then
    raise exception '7th-day duty is not active yet' using errcode = '42501';
  end if;
  if p_duty_ids is null or p_expected_versions is null or p_reason_preset is null or p_reason_text is null
     or array_ndims(p_duty_ids) is distinct from 1 or array_ndims(p_expected_versions) is distinct from 1
     or cardinality(p_duty_ids) not between 1 and 100
     or cardinality(p_duty_ids) <> cardinality(p_expected_versions)
     or array_position(p_duty_ids, null) is not null or array_position(p_expected_versions, null) is not null
     or (select count(distinct x) from unnest(p_duty_ids) x) <> cardinality(p_duty_ids) then
    raise exception 'Invalid input' using errcode = '22023';
  end if;
  perform public.seven_day_check_reason(p_reason_preset, v_text);
  if p_reliever_asked is not null and p_reason_preset <> 'no_reliever' then
    raise exception 'Invalid reason' using errcode = '22023';
  end if;

  select a.* into v_actor from public.seven_day_actor() a;
  v_admin := (select public.is_admin_tier());
  if v_actor.ambiguous or (not v_admin and v_actor.employee is null) then
    raise exception 'Not allowed' using errcode = '42501';
  end if;

  -- unlocked read: every id exists (P0002), the caller may submit each (42501), one guard and streak (22023)
  select count(*) into v_n from public.seven_day_duties d where d.id = any (p_duty_ids);
  if v_n <> cardinality(p_duty_ids) then
    raise exception 'Not found' using errcode = 'P0002';
  end if;
  for v_r in select d.* from public.seven_day_duties d where d.id = any (p_duty_ids) order by d.id loop
    if not public.seven_day_caller_can('submit', v_r.detachment_id, v_r.work_date, v_r.client_kind) then
      raise exception 'Not allowed' using errcode = '42501';
    end if;
    if v_first then
      v_guard := v_r.guard_id; v_streak := v_r.streak_start; v_first := false;
    elsif v_r.guard_id <> v_guard or v_r.streak_start <> v_streak then
      raise exception 'Invalid input' using errcode = '22023';
    end if;
  end loop;

  -- lock the day rows in id order and re-check everything on the locked rows
  v_n := 0;
  for v_r in select d.* from public.seven_day_duties d where d.id = any (p_duty_ids) order by d.id for update loop
    v_n := v_n + 1;
    if v_r.version is distinct from p_expected_versions[array_position(p_duty_ids, v_r.id)]
       or v_r.status not in ('pending_sa', 'returned', 'for_approval')
       or v_r.guard_id <> v_guard or v_r.streak_start <> v_streak
       or not public.seven_day_caller_can('submit', v_r.detachment_id, v_r.work_date, v_r.client_kind) then
      raise exception 'Changed since opened' using errcode = 'P0409';
    end if;
  end loop;
  if v_n <> cardinality(p_duty_ids) then
    raise exception 'Not found' using errcode = 'P0002';
  end if;

  insert into public.seven_day_submissions (reason_preset, reason_text, submitted_by_login, submitted_by_employee, submitted_by_employee_set, on_behalf, reliever_asked)
  values (p_reason_preset, v_text, v_uid, v_actor.employee, v_actor.employee_set, v_admin, p_reliever_asked)
  returning seven_day_submissions.id into v_sub;

  for v_r in select d.* from public.seven_day_duties d where d.id = any (p_duty_ids) order by d.id loop
    update public.seven_day_duty_links l
       set superseded_at = now(), superseded_reason = 'resubmitted'
     where l.duty_id = v_r.id and l.superseded_at is null;
    insert into public.seven_day_duty_links
      (duty_id, submission_id, work_date, detachment_id_snapshot, detachment_name_snapshot, client_kind_snapshot, day_number_snapshot, streak_start_snapshot, shift_snapshot)
    values
      (v_r.id, v_sub, v_r.work_date, v_r.detachment_id,
       coalesce((select dt.name from public.detachments dt where dt.id = v_r.detachment_id), '(removed site)'),
       v_r.client_kind, v_r.day_number, v_r.streak_start, v_r.shift);
    update public.seven_day_duties d
       set status = 'for_approval', current_submission_id = v_sub, current_decision_id = null,
           pending_since = null, version = d.version + 1, updated_at = now()
     where d.id = v_r.id;
    insert into public.seven_day_events (duty_id, event, from_status, to_status, submission_id, actor_login, detachment_id)
    values (v_r.id, case when v_r.status = 'returned' then 'resubmitted' else 'submitted' end, v_r.status, 'for_approval', v_sub, v_uid, v_r.detachment_id);
    id := v_r.id; status := 'for_approval'; version := v_r.version + 1;
    return next;
  end loop;
end;
$fn$;
revoke all on function public.seven_day_submit(uuid[], int[], text, text, boolean) from public, anon;
grant execute on function public.seven_day_submit(uuid[], int[], text, text, boolean) to authenticated, service_role;

create or replace function public.seven_day_advance_submit(p_guard_id uuid, p_latest_work_date date, p_reason_preset text, p_reason_text text, p_reliever_asked boolean default null)
returns table (id uuid, status text, version int, expected_date date)
language plpgsql volatile security definer set search_path = ''
as $fn$
#variable_conflict use_column
declare
  v_uid     uuid := auth.uid();
  v_actor   record;
  v_admin   boolean;
  v_text    text := btrim(p_reason_text);
  v_s       record;
  v_client  text;
  v_have    boolean;
  v_today   date := (now() at time zone 'Asia/Manila')::date;
  v_exp     date;
  v_start   date;
  v_sub     uuid;
  v_req     uuid := gen_random_uuid();
begin
  if v_uid is null or not (select public.is_active_user()) then
    raise exception 'Not allowed' using errcode = '42501';
  end if;
  if not coalesce((select s.active from public.seven_day_status() s), false) then
    raise exception '7th-day duty is not active yet' using errcode = '42501';
  end if;
  if p_guard_id is null or p_latest_work_date is null then
    raise exception 'Invalid input' using errcode = '22023';
  end if;
  perform public.seven_day_check_reason(p_reason_preset, v_text);
  if p_reliever_asked is not null and p_reason_preset <> 'no_reliever' then
    raise exception 'Invalid reason' using errcode = '22023';
  end if;

  select a.* into v_actor from public.seven_day_actor() a;
  v_admin := (select public.is_admin_tier());
  if v_actor.ambiguous or (not v_admin and v_actor.employee is null) then
    raise exception 'Not allowed' using errcode = '42501';
  end if;

  -- may the caller submit anywhere at all? (the same rule as seven_day_caller_can('submit'): an admin by the reports-sa view + edit right, anyone else an `sa` with a current scope)
  if v_admin then
    if not ((select public.can_view_reports_sa_section()) and coalesce((select public.can_edit_reports_sa_section()), false)) then
      raise exception 'Not allowed' using errcode = '42501';
    end if;
  elsif not (exists (select 1 from public.profiles p where p.id = v_uid and 'sa' = any (coalesce(p.roles, '{}'::text[])))
             and cardinality(coalesce((select public.viewer_scope_detachment_ids())::uuid[], '{}'::uuid[])) > 0) then
    raise exception 'Not allowed' using errcode = '42501';
  end if;

  select c.* into v_s from public.v_dtr_duty_streak_current c where c.guard_id = p_guard_id;
  v_have := found;
  if v_have then
    v_client := public.seven_day_client_kind(v_s.detachment_id);
  end if;
  if not v_have or v_client is null
     or not public.seven_day_caller_can('submit', v_s.detachment_id, v_s.latest_work_date, v_client) then
    raise exception 'Not allowed' using errcode = '42501';
  end if;
  if v_s.latest_work_date <> p_latest_work_date then
    raise exception 'Changed since opened' using errcode = 'P0409';
  end if;
  if v_s.latest_work_date < v_today - 1 or v_s.current_duty_streak not in (5, 6) then
    raise exception 'Not found' using errcode = 'P0002';
  end if;

  v_exp := v_s.latest_work_date + (7 - v_s.current_duty_streak::int);
  v_start := v_s.latest_work_date - (v_s.current_duty_streak::int - 1);

  insert into public.seven_day_submissions (reason_preset, reason_text, submitted_by_login, submitted_by_employee, submitted_by_employee_set, on_behalf, advance_request_id, reliever_asked)
  values (p_reason_preset, v_text, v_uid, v_actor.employee, v_actor.employee_set, v_admin, v_req, p_reliever_asked)
  returning seven_day_submissions.id into v_sub;
  begin
    insert into public.seven_day_advance_requests (id, guard_id, expected_date, expected_streak_start, detachment_id, client_kind, status, current_submission_id)
    values (v_req, p_guard_id, v_exp, v_start, v_s.detachment_id, v_client, 'for_approval', v_sub);
  exception when unique_violation then
    raise exception 'Changed since opened' using errcode = 'P0409';
  end;
  insert into public.seven_day_events (advance_request_id, event, to_status, submission_id, actor_login, detachment_id)
  values (v_req, 'advance_submitted', 'for_approval', v_sub, v_uid, v_s.detachment_id);
  id := v_req; status := 'for_approval'; version := 1; expected_date := v_exp;
  return next;
end;
$fn$;
revoke all on function public.seven_day_advance_submit(uuid, date, text, text, boolean) from public, anon;
grant execute on function public.seven_day_advance_submit(uuid, date, text, text, boolean) to authenticated, service_role;

create or replace function public.seven_day_advance_resubmit(p_request_id uuid, p_expected_version int, p_reason_preset text, p_reason_text text, p_reliever_asked boolean default null)
returns table (id uuid, status text, version int)
language plpgsql volatile security definer set search_path = ''
as $fn$
#variable_conflict use_column
declare
  v_uid     uuid := auth.uid();
  v_actor   record;
  v_admin   boolean;
  v_text    text := btrim(p_reason_text);
  v_r       record;
  v_sub     uuid;
begin
  if v_uid is null or not (select public.is_active_user()) then
    raise exception 'Not allowed' using errcode = '42501';
  end if;
  if not coalesce((select s.active from public.seven_day_status() s), false) then
    raise exception '7th-day duty is not active yet' using errcode = '42501';
  end if;
  if p_request_id is null or p_expected_version is null then
    raise exception 'Invalid input' using errcode = '22023';
  end if;
  perform public.seven_day_check_reason(p_reason_preset, v_text);
  if p_reliever_asked is not null and p_reason_preset <> 'no_reliever' then
    raise exception 'Invalid reason' using errcode = '22023';
  end if;

  select a.* into v_actor from public.seven_day_actor() a;
  v_admin := (select public.is_admin_tier());
  if v_actor.ambiguous or (not v_admin and v_actor.employee is null) then
    raise exception 'Not allowed' using errcode = '42501';
  end if;

  select r.* into v_r from public.seven_day_advance_requests r where r.id = p_request_id;
  if not found then
    raise exception 'Not found' using errcode = 'P0002';
  end if;
  if not public.seven_day_caller_can('submit', v_r.detachment_id, v_r.expected_date, v_r.client_kind) then
    raise exception 'Not allowed' using errcode = '42501';
  end if;

  select r.* into v_r from public.seven_day_advance_requests r where r.id = p_request_id for update;
  if v_r.version <> p_expected_version or v_r.status <> 'returned'
     or not public.seven_day_caller_can('submit', v_r.detachment_id, v_r.expected_date, v_r.client_kind) then
    raise exception 'Changed since opened' using errcode = 'P0409';
  end if;

  insert into public.seven_day_submissions (reason_preset, reason_text, submitted_by_login, submitted_by_employee, submitted_by_employee_set, on_behalf, advance_request_id, reliever_asked)
  values (p_reason_preset, v_text, v_uid, v_actor.employee, v_actor.employee_set, v_admin, v_r.id, p_reliever_asked)
  returning seven_day_submissions.id into v_sub;
  update public.seven_day_advance_requests r
     set status = 'for_approval', current_submission_id = v_sub, current_decision_id = null, version = r.version + 1, updated_at = now()
   where r.id = v_r.id;
  insert into public.seven_day_events (advance_request_id, event, from_status, to_status, submission_id, actor_login, detachment_id)
  values (v_r.id, 'advance_resubmitted', 'returned', 'for_approval', v_sub, v_uid, v_r.detachment_id);
  id := v_r.id; status := 'for_approval'; version := v_r.version + 1;
  return next;
end;
$fn$;
revoke all on function public.seven_day_advance_resubmit(uuid, int, text, text, boolean) from public, anon;
grant execute on function public.seven_day_advance_resubmit(uuid, int, text, text, boolean) to authenticated, service_role;

create or replace function public.seven_day_submissions_json(p_ids uuid[])
returns table (id uuid, submission_json jsonb)
language sql stable security invoker set search_path = ''
as $fn$
  select s.id, jsonb_build_object('id', s.id, 'reason_preset', s.reason_preset, 'reason_text', s.reason_text, 'reliever_asked', s.reliever_asked, 'submitted_by_login', s.submitted_by_login,
                                  'submitted_by_employee', s.submitted_by_employee, 'on_behalf', s.on_behalf, 'created_at', s.created_at,
                                  'viewer_is_submitter', public.seven_day_viewer_is(s.submitted_by_login, s.submitted_by_employee_set))
    from public.seven_day_submissions s where s.id = any (p_ids)
$fn$;
revoke all on function public.seven_day_submissions_json(uuid[]) from public, anon;
grant execute on function public.seven_day_submissions_json(uuid[]) to authenticated, service_role;
