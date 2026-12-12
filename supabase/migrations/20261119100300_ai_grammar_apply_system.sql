-- McDo pre-send tidy-up (plan Task 8): the system twin of ai_grammar_apply for kind 'uir'.
--
-- The user path (ai_grammar_apply) is reviewer-driven and only touches PENDING UIRs. The McDo sender tidies the text of an
-- already APPROVED UIR just before it goes out, with no human in the loop, so it needs its own entry point:
--   * ai_grammar_apply_ops.source records which path wrote an op ('user' | 'mcdo_presend').
--   * ai_grammar_apply_system(...) has the same body as the current ai_grammar_apply (20261005100000_ai_grammar_2d_fixes.sql)
--     for kind 'uir', EXCEPT the authorization arm: it applies only when the UIR is approved, not deleted, a McDo UIR
--     (guard_uirs.client_id = mcdo_form_settings.mcdo_client_id) and its uir_mcdo_sends row is `awaiting_ai` with
--     ai_op_id = p_op_id. It sets the same `ai_grammar.apply` marker the user path sets (so record_narrative_history() accepts
--     the write and files the history row under p_actor), sets app.mcdo_presend_op (so guard_uirs_mcdo_send_sync() bumps
--     input_rev but keeps the send row), and in the SAME transaction moves the send row awaiting_ai -> queued with
--     ai_tidy = 'applied' and prepared_input_rev = input_rev.
-- Lock order (global): guard_uirs row -> uir_mcdo_sends row -> mcdo_form_settings (share).
-- Service role only. SECURITY DEFINER so it can read the send/settings tables, which no session role (service role included
-- via PostgREST table access) is granted; the marker still needs a service_role JWT (record_narrative_history checks it).
--
-- Rollback: drop function public.ai_grammar_apply_system(uuid, uuid, uuid, bigint, jsonb, text);
--           alter table public.ai_grammar_apply_ops drop column source;

alter table public.ai_grammar_apply_ops
  add column source text not null default 'user' check (source in ('user', 'mcdo_presend'));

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
  select * into g from public.guard_uirs where id = p_report_id for update;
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

revoke execute on function public.ai_grammar_apply_system(uuid, uuid, uuid, bigint, jsonb, text) from public, anon, authenticated;
grant execute on function public.ai_grammar_apply_system(uuid, uuid, uuid, bigint, jsonb, text) to service_role;
