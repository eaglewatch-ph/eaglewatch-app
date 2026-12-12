-- 20261222100000_mcdo_send_trigger_error_fence.sql
-- #2231: a UIR with an unrepaired mcdo_trigger_errors row is not sent until mcdo_reconcile repairs it.
-- Why: when the statement-level sync trigger's marker flush fails (mcdo_sync_guard_rows), every send-row change of the statement is rolled back and one
-- mcdo_trigger_errors row is written per UIR. An edited queued row therefore stays 'queued' with its OLD input_rev, and neither the claim nor
-- mcdo_send_begin_attempt looked at the error table, so the sender could claim and POST the stale row (stale repeat-chain decision, override_mcdo_type not
-- cleared, no AI tidy of the edited text) before the daily repair ran; the repair then only flagged edited_after_send on the already-sent row.
-- Fix, two fences on the same condition (an mcdo_trigger_errors row for the UIR with repaired_at IS NULL):
--   (a) mcdo_send_claim skips such rows in both the candidate scan and the locked re-select, so claim and recover never spin on a refused row;
--   (b) mcdo_send_begin_attempt refuses them (returns null, as for every other "not sendable" case). The sender (lib/mcdo-form/sender.ts dropRow) then puts the
--       row back to 'received' (or keeps it 'queued' while a switch/pause/backoff is on), nothing is posted, and it is re-classified from the current text.
-- mcdo_reconcile is unchanged: it re-applies the rules to the UIR and stamps repaired_at, after which the row is claimable again. Only unrepaired rows
-- count; an error row without uir_id (or of a deleted UIR) never blocks anything.
-- Both functions: bodies of 20261210100000 with the one added condition each; SET clauses, SECURITY DEFINER and the service_role-only grants restated (h28, h33).
-- A partial index serves the per-candidate lookup.

create index if not exists mcdo_trigger_errors_unrepaired_uir_idx on public.mcdo_trigger_errors (uir_id) where repaired_at is null and uir_id is not null;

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
  -- #2231: an unrepaired statement-trigger failure means the row may carry stale input (its edit was rolled back with a failed marker flush): not sendable until
  -- mcdo_reconcile repairs it. G is held FOR SHARE, so an error row written by an editing transaction is committed and visible here.
  if exists (select 1 from public.mcdo_trigger_errors te where te.uir_id = p_uir and te.repaired_at is null) then return null; end if;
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
         and not exists (select 1 from public.mcdo_trigger_errors te where te.uir_id = s.uir_id and te.repaired_at is null)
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
         and not exists (select 1 from public.mcdo_trigger_errors te where te.uir_id = s.uir_id and te.repaired_at is null)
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

revoke all on function public.mcdo_send_begin_attempt(uuid, uuid, uuid, integer, jsonb, text, text, integer, text) from public, anon, authenticated;
revoke all on function public.mcdo_send_claim(text, uuid, uuid) from public, anon, authenticated;
grant execute on function public.mcdo_send_begin_attempt(uuid, uuid, uuid, integer, jsonb, text, text, integer, text) to service_role;
grant execute on function public.mcdo_send_claim(text, uuid, uuid) to service_role;
