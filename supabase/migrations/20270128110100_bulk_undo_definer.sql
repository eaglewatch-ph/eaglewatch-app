-- #2900 PR 3, file A2: bulk_undo_guard_movement_rows becomes SECURITY DEFINER and derives what it used to be handed (G6). Same signature; p_episode_ids stays and is IGNORED, so the previous deploy keeps working.
-- BEFORE: INVOKER; the caller's episode ids decided which episode was reopened and the guard's open episode deleted; no check that a NULL prior store was the original snapshot; no provenance check; the final delete's row count unchecked.
-- NOW: _gm_require('deployment_edit') first (search_path public, pg_temp, lock_timeout 5s); the episode rule of plan 3.1 (proven link + consistency half, or the backfill's unambiguous two-direction match, else episode_unproven with
-- nothing written, no candidate = no repair); the prior-store rule of plan 3.5 (prior_store_missing); gm_untrusted_movements holds (provenance_unverified); an order a completed back-to-duty request links to (linked_request, R1-B9); the unlinked candidate is locked FOR UPDATE before its proof (R3-B3), and so are the guard's other movements when one candidate remains (no type or date filter, ORDER BY id; R4-B2, R5-B1: a direct date or type edit cannot slip in after the competitor check), the reopen repeats the distance predicates and must hit exactly one row (R2-B2) and so must the delete (P0002 rolls the batch back).
-- The body is the live one (20270117100800, md5 90eb51b8081c7bd8a36c4500b164d4ca) plus those four rules. Needs 20270128110000 (_gm_prior_store_ok).
-- BACKOUT (owner script, one transaction; the app change is compatible both ways): re-run the bulk_undo_guard_movement_rows statement of 20270117100800 (md5 90eb51b8081c7bd8a36c4500b164d4ca), then REVOKE the DEFINER default: guarded by md5(prosrc) = '91d436800d554efb4cc242340b4b642a' before replacing.
SET LOCAL lock_timeout = '5s';

-- replay-ok: reads the catalog only (pg_proc); it names no production row and holds on a from-zero replay.
DO $pre_bulk_undo$
DECLARE
  v_n int;
  v_md5 text;
BEGIN
  IF to_regprocedure('public._gm_require(text, uuid, uuid)') IS NULL OR to_regprocedure('public._gm_prior_store_ok(uuid)') IS NULL OR to_regclass('public.gm_untrusted_movements') IS NULL THEN
    RAISE EXCEPTION 'bulk_undo_guard_movement_rows: a helper it builds on is missing (20270128110000 not applied); nothing changed';
  END IF;
  SELECT count(*), max(md5(p.prosrc)) INTO v_n, v_md5 FROM pg_proc p WHERE p.pronamespace = 'public'::regnamespace AND p.proname = 'bulk_undo_guard_movement_rows';
  IF v_n <> 1 OR v_md5 NOT IN ('90eb51b8081c7bd8a36c4500b164d4ca', '91d436800d554efb4cc242340b4b642a') THEN
    RAISE EXCEPTION 'bulk_undo_guard_movement_rows: not the body this migration was written against (md5 %, % overloads); nothing changed', v_md5, v_n;
  END IF;
END
$pre_bulk_undo$;

-- admin-tier-ok: bulk_undo_guard_movement_rows — the tier gate is _gm_require.
CREATE OR REPLACE FUNCTION public.bulk_undo_guard_movement_rows(p_movement_ids uuid[], p_episode_ids uuid[], p_unassign_if_store_closed boolean DEFAULT false, p_licence_override_reason text DEFAULT NULL::text)
 RETURNS TABLE(o_movement_id uuid, o_undone boolean, o_skip_reason text, o_unassigned boolean, o_closed_store_id uuid, o_guard_id uuid)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
 SET lock_timeout TO '5s'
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
  v_eff date;
  v_cand int;
  v_nlinked int;
  v_rows int;
begin
  perform public._gm_require('deployment_edit');   -- the gate: first, before any lock (a non-editor is 42501, not a silent not_undoable)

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
    v_epi := null;   -- the caller's episode ids are ignored (plan 3.1): the episode is proven from the stored link below
    o_movement_id := v_mid; o_undone := false; o_skip_reason := null; o_unassigned := false; o_closed_store_id := null; o_guard_id := null;

    select r.guard_id, r.prior_status, r.prior_detachment_id, r.movement_type, r.detachment_id, r.borrowed_to_detachment_id, r.reviewed_at, r.created_at, r.applied_seq, r.effective_date
      into v_guard, v_prior_status, v_prior_det, v_mtype, v_adet, v_bdet, v_rev, v_created, v_seq, v_eff
      from public.guard_movement_reports r
     where r.id = v_mid and r.review_status = 'acknowledged' and r.applied_to_status = true
     for update;
    if not found then
      o_skip_reason := 'not_undoable';
      return next; continue;
    end if;
    o_guard_id := v_guard;   -- the movement row is deleted below, so the caller's audit trail needs the guard from here (R1-F2)

    -- plan 3.6: a row held in gm_untrusted_movements is not undone until a super admin clears it; nothing is written for it
    if exists (select 1 from public.gm_untrusted_movements u where u.movement_id = v_mid and u.cleared_at is null) then
      o_skip_reason := 'provenance_unverified';
      return next; continue;
    end if;
    -- R1-B9: a completed back-to-duty request links to this order: only the single undo / cancel (gm_revert_movement) walks it back, so bulk undo leaves both rows as they are
    if exists (select 1 from public.guard_movement_reports q where q.resulting_movement_id = v_mid and q.review_status = 'back_to_duty' and q.movement_type = 'request_back_to_duty') then o_skip_reason := 'linked_request'; return next; continue; end if;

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
                               when o.applied_seq is not null or v_seq is not null then o.applied_seq is not null   -- #2703: exactly one is stamped: the stamped application followed the unstamped one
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

    -- plan 3.5: a NULL prior store of an assignment order / loan is restored only when its own audit proves it was NULL at apply time (not an FK SET NULL after a store was deleted)
    if v_prior_status is not null and v_mtype in ('assignment_order', 'on_duty_borrowed') and v_prior_det is null and not public._gm_prior_store_ok(v_mid) then
      o_skip_reason := 'prior_store_missing';
      return next; continue;
    end if;

    -- plan 3.1 episode rule, BEFORE the closed-store / licence steps and with nothing written for a refused row. An exit closes an episode: the stored link counts only with the consistency half
    -- (this guard, exit_reason = the type, a dated end within 45 days of the movement, no second episode linked to it); with no link, only the backfill's two-direction match counts (exactly one
    -- unlinked closed candidate of this guard, and this movement the only candidate for it). Candidates that exist but are not proven: episode_unproven. No candidate at all: no repair.
    if public.is_permanent_out_status(v_mtype) then
      select count(*) into v_nlinked from public.employee_employment_episodes e where e.exit_movement_id = v_mid;
      if v_nlinked > 0 then
        select (array_agg(e.id))[1] into v_epi from public.employee_employment_episodes e
         where e.exit_movement_id = v_mid and e.employee_id = v_guard and e.exit_reason = v_mtype and e.end_date is not null
           and not coalesce(public.is_undated_exit(e.end_date, e.source), true) and abs(e.end_date - v_eff) <= 45;
        if v_nlinked <> 1 or v_epi is null then
          o_skip_reason := 'episode_unproven';
          return next; continue;
        end if;
      else
        select count(*), (array_agg(c.id))[1] into v_cand, v_epi from (select e.id from public.employee_employment_episodes e
         where e.employee_id = v_guard and e.exit_movement_id is null and e.exit_reason = v_mtype and e.end_date is not null
           and not coalesce(public.is_undated_exit(e.end_date, e.source), true) and abs(e.end_date - v_eff) <= 45 order by e.id for update) c;   -- R3-B3: the candidate is locked BEFORE the two-way proof below, so no edit can slip between the proof and the reopen
        if v_cand = 1 then perform 1 from public.guard_movement_reports o where o.guard_id = v_guard and o.id <> v_mid order by o.id for update; end if;   -- R4-B2 / R5-B1: lock ALL the guard's other movements (no type or date filter: a type edit cannot slip past) before the 45-day check reads them; only a single candidate gets that far
        if v_cand > 1 or (v_cand = 1 and exists (select 1 from public.guard_movement_reports o, public.employee_employment_episodes x
                                                   where x.id = v_epi and o.guard_id = v_guard and o.id <> v_mid and o.movement_type = v_mtype
                                                     and o.review_status not in ('cancelled', 'withdrawn', 'needs_review') and abs(o.effective_date - x.end_date) <= 45)) then
          o_skip_reason := 'episode_unproven';
          return next; continue;
        end if;
        if v_cand = 0 then v_epi := null; end if;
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
       where id = v_epi and employee_id = v_guard and exit_reason = v_mtype and end_date is not null and not coalesce(public.is_undated_exit(end_date, source), true) and abs(end_date - v_eff) <= 45 and exit_movement_id is not distinct from (case when v_nlinked > 0 then v_mid end);   -- R2-B2: the proof's predicates again, the episode having been read unlocked
      get diagnostics v_rows = row_count;
      if v_rows <> 1 then raise exception 'bulk undo: the episode to reopen is gone' using errcode = 'P0002'; end if;   -- R1-B8 / R2-B2: an episode deleted or edited meanwhile rolls the whole undo back, never a restored guard with no open episode
    end if;

    delete from public.guard_movement_reports where id = v_mid;
    get diagnostics v_rows = row_count;
    if v_rows <> 1 then   -- the whole undo rolls back: never report an undo whose movement row is still there
      raise exception 'bulk undo: the movement row was not deleted' using errcode = 'P0002';
    end if;
    o_undone := true;
    return next;
  end loop;
end;
$function$
;
REVOKE ALL ON FUNCTION public.bulk_undo_guard_movement_rows(uuid[], uuid[], boolean, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.bulk_undo_guard_movement_rows(uuid[], uuid[], boolean, text) TO authenticated;

-- replay-ok: reads the catalog only (pg_proc, aclexplode); no table rows are counted.
DO $post_bulk_undo$
DECLARE
  v_bad text := '';
  r record;
BEGIN
  FOR r IN SELECT p.oid::regprocedure AS sig, p.proconfig, p.proacl, p.prosecdef, md5(p.prosrc) AS m FROM pg_proc p WHERE p.pronamespace = 'public'::regnamespace AND p.proname = 'bulk_undo_guard_movement_rows' LOOP
    IF r.m <> '91d436800d554efb4cc242340b4b642a' THEN v_bad := v_bad || r.sig || ' is not the new body; '; END IF;
    IF NOT r.prosecdef THEN v_bad := v_bad || r.sig || ' is not SECURITY DEFINER; '; END IF;
    IF r.proconfig IS NULL OR NOT (r.proconfig @> ARRAY['search_path=public, pg_temp', 'lock_timeout=5s']) THEN v_bad := v_bad || r.sig || ' lost a SET clause; '; END IF;
    IF r.proacl IS NOT NULL AND EXISTS (SELECT 1 FROM aclexplode(r.proacl) a WHERE a.grantee = 0 OR a.grantee IN (SELECT oid FROM pg_roles WHERE rolname = 'anon')) THEN v_bad := v_bad || r.sig || ' is executable by PUBLIC or anon; '; END IF;
    IF NOT has_function_privilege('authenticated', r.sig, 'EXECUTE') THEN v_bad := v_bad || r.sig || ' lacks its authenticated EXECUTE; '; END IF;
  END LOOP;
  IF (SELECT count(*) FROM pg_proc WHERE pronamespace = 'public'::regnamespace AND proname = 'bulk_undo_guard_movement_rows') <> 1 THEN v_bad := v_bad || 'overloaded; '; END IF;
  IF v_bad <> '' THEN RAISE EXCEPTION 'bulk_undo_guard_movement_rows postcondition failed: %', v_bad; END IF;
END
$post_bulk_undo$;
