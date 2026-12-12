-- docs/runbooks/2026-12-28-mcdo-roving-rollback.sql
-- ROLLBACK of supabase/migrations/20261228100200_mcdo_roving_stores.sql. OWNER-RUN ONLY, on the owner's go. Never `supabase db push`.
--
-- THIS FILE HAS NO BEGIN / COMMIT. It is ONE transaction body: the apply wrapper adds `begin; <this file>; commit;` (the apply route runs it as one
-- transaction), and a rehearsal wraps it itself in `begin; <this file>; rollback;`. Dry-run first. Any raise below rolls everything back.
--
-- WHICH CASE. Check first (three counts, read-only):
--   select count(*) from public.mcdo_roving_stores;
--   select count(*) from public.guard_uirs where mcdo_store_id is not null;
--   select count(*) from public.uir_mcdo_sends where hold_reasons @> array['no_roving_pick'];
-- All 0 (PRE-USE): the steps that clear data find nothing; the file is the plain structural revert.
-- LATER ROLLBACKS FIRST, newest first (the 01-16 and 01-08 ones refuse to run out of order, see their headers; the 01-12 one has no guard, so keep this order by hand): docs/runbooks/2027-01-22-mcdo-import-commit-audit-rollback.sql (20270122110200; wait until no import notice is owed and roll the app back first: it refuses while one is), then
--   docs/runbooks/2027-01-20-mcdo-import-fence-rollback.sql (20270120130000; refuses while the 12-argument mcdo_import_commit exists), then
--   docs/runbooks/2027-01-20-mcdo-import-commit-rollback.sql (20270120110000), then
--   docs/runbooks/2027-01-18-mcdo-save-expected-rollback.sql (20270118150000), then
--   docs/runbooks/2027-01-16-mcdo-roving-lock-order-rollback.sql, then
--   docs/runbooks/2027-01-12-mcdo-store-edit-keeps-unchanged-rollback.sql, then docs/runbooks/2027-01-08-mcdo-keep-unchanged-pick-held-rollback.sql, THEN this file. The later
--   migrations replace bodies this file restores (mcdo_save_store, mcdo_link_store, mcdo_unlink_store, mcdo_delete_stores, mcdo_apply_state_rules); running this file over
--   them would leave bodies of different eras behind.
-- ORDER, in BOTH cases: (0) REVERT THE APP DEPLOY FIRST, then run this file. The deployed app reads mcdo_roving_stores on every Reconcile load and in the store-import
--   undo (a missing table makes Reconcile fail to load and the undo refuse), so a database-first rollback breaks both even when no list exists yet.
-- Any count above 0 (POST-USE) adds to that: (0) REVERT THE APP DEPLOY FIRST. The worker classifies and sweeps BEFORE it checks send_paused_at, so
--   pausing does not stop it writing 'no_roving_pick' holds; the reverted app never writes them and has no list or pick writer (its sweep relabels roving
--   rows 'no_store_link'). Wait for the in-flight worker run to end (lease expiry), make no Reconcile edits and NO store-import undo from the app revert
--   until this file has run (with the picks cleared below the RESTRICT foreign key can no longer strand the old app's import undo; before that it can).
--   Then run this file. If the zero-hold assertion (step 7) raises because a pre-revert sweep left a 'no_roving_pick' row, rerun after the next sweep.
--   The decisions survive in backups.mcdo_roving_rollback_list and backups.mcdo_roving_rollback_picks.
--   ROLL FORWARD (after this file). The backups hold exactly ONE batch: step 1 refuses to run over an earlier batch that was never restored, and (c) clears the batch
--   it restored, so a second recovery can never bring back stale entries. The migration 20261228100200 is re-runnable from this state (the column and index are
--   IF NOT EXISTS, every function CREATE OR REPLACE; only the table is created). The owner does, in this order:
--   (a) restore the picks FIRST, before the migration, while the old trigger bodies are in place (they ignore the pick column, so no sent report gets
--       edited_after_send set: sent rows keep their state and flags). ONE transaction (begin; ...; commit;), the pick stores key-shared first (the store rows come before the report rows, like mcdo_link_store / mcdo_save_store), then the reports locked ascending like step 4:
--         select 1 from public.mcdo_stores s where s.id in (select mcdo_store_id from backups.mcdo_roving_rollback_picks) order by s.id for key share;
--         select 1 from public.guard_uirs g where g.id in (select uir_id from backups.mcdo_roving_rollback_picks) order by g.id for no key update;
--         update public.guard_uirs g set mcdo_store_id = b.mcdo_store_id from backups.mcdo_roving_rollback_picks b where g.id = b.uir_id and g.mcdo_store_id is null and exists (select 1 from public.mcdo_stores s where s.id = b.mcdo_store_id);
--       A pick whose store was deleted while rolled back (the reverted app's import undo can) is skipped here, not restored: restoring it would fail the foreign key.
--   (b) re-apply the migration 20261228100200, then 20270108100600, 20270112100500, 20270116100200, 20270118150000, 20270120110000, 20270120130000 and 20270122110200, in filename order (each is a CREATE OR REPLACE of bodies this file reverted, or an additive object that must exist before the app is deployed again; re-applying 20270120130000 puts the import fence back, so repeat the cutover in its rollback file's ROLL-FORWARD note before the app deploy).
--   (c) ONE transaction (begin; ...; commit;): the list rows of posts that are STILL roving (a post reclassified or linked while rolled back keeps no list), the
--       re-decision of the restored reports (an empty array, never NULL: NULL means every send), then clear the restored batch. List entries whose store was deleted
--       while rolled back are skipped, and a creator whose profile was deleted meanwhile is restored as NULL (either foreign key would abort the whole insert). The stores of the backup are key-shared ascending first (#2550: a link or save holds a store row and then wants its post), then the posts of the backup are locked ascending, so the insert's snapshot
--       sees any reclassification that committed meanwhile:
--         select 1 from public.mcdo_stores s where s.id in (select mcdo_store_id from backups.mcdo_roving_rollback_list) order by s.id for key share;
--         select 1 from public.detachments d where d.id in (select detachment_id from backups.mcdo_roving_rollback_list) order by d.id for no key update;
--         insert into public.mcdo_roving_stores (detachment_id, mcdo_store_id, created_by, created_at) select b.detachment_id, b.mcdo_store_id, pr.id, b.created_at from backups.mcdo_roving_rollback_list b left join public.profiles pr on pr.id = b.created_by where exists (select 1 from public.mcdo_detachment_recon r where r.detachment_id = b.detachment_id and r.classification = 'roving') and exists (select 1 from public.mcdo_stores s where s.id = b.mcdo_store_id) on conflict do nothing;
--         select public.invalidate_mcdo_sends(p_uir_ids => coalesce((select array_agg(uir_id order by uir_id) from backups.mcdo_roving_rollback_picks), '{}'::uuid[]), p_reason => 'roving_restore');
--         delete from backups.mcdo_roving_rollback_list;
--         delete from backups.mcdo_roving_rollback_picks;
--   (d) read-only catalog check, BEFORE the app is deployed again; it must return true:
--         select (select p.prosrc like '%mcdo_lock_send_rows(%' and p.prosrc like '%app.mcdo_store_edit%' and p.prosrc like '%p_check_expected%' from pg_proc p where p.oid = to_regprocedure('public.mcdo_save_store(uuid,uuid,jsonb,text,uuid,uuid,uuid,boolean)'))
--            and to_regprocedure('public.mcdo_save_store(uuid,uuid,jsonb,text,uuid,uuid)') is null
--            and to_regprocedure('public.mcdo_import_commit(uuid,uuid,integer,uuid,jsonb,jsonb,jsonb,jsonb,jsonb,uuid,jsonb,jsonb)') is not null
--            and to_regprocedure('public.mcdo_import_revert(uuid,uuid,uuid,jsonb)') is not null
--            and exists (select 1 from pg_trigger t where t.tgrelid = 'public.mcdo_store_imports'::regclass and t.tgname = 'mcdo_store_imports_fence_trg' and t.tgenabled = 'O')
--            and (select p.prosrc like '%v_locked%' from pg_proc p where p.oid = to_regprocedure('public.mcdo_link_store(uuid,uuid,uuid,boolean)'))
--            and (select p.prosrc like '%SELECT p_store_id AS id%' from pg_proc p where p.oid = to_regprocedure('public.mcdo_unlink_store(uuid,uuid,uuid,timestamptz,jsonb)'))
--            and (select l.lanname = 'plpgsql' from pg_proc p join pg_language l on l.oid = p.prolang where p.oid = to_regprocedure('public.mcdo_delete_stores(uuid[])'))
--            and (select p.prosrc like '%app.mcdo_store_edit%' from pg_proc p where p.oid = to_regprocedure('public.mcdo_edit_roving_store(uuid,uuid,uuid,boolean,uuid)'))
--            and (select p.prosrc like '%r.chain_group is not distinct from v_group%' from pg_proc p where p.oid = to_regprocedure('public.mcdo_apply_state_rules(uuid,text,boolean,boolean,boolean,uuid)'))
--            and has_function_privilege('service_role', 'public.mcdo_lock_send_rows(uuid[])', 'execute')
--            and not has_function_privilege('authenticated', 'public.mcdo_lock_send_rows(uuid[])', 'execute') and not has_function_privilege('anon', 'public.mcdo_lock_send_rows(uuid[])', 'execute');
--       false means a later migration was not re-applied (or in the wrong order): re-apply it before the app goes back.
--   and only then deploy the app again.
--
-- WHAT IT DOES, in order:
--   1. BACK UP the list and every pick into the private `backups` schema (no grants to anon / authenticated); refuses to run over an unrestored earlier batch.
--   2. Re-create the three old bodies (mcdo_apply_state_rules, guard_uirs_mcdo_send_sync_upd from 20261210100000; mcdo_recon_franchise_reset from 20261226100000),
--      grants restated. The guard trigger functions are NEUTRALISED by create-or-replace, never dropped (the apply route can refuse a top-level DROP TRIGGER on
--      guard_uirs): the insert guard gets a body that ALWAYS nulls the pick (the column stays inert); the KEEP guard STAYS ACTIVE (the column stays
--      write-protected; dropping the column and its foreign key is the owner's later follow-up, it needs ACCESS EXCLUSIVE on guard_uirs). stores_mcdo_post_move
--      gets a no-op body.
--   3. Collect the ids of sends with 'no_roving_pick', a 'store:%' chain group, or a UIR with a pick.
--   4. Clear every pick (pre-locked ascending) and delete the list.
--   5. ONE invalidate_mcdo_sends over the collected ids (the old rules re-decide: no_store_link, post-keyed chains); an empty collection is an empty array,
--      never NULL (NULL means every send).
--   6. Drop the new RPCs and helpers and the table; 7. ASSERT zero 'no_roving_pick' sends (ALL rows), zero 'store:%' chain groups among unlocked rows and zero
--      picks, then restore the old hold-reasons check.
set local lock_timeout = '5s';

-- 1.
create schema if not exists backups;
revoke all on schema backups from public, anon, authenticated;
grant usage on schema backups to service_role;
create table if not exists backups.mcdo_roving_rollback_list as select now() as backed_up_at, l.* from public.mcdo_roving_stores l with no data;
create table if not exists backups.mcdo_roving_rollback_picks (backed_up_at timestamptz not null, uir_id uuid not null, mcdo_store_id uuid not null);
revoke all on backups.mcdo_roving_rollback_list from public, anon, authenticated;
revoke all on backups.mcdo_roving_rollback_picks from public, anon, authenticated;
do $backup$
begin
  if exists (select 1 from backups.mcdo_roving_rollback_list) or exists (select 1 from backups.mcdo_roving_rollback_picks) then
    raise exception 'roving rollback: backups.mcdo_roving_rollback_* still holds an earlier batch; restore it (roll forward) or clear it deliberately first' using errcode = 'P0001';
  end if;
end
$backup$;
insert into backups.mcdo_roving_rollback_list select now(), l.* from public.mcdo_roving_stores l;
insert into backups.mcdo_roving_rollback_picks select now(), g.id, g.mcdo_store_id from public.guard_uirs g where g.mcdo_store_id is not null;

-- 2. the old bodies (copied verbatim from the migrations named above)
create or replace function public.mcdo_apply_state_rules(
  p_uir uuid, p_source text, p_sent_changed boolean, p_type_changed boolean, p_force boolean, p_client uuid default null
) returns text
language plpgsql security definer set search_path = public, pg_temp as $fn$
declare
  g          public.guard_uirs%rowtype;
  r          public.uir_mcdo_sends%rowtype;
  st         public.mcdo_form_settings%rowtype;
  v_has      boolean;
  v_client   uuid;
  v_elig     boolean;
  v_enter    boolean;
  v_day      date;
  v_group    text;
  v_op       text;
  v_ai_exc   boolean;
  v_lane     text;
  v_recon    boolean := (p_source = 'reconcile');
begin
  select * into g from public.guard_uirs where id = p_uir;
  if not found then return null; end if;

  select * into r from public.uir_mcdo_sends where uir_id = p_uir for update;
  v_has := found;
  if not v_has then
    -- plain read first: most guard_uirs edits are for other clients
    select s.mcdo_client_id into v_client from public.mcdo_form_settings s;
    v_client := coalesce(p_client, v_client);
    if v_client is null or g.client_id is distinct from v_client then return null; end if;
  end if;

  select * into st from public.mcdo_form_settings;
  if not found then return null; end if;
  v_client := coalesce(p_client, st.mcdo_client_id);

  -- guard_uirs.client_id is nullable: a NULL must read as "not eligible", never as an unknown that skips an `if not (...)`
  v_elig := coalesce(v_client is not null and g.client_id = v_client and g.review_status = 'approved' and g.deleted_at is null, false);
  v_day := (g.incident_date at time zone 'Asia/Manila')::date;
  v_group := case when v_elig then public.mcdo_chain_group(g.detachment_id, g.risk_category, g.incident_type) end;

  if not v_has then
    if not v_elig then return null; end if;
    v_lane := case when st.new_enabled_at is not null
                    and (case when v_recon then coalesce(g.approved_at, g.created_at) else now() end) >= st.new_enabled_at
                   then 'new' else 'backlog' end;
    insert into public.uir_mcdo_sends (uir_id, lane, state, ready_at, approved_by, incident_day, filed_at, chain_group)
    values (p_uir, v_lane, 'received', case when v_recon then now() else now() + interval '60 seconds' end,
            case when v_recon then null else auth.uid() end, v_day, g.created_at, v_group);
    insert into public.uir_mcdo_send_events (uir_id, from_state, to_state, actor, source, detail)
    values (p_uir, null, 'received', auth.uid(), p_source, jsonb_build_object('lane', v_lane));
    perform public.mcdo_chain_dirty_queue(array[v_group]);
    return 'received';
  end if;

  -- Locked rows never move: flags only.
  if public.mcdo_row_locked(p_uir, r.state) then
    update public.uir_mcdo_sends
       set edited_after_send = edited_after_send or (p_sent_changed and not p_force),
           ineligible_after_send = not v_elig,
           updated_at = now()
     where uir_id = p_uir
       and (edited_after_send is distinct from (edited_after_send or (p_sent_changed and not p_force))
            or ineligible_after_send is distinct from (not v_elig));
    return null;
  end if;

  if not v_elig then
    if r.state = 'not_eligible' then return null; end if;
    update public.uir_mcdo_sends set
      state = 'not_eligible', input_rev = input_rev + 1, prepared_input_rev = null, hold_reasons = '{}', held_checked_at = null,
      chain_group = null, chain_generation = null, chain_first_uir_id = null, repeat_of_uir_id = null, is_update = false,
      ai_tidy = null, ai_op_id = null, ai_failures = 0, ai_suggested_type = null, ai_type_asked_at = null, claim_id = null, claimed_at = null,
      next_attempt_at = null, last_error_code = null, mapping_version = null, store_hash = null, definition_hash = null,
      updated_at = now()
     where uir_id = p_uir;
    insert into public.uir_mcdo_send_events (uir_id, from_state, to_state, actor, source)
    values (p_uir, r.state, 'not_eligible', auth.uid(), p_source);
    perform public.mcdo_chain_dirty_queue(array[r.chain_group]);
    return 'not_eligible';
  end if;

  v_enter := (r.state = 'not_eligible');
  v_op := nullif(current_setting('app.mcdo_presend_op', true), '');
  v_ai_exc := v_op is not null and r.ai_op_id is not null and r.ai_op_id::text = v_op and r.state = 'awaiting_ai'
              and not v_enter and not p_force;

  if v_ai_exc then
    -- the AI apply RPC edits the text itself: bump input_rev, keep the row where it is (the RPC queues it in the same transaction)
    update public.uir_mcdo_sends set input_rev = input_rev + 1, incident_day = v_day, filed_at = g.created_at, chain_group = v_group,
           updated_at = now()
     where uir_id = p_uir;
    return null;
  end if;

  if not (v_enter or p_force or p_sent_changed) then return null; end if;

  update public.uir_mcdo_sends set
    state = 'received', input_rev = input_rev + 1, prepared_input_rev = null, hold_reasons = '{}', held_checked_at = null,
    incident_day = v_day, filed_at = g.created_at, chain_group = v_group, chain_generation = null, chain_first_uir_id = null,
    repeat_of_uir_id = null, is_update = false, ai_tidy = null, ai_op_id = null, ai_failures = 0, ai_suggested_type = null, ai_type_asked_at = null,
    claim_id = null, claimed_at = null, next_attempt_at = null, last_error_code = null, mapping_version = null,
    store_hash = null, definition_hash = null,
    override_mcdo_type = case when p_type_changed then null else override_mcdo_type end,
    override_by        = case when p_type_changed then null else override_by end,
    ready_at    = case when v_enter then (case when v_recon then now() else now() + interval '60 seconds' end) else ready_at end,
    approved_by = case when v_enter then (case when v_recon then null else auth.uid() end) else approved_by end,
    lane        = case when v_enter and not v_recon then
                    (case when st.new_enabled_at is not null and now() >= st.new_enabled_at then 'new' else 'backlog' end)
                  else lane end,
    updated_at = now()
   where uir_id = p_uir;
  insert into public.uir_mcdo_send_events (uir_id, from_state, to_state, actor, source, detail)
  values (p_uir, r.state, 'received', auth.uid(), p_source, case when v_enter then jsonb_build_object('entering', true) end);

  -- old and new group together, sorted: two opposite moves can no longer take the two markers in opposite orders (C5)
  perform public.mcdo_chain_dirty_queue(array[r.chain_group, v_group]);
  return 'received';
end
$fn$;

create or replace function public.guard_uirs_mcdo_send_sync_upd() returns trigger
language plpgsql security definer set search_path = public, pg_temp as $fn$
declare
  v_rows jsonb;
begin
  select coalesce(jsonb_agg(jsonb_build_object(
           'id', n.id,
           'sent', ((o.who_text, o.what_text, o.when_text, o.where_text, o.why_text, o.how_text, o.risk_category, o.incident_type,
                     o.store_id, o.detachment_id, o.incident_date, o.guard_id, o.client_id, o.filed_at)
                    is distinct from
                    (n.who_text, n.what_text, n.when_text, n.where_text, n.why_text, n.how_text, n.risk_category, n.incident_type,
                     n.store_id, n.detachment_id, n.incident_date, n.guard_id, n.client_id, n.filed_at)),
           'type', ((o.risk_category, o.incident_type) is distinct from (n.risk_category, n.incident_type))) order by n.id), '[]'::jsonb)
    into v_rows
    from new_rows n join old_rows o on o.id = n.id
   where (o.who_text, o.what_text, o.when_text, o.where_text, o.why_text, o.how_text, o.risk_category, o.incident_type,
          o.store_id, o.detachment_id, o.incident_date, o.guard_id, o.client_id, o.review_status, o.deleted_at, o.filed_at)
         is distinct from
         (n.who_text, n.what_text, n.when_text, n.where_text, n.why_text, n.how_text, n.risk_category, n.incident_type,
          n.store_id, n.detachment_id, n.incident_date, n.guard_id, n.client_id, n.review_status, n.deleted_at, n.filed_at);
  if v_rows = '[]'::jsonb then return null; end if;
  perform public.mcdo_sync_guard_rows(v_rows);
  return null;
end
$fn$;

create or replace function public.mcdo_recon_franchise_reset() returns trigger
language plpgsql security definer set search_path = public, pg_temp as $fn$
declare
  v_old text;
  v_new text;
  v_det uuid;
begin
  v_old := case when TG_OP <> 'INSERT' then OLD.classification end;
  v_new := case when TG_OP <> 'DELETE' then NEW.classification end;
  if v_old is not distinct from v_new then return null; end if;
  if coalesce(v_old, '') <> 'franchise' and coalesce(v_new, '') <> 'franchise' then return null; end if;
  v_det := case when TG_OP = 'DELETE' then OLD.detachment_id else NEW.detachment_id end;
  -- the FK cascade of a deleted post: the detachments row is already gone, so there is nothing to reset
  if not exists (select 1 from public.detachments d where d.id = v_det) then return null; end if;
  perform public.invalidate_mcdo_sends(p_detachment_id => v_det, p_reason => 'franchise');
  return null;
end
$fn$;

revoke all on function public.mcdo_apply_state_rules(uuid, text, boolean, boolean, boolean, uuid) from public, anon, authenticated;
revoke all on function public.guard_uirs_mcdo_send_sync_upd() from public, anon, authenticated;
grant execute on function public.mcdo_apply_state_rules(uuid, text, boolean, boolean, boolean, uuid) to service_role;
grant execute on function public.guard_uirs_mcdo_send_sync_upd() to service_role;

create or replace function public.guard_uirs_mcdo_pick_insert() returns trigger
language plpgsql security invoker set search_path = public, pg_temp as $fn$
begin
  new.mcdo_store_id := null;   -- rolled back: the column is inert, no pick is ever kept
  return new;
end
$fn$;
create or replace function public.stores_mcdo_post_move() returns trigger
language plpgsql security definer set search_path = public, pg_temp as $fn$
begin return null; end
$fn$;
revoke all on function public.mcdo_recon_franchise_reset() from public, anon, authenticated;
-- mcdo_link_store and mcdo_unlink_store (20261226100000, section 7 and 8; mcdo_save_store follows them below): the roving migration re-created them (the link reads mcdo_roving_stores, the unlink
-- calls the restore helper), so the old bodies come back BEFORE the table and the helper are dropped. Same signatures; grants restated.
create or replace function public.mcdo_link_store(
  p_detachment_id uuid,
  p_client_id uuid,
  p_store_id uuid,
  p_expect_unclassified boolean DEFAULT false
) RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY INVOKER
SET search_path = public, pg_temp
SET lock_timeout = '5s'
AS $fn$
DECLARE
  v_client_id uuid;
  r record;
  v_found boolean := false;
  v_store_code text;
  v_store_det uuid;
  v_cname text;
  v_link_token timestamptz;
  v_holder_code text;
  v_holder_name text;
  v_prior_cls text;
  v_prior_note text;
  v_prior_by uuid;
  v_prior_at timestamptz;
  v_prior_recon jsonb;
BEGIN
  -- Plain read, no lock: the detachments row is only locked after the store rows (see LOCK ORDER above).
  SELECT d.client_id INTO v_client_id FROM public.detachments d WHERE d.id = p_detachment_id;
  IF v_client_id IS NULL OR v_client_id IS DISTINCT FROM p_client_id THEN
    RETURN jsonb_build_object('status', 'not_mcdo');
  END IF;

  -- Lock every involved store row, in id order. A FOR loop, not SELECT INTO: INTO fetches one row and would lock only that one.
  FOR r IN
    SELECT s.id, s.store_code, s.detachment_id
      FROM public.mcdo_stores s
     WHERE s.id = p_store_id OR s.detachment_id = p_detachment_id
     ORDER BY s.id
       FOR UPDATE
  LOOP
    IF r.id = p_store_id THEN
      v_found := true;
      v_store_code := r.store_code;
      v_store_det := r.detachment_id;
    END IF;
  END LOOP;

  IF NOT v_found THEN
    RETURN jsonb_build_object('status', 'store_not_found');
  END IF;
  IF v_store_det IS NOT NULL AND v_store_det IS DISTINCT FROM p_detachment_id THEN
    RETURN jsonb_build_object('status', 'store_taken');
  END IF;

  -- D13 (#2077): ALL the writes are one sub-block, so a unique violation on the 1:1 index rolls every one of them back. Another writer that put a
  -- DIFFERENT store on this detachment (mcdo_save_store moving a store onto it, uncommitted) is invisible to the lock statement above and to the
  -- unlink-others UPDATE below (READ COMMITTED snapshots); our link UPDATE then waits on the unique index and fails with 23505 when that writer
  -- commits. mcdo_save_store catches the same violation (D8): so do we, and answer the same refusal. The classified refusal (p_expect_unclassified) is
  -- raised from the same sub-block, after the detachments UPDATE, so it adds no lock wait before the unique-index wait above.
  BEGIN
  -- Move semantics: unlink any other store of this detachment, like mcdo_unlink_store (flag cleared only where it is still
    -- 'Eaglewatch'). Done before the link so the 1:1 partial unique index on detachment_id is never violated.
    UPDATE public.mcdo_stores
       SET detachment_id = NULL,
           agency = CASE WHEN agency = 'Eaglewatch' THEN NULL ELSE agency END,
           updated_at = now()
     WHERE detachment_id = p_detachment_id AND id <> p_store_id;

    UPDATE public.mcdo_stores
       SET detachment_id = p_detachment_id, agency = 'Eaglewatch', updated_at = now()
     WHERE id = p_store_id;

    -- detachments has no updated_at.
    UPDATE public.detachments SET store_code = v_store_code WHERE id = p_detachment_id;

    -- The UPDATE above holds the detachments row lock, so a classification committed while this call waited is seen here (READ COMMITTED takes a fresh snapshot
    -- per statement) and one committing later waits on that lock. Refused: any classification when the caller expects an unclassified post (queue links), and a
    -- franchise post whatever the flag says (a franchise decision is never erased by a link). The private exception rolls every write of this block back.
    IF EXISTS (SELECT 1 FROM public.mcdo_detachment_recon rc
                WHERE rc.detachment_id = p_detachment_id AND (p_expect_unclassified OR rc.classification = 'franchise')) THEN
      RAISE EXCEPTION 'mcdo_link_store: post already classified';
    END IF;

    -- The recon row this link replaces is captured by the DELETE itself (RETURNING), under the locks this call already holds, so no read made earlier by
    -- the app can differ from what was deleted. A franchise row never reaches this DELETE (refused above), so the franchise trigger (trg_mcdo_recon_franchise_reset)
    -- does not fire on it; the DELETE is still the block's last lock-taking statement (F7).
    DELETE FROM public.mcdo_detachment_recon WHERE detachment_id = p_detachment_id
    RETURNING classification, note, reviewed_by, reviewed_at INTO v_prior_cls, v_prior_note, v_prior_by, v_prior_at;

  EXCEPTION
  WHEN raise_exception THEN
    -- Only this block's own refusal is answered; any other raise_exception (a trigger's) is a real error. Every write above was rolled back with the block:
    -- the post's recon row (any classification) is untouched.
    IF SQLERRM IS DISTINCT FROM 'mcdo_link_store: post already classified' THEN
      RAISE;
    END IF;
    RETURN jsonb_build_object('status', 'classified');
  WHEN unique_violation THEN
    GET STACKED DIAGNOSTICS v_cname = CONSTRAINT_NAME;
    IF v_cname IS DISTINCT FROM 'mcdo_stores_detachment_id_uq' THEN
      RAISE;   -- any OTHER unique violation is a real error
    END IF;
    -- Every write above was rolled back with this block. Read who won (a fresh snapshot; they may even have unlinked again, then null).
    SELECT s.store_code, s.store_name INTO v_holder_code, v_holder_name
      FROM public.mcdo_stores s WHERE s.detachment_id = p_detachment_id AND s.id <> p_store_id;
    RETURN jsonb_build_object('status', 'detachment_taken', 'taken_by_code', v_holder_code, 'taken_by_name', v_holder_name);
  END;

  -- v_store_det is the store's link as read UNDER the row lock above: null when this call linked it, p_detachment_id when it was already linked
  -- to this detachment (a repeat or a concurrent identical link). The caller undoes a link only when this call made it (prior is null).
  -- link_token: the store row's updated_at after every write above (an after-trigger may have touched the row), read under the row lock still held, so it is
  -- the value this call left. mcdo_unlink_store(.., p_expected_updated_at) undoes only while the row still carries it.
  SELECT s.updated_at INTO v_link_token FROM public.mcdo_stores s WHERE s.id = p_store_id;
  -- prior_recon: null when the post had no recon row, else {classification, note, reviewed_by, reviewed_at}: what the closed-store compensation hands back to
  -- mcdo_unlink_store(.., p_restore_recon) so a refused link does not erase the post's earlier classification (a franchise row is never deleted by a link).
  v_prior_recon := CASE WHEN v_prior_cls IS NULL THEN NULL
                        ELSE jsonb_build_object('classification', v_prior_cls, 'note', v_prior_note, 'reviewed_by', v_prior_by, 'reviewed_at', v_prior_at) END;
  RETURN jsonb_build_object('status', 'ok', 'store_id', p_store_id, 'store_code', v_store_code, 'prior_detachment_id', v_store_det, 'link_token', v_link_token, 'prior_recon', v_prior_recon);
END
$fn$;
create or replace function public.mcdo_unlink_store(
  p_detachment_id uuid,
  p_client_id uuid,
  p_store_id uuid DEFAULT NULL,
  p_expected_updated_at timestamptz DEFAULT NULL,
  p_restore_recon jsonb DEFAULT NULL
) RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY INVOKER
SET search_path = public, pg_temp
SET lock_timeout = '5s'
AS $fn$
DECLARE
  v_client_id uuid;
  v_store_id uuid;
  v_store_code text;
  v_updated_at timestamptz;
BEGIN
  IF p_expected_updated_at IS NOT NULL AND p_store_id IS NULL THEN
    RETURN jsonb_build_object('status', 'bad_input');
  END IF;
  -- p_restore_recon is the token undo's compensation only (pair mode + token): without both it is refused and nothing is written.
  IF p_restore_recon IS NOT NULL AND (p_expected_updated_at IS NULL OR p_store_id IS NULL OR jsonb_typeof(p_restore_recon) <> 'object') THEN
    RETURN jsonb_build_object('status', 'bad_input');
  END IF;

  -- Plain read, no lock: the detachments row is only locked after the store row (see LOCK ORDER in 20261124100000).
  SELECT d.client_id INTO v_client_id FROM public.detachments d WHERE d.id = p_detachment_id;
  IF v_client_id IS NULL OR v_client_id IS DISTINCT FROM p_client_id THEN
    RETURN jsonb_build_object('status', 'not_mcdo');
  END IF;

  -- The store row, locked FIRST. Pair mode names the store; detachment mode finds it through the 1:1 partial unique index.
  -- Either way the WHERE is re-checked after any wait, so a store moved meanwhile matches nothing (and updated_at is the value after that wait).
  SELECT s.id, s.store_code, s.updated_at INTO v_store_id, v_store_code, v_updated_at
    FROM public.mcdo_stores s
   WHERE s.detachment_id = p_detachment_id
     AND (p_store_id IS NULL OR s.id = p_store_id)
   FOR UPDATE;
  IF v_store_id IS NULL THEN
    RETURN jsonb_build_object('status', 'not_linked');
  END IF;

  -- The guard: the pair is linked but the row was written since the caller's link (unlinked and linked again by someone else, or edited): not ours to undo.
  IF p_expected_updated_at IS NOT NULL AND v_updated_at IS DISTINCT FROM p_expected_updated_at THEN
    RETURN jsonb_build_object('status', 'changed');
  END IF;

  -- Unlink + drop the Eaglewatch flag the link set (never any other agency). The row is locked, so reading agency here is race-free.
  UPDATE public.mcdo_stores
     SET detachment_id = NULL,
         agency = CASE WHEN agency = 'Eaglewatch' THEN NULL ELSE agency END,
         updated_at = now()
   WHERE id = v_store_id;

  -- detachments has no updated_at. Only the code this store set; a different (or already null) code is left alone.
  UPDATE public.detachments SET store_code = NULL
   WHERE id = p_detachment_id AND store_code = v_store_code;

  -- Restore the recon row the refused link deleted (mcdo_link_store's prior_recon), in THIS transaction. The detachments update above is conditional (only a
  -- code this store set), so the lock is taken explicitly: FOR NO KEY UPDATE, the strength mcdo_change_classification holds, BEFORE the
  -- insert (F7). Order stays mcdo_stores -> detachments -> (trigger) guard_uirs -> sends. The insert fires trg_mcdo_recon_franchise_reset, so a restored
  -- franchise row resets the post's unlocked sends here. An invalid classification raises (23514) and the whole undo rolls back with it. ON CONFLICT DO
  -- NOTHING: a row that already exists is a newer decision and is kept.
  IF p_restore_recon IS NOT NULL THEN
    PERFORM 1 FROM public.detachments d WHERE d.id = p_detachment_id FOR NO KEY UPDATE;
    INSERT INTO public.mcdo_detachment_recon (detachment_id, classification, note, reviewed_by, reviewed_at)
    VALUES (p_detachment_id, p_restore_recon ->> 'classification', p_restore_recon ->> 'note',
            nullif(p_restore_recon ->> 'reviewed_by', '')::uuid, coalesce(nullif(p_restore_recon ->> 'reviewed_at', '')::timestamptz, now()))
    ON CONFLICT (detachment_id) DO NOTHING;
  END IF;

  RETURN jsonb_build_object('status', 'ok', 'store_id', v_store_id, 'store_code', v_store_code);
END
$fn$;
-- mcdo_save_store (20261226100000, section 7b): the roving migration re-created it (it reads mcdo_roving_stores and re-decides the posts' reports in its own
-- transaction), so the old body comes back BEFORE the table is dropped. Same signature; grants restated.
CREATE OR REPLACE FUNCTION public.mcdo_save_store(
  p_store_id uuid,
  p_client_id uuid,
  p_fields jsonb,
  p_link text,
  p_detachment_id uuid,
  p_editor uuid
) RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY INVOKER
SET search_path = public, pg_temp
SET lock_timeout = '5s'
AS $fn$
DECLARE
  v_fields jsonb := coalesce(p_fields, '{}'::jsonb);
  v_client_id uuid;
  r record;
  v_found boolean := false;
  v_cur_det uuid;
  v_cur_agency text;
  v_holder boolean := false;
  v_holder_code text;
  v_holder_name text;
  v_eff text;
  v_new_agency text;
  v_agency_changed boolean;
  v_final_det uuid;
  v_cname text;
BEGIN
  IF p_link IS NULL OR p_link NOT IN ('keep', 'link', 'unlink') OR (p_link = 'link' AND p_detachment_id IS NULL) THEN
    RETURN jsonb_build_object('status', 'bad_input');
  END IF;

  IF p_link = 'link' THEN
    -- Plain read, no lock: the detachments row is only locked (by the store trigger) after the store rows.
    SELECT d.client_id INTO v_client_id FROM public.detachments d WHERE d.id = p_detachment_id;
    IF v_client_id IS NULL OR v_client_id IS DISTINCT FROM p_client_id THEN
      RETURN jsonb_build_object('status', 'not_mcdo');
    END IF;
  END IF;

  -- Lock the edited store and (link only) the store currently on the target, in id order, in ONE statement (a FOR loop: SELECT INTO would
  -- lock only the first row).
  FOR r IN
    SELECT s.id, s.store_code, s.store_name, s.detachment_id, s.agency
      FROM public.mcdo_stores s
     WHERE s.id = p_store_id OR (p_link = 'link' AND s.detachment_id = p_detachment_id)
     ORDER BY s.id
       FOR UPDATE
  LOOP
    IF r.id = p_store_id THEN
      v_found := true;
      v_cur_det := r.detachment_id;
      v_cur_agency := r.agency;
    ELSE
      v_holder := true;
      v_holder_code := r.store_code;
      v_holder_name := r.store_name;
    END IF;
  END LOOP;

  IF NOT v_found THEN
    RETURN jsonb_build_object('status', 'store_not_found');
  END IF;
  IF v_holder THEN
    RETURN jsonb_build_object('status', 'detachment_taken', 'taken_by_code', v_holder_code, 'taken_by_name', v_holder_name);
  END IF;

  -- A link to the detachment the store is already on is a fields-only save.
  v_eff := CASE WHEN p_link = 'link' AND v_cur_det IS NOT DISTINCT FROM p_detachment_id THEN 'keep' ELSE p_link END;

  v_new_agency := CASE
    WHEN v_fields ? 'agency' THEN v_fields ->> 'agency'
    WHEN v_eff = 'link' THEN 'Eaglewatch'
    WHEN v_eff = 'unlink' THEN CASE WHEN v_cur_agency = 'Eaglewatch' THEN NULL ELSE v_cur_agency END
    ELSE v_cur_agency
  END;
  v_agency_changed := NOT (v_fields ? 'agency') AND v_eff IN ('link', 'unlink') AND v_new_agency IS DISTINCT FROM v_cur_agency;
  v_final_det := CASE v_eff WHEN 'link' THEN p_detachment_id WHEN 'unlink' THEN NULL ELSE v_cur_det END;

  -- ONE store write; its trigger moves the copies. Another writer that put a DIFFERENT store on a free target between our read and our
  -- lock cannot be seen by the lock statement (a free detachment has no row to lock), so the 1:1 index is the arbiter (D8). The franchise
  -- refusal is raised from this same sub-block, after the store UPDATE, so the store write is rolled back with it.
  BEGIN
    UPDATE public.mcdo_stores SET
      store_name      = CASE WHEN v_fields ? 'store_name'  THEN v_fields ->> 'store_name'  ELSE store_name  END,
      region          = CASE WHEN v_fields ? 'region'      THEN v_fields ->> 'region'      ELSE region      END,
      pc              = CASE WHEN v_fields ? 'pc'          THEN v_fields ->> 'pc'          ELSE pc          END,
      om_name         = CASE WHEN v_fields ? 'om_name'     THEN v_fields ->> 'om_name'     ELSE om_name     END,
      om_phone        = CASE WHEN v_fields ? 'om_phone'    THEN v_fields ->> 'om_phone'    ELSE om_phone    END,
      om_email        = CASE WHEN v_fields ? 'om_email'    THEN v_fields ->> 'om_email'    ELSE om_email    END,
      oc_name         = CASE WHEN v_fields ? 'oc_name'     THEN v_fields ->> 'oc_name'     ELSE oc_name     END,
      oc_phone        = CASE WHEN v_fields ? 'oc_phone'    THEN v_fields ->> 'oc_phone'    ELSE oc_phone    END,
      oc_email        = CASE WHEN v_fields ? 'oc_email'    THEN v_fields ->> 'oc_email'    ELSE oc_email    END,
      rgm_name        = CASE WHEN v_fields ? 'rgm_name'    THEN v_fields ->> 'rgm_name'    ELSE rgm_name    END,
      rgm_contact     = CASE WHEN v_fields ? 'rgm_contact' THEN v_fields ->> 'rgm_contact' ELSE rgm_contact END,
      rgm_email       = CASE WHEN v_fields ? 'rgm_email'   THEN v_fields ->> 'rgm_email'   ELSE rgm_email   END,
      agency          = v_new_agency,
      detachment_id   = v_final_det,
      manually_edited = true,
      edited_by       = p_editor,
      edited_at       = now(),
      updated_at      = now()
    WHERE id = p_store_id;

    -- The store UPDATE's code-sync trigger holds the detachments row lock, so a classification committed while this call waited is seen here (a fresh READ
    -- COMMITTED snapshot per statement) and one committing later waits on that lock. A real link to a franchise post is refused: a franchise decision is never
    -- erased by a link. The private exception rolls the store write (and the trigger's copies) back with this block.
    IF v_eff = 'link' AND EXISTS (SELECT 1 FROM public.mcdo_detachment_recon rc
                                   WHERE rc.detachment_id = p_detachment_id AND rc.classification = 'franchise') THEN
      RAISE EXCEPTION 'mcdo_save_store: post is franchise';
    END IF;
  EXCEPTION
  WHEN raise_exception THEN
    -- Only this block's own refusal is answered; any other raise_exception (a trigger's) is a real error. Nothing was written.
    IF SQLERRM IS DISTINCT FROM 'mcdo_save_store: post is franchise' THEN
      RAISE;
    END IF;
    RETURN jsonb_build_object('status', 'classified');
  WHEN unique_violation THEN
    GET STACKED DIAGNOSTICS v_cname = CONSTRAINT_NAME;
    IF v_cname IS DISTINCT FROM 'mcdo_stores_detachment_id_uq' THEN
      RAISE;   -- any OTHER unique index (mcdo_stores_code_name_uq on a store_name patch) is a real error
    END IF;
    -- The update was rolled back with this block. Read who won (a fresh snapshot; they may even have unlinked again, then null).
    SELECT s.store_code, s.store_name INTO v_holder_code, v_holder_name
      FROM public.mcdo_stores s WHERE s.detachment_id = p_detachment_id AND s.id <> p_store_id;
    RETURN jsonb_build_object('status', 'detachment_taken', 'taken_by_code', v_holder_code, 'taken_by_name', v_holder_name);
  END;

  -- A real link retires the "intentionally unlinked" classification (a no-op link, v_eff = keep, leaves it). A franchise row never gets here (refused above).
  IF v_eff = 'link' THEN
    DELETE FROM public.mcdo_detachment_recon WHERE detachment_id = p_detachment_id;
  END IF;

  RETURN jsonb_build_object(
    'status', 'ok',
    'agency', v_new_agency,
    'detachment_id', v_final_det,
    'prior_detachment_id', v_cur_det,
    'agency_changed', v_agency_changed
  );
END
$fn$;
revoke all on function public.mcdo_save_store(uuid, uuid, jsonb, text, uuid, uuid) from public, anon, authenticated;
grant execute on function public.mcdo_save_store(uuid, uuid, jsonb, text, uuid, uuid) to service_role;
revoke all on function public.mcdo_link_store(uuid, uuid, uuid, boolean) from public, anon, authenticated;
revoke all on function public.mcdo_unlink_store(uuid, uuid, uuid, timestamptz, jsonb) from public, anon, authenticated;
grant execute on function public.mcdo_link_store(uuid, uuid, uuid, boolean) to service_role;
grant execute on function public.mcdo_unlink_store(uuid, uuid, uuid, timestamptz, jsonb) to service_role;

-- 3.
create temp table _mcdo_roving_rb_ids on commit drop as
  select s.uir_id from public.uir_mcdo_sends s join public.guard_uirs g on g.id = s.uir_id
   where s.hold_reasons @> array['no_roving_pick'] or s.chain_group like 'store:%' or g.mcdo_store_id is not null;

-- 4. (the sync trigger now has the OLD body, which does not watch the pick; the keep guard passes for the owner role)
select 1 from public.guard_uirs where mcdo_store_id is not null order by id for no key update;
update public.guard_uirs set mcdo_store_id = null where mcdo_store_id is not null;
delete from public.mcdo_roving_stores;

-- 5.
select public.invalidate_mcdo_sends(
  p_uir_ids => coalesce((select array_agg(i.uir_id order by i.uir_id) from _mcdo_roving_rb_ids i), '{}'::uuid[]),
  p_reason => 'roving_rollback');

-- 6.
drop function public.mcdo_restore_roving_list(uuid, uuid, jsonb);
drop function public.mcdo_delete_stores(uuid[]);
drop function public.mcdo_edit_roving_store(uuid, uuid, uuid, boolean, uuid);
drop function public.mcdo_set_uir_store(uuid, uuid, uuid, uuid);
drop function public.mcdo_roving_pick_counts_by_detachment();
drop function public.mcdo_chain_group(uuid, text, text, uuid);
drop function public.mcdo_effective_pick(uuid, uuid, uuid);
drop table public.mcdo_roving_stores;

-- 7.
do $assert$
begin
  if exists (select 1 from public.uir_mcdo_sends where hold_reasons @> array['no_roving_pick']) then
    raise exception 'roving rollback: a no_roving_pick send is left (a pre-revert sweep wrote one); rerun after the next sweep' using errcode = 'P0001';
  end if;
  if exists (select 1 from public.uir_mcdo_sends s where s.chain_group like 'store:%' and not public.mcdo_row_locked(s.uir_id, s.state)) then
    raise exception 'roving rollback: an unlocked send still carries a store chain key' using errcode = 'P0001';
  end if;
  if exists (select 1 from public.guard_uirs where mcdo_store_id is not null) then
    raise exception 'roving rollback: a pick is left' using errcode = 'P0001';
  end if;
end
$assert$;
alter table public.uir_mcdo_sends drop constraint if exists uir_mcdo_sends_hold_reasons_check;
alter table public.uir_mcdo_sends add constraint uir_mcdo_sends_hold_reasons_check
  check (hold_reasons <@ array['held_type', 'no_classification', 'no_store_link', 'store_incomplete', 'store_closed', 'pc_not_in_form', 'form_changed',
                               'too_long', 'incident_time_suspect', 'ai_failed', 'incomplete_answers']::text[]);
