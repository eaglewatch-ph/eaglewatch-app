-- McDo sending: ONE lock order for every writer (PR B; issues #2007 #2016 #2029 #2008 #2050 #2065, all from PR #1901).
-- Plan: docs/superpowers/plans/2026-11-15-mcdo-lock-order.md. Rollback: docs/runbooks/2026-12-10-mcdo-lock-order-rollback.sql (generated from the
-- pre-images, see that file's header). Builds on 20261202100000_mcdo_send_hardening.sql (PR A): its bodies of invalidate_mcdo_sends and
-- mcdo_send_finish_attempt are the starting point here, so #2075 and #2090 survive.
--
-- THE ORDER (every body below is checked against exactly this; a lock is only REQUESTED, i.e. waited for, after the ones it already holds):
--   L0  advisory   ai_grammar_op:<op>  <  mcdo_save_type_mapping (shared: transition with an override; exclusive: the saver)
--   L1  M          mcdo_type_mappings rows (the saver only)
--   L2  G          guard_uirs row (KEY SHARE / SHARE / NO KEY UPDATE from mcdo code; never FOR UPDATE)
--   L3  S          uir_mcdo_sends row FOR UPDATE. G and S of ONE UIR are one UIR-major pair: G1 S1 G2 S2 ..., ascending uir_id.
--   L4  A, I       attempt row (via its S), import row, then the unique-key waits: L4b mcdo_receipts insert FIRST for any response id, then
--                  L4c anything that sets uir_mcdo_sends.response_id, then the import-row link. Receipt-first in every writer.
--   L5  ST         mcdo_form_settings, a leaf (SHARE: begin_attempt / apply_system; UPDATE: finish, recover, lease, reconcile client).
--   L6  C(x)       mcdo_chain_dirty markers, written at the END, sorted, queued by multi-row writers and flushed once.
--   L7  MV         mcdo_mapping_state row (new): SHARE by begin_attempt, UPDATE only by the saver as its very last statement.
--   Refinements: SKIP LOCKED / NOWAIT requests cannot be the waiting edge of a cycle (claim, recover, reconcile); re-acquiring a lock
--   this transaction owns is not a request; finish's S UPDATE after ST is allowed because the receipt for that response id is already ours.
--   Multi-row guard_uirs statements: the sync trigger is STATEMENT-level (ascending ids, one chain-dirty flush); the app sends one id per
--   statement (lib/uir/bulk.ts); the two client_id resync triggers pre-lock "order by id". An operator's ad hoc multi-row UPDATE of a
--   watched guard_uirs column keeps heap-scan row-lock order: WRITE IT "order by id" (or one id per statement).
--
-- DEPLOY (owner go only; never `supabase db push`): dry run on prod inside `begin; <this file>; rollback;` first, outside sending hours.
-- The file MUST run as ONE transaction (the apply_migration route does: proved by the no-op probe 20261207090000, run on prod with the
-- owner's go). A runner that autocommits per statement loses the advisory lock after step 2 and the held-lock assertion right below
-- aborts the file before any DDL. Pre-go check on prod (information): no advisory waiter for the saver's key, no active saver.
--
-- mcdo_form_settings.mapping_version is FROZEN by this file (a trigger raises P0001 on any change); the version now lives in
-- mcdo_mapping_state. Dropping the column and the inert row trigger trg_mcdo_send_sync is a follow-up after the app deploy.

-- 1. First statements: bounded waits, then the saver's own advisory lock. On grant no old-body saver is in flight (each commits before we
--    get it) and none can start; a caller already queued on it is past its EXECUTE check, inside the OLD body, and is dealt with by the
--    gate below (it fails closed at its last statement), because waiting for it from here would wait on ourselves.
set local lock_timeout = '3s';

select pg_advisory_xact_lock(hashtextextended('mcdo_save_type_mapping', 0));

-- Held-lock check, run EARLY: a runner that split this file into autocommitted statements has already lost the lock; abort before any DDL.
do $mig$
begin
  if not exists (
    select 1 from pg_locks l
     where l.locktype = 'advisory' and l.pid = pg_backend_pid() and l.granted
       and ((l.classid::bigint << 32) | l.objid::bigint) = hashtextextended('mcdo_save_type_mapping', 0)
  ) then
    raise exception 'mcdo lock order: the saver advisory lock taken by the previous statement is not held, so the runner did not run this file as one transaction; nothing was applied'
      using errcode = 'P0001';
  end if;
end
$mig$;

-- 2. The mapping version gets its own row (R-d), taken last (L7).
create table public.mcdo_mapping_state (
  id              boolean primary key default true check (id),
  mapping_version integer not null default 1,
  updated_by      uuid,
  updated_at      timestamptz not null default now()
);
alter table public.mcdo_mapping_state enable row level security;
revoke all on public.mcdo_mapping_state from public, anon, authenticated, service_role;
grant select on public.mcdo_mapping_state to authenticated, service_role;   -- writes only through the DEFINER saver
create policy "mcdo_mapping_state: admin read" on public.mcdo_mapping_state as permissive for select to authenticated
  using ((select public.is_active_user()) and (select public.is_admin_tier()));

-- Seeded under the saver lock (the saver is the only writer of the column and is held out).
insert into public.mcdo_mapping_state (id, mapping_version, updated_by)
select true, s.mapping_version, s.updated_by from public.mcdo_form_settings s;

-- 3. The gate: the OLD saver's last statement is an UPDATE of mapping_version; one queued behind this transaction resumes after commit,
--    runs its old body and fails here, so its WHOLE transaction (mapping write, invalidations, restamp) rolls back and the admin retries
--    into the new body. The new bodies never write the column, so the trigger is inert for them.
create function public.mcdo_settings_mapping_version_frozen() returns trigger
language plpgsql set search_path = public, pg_temp as $fn$
begin
  raise exception 'mcdo_form_settings.mapping_version is frozen since 20261210100000: read/write mcdo_mapping_state' using errcode = 'P0001';
end
$fn$;
revoke all on function public.mcdo_settings_mapping_version_frozen() from public, anon, authenticated;

create trigger mcdo_settings_mapping_version_frozen
  before update of mapping_version on public.mcdo_form_settings
  for each row when (old.mapping_version is distinct from new.mapping_version)
  execute function public.mcdo_settings_mapping_version_frozen();

comment on column public.mcdo_form_settings.mapping_version is 'DEPRECATED 20261210100000, FROZEN (a trigger refuses any change): read mcdo_mapping_state.mapping_version';

-- 4. Queue helpers for chain-dirty marks (R-c). Outside a batch a mark is written at once (sorted); inside one (app.mcdo_dirty_batch = 'on')
--    it is appended to app.mcdo_dirty_queue and written once, sorted and distinct, by mcdo_chain_dirty_flush() AFTER the last S lock of the
--    caller. set_config(..., true) is transaction-local and is undone with a failed sub-block.
create function public.mcdo_chain_dirty_queue(p_groups text[]) returns void
language plpgsql security definer set search_path = public, pg_temp as $fn$
declare
  v_sorted text[];
  v_q      jsonb;
  v_new    jsonb;
  g        text;
begin
  select coalesce(array_agg(t.x order by t.x collate "C"), '{}'::text[]) into v_sorted
    from (select distinct x from unnest(p_groups) x where x is not null) t;
  if cardinality(v_sorted) = 0 then return; end if;
  if coalesce(current_setting('app.mcdo_dirty_batch', true), '') = 'on' then
    v_q := coalesce(nullif(current_setting('app.mcdo_dirty_queue', true), '')::jsonb, '[]'::jsonb);
    -- only names not queued yet: the queue stays bounded by the number of distinct groups, not by the number of rows of the batch
    select coalesce(jsonb_agg(to_jsonb(t.x) order by t.x collate "C"), '[]'::jsonb) into v_new
      from unnest(v_sorted) t(x) where not (v_q ? t.x);
    if jsonb_array_length(v_new) > 0 then
      perform set_config('app.mcdo_dirty_queue', (v_q || v_new)::text, true);
    end if;
  else
    foreach g in array v_sorted loop
      perform public.mcdo_bump_chain_dirty(g);
    end loop;
  end if;
end
$fn$;

create function public.mcdo_chain_dirty_flush() returns void
language plpgsql security definer set search_path = public, pg_temp as $fn$
declare
  v_q  jsonb := coalesce(nullif(current_setting('app.mcdo_dirty_queue', true), '')::jsonb, '[]'::jsonb);
  g    text;
begin
  perform set_config('app.mcdo_dirty_queue', '', true);
  perform set_config('app.mcdo_dirty_batch', '', true);
  for g in select t.x from (select distinct x.value as x from jsonb_array_elements_text(v_q) x) t order by t.x collate "C" loop
    perform public.mcdo_bump_chain_dirty(g);
  end loop;
end
$fn$;

revoke all on function public.mcdo_chain_dirty_queue(text[]) from public, anon, authenticated;
revoke all on function public.mcdo_chain_dirty_flush() from public, anon, authenticated;
grant execute on function public.mcdo_chain_dirty_queue(text[]) to service_role;
grant execute on function public.mcdo_chain_dirty_flush() to service_role;

-- 5. begin_attempt (was U:619): after the settings share (L5) it takes the mapping state share (L7); the version checks read MV.
create or replace function public.mcdo_send_begin_attempt(
  p_uir uuid, p_owner uuid, p_claim uuid, p_input_rev integer, p_payload jsonb, p_payload_hash text,
  p_definition_hash text, p_mapping_version integer, p_store_hash text
) returns uuid
language plpgsql security definer set search_path = public, pg_temp as $fn$
declare
  g         public.guard_uirs%rowtype;
  r         public.uir_mcdo_sends%rowtype;
  st        public.mcdo_form_settings%rowtype;
  v_mv      integer;
  v_hash    text;
  v_id      uuid;
begin
  select * into g from public.guard_uirs where id = p_uir for share;
  if not found then return null; end if;
  select * into r from public.uir_mcdo_sends where uir_id = p_uir for update;
  if not found then return null; end if;
  select * into st from public.mcdo_form_settings for share;
  if not found then return null; end if;
  select m.mapping_version into v_mv from public.mcdo_mapping_state m for share;
  if not found then return null; end if;

  if st.lease_owner is distinct from p_owner or st.lease_expires_at is null or st.lease_expires_at <= now() then return null; end if;
  if r.state <> 'sending' or r.claim_id is distinct from p_claim or r.input_rev <> p_input_rev then return null; end if;
  if (st.mcdo_client_id is not null and g.client_id = st.mcdo_client_id and g.review_status = 'approved' and g.deleted_at is null) is not true then
    return null;
  end if;
  if r.lane = 'new' then
    if not st.new_enabled then return null; end if;
  else
    if not st.backlog_enabled or st.backlog_paused then return null; end if;
  end if;
  if st.send_paused_at is not null or st.ai_paused_at is not null then return null; end if;
  if st.backoff_until is not null and st.backoff_until > now() then return null; end if;
  if p_mapping_version is distinct from v_mv then return null; end if;
  -- the row was classified under an older mapping
  if r.mapping_version is distinct from v_mv then return null; end if;
  if r.store_hash is distinct from p_store_hash then return null; end if;
  select t.approved_hash into v_hash from public.mcdo_form_targets t where t.target = 'mcdo';
  if v_hash is null or p_definition_hash is distinct from v_hash then return null; end if;
  if r.chain_group is not null and exists (
       select 1 from public.mcdo_chain_dirty d where d.chain_group = r.chain_group and d.generation > coalesce(r.chain_generation, -1)) then
    return null;
  end if;
  if exists (select 1 from public.mcdo_receipts m where m.uir_id = p_uir) then return null; end if;
  if exists (select 1 from public.uir_mcdo_attempts a where a.uir_id = p_uir and a.target = 'mcdo' and a.phase = 'dispatching') then return null; end if;

  begin
    insert into public.uir_mcdo_attempts (uir_id, target, claim_id, lease_owner, input_rev, payload, payload_hash, definition_hash, mapping_version, phase)
    values (p_uir, 'mcdo', p_claim, p_owner, p_input_rev, p_payload, p_payload_hash, p_definition_hash, p_mapping_version, 'dispatching')
    returning id into v_id;
  exception when unique_violation then
    return null;
  end;
  return v_id;
end
$fn$;

-- 6. invalidate_mcdo_sends (PA body, with its store-detachment fallback): opens a chain-dirty batch only when none is open and flushes only
--    that one. No signature change (a defaulted parameter would create an ambiguous overload). Called by the saver with a pre-locked set.
create or replace function public.invalidate_mcdo_sends(
  p_uir_ids uuid[] default null, p_detachment_id uuid default null, p_our_type text default null, p_reason text default null
) returns integer
language plpgsql security definer set search_path = public, pg_temp as $fn$
declare
  rec       record;
  v_n       integer := 0;
  v_opened  boolean := coalesce(current_setting('app.mcdo_dirty_batch', true), '') <> 'on';
begin
  if v_opened then
    perform set_config('app.mcdo_dirty_batch', 'on', true);
    perform set_config('app.mcdo_dirty_queue', '[]', true);
  end if;
  for rec in
    select s.uir_id from public.uir_mcdo_sends s join public.guard_uirs g on g.id = s.uir_id
      left join public.stores st on st.id = g.store_id
     where s.state <> 'not_eligible'
       and (p_uir_ids is null or s.uir_id = any (p_uir_ids))
       and (p_detachment_id is null or coalesce(g.detachment_id, st.detachment_id) = p_detachment_id)
       and (p_our_type is null or public.mcdo_js_trim(g.incident_type) = public.mcdo_js_trim(p_our_type))
     order by s.uir_id
  loop
    perform 1 from public.guard_uirs g where g.id = rec.uir_id for share;
    if public.mcdo_apply_state_rules(rec.uir_id, 'sweep', false, false, true) is not null then v_n := v_n + 1; end if;
  end loop;
  if v_opened then perform public.mcdo_chain_dirty_flush(); end if;
  return v_n;
end
$fn$;

-- 7. The admin mapping save (was U:1136; C6 eliminated by R-f). ONE ascending candidate set up front: every row of the changed type plus
--    every other-type awaiting_ai/queued/sending row still stamped with the current version. G (share) then S is taken for every member,
--    ascending, BEFORE anything is mutated; the invalidation and the restamp are restricted to that locked set; the chain marks are queued
--    and written once after the last S lock; the new version goes into mcdo_mapping_state last (L7). A row that qualifies only after the scan
--    keeps its old stamp, so its own begin_attempt fails the version check and it re-classifies (the existing self-heal). p_id null inserts
--    (a duplicate raises 23505); a given p_id updates that row only (no such row raises P0002). Returns the new mapping_version. Any failure
--    raises and the whole save rolls back. The version stamp is no progress (updated_at of the send rows is left alone).
create or replace function public.mcdo_save_type_mapping(
  p_id bigint, p_colour text, p_type text, p_mcdo_type text, p_ongoing boolean, p_active boolean, p_actor uuid
) returns integer
language plpgsql security definer set search_path = public, pg_temp as $fn$
declare
  v_colour  text := p_colour;
  v_type    text := p_type;
  v_version integer;
  v_cur     integer;
  v_set     uuid[];
  v_opened  boolean := coalesce(current_setting('app.mcdo_dirty_batch', true), '') <> 'on';
  x         uuid;
begin
  perform pg_advisory_xact_lock(hashtextextended('mcdo_save_type_mapping', 0));
  if p_id is null then
    insert into public.mcdo_type_mappings (our_colour, our_type, mcdo_type, ongoing, active, updated_by, updated_at)
    values (p_colour, p_type, p_mcdo_type, p_ongoing, p_active, p_actor, now());
  else
    update public.mcdo_type_mappings
       set mcdo_type = p_mcdo_type, ongoing = p_ongoing, active = p_active, updated_by = p_actor, updated_at = now()
     where id = p_id
    returning our_colour, our_type into v_colour, v_type;
    if not found then
      raise exception 'mcdo mapping % not found', p_id using errcode = 'P0002';
    end if;
  end if;
  -- a plain read: only this function (serialised by the advisory lock above) moves the version
  select m.mapping_version into v_cur from public.mcdo_mapping_state m where m.id;
  if v_cur is null then
    raise exception 'mcdo mapping state row missing' using errcode = 'P0002';
  end if;
  select coalesce(array_agg(t.uir_id order by t.uir_id), '{}'::uuid[]) into v_set
    from (select s.uir_id
            from public.uir_mcdo_sends s join public.guard_uirs g on g.id = s.uir_id
           where s.state <> 'not_eligible'
             and (public.mcdo_js_trim(g.incident_type) = public.mcdo_js_trim(v_type)
                  or (s.state in ('awaiting_ai', 'queued', 'sending') and s.mapping_version = v_cur))) t;
  foreach x in array v_set loop
    perform 1 from public.guard_uirs g where g.id = x for share;
    perform 1 from public.uir_mcdo_sends s where s.uir_id = x for update;
  end loop;
  if v_opened then
    perform set_config('app.mcdo_dirty_batch', 'on', true);
    perform set_config('app.mcdo_dirty_queue', '[]', true);
  end if;
  perform public.invalidate_mcdo_sends(v_set, null, v_type, 'mapping_changed');
  -- rows of OTHER types are unaffected by this mapping: re-stamp them to the new version (the changed type is never re-stamped: its rows
  -- went back through the classifier above, and a claimed one must still fail its begin). Types are compared trimmed, as the app resolves them.
  update public.uir_mcdo_sends s set mapping_version = v_cur + 1
    from public.guard_uirs g
   where g.id = s.uir_id and s.uir_id = any (v_set) and s.mapping_version = v_cur and s.state in ('awaiting_ai', 'queued', 'sending')
     and public.mcdo_js_trim(g.incident_type) is distinct from public.mcdo_js_trim(v_type);
  if v_opened then perform public.mcdo_chain_dirty_flush(); end if;
  update public.mcdo_mapping_state set mapping_version = mapping_version + 1, updated_by = p_actor, updated_at = now()
   where id returning mapping_version into v_version;
  if v_version is null then
    raise exception 'mcdo mapping state row missing' using errcode = 'P0002';
  end if;
  return v_version;
end
$fn$;

revoke all on function public.mcdo_send_begin_attempt(uuid, uuid, uuid, integer, jsonb, text, text, integer, text) from public, anon, authenticated;
revoke all on function public.invalidate_mcdo_sends(uuid[], uuid, text, text) from public, anon, authenticated;
revoke all on function public.mcdo_save_type_mapping(bigint, text, text, text, boolean, boolean, uuid) from public, anon, authenticated;
grant execute on function public.mcdo_send_begin_attempt(uuid, uuid, uuid, integer, jsonb, text, text, integer, text) to service_role;
grant execute on function public.invalidate_mcdo_sends(uuid[], uuid, text, text) to service_role;
grant execute on function public.mcdo_save_type_mapping(bigint, text, text, text, boolean, boolean, uuid) to service_role;

-- 8. The state rules (was U:372). R-b: the settings are READ without a lock (the multi-row share holder behind C1/C2; begin_attempt keeps
--    its share, which is what enforces pause/disable). The chain-dirty marks go through the queue (R-c): ONE sorted queue call per exit.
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

-- 9. The guard_uirs sync becomes STATEMENT-level (R-h(1)). The core takes the changed rows as [{id, sent, type}], ascending by id: it opens a
--    chain-dirty batch when none is open, applies the rules per id in its own sub-block (the per-row error swallow of U:521-527 is kept: an
--    approval never fails because of sending; a failed row's queued marks are undone with its sub-block) and flushes the queue ONCE after the
--    last S lock. A flush failure rolls back the statement's send-row changes, writes one mcdo_trigger_errors row for every id of the
--    statement (the daily repair re-applies the rules) and never raises. No marker is held while a later row's S is requested, so C12 cannot form for any multi-row statement.
create function public.mcdo_sync_guard_rows(p_rows jsonb) returns void
language plpgsql security definer set search_path = public, pg_temp as $fn$
declare
  e         jsonb;
  v_id      uuid;
  v_opened  boolean := coalesce(current_setting('app.mcdo_dirty_batch', true), '') <> 'on';
begin
  if p_rows is null or jsonb_typeof(p_rows) <> 'array' or jsonb_array_length(p_rows) = 0 then return; end if;
  if v_opened then
    perform set_config('app.mcdo_dirty_batch', 'on', true);
    perform set_config('app.mcdo_dirty_queue', '[]', true);
  end if;
  -- The row loop and the flush share ONE sub-block: a failed flush rolls every send-row change of the statement back with it (as the old
  -- row trigger's per-row block rolled the row and its bump back together), so the old group of a moved or ineligible row is never left
  -- unmarked; the repair then finds the rows unchanged and re-applies the rules, which queue both groups again.
  begin
    for e in select x.value from jsonb_array_elements(p_rows) x loop
      v_id := (e ->> 'id')::uuid;
      begin
        perform public.mcdo_apply_state_rules(v_id, 'trigger', (e ->> 'sent')::boolean, (e ->> 'type')::boolean, false);
      exception when others then
        insert into public.mcdo_trigger_errors (uir_id, sqlstate) values (v_id, sqlstate);
      end;
    end loop;
    if v_opened then perform public.mcdo_chain_dirty_flush(); end if;
  exception when others then
    if not v_opened then raise; end if;   -- the caller's batch: its own flush decides
    insert into public.mcdo_trigger_errors (uir_id, sqlstate)
    select (x.value ->> 'id')::uuid, sqlstate from jsonb_array_elements(p_rows) x;
    perform set_config('app.mcdo_dirty_queue', '', true);
    perform set_config('app.mcdo_dirty_batch', '', true);
  end;
end
$fn$;

-- AFTER INSERT: every new row is `sent`-changed, never type-changed (as the row trigger did).
create function public.guard_uirs_mcdo_send_sync_ins() returns trigger
language plpgsql security definer set search_path = public, pg_temp as $fn$
begin
  perform public.mcdo_sync_guard_rows(
    (select coalesce(jsonb_agg(jsonb_build_object('id', n.id, 'sent', true, 'type', false) order by n.id), '[]'::jsonb) from new_rows n));
  return null;
end
$fn$;

-- AFTER UPDATE: only rows whose WATCHED tuple changed (the SENT fields, guard_id feeds REPORTED BY, review_status, deleted_at, and filed_at,
-- #2050/#2065: a correction after a send flags edited_after_send, on an unsent row it re-classifies; uir_mcdo_sends.filed_at stays the
-- RECEIPT time on purpose). Anything else (actions_taken, reviewer notes, photos ...) returns before any rule runs. id is a primary key that
-- is never updated, so the join of the transition tables is one row per changed row.
create function public.guard_uirs_mcdo_send_sync_upd() returns trigger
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

-- The old row-level function becomes a no-op; its row trigger trg_mcdo_send_sync is LEFT in place, inert (a DROP TRIGGER needs ACCESS
-- EXCLUSIVE on guard_uirs and the apply route can refuse a top-level DROP, 20261122110100). It goes with the frozen column in the follow-up.
create or replace function public.guard_uirs_mcdo_send_sync() returns trigger
language plpgsql security definer set search_path = public, pg_temp as $fn$
begin return null; end
$fn$;

-- 10. The two client_id resync triggers (R-h(2), C13): they update EVERY UIR of a store or detachment in one statement, whose row locks
--     come in heap-scan order. Pre-lock the same rows ascending by id first (the sort happens before the row locks), so the statement's own
--     locks are taken in the order every other writer uses. Bodies otherwise byte-identical to 20261008150200; same SET and grants.
create or replace function public.stores_resync_uir_client_id()
returns trigger
language plpgsql
security definer
set search_path to 'public'
as $$
begin
  perform 1 from public.guard_uirs u
   where u.store_id = NEW.id
     and u.client_id is distinct from coalesce(
        NEW.client_id,
        (select d.client_id from public.detachments d where d.id = NEW.detachment_id),
        (select d.client_id from public.detachments d where d.id = u.detachment_id)
      )
   order by u.id
     for no key update of u;
  UPDATE public.guard_uirs u
  SET client_id = COALESCE(
        NEW.client_id,
        (SELECT d.client_id FROM public.detachments d WHERE d.id = NEW.detachment_id),
        (SELECT d.client_id FROM public.detachments d WHERE d.id = u.detachment_id)
      )
  WHERE u.store_id = NEW.id
    AND u.client_id IS DISTINCT FROM COALESCE(
        NEW.client_id,
        (SELECT d.client_id FROM public.detachments d WHERE d.id = NEW.detachment_id),
        (SELECT d.client_id FROM public.detachments d WHERE d.id = u.detachment_id)
      );
  RETURN NULL;
end;
$$;

create or replace function public.detachments_resync_uir_client_id()
returns trigger
language plpgsql
security definer
set search_path to 'public'
as $$
begin
  perform 1 from public.guard_uirs u
   where (u.detachment_id = NEW.id
          or u.store_id in (select s.id from public.stores s where s.detachment_id = NEW.id and s.client_id is null))
     and u.client_id is distinct from coalesce(
        (select s.client_id from public.stores s where s.id = u.store_id),
        (select d.client_id from public.stores s join public.detachments d on d.id = s.detachment_id where s.id = u.store_id),
        (select d.client_id from public.detachments d where d.id = u.detachment_id)
      )
   order by u.id
     for no key update of u;
  -- Two sets: UIRs anchored to this detachment itself, and store-anchored UIRs whose store has no client of
  -- its own and hangs off this detachment (precedence tier 2). The full 3-tier answer is recomputed for both.
  UPDATE public.guard_uirs u
  SET client_id = COALESCE(
        (SELECT s.client_id FROM public.stores s WHERE s.id = u.store_id),
        (SELECT d.client_id FROM public.stores s JOIN public.detachments d ON d.id = s.detachment_id WHERE s.id = u.store_id),
        (SELECT d.client_id FROM public.detachments d WHERE d.id = u.detachment_id)
      )
  WHERE (u.detachment_id = NEW.id
         OR u.store_id IN (SELECT s.id FROM public.stores s WHERE s.detachment_id = NEW.id AND s.client_id IS NULL))
    AND u.client_id IS DISTINCT FROM COALESCE(
        (SELECT s.client_id FROM public.stores s WHERE s.id = u.store_id),
        (SELECT d.client_id FROM public.stores s JOIN public.detachments d ON d.id = s.detachment_id WHERE s.id = u.store_id),
        (SELECT d.client_id FROM public.detachments d WHERE d.id = u.detachment_id)
      );
  RETURN NULL;
end;
$$;

revoke all on function public.mcdo_apply_state_rules(uuid, text, boolean, boolean, boolean, uuid) from public, anon, authenticated;
revoke all on function public.mcdo_sync_guard_rows(jsonb) from public, anon, authenticated;
revoke all on function public.guard_uirs_mcdo_send_sync_ins() from public, anon, authenticated;
revoke all on function public.guard_uirs_mcdo_send_sync_upd() from public, anon, authenticated;
revoke all on function public.guard_uirs_mcdo_send_sync() from public, anon, authenticated;
revoke all on function public.stores_resync_uir_client_id() from public, anon, authenticated;
revoke all on function public.detachments_resync_uir_client_id() from public, anon, authenticated;
grant execute on function public.mcdo_apply_state_rules(uuid, text, boolean, boolean, boolean, uuid) to service_role;
grant execute on function public.mcdo_sync_guard_rows(jsonb) to service_role;
grant execute on function public.guard_uirs_mcdo_send_sync_ins() to service_role;
grant execute on function public.guard_uirs_mcdo_send_sync_upd() to service_role;
grant execute on function public.guard_uirs_mcdo_send_sync() to service_role;
grant execute on function public.stores_resync_uir_client_id() to service_role;
grant execute on function public.detachments_resync_uir_client_id() to service_role;

-- 11. G key-share FIRST in every writer that takes S (R-e), so no holder of a guard_uirs row lock (the user-path grammar functions still take
--     it FOR UPDATE; a failed reopen leaves a pending UIR with a queued send row, U:525-527) can ever meet one of them in a cycle (C3, C7, C10).

-- claim (was U:581): the lease check and the claim UPDATE/event are unchanged. Keyset-batched candidate scan: 25 candidates per plain read
-- (no lock), then per candidate a NONBLOCKING G probe (KEY SHARE SKIP LOCKED; a G held FOR UPDATE by a user-grammar transaction is skipped,
-- never waited for, E2) and then S FOR UPDATE SKIP LOCKED. After each batch the cursor moves on, so locked rows cannot starve the rows
-- behind them: nothing is returned only when every queued due row is locked or gone, exactly when the old single scan would find none.
create or replace function public.mcdo_send_claim(p_lane text, p_owner uuid, p_claim uuid) returns setof public.uir_mcdo_sends
language plpgsql security definer set search_path = public, pg_temp as $fn$
declare
  v_id     uuid;
  v_n      integer;
  v_has    boolean := false;
  v_day    date;
  v_filed  timestamptz;
  v_last   uuid;
  rec      record;
  r        public.uir_mcdo_sends;
begin
  if p_lane not in ('new', 'backlog') then raise exception 'unknown lane %', p_lane; end if;
  if not exists (select 1 from public.mcdo_form_settings s where s.lease_owner = p_owner and s.lease_expires_at > now()) then
    return;
  end if;
  loop
    v_n := 0;
    for rec in
      select s.uir_id, s.incident_day, s.filed_at
        from public.uir_mcdo_sends s
       where s.state = 'queued' and s.lane = p_lane
         and (s.ready_at is null or s.ready_at <= now())
         and (s.next_attempt_at is null or s.next_attempt_at <= now())
         and (not v_has or (s.incident_day, s.filed_at, s.uir_id) > (v_day, v_filed, v_last))
       order by s.incident_day, s.filed_at, s.uir_id
       limit 25
    loop
      v_n := v_n + 1;
      v_has := true; v_day := rec.incident_day; v_filed := rec.filed_at; v_last := rec.uir_id;
      perform 1 from public.guard_uirs g where g.id = rec.uir_id for key share skip locked;
      if not found then continue; end if;
      select s.uir_id into v_id
        from public.uir_mcdo_sends s
       where s.uir_id = rec.uir_id and s.state = 'queued' and s.lane = p_lane
         and (s.ready_at is null or s.ready_at <= now())
         and (s.next_attempt_at is null or s.next_attempt_at <= now())
         for update skip locked;
      if found then
        update public.uir_mcdo_sends
           set state = 'sending', claim_id = p_claim, claimed_at = now(), updated_at = now()
         where uir_id = v_id and state = 'queued'
        returning * into r;
        insert into public.uir_mcdo_send_events (uir_id, from_state, to_state, source) values (v_id, 'queued', 'sending', 'sender');
        return next r;
        return;
      end if;
    end loop;
    exit when v_n < 25;
  end loop;
  return;
end
$fn$;

-- finish (PA body, #2075/#2090 kept). R-e: G key-share before the S lock. R-g order, documented and linted: the receipt insert (L4b: the
-- late-receipt branch and the `sent` branch) comes BEFORE the settings UPDATE (L5), which comes BEFORE the S UPDATE that sets response_id
-- (L4c). That last statement runs after the settings lock only under E4: the receipt for this response id is already ours, so no other
-- transaction can hold an uncommitted S.response_id for it (every writer inserts the receipt first) and the unique check cannot wait.
create or replace function public.mcdo_send_finish_attempt(
  p_attempt uuid, p_outcome text, p_http_status integer, p_response_id text, p_next_attempt_at timestamptz default null
) returns boolean
language plpgsql security definer set search_path = public, pg_temp as $fn$
declare
  a      public.uir_mcdo_attempts%rowtype;
  r      public.uir_mcdo_sends%rowtype;
  v_uir  uuid;
  v_has  boolean;
begin
  if p_outcome not in ('sent', 'rejected', 'throttled', 'uncertain', 'network_presend', 'form_closed') then raise exception 'unknown outcome %', p_outcome; end if;
  if p_outcome = 'sent' and coalesce(p_response_id, '') = '' then raise exception 'a sent outcome needs the response id'; end if;

  select uir_id into v_uir from public.uir_mcdo_attempts where id = p_attempt and target = 'mcdo';
  if not found then return false; end if;
  perform 1 from public.guard_uirs where id = v_uir for key share;
  select * into r from public.uir_mcdo_sends where uir_id = v_uir for update;
  v_has := found;
  select * into a from public.uir_mcdo_attempts where id = p_attempt for update;

  if a.phase = 'replied' then return false; end if;

  if a.phase = 'abandoned' then
    if p_outcome <> 'sent' then return false; end if;
    update public.uir_mcdo_attempts
       set phase = 'replied', outcome = 'sent', http_status = p_http_status, response_id = p_response_id, finished_at = now()
     where id = p_attempt;
    insert into public.mcdo_receipts (response_id, uir_id, source) values (p_response_id, v_uir, 'sent') on conflict do nothing;
    if v_has and r.state = 'uncertain' then
      update public.uir_mcdo_sends
         set state = 'sent', response_id = p_response_id, sent_attempt_id = p_attempt, sent_at = now(), claim_id = null,
             claimed_at = null, last_error_code = null, updated_at = now()
       where uir_id = v_uir;
      insert into public.uir_mcdo_send_events (uir_id, from_state, to_state, source, detail)
      values (v_uir, 'uncertain', 'sent', 'sender', jsonb_build_object('late_receipt', true));
    end if;
    return true;
  end if;

  -- dispatching
  update public.uir_mcdo_attempts
     set phase = 'replied', outcome = p_outcome, http_status = p_http_status, response_id = p_response_id, finished_at = now()
   where id = p_attempt;

  if p_outcome = 'sent' then
    insert into public.mcdo_receipts (response_id, uir_id, source) values (p_response_id, v_uir, 'sent');
    update public.mcdo_form_settings set consecutive_failures = 0, consecutive_uncertain = 0, consecutive_presend = 0 where id;
  elsif p_outcome = 'uncertain' then
    update public.mcdo_form_settings set consecutive_uncertain = consecutive_uncertain + 1, consecutive_presend = 0 where id;
    -- The pause rides in the SAME transaction as the counter (#2090): the sender used to pause in a second call, and a failure of that call (or of
    -- the notice before it) left the streak at the threshold with sending still on. Keep the threshold equal to UNCERTAIN_PAUSE_AT in
    -- lib/mcdo-form/sender.ts (a test compares the two). First writer wins: an existing pause keeps its own reason and time.
    update public.mcdo_form_settings
       set send_paused_at = now(), send_paused_reason = 'uncertain_streak', updated_at = now()
     where id and send_paused_at is null and consecutive_uncertain >= 2;
  elsif p_outcome = 'network_presend' then
    -- nothing reached the form: neither a failure nor an uncertain reply; only the backoff streak grows
    update public.mcdo_form_settings set consecutive_presend = consecutive_presend + 1 where id;
  elsif p_outcome = 'form_closed' then
    null; -- nothing reached the form either
  else
    update public.mcdo_form_settings set consecutive_failures = consecutive_failures + 1, consecutive_presend = 0 where id;
  end if;

  if v_has then
    if p_outcome = 'sent' then
      update public.uir_mcdo_sends
         set state = 'sent', response_id = p_response_id, sent_attempt_id = p_attempt, sent_at = now(), claim_id = null,
             claimed_at = null, last_error_code = null, next_attempt_at = null, updated_at = now()
       where uir_id = v_uir;
    elsif p_outcome = 'uncertain' then
      update public.uir_mcdo_sends
         set state = 'uncertain', claim_id = null, claimed_at = null, last_error_code = 'uncertain', updated_at = now()
       where uir_id = v_uir;
    else
      update public.uir_mcdo_sends
         set state = 'queued', claim_id = null, claimed_at = null,
             last_error_code = p_outcome || ':' || coalesce(p_http_status::text, ''),
             next_attempt_at = coalesce(p_next_attempt_at, now() + interval '1 minute'), updated_at = now()
       where uir_id = v_uir;
    end if;
    insert into public.uir_mcdo_send_events (uir_id, from_state, to_state, source, detail)
    values (v_uir, r.state, (select state from public.uir_mcdo_sends where uir_id = v_uir), 'sender', jsonb_build_object('outcome', p_outcome));
  end if;
  return true;
end
$fn$;

-- recover (was U:816). R-e: each candidate's G is probed KEY SHARE SKIP LOCKED before its S (a UIR whose G is held by a user-grammar
-- transaction is left for the next sweep; the probe must not wait because loop 1 runs in started_at order and loop 2 restarts at uir_id
-- order). R-g(1): no settings lock inside the loops: the counter reset is deferred to ONE UPDATE after both loops (same final counters, only
-- the moment of the lock changes), so nothing is held across the receipt wait. The receipt insert (ON CONFLICT DO NOTHING) already precedes
-- the S.response_id UPDATE: the R-g order, kept.
create or replace function public.mcdo_send_recover(p_stale_seconds integer) returns integer
language plpgsql security definer set search_path = public, pg_temp as $fn$
declare
  v_cut    timestamptz := now() - make_interval(secs => p_stale_seconds);
  v_n      integer := 0;
  v_reset  boolean := false;
  rec      record;
  c        integer;
begin
  -- a stale unresolved attempt is abandoned; for mcdo its row becomes uncertain (never auto-resent), or sent when a response id was stashed
  for rec in
    select a.id, a.uir_id, a.target, a.response_id, a.http_status from public.uir_mcdo_attempts a
     where a.phase = 'dispatching' and a.started_at < v_cut order by a.started_at, a.id
  loop
    if rec.target = 'mcdo' then
      perform 1 from public.guard_uirs g where g.id = rec.uir_id for key share skip locked;
      if not found then continue; end if;
      perform 1 from public.uir_mcdo_sends s where s.uir_id = rec.uir_id for update skip locked;
      if not found then continue; end if;
      if coalesce(rec.response_id, '') <> '' then
        -- One row per sub-transaction: a response id that is already another UIR's (a mistyped manual id, say) must park THIS row,
        -- not roll back the whole sweep (the sender calls this first in every run).
        begin
          update public.uir_mcdo_attempts
             set phase = 'replied', outcome = 'sent', finished_at = now()
           where id = rec.id and phase = 'dispatching';
          get diagnostics c = row_count;
          if c > 0 then
            insert into public.mcdo_receipts (response_id, uir_id, source) values (rec.response_id, rec.uir_id, 'sent') on conflict do nothing;
            if not exists (select 1 from public.mcdo_receipts m where m.response_id = rec.response_id and m.uir_id = rec.uir_id) then
              raise exception 'response id belongs to another receipt' using errcode = 'unique_violation';
            end if;
            update public.uir_mcdo_sends
               set state = 'sent', response_id = rec.response_id, sent_attempt_id = rec.id, sent_at = now(), claim_id = null,
                   claimed_at = null, last_error_code = null, next_attempt_at = null, updated_at = now()
             where uir_id = rec.uir_id and state in ('sending', 'uncertain');
            insert into public.uir_mcdo_send_events (uir_id, from_state, to_state, source, detail)
            values (rec.uir_id, 'sending', 'sent', 'sweep', jsonb_build_object('attempt', rec.id, 'stashed_response', true));
            v_n := v_n + 1;
            v_reset := true;
          end if;
        exception when unique_violation then
          update public.uir_mcdo_attempts set phase = 'abandoned', finished_at = now() where id = rec.id and phase = 'dispatching';
          update public.uir_mcdo_sends set state = 'uncertain', claim_id = null, claimed_at = null, last_error_code = 'response_id_conflict', updated_at = now()
           where uir_id = rec.uir_id and state = 'sending';
          insert into public.uir_mcdo_send_events (uir_id, from_state, to_state, source, detail)
          values (rec.uir_id, 'sending', 'uncertain', 'sweep', jsonb_build_object('attempt', rec.id, 'response_id_conflict', true));
          raise notice 'mcdo_send_recover: response id % of UIR % is already in use, parked as uncertain', rec.response_id, rec.uir_id;
          v_n := v_n + 1;
        end;
        continue;
      end if;
      update public.uir_mcdo_attempts set phase = 'abandoned', finished_at = now() where id = rec.id and phase = 'dispatching';
      get diagnostics c = row_count;
      if c > 0 then
        update public.uir_mcdo_sends set state = 'uncertain', claim_id = null, claimed_at = null, last_error_code = 'abandoned', updated_at = now()
         where uir_id = rec.uir_id and state = 'sending';
        insert into public.uir_mcdo_send_events (uir_id, from_state, to_state, source, detail)
        values (rec.uir_id, 'sending', 'uncertain', 'sweep', jsonb_build_object('attempt', rec.id));
        v_n := v_n + 1;
      end if;
    else
      update public.uir_mcdo_attempts set phase = 'abandoned', finished_at = now() where id = rec.id and phase = 'dispatching';
      get diagnostics c = row_count;
      v_n := v_n + c;
    end if;
  end loop;

  -- a stale claim with no unresolved attempt goes back to the queue
  for rec in
    select s.uir_id from public.uir_mcdo_sends s
     where s.state = 'sending' and s.claimed_at < v_cut
       and not exists (select 1 from public.uir_mcdo_attempts a where a.uir_id = s.uir_id and a.target = 'mcdo' and a.phase = 'dispatching')
     order by s.uir_id
  loop
    perform 1 from public.guard_uirs g where g.id = rec.uir_id for key share skip locked;
    if not found then continue; end if;
    perform 1 from public.uir_mcdo_sends s where s.uir_id = rec.uir_id and s.state = 'sending' and s.claimed_at < v_cut for update skip locked;
    if not found then continue; end if;
    update public.uir_mcdo_sends set state = 'queued', claim_id = null, claimed_at = null, updated_at = now() where uir_id = rec.uir_id;
    insert into public.uir_mcdo_send_events (uir_id, from_state, to_state, source) values (rec.uir_id, 'sending', 'queued', 'sweep');
    v_n := v_n + 1;
  end loop;

  if v_reset then
    update public.mcdo_form_settings set consecutive_failures = 0, consecutive_uncertain = 0, consecutive_presend = 0 where id;
  end if;
  return v_n;
end
$fn$;

-- decisions (was U:904): R-e G key-share before each S; E1: sorted by the uuid (the text order need not equal it under a non-C collation).
-- The marker delete stays last.
create or replace function public.mcdo_apply_chain_decisions(p_group text, p_generation bigint, p_decisions jsonb) returns integer
language plpgsql security definer set search_path = public, pg_temp as $fn$
declare
  d     jsonb;
  r     public.uir_mcdo_sends%rowtype;
  v_to  text;
  v_n   integer := 0;
begin
  for d in select e from jsonb_array_elements(coalesce(p_decisions, '[]'::jsonb)) e order by (e ->> 'uir_id')::uuid loop
    perform 1 from public.guard_uirs where id = (d ->> 'uir_id')::uuid for key share;
    select * into r from public.uir_mcdo_sends where uir_id = (d ->> 'uir_id')::uuid for update;
    if not found then continue; end if;
    if r.state is distinct from (d ->> 'expected_state') or r.input_rev is distinct from (d ->> 'expected_input_rev')::integer then continue; end if;
    if public.mcdo_row_locked(r.uir_id, r.state) then continue; end if;
    v_to := coalesce(d ->> 'to_state', r.state);
    if v_to in ('sending', 'sent', 'uncertain', 'skipped_duplicate', 'not_eligible') then
      raise exception 'a chain decision cannot move a row to %', v_to;
    end if;
    perform public.mcdo_patch_send(r.uir_id, v_to, coalesce(d -> 'patch', '{}'::jsonb) || jsonb_build_object('chain_generation', p_generation));
    insert into public.uir_mcdo_send_events (uir_id, from_state, to_state, source, detail)
    values (r.uir_id, r.state, v_to, 'classifier', jsonb_build_object('chain_group', p_group, 'generation', p_generation));
    v_n := v_n + 1;
  end loop;
  delete from public.mcdo_chain_dirty where chain_group = p_group and generation = p_generation;
  return v_n;
end
$fn$;

-- transition (was U:937): R-e G key-share after the advisory line, before S.
create or replace function public.mcdo_transition(
  p_uir uuid, p_expected_state text[], p_expected_input_rev integer, p_to text, p_patch jsonb,
  p_actor uuid, p_source text, p_reason text
) returns boolean
language plpgsql security definer set search_path = public, pg_temp as $fn$
declare
  r       public.uir_mcdo_sends%rowtype;
  v_patch jsonb := coalesce(p_patch, '{}'::jsonb);
begin
  if p_to not in ('received', 'held', 'skipped_repeat', 'skipped_duplicate', 'awaiting_ai', 'queued', 'sending', 'sent', 'uncertain', 'not_eligible', 'failed') then
    raise exception 'unknown state %', p_to;
  end if;
  if v_patch ->> 'override_mcdo_type' is not null then
    perform pg_advisory_xact_lock_shared(hashtextextended('mcdo_save_type_mapping', 0));
  end if;
  perform 1 from public.guard_uirs where id = p_uir for key share;
  select * into r from public.uir_mcdo_sends where uir_id = p_uir for update;
  if not found then return false; end if;
  if p_expected_state is not null and not (r.state = any (p_expected_state)) then return false; end if;
  if p_expected_input_rev is not null and r.input_rev <> p_expected_input_rev then return false; end if;
  if exists (select 1 from public.uir_mcdo_attempts a where a.uir_id = p_uir and a.target = 'mcdo' and a.phase = 'dispatching') then return false; end if;
  if r.state in ('sent', 'skipped_duplicate', 'uncertain') and not (r.state = any (coalesce(p_expected_state, '{}'::text[]))) then return false; end if;
  if v_patch ->> 'override_mcdo_type' is not null and exists (
       select 1 from public.guard_uirs g join public.mcdo_type_mappings m
         on m.our_colour = g.risk_category and m.our_type = public.mcdo_js_trim(g.incident_type)
      where g.id = p_uir and m.active and m.mcdo_type is not null) then
    v_patch := v_patch - 'override_mcdo_type' - 'override_by';
    if v_patch = '{}'::jsonb and r.state = p_to then return false; end if;
  end if;
  perform public.mcdo_patch_send(p_uir, p_to, v_patch);
  -- The hourly hold sweep re-checks unchanged holds and only stamps held_checked_at: no audit event for that (it would
  -- write one row per held UIR per hour). Any state change or any other patch key is audited.
  if r.state = p_to and (v_patch - 'held_checked_at') = '{}'::jsonb then
    return true;
  end if;
  insert into public.uir_mcdo_send_events (uir_id, from_state, to_state, actor, source, detail)
  values (p_uir, r.state, p_to, p_actor, p_source,
          jsonb_build_object('reason', p_reason, 'keys', (select coalesce(jsonb_agg(k), '[]'::jsonb) from jsonb_object_keys(v_patch) k)));
  return true;
end
$fn$;

-- manual resolution (was U:1016; R-g, C11): uncertain -> sent with a manual receipt. The pre-checks and refusals are unchanged; the tail order is
-- now (1) receipt insert (ON CONFLICT DO NOTHING; a lost race, including a receipt another transaction commits while we wait for it, is the
-- refusal 'response_in_use' with nothing changed, never a 23505), (2) the patch that sets S.response_id, (3) the event.
create or replace function public.mcdo_resolve_uncertain_sent(p_uir uuid, p_expected_input_rev integer, p_response_id text, p_actor uuid, p_source text) returns text
language plpgsql security definer set search_path = public, pg_temp as $fn$
declare
  r     public.uir_mcdo_sends%rowtype;
  v_ins integer;
begin
  if p_response_id is null or p_response_id !~ '^[0-9]{1,12}$' then return 'invalid_response_id'; end if;
  perform 1 from public.guard_uirs where id = p_uir for key share;
  select * into r from public.uir_mcdo_sends where uir_id = p_uir for update;
  if not found or r.state <> 'uncertain' then return 'stale'; end if;
  if p_expected_input_rev is not null and r.input_rev <> p_expected_input_rev then return 'stale'; end if;
  if exists (select 1 from public.uir_mcdo_attempts a where a.uir_id = p_uir and a.target = 'mcdo' and a.phase = 'dispatching') then return 'stale'; end if;

  if exists (select 1 from public.mcdo_receipts where uir_id = p_uir) then return 'receipt_exists'; end if;
  if exists (select 1 from public.mcdo_receipts where response_id = p_response_id)
     or exists (select 1 from public.uir_mcdo_sends where response_id = p_response_id and uir_id <> p_uir) then
    return 'response_in_use';
  end if;

  insert into public.mcdo_receipts (response_id, uir_id, source) values (p_response_id, p_uir, 'manual') on conflict do nothing;
  get diagnostics v_ins = row_count;
  if v_ins = 0 then return 'response_in_use'; end if;
  perform public.mcdo_patch_send(p_uir, 'sent', jsonb_build_object('response_id', p_response_id, 'sent_at', now()));
  insert into public.uir_mcdo_send_events (uir_id, from_state, to_state, actor, source, detail)
  values (p_uir, 'uncertain', 'sent', p_actor, p_source,
          jsonb_build_object('reason', 'uncertain_resolved_sent', 'keys', jsonb_build_array('response_id', 'sent_at')));
  return 'ok';
end
$fn$;

-- workbook import (was U:1051; R-g, C11): same swap. After the checks and the import-row lock (L4a): (1) receipt insert (ON CONFLICT DO
-- NOTHING, 'response_in_use' and nothing changed on a lost race), (2) the patch (response_id or duplicate_response_id), (3) the import-row
-- link (unique linked_uir_id), (4) the queued chain-dirty mark (L6), (5) the event.
create or replace function public.mcdo_import_apply_match(
  p_uir uuid, p_expected_state text, p_expected_input_rev integer, p_response_id text, p_import_id uuid, p_actor uuid, p_source text
) returns text
language plpgsql security definer set search_path = public, pg_temp as $fn$
declare
  r         public.uir_mcdo_sends%rowtype;
  v_resolve boolean;
  v_kind    text;
  v_ins     integer;
begin
  if p_response_id is null or p_response_id = '' then return 'unknown_import_row'; end if;
  if p_expected_state is null or p_expected_state not in ('received', 'held', 'skipped_repeat', 'awaiting_ai', 'queued', 'failed', 'uncertain') then
    return 'stale';
  end if;
  perform 1 from public.guard_uirs where id = p_uir for key share;
  select * into r from public.uir_mcdo_sends where uir_id = p_uir for update;
  if not found or r.state <> p_expected_state then return 'stale'; end if;
  if p_expected_input_rev is not null and r.input_rev <> p_expected_input_rev then return 'stale'; end if;
  if exists (select 1 from public.uir_mcdo_attempts a where a.uir_id = p_uir and a.target = 'mcdo' and a.phase = 'dispatching') then return 'stale'; end if;

  if exists (select 1 from public.mcdo_receipts where uir_id = p_uir) then return 'receipt_exists'; end if;
  if exists (select 1 from public.mcdo_receipts where response_id = p_response_id)
     or exists (select 1 from public.uir_mcdo_sends where uir_id <> p_uir and (response_id = p_response_id or duplicate_response_id = p_response_id))
     or exists (select 1 from public.mcdo_form_import_rows where response_id = p_response_id and linked_uir_id is not null) then
    return 'response_in_use';
  end if;
  perform 1 from public.mcdo_form_import_rows where import_id = p_import_id and response_id = p_response_id for update;
  if not found then return 'unknown_import_row'; end if;

  v_resolve := (r.state = 'uncertain');
  v_kind := case when v_resolve then 'import_resolved' else 'duplicate' end;
  insert into public.mcdo_receipts (response_id, uir_id, source) values (p_response_id, p_uir, v_kind) on conflict do nothing;
  get diagnostics v_ins = row_count;
  if v_ins = 0 then return 'response_in_use'; end if;
  if v_resolve then
    perform public.mcdo_patch_send(p_uir, 'sent', jsonb_build_object('response_id', p_response_id, 'sent_at', now()));
  else
    perform public.mcdo_patch_send(p_uir, 'skipped_duplicate', jsonb_build_object('duplicate_response_id', p_response_id));
  end if;
  update public.mcdo_form_import_rows set linked_uir_id = p_uir, link_kind = v_kind where import_id = p_import_id and response_id = p_response_id;
  perform public.mcdo_chain_dirty_queue(array[r.chain_group]);
  insert into public.uir_mcdo_send_events (uir_id, from_state, to_state, actor, source, detail)
  values (p_uir, r.state, case when v_resolve then 'sent' else 'skipped_duplicate' end, p_actor, p_source,
          jsonb_build_object('reason', v_kind, 'keys', case when v_resolve then jsonb_build_array('response_id', 'sent_at')
                                                            else jsonb_build_array('duplicate_response_id') end));
  return 'ok';
end
$fn$;

-- AI pre-send apply (AG:23). R-a: the guard_uirs row is taken FOR NO KEY UPDATE, not FOR UPDATE: the text UPDATE below takes exactly that
-- level anyway, and FOR UPDATE would conflict with the KEY SHARE every S-first writer takes on the same row (C3). Otherwise identical.
-- Lock order (global): see 20261210100000_mcdo_lock_order.sql.
create or replace function public.ai_grammar_apply_system(
  p_report_id uuid, p_op_id uuid, p_actor uuid,
  p_expected_rev bigint, p_items jsonb, p_fingerprint text)
returns table (new_rev bigint, applied_at timestamptz)
language plpgsql
security definer
set search_path = public, pg_temp
as $fn$
declare
  v_op       record;
  v_item     jsonb;
  v_check    record;
  v_allowed  text[] := array['who_text','what_text','where_text','why_text','how_text','actions_taken'];
  g          public.guard_uirs%rowtype;
  s          public.uir_mcdo_sends%rowtype;
  v_client   uuid;
  v_fields   jsonb := '{}'::jsonb;
  v_set      text := '';
  v_where    text := '';
  v_final    text;
  v_new_rev  bigint;
  v_now      timestamptz := now();
  v_rejected boolean;
begin
  if p_actor is null then
    raise exception 'ai_grammar_apply_system: an actor is required' using errcode = '22023';
  end if;

  perform pg_advisory_xact_lock(hashtext('ai_grammar_op:' || p_op_id::text));
  select * into v_op from public.ai_grammar_apply_ops o where o.op_id = p_op_id;
  if found then
    if v_op.kind <> 'uir' or v_op.report_id <> p_report_id or v_op.actor <> p_actor or v_op.fingerprint <> p_fingerprint
       or v_op.source <> 'mcdo_presend' then
      raise exception 'ai_grammar_apply_system: operation % reused with a different request', p_op_id using errcode = '22023';
    end if;
    return query select v_op.new_rev, v_op.created_at;  -- idempotent retry: no second write, no second history row
    return;
  end if;

  -- Lock order: guard_uirs row, then the send row, then settings (share).
  select * into g from public.guard_uirs where id = p_report_id for no key update;
  if not found or g.deleted_at is not null or g.review_status <> 'approved' then
    return;  -- empty result = "no longer changeable"; the caller drops the work
  end if;
  select * into s from public.uir_mcdo_sends where uir_id = p_report_id for update;
  if not found or s.state <> 'awaiting_ai' or s.ai_op_id is distinct from p_op_id then
    return;
  end if;
  select st.mcdo_client_id into v_client from public.mcdo_form_settings st for share;
  if v_client is null or g.client_id is distinct from v_client then
    return;
  end if;

  if jsonb_typeof(p_items) is distinct from 'array' or jsonb_array_length(p_items) = 0 then
    raise exception 'ai_grammar_apply_system: items must be a non-empty array' using errcode = '22023';
  end if;
  for v_item in select value from jsonb_array_elements(p_items) loop
    select c.field, c.original_text, c.suggested_text, c.source_hash into v_check
      from public.ai_grammar_checks c
     where c.id = (v_item ->> 'check_id')::uuid and c.kind = 'uir' and c.report_id = p_report_id;
    if not found then
      raise exception 'ai_grammar_apply_system: check % is not a review check for this report', v_item ->> 'check_id' using errcode = '22023';
    end if;
    -- a rejected text (any check for the same kind/report/field/hash) is not appliable
    select exists (
      select 1 from public.ai_grammar_checks c2
        join public.ai_grammar_rejections rj on rj.check_id = c2.id
       where c2.kind = 'uir' and c2.report_id = p_report_id
         and c2.field = v_check.field and c2.source_hash = v_check.source_hash
    ) into v_rejected;
    if v_rejected then
      return;
    end if;
    if not (v_check.field = any (v_allowed)) then
      raise exception 'ai_grammar_apply_system: field % not allowed', v_check.field using errcode = '22023';
    end if;
    if v_fields ? v_check.field then
      raise exception 'ai_grammar_apply_system: field % listed twice', v_check.field using errcode = '22023';
    end if;
    v_final := v_item ->> 'final_text';
    if v_final is null or v_final = '' then
      raise exception 'ai_grammar_apply_system: empty final text for %', v_check.field using errcode = '22023';
    end if;
    if v_final = v_check.original_text then
      raise exception 'ai_grammar_apply_system: final text equals the original for % — record a rejection', v_check.field using errcode = '22023';
    end if;
    v_fields := v_fields || jsonb_build_object(v_check.field, jsonb_build_object(
      'check_id', v_item ->> 'check_id',
      'source', case when v_final = v_check.suggested_text then 'ai_approved' else 'ai_edited' end,
      'final_hash', encode(sha256(convert_to(v_final, 'UTF8')), 'hex')));
    v_set   := v_set   || case when v_set = '' then '' else ', ' end || format('%I = %L', v_check.field, v_final);
    v_where := v_where || format(' and %I is not distinct from %L', v_check.field, v_check.original_text);
  end loop;

  -- The actor marker (identical to ai_grammar_apply): record_narrative_history() reads it for the history rows' actor/op/check.
  perform set_config('ai_grammar.apply', jsonb_build_object(
    'v', 1, 'kind', 'uir', 'report_id', p_report_id, 'op_id', p_op_id, 'actor', p_actor,
    'fields', v_fields)::text, true);
  -- The trigger's AI exception: bump input_rev, keep the row `awaiting_ai` (this function queues it below).
  perform set_config('app.mcdo_presend_op', p_op_id::text, true);

  execute format(
    'update public.guard_uirs set %s where id = %L and deleted_at is null and review_status = ''approved'' and narrative_rev = %s%s returning narrative_rev',
    v_set, p_report_id, p_expected_rev, v_where)
  into v_new_rev;

  perform set_config('ai_grammar.apply', '', true);
  perform set_config('app.mcdo_presend_op', '', true);

  if v_new_rev is null then
    return;
  end if;

  -- awaiting_ai -> queued in the same transaction (the row is still locked by us; the trigger only bumped input_rev).
  select * into s from public.uir_mcdo_sends where uir_id = p_report_id;
  if not public.mcdo_transition(
       p_report_id, array['awaiting_ai'], null, 'queued',
       jsonb_build_object('ai_tidy', 'applied', 'prepared_input_rev', s.input_rev),
       p_actor, 'ai', 'ai_presend_applied') then
    raise exception 'ai_grammar_apply_system: could not queue % after the tidy-up', p_report_id using errcode = '55000';
  end if;

  insert into public.ai_grammar_apply_ops (op_id, kind, report_id, actor, expected_rev, fingerprint, new_rev, created_at, source)
  values (p_op_id, 'uir', p_report_id, p_actor, p_expected_rev, p_fingerprint, v_new_rev, v_now, 'mcdo_presend');
  return query select v_new_rev, v_now;
end
$fn$;

revoke all on function public.mcdo_send_claim(text, uuid, uuid) from public, anon, authenticated;
revoke all on function public.mcdo_send_finish_attempt(uuid, text, integer, text, timestamptz) from public, anon, authenticated;
revoke all on function public.mcdo_send_recover(integer) from public, anon, authenticated;
revoke all on function public.mcdo_apply_chain_decisions(text, bigint, jsonb) from public, anon, authenticated;
revoke all on function public.mcdo_transition(uuid, text[], integer, text, jsonb, uuid, text, text) from public, anon, authenticated;
revoke all on function public.mcdo_resolve_uncertain_sent(uuid, integer, text, uuid, text) from public, anon, authenticated;
revoke all on function public.mcdo_import_apply_match(uuid, text, integer, text, uuid, uuid, text) from public, anon, authenticated;
revoke all on function public.ai_grammar_apply_system(uuid, uuid, uuid, bigint, jsonb, text) from public, anon, authenticated;
grant execute on function public.mcdo_send_claim(text, uuid, uuid) to service_role;
grant execute on function public.mcdo_send_finish_attempt(uuid, text, integer, text, timestamptz) to service_role;
grant execute on function public.mcdo_send_recover(integer) to service_role;
grant execute on function public.mcdo_apply_chain_decisions(text, bigint, jsonb) to service_role;
grant execute on function public.mcdo_transition(uuid, text[], integer, text, jsonb, uuid, text, text) to service_role;
grant execute on function public.mcdo_resolve_uncertain_sent(uuid, integer, text, uuid, text) to service_role;
grant execute on function public.mcdo_import_apply_match(uuid, text, integer, text, uuid, uuid, text) to service_role;
grant execute on function public.ai_grammar_apply_system(uuid, uuid, uuid, bigint, jsonb, text) to service_role;

-- 12. Table and column changes.
-- #2008: mcdo_trigger_errors has no "handled" marker, so a repair would re-classify the same UIRs every day without one.
alter table public.mcdo_trigger_errors add column repaired_at timestamptz;
create index mcdo_trigger_errors_unrepaired_idx on public.mcdo_trigger_errors (id) where repaired_at is null and uir_id is not null;

comment on column public.uir_mcdo_sends.filed_at is
  'RECEIPT time (guard_uirs.created_at) ON PURPOSE: orders the claim queue and repeat chains. NOT guard_uirs.filed_at (Submit time: DATE REPORTED + incident_time_suspect). Never align them (#2050: a late offline report would sort before the sent anchor and be sent twice).';
comment on table public.uir_mcdo_sends is
  'One send row per McDo UIR. LOCK ORDER (20261210100000): advisory < type mapping rows < guard_uirs row (KEY SHARE/SHARE/NO KEY UPDATE, never FOR UPDATE) then this row FOR UPDATE, UIR-major ascending < attempt / import row < mcdo_receipts insert < anything setting response_id < mcdo_form_settings (leaf) < mcdo_chain_dirty markers (queued, flushed at the end, sorted) < mcdo_mapping_state.';

-- 13. Daily repair (was U:1181). ONE ascending pass (R-f, C8): a single query unions the candidates of today's four passes plus the #2008
--     repair of failed trigger runs, tagged; each UIR appears once with its tags in precedence order (repair, missing, to_not_eligible,
--     to_received, flag_locked). Per UIR: G FOR NO KEY UPDATE SKIP LOCKED (skipped = left for the next run, as today), then the rules (which take
--     S) with the arguments of the first tag. Chain-dirty marks are queued and written once at the end: the client UPDATE of the settings
--     (L5) first, THEN the flush (L6), the only wait allowed after the settings lock.
--     #2008 (owner decision 1): a UIR with unrepaired mcdo_trigger_errors rows goes back through mcdo_apply_state_rules with sent_changed and
--     type_changed true (stale override dropped; a sent row is flagged edited_after_send). After the G lock the unrepaired rows are RE-READ, so
--     two overlapping runs never bump input_rev twice; success stamps repaired_at, a failure counts as trigger_repair_failed and the rows stay
--     unrepaired. At most 200 error rows per run, oldest first; rows without a uir_id or whose UIR no longer exists are not candidates.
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

  for rec in
    select c.uir_id, array_agg(c.tag order by c.prio) as tags
      from (
        select e.uir_id, 'repair'::text as tag, 1 as prio
          from (select distinct x.uir_id
                  from (select te.uir_id from public.mcdo_trigger_errors te join public.guard_uirs g on g.id = te.uir_id
                         where te.repaired_at is null and te.uir_id is not null order by te.id limit 200) x) e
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
        end;
        continue;
      end if;
    end if;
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

  if v_count = 1 and v_found is distinct from v_current then
    update public.mcdo_form_settings set mcdo_client_id = v_found, updated_at = now() where id;
    v_changed := true;
  end if;
  if v_opened then perform public.mcdo_chain_dirty_flush(); end if;
  return jsonb_build_object('inserted', v_ins, 'to_not_eligible', v_ne, 'to_received', v_rec, 'flagged_locked', v_flag,
                            'client_changed', v_changed, 'client_unresolved', v_count <> 1,
                            'trigger_repaired', v_rep, 'trigger_repair_failed', v_repfail);
end
$fn$;

revoke all on function public.mcdo_reconcile() from public, anon, authenticated;
grant execute on function public.mcdo_reconcile() to service_role;

-- 14. The two statement-level sync triggers on guard_uirs are the LAST DDL: they take SHARE ROW EXCLUSIVE until commit, so a guard_uirs writer
--     already in flight delays this step (at most until the 3 s lock_timeout aborts the file for a re-run), and none can be mid-statement
--     across the swap: every statement is fired by exactly one of the old row trigger (now a no-op) and these. Two triggers because
--     PostgreSQL rejects transition tables on a multi-event trigger and on a trigger with a column list.
create trigger trg_mcdo_send_sync_ins
  after insert on public.guard_uirs
  referencing new table as new_rows
  for each statement execute function public.guard_uirs_mcdo_send_sync_ins();
create trigger trg_mcdo_send_sync_upd
  after update on public.guard_uirs
  referencing old table as old_rows new table as new_rows
  for each statement execute function public.guard_uirs_mcdo_send_sync_upd();

-- 15. Postconditions (catalog only, replay safe). Every problem is collected, then raised once.
do $mig$
declare
  v_problems text[] := '{}'::text[];
  v_fn       record;
  v_n        integer;
begin
  for v_fn in
    select p.oid, p.proname, p.prosecdef, p.proconfig, pg_get_function_identity_arguments(p.oid) as args
      from pg_proc p
     where p.pronamespace = 'public'::regnamespace
       and p.proname in ('mcdo_chain_dirty_queue', 'mcdo_chain_dirty_flush', 'mcdo_sync_guard_rows', 'guard_uirs_mcdo_send_sync_ins',
                         'guard_uirs_mcdo_send_sync_upd', 'guard_uirs_mcdo_send_sync', 'mcdo_apply_state_rules', 'mcdo_send_begin_attempt',
                         'mcdo_send_finish_attempt', 'mcdo_send_recover', 'mcdo_apply_chain_decisions', 'mcdo_transition', 'mcdo_send_claim',
                         'invalidate_mcdo_sends', 'mcdo_save_type_mapping', 'mcdo_reconcile', 'ai_grammar_apply_system',
                         'mcdo_resolve_uncertain_sent', 'mcdo_import_apply_match', 'stores_resync_uir_client_id', 'detachments_resync_uir_client_id')
  loop
    if not v_fn.prosecdef then v_problems := v_problems || format('%s(%s) is not SECURITY DEFINER', v_fn.proname, v_fn.args); end if;
    if not exists (select 1 from unnest(coalesce(v_fn.proconfig, '{}'::text[])) c where c like 'search_path=%') then
      v_problems := v_problems || format('%s(%s) lost its search_path', v_fn.proname, v_fn.args);
    end if;
    if has_function_privilege('anon', v_fn.oid, 'execute') or has_function_privilege('authenticated', v_fn.oid, 'execute') then
      v_problems := v_problems || format('%s(%s) is executable by anon or authenticated', v_fn.proname, v_fn.args);
    end if;
    if not has_function_privilege('service_role', v_fn.oid, 'execute') then
      v_problems := v_problems || format('%s(%s) is not executable by service_role', v_fn.proname, v_fn.args);
    end if;
    if v_fn.proname <> 'ai_grammar_apply_system' and v_fn.proname ~ '^(mcdo_|invalidate_mcdo|guard_uirs_mcdo)'
       and exists (select 1 from pg_proc q where q.oid = v_fn.oid and q.prosrc ~* 'guard_uirs[^;]{0,80}for update') then
      v_problems := v_problems || format('%s(%s) takes a guard_uirs row FOR UPDATE', v_fn.proname, v_fn.args);
    end if;
  end loop;
  select count(*) into v_n from pg_proc p
   where p.pronamespace = 'public'::regnamespace and p.proname = 'ai_grammar_apply_system' and p.prosrc ~* 'guard_uirs[^;]{0,80}for update';
  if v_n <> 0 then v_problems := v_problems || 'ai_grammar_apply_system takes a guard_uirs row FOR UPDATE'::text; end if;

  if not exists (select 1 from pg_class c where c.oid = 'public.mcdo_mapping_state'::regclass and c.relrowsecurity) then
    v_problems := v_problems || 'mcdo_mapping_state has no row level security'::text;
  end if;
  if (select count(*) from public.mcdo_mapping_state) <> 1
     or (select m.mapping_version from public.mcdo_mapping_state m) is distinct from (select s.mapping_version from public.mcdo_form_settings s) then
    v_problems := v_problems || 'mcdo_mapping_state is not one row equal to mcdo_form_settings.mapping_version'::text;
  end if;
  if exists (select 1 from public.uir_mcdo_sends s where s.mapping_version > (select m.mapping_version from public.mcdo_mapping_state m)) then
    v_problems := v_problems || 'a send row is stamped with a mapping_version above mcdo_mapping_state'::text;
  end if;
  if not exists (select 1 from pg_trigger t where t.tgrelid = 'public.mcdo_form_settings'::regclass and t.tgname = 'mcdo_settings_mapping_version_frozen'
                   and not t.tgisinternal and t.tgenabled = 'O') then
    v_problems := v_problems || 'the mapping_version freeze trigger is missing or disabled'::text;
  end if;
  if not exists (select 1 from pg_trigger t where t.tgrelid = 'public.guard_uirs'::regclass and t.tgname = 'trg_mcdo_send_sync_ins' and not t.tgisinternal
                   and t.tgenabled = 'O' and (t.tgtype & 1) = 0 and t.tgnewtable is not null)
     or not exists (select 1 from pg_trigger t where t.tgrelid = 'public.guard_uirs'::regclass and t.tgname = 'trg_mcdo_send_sync_upd' and not t.tgisinternal
                   and t.tgenabled = 'O' and (t.tgtype & 1) = 0 and t.tgnewtable is not null and t.tgoldtable is not null) then
    v_problems := v_problems || 'the statement-level guard_uirs sync triggers are missing, disabled or have no transition tables'::text;
  end if;
  if not exists (select 1 from pg_trigger t where t.tgrelid = 'public.guard_uirs'::regclass and t.tgname = 'trg_mcdo_send_sync' and not t.tgisinternal)
     or (select p.prosrc from pg_proc p where p.pronamespace = 'public'::regnamespace and p.proname = 'guard_uirs_mcdo_send_sync') !~ '^\s*begin return null; end\s*$' then
    v_problems := v_problems || 'trg_mcdo_send_sync must still exist with a no-op function'::text;
  end if;
  -- the file ran as ONE transaction: the saver's advisory lock is still held by this backend at the end
  if not exists (
    select 1 from pg_locks l
     where l.locktype = 'advisory' and l.pid = pg_backend_pid() and l.granted
       and ((l.classid::bigint << 32) | l.objid::bigint) = hashtextextended('mcdo_save_type_mapping', 0)
  ) then
    v_problems := v_problems || 'the saver advisory lock is no longer held: the runner did not run this file as one transaction'::text;
  end if;

  if cardinality(v_problems) > 0 then
    raise exception E'mcdo lock order: % postcondition(s) failed:\n  - %', cardinality(v_problems), array_to_string(v_problems, E'\n  - ')
      using errcode = 'P0001';
  end if;
end
$mig$;
