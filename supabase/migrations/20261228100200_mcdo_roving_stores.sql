-- 20261228100200_mcdo_roving_stores.sql
-- McDo roving posts (PR B1, database half). A roving post is one guard covering several McDo stores. This file adds the post's store list
-- (mcdo_roving_stores), the report's pick (guard_uirs.mcdo_store_id), the one SQL definition of the EFFECTIVE pick, the store-keyed repeat-chain key,
-- the two guards on the pick column, the widened recon trigger, the list and pick RPCs, and the roving held count. The app sender (Task 2) and the
-- Reconcile list editor (Task 3) of the same PR read and write only these.
--
-- DEPLOY: OWNER GO ONLY (never `supabase db push`; prod gets it through apply_migration after a dry run inside `begin; <this file>; rollback;`, outside
-- sending hours). The builder never applies it. The app code of this PR must not be deployed before it. The migration alone is harmless to the deployed app:
-- a NULL pick and an empty list change no decision and no existing answer (the new chain-key branch needs a pick; the old held count function is untouched).
-- ROLLBACK: docs/runbooks/2026-12-28-mcdo-roving-rollback.sql (read its header first: app revert BEFORE the database step once any list or pick exists).
--
-- THE EFFECTIVE PICK (defined once here, mirrored in TS by lib/mcdo-form/load.ts): guard_uirs.mcdo_store_id counts only while the report's effective post
-- (coalesce(detachment_id, its site's post)) is classified 'roving' AND the (post, store) pair is on that post's list; otherwise it is ignored (kept as history).
--
-- WHAT CHANGES, in order:
--   1. the table mcdo_roving_stores (RLS: read-all for authenticated like its neighbours; service_role reads only, every write is a DEFINER function; FKs RESTRICT so a store delete can
--      neither shrink a list nor re-point reports silently);
--   2. guard_uirs.mcdo_store_id (nullable, FK RESTRICT) and the hold reason 'no_roving_pick' in uir_mcdo_sends_hold_reasons_check;
--   3. mcdo_effective_pick, the 4-argument mcdo_chain_group ('store:<pick>|<colour>|<type>' when a pick is effective; else exactly today's key);
--   4. mcdo_apply_state_rules (20261210100000 body, ONE edit: the chain key) and guard_uirs_mcdo_send_sync_upd (the pick joins the watched and the sent tuple);
--   5. guard_uirs_mcdo_pick_insert (BEFORE INSERT: a pick that is not effective is dropped, the report still files) and guard_uirs_mcdo_pick_keep
--      (BEFORE UPDATE OF mcdo_store_id: a session role cannot change it, 42501);
--   6. mcdo_recon_franchise_reset widened to roving (leaving roving deletes the list BEFORE the re-decision); stores_mcdo_post_move (a site moving between
--      posts re-decides its fallback reports);
--   7. mcdo_edit_roving_store (list edit) and mcdo_set_uir_store (compare-and-set pick), both SECURITY DEFINER; mcdo_roving_pick_counts_by_detachment.
--
-- LOCK ORDER (20261210100000 L0-L7 + the franchise header): mcdo_stores -> detachments -> recon row -> roving rows (R, new) -> G (guard_uirs) -> S
-- (uir_mcdo_sends) -> chain marks last. Every new body states its position. mcdo_link_store and mcdo_save_store (20261226100000, sections 7 and 7b) lock the
-- mcdo_stores rows first and the detachments row second, and both DELETE the recon row of a roving post (they refuse only franchise): checked, so the
-- widened recon trigger below covers a link, a Stores-page save, a reclassification and the unlink restore with no copy of those bodies.
-- The G pre-lock in the list RPC and the recon trigger covers EVERY guard_uirs row of the post, ascending: a superset, in the same order, of what
-- invalidate_mcdo_sends then locks, so it cannot invert the order the client resync triggers use.

-- RE-RUNNABLE after the rollback runbook (docs/runbooks/2026-12-28-mcdo-roving-rollback.sql keeps guard_uirs.mcdo_store_id, its index and the three trigger
-- functions): the column and index are IF NOT EXISTS and every function is CREATE OR REPLACE. The table is the one thing the rollback drops.

-- 1. Bounded waits (ADD COLUMN and CREATE TRIGGER take short strong locks on guard_uirs; the CHECK re-validates uir_mcdo_sends).
set local lock_timeout = '5s';

-- 2. The list. Rows exist only while the post's recon classification is 'roving' (enforced by the list RPC and the recon trigger).
create table public.mcdo_roving_stores (
  detachment_id uuid not null references public.detachments(id) on delete cascade,
  mcdo_store_id uuid not null references public.mcdo_stores(id) on delete restrict,
  created_by    uuid references public.profiles(id),
  created_at    timestamptz not null default now(),
  primary key (detachment_id, mcdo_store_id)
);
create index mcdo_roving_stores_store_idx on public.mcdo_roving_stores (mcdo_store_id);
alter table public.mcdo_roving_stores enable row level security;
revoke all on public.mcdo_roving_stores from public, anon, authenticated, service_role;
grant select on public.mcdo_roving_stores to authenticated;
grant select on public.mcdo_roving_stores to service_role;   -- read-only: every write goes through a DEFINER function (the list RPC, the recon trigger, the unlink restore helper)
create policy mcdo_roving_stores_read on public.mcdo_roving_stores as permissive for select to authenticated using (true);
comment on table public.mcdo_roving_stores is
  'The McDonald''s stores a roving post covers (20261228100200). Rows exist only while the post''s mcdo_detachment_recon classification is roving. Written only by SECURITY DEFINER functions (mcdo_edit_roving_store, the recon trigger, mcdo_restore_roving_list); service_role and authenticated can only read it, like mcdo_stores. No UPDATE.';

-- 3. The report's pick. No grant change (a new column inherits the table grants); a session role cannot change it after insert (section 8).
alter table public.guard_uirs add column if not exists mcdo_store_id uuid null references public.mcdo_stores(id) on delete restrict;
create index if not exists guard_uirs_mcdo_store_idx on public.guard_uirs (mcdo_store_id) where mcdo_store_id is not null;
comment on column public.guard_uirs.mcdo_store_id is
  'The McDonald''s store a roving post''s report is about (20261228100200). Effective only while the effective post is roving and the pair is on its list (mcdo_effective_pick); otherwise kept as history.';

-- 4. The hold reason (a widening only; same name, same list plus one).
alter table public.uir_mcdo_sends drop constraint if exists uir_mcdo_sends_hold_reasons_check;
alter table public.uir_mcdo_sends add constraint uir_mcdo_sends_hold_reasons_check
  check (hold_reasons <@ array['held_type', 'no_classification', 'no_store_link', 'no_roving_pick', 'store_incomplete', 'store_closed',
                               'pc_not_in_form', 'form_changed', 'too_long', 'incident_time_suspect', 'ai_failed',
                               'incomplete_answers']::text[]);

-- 5. The effective pick: the SINGLE SQL definition (TS mirrors it). STABLE DEFINER, service_role only.
create function public.mcdo_effective_pick(p_detachment uuid, p_store_id uuid, p_mcdo_store_id uuid) returns uuid
language sql stable security definer set search_path = public, pg_temp as $fn$
  select case when p_mcdo_store_id is not null and exists (
      select 1 from public.mcdo_detachment_recon r
        join public.mcdo_roving_stores l on l.detachment_id = r.detachment_id
       where r.classification = 'roving' and l.mcdo_store_id = p_mcdo_store_id
         and r.detachment_id = coalesce(p_detachment, (select st.detachment_id from public.stores st where st.id = p_store_id))
    ) then p_mcdo_store_id end
$fn$;

-- 6. The 4-argument chain key. The 3-argument function stays (unused by the new body). A pick keys the chain by STORE, under the same "ongoing mapped
--    type" condition; no pick (or an ignored one) gives exactly the 3-argument result, so a linked non-roving post keeps today's key. Opaque in TS.
create function public.mcdo_chain_group(p_detachment uuid, p_colour text, p_type text, p_pick uuid) returns text
language sql stable set search_path = public, pg_temp as $fn$
  select case when p_pick is null then public.mcdo_chain_group(p_detachment, p_colour, p_type)
              when exists (select 1 from public.mcdo_type_mappings m
                            where m.our_colour = p_colour and m.our_type = public.mcdo_js_trim(p_type) and m.active and m.ongoing)
              then 'store:' || p_pick::text || '|' || p_colour || '|' || public.mcdo_js_trim(p_type) end
$fn$;

-- 7a. mcdo_apply_state_rules: the 20261210100000 body, ONE edit (the chain key takes the effective pick). Same signature, SET and grants.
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
  v_group := case when v_elig then public.mcdo_chain_group(g.detachment_id, g.risk_category, g.incident_type,
                                                     public.mcdo_effective_pick(g.detachment_id, g.store_id, g.mcdo_store_id)) end;   -- B1: the ONE edit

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

-- 7b. guard_uirs_mcdo_send_sync_upd: the 20261210100000 body; mcdo_store_id joins the watched tuple and the sent tuple. A pick change on an unsent row
--     re-classifies (the store changes the payload); on a sent / uncertain / dispatching row it only flags edited_after_send (the locked-row rule).
create or replace function public.guard_uirs_mcdo_send_sync_upd() returns trigger
language plpgsql security definer set search_path = public, pg_temp as $fn$
declare
  v_rows jsonb;
begin
  select coalesce(jsonb_agg(jsonb_build_object(
           'id', n.id,
           'sent', ((o.who_text, o.what_text, o.when_text, o.where_text, o.why_text, o.how_text, o.risk_category, o.incident_type,
                     o.store_id, o.detachment_id, o.incident_date, o.guard_id, o.client_id, o.filed_at, o.mcdo_store_id)
                    is distinct from
                    (n.who_text, n.what_text, n.when_text, n.where_text, n.why_text, n.how_text, n.risk_category, n.incident_type,
                     n.store_id, n.detachment_id, n.incident_date, n.guard_id, n.client_id, n.filed_at, n.mcdo_store_id)),
           'type', ((o.risk_category, o.incident_type) is distinct from (n.risk_category, n.incident_type))) order by n.id), '[]'::jsonb)
    into v_rows
    from new_rows n join old_rows o on o.id = n.id
   where (o.who_text, o.what_text, o.when_text, o.where_text, o.why_text, o.how_text, o.risk_category, o.incident_type,
          o.store_id, o.detachment_id, o.incident_date, o.guard_id, o.client_id, o.review_status, o.deleted_at, o.filed_at, o.mcdo_store_id)
         is distinct from
         (n.who_text, n.what_text, n.when_text, n.where_text, n.why_text, n.how_text, n.risk_category, n.incident_type,
          n.store_id, n.detachment_id, n.incident_date, n.guard_id, n.client_id, n.review_status, n.deleted_at, n.filed_at, n.mcdo_store_id);
  if v_rows = '[]'::jsonb then return null; end if;
  perform public.mcdo_sync_guard_rows(v_rows);
  return null;
end
$fn$;

revoke all on function public.mcdo_effective_pick(uuid, uuid, uuid) from public, anon, authenticated;
revoke all on function public.mcdo_chain_group(uuid, text, text, uuid) from public, anon, authenticated;
revoke all on function public.mcdo_apply_state_rules(uuid, text, boolean, boolean, boolean, uuid) from public, anon, authenticated;
revoke all on function public.guard_uirs_mcdo_send_sync_upd() from public, anon, authenticated;
grant execute on function public.mcdo_effective_pick(uuid, uuid, uuid) to service_role;
grant execute on function public.mcdo_chain_group(uuid, text, text, uuid) to service_role;
grant execute on function public.mcdo_apply_state_rules(uuid, text, boolean, boolean, boolean, uuid) to service_role;
grant execute on function public.guard_uirs_mcdo_send_sync_upd() to service_role;

-- 8. Column guards (invariant 17; pattern 20261122110100). SECURITY INVOKER: current_user is the caller's role for a raw PostgREST write, and the owner /
--    service_role for migrations, crons and every SECURITY DEFINER RPC. The insert guard needs no role: a stale or forged pick never refuses the report
--    (settled point 6), it is filed without a pick. It checks the EFFECTIVE post inline (an INVOKER function cannot call the service-role-only
--    mcdo_effective_pick; the recon, list and site tables are readable by authenticated): the guard action sends a nullable detachment_id.
create or replace function public.guard_uirs_mcdo_pick_insert() returns trigger
language plpgsql security invoker set search_path = public, pg_temp as $fn$
declare
  v_post uuid;
begin
  if new.mcdo_store_id is null then return new; end if;
  v_post := coalesce(new.detachment_id, (select st.detachment_id from public.stores st where st.id = new.store_id));
  if v_post is null or not exists (
       select 1 from public.mcdo_detachment_recon r join public.mcdo_roving_stores l on l.detachment_id = r.detachment_id
        where r.detachment_id = v_post and r.classification = 'roving' and l.mcdo_store_id = new.mcdo_store_id) then
    new.mcdo_store_id := null;
  end if;
  return new;
end
$fn$;

create or replace function public.guard_uirs_mcdo_pick_keep() returns trigger
language plpgsql security invoker set search_path = public, pg_temp as $fn$
begin
  -- loud, not a silent keep: no app path updates this column with a session client (updateUir / resubmitGuardUIR never put it in their SET list)
  if current_user in ('authenticated', 'anon') and new.mcdo_store_id is distinct from old.mcdo_store_id then
    raise exception 'mcdo_store_id is set by the McDo pick action' using errcode = '42501';
  end if;
  return new;
end
$fn$;

revoke all on function public.guard_uirs_mcdo_pick_insert() from public, anon, authenticated;
revoke all on function public.guard_uirs_mcdo_pick_keep() from public, anon, authenticated;
grant execute on function public.guard_uirs_mcdo_pick_insert() to service_role;
grant execute on function public.guard_uirs_mcdo_pick_keep() to service_role;

drop trigger if exists trg_guard_uirs_mcdo_pick_insert on public.guard_uirs;
create trigger trg_guard_uirs_mcdo_pick_insert
  before insert on public.guard_uirs
  for each row execute function public.guard_uirs_mcdo_pick_insert();
drop trigger if exists trg_guard_uirs_mcdo_pick_keep on public.guard_uirs;
create trigger trg_guard_uirs_mcdo_pick_keep
  before update of mcdo_store_id on public.guard_uirs
  for each row execute function public.guard_uirs_mcdo_pick_keep();

-- 9. The recon trigger function, widened (same name: the binding trg_mcdo_recon_franchise_reset stays). Entering or leaving franchise OR roving re-decides
--    the post's unlocked reports in the same transaction. Leaving roving (UPDATE or DELETE) first deletes the post's list rows (lock position: recon row ->
--    R), then waits out in-flight approvals of EVERY report of the post (G FOR SHARE ascending, a superset of what invalidate_mcdo_sends locks, so an
--    approval that raced the list change is committed before the re-decision reads it), then calls invalidate_mcdo_sends (G -> S -> marks, F7: the
--    recon write is each caller's last lock-taking statement; the chain-mark flush happens inside invalidate_mcdo_sends only).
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
  if coalesce(v_old, '') not in ('franchise', 'roving') and coalesce(v_new, '') not in ('franchise', 'roving') then return null; end if;
  v_det := case when TG_OP = 'DELETE' then OLD.detachment_id else NEW.detachment_id end;
  -- the FK cascade of a deleted post: the detachments row is already gone (and took its list rows), so there is nothing to reset
  if not exists (select 1 from public.detachments d where d.id = v_det) then return null; end if;
  if v_old = 'roving' then
    delete from public.mcdo_roving_stores where detachment_id = v_det;
    perform 1 from public.guard_uirs g left join public.stores st on st.id = g.store_id
     where coalesce(g.detachment_id, st.detachment_id) = v_det order by g.id for share of g;
  end if;
  perform public.invalidate_mcdo_sends(p_detachment_id => v_det,
    p_reason => case when v_old = 'franchise' or v_new = 'franchise' then 'franchise' else 'roving' end);
  return null;
end
$fn$;

revoke all on function public.mcdo_recon_franchise_reset() from public, anon, authenticated;
comment on function public.mcdo_recon_franchise_reset() is
  'Trigger function (20261226100000, widened 20261228100200): when a McDonald''s post enters or leaves the franchise or the roving classification, resets the post''s unlocked sends (invalidate_mcdo_sends) in the same transaction as the recon write; leaving roving deletes the post''s list rows first. SECURITY DEFINER, not executable by session roles.';

-- 9b. The unlink compensation must bring a roving post's list back (R1-B1): mcdo_link_store deletes a roving post's recon row, the trigger above deletes its
--     list, and prior_recon carried only the classification, so a refused link restored "roving" with an EMPTY list and every pick stopped counting. The link
--     now captures the list under the detachments lock and the unlink restores it with the recon row. Both are the 20261226100000 bodies plus the marked edits
--     (same signatures, SECURITY INVOKER, SET clauses and grants: CREATE OR REPLACE keeps them, restated below). The unlink is INVOKER and service_role can no
--     longer write the table, so the insert goes through this one narrow DEFINER helper: it writes only for a post that CURRENTLY has a roving recon row
--     (the unlink restores that row first, in the same transaction), whose list is still empty, of the McDo client, and only stores that still exist; it then
--     re-decides the post's reports (the recon insert above it decided them with an empty list). A direct service-role call on any other post writes nothing.
create or replace function public.mcdo_restore_roving_list(p_detachment_id uuid, p_client_id uuid, p_list jsonb) returns integer
language plpgsql volatile security definer set search_path = public, pg_temp as $fn$
declare
  v_n integer;
begin
  if p_list is null or jsonb_typeof(p_list) <> 'array' then return 0; end if;
  -- the listed stores key-shared first, then the post (the order mcdo_unlink_store already holds them in: a no-op there)
  perform 1 from public.mcdo_stores s
   where s.id in (select (e ->> 'store')::uuid from jsonb_array_elements(p_list) e) order by s.id for key share;
  perform 1 from public.detachments d
   where d.id = p_detachment_id and d.client_id = p_client_id for no key update;
  if not found then return 0; end if;
  if not exists (select 1 from public.mcdo_detachment_recon r where r.detachment_id = p_detachment_id and r.classification = 'roving')
     or exists (select 1 from public.mcdo_roving_stores l where l.detachment_id = p_detachment_id) then return 0; end if;
  insert into public.mcdo_roving_stores (detachment_id, mcdo_store_id, created_by, created_at)
  select p_detachment_id, s.id, pr.id, coalesce(nullif(e ->> 'created_at', '')::timestamptz, now())
    from jsonb_array_elements(p_list) e
    join public.mcdo_stores s on s.id = (e ->> 'store')::uuid
    left join public.profiles pr on pr.id = nullif(e ->> 'created_by', '')::uuid
  on conflict do nothing;
  get diagnostics v_n = row_count;
  if v_n = 0 then return 0; end if;
  perform 1 from public.guard_uirs g left join public.stores st on st.id = g.store_id
   where coalesce(g.detachment_id, st.detachment_id) = p_detachment_id order by g.id for share of g;
  perform public.invalidate_mcdo_sends(p_detachment_id => p_detachment_id, p_reason => 'roving_list');
  return v_n;
end
$fn$;
revoke all on function public.mcdo_restore_roving_list(uuid, uuid, jsonb) from public, anon, authenticated;
grant execute on function public.mcdo_restore_roving_list(uuid, uuid, jsonb) to service_role;
comment on function public.mcdo_restore_roving_list(uuid, uuid, jsonb) is
  'Restores a roving post''s store list inside mcdo_unlink_store''s recon restore (20261228100200, R1-B1, R2-B4, R3-B3). Writes only for a post that currently has a roving recon row, an empty list and the caller''s McDo client id (mcdo_unlink_store''s p_client_id, R3-B3: the sender setting is nullable), then re-decides its reports. SECURITY DEFINER, service_role only.';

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
  v_list jsonb;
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
    -- B1 (20261228100200): the recon DELETE of a roving post fires the trigger that deletes its store list, so the list is captured here first, under the
    -- detachments lock this block already holds (a list edit takes it too), and handed back in prior_recon.roving_stores for the compensating unlink.
    SELECT coalesce(jsonb_agg(jsonb_build_object('store', l.mcdo_store_id, 'created_by', l.created_by, 'created_at', l.created_at) ORDER BY l.mcdo_store_id), '[]'::jsonb)
      INTO v_list FROM public.mcdo_roving_stores l WHERE l.detachment_id = p_detachment_id;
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
                        ELSE jsonb_build_object('classification', v_prior_cls, 'note', v_prior_note, 'reviewed_by', v_prior_by, 'reviewed_at', v_prior_at)
                             || CASE WHEN v_prior_cls = 'roving' THEN jsonb_build_object('roving_stores', v_list) ELSE '{}'::jsonb END END;
  RETURN jsonb_build_object('status', 'ok', 'store_id', p_store_id, 'store_code', v_store_code, 'prior_detachment_id', v_store_det, 'link_token', v_link_token, 'prior_recon', v_prior_recon);
END
$fn$;
revoke all on function public.mcdo_link_store(uuid, uuid, uuid, boolean) from public, anon, authenticated;
grant execute on function public.mcdo_link_store(uuid, uuid, uuid, boolean) to service_role;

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
  v_restored integer;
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

  -- B1 (20261228100200): a restored ROVING row brings its store list back (prior_recon.roving_stores). The listed stores' rows are key-shared here, right after
  -- this call's own store row and before any detachments write, so a concurrent link / save (FOR UPDATE on a listed store) cannot cross the lock order.
  IF p_restore_recon IS NOT NULL AND p_restore_recon ->> 'classification' = 'roving' AND jsonb_typeof(p_restore_recon -> 'roving_stores') = 'array' THEN
    PERFORM 1 FROM public.mcdo_stores s
     WHERE s.id <> v_store_id AND s.id IN (SELECT (e ->> 'store')::uuid FROM jsonb_array_elements(p_restore_recon -> 'roving_stores') e)
     ORDER BY s.id FOR KEY SHARE;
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
    -- R3-B2: a restored roving row takes the post's reports' G locks (ascending, FOR SHARE) here, BEFORE the recon insert: the insert's trigger flushes and locks
    -- the chain markers (C), and the list helper's own G pre-lock would otherwise come after C (a pending report's approval holds G and waits for that marker).
    -- The helper and the trigger then only re-acquire locks already held.
    IF p_restore_recon ->> 'classification' = 'roving' AND jsonb_typeof(p_restore_recon -> 'roving_stores') = 'array' THEN
      PERFORM 1 FROM public.guard_uirs g LEFT JOIN public.stores st ON st.id = g.store_id
       WHERE coalesce(g.detachment_id, st.detachment_id) = p_detachment_id ORDER BY g.id FOR SHARE OF g;
    END IF;
    INSERT INTO public.mcdo_detachment_recon (detachment_id, classification, note, reviewed_by, reviewed_at)
    VALUES (p_detachment_id, p_restore_recon ->> 'classification', p_restore_recon ->> 'note',
            nullif(p_restore_recon ->> 'reviewed_by', '')::uuid, coalesce(nullif(p_restore_recon ->> 'reviewed_at', '')::timestamptz, now()))
    ON CONFLICT (detachment_id) DO NOTHING;
    -- the list goes in AFTER the roving recon row (R2-B4: the helper refuses a post that is not roving); it re-decides the post's reports itself
    IF p_restore_recon ->> 'classification' = 'roving' AND jsonb_typeof(p_restore_recon -> 'roving_stores') = 'array' THEN
      v_restored := public.mcdo_restore_roving_list(p_detachment_id, p_client_id, p_restore_recon -> 'roving_stores');
      -- R3-B3: 0 is right when a newer decision holds the post (no roving row, or a list already there) or every listed store is gone; it is a LOST list when the
      -- post is still roving with no list while a listed store exists. That answers an error (the whole undo rolls back), never ok with the list gone.
      IF v_restored = 0
         AND EXISTS (SELECT 1 FROM public.mcdo_detachment_recon r WHERE r.detachment_id = p_detachment_id AND r.classification = 'roving')
         AND NOT EXISTS (SELECT 1 FROM public.mcdo_roving_stores l WHERE l.detachment_id = p_detachment_id)
         AND EXISTS (SELECT 1 FROM public.mcdo_stores s WHERE s.id IN (SELECT (e ->> 'store')::uuid FROM jsonb_array_elements(p_restore_recon -> 'roving_stores') e)) THEN
        RAISE EXCEPTION 'mcdo unlink: the roving store list could not be restored' USING ERRCODE = 'P0001';
      END IF;
    END IF;
  END IF;

  RETURN jsonb_build_object('status', 'ok', 'store_id', v_store_id, 'store_code', v_store_code);
END
$fn$;
revoke all on function public.mcdo_unlink_store(uuid, uuid, uuid, timestamptz, jsonb) from public, anon, authenticated;
grant execute on function public.mcdo_unlink_store(uuid, uuid, uuid, timestamptz, jsonb) to service_role;

-- 9c. mcdo_save_store re-decides the affected posts' reports in the same transaction (R3-B1). The 20261226100000 body (section 7b: the franchise check) plus the
--     marked block before the recon delete and the invalidate call before the answer. Signature, SECURITY INVOKER, search_path and lock_timeout unchanged
--     (grants restated). A failing invalidation raises and rolls the whole save back, so the save never answers ok with its reports unchecked. The rollback
--     runbook re-creates the 20261226100000 body.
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
  v_posts uuid[];
  v_uirs uuid[];
  v_opened boolean := coalesce(current_setting('app.mcdo_dirty_batch', true), '') <> 'on';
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

  -- R4-B2: the posts this save can change a payload for (the one the store left, the one it is on, every roving post that LISTS it: the sender resolves a picked
  -- store by id), locked ascending FOR NO KEY UPDATE (the mode mcdo_edit_roving_store takes) BEFORE the store write and before any report is read. A site move
  -- onto one of them (the move trigger shares the destination post's row) then either committed before the report read below or waits for this save and
  -- re-decides afterwards, so no report slips out of the in-transaction re-check. The list read is race-free: mcdo_edit_roving_store key-shares the store row this
  -- call holds FOR UPDATE. The store write's trigger takes the same two rows again (same mode, no wait).
  SELECT coalesce(array_agg(DISTINCT t.x), '{}'::uuid[]) INTO v_posts
    FROM (SELECT v_cur_det AS x UNION SELECT v_final_det UNION SELECT l.detachment_id FROM public.mcdo_roving_stores l WHERE l.mcdo_store_id = p_store_id) t
   WHERE t.x IS NOT NULL;
  PERFORM 1 FROM public.detachments d WHERE d.id = ANY (v_posts) ORDER BY d.id FOR NO KEY UPDATE;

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

  -- R3-B1: the posts above are re-decided IN THIS TRANSACTION. The app used to do it after the commit, and a worker that had already read the old store could
  -- pass begin_attempt in between (it compares the send row's own stored hash). Lock order: the store rows, then the detachments above, then G (every report of
  -- those posts, ascending, FOR SHARE), then S, then the chain marks LAST. R4-B1: a real link deletes the recon row, and the delete's trigger re-decides the
  -- linked post (S of that post, chain marks). Left alone that takes S of the linked post before S of the other posts (this call's own invalidation), against the
  -- ascending order the mapping save takes them in. This function cannot lock send rows itself (service_role only reads them), so the whole set is run through
  -- invalidate_mcdo_sends ONCE BEFORE the delete: every S lock is taken there, ascending, and the trigger's later pass and the final pass find them already
  -- held. The final pass after the delete sees the recon row gone. The chain marks are queued under one open batch and flushed once, after the last S lock.
  SELECT coalesce(array_agg(q.id ORDER BY q.id), '{}'::uuid[]) INTO v_uirs
    FROM (SELECT g.id FROM public.guard_uirs g LEFT JOIN public.stores st ON st.id = g.store_id
           WHERE coalesce(g.detachment_id, st.detachment_id) = ANY (v_posts) ORDER BY g.id FOR SHARE OF g) q;

  IF v_opened THEN
    PERFORM set_config('app.mcdo_dirty_batch', 'on', true);
    PERFORM set_config('app.mcdo_dirty_queue', '[]', true);
  END IF;

  -- A real link retires the "intentionally unlinked" classification (a no-op link, v_eff = keep, leaves it). A franchise row never gets here (refused above).
  IF v_eff = 'link' THEN
    PERFORM public.invalidate_mcdo_sends(p_uir_ids => v_uirs, p_reason => 'store_edited');
    DELETE FROM public.mcdo_detachment_recon WHERE detachment_id = p_detachment_id;
  END IF;

  PERFORM public.invalidate_mcdo_sends(p_uir_ids => v_uirs, p_reason => 'store_edited');
  IF v_opened THEN PERFORM public.mcdo_chain_dirty_flush(); END IF;

  RETURN jsonb_build_object(
    'status', 'ok',
    'agency', v_new_agency,
    'detachment_id', v_final_det,
    'prior_detachment_id', v_cur_det,
    'agency_changed', v_agency_changed
  );
END
$fn$;

REVOKE EXECUTE ON FUNCTION public.mcdo_save_store(uuid, uuid, jsonb, text, uuid, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.mcdo_save_store(uuid, uuid, jsonb, text, uuid, uuid) TO service_role;
COMMENT ON FUNCTION public.mcdo_save_store(uuid, uuid, jsonb, text, uuid, uuid) IS
  'McDonald''s Stores-page save in one transaction (#2012): fields + link keep/link/unlink + agency default, refuses a detachment that holds another store, clears the recon row on a real link, and (20261228100200) re-decides the unlocked reports of the posts it touches, including roving posts that list the store, before it answers. A link to a franchise post answers classified and writes nothing. Locks mcdo_stores (id order), the posts it touches (id order), guard_uirs, then the send rows (through invalidate_mcdo_sends, ascending, before the recon delete). service_role only.';

-- 10. A site moving between posts re-decides the reports that follow it (a report with no detachment_id has the site's post as its effective post). The
--     existing client resync only acts when client_id changes. Named zz so it fires AFTER trg_stores_resync_uir_client_id (same event, name order).
--     It waits out in-flight approvals of those reports (G FOR SHARE ascending) and passes an empty array, never NULL (NULL = every send), when the
--     site has none. Lock order: stores -> G -> S -> marks, as the client resync.
create or replace function public.stores_mcdo_post_move() returns trigger
language plpgsql security definer set search_path = public, pg_temp as $fn$
begin
  if old.detachment_id is not distinct from new.detachment_id then return null; end if;
  -- The destination post's row FOR SHARE (a list edit holds it FOR NO KEY UPDATE): an edit of the destination list either committed before this point
  -- (its reports are re-decided below with the new list) or waits for this move, so its report selection sees the moved site. New edge: stores -> detachments
  -- (the same one mcdo_link_store and the code-sync trigger already take); taken BEFORE the report pre-lock, as every list-edit path does.
  if new.detachment_id is not null then perform 1 from public.detachments d where d.id = new.detachment_id for share; end if;
  perform 1 from public.guard_uirs g where g.store_id = new.id and g.detachment_id is null order by g.id for share of g;
  perform public.invalidate_mcdo_sends(
    p_uir_ids => coalesce(array(select g.id from public.guard_uirs g where g.store_id = new.id and g.detachment_id is null order by g.id), '{}'::uuid[]),
    p_reason => 'store_post_move');
  return null;
end
$fn$;
revoke all on function public.stores_mcdo_post_move() from public, anon, authenticated;
grant execute on function public.stores_mcdo_post_move() to service_role;
drop trigger if exists trg_stores_zz_mcdo_post_move on public.stores;
create trigger trg_stores_zz_mcdo_post_move
  after update of detachment_id on public.stores
  for each row when (old.detachment_id is distinct from new.detachment_id)
  execute function public.stores_mcdo_post_move();

-- 11. mcdo_edit_roving_store: the list edit. SECURITY DEFINER (it takes the sends' rows through invalidate_mcdo_sends). Lock order: mcdo_stores (SHARE, add
--     only: blocks a concurrent close or edit, which take FOR UPDATE) -> detachments (FOR NO KEY UPDATE) -> recon (read) -> R -> G (pre-lock, every row of
--     the post) -> S -> marks. A remove takes no store lock (deleting a referencing row takes none). Answers: not_mcdo | not_roving | no_store | closed |
--     ok (+ changed). An edit that changes nothing resets nothing (F8). invalidate_mcdo_sends is the LAST statement.
create function public.mcdo_edit_roving_store(
  p_detachment_id uuid, p_client_id uuid, p_store_id uuid, p_add boolean, p_actor uuid
) returns jsonb
language plpgsql volatile security definer
set search_path = public, pg_temp
set lock_timeout = '5s'
as $fn$
declare
  v_client uuid;
  v_closed timestamptz;
  v_class  text;
  v_n      integer;
begin
  -- a NULL must never read as "remove" (the branch below is if p_add ... else delete)
  if p_add is null then raise exception 'mcdo_edit_roving_store: p_add must be true or false' using errcode = '22023'; end if;
  if p_add then
    select s.closed_at into v_closed from public.mcdo_stores s where s.id = p_store_id for share;
    if not found then return jsonb_build_object('status', 'no_store'); end if;
    if v_closed is not null then return jsonb_build_object('status', 'closed'); end if;
  end if;
  -- the client is read in the SAME statement that locks the post (after the store row, the order mcdo_link_store and mcdo_save_store use), so a client
  -- move that committed while this call waited is seen (mcdo_change_classification does the same)
  select d.client_id into v_client from public.detachments d where d.id = p_detachment_id for no key update;
  if not found or v_client is null or v_client is distinct from p_client_id then return jsonb_build_object('status', 'not_mcdo'); end if;
  select r.classification into v_class from public.mcdo_detachment_recon r where r.detachment_id = p_detachment_id;
  if v_class is distinct from 'roving' then return jsonb_build_object('status', 'not_roving'); end if;
  if p_add then
    insert into public.mcdo_roving_stores (detachment_id, mcdo_store_id, created_by) values (p_detachment_id, p_store_id, p_actor) on conflict do nothing;
  else
    delete from public.mcdo_roving_stores where detachment_id = p_detachment_id and mcdo_store_id = p_store_id;
  end if;
  get diagnostics v_n = row_count;
  if v_n = 0 then return jsonb_build_object('status', 'ok', 'changed', false); end if;
  perform 1 from public.guard_uirs g left join public.stores st on st.id = g.store_id
   where coalesce(g.detachment_id, st.detachment_id) = p_detachment_id order by g.id for share of g;
  perform public.invalidate_mcdo_sends(p_detachment_id => p_detachment_id, p_reason => 'roving_list');
  return jsonb_build_object('status', 'ok', 'changed', true);
end
$fn$;

-- 12. mcdo_set_uir_store: the compare-and-set pick. SECURITY DEFINER (it takes the send row FOR UPDATE, which service_role may not). p_expected is the RAW
--     stored value (a pick whose store left the list is still the stored value, so the report can be re-picked). Sequence (it owns the rows before it
--     decides): store KEY SHARE (a missing store -> not_on_list) -> plain read of the report -> its post FOR SHARE (blocks list edits and recon writes until
--     commit) -> the report FOR NO KEY UPDATE -> its send row FOR UPDATE -> re-check under the locks. The dispatcher (begin_attempt: G share then S) and this
--     function serialise: a dispatcher that wins makes this answer locked; this function winning bumps input_rev through the sync trigger, so the
--     dispatcher's claim is dropped. Answers: ok | missing | not_roving | not_on_list | stale | locked. The same value again answers ok with no write.
--     p_actor is set as the request subject for the one UPDATE so the send event the sync trigger writes records who picked (restored afterwards).
create function public.mcdo_set_uir_store(p_uir_id uuid, p_expected uuid, p_store_id uuid, p_actor uuid) returns text
language plpgsql volatile security definer
set search_path = public, pg_temp
set lock_timeout = '5s'
as $fn$
declare
  v_det     uuid;
  v_site    uuid;
  v_post    uuid;
  v_post2   uuid;
  v_cur     uuid;
  v_deleted timestamptz;
  v_state   text;
  v_has     boolean;
  v_prev    text;
begin
  if p_store_id is not null then
    perform 1 from public.mcdo_stores s where s.id = p_store_id for key share;
    if not found then return 'not_on_list'; end if;
  end if;
  select g.detachment_id, g.store_id, g.deleted_at into v_det, v_site, v_deleted from public.guard_uirs g where g.id = p_uir_id;
  if not found or v_deleted is not null then return 'missing'; end if;
  v_post := coalesce(v_det, (select st.detachment_id from public.stores st where st.id = v_site));
  if v_post is null then return 'not_roving'; end if;
  perform 1 from public.detachments d where d.id = v_post for share;
  if not found then return 'not_roving'; end if;
  select g.detachment_id, g.store_id, g.mcdo_store_id, g.deleted_at into v_det, v_site, v_cur, v_deleted
    from public.guard_uirs g where g.id = p_uir_id for no key update;
  if not found or v_deleted is not null then return 'missing'; end if;
  v_post2 := coalesce(v_det, (select st.detachment_id from public.stores st where st.id = v_site));
  if v_post2 is distinct from v_post then return 'stale'; end if;
  select s.state into v_state from public.uir_mcdo_sends s where s.uir_id = p_uir_id for update;
  v_has := found;
  if not exists (select 1 from public.mcdo_detachment_recon r where r.detachment_id = v_post and r.classification = 'roving') then return 'not_roving'; end if;
  if p_store_id is not null and not exists (
       select 1 from public.mcdo_roving_stores l where l.detachment_id = v_post and l.mcdo_store_id = p_store_id) then return 'not_on_list'; end if;
  if v_cur is distinct from p_expected then return 'stale'; end if;
  if v_has and public.mcdo_row_locked(p_uir_id, v_state) then return 'locked'; end if;
  if v_cur is not distinct from p_store_id then return 'ok'; end if;
  v_prev := current_setting('request.jwt.claim.sub', true);
  if p_actor is not null then perform set_config('request.jwt.claim.sub', p_actor::text, true); end if;
  update public.guard_uirs set mcdo_store_id = p_store_id where id = p_uir_id;
  if p_actor is not null then perform set_config('request.jwt.claim.sub', coalesce(v_prev, ''), true); end if;
  return 'ok';
end
$fn$;

comment on function public.mcdo_set_uir_store(uuid, uuid, uuid, uuid) is
  'Compare-and-set pick of a roving post''s report (20261228100200). p_expected is the RAW stored guard_uirs.mcdo_store_id (null = none), even when its store has left the list. Answers ok | missing | not_roving | not_on_list | stale | locked. A sent / uncertain / dispatching report answers locked and is never re-sent. SECURITY DEFINER, service_role only.';
comment on function public.mcdo_edit_roving_store(uuid, uuid, uuid, boolean, uuid) is
  'Add or remove one store of a roving post''s list (20261228100200) and re-decide the post''s unlocked reports. Answers not_mcdo | not_roving | no_store | closed | ok (+ changed). An edit that changes nothing resets nothing. SECURITY DEFINER, service_role only.';

-- 13. The roving held count (the existing mcdo_held_counts_by_detachment is unchanged: the deployed app reads its shape).
create function public.mcdo_roving_pick_counts_by_detachment() returns jsonb
language sql stable security definer set search_path = public, pg_temp as $fn$
  select coalesce(jsonb_object_agg(t.det_id::text, t.held), '{}'::jsonb)
    from (select coalesce(g.detachment_id, st.detachment_id) as det_id, count(*)::integer as held
            from public.uir_mcdo_sends s
            join public.guard_uirs g on g.id = s.uir_id
            left join public.stores st on st.id = g.store_id
           where s.state = 'held' and s.hold_reasons @> array['no_roving_pick']
             and coalesce(g.detachment_id, st.detachment_id) is not null
           group by 1) t
$fn$;

revoke all on function public.mcdo_edit_roving_store(uuid, uuid, uuid, boolean, uuid) from public, anon, authenticated;
revoke all on function public.mcdo_set_uir_store(uuid, uuid, uuid, uuid) from public, anon, authenticated;
revoke all on function public.mcdo_roving_pick_counts_by_detachment() from public, anon, authenticated;
grant execute on function public.mcdo_edit_roving_store(uuid, uuid, uuid, boolean, uuid) to service_role;
grant execute on function public.mcdo_set_uir_store(uuid, uuid, uuid, uuid) to service_role;
grant execute on function public.mcdo_roving_pick_counts_by_detachment() to service_role;

-- 13b. The import undo deletes the stores it inserted in ONE statement (R2-B2). The two foreign keys to mcdo_stores are RESTRICT, so a roving list or a report
--      pick that landed after the undo's reference check refuses the whole delete (23503) and deletes nothing; separate 50-id chunk requests could leave the
--      earlier chunks gone. SECURITY INVOKER: it deletes exactly what service_role may already delete from mcdo_stores (the delete trigger there still
--      clears each linked post's copy of the code); it grants nothing new.
create function public.mcdo_delete_stores(p_ids uuid[]) returns integer
language sql volatile security invoker
set search_path = public, pg_temp
as $fn$
  with d as (delete from public.mcdo_stores where id = any(p_ids) returning 1) select count(*)::integer from d
$fn$;
revoke all on function public.mcdo_delete_stores(uuid[]) from public, anon, authenticated;
grant execute on function public.mcdo_delete_stores(uuid[]) to service_role;
comment on function public.mcdo_delete_stores(uuid[]) is
  'The import undo''s store delete (20261228100200, R2-B2): every id in ONE statement, so a RESTRICT reference (roving list, report pick) refuses all of them. SECURITY INVOKER, service_role only.';

-- 14. Postconditions (catalog only, replay-safe).
do $post$
declare
  f text;
begin
  if not exists (select 1 from information_schema.columns where table_schema = 'public' and table_name = 'guard_uirs' and column_name = 'mcdo_store_id') then
    raise exception 'mcdo roving: guard_uirs.mcdo_store_id is missing' using errcode = 'P0001';
  end if;
  if not exists (select 1 from pg_trigger t where t.tgrelid = 'public.guard_uirs'::regclass and t.tgname = 'trg_guard_uirs_mcdo_pick_insert' and not t.tgisinternal)
     or not exists (select 1 from pg_trigger t where t.tgrelid = 'public.guard_uirs'::regclass and t.tgname = 'trg_guard_uirs_mcdo_pick_keep' and not t.tgisinternal)
     or not exists (select 1 from pg_trigger t where t.tgrelid = 'public.stores'::regclass and t.tgname = 'trg_stores_zz_mcdo_post_move' and not t.tgisinternal) then
    raise exception 'mcdo roving: a guard or site trigger is missing' using errcode = 'P0001';
  end if;
  if 'trg_stores_zz_mcdo_post_move' collate "C" <= 'trg_stores_resync_uir_client_id' collate "C" then
    raise exception 'mcdo roving: the site-move trigger must sort after the client resync trigger' using errcode = 'P0001';
  end if;
  if not exists (select 1 from pg_constraint c where c.conrelid = 'public.uir_mcdo_sends'::regclass and c.conname = 'uir_mcdo_sends_hold_reasons_check'
                   and pg_get_constraintdef(c.oid) like '%no_roving_pick%') then
    raise exception 'mcdo roving: the hold reason check was not widened' using errcode = 'P0001';
  end if;
  foreach f in array array[
    'public.mcdo_effective_pick(uuid,uuid,uuid)', 'public.mcdo_chain_group(uuid,text,text,uuid)', 'public.mcdo_edit_roving_store(uuid,uuid,uuid,boolean,uuid)',
    'public.mcdo_set_uir_store(uuid,uuid,uuid,uuid)', 'public.mcdo_roving_pick_counts_by_detachment()', 'public.mcdo_apply_state_rules(uuid,text,boolean,boolean,boolean,uuid)',
    'public.guard_uirs_mcdo_send_sync_upd()', 'public.mcdo_recon_franchise_reset()', 'public.guard_uirs_mcdo_pick_insert()', 'public.guard_uirs_mcdo_pick_keep()',
    'public.stores_mcdo_post_move()', 'public.mcdo_restore_roving_list(uuid,uuid,jsonb)', 'public.mcdo_delete_stores(uuid[])'] loop
    if has_function_privilege('authenticated', f, 'EXECUTE') or has_function_privilege('anon', f, 'EXECUTE') then
      raise exception 'mcdo roving: % is executable by a session role', f using errcode = 'P0001';
    end if;
  end loop;
  if has_table_privilege('service_role', 'public.mcdo_roving_stores', 'INSERT') or has_table_privilege('service_role', 'public.mcdo_roving_stores', 'DELETE') then
    raise exception 'mcdo roving: service_role must not write mcdo_roving_stores directly' using errcode = 'P0001';
  end if;
  if has_table_privilege('authenticated', 'public.mcdo_roving_stores', 'INSERT') or has_table_privilege('authenticated', 'public.mcdo_roving_stores', 'DELETE')
     or has_table_privilege('anon', 'public.mcdo_roving_stores', 'SELECT') then
    raise exception 'mcdo roving: mcdo_roving_stores grants are too wide' using errcode = 'P0001';
  end if;
end
$post$;
