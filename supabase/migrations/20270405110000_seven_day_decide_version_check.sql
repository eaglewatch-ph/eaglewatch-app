-- 7th-Day Duty: a decision on an old version of a day is refused whatever the versions array looks like.
--
-- WHY: seven_day_decide compared the day's version with `<>`. A versions array that does not start at 1 looks up NULL, and `<>` against NULL is not true, so a decision
-- on a day that had changed since it was opened went through.
-- NOW: the version is compared with `is distinct from`, so a NULL lookup is P0409 ("Changed since opened"), as in seven_day_submit (20270330100000).
--
-- The body is that of section 7 of 20270221100100_seven_day_duty_rpcs.sql with that one comparison changed. security definer, search_path and the grants are restated unchanged.
-- ROLLBACK: re-run section 7 of 20270221100100_seven_day_duty_rpcs.sql (the function with its revoke / grant lines).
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
    if v_r.version is distinct from p_expected_versions[array_position(p_duty_ids, v_r.id)]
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
