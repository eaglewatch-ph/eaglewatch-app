-- 7th-Day Duty approval, PR A task 2: the write routines. Every write to the seven_day tables goes through these (SECURITY DEFINER, search_path = '', explicit grants).
--
--   seven_day_submit(duty_ids, expected_versions, preset, text)          an SA (or an admin on behalf) justifies days of ONE guard and streak
--   seven_day_decide(duty_ids, expected_versions, outcome, note)         an admin-tier approver approves / returns / rejects for_approval days, or REOPENS approved / rejected ones
--   seven_day_advance_submit(guard, latest_work_date, preset, text)      an advance request for the guard's expected day 7 (streak of 5 or 6)
--   seven_day_advance_resubmit(request, expected_version, preset, text)  a returned request goes back for approval
--   seven_day_advance_decide(request, expected_version, outcome, note)   approve / return / reject
--   private helpers (no session grant): seven_day_actor, seven_day_identity_conflict, seven_day_caller_can, seven_day_client_kind, seven_day_check_reason, seven_day_check_note
--
-- Rules shared by every routine (plan Part 3 task 2, amended by Part 5):
--   * the feature must be active (seven_day_status().active), else 42501; the caller must be an active user.
--   * input is null-safe: arrays non-null / same length / 1..100 / no null or duplicate ids; scalars non-null; preset in the set; reason 10..1000 characters after trim -> 22023.
--   * identity: seven_day_actor() resolves the caller's login to employees the way lib/employees/employee-for-user.ts does (the primary login wins, else a lone alias, else
--     AMBIGUOUS). An ambiguous login is refused on every write (42501). A non-admin submitter must resolve to an employee. A submission stores the login, the picked employee and the
--     SET of every employee row that login belongs to (linked_user_ids is not unique across employees).
--   * self-decision: a decision is refused (P0403) when the decider's login equals the submitter's login or any login of any employee in the submitter's stored set, or when
--     the decider's own employee set overlaps it. An admin login linked to no employee may decide (compared by login only). A reopen is also refused for the original decider.
--   * order of checks: P0002 (an id does not exist) -> 42501 (not allowed) -> 22023 (mixed guards or streaks) -> lock -> P0409 (stale version or state, or the caller lost access
--     meanwhile) -> P0403 (self-decision). Locks: duty rows `FOR UPDATE ... ORDER BY id` (no guard advisory lock); the advance request row first for the advance routines.
--   * seven_day_advance_submit judges the caller BEFORE it reads any streak state: 42501 up front when the caller can submit nowhere, then the streak row is read and a missing row, an
--     uncovered client or a detachment the caller may not submit for is the same constant 42501 'Not allowed'; only after that P0409 (stale latest date) and P0002 (streak not 5/6, too old).
--     So a caller without scope over a guard learns nothing about that guard's streak from the error code.
--   * results are rows (id, status, version); everything is atomic (a raise leaves nothing behind).
-- Messages are constants; nothing from the arguments is echoed.
--
-- ROLLBACK: drop function if exists public.seven_day_submit(uuid[], int[], text, text), public.seven_day_decide(uuid[], int[], text, text),
--   public.seven_day_advance_submit(uuid, date, text, text), public.seven_day_advance_resubmit(uuid, int, text, text), public.seven_day_advance_decide(uuid, int, text, text),
--   public.seven_day_actor(), public.seven_day_identity_conflict(uuid, uuid[]), public.seven_day_caller_can(text, uuid, date, text), public.seven_day_client_kind(uuid),
--   public.seven_day_check_reason(text, text), public.seven_day_check_note(text, boolean);

-- 1. the client of a detachment ('mcdonalds' / 'planet-sports'; null for any other client), as the Non-Compliance scope resolves it (clients.name)
create or replace function public.seven_day_client_kind(p_detachment_id uuid)
returns text
language sql stable security definer set search_path = ''
as $fn$
  select case c.name when 'McDonalds' then 'mcdonalds' when 'Planet Sports' then 'planet-sports' end
    from public.detachments d
    join public.clients c on c.id = d.client_id
   where d.id = p_detachment_id
$fn$;
revoke all on function public.seven_day_client_kind(uuid) from public, anon, authenticated, service_role;

-- 2. who is the caller: the login, the picked employee, every employee the login belongs to, and whether the pick is ambiguous
--    (primary user_id row wins; else a lone alias row; two or more primaries, or no primary and two or more aliases = ambiguous, never a guess)
create or replace function public.seven_day_actor()
returns table (login uuid, employee uuid, employee_set uuid[], ambiguous boolean)
language plpgsql stable security definer set search_path = ''
as $fn$
declare
  v_uid     uuid := auth.uid();
  v_primary uuid[];
  v_alias   uuid[];
begin
  if v_uid is null then
    return query select null::uuid, null::uuid, '{}'::uuid[], false;
    return;
  end if;
  select coalesce(array_agg(e.id order by e.id) filter (where e.user_id = v_uid), '{}'::uuid[]),
         coalesce(array_agg(e.id order by e.id) filter (where e.user_id is distinct from v_uid), '{}'::uuid[])
    into v_primary, v_alias
    from public.employees e
   where e.user_id = v_uid or v_uid = any (e.linked_user_ids);
  return query select v_uid,
                      case when cardinality(v_primary) = 1 then v_primary[1]
                           when cardinality(v_primary) = 0 and cardinality(v_alias) = 1 then v_alias[1] end,
                      v_primary || v_alias,
                      (cardinality(v_primary) > 1) or (cardinality(v_primary) = 0 and cardinality(v_alias) > 1);
end;
$fn$;
revoke all on function public.seven_day_actor() from public, anon, authenticated, service_role;

-- 3. is the caller the same person as a stored (login, employee set)?  Same login, or the caller belongs to any employee in the stored set.
create or replace function public.seven_day_identity_conflict(p_login uuid, p_set uuid[])
returns boolean
language plpgsql stable security definer set search_path = ''
as $fn$
declare
  v_uid uuid := auth.uid();
begin
  if v_uid is null or p_login is null then
    return true;   -- cannot prove a different person: refuse
  end if;
  if p_login = v_uid then
    return true;
  end if;
  return exists (select 1 from public.employees e
                  where e.id = any (coalesce(p_set, '{}'::uuid[]))
                    and (e.user_id = v_uid or v_uid = any (e.linked_user_ids)));
end;
$fn$;
revoke all on function public.seven_day_identity_conflict(uuid, uuid[]) from public, anon, authenticated, service_role;

-- 4. the authorization matrix for the caller. read / submit / decide on a day at (detachment, work date, client).
--    admin tier: judged ONLY here (their sa / supervisor roles and scope never add access): read needs the reports-sa view right; submit and decide also the edit right.
--    non-admin: decide never; submit = an `sa` whose current scope holds the detachment; read = scope, or a dated coverage window of that detachment covering the date.
create or replace function public.seven_day_caller_can(p_action text, p_detachment_id uuid, p_work_date date, p_client_kind text)
returns boolean
language plpgsql stable security definer set search_path = ''
as $fn$
declare
  v_uid uuid := auth.uid();
begin
  if v_uid is null or p_action is null or p_action not in ('read', 'submit', 'decide')
     or p_detachment_id is null or p_work_date is null
     or p_client_kind is null or p_client_kind not in ('mcdonalds', 'planet-sports') then
    return false;
  end if;
  if not (select public.is_active_user()) then
    return false;
  end if;
  if (select public.is_admin_tier()) then
    if not (select public.can_view_reports_sa_section()) then
      return false;
    end if;
    if p_action = 'read' then
      return true;
    end if;
    return coalesce((select public.can_edit_reports_sa_section()), false);
  end if;
  if p_action = 'decide' then
    return false;
  end if;
  if p_action = 'submit' then
    return exists (select 1 from public.profiles p where p.id = v_uid and 'sa' = any (coalesce(p.roles, '{}'::text[])))
       and p_detachment_id = any ((select public.viewer_scope_detachment_ids())::uuid[]);
  end if;
  return p_detachment_id = any ((select public.viewer_scope_detachment_ids())::uuid[])
      or exists (select 1
                   from unnest((select public.viewer_coverage_window_detachments())::uuid[],
                               (select public.viewer_coverage_window_froms())::date[],
                               (select public.viewer_coverage_window_untils())::date[]) as w(d, f, u)
                  where w.d = p_detachment_id and p_work_date between w.f and w.u);
end;
$fn$;
revoke all on function public.seven_day_caller_can(text, uuid, date, text) from public, anon, authenticated, service_role;

-- 5. input checks shared by the routines (22023, constant message)
create or replace function public.seven_day_check_reason(p_preset text, p_text text)
returns void
language plpgsql immutable set search_path = ''
as $fn$
begin
  if p_preset is null or p_text is null
     or p_preset not in ('no_reliever', 'reliever_awol', 'client_request', 'guard_request', 'emergency', 'other')
     or char_length(btrim(p_text)) not between 10 and 1000 then
    raise exception 'Invalid reason' using errcode = '22023';
  end if;
end;
$fn$;
revoke all on function public.seven_day_check_reason(text, text) from public, anon, authenticated, service_role;

create or replace function public.seven_day_check_note(p_note text, p_required boolean)
returns void
language plpgsql immutable set search_path = ''
as $fn$
begin
  if p_required and (p_note is null or char_length(btrim(p_note)) not between 10 and 1000) then
    raise exception 'Invalid note' using errcode = '22023';
  end if;
  if not p_required and p_note is not null and char_length(btrim(p_note)) > 1000 then
    raise exception 'Invalid note' using errcode = '22023';
  end if;
end;
$fn$;
revoke all on function public.seven_day_check_note(text, boolean) from public, anon, authenticated, service_role;

-- 6. seven_day_submit
create or replace function public.seven_day_submit(p_duty_ids uuid[], p_expected_versions int[], p_reason_preset text, p_reason_text text)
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
    if v_r.version <> p_expected_versions[array_position(p_duty_ids, v_r.id)]
       or v_r.status not in ('pending_sa', 'returned')
       or v_r.guard_id <> v_guard or v_r.streak_start <> v_streak
       or not public.seven_day_caller_can('submit', v_r.detachment_id, v_r.work_date, v_r.client_kind) then
      raise exception 'Changed since opened' using errcode = 'P0409';
    end if;
  end loop;
  if v_n <> cardinality(p_duty_ids) then
    raise exception 'Not found' using errcode = 'P0002';
  end if;

  insert into public.seven_day_submissions (reason_preset, reason_text, submitted_by_login, submitted_by_employee, submitted_by_employee_set, on_behalf)
  values (p_reason_preset, v_text, v_uid, v_actor.employee, v_actor.employee_set, v_admin)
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
revoke all on function public.seven_day_submit(uuid[], int[], text, text) from public, anon;
grant execute on function public.seven_day_submit(uuid[], int[], text, text) to authenticated, service_role;

-- 7. seven_day_decide: outcome approved | returned | rejected (days for_approval) or reopen (days approved / rejected back to for_approval)
create or replace function public.seven_day_decide(p_duty_ids uuid[], p_expected_versions int[], p_outcome text, p_note text)
returns table (id uuid, status text, version int)
language plpgsql volatile security definer set search_path = ''
as $fn$
#variable_conflict use_column
declare
  v_uid     uuid := auth.uid();
  v_actor   record;
  v_note    text := nullif(btrim(p_note), '');
  v_n       int;
  v_guard   uuid;
  v_streak  date;
  v_first   boolean := true;
  v_reopen  boolean;
  v_r       record;
  v_sub     record;
  v_dec     record;
  v_link    record;
  v_map     jsonb := '{}'::jsonb;
  v_did     uuid;
  v_new     text;
  v_cnt     int;
begin
  if v_uid is null or not (select public.is_active_user()) then
    raise exception 'Not allowed' using errcode = '42501';
  end if;
  if not coalesce((select s.active from public.seven_day_status() s), false) then
    raise exception '7th-day duty is not active yet' using errcode = '42501';
  end if;
  if p_duty_ids is null or p_expected_versions is null or p_outcome is null
     or p_outcome not in ('approved', 'returned', 'rejected', 'reopen')
     or array_ndims(p_duty_ids) is distinct from 1 or array_ndims(p_expected_versions) is distinct from 1
     or cardinality(p_duty_ids) not between 1 and 100
     or cardinality(p_duty_ids) <> cardinality(p_expected_versions)
     or array_position(p_duty_ids, null) is not null or array_position(p_expected_versions, null) is not null
     or (select count(distinct x) from unnest(p_duty_ids) x) <> cardinality(p_duty_ids) then
    raise exception 'Invalid input' using errcode = '22023';
  end if;
  perform public.seven_day_check_note(v_note, p_outcome <> 'approved');
  v_reopen := p_outcome = 'reopen';

  select a.* into v_actor from public.seven_day_actor() a;
  if v_actor.ambiguous then
    raise exception 'Not allowed' using errcode = '42501';
  end if;

  select count(*) into v_n from public.seven_day_duties d where d.id = any (p_duty_ids);
  if v_n <> cardinality(p_duty_ids) then
    raise exception 'Not found' using errcode = 'P0002';
  end if;
  for v_r in select d.* from public.seven_day_duties d where d.id = any (p_duty_ids) order by d.id loop
    if not public.seven_day_caller_can('decide', v_r.detachment_id, v_r.work_date, v_r.client_kind) then
      raise exception 'Not allowed' using errcode = '42501';
    end if;
    if v_first then
      v_guard := v_r.guard_id; v_streak := v_r.streak_start; v_first := false;
    elsif v_r.guard_id <> v_guard or v_r.streak_start <> v_streak then
      raise exception 'Invalid input' using errcode = '22023';
    end if;
  end loop;

  v_n := 0;
  for v_r in select d.* from public.seven_day_duties d where d.id = any (p_duty_ids) order by d.id for update loop
    v_n := v_n + 1;
    if v_r.version <> p_expected_versions[array_position(p_duty_ids, v_r.id)]
       or (not v_reopen and v_r.status <> 'for_approval')
       or (v_reopen and v_r.status not in ('approved', 'rejected'))
       or v_r.guard_id <> v_guard or v_r.streak_start <> v_streak
       or v_r.current_submission_id is null
       or not public.seven_day_caller_can('decide', v_r.detachment_id, v_r.work_date, v_r.client_kind) then
      raise exception 'Changed since opened' using errcode = 'P0409';
    end if;
    -- the decider is not the submitter (any login of the submitter's employees), and a reopen is not by the original decider either
    select s.submitted_by_login, s.submitted_by_employee_set into v_sub from public.seven_day_submissions s where s.id = v_r.current_submission_id;
    if public.seven_day_identity_conflict(v_sub.submitted_by_login, v_sub.submitted_by_employee_set) then
      raise exception 'You submitted this reason' using errcode = 'P0403';
    end if;
    if v_reopen then
      select c.decided_by_login, c.decided_by_employee_set into v_dec from public.seven_day_decisions c where c.id = v_r.current_decision_id;
      if not found or public.seven_day_identity_conflict(v_dec.decided_by_login, v_dec.decided_by_employee_set) then
        raise exception 'You decided this' using errcode = 'P0403';
      end if;
    end if;
  end loop;
  if v_n <> cardinality(p_duty_ids) then
    raise exception 'Not found' using errcode = 'P0002';
  end if;

  -- one decision per distinct current submission
  for v_r in select distinct d.current_submission_id as sid from public.seven_day_duties d where d.id = any (p_duty_ids) order by 1 loop
    insert into public.seven_day_decisions (submission_id, outcome, note, decided_by_login, decided_by_employee, decided_by_employee_set)
    values (v_r.sid, case when v_reopen then 'reopened' else p_outcome end, v_note, v_uid, v_actor.employee, v_actor.employee_set)
    returning seven_day_decisions.id into v_did;
    v_map := v_map || jsonb_build_object(v_r.sid::text, v_did::text);
  end loop;

  for v_r in select d.* from public.seven_day_duties d where d.id = any (p_duty_ids) order by d.id loop
    v_did := (v_map ->> v_r.current_submission_id::text)::uuid;
    if v_reopen then
      -- the old link keeps its decision and is superseded; a new link carries the same submission and the same evidence snapshot
      select l.* into v_link from public.seven_day_duty_links l
       where l.duty_id = v_r.id and l.superseded_at is null and l.submission_id = v_r.current_submission_id;
      if not found then
        raise exception 'Changed since opened' using errcode = 'P0409';
      end if;
      update public.seven_day_duty_links l set superseded_at = now(), superseded_reason = 'reopened' where l.id = v_link.id;
      insert into public.seven_day_duty_links
        (duty_id, submission_id, work_date, detachment_id_snapshot, detachment_name_snapshot, client_kind_snapshot, day_number_snapshot, streak_start_snapshot, shift_snapshot)
      values (v_link.duty_id, v_link.submission_id, v_link.work_date, v_link.detachment_id_snapshot, v_link.detachment_name_snapshot, v_link.client_kind_snapshot,
              v_link.day_number_snapshot, v_link.streak_start_snapshot, v_link.shift_snapshot);
      update public.seven_day_duties d
         set status = 'for_approval', current_decision_id = null, pending_since = null, version = d.version + 1, updated_at = now()
       where d.id = v_r.id;
      insert into public.seven_day_events (duty_id, event, from_status, to_status, submission_id, decision_id, actor_login, detachment_id)
      values (v_r.id, 'reopened', v_r.status, 'for_approval', v_r.current_submission_id, v_did, v_uid, v_r.detachment_id);
      v_new := 'for_approval';
    else
      update public.seven_day_duty_links l
         set decision_id = v_did
       where l.duty_id = v_r.id and l.superseded_at is null and l.submission_id = v_r.current_submission_id and l.decision_id is null;
      get diagnostics v_cnt = row_count;
      if v_cnt <> 1 then
        raise exception 'Changed since opened' using errcode = 'P0409';
      end if;
      v_new := p_outcome;
      update public.seven_day_duties d
         set status = v_new, current_decision_id = v_did,
             pending_since = case when v_new = 'returned' then now() end,
             version = d.version + 1, updated_at = now()
       where d.id = v_r.id;
      insert into public.seven_day_events (duty_id, event, from_status, to_status, submission_id, decision_id, actor_login, detachment_id)
      values (v_r.id, p_outcome, v_r.status, v_new, v_r.current_submission_id, v_did, v_uid, v_r.detachment_id);
    end if;
    id := v_r.id; status := v_new; version := v_r.version + 1;
    return next;
  end loop;
end;
$fn$;
revoke all on function public.seven_day_decide(uuid[], int[], text, text) from public, anon;
grant execute on function public.seven_day_decide(uuid[], int[], text, text) to authenticated, service_role;

-- 8. seven_day_advance_submit: re-derive the guard's CURRENT streak (the same source as get_current_duty_streaks). The view is unscoped, so the caller's right is judged first:
--    a caller who can submit nowhere is refused up front; a missing row, an uncovered client or an out-of-scope detachment is one identical 42501 'Not allowed' (never a streak-state code);
--    P0409 / P0002 are reachable only by a caller who may submit for the guard's detachment.
create or replace function public.seven_day_advance_submit(p_guard_id uuid, p_latest_work_date date, p_reason_preset text, p_reason_text text)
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

  insert into public.seven_day_submissions (reason_preset, reason_text, submitted_by_login, submitted_by_employee, submitted_by_employee_set, on_behalf, advance_request_id)
  values (p_reason_preset, v_text, v_uid, v_actor.employee, v_actor.employee_set, v_admin, v_req)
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
revoke all on function public.seven_day_advance_submit(uuid, date, text, text) from public, anon;
grant execute on function public.seven_day_advance_submit(uuid, date, text, text) to authenticated, service_role;

-- 9. seven_day_advance_resubmit: a RETURNED request goes back for approval with a new submission
create or replace function public.seven_day_advance_resubmit(p_request_id uuid, p_expected_version int, p_reason_preset text, p_reason_text text)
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

  insert into public.seven_day_submissions (reason_preset, reason_text, submitted_by_login, submitted_by_employee, submitted_by_employee_set, on_behalf, advance_request_id)
  values (p_reason_preset, v_text, v_uid, v_actor.employee, v_actor.employee_set, v_admin, v_r.id)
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
revoke all on function public.seven_day_advance_resubmit(uuid, int, text, text) from public, anon;
grant execute on function public.seven_day_advance_resubmit(uuid, int, text, text) to authenticated, service_role;

-- 10. seven_day_advance_decide: approve / return / reject a request that is for_approval. The request row is locked FIRST (materialization takes the same lock).
create or replace function public.seven_day_advance_decide(p_request_id uuid, p_expected_version int, p_outcome text, p_note text)
returns table (id uuid, status text, version int)
language plpgsql volatile security definer set search_path = ''
as $fn$
#variable_conflict use_column
declare
  v_uid     uuid := auth.uid();
  v_actor   record;
  v_note    text := nullif(btrim(p_note), '');
  v_r       record;
  v_sub     record;
  v_did     uuid;
begin
  if v_uid is null or not (select public.is_active_user()) then
    raise exception 'Not allowed' using errcode = '42501';
  end if;
  if not coalesce((select s.active from public.seven_day_status() s), false) then
    raise exception '7th-day duty is not active yet' using errcode = '42501';
  end if;
  if p_request_id is null or p_expected_version is null or p_outcome is null or p_outcome not in ('approved', 'returned', 'rejected') then
    raise exception 'Invalid input' using errcode = '22023';
  end if;
  perform public.seven_day_check_note(v_note, p_outcome <> 'approved');

  select a.* into v_actor from public.seven_day_actor() a;
  if v_actor.ambiguous then
    raise exception 'Not allowed' using errcode = '42501';
  end if;

  select r.* into v_r from public.seven_day_advance_requests r where r.id = p_request_id;
  if not found then
    raise exception 'Not found' using errcode = 'P0002';
  end if;
  if not public.seven_day_caller_can('decide', v_r.detachment_id, v_r.expected_date, v_r.client_kind) then
    raise exception 'Not allowed' using errcode = '42501';
  end if;

  select r.* into v_r from public.seven_day_advance_requests r where r.id = p_request_id for update;
  if v_r.version <> p_expected_version or v_r.status <> 'for_approval'
     or not public.seven_day_caller_can('decide', v_r.detachment_id, v_r.expected_date, v_r.client_kind) then
    raise exception 'Changed since opened' using errcode = 'P0409';
  end if;
  select s.submitted_by_login, s.submitted_by_employee_set into v_sub from public.seven_day_submissions s where s.id = v_r.current_submission_id;
  if public.seven_day_identity_conflict(v_sub.submitted_by_login, v_sub.submitted_by_employee_set) then
    raise exception 'You submitted this reason' using errcode = 'P0403';
  end if;

  insert into public.seven_day_decisions (submission_id, outcome, note, decided_by_login, decided_by_employee, decided_by_employee_set)
  values (v_r.current_submission_id, p_outcome, v_note, v_uid, v_actor.employee, v_actor.employee_set)
  returning seven_day_decisions.id into v_did;
  update public.seven_day_advance_requests r
     set status = p_outcome, current_decision_id = v_did, version = r.version + 1, updated_at = now()
   where r.id = v_r.id;
  insert into public.seven_day_events (advance_request_id, event, from_status, to_status, submission_id, decision_id, actor_login, detachment_id)
  values (v_r.id, p_outcome, 'for_approval', p_outcome, v_r.current_submission_id, v_did, v_uid, v_r.detachment_id);
  id := v_r.id; status := p_outcome; version := v_r.version + 1;
  return next;
end;
$fn$;
revoke all on function public.seven_day_advance_decide(uuid, int, text, text) from public, anon;
grant execute on function public.seven_day_advance_decide(uuid, int, text, text) to authenticated, service_role;
