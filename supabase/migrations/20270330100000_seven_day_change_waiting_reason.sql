-- 7th-Day Duty: a reason that still waits for approval can be changed.
--
-- WHY: seven_day_submit took only days waiting for the Security Assistant (pending_sa) or returned to them. A wrong reason already sent could be corrected only by an approver returning it.
-- NOW: the locked re-check also admits `for_approval` days (a reopened day included: it waits for a decision like any other). As before: the same rights as filing, the version
-- check, the row locks in id order, the old link superseded `resubmitted` (with no decision) and a new submission. An approved or rejected day, or a stale version, is still P0409.
-- The version is compared with `is distinct from`: a versions array that does not start at 1 looks up NULL, which `<>` let past the check.
-- The event is `submitted` with from_status `for_approval`, NOT `resubmitted` (that notice says the reason was returned). Delivery only asks the approvers about days still waiting on the
-- event's own submission, so a change made before delivery sends one notice about the new reason and a change made after it sends a second one.
--
-- The body is that of section 6 of 20270221100100_seven_day_duty_rpcs.sql with two changes in the locked re-check: that status list widened, and that version comparison.
-- search_path and the grants are restated unchanged.
-- ROLLBACK: re-run section 6 of 20270221100100_seven_day_duty_rpcs.sql (the function with its revoke / grant lines).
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
