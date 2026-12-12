-- Closed-store checks on the bulk writers, a per-row bulk undo API, and one-transaction movement cleanup for Guard Request cancel / undo-approval
-- (issue #1778; PR 3b-1, parts SQL-A: tasks B4, B5, X1). Plan: docs/superpowers/plans/2026-11-11-revert-closed-store-guard.md, "Rev 4 addendum" and its
-- "Codex plan pass on rev 4 ... resolution" (that block overrides the older sections). Baseline: .verify/3b1-baseline.md (every function replaced here is
-- logic-identical to prod; each body below is built from the repo's NEWEST definition named per change).
--
-- ORDER: after 3a (20261111210000, the helper gm_closed_store_conflict and gm_revert_request_restoring_guard) and after 4b E (20261118120400, the bodies
-- restated here). A migration number below E would replay these bodies first and then overwrite them with the older ones.
--
-- (1) B4  public.bulk_apply_guard_movement(uuid[], text, date, text, uuid, date) RETURNS TABLE(o_guard_id, o_movement_id, o_applied, o_skip_reason,
--     o_episode_closed_id). Predecessor: 20261118120400 change (c) (4b E). That body VERBATIM, plus:
--       a. after E's id-ordered guard pre-lock and before the loop, an id-ordered pre-lock (SELECT ... ORDER BY d.id FOR SHARE) of the stores the helper
--          could lock: for an assignment order the target store p_detachment_id (a leave, discipline or offboarding keeps the guard's own store, and the
--          helper never asks about an unchanged store of a not-permanently-out guard, so those take no store lock at all). The pre-lock is BOUNDED
--          (resolution P2-6): the caller's lock timeout is saved, set to 5s for the statement with set_config(..., is_local => true) and restored right
--          after. There is NO function-level SET (so 4b E's "no function-level lock timeout" assertions on the rest of the body stay true, and a new
--          SQLSTATE can only come from the one statement): a store held past 5 s raises 55P03 out of the call, which rolls the WHOLE batch back (nothing
--          applied); the four TypeScript callers show their existing fixed "busy, try again" text.
--       b. per row, after the duplicate and blocking-tag checks and before the movement INSERT: gm_closed_store_conflict(status, store, target status,
--          effective store). A hit answers o_skip_reason = 'store_closed' (movement NULL, episode NULL), with NO movement and NO employee write (the
--          episode lookup runs after the check). Duplicate and blocking_tag keep their precedence. The helper finds the pre-lock already held.
--     Lock order: guard rows (id order) -> store rows (id order) -> per-row guard lock (already held) -> movement INSERT, the order of every writer
--     (guard, then store, then movement) and of set_detachment_status (store rows ORDER BY id), so no loop-order deadlock with a multi-store termination.
--     Header SETs carried exactly (h33): SECURITY INVOKER, SET search_path TO 'public' only. ACL re-asserted (h28): REVOKE ALL FROM PUBLIC, anon;
--     GRANT EXECUTE TO authenticated, service_role.
--
-- (2) B5  NEW public.bulk_undo_guard_movement_rows(p_movement_ids uuid[], p_episode_ids uuid[], p_unassign_if_store_closed boolean DEFAULT false)
--     RETURNS TABLE(o_movement_id uuid, o_undone boolean, o_skip_reason text, o_unassigned boolean, o_closed_store_id uuid, o_guard_id uuid).
--     Predecessor: 20261118120400 change (a). That body VERBATIM, i.e. the employees pre-lock in id order BEFORE any movement row, the movement lock
--     with its original predicate, the 55000 refusal ('bulk undo: movement changed during the call, reload and try again', byte for byte, never 40001),
--     the given-order loop and the episode pairing by index, plus:
--       a. the same bounded id-ordered store pre-lock as (1a), over the old stores the helper could lock: the prior_detachment_id of the call's
--          acknowledged, applied assignment orders, and the current store of a guard who is permanently out (the legacy arm of the helper);
--       b. per row: the helper with (guard's current status, current store, prior_status, prior_detachment_id for an assignment order else the current
--          store). A hit WITHOUT the flag: NO employee change, NO episode repair, NO movement delete; the row is answered o_undone = false,
--          o_skip_reason = 'store_closed', o_closed_store_id = the closed store. A hit WITH p_unassign_if_store_closed ("Undo without a store"): the guard
--          gets prior_status and NO store (detachment_id NULL), the episode repair and the movement delete proceed, o_unassigned = true. The flag changes
--          nothing when there is no hit. A movement that is missing, not acknowledged or not applied answers o_skip_reason = 'not_undoable' (E skipped it silently).
--     Result rows follow the call's array order (a row per movement id); o_guard_id is the movement's guard (NULL for a movement that was not found: the
--     deleted movement row can no longer name it, R1-F2). The audit metadata `store_closed_unassigned` is recorded by the TypeScript
--     caller from o_unassigned / o_closed_store_id / o_guard_id (this function is SECURITY INVOKER and cannot write audit_log); the movement delete is also
--     trailed in guard_movement_audit by its existing trigger. SECURITY INVOKER, SET search_path TO 'public' only, no function-level lock timeout.
--     ACL: REVOKE ALL FROM PUBLIC, anon; GRANT EXECUTE TO authenticated, service_role (explicit, h28).
--
-- (3) B5  public.bulk_undo_guard_movement(uuid[], uuid[]) RETURNS integer is kept with the SAME signature, SET and ACL but re-implemented as a WRAPPER
--     over (2) with the flag hard-wired to false, so an old caller (the migration-first interval) or a crafted call is guarded too. Legacy contract
--     (Codex R2 P2): it never reports a closed-store skip as success. If ANY row comes back 'store_closed' it raises P0001 ('bulk_undo_guard_movement: N
--     undo(s) refused because the old store has closed; update the app or undo them one at a time'), which rolls the whole legacy call back (nothing
--     undone). All other skips keep today's silent behaviour; the return is the count of undone rows. The four app callers move to the rows API.
--
-- (4) X1  public.gm_revert_request_restoring_guard(...) (3a, 20261111210000 section 5b). That body VERBATIM, plus, INSIDE its nested block after the
--     request's guarded UPDATE and its audit row and only when the guard restore answered 'restored': the request's materialized movement is DELETED and
--     materialized_movement_id is cleared (the FK is also ON DELETE SET NULL; the explicit UPDATE keeps the clear independent of it). So cancel /
--     undo-approval is ONE transaction: the guard restore, the request change, the movement delete and the link clear commit together or not at all, and
--     a lost reply retries into the existing "request is no longer in that status" answer (conflict request_state) with nothing half-done and no second
--     restore. A guard_out reply (the guard is permanently out) keeps the movement and the link, as before (the movement is the record). The reply gains
--     movement_deleted: <movement uuid> when a row was deleted. Still SECURITY INVOKER (RLS decides who may write): the delete runs under "gmv: admin
--     delete" (is_active_user() AND is_admin_tier()), the same tier the function's guard lock needs (employees UPDATE is admin-tier only), so NO
--     policy is widened; a supervisor already stops at the guard lock with P0002 before any delete. The delete fires the existing triggers
--     (trg_guard_movement_audit leaves one 'delete' row in guard_movement_audit; the roster-import return guard refuses a movement the roster import
--     filed, which a Guard Request never materializes). A delete that fails for any other reason raises out of the call and rolls everything back (it is
--     never swallowed). EXCEPT a foreign_key_violation (R1-F1): awol_cases.closing_movement_id and arrival_discipline_escalations.movement_id reference
--     guard_movement_reports with NO ACTION, so a movement an open AWOL case or an arrival escalation points at cannot be deleted. Before X1 the cancel
--     committed in that case and the TypeScript named the leftover movement; a delete that rolled the whole cancel back with 23503 would instead strand the
--     request (every retry fails the same way). So the delete runs in its own sub-block: on 23503 ONLY the delete is rolled back, the movement is KEPT, the
--     revert still commits, and the reply carries movement_kept: <movement uuid> (the TypeScript shows the old "still on the list" warning). The link is
--     cleared on an undo-approval (so a re-approval can materialize afresh, as before) and kept on a cancel (it names the movement left to clean up).
--     Same SETs (search_path = public, pg_temp; lock_timeout = '5s') and ACL (REVOKE PUBLIC, anon; GRANT authenticated, service_role) as 3a.
--     TypeScript: lib/guard-requests/actions.ts finishRevert's two cleanup writes become redundant (a delete of an already-deleted row is a no-op) and
--     are removed by the TS side of this PR; an OLD app against this SQL still works (its delete finds nothing).
--
-- (5) R1-B1  NEW public.gm_file_movement_if_unassigned(p jsonb) RETURNS jsonb: the filing "Reassign to an open store" (step (b) of a revert that left the guard
--     without a store) uses. Step (a) commits the restore WITHOUT a store; another admin may then assign the guard to a store or suspend them before step (b).
--     gm_file_movement compares the status only, so step (b) would overwrite that change. This wrapper takes the guard's employees row lock FIRST
--     (FOR UPDATE, the lock gm_file_movement takes next, so the order is unchanged and the lock is simply held already), refuses unless the guard still has
--     the status step (a) restored (payload expected_status) AND still has NO store (detachment_id IS NULL), and only then calls gm_file_movement(p) in the same
--     transaction. Replies: {"status":"conflict","current_status":<text|null>} (status changed), {"status":"conflict","reason":"store_set","current_status":...}
--     (a store was set), else exactly gm_file_movement's own reply. gm_file_movement itself is NOT replaced (it stays logic-identical to 3a, no second copy of a
--     200-line body to drift). Same SETs as gm_file_movement (SECURITY INVOKER, search_path = public, pg_temp, lock_timeout = '5s') and the same ACL
--     (REVOKE ALL FROM PUBLIC, anon, authenticated, service_role; GRANT authenticated ONLY). Admin-tier gate repeated first (42501), so a non-admin never reaches
--     the row lock.
--
-- THE GUARANTEE, stated exactly (as 3a): the store share lock serializes a write with a termination of the same store (writer first: the termination
-- waits and commits on top of the new assignment; termination first: the writer waits and is refused). It does NOT promise a terminated store never
-- has active guards. Direct SQL / service-role edits outside the listed writers (merge_detachment, manual ops) stay outside it.
--
-- ROLLOUT: migration first, then the app. An old app against this SQL: bulk apply answers a new skip reason ('store_closed', shown by its generic
-- fallback text), the old integer bulk undo raises P0001 on a closed-store row (the callers show the RPC error and nothing is undone), the Guard
-- Request cancel's own delete is a harmless no-op. The reverse (new app, old SQL) is not supported: roll the app back first.
--
-- ROLLBACK, reverse order (each restored from the B1 baseline: live body + SET + ACL, scripts/sql-arms/20261128100000-closed-store-batch-rollback.mjs
-- rehearses it and asserts md5(pg_get_functiondef), proconfig, proacl and prosecdef equal the pre-migration values):
--   (a) gm_revert_request_restoring_guard: re-run the 20261111210000 section 5b body and its REVOKE / GRANT;
--   (b) bulk_undo_guard_movement: re-run the 20261118120400 change (a) body (from 'CREATE OR REPLACE FUNCTION public.bulk_undo_guard_movement' through its
--       GRANT) FIRST, then DROP FUNCTION public.bulk_undo_guard_movement_rows(uuid[], uuid[], boolean);
--   (c) bulk_apply_guard_movement: re-run the 20261118120400 change (c) body and its REVOKE / GRANT;
--   (d) DROP FUNCTION public.gm_file_movement_if_unassigned(jsonb) (the app stops calling it first, as with the rows function).
-- Untouched by this file and by its rollback: cron_return_due_borrowed, gm_return_borrowed, _reseed_employees_run, gm_closed_store_conflict.
--
-- admin-tier-ok: bulk_apply_guard_movement — checks no caller role itself (RLS on employees, detachments and guard_movement_reports judges every statement); the has_blocking_tag() call is verbatim from the live body (20261118120400), and that helper's own legacy admin check is a separate RLS-batch item, not part of this change.--
-- replay-ok: the closing DO block reads only pg_catalog entries this migration has just created or replaced; it holds on a from-zero replay exactly as
-- on production.

-- ============================================================================================================
-- (1) bulk_apply_guard_movement: store pre-lock (bounded) + per-row closed-store check
-- ============================================================================================================
CREATE OR REPLACE FUNCTION public.bulk_apply_guard_movement(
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
SET search_path TO 'public'
as $function$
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

REVOKE ALL ON FUNCTION public.bulk_apply_guard_movement(uuid[], text, date, text, uuid, date) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.bulk_apply_guard_movement(uuid[], text, date, text, uuid, date) TO authenticated, service_role;

-- ============================================================================================================
-- (2) bulk_undo_guard_movement_rows (NEW): the per-row API
-- ============================================================================================================
CREATE OR REPLACE FUNCTION public.bulk_undo_guard_movement_rows(
  p_movement_ids uuid[], p_episode_ids uuid[], p_unassign_if_store_closed boolean DEFAULT false)
 RETURNS TABLE (o_movement_id uuid, o_undone boolean, o_skip_reason text, o_unassigned boolean, o_closed_store_id uuid, o_guard_id uuid)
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

    select r.guard_id, r.prior_status, r.prior_detachment_id, r.movement_type
      into v_guard, v_prior_status, v_prior_det, v_mtype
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

COMMENT ON FUNCTION public.bulk_undo_guard_movement_rows(uuid[], uuid[], boolean) IS
  'Bulk undo with a per-row answer (#1778, PR 3b-1): guards locked in id order first, then the old stores (bounded 5s share lock), then each movement. A row whose restore would newly put a guard on a terminated store is refused (o_skip_reason store_closed, nothing changed for it) unless p_unassign_if_store_closed, which restores the status with no store (o_unassigned). 55000 for a movement whose guard changed during the call (never 40001). SECURITY INVOKER.';

REVOKE ALL ON FUNCTION public.bulk_undo_guard_movement_rows(uuid[], uuid[], boolean) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.bulk_undo_guard_movement_rows(uuid[], uuid[], boolean) TO authenticated, service_role;

-- ============================================================================================================
-- (3) bulk_undo_guard_movement: the legacy integer contract, as a wrapper over (2)
-- ============================================================================================================
CREATE OR REPLACE FUNCTION public.bulk_undo_guard_movement(p_movement_ids uuid[], p_episode_ids uuid[])
 RETURNS integer
 LANGUAGE plpgsql
 SET search_path TO 'public'
AS $function$
declare
  v_undone int;
  v_closed int;
begin
  select count(*) filter (where r.o_undone), count(*) filter (where r.o_skip_reason = 'store_closed')
    into v_undone, v_closed
    from public.bulk_undo_guard_movement_rows(p_movement_ids, p_episode_ids, false) r;
  if v_closed > 0 then
    -- the legacy contract never reports a closed-store skip as success: roll the whole call back
    raise exception 'bulk_undo_guard_movement: % undo(s) refused because the old store has closed; update the app or undo them one at a time', v_closed
      using errcode = 'P0001';
  end if;
  return coalesce(v_undone, 0);
end;
$function$;

REVOKE ALL ON FUNCTION public.bulk_undo_guard_movement(uuid[], uuid[]) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.bulk_undo_guard_movement(uuid[], uuid[]) TO authenticated, service_role;

-- ============================================================================================================
-- (4) gm_revert_request_restoring_guard: the movement delete + link clear in the same transaction (X1)
-- ============================================================================================================
CREATE OR REPLACE FUNCTION public.gm_revert_request_restoring_guard(
  p_request_id uuid, p_from_status text, p_update jsonb, p_audit jsonb,
  p_guard_id uuid, p_restore_det uuid, p_restore_det_given boolean, p_unassign_if_store_closed boolean DEFAULT false)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY INVOKER
SET search_path = public, pg_temp
SET lock_timeout = '5s'
AS $$
DECLARE
  v_to    text;
  v_key   text;
  v_set   text;
  v_rows  integer;
  v_reply jsonb;
  v_mid   uuid;
  v_kept  boolean := false;
BEGIN
  IF p_request_id IS NULL OR p_from_status IS NULL OR p_guard_id IS NULL THEN
    RAISE EXCEPTION 'gm_revert_request_restoring_guard: request, from status and guard are required' USING ERRCODE = '22023';
  END IF;
  IF p_update IS NULL OR jsonb_typeof(p_update) <> 'object' OR p_audit IS NULL OR jsonb_typeof(p_audit) <> 'object' THEN
    RAISE EXCEPTION 'gm_revert_request_restoring_guard: update and audit must be JSON objects' USING ERRCODE = '22023';
  END IF;
  SELECT k INTO v_key FROM jsonb_object_keys(p_update) AS k
   WHERE k <> ALL (ARRAY['status', 'approved_at', 'approved_by', 'cancelled_at', 'cancelled_by', 'cancelled_actor_role']) LIMIT 1;
  IF FOUND THEN
    RAISE EXCEPTION 'gm_revert_request_restoring_guard: column "%" is not updatable', v_key USING ERRCODE = '22023';
  END IF;
  v_to := p_update->>'status';
  IF NOT COALESCE((p_from_status, v_to) IN (('pending', 'cancelled'), ('flagged', 'cancelled'), ('approved', 'cancelled'), ('approved', 'pending')), false) THEN
    RAISE EXCEPTION 'gm_revert_request_restoring_guard: % -> % is not a reverting transition', p_from_status, v_to USING ERRCODE = '22023';
  END IF;
  SELECT string_agg(format('%I = n.%I', k, k), ', ') INTO v_set FROM jsonb_object_keys(p_update) AS k;

  BEGIN
    v_reply := public.gm_restore_guard_after_request_revert(p_guard_id, p_restore_det, p_restore_det_given, p_unassign_if_store_closed);
    -- COALESCE: a NULL reply or status must fail CLOSED (return it, change nothing); a bare NOT IN would be NULL and fall through (R2-F4)
    IF COALESCE(v_reply->>'status', '') NOT IN ('restored', 'guard_out') THEN
      RETURN v_reply;   -- refused (store_closed): nothing was written, the request keeps its status
    END IF;

    EXECUTE format(
      'UPDATE public.guard_requests r SET %s FROM jsonb_populate_record(NULL::public.guard_requests, $1) n WHERE r.id = $2 AND r.status = $3', v_set)
      USING p_update, p_request_id, p_from_status;
    GET DIAGNOSTICS v_rows = ROW_COUNT;
    IF v_rows = 0 THEN
      RAISE EXCEPTION 'gm_revert_request_restoring_guard: the request is not in the expected state' USING ERRCODE = 'GM001';
    END IF;

    INSERT INTO public.guard_request_audit (request_id, from_status, to_status, actor_id, actor_role, reason)
    VALUES (p_request_id, p_from_status, v_to, (p_audit->>'actor_id')::uuid, p_audit->>'actor_role', p_audit->>'reason');

    -- X1: the guard really was restored, so the movement the request had materialized goes too, and the request forgets it, in this same
    -- transaction. A guard_out reply keeps both (the movement is the record of what happened to a guard who is no longer active). Under the caller's
    -- RLS; a failing delete raises out of the call and rolls the restore and the request change back with it.
    IF v_reply->>'status' = 'restored' THEN
      SELECT r.materialized_movement_id INTO v_mid FROM public.guard_requests r WHERE r.id = p_request_id;
      IF v_mid IS NOT NULL THEN
        -- R1-F1: only a foreign_key_violation (an AWOL case or an arrival escalation still points at the movement) is absorbed, and only for this
        -- delete (the sub-block's implicit savepoint): the movement is kept, the revert commits, the reply says so. Anything else still rolls back all.
        v_rows := 0;
        BEGIN
          DELETE FROM public.guard_movement_reports m WHERE m.id = v_mid;
          GET DIAGNOSTICS v_rows = ROW_COUNT;
        EXCEPTION WHEN foreign_key_violation THEN
          v_kept := true;
        END;
        IF NOT v_kept OR v_to = 'pending' THEN
          UPDATE public.guard_requests r SET materialized_movement_id = NULL WHERE r.id = p_request_id AND r.materialized_movement_id IS NOT NULL;
        END IF;
        IF v_kept THEN
          v_reply := v_reply || jsonb_build_object('movement_kept', v_mid);
        ELSIF v_rows > 0 THEN
          v_reply := v_reply || jsonb_build_object('movement_deleted', v_mid);
        END IF;
      END IF;
    END IF;

    RETURN v_reply;
  EXCEPTION WHEN SQLSTATE 'GM001' THEN
    RETURN jsonb_build_object('status', 'conflict', 'reason', 'request_state');   -- the block's writes (the restore) were rolled back
  END;
END
$$;

COMMENT ON FUNCTION public.gm_revert_request_restoring_guard(uuid, text, jsonb, jsonb, uuid, uuid, boolean, boolean) IS
  'Guard Request cancel / undo-approval (#1778, R1-B1, X1): in ONE transaction restores the guard (gm_restore_guard_after_request_revert: guard row lock, closed-store check), applies the request''s guarded status UPDATE (id + expected status, allowlisted columns) plus its guard_request_audit row, and, when the guard was restored, deletes the request''s materialized movement and clears the link (reply gains movement_deleted; when an AWOL case or arrival escalation still references the movement the delete alone is rolled back, the movement is kept and the reply gains movement_kept instead). A closed-store refusal returns the restore reply with nothing written; a request no longer in p_from_status returns conflict request_state with the restore rolled back; reply guard_out (guard permanently out) still commits the request change and keeps the movement. SECURITY INVOKER (RLS decides who may write), lock_timeout 5s.';

REVOKE ALL ON FUNCTION public.gm_revert_request_restoring_guard(uuid, text, jsonb, jsonb, uuid, uuid, boolean, boolean) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.gm_revert_request_restoring_guard(uuid, text, jsonb, jsonb, uuid, uuid, boolean, boolean) TO authenticated, service_role;

-- ============================================================================================================
-- (5) gm_file_movement_if_unassigned (NEW): file only if the guard still has the restored status AND no store (R1-B1)
-- ============================================================================================================
CREATE OR REPLACE FUNCTION public.gm_file_movement_if_unassigned(p jsonb)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY INVOKER
SET search_path = public, pg_temp
SET lock_timeout = '5s'
AS $$
DECLARE
  v_guard  uuid;
  v_status text;
  v_det    uuid;
BEGIN
  IF auth.uid() IS NULL OR NOT COALESCE(public.is_active_user() AND public.is_admin_tier(), false) THEN
    RAISE EXCEPTION 'gm_file_movement_if_unassigned: not authorized' USING ERRCODE = '42501';
  END IF;
  IF p IS NULL OR jsonb_typeof(p) <> 'object' OR jsonb_typeof(p->'row') IS DISTINCT FROM 'object'
     OR jsonb_typeof(p->'row'->'guard_id') IS DISTINCT FROM 'string'
     OR NOT (p ? 'expected_status') OR jsonb_typeof(p->'expected_status') NOT IN ('string', 'null') THEN
    RAISE EXCEPTION 'gm_file_movement_if_unassigned: payload needs row.guard_id and expected_status' USING ERRCODE = '22023';
  END IF;
  v_guard := (p->'row'->>'guard_id')::uuid;   -- a malformed value raises 22P02 before any write

  SELECT e.status, e.detachment_id INTO v_status, v_det FROM public.employees e WHERE e.id = v_guard FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'gm_file_movement_if_unassigned: the guard record was not found' USING ERRCODE = 'P0002';
  END IF;
  IF v_status IS DISTINCT FROM (p->>'expected_status') THEN
    RETURN jsonb_build_object('status', 'conflict', 'current_status', v_status);   -- nothing was written
  END IF;
  IF v_det IS NOT NULL THEN
    RETURN jsonb_build_object('status', 'conflict', 'reason', 'store_set', 'current_status', v_status);   -- another admin gave the guard a store: nothing was written
  END IF;
  RETURN public.gm_file_movement(p);   -- same transaction, the guard row lock is already held
END
$$;

COMMENT ON FUNCTION public.gm_file_movement_if_unassigned(jsonb) IS
  'Step (b) of "Reassign to an open store" (#1778, R1-B1): locks the guard employees row, refuses (conflict, nothing written) unless the guard still has expected_status AND no store, then files through gm_file_movement in the same transaction. SECURITY INVOKER, lock_timeout 5s, EXECUTE for authenticated only.';

REVOKE ALL ON FUNCTION public.gm_file_movement_if_unassigned(jsonb) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.gm_file_movement_if_unassigned(jsonb) TO authenticated;

-- ============================================================================================================
-- postcondition: the effect, not the ledger
-- ============================================================================================================
-- replay-ok: reads the catalog only (pg_proc, aclexplode); no table rows are counted.
DO $verify_closed_store_batch_paths$
DECLARE
  problems text[] := ARRAY[]::text[];
  fn       regprocedure;
  want_cfg text[];
  def      text;
BEGIN
  FOR fn, want_cfg IN
    SELECT * FROM (VALUES
      ('public.bulk_apply_guard_movement(uuid[], text, date, text, uuid, date)'::regprocedure,   ARRAY['search_path=public']),
      ('public.bulk_undo_guard_movement_rows(uuid[], uuid[], boolean)'::regprocedure,            ARRAY['search_path=public']),
      ('public.bulk_undo_guard_movement(uuid[], uuid[])'::regprocedure,                          ARRAY['search_path=public']),
      ('public.gm_revert_request_restoring_guard(uuid, text, jsonb, jsonb, uuid, uuid, boolean, boolean)'::regprocedure, ARRAY['search_path=public, pg_temp', 'lock_timeout=5s'])
    ) v(f, c)
  LOOP
    IF NOT EXISTS (SELECT 1 FROM pg_proc p WHERE p.oid = fn AND NOT p.prosecdef AND p.proconfig = want_cfg) THEN
      problems := problems || (fn::text || ' is not SECURITY INVOKER with exactly its expected function settings')::text;
    END IF;
    IF NOT has_function_privilege('authenticated', fn, 'EXECUTE') OR NOT has_function_privilege('service_role', fn, 'EXECUTE')
       OR has_function_privilege('anon', fn, 'EXECUTE')
       OR EXISTS (SELECT 1 FROM pg_proc p, aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) x WHERE p.oid = fn AND x.grantee = 0) THEN
      problems := problems || (fn::text || ' is not EXECUTE-able by exactly authenticated and service_role')::text;
    END IF;
    def := lower(pg_get_functiondef(fn));
    IF strpos(def, '40001') > 0 THEN
      problems := problems || (fn::text || ' contains 40001')::text;
    END IF;
  END LOOP;
  def := lower(pg_get_functiondef('public.bulk_apply_guard_movement(uuid[], text, date, text, uuid, date)'::regprocedure));
  IF strpos(def, 'order by e.id for update') = 0 OR strpos(def, 'for share') < strpos(def, 'order by e.id for update')
     OR strpos(def, 'for share') > strpos(def, 'foreach g in array') OR strpos(def, '55000') = 0 OR strpos(def, 'gm_closed_store_conflict') = 0 THEN
    problems := problems || 'bulk_apply_guard_movement lacks the guard pre-lock before the store pre-lock, the 55000 refusal or the closed-store check'::text;
  END IF;
  def := lower(pg_get_functiondef('public.bulk_undo_guard_movement_rows(uuid[], uuid[], boolean)'::regprocedure));
  IF strpos(def, 'order by e.id for update') = 0 OR strpos(def, 'for share') < strpos(def, 'order by e.id for update')
     OR strpos(def, 'for share') > strpos(def, 'r.id = v_mid and r.review_status') OR strpos(def, '55000') = 0 OR strpos(def, 'gm_closed_store_conflict') = 0 THEN
    problems := problems || 'bulk_undo_guard_movement_rows lacks the employees pre-lock before the store pre-lock before the movement lock, the 55000 refusal or the closed-store check'::text;
  END IF;
  IF strpos(lower(pg_get_functiondef('public.gm_revert_request_restoring_guard(uuid, text, jsonb, jsonb, uuid, uuid, boolean, boolean)'::regprocedure)), 'delete from public.guard_movement_reports') = 0 THEN
    problems := problems || 'gm_revert_request_restoring_guard does not delete the materialized movement'::text;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_proc p WHERE p.oid = 'public.gm_file_movement_if_unassigned(jsonb)'::regprocedure AND NOT p.prosecdef
                  AND p.proconfig = ARRAY['search_path=public, pg_temp', 'lock_timeout=5s'])
     OR NOT has_function_privilege('authenticated', 'public.gm_file_movement_if_unassigned(jsonb)'::regprocedure, 'EXECUTE')
     OR has_function_privilege('service_role', 'public.gm_file_movement_if_unassigned(jsonb)'::regprocedure, 'EXECUTE')
     OR has_function_privilege('anon', 'public.gm_file_movement_if_unassigned(jsonb)'::regprocedure, 'EXECUTE')
     OR EXISTS (SELECT 1 FROM pg_proc p, aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) x
                 WHERE p.oid = 'public.gm_file_movement_if_unassigned(jsonb)'::regprocedure AND x.grantee = 0) THEN
    problems := problems || 'gm_file_movement_if_unassigned is not SECURITY INVOKER with its expected settings and EXECUTE for authenticated only'::text;
  END IF;
  IF array_length(problems, 1) > 0 THEN
    RAISE EXCEPTION 'closed-store batch paths postcondition failed: %', array_to_string(problems, '; ');
  END IF;
END
$verify_closed_store_batch_paths$;
