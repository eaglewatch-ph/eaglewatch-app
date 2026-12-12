-- 20270109100300's edit check (2) no longer counts a store edit on a status-only movement (#2685).
--
-- WHY. The "edited after it was applied" rule (A1) treated detachment_id and borrowed_to_detachment_id as edit-sensitive for EVERY movement type. For a
-- status-only type (any leave, suspension, exit: anything but assignment_order and on_duty_borrowed) the apply never moved the guard's store and the
-- revert restores status only (lib/movements/status-transitions.ts, appliedStateOf / planEmployeePatch), so the store field proves nothing there: correcting
-- the detachment of an acknowledged sick leave made every later undo skip the row as guard_moved for ever. lib/movements/status-transitions.ts
-- (classifyAppliedEvidence) now applies the same rule in TypeScript; this file keeps the bulk undo in parity.
--
-- WHAT CHANGES. Only public.bulk_undo_guard_movement_rows, and only its edit check (2): movement_type and guard_id stay edit-sensitive for every type;
-- detachment_id and borrowed_to_detachment_id count (in the post-apply update scan AND in the apply-time snapshot compare) only when the row's CURRENT
-- movement_type is assignment_order or on_duty_borrowed (a retype after apply is already "edited" through movement_type itself). Everything else is the
-- 20270109100300 statement byte for byte (checks (1) and (3), locks, return table, SECURITY INVOKER, SET search_path TO 'public' with no lock_timeout), and
-- the grants and the COMMENT are re-stated unchanged. The legacy wrapper bulk_undo_guard_movement is NOT touched. gm_commit_revert_checked
-- (20270109100250) is NOT touched either: its expected_movement compare is a race check that the row did not change since the app read it, not rule A1.
-- Proof: supabase/tests/bulk_undo_guard_movement.test.sql (a sick leave whose store was corrected after apply is undone; the edited assignment order of
-- case (c) is still skipped guard_moved) and lib/movements/__tests__/status-transitions.moved-on.test.ts.
--
-- LIVE ORDER. It only relaxes a check, so it may go live before or after the app (not marked apply-after-deploy). Needs 20270109100300 (the function it
-- replaces, which carries guard_moved) and 20270109100240 (applied_seq) to be live first.
--
-- PRE-CHECK on production before applying (dry run first inside begin; ... rollback;; never supabase db push): the live body must be the
-- 20270109100300 body:
--   select md5(prosrc) from pg_proc where oid = 'public.bulk_undo_guard_movement_rows(uuid[], uuid[], boolean, text)'::regprocedure;
--   -- must equal the md5 of the 20270109100300 function body (the text between its dollar-quote tags, leading and trailing newline included). A mismatch = STOP.
-- Verify the effect afterwards: exactly one bulk_undo_guard_movement_rows, prosecdef false, proconfig {search_path=public}, proacl exactly postgres +
-- authenticated + service_role, and its prosrc contains 'on_duty_borrowed' inside the edit check (2).
--
-- ROLLBACK (owner's go only): re-create the 20270109100300 statement of bulk_undo_guard_movement_rows.

CREATE OR REPLACE FUNCTION public.bulk_undo_guard_movement_rows(p_movement_ids uuid[], p_episode_ids uuid[], p_unassign_if_store_closed boolean DEFAULT false, p_licence_override_reason text DEFAULT NULL)
 RETURNS TABLE(o_movement_id uuid, o_undone boolean, o_skip_reason text, o_unassigned boolean, o_closed_store_id uuid, o_guard_id uuid)
 LANGUAGE plpgsql
 SET search_path TO 'public'
AS $function$
declare
  v_actor uuid := auth.uid();
  i int;
  v_mid uuid;
  v_epi uuid;
  v_guard uuid;
  v_prior_status text;
  v_prior_det uuid;
  v_mtype text;
  v_locked uuid[];
  v_stores uuid[];
  v_prev_lt text;
  v_cur_status text;
  v_cur_det uuid;
  v_conf jsonb;
  v_unassign boolean := coalesce(p_unassign_if_store_closed, false);
  v_lres text;
  v_fdet uuid;
  v_target text;
  v_adet uuid;
  v_bdet uuid;
  v_rev timestamptz;
  v_created timestamptz;
  v_applied_at timestamptz;
  v_seq bigint;
  v_moved boolean;
begin
  if v_actor is null then raise exception 'not authenticated'; end if;

  -- #1713: lock every guard this call can touch, in id order, BEFORE any movement row (the employee-then-movement order of every other writer).
  select array_agg(e.id order by e.id) into v_locked
    from (select e.id from public.employees e
           where e.id in (select r.guard_id from public.guard_movement_reports r where r.id = any(p_movement_ids))
           order by e.id for update) e;

  -- 3b-1: then the old stores the per-row check can lock, in id order (guard -> store -> movement, as every writer). The prior store of an
  -- assignment order is the one that would be restored; a guard who is permanently out and still names a store is the legacy arm of the check.
  -- Bounded to 5s for this one statement (restored right after): a store held by a termination in flight fails the whole call with 55P03.
  select array_agg(distinct s.det) into v_stores
    from (select r.prior_detachment_id as det
            from public.guard_movement_reports r
           where r.id = any(p_movement_ids) and r.movement_type = 'assignment_order' and r.review_status = 'acknowledged'
             and r.applied_to_status = true and r.prior_status is not null and r.prior_detachment_id is not null
          union
          select e.detachment_id
            from public.employees e
           where e.id in (select r.guard_id from public.guard_movement_reports r
                           where r.id = any(p_movement_ids) and r.review_status = 'acknowledged' and r.applied_to_status = true and r.prior_status is not null)
             and e.detachment_id is not null and public.is_permanent_out_status(e.status)) s;
  if cardinality(v_stores) > 0 then
    v_prev_lt := current_setting('lock_timeout');
    perform set_config('lock_timeout', '5s', true);
    perform 1 from public.detachments d where d.id = any(v_stores) order by d.id for share;
    perform set_config('lock_timeout', v_prev_lt, true);
  end if;

  for i in 1 .. coalesce(array_length(p_movement_ids, 1), 0) loop
    v_mid := p_movement_ids[i];
    v_epi := p_episode_ids[i];
    o_movement_id := v_mid; o_undone := false; o_skip_reason := null; o_unassigned := false; o_closed_store_id := null; o_guard_id := null;

    select r.guard_id, r.prior_status, r.prior_detachment_id, r.movement_type, r.detachment_id, r.borrowed_to_detachment_id, r.reviewed_at, r.created_at, r.applied_seq
      into v_guard, v_prior_status, v_prior_det, v_mtype, v_adet, v_bdet, v_rev, v_created, v_seq
      from public.guard_movement_reports r
     where r.id = v_mid and r.review_status = 'acknowledged' and r.applied_to_status = true
     for update;
    if not found then
      o_skip_reason := 'not_undoable';
      return next; continue;
    end if;
    o_guard_id := v_guard;   -- the movement row is deleted below, so the caller's audit trail needs the guard from here (R1-F2)

    -- A guard that was not locked above (edited between the read and this lock) is refused: never lock an employee after a movement.
    if v_guard is not null and v_guard <> all(coalesce(v_locked, '{}')) then
      raise exception using errcode = '55000', message = 'bulk undo: movement changed during the call, reload and try again';
    end if;

    -- #1752: skip a row whose guard has moved on. The guard is locked (above), so these reads are stable; nothing is written for a skipped row, and the
    -- check runs BEFORE the closed-store, licence, episode and delete steps. Three reasons, mirroring lib/movements/status-transitions.ts:
    --   (1) the guard no longer shows the state THIS movement left (appliedStateOf: status, plus the store for an assignment order / a loan);
    --   (2) the record was edited after it was applied (appliedStateEvidence 'edited': a post-apply update of movement_type / guard_id, or, ONLY for an
    --       assignment order / a loan, of detachment_id / borrowed_to_detachment_id, or an apply-time snapshot that differs from the row now in those
    --       fields; a status-only type never moved the store, so a store edit proves nothing there, #2685; only audit rows at or after the latest apply event count);
    --   (3) a newer live movement of the same guard exists (newerLiveMovement: applied, not cancelled / withdrawn, applied_seq higher when both carry it, else applied later; ties by created_at, id).
    if v_guard is not null then
      select e.status, e.detachment_id into v_cur_status, v_cur_det from public.employees e where e.id = v_guard;
      -- this movement's application time: its latest apply event on file, else reviewed_at, else created_at (R1-B3)
      select coalesce(max(au.changed_at), v_rev, v_created) into v_applied_at
        from public.guard_movement_audit au
       where au.movement_id = v_mid
         and ((au.op = 'insert' and au.new_row->>'applied_to_status' = 'true')
              or (au.op = 'update' and au.old_row->>'applied_to_status' is distinct from 'true' and au.new_row->>'applied_to_status' = 'true'));
      v_target := case v_mtype when 'request_back_to_duty' then null when 'assignment_order' then 'on_duty' when 'on_duty_borrowed' then 'borrowed' else v_mtype end;
      v_moved := (v_target is not null and v_cur_status is distinct from v_target)
              or (v_mtype = 'assignment_order' and v_cur_det is distinct from v_adet)
              or (v_mtype = 'on_duty_borrowed' and v_cur_det is distinct from coalesce(v_bdet, v_prior_det));
      if not v_moved then
        with a as (
          select au.op, au.changed_fields,
                 au.old_row->>'applied_to_status' as old_applied, au.new_row->>'applied_to_status' as new_applied,
                 au.new_row->>'movement_type' as n_type, au.new_row->>'detachment_id' as n_det, au.new_row->>'borrowed_to_detachment_id' as n_bor, au.new_row->>'guard_id' as n_guard,
                 row_number() over (order by au.changed_at, case au.op when 'insert' then 0 when 'update' then 1 else 2 end, au.id) as rn
            from public.guard_movement_audit au where au.movement_id = v_mid),
        k as (
          select max(a.rn) as rn from a
           where (a.op = 'insert' and a.new_applied = 'true') or (a.op = 'update' and a.old_applied is distinct from 'true' and a.new_applied = 'true'))
        select exists (select 1 from a, k where a.rn >= k.rn and a.op = 'update' and a.old_applied = 'true'
                          and (a.changed_fields && array['movement_type', 'guard_id']
                               or (v_mtype in ('assignment_order', 'on_duty_borrowed') and a.changed_fields && array['detachment_id', 'borrowed_to_detachment_id'])))
            or exists (select 1 from a, k where a.rn = k.rn
                          and (a.n_type is distinct from v_mtype
                               or (v_mtype in ('assignment_order', 'on_duty_borrowed') and (a.n_det is distinct from v_adet::text or a.n_bor is distinct from v_bdet::text))
                               or a.n_guard is distinct from v_guard::text))
          into v_moved;
      end if;
      if not v_moved then
        select exists (select 1 from public.guard_movement_reports o
                        where o.guard_id = v_guard and o.id <> v_mid and o.applied_to_status = true
                          and o.review_status not in ('cancelled', 'withdrawn')
                          and (case when o.applied_seq is not null and v_seq is not null then o.applied_seq > v_seq   -- R2-B2: both carry the apply order: it decides
                               else (coalesce((select max(au.changed_at) from public.guard_movement_audit au
                                          where au.movement_id = o.id
                                            and ((au.op = 'insert' and au.new_row->>'applied_to_status' = 'true')
                                                 or (au.op = 'update' and au.old_row->>'applied_to_status' is distinct from 'true' and au.new_row->>'applied_to_status' = 'true'))),
                                        o.reviewed_at, o.created_at) > v_applied_at
                               or (coalesce((select max(au.changed_at) from public.guard_movement_audit au
                                              where au.movement_id = o.id
                                                and ((au.op = 'insert' and au.new_row->>'applied_to_status' = 'true')
                                                     or (au.op = 'update' and au.old_row->>'applied_to_status' is distinct from 'true' and au.new_row->>'applied_to_status' = 'true'))),
                                            o.reviewed_at, o.created_at) = v_applied_at
                                   and (o.created_at > v_created or (o.created_at = v_created and o.id > v_mid)))) end))
          into v_moved;
      end if;
      if v_moved then
        o_skip_reason := 'guard_moved';
        return next; continue;
      end if;
    end if;

    -- Would restoring prior_status (and, for an assignment order, the prior store) NEWLY put the guard on a terminated store?
    v_conf := null;
    if v_prior_status is not null then
      select e.status, e.detachment_id into v_cur_status, v_cur_det from public.employees e where e.id = v_guard;
      v_conf := public.gm_closed_store_conflict(v_cur_status, v_cur_det, v_prior_status,
                                                case when v_mtype = 'assignment_order' then v_prior_det else v_cur_det end);
    end if;
    if v_conf is not null then
      o_closed_store_id := (v_conf->>'detachment_id')::uuid;
      if not v_unassign then
        -- nothing is changed for this row: no employee write, no episode repair, no movement delete
        o_skip_reason := 'store_closed';
        return next; continue;
      end if;
      o_unassigned := true;
    end if;

    -- expired-licence duty block: the restore is a reversal, proven from the provenance ledger only (never from the movement row). A blocked person
    -- with no provenance and no valid batch reason is skipped (nothing written for the row), never an error for the batch.
    if v_prior_status is not null then
      v_fdet := case when o_unassigned then null when v_mtype = 'assignment_order' then v_prior_det else v_cur_det end;
      v_lres := public.licence_grant_reversal(v_mid, null, v_guard, v_prior_status, v_fdet, p_licence_override_reason, 'bulk_undo_guard_movement_rows');
      if v_lres = 'refused' then
        o_unassigned := false;
        o_skip_reason := 'licence_blocked';
        return next; continue;
      end if;
    end if;

    if v_prior_status is not null then
      if o_unassigned then
        update public.employees set status = v_prior_status, detachment_id = null where id = v_guard;
      elsif v_mtype = 'assignment_order' then
        update public.employees set status = v_prior_status, detachment_id = v_prior_det where id = v_guard;
      else
        update public.employees set status = v_prior_status where id = v_guard;
      end if;
    end if;

    if v_epi is not null then
      delete from public.employee_employment_episodes
       where employee_id = v_guard and exit_reason is null;
      update public.employee_employment_episodes
         set exit_reason = null, end_date = null, detachment_id = null, position = null,
             exit_sub_reason = null, exit_movement_id = null
       where id = v_epi;
    end if;

    delete from public.guard_movement_reports where id = v_mid;
    o_undone := true;
    return next;
  end loop;
end;
$function$;

REVOKE ALL ON FUNCTION public.bulk_undo_guard_movement_rows(uuid[], uuid[], boolean, text) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.bulk_undo_guard_movement_rows(uuid[], uuid[], boolean, text) TO service_role, authenticated;
COMMENT ON FUNCTION public.bulk_undo_guard_movement_rows(uuid[], uuid[], boolean, text) IS $cmt$Bulk undo with a per-row answer (#1778, PR 3b-1): guards locked in id order first, then the old stores (bounded 5s share lock), then each movement. A row whose restore would newly put a guard on a terminated store is refused (o_skip_reason store_closed, nothing changed for it) unless p_unassign_if_store_closed, which restores the status with no store (o_unassigned). A row whose guard has moved on since the movement was applied, whose record was edited after it was applied, or that a newer live movement of the guard follows is skipped with o_skip_reason guard_moved (nothing changed for it; #1752). 55000 for a movement whose guard changed during the call (never 40001). SECURITY INVOKER.$cmt$;
