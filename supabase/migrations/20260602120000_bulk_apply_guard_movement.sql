-- PR-B2: atomic batch-movement RPCs for the employee masterlist bulk action.
-- bulk_apply_guard_movement: per guard, validate (legality / duplicate /
--   blocking-tag), insert an acknowledged guard_movement_reports row
--   (snapshotting prior state), flip employees.status. The guard_movement_audit
--   row-diff trigger + the employee_employment_episodes lifecycle trigger fire
--   automatically. Returns per-guard outcome incl. the episode it closed (for
--   offboarding undo repair).
-- bulk_undo_guard_movement: revert status from the row snapshot, repair the
--   one episode-residue case (offboarding), hard-delete the inserted rows.
-- SECURITY INVOKER: the caller (authenticated admin) must satisfy the INSERT
--   policy (submitted_by = auth.uid()), the employees UPDATE policy (admin), and
--   the episodes write policy (admin). Server action gates requireSectionEdit.

create or replace function public.bulk_apply_guard_movement(
  p_guard_ids       uuid[],
  p_movement_type   text,
  p_effective_date  date,
  p_reason          text,
  p_detachment_id   uuid,   -- target for assignment_order; ignored otherwise
  p_expected_return date    -- required for leave/discipline; null otherwise
)
returns table (
  o_guard_id          uuid,
  o_movement_id       uuid,
  o_applied           boolean,
  o_skip_reason       text,
  o_episode_closed_id uuid
)
language plpgsql
as $fn$
declare
  v_actor       uuid := auth.uid();
  v_terminal    text[] := array['resigned','dismissed','backout','awol_permanent','deceased'];
  v_leave_from  text[] := array['on_duty','issued_assignment_order','reserve','floating','quarantine','on_lockdown','no_transportation'];
  v_assignable  text[] := array['on_duty','for_interview','for_ojt','new_guard','reserve'];
  v_requires_end boolean := p_movement_type in
    ('suspended','under_investigation','on_vacation_leave','on_sick_leave','on_emergency_leave','on_training_leave','on_201_completion_leave');
  v_target      text := case when p_movement_type = 'assignment_order' then 'on_duty' else p_movement_type end;
  g       uuid;
  v_status text;
  v_det   uuid;
  v_legal boolean;
  v_dup   uuid;
  v_block boolean;
  v_eff_det uuid;
  v_epi   uuid;
  v_new   uuid;
begin
  if v_actor is null then raise exception 'not authenticated'; end if;

  if p_movement_type not in
    ('resigned','dismissed','backout','assignment_order','suspended','under_investigation',
     'on_vacation_leave','on_sick_leave','on_emergency_leave','on_training_leave','on_201_completion_leave')
  then raise exception 'movement type % not allowed for bulk apply', p_movement_type; end if;

  if coalesce(array_length(p_guard_ids, 1), 0) > 200 then
    raise exception 'too many guards (%) -- refine the filter to <= 200', array_length(p_guard_ids, 1);
  end if;
  if p_movement_type = 'assignment_order' and p_detachment_id is null then
    raise exception 'assignment_order requires a target detachment';
  end if;
  if v_requires_end and p_expected_return is null then
    raise exception 'this movement type requires an end date';
  end if;
  if p_expected_return is not null and p_expected_return < p_effective_date then
    raise exception 'end date must be on or after the effective date';
  end if;

  foreach g in array p_guard_ids loop
    select e.status, e.detachment_id into v_status, v_det
      from public.employees e where e.id = g for update;

    if not found then
      o_guard_id := g; o_movement_id := null; o_applied := false; o_skip_reason := 'not_found'; o_episode_closed_id := null;
      return next; continue;
    end if;

    if v_status = any(v_terminal) then
      o_guard_id := g; o_movement_id := null; o_applied := false; o_skip_reason := 'terminal'; o_episode_closed_id := null;
      return next; continue;
    end if;

    v_legal := case
      when p_movement_type = 'assignment_order' then v_status = any(v_assignable)
      when p_movement_type in ('on_vacation_leave','on_sick_leave','on_emergency_leave','on_training_leave','on_201_completion_leave')
        then v_status = any(v_leave_from)
      when p_movement_type in ('suspended','under_investigation') then v_status <> p_movement_type
      else true   -- offboarding: any non-terminal
    end;
    if not v_legal then
      o_guard_id := g; o_movement_id := null; o_applied := false; o_skip_reason := 'illegal:' || v_status; o_episode_closed_id := null;
      return next; continue;
    end if;

    if p_movement_type = 'assignment_order' then v_eff_det := p_detachment_id; else v_eff_det := v_det; end if;
    if v_eff_det is null then
      o_guard_id := g; o_movement_id := null; o_applied := false; o_skip_reason := 'no_detachment'; o_episode_closed_id := null;
      return next; continue;
    end if;

    select r.id into v_dup
      from public.guard_movement_reports r
     where r.guard_id = g and r.movement_type = p_movement_type
       and r.effective_date = p_effective_date and r.detachment_id = v_eff_det
       and r.duplicate_of is null
     order by r.created_at asc limit 1;
    if v_dup is not null then
      o_guard_id := g; o_movement_id := null; o_applied := false; o_skip_reason := 'duplicate'; o_episode_closed_id := null;
      return next; continue;
    end if;

    if p_movement_type = 'assignment_order' then
      select public.has_blocking_tag(g) into v_block;
      if v_block then
        o_guard_id := g; o_movement_id := null; o_applied := false; o_skip_reason := 'blocking_tag'; o_episode_closed_id := null;
        return next; continue;
      end if;
    end if;

    -- For offboarding, capture the open episode the status flip will CLOSE,
    -- so undo can reopen it (the lifecycle trigger would otherwise leave it
    -- closed + create a spurious new open episode).
    v_epi := null;
    if v_target = any(v_terminal) then
      select ep.id into v_epi from public.employee_employment_episodes ep
       where ep.employee_id = g and ep.exit_reason is null limit 1;
    end if;

    insert into public.guard_movement_reports (
      guard_id, movement_type, detachment_id, effective_date, expected_return,
      submitted_by, review_status, reviewer_id, reviewed_at, applied_to_status,
      prior_status, prior_detachment_id, reviewer_notes
    ) values (
      g, p_movement_type, v_eff_det, p_effective_date,
      case when v_requires_end then p_expected_return else null end,
      v_actor, 'acknowledged', v_actor, now(), true,
      v_status, v_det, p_reason
    ) returning id into v_new;

    if p_movement_type = 'assignment_order' then
      update public.employees set status = 'on_duty', detachment_id = p_detachment_id where id = g;
    else
      update public.employees set status = v_target where id = g;
    end if;

    o_guard_id := g; o_movement_id := v_new; o_applied := true; o_skip_reason := null; o_episode_closed_id := v_epi;
    return next;
  end loop;
end;
$fn$;

create or replace function public.bulk_undo_guard_movement(
  p_movement_ids uuid[],
  p_episode_ids  uuid[]   -- parallel to p_movement_ids; episode to reopen (offboarding) else null
)
returns integer
language plpgsql
as $fn$
declare
  v_actor uuid := auth.uid();
  i int;
  v_mid uuid;
  v_epi uuid;
  v_guard uuid;
  v_prior_status text;
  v_prior_det uuid;
  v_mtype text;
  v_count int := 0;
begin
  if v_actor is null then raise exception 'not authenticated'; end if;

  for i in 1 .. coalesce(array_length(p_movement_ids, 1), 0) loop
    v_mid := p_movement_ids[i];
    v_epi := p_episode_ids[i];

    select r.guard_id, r.prior_status, r.prior_detachment_id, r.movement_type
      into v_guard, v_prior_status, v_prior_det, v_mtype
      from public.guard_movement_reports r
     where r.id = v_mid and r.review_status = 'acknowledged' and r.applied_to_status = true
     for update;
    if not found then continue; end if;   -- already undone / not a bulk-applied row

    if v_prior_status is not null then
      if v_mtype = 'assignment_order' then
        update public.employees set status = v_prior_status, detachment_id = v_prior_det where id = v_guard;
      else
        update public.employees set status = v_prior_status where id = v_guard;
      end if;
    end if;

    -- Offboarding undo: the revert above made the lifecycle trigger INSERT a
    -- fresh open episode. Delete it and reopen the episode the apply closed,
    -- restoring the exact pre-apply episode state. (Leave/Discipline/AO leave
    -- v_epi null and skip this -- their transitions never touch episodes.)
    if v_epi is not null then
      delete from public.employee_employment_episodes
       where employee_id = v_guard and exit_reason is null;
      -- Restore the open-episode invariant: open episodes carry NULL
      -- detachment_id + position (the lifecycle close trigger had set them).
      update public.employee_employment_episodes
         set exit_reason = null, end_date = null, detachment_id = null, position = null
       where id = v_epi;
    end if;

    delete from public.guard_movement_reports where id = v_mid;
    v_count := v_count + 1;
  end loop;

  return v_count;
end;
$fn$;

grant execute on function public.bulk_apply_guard_movement(uuid[], text, date, text, uuid, date) to authenticated;
grant execute on function public.bulk_apply_guard_movement(uuid[], text, date, text, uuid, date) to service_role;
grant execute on function public.bulk_undo_guard_movement(uuid[], uuid[]) to authenticated;
grant execute on function public.bulk_undo_guard_movement(uuid[], uuid[]) to service_role;
