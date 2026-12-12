-- 20270109100000_bulk_apply_duplicate_ignores_cancelled.sql
--
-- Bulk apply stops counting a cancelled / withdrawn filing as a duplicate (#1753).
--
-- WHY. public.bulk_apply_guard_movement skipped a guard as 'duplicate' when ANY earlier row of the same guard + type + date + store existed,
-- even one an admin had since cancelled or withdrawn, or the roster import's own auto-filed assignment order. The single filing path
-- (gm_file_movement step 5) and the app's own check (lib/movements/duplicate.ts) already ignore both, so a guard whose old leave was
-- cancelled could be filed one at a time but was silently skipped in a bulk apply: no live record, and the sheet said "duplicate".
--
-- WHAT CHANGES. Only the duplicate SELECT: it gains `review_status NOT IN ('cancelled', 'withdrawn')` and the system-filed-AO exclusion
-- (`NOT (submitted_by = system actor AND movement_type IN ('assignment_order', 'on_duty_borrowed'))`), the same predicate as gm_file_movement
-- step 5, and is ordered created_at, id (deterministic). The function is the 20261227100100 statement byte for byte except that SELECT: signature,
-- SECURITY INVOKER, SET search_path TO 'public' (no lock_timeout, as before), return table and ACL (authenticated + service_role) are unchanged.
-- Proof: supabase/tests/bulk_apply_guard_movement.test.sql (cancelled / withdrawn / system-filed match applied; a live match still 'duplicate') and
-- lib/movements/__tests__/duplicate-predicate-parity.test.ts (the predicate terms in the newest body of every duplicate check).
--
-- PRE-CHECK on production before applying (dry run first inside begin; ... rollback;; never supabase db push): the live body must be the
-- 20261227100100 body:
--   select md5(prosrc) from pg_proc where oid = 'public.bulk_apply_guard_movement(uuid[], text, date, text, uuid, date)'::regprocedure;
--   -- must equal 0e109b7616e52bc457d474de239c0b90 (live 2026-11-27). A mismatch = STOP.
-- DRY RUN: begin; <this file>; select o_applied, o_skip_reason from public.bulk_apply_guard_movement(...) on a synthetic guard; rollback;
-- Verify the effect afterwards: exactly one bulk_apply_guard_movement, prosecdef false, proconfig {search_path=public}, proacl exactly
-- postgres + authenticated + service_role, and the prosrc contains `review_status not in ('cancelled', 'withdrawn')`.
--
-- ROLLBACK (owner's go only): re-create the 20261227100100 statement: sed -n '782,958p' supabase/migrations/20261227100100_licence_posting_wired_paths.sql

CREATE OR REPLACE FUNCTION public.bulk_apply_guard_movement(p_guard_ids uuid[], p_movement_type text, p_effective_date date, p_reason text, p_detachment_id uuid, p_expected_return date)
 RETURNS TABLE(o_guard_id uuid, o_movement_id uuid, o_applied boolean, o_skip_reason text, o_episode_closed_id uuid)
 LANGUAGE plpgsql
 SET search_path TO 'public'
AS $function$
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
  v_locked uuid[];
  v_stores uuid[];
  v_prev_lt text;
  v_conf  jsonb;
  v_lstate text;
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

  -- X1: lock every guard of this call in employees.id order BEFORE any per-row work (the order bulk_undo_guard_movement uses; the loop below
  -- keeps the caller's array order for processing and results). A guard the caller cannot see (RLS) is simply not locked, as before.
  select array_agg(e.id order by e.id) into v_locked
    from (select e.id from public.employees e
           where e.id = any(p_guard_ids)
           order by e.id for update) e;

  -- 3b-1: then the store the per-row check can lock (an assignment order's target), in id order, so the lock order is guard -> store like every
  -- other writer. Bounded to 5s for this one statement (restored right after): a store held by a termination in flight fails the whole call with
  -- 55P03 (nothing applied) instead of queueing without limit.
  v_stores := case when p_movement_type = 'assignment_order' and p_detachment_id is not null and coalesce(array_length(p_guard_ids, 1), 0) > 0
                   then array[p_detachment_id] else '{}'::uuid[] end;
  if cardinality(v_stores) > 0 then
    v_prev_lt := current_setting('lock_timeout');
    perform set_config('lock_timeout', '5s', true);
    perform 1 from public.detachments d where d.id = any(v_stores) order by d.id for share;
    perform set_config('lock_timeout', v_prev_lt, true);
  end if;

  foreach g in array p_guard_ids loop
    select e.status, e.detachment_id into v_status, v_det
      from public.employees e where e.id = g for update;

    -- A guard that is visible now but was not locked above (it appeared between the pre-lock and this statement) is refused: no unlocked-order lock.
    if found and g <> all(coalesce(v_locked, '{}')) then
      raise exception using errcode = '55000', message = 'bulk apply: guard changed during the call, reload and try again';
    end if;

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
       and r.review_status not in ('cancelled', 'withdrawn')
       and not (r.submitted_by = '00000000-0000-0000-0000-0000000005a5'::uuid and r.movement_type in ('assignment_order', 'on_duty_borrowed'))
     order by r.created_at asc, r.id asc limit 1;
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

    -- expired-licence duty block: only a row that POSTS the guard is judged (a guard already on duty at the target store is a no-change, not skipped).
    -- A blocked person is skipped (nothing written), never an error for the batch; no bulk override. Report mode labels every posting.
    if p_movement_type = 'assignment_order' and public.licence_is_posting(v_status, v_det, 'on_duty', p_detachment_id, false) then
      select s.state into v_lstate from public.licence_posting_state(g, public.licence_posting_today()) s;
      if public.licence_posting_mode() = 'enforce' and v_lstate in ('expired', 'missing') then
        o_guard_id := g; o_movement_id := null; o_applied := false; o_skip_reason := 'licence_' || v_lstate; o_episode_closed_id := null;
        return next; continue;
      elsif public.licence_posting_mode() = 'report' then
        perform public.licence_grant_override(g, 'on_duty', p_detachment_id, null, 'bulk_apply_guard_movement');
      end if;
    end if;

    -- 3b-1: would this write NEWLY put the guard on a terminated store? Then nothing is written for this row (no movement, no employee update).
    v_conf := public.gm_closed_store_conflict(v_status, v_det, v_target, v_eff_det);
    if v_conf is not null then
      o_guard_id := g; o_movement_id := null; o_applied := false; o_skip_reason := 'store_closed'; o_episode_closed_id := null;
      return next; continue;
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

    perform public.licence_note_applied_op(v_new, null, g);   -- provenance ledger (exits included): which operation made the change
    if p_movement_type = 'assignment_order' then
      update public.employees set status = 'on_duty', detachment_id = p_detachment_id where id = g;
    else
      update public.employees set status = v_target where id = g;
    end if;

    o_guard_id := g; o_movement_id := v_new; o_applied := true; o_skip_reason := null; o_episode_closed_id := v_epi;
    return next;
  end loop;
end;
$function$;

REVOKE ALL ON FUNCTION public.bulk_apply_guard_movement(uuid[],text,date,text,uuid,date) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.bulk_apply_guard_movement(uuid[],text,date,text,uuid,date) TO authenticated, service_role;
