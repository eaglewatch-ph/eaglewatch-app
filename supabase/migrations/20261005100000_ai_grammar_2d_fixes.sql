-- supabase/migrations/20261005100000_ai_grammar_2d_fixes.sql
--
-- AI grammar review, PR 2d — closes two findings from the Codex review of the
-- merged PR 2. Three function changes, no table or data changes:
--
--   1. NEW ai_grammar_reject (Codex #1): rejectGrammar used to insert a
--      rejection with no lock and no narrative_rev bump, and the apply RPC
--      never looked at rejections, so an approve and a reject of the same
--      suggestion could BOTH succeed. The reject RPC now takes the report-row
--      lock first and re-checks eligibility, actor authority, rev and text.
--   2. ai_grammar_apply (Codex #1): takes the same report-row lock (select …
--      for update) before validating items, and returns an EMPTY result (no
--      write, no op row) when any item's text already has a rejection.
--      Rejection is per text (kind/report/field/source_hash), as in
--      ai_grammar_field_state. Otherwise the body is unchanged.
--   3. ai_grammar_end_batch (Codex #2): leftover pending runs become
--      outcome='error' with their reserved cost_usd KEPT (a result missing
--      from a finished stream is not proof the request was unbilled), and the
--      function reports released_usd = 0. The field is re-requested by a later
--      batch (batch_result_missing is infra-excluded in the candidates fn).
--
-- Every existing SET / grant of the two replaced functions is carried forward
-- (CREATE OR REPLACE replaces the whole proconfig array — lint:plan-cache).

-- 1. The reject RPC (Codex #1). Service role only.
create or replace function public.ai_grammar_reject(
  p_kind text, p_report_id uuid, p_check_id uuid, p_actor uuid, p_expected_rev bigint)
returns text
language plpgsql
set search_path = public
as $fn$
declare
  v_table   text;
  v_allowed text[];
  v_state   text;
  v_auth    text;
  v_check   record;
  v_rev     bigint;
  v_cur     text;
begin
  if p_kind = 'ci' then
    v_table   := 'sa_critical_incidents';
    v_allowed := array['who_text','what_text','when_text','where_text','why_text','how_text',
                       'investigation_result','actions_taken','recommendation'];
    v_state   := 'status = ''resolved''';
    v_auth    := format('public.ai_grammar_actor_can_update_ci(%L::uuid, submitted_by, assigned_to)', p_actor);
  elsif p_kind = 'uir' then
    v_table   := 'guard_uirs';
    v_allowed := array['who_text','what_text','where_text','why_text','how_text','actions_taken'];
    v_state   := 'review_status = ''pending''';
    v_auth    := format('public.ai_grammar_actor_can_update_uir(%L::uuid, store_id, detachment_id)', p_actor);
  else
    raise exception 'ai_grammar_reject: unknown kind %', p_kind using errcode = '22023';
  end if;

  select c.field, c.original_text into v_check
    from public.ai_grammar_checks c
   where c.id = p_check_id and c.kind = p_kind and c.report_id = p_report_id;
  if not found then
    raise exception 'ai_grammar_reject: check % is not a check for this report', p_check_id using errcode = '22023';
  end if;
  if not (v_check.field = any (v_allowed)) then
    raise exception 'ai_grammar_reject: field % not allowed', v_check.field using errcode = '22023';
  end if;

  -- Same row lock as ai_grammar_apply (2d, Codex #1), with the same
  -- commit-time eligibility + authority predicates.
  execute format(
    'select narrative_rev, %I from public.%I where id = %L and deleted_at is null and %s and %s for update',
    v_check.field, v_table, p_report_id, v_state, v_auth)
  into v_rev, v_cur;
  if v_rev is null then
    return 'ineligible';
  end if;
  if v_rev <> p_expected_rev or v_cur is distinct from v_check.original_text then
    return 'conflict';
  end if;

  insert into public.ai_grammar_rejections (check_id, decided_by)
  values (p_check_id, p_actor)
  on conflict do nothing;
  return 'ok';
end
$fn$;
revoke execute on function public.ai_grammar_reject(text, uuid, uuid, uuid, bigint) from public, anon, authenticated;
grant execute on function public.ai_grammar_reject(text, uuid, uuid, uuid, bigint) to service_role;

-- 2. The apply RPC: row lock + rejected text refused (Codex #1).
create or replace function public.ai_grammar_apply(
  p_kind text, p_report_id uuid, p_op_id uuid, p_actor uuid,
  p_expected_rev bigint, p_items jsonb, p_fingerprint text)
returns table (new_rev bigint, applied_at timestamptz)
language plpgsql
set search_path = public
as $fn$
declare
  v_op       record;
  v_item     jsonb;
  v_check    record;
  v_allowed  text[];
  v_table    text;
  v_state    text;
  v_auth     text;
  v_fields   jsonb := '{}'::jsonb;
  v_set      text := '';
  v_where    text := '';
  v_final    text;
  v_new_rev  bigint;
  v_now      timestamptz := now();
  v_rejected boolean;
begin
  if p_kind = 'ci' then
    v_table   := 'sa_critical_incidents';
    v_allowed := array['who_text','what_text','when_text','where_text','why_text','how_text',
                       'investigation_result','actions_taken','recommendation'];
    v_state   := 'status = ''resolved''';
    v_auth    := format('public.ai_grammar_actor_can_update_ci(%L::uuid, submitted_by, assigned_to)', p_actor);
  elsif p_kind = 'uir' then
    v_table   := 'guard_uirs';
    v_allowed := array['who_text','what_text','where_text','why_text','how_text','actions_taken'];
    v_state   := 'review_status = ''pending''';
    v_auth    := format('public.ai_grammar_actor_can_update_uir(%L::uuid, store_id, detachment_id)', p_actor);
  else
    raise exception 'ai_grammar_apply: unknown kind %', p_kind using errcode = '22023';
  end if;

  perform pg_advisory_xact_lock(hashtext('ai_grammar_op:' || p_op_id::text));
  select * into v_op from public.ai_grammar_apply_ops o where o.op_id = p_op_id;
  if found then
    if v_op.kind <> p_kind or v_op.report_id <> p_report_id or v_op.actor <> p_actor or v_op.fingerprint <> p_fingerprint then
      raise exception 'ai_grammar_apply: operation % reused with a different request', p_op_id using errcode = '22023';
    end if;
    return query select v_op.new_rev, v_op.created_at;
    return;
  end if;

  -- 2d (Codex #1): serialise with ai_grammar_reject — both take this row lock
  -- first, so the rejection check below sees a rejection committed while we
  -- waited (each statement takes a fresh snapshot once the lock is granted).
  execute format('select 1 from public.%I where id = %L for update', v_table, p_report_id);

  if jsonb_typeof(p_items) is distinct from 'array' or jsonb_array_length(p_items) = 0 then
    raise exception 'ai_grammar_apply: items must be a non-empty array' using errcode = '22023';
  end if;
  for v_item in select value from jsonb_array_elements(p_items) loop
    select c.field, c.original_text, c.suggested_text, c.source_hash into v_check
      from public.ai_grammar_checks c
     where c.id = (v_item ->> 'check_id')::uuid and c.kind = p_kind and c.report_id = p_report_id;
    if not found then
      raise exception 'ai_grammar_apply: check % is not a review check for this report', v_item ->> 'check_id' using errcode = '22023';
    end if;
    -- 2d: a rejected text (any check for the same kind/report/field/hash —
    -- rejection is per text, as in ai_grammar_field_state) is not appliable.
    select exists (
      select 1 from public.ai_grammar_checks c2
        join public.ai_grammar_rejections rj on rj.check_id = c2.id
       where c2.kind = p_kind and c2.report_id = p_report_id
         and c2.field = v_check.field and c2.source_hash = v_check.source_hash
    ) into v_rejected;
    if v_rejected then
      return;  -- empty result = "no longer changeable"; the action reclassifies
    end if;
    if not (v_check.field = any (v_allowed)) then
      raise exception 'ai_grammar_apply: field % not allowed', v_check.field using errcode = '22023';
    end if;
    if v_fields ? v_check.field then
      raise exception 'ai_grammar_apply: field % listed twice', v_check.field using errcode = '22023';
    end if;
    v_final := v_item ->> 'final_text';
    if v_final is null or v_final = '' then
      raise exception 'ai_grammar_apply: empty final text for %', v_check.field using errcode = '22023';
    end if;
    if v_final = v_check.original_text then
      raise exception 'ai_grammar_apply: final text equals the original for % — record a rejection', v_check.field using errcode = '22023';
    end if;
    v_fields := v_fields || jsonb_build_object(v_check.field, jsonb_build_object(
      'check_id', v_item ->> 'check_id',
      'source', case when v_final = v_check.suggested_text then 'ai_approved' else 'ai_edited' end,
      'final_hash', encode(sha256(convert_to(v_final, 'UTF8')), 'hex')));
    v_set   := v_set   || case when v_set = '' then '' else ', ' end || format('%I = %L', v_check.field, v_final);
    v_where := v_where || format(' and %I is not distinct from %L', v_check.field, v_check.original_text);
  end loop;

  perform set_config('ai_grammar.apply', jsonb_build_object(
    'v', 1, 'kind', p_kind, 'report_id', p_report_id, 'op_id', p_op_id, 'actor', p_actor,
    'fields', v_fields)::text, true);

  execute format(
    'update public.%I set %s where id = %L and deleted_at is null and %s and %s and narrative_rev = %s%s returning narrative_rev',
    v_table, v_set, p_report_id, v_state, v_auth, p_expected_rev, v_where)
  into v_new_rev;

  perform set_config('ai_grammar.apply', '', true);

  if v_new_rev is null then
    return;
  end if;

  insert into public.ai_grammar_apply_ops (op_id, kind, report_id, actor, expected_rev, fingerprint, new_rev, created_at)
  values (p_op_id, p_kind, p_report_id, p_actor, p_expected_rev, p_fingerprint, v_new_rev, v_now);
  return query select v_new_rev, v_now;
end
$fn$;

revoke execute on function public.ai_grammar_apply(text, uuid, uuid, uuid, bigint, jsonb, text) from public, anon, authenticated;
grant execute on function public.ai_grammar_apply(text, uuid, uuid, uuid, bigint, jsonb, text) to service_role;

-- 3. end_batch keeps the reserved estimate (Codex #2).
create or replace function public.ai_grammar_end_batch(p_batch_id uuid, p_error_code text)
returns table (released_count int, released_usd numeric)
language plpgsql
set search_path = public
as $fn$
declare
  v_new_status text;
  v_released_count int;
begin
  update public.ai_grammar_batches
     set status = 'ended', ended_at = now()
   where id = p_batch_id
     and status = 'collecting'
  returning status into v_new_status;

  if v_new_status is null then
    raise exception 'ai_grammar_end_batch: batch % is not a collecting batch (already ended/failed, or not claimed)', p_batch_id
      using errcode = '22023';
  end if;

  select count(*) into v_released_count
    from public.ai_grammar_runs where batch_id = p_batch_id and outcome = 'pending';

  -- 2d (Codex #2): a result missing from a finished stream is not proof the
  -- request was unbilled — keep the reserved estimate as its cost. The field
  -- is re-requested by a later batch (batch_result_missing is infra-excluded
  -- from the 3-failure rule in ai_grammar_batch_candidates).
  update public.ai_grammar_runs
     set outcome = 'error', error_code = coalesce(p_error_code, 'batch_result_missing')
   where batch_id = p_batch_id and outcome = 'pending';

  return query select v_released_count, 0::numeric;
end
$fn$;
revoke execute on function public.ai_grammar_end_batch(uuid, text) from public, anon, authenticated;
grant execute on function public.ai_grammar_end_batch(uuid, text) to service_role;
