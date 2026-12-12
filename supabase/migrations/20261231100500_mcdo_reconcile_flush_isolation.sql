-- 20261231100500_mcdo_reconcile_flush_isolation.sql
-- #2490: one chain whose marker write keeps failing must not roll back the whole daily mcdo_reconcile run, and must not starve the others.
-- Why: the final `perform public.mcdo_chain_dirty_flush()` of mcdo_reconcile was unguarded. If the marker write of ONE chain group fails every time, the flush raises and
-- the whole run rolls back, including every healthy repair, and nothing records the failure: a queued UIR on that chain (repair_failed_at still null) wins the head
-- slot again on the next run (20261228100100 orders never-failed, queued UIRs first), so the run aborts every day. An ordinary-pass UIR (no error rows) on that chain
-- does the same. The abort is atomic (no send change is committed without its marker), and that is kept.
-- Fix (the function body below is VERBATIM from 20261228100100_mcdo_repair_order_and_notice_text.sql except the edits marked `-- #2490`):
--   1. when this call opened the dirty batch, each UIR starts with an empty queue and the chain groups it queued are remembered in append-only plpgsql arrays
--      (variables are not undone by a rolled-back sub-block; the queue GUC is). The distinct group list is derived once, and the queue rebuilt from it, before the flush;
--   2. the loop, the settings client update and the flush run in ONE sub-block, retried while it finds new UIRs to exclude. Only an error raised BY THE FLUSH is handled (any other error
--      re-raises unchanged, as before). The sub-block's rollback undoes every row change of the pass, so no send change survives without its marker;
--   3. the handler probes each queued group (its bump in its own sub-block, undone by a sentinel error), keeping each failing group's SQLSTATE. No group fails (a
--      transient error): the original error is re-raised, the run aborts as before. Otherwise the UIRs that queued a failing group are EXCLUDED. Each is locked again
--      (guard_uirs FOR NO KEY UPDATE SKIP LOCKED, ascending uuid as in the loop: the rollback released the lock, and a concurrent edit may have moved it off the failing chain).
--      A UIR that is locked or gone, or whose current chains (its send row's chain, plus the chain its data maps to while it is eligible) no longer include a failing group,
--      is only SKIPPED for this run (v_skip: not recorded, not counted as failed, left for the next run). Any other gets its failed attempt recorded the way a failed
--      statement-trigger flush records one (an mcdo_trigger_errors row, 20261210100000), with repair_failed_at = now(): a UIR with unrepaired rows has them stamped,
--      any other gets one new unrepaired row (which also keeps the sender off it, 20261222100000), carrying the SQLSTATE of a failing group it ITSELF queued (its
--      captured queue). The records are written after the rollback, so they persist;
--   4. the pass runs again without the excluded and the skipped UIRs (counters reset; only the recorded failures count in trigger_repair_failed). The repair cohort (the
--      <= 200 'repair' candidates) is selected ONCE before the loop and reused by every pass, so a retry never refills a freed slot: the work of a run stays bounded and the
--      candidates beyond the cohort wait for the next run. A retry can still queue a failing chain through a UIR that was SKIP LOCKED before; it is excluded in turn. Growth of
--      either set is progress, so the retries end after at most one per UIR; a retry whose flush fails with nothing new to exclude or skip re-raises. The excluded UIRs sort
--      behind the never-failed ones on later runs (repair_failed_at).
-- A run that did not open the batch (the caller flushes) is unchanged. Lock order, SKIP LOCKED, the dirty-batch protocol and the returned JSON keys are unchanged.
-- SET clauses, SECURITY DEFINER and the service_role-only grants are restated (h28, h33).
-- ROLLBACK: docs/runbooks/2026-12-31-mcdo-reconcile-flush-isolation-rollback.sql (restores the 20261228100100 body; one transaction).

-- 13. Daily repair (was U:1181; #2393 candidate order; #2490 flush isolation). ONE ascending pass (R-f, C8): a single query unions the candidates of today's four passes plus the #2008
--     repair of failed trigger runs, tagged; each UIR appears once with its tags in precedence order (repair, missing, to_not_eligible,
--     to_received, flag_locked). Per UIR: G FOR NO KEY UPDATE SKIP LOCKED (skipped = left for the next run, as today), then the rules (which take
--     S) with the arguments of the first tag. Chain-dirty marks are queued and written once at the end: the client UPDATE of the settings
--     (L5) first, THEN the flush (L6), the only wait allowed after the settings lock.
--     #2008 (owner decision 1): a UIR with unrepaired mcdo_trigger_errors rows goes back through mcdo_apply_state_rules with sent_changed and
--     type_changed true (stale override dropped; a sent row is flagged edited_after_send). After the G lock the unrepaired rows are RE-READ, so
--     two overlapping runs never bump input_rev twice; success stamps repaired_at, a failure counts as trigger_repair_failed, stamps repair_failed_at and the
--     rows stay unrepaired. At most 200 UIRs per run (#2393), never-failed first, then queued ones, then oldest first; rows without a uir_id or whose UIR
--     no longer exists are not candidates.
create or replace function public.mcdo_reconcile() returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $fn$
declare
  v_count    integer;
  v_found    uuid;
  v_current  uuid;
  v_client   uuid;
  v_changed  boolean := false;
  v_ins      integer := 0;
  v_ne       integer := 0;
  v_rec      integer := 0;
  v_flag     integer := 0;
  v_rep      integer := 0;
  v_repfail  integer := 0;
  v_tags     text[];
  v_ids      bigint[];
  v_opened   boolean := coalesce(current_setting('app.mcdo_dirty_batch', true), '') <> 'on';
  rec        record;
  -- #2490
  v_flushing boolean := false;   -- true only while the final flush runs: only an error raised by it is handled
  v_prev     uuid;               -- the UIR whose queued chain groups are captured at the next loop turn
  v_q        jsonb;
  v_cap_uir  uuid[] := '{}';         -- append-only (element assignment, no copy per UIR): the UIRs of this pass that queued a group ...
  v_cap_q    text[] := '{}';         -- ... and the queue (a JSON array of chain groups) of each
  v_n        integer := 0;
  v_acc      text[] := '{}';         -- every group queued in this pass (made distinct once, before the flush)
  v_na       integer := 0;
  v_badg     text[];                 -- the groups whose marker write fails, with the SQLSTATE of each failure
  v_bads     text[];
  v_excl     uuid[] := '{}';         -- the UIRs that queued a failing group and got their failure recorded (all attempts): the only ones counted as failed
  v_skip     uuid[] := '{}';         -- the UIRs left out of this run without a record (locked, gone, or moved off the failing chains)
  v_cohort   uuid[];                 -- the repair cohort, selected once
  v_before   integer;
  v_new      uuid[];
  v_state    text;
  v_uir      uuid;
  v_grp      text;
begin
  select count(*), (array_agg(c.id))[1] into v_count, v_found from public.clients c where c.name = 'McDonalds';
  select s.mcdo_client_id into v_current from public.mcdo_form_settings s;
  v_client := case when v_count = 1 then v_found else v_current end;
  if v_client is null then
    return jsonb_build_object('inserted', 0, 'to_not_eligible', 0, 'to_received', 0, 'flagged_locked', 0, 'client_changed', false, 'client_unresolved', true,
                              'trigger_repaired', 0, 'trigger_repair_failed', 0);
  end if;

  if v_opened then
    perform set_config('app.mcdo_dirty_batch', 'on', true);
    perform set_config('app.mcdo_dirty_queue', '[]', true);
  end if;

  -- #2490 (R2-B2): the repair cohort (the 200 candidates of the #2393 order) is selected once; every retry reuses it, so a freed slot is never refilled.
  select coalesce(array_agg(x.uir_id), '{}'::uuid[]) into v_cohort
    from (select te.uir_id from public.mcdo_trigger_errors te join public.guard_uirs g on g.id = te.uir_id
           where te.repaired_at is null and te.uir_id is not null
           group by te.uir_id
           order by max(te.repair_failed_at) nulls first,
                    exists (select 1 from public.uir_mcdo_sends q where q.uir_id = te.uir_id and q.state = 'queued') desc,
                    min(te.id)
           limit 200) x;

  -- #2490: the pass (loop, settings client update, flush) is one sub-block, retried while a failed flush yields new UIRs to exclude; a retry skips the UIRs that queued a
  -- failing chain group. The block is not re-indented, to keep the rest of the body verbatim.
  loop
  begin
  v_ins := 0; v_ne := 0; v_rec := 0; v_flag := 0; v_rep := 0; v_changed := false;
  v_repfail := cardinality(v_excl);   -- the excluded UIRs count as failed
  v_flushing := false; v_prev := null; v_cap_uir := '{}'; v_cap_q := '{}'; v_n := 0; v_acc := '{}'; v_na := 0;
  if v_opened then perform set_config('app.mcdo_dirty_queue', '[]', true); end if;

  for rec in
    select c.uir_id, array_agg(c.tag order by c.prio) as tags
      from (
        select e.uir_id, 'repair'::text as tag, 1 as prio from unnest(v_cohort) e(uir_id)   -- #2490: was the 200-row query, now selected once above
        union all
        select g.id, 'missing', 2 from public.guard_uirs g
         where g.client_id = v_client and g.review_status = 'approved' and g.deleted_at is null
           and not exists (select 1 from public.uir_mcdo_sends s where s.uir_id = g.id)
        union all
        select s.uir_id, 'to_not_eligible', 3 from public.uir_mcdo_sends s join public.guard_uirs g on g.id = s.uir_id
         where s.state not in ('not_eligible', 'sent', 'skipped_duplicate', 'uncertain')
           and (g.client_id = v_client and g.review_status = 'approved' and g.deleted_at is null) is not true
        union all
        select s.uir_id, 'to_received', 4 from public.uir_mcdo_sends s join public.guard_uirs g on g.id = s.uir_id
         where s.state = 'not_eligible' and g.client_id = v_client and g.review_status = 'approved' and g.deleted_at is null
        union all
        select s.uir_id, 'flag_locked', 5 from public.uir_mcdo_sends s join public.guard_uirs g on g.id = s.uir_id
         where s.state in ('sent', 'skipped_duplicate', 'uncertain', 'sending')
           and s.ineligible_after_send is distinct from ((g.client_id = v_client and g.review_status = 'approved' and g.deleted_at is null) is not true)
      ) c
     group by c.uir_id
     order by c.uir_id
  loop
    -- #2490: the queue function dedups, so each UIR starts with an empty queue; what it queued is read at the next turn (or after the loop) and kept in plpgsql
    -- variables, which a rolled-back sub-block does not undo (the queue setting is undone).
    if rec.uir_id = any (v_excl) or rec.uir_id = any (v_skip) then continue; end if;
    if v_opened then
      if v_prev is not null then
        v_q := coalesce(nullif(current_setting('app.mcdo_dirty_queue', true), '')::jsonb, '[]'::jsonb);
        if jsonb_array_length(v_q) > 0 then
          v_n := v_n + 1; v_cap_uir[v_n] := v_prev; v_cap_q[v_n] := v_q::text;
          for v_grp in select x.value from jsonb_array_elements_text(v_q) x loop v_na := v_na + 1; v_acc[v_na] := v_grp; end loop;
        end if;
      end if;
      perform set_config('app.mcdo_dirty_queue', '[]', true);
      v_prev := rec.uir_id;
    end if;
    perform 1 from public.guard_uirs g where g.id = rec.uir_id for no key update skip locked;
    if not found then continue; end if;
    v_tags := rec.tags;
    if v_tags[1] = 'repair' then
      select array_agg(te.id) into v_ids from public.mcdo_trigger_errors te where te.uir_id = rec.uir_id and te.repaired_at is null;
      if v_ids is null then
        -- another run repaired it between candidate capture and the lock: fall back to the row's other tag, if any
        v_tags := v_tags[2:array_length(v_tags, 1)];
        if coalesce(array_length(v_tags, 1), 0) = 0 then continue; end if;
      else
        begin
          perform public.mcdo_apply_state_rules(rec.uir_id, 'reconcile', true, true, false, v_client);
          update public.mcdo_trigger_errors set repaired_at = now() where id = any (v_ids);
          v_rep := v_rep + 1;
        exception when others then
          v_repfail := v_repfail + 1;
          raise notice 'mcdo_reconcile: trigger_repair_failed for UIR % (%)', rec.uir_id, sqlstate;
          -- #2393: the sub-block above has rolled back, so this stamp persists: the UIR goes to the back of the next run's queue
          update public.mcdo_trigger_errors set repair_failed_at = now() where id = any (v_ids);
        end;
        continue;
      end if;
    end if;
    -- #2393 (R1-B1): a UIR with unrepaired error rows that is outside this run's 200 repair slots (its repair failed before, or the slots went to others) must
    -- not run an ordinary pass here: that pass is unguarded, so the write that already failed in its repair would abort the whole run, every run. Its repair turn
    -- applies the same rules (mcdo_apply_state_rules with sent_changed / type_changed true is a superset of the four ordinary passes: same eligibility moves,
    -- same insert, the locked-row flags plus edited_after_send), so nothing is lost; the sender does not claim it meanwhile (20261222100000 fence).
    -- Re-read under the G lock, as the repair branch does.
    if exists (select 1 from public.mcdo_trigger_errors te where te.uir_id = rec.uir_id and te.repaired_at is null) then continue; end if;
    if v_tags[1] = 'missing' then
      if public.mcdo_apply_state_rules(rec.uir_id, 'reconcile', false, false, false, v_client) is not null then v_ins := v_ins + 1; end if;
    elsif v_tags[1] = 'to_not_eligible' then
      if public.mcdo_apply_state_rules(rec.uir_id, 'reconcile', false, false, false, v_client) is not null then v_ne := v_ne + 1; end if;
    elsif v_tags[1] = 'to_received' then
      if public.mcdo_apply_state_rules(rec.uir_id, 'reconcile', false, false, false, v_client) is not null then v_rec := v_rec + 1; end if;
    else
      perform public.mcdo_apply_state_rules(rec.uir_id, 'reconcile', false, false, false, v_client);
      v_flag := v_flag + 1;
    end if;
  end loop;

  -- #2490: capture the last UIR, then rebuild the queue from the union of every UIR's groups for the flush
  if v_opened then
    if v_prev is not null then
      v_q := coalesce(nullif(current_setting('app.mcdo_dirty_queue', true), '')::jsonb, '[]'::jsonb);
      if jsonb_array_length(v_q) > 0 then
        v_n := v_n + 1; v_cap_uir[v_n] := v_prev; v_cap_q[v_n] := v_q::text;
        for v_grp in select x.value from jsonb_array_elements_text(v_q) x loop v_na := v_na + 1; v_acc[v_na] := v_grp; end loop;
      end if;
    end if;
    v_acc := array(select t.x from (select distinct x from unnest(v_acc) x) t order by t.x collate "C");
    perform set_config('app.mcdo_dirty_queue', to_jsonb(v_acc)::text, true);
  end if;

  if v_count = 1 and v_found is distinct from v_current then
    update public.mcdo_form_settings set mcdo_client_id = v_found, updated_at = now() where id;
    v_changed := true;
  end if;
  if v_opened then
    v_flushing := true;   -- #2490
    perform public.mcdo_chain_dirty_flush();
  end if;
  exit;
  exception when others then
    -- #2490: only a failed flush is handled here (any other error re-raises as before); the rollback of this block has undone every row change of the pass.
    if not v_flushing then raise; end if;
    -- which queued groups fail, and with which code? Probe each in its own sub-block (bump it, then raise a sentinel so the probe write is undone).
    v_badg := '{}'; v_bads := '{}';
    foreach v_grp in array v_acc loop
      begin
        perform public.mcdo_bump_chain_dirty(v_grp);
        raise exception 'mcdo_reconcile flush probe';
      exception when others then
        if sqlerrm <> 'mcdo_reconcile flush probe' then v_badg := v_badg || v_grp; v_bads := v_bads || sqlstate; end if;
      end;
    end loop;
    if cardinality(v_badg) = 0 then raise; end if;   -- nothing fails now: a transient error, the run aborts as before
    select coalesce(array_agg(distinct c.u), '{}'::uuid[]) into v_new
      from unnest(v_cap_uir, v_cap_q) c(u, q)
     where exists (select 1 from jsonb_array_elements_text(c.q::jsonb) x where x.value = any (v_badg));
    v_before := cardinality(v_excl) + cardinality(v_skip);
    -- record the failed attempt of each excluded UIR as a failed statement-trigger flush does (20261210100000); these writes persist (outside the rolled-back block).
    -- The rollback released the guard-row lock: take it again (ascending uuid, as the loop does; v_new is sorted) and check the UIR still maps to a failing group, so a
    -- concurrent edit that moved it to a healthy chain is not fenced. A UIR that is locked by someone else, gone, or moved off the failing chains is skipped for this run
    -- (v_skip: not recorded, not counted as failed, left for the next run); it still counts as progress, so the healthy repairs retry.
    foreach v_uir in array v_new loop
      perform 1 from public.guard_uirs g where g.id = v_uir for no key update skip locked;
      if not found then v_skip := v_skip || v_uir; continue; end if;
      if not exists (select 1 from unnest(v_badg) b(g)
                      where b.g in (select s2.chain_group from public.uir_mcdo_sends s2 where s2.uir_id = v_uir
                                    union all
                                    select public.mcdo_chain_group(g2.detachment_id, g2.risk_category, g2.incident_type) from public.guard_uirs g2
                                     where g2.id = v_uir and g2.client_id = v_client and g2.review_status = 'approved' and g2.deleted_at is null)) then
        v_skip := v_skip || v_uir; continue;
      end if;
      -- the code is that of a failing group the UIR itself queued (its captured queue), never of another failing chain its current data happens to map to
      select b.s into v_state
        from unnest(v_badg, v_bads) b(g, s)
       where b.g in (select x.value from unnest(v_cap_uir, v_cap_q) c(u, q), jsonb_array_elements_text(c.q::jsonb) x where c.u = v_uir)
       order by b.g collate "C" limit 1;
      v_excl := v_excl || v_uir;
      raise notice 'mcdo_reconcile: chain marker write failed for UIR % (%)', v_uir, v_state;
      if exists (select 1 from public.mcdo_trigger_errors te where te.uir_id = v_uir and te.repaired_at is null) then
        update public.mcdo_trigger_errors set repair_failed_at = now() where uir_id = v_uir and repaired_at is null;
      else
        insert into public.mcdo_trigger_errors (uir_id, sqlstate, repair_failed_at) values (v_uir, v_state, now());
      end if;
    end loop;
    if cardinality(v_excl) + cardinality(v_skip) = v_before then raise; end if;   -- nothing new to exclude or skip: the retry would fail the same way
  end;
  end loop;
  return jsonb_build_object('inserted', v_ins, 'to_not_eligible', v_ne, 'to_received', v_rec, 'flagged_locked', v_flag,
                            'client_changed', v_changed, 'client_unresolved', v_count <> 1,
                            'trigger_repaired', v_rep, 'trigger_repair_failed', v_repfail);
end
$fn$;
revoke all on function public.mcdo_reconcile() from public, anon, authenticated;
grant execute on function public.mcdo_reconcile() to service_role;
