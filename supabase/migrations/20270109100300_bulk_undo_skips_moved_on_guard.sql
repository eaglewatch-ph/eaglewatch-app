-- 20270109100300_bulk_undo_skips_moved_on_guard.sql
-- pipeline: apply-after-deploy
--
-- A bulk undo no longer overwrites a guard who has moved on since the movement was applied (#1752).
--
-- WHY. public.bulk_undo_guard_movement_rows restored every selected movement's prior_status (and, for an assignment order, the prior store) without
-- looking at where the guard is NOW: if the guard had moved on (a later leave, a new assignment, a status set by hand) the undo silently put them
-- back to the old state. The single cancel already refuses this (lib/movements/status-transitions.ts, appliedStateOf / appliedStateEvidence /
-- newerLiveMovement); the bulk path now makes the same three checks per row, in SQL.
--
-- WHAT CHANGES. In the per-row loop, right after the movement row lock and the changed-guard refusal, a row is skipped with o_skip_reason =
-- 'guard_moved' (nothing written for it: the movement, the guard and the episode stay as they are) when ANY of:
--   (1) the guard no longer shows the state this movement left: status = the movement's target status (the inline mirror of _movement_target_status,
--       as in gm_file_movement), and for an assignment order the store = the movement's detachment_id (a loan: borrowed_to_detachment_id, else
--       prior_detachment_id);
--   (2) the record was edited after it was applied: guard_movement_audit (indexed by movement_id), read only from the MOST RECENT apply event on, shows
--       an update that changed movement_type / detachment_id / borrowed_to_detachment_id of an applied row, or the apply-time snapshot differs from the
--       row now in those fields. The function is SECURITY INVOKER; the audit's SELECT policy is "active user AND is_admin_tier()", the same gate as the
--       movement DELETE policy a bulk undo needs anyway, so every caller who can undo can read it;
--   (3) a newer live movement of the same guard exists: applied_to_status, not cancelled / withdrawn, APPLIED later. The application time of a
--       movement is its latest apply event in guard_movement_audit (an insert with applied_to_status true, or an update taking it false -> true;
--       a re-flag / re-acknowledge re-stamps reviewed_at without applying again), else reviewed_at, else created_at (a Guard Request
--       materialization has no reviewed_at); ties broken by created_at then id (R1-B2, R1-B3). (R2-B2) When BOTH movements carry applied_seq
--       (20270109100240: taken at row-write time under the guard's lock, unlike changed_at = the start of the writing transaction) the higher one was
--       applied later and that decides; the audit rule above is the fallback for rows applied before the column existed.
-- The edit check (2) also counts a corrected guard_id (R1-B6): the row must still name the guard the apply snapshot named.
-- The legacy wrapper bulk_undo_guard_movement counts the skip and raises P0001 (fixed text, no database text) like its closed-store skip, rolling the
-- whole call back. Nothing else changes: both functions are the 20261227100100 statements byte for byte except these additions; signatures, SECURITY
-- INVOKER, SET search_path TO 'public' (no lock_timeout), return table, grants and the rows function's COMMENT (extended by one sentence) are carried.
-- Proof: supabase/tests/bulk_undo_guard_movement.test.sql.
--
-- LIVE ORDER. Needs 20270109100240 (applied_seq), which goes live BEFORE the merge with 20270109100200 / 20270109100250, so it is there first. Marked apply-after-deploy: the new app with the old function is fully compatible (the old function never returns guard_moved), while
-- the old app with this function would show a false "undone" toast for a skipped row. Applied after the production deploy, on the owner's go.
--
-- PRE-CHECK on production before applying (dry run first inside begin; ... rollback;; never supabase db push): the live bodies must be the
-- 20261227100100 bodies (md5 of prosrc):
--   select md5(prosrc) from pg_proc where oid = 'public.bulk_undo_guard_movement_rows(uuid[], uuid[], boolean, text)'::regprocedure;
--   -- must equal 3e9ae3bf1283a938d2f3a639e5b86022 (live 2026-11-27)
--   select md5(prosrc) from pg_proc where oid = 'public.bulk_undo_guard_movement(uuid[], uuid[])'::regprocedure;
--   -- must equal 575d7356b487ebee299b9d35bbe145e1 (live 2026-11-27). A mismatch = STOP.
-- DRY RUN: begin; <this file>; call bulk_undo_guard_movement_rows on a synthetic applied movement whose guard has a different status (expect
-- o_skip_reason guard_moved and the movement still present); rollback;
-- Verify the effect afterwards: exactly one bulk_undo_guard_movement_rows and one bulk_undo_guard_movement, both prosecdef false, proconfig
-- {search_path=public}, proacl exactly postgres + authenticated + service_role, and each prosrc md5 equals the md5 of this file's body (the text between
-- the dollar-quote tags, leading and trailing newline included); the rows prosrc contains 'guard_moved' and the wrapper's contains 'has moved on'.
--
-- ROLLBACK (owner's go only): re-create the 20261227100100 statements: sed -n '960,1121p' supabase/migrations/20261227100100_licence_posting_wired_paths.sql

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
    --   (2) the record was edited after it was applied (appliedStateEvidence 'edited': a post-apply update of movement_type / detachment_id /
    --       borrowed_to_detachment_id, or an apply-time snapshot that differs from the row now; only audit rows at or after the latest apply event count);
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
                          and a.changed_fields && array['movement_type', 'detachment_id', 'borrowed_to_detachment_id', 'guard_id'])
            or exists (select 1 from a, k where a.rn = k.rn
                          and (a.n_type is distinct from v_mtype or a.n_det is distinct from v_adet::text or a.n_bor is distinct from v_bdet::text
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

CREATE OR REPLACE FUNCTION public.bulk_undo_guard_movement(p_movement_ids uuid[], p_episode_ids uuid[])
 RETURNS integer
 LANGUAGE plpgsql
 SET search_path TO 'public'
AS $function$
declare
  v_undone int;
  v_closed int;
  v_licence int;
  v_moved int;
begin
  select count(*) filter (where r.o_undone), count(*) filter (where r.o_skip_reason = 'store_closed'), count(*) filter (where r.o_skip_reason = 'licence_blocked'),
         count(*) filter (where r.o_skip_reason = 'guard_moved')
    into v_undone, v_closed, v_licence, v_moved
    from public.bulk_undo_guard_movement_rows(p_movement_ids, p_episode_ids, false) r;
  if v_closed > 0 then
    -- the legacy contract never reports a closed-store skip as success: roll the whole call back
    raise exception 'bulk_undo_guard_movement: % undo(s) refused because the old store has closed; update the app or undo them one at a time', v_closed
      using errcode = 'P0001';
  end if;
  if v_moved > 0 then
    -- the legacy contract never reports a moved-on guard as success either: roll the whole call back
    raise exception 'bulk_undo_guard_movement: % undo(s) refused because the guard has moved on or the movement was edited since; update the app or undo them one at a time', v_moved
      using errcode = 'P0001';
  end if;
  if v_licence > 0 then
    -- the legacy contract never reports a licence skip as success either: roll the whole call back
    raise exception 'Licence expired: % undo(s) cannot be proven and were refused; a Deployment editor can undo them with a reason', v_licence
      using errcode = 'EWL01';
  end if;
  return coalesce(v_undone, 0);
end;
$function$;

REVOKE ALL ON FUNCTION public.bulk_undo_guard_movement(uuid[],uuid[]) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.bulk_undo_guard_movement(uuid[],uuid[]) TO authenticated, service_role;
