-- Proof for ai_grammar_apply_system (plan Task 8): the McDo pre-send tidy-up applies AI suggestions to an APPROVED McDo UIR
-- that is `awaiting_ai`, files the history row under the actor, records the op with source 'mcdo_presend', and queues the
-- send row in the same transaction. Synthetic fixtures only; everything rolls back. Run by `supabase test db`.
begin;
create extension if not exists pgtap with schema extensions;
select plan(29);

-- ---- fixtures -------------------------------------------------------------------------------------------------------------
insert into auth.users (id, email, aud, role) values
  ('a0000000-0000-4000-8000-000000000004', 'pgtap-aigs-guard@pgtap.invalid', 'authenticated', 'authenticated'),
  ('a0000000-0000-4000-8000-000000000007', 'pgtap-aigs-actor@pgtap.invalid', 'authenticated', 'authenticated');
insert into public.clients (id, name) values
  ('c0000000-0000-4000-8000-000000000001', 'McDonalds'),
  ('c0000000-0000-4000-8000-000000000002', 'pgTAP Other Client');
insert into public.detachments (id, name, area, city, client_id, start_date) values
  ('d0000000-0000-4000-8000-000000000001', 'pgTAP McDo D1',  'NCR', 'Pgtap City', 'c0000000-0000-4000-8000-000000000001', '2025-01-01'),
  ('d0000000-0000-4000-8000-000000000002', 'pgTAP Other D2', 'NCR', 'Pgtap City', 'c0000000-0000-4000-8000-000000000002', '2025-01-01');
insert into public.employees (id, employee_type, user_id) values ('e0000000-0000-4000-8000-000000000002', 'guard', 'a0000000-0000-4000-8000-000000000004');
update public.mcdo_form_settings set mcdo_client_id = 'c0000000-0000-4000-8000-000000000001', new_enabled_at = null;

insert into public.ai_grammar_runs (id, kind, model, outcome) values ('f0000000-0000-4000-8000-000000000001', 'uir', 'pgtap-model', 'ok');

-- U1 awaiting_ai (op O1) | U2 awaiting_ai but asked with the wrong op | U3 received | U4 pending | U5 other client, approved
-- U6 awaiting_ai (op O6), asked by an authenticated session | U7 awaiting_ai, user-path regression
create function pg_temp.mku(n int, p_det uuid, p_status text) returns uuid language plpgsql as $$
declare v uuid := ('b2000000-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid;
begin
  insert into public.guard_uirs (id, guard_id, submitted_by, detachment_id, review_status, incident_date, incident_type, risk_category, what_text, how_text)
  values (v, 'e0000000-0000-4000-8000-000000000002', 'a0000000-0000-4000-8000-000000000004', p_det, p_status,
          '2026-11-01 02:00+00', 'Theft', 'blue', 'synthetic what ' || n, 'synthetic how ' || n);
  return v;
end $$;
create function pg_temp.mkchk(p_uir uuid, p_field text, p_orig text, p_sugg text) returns uuid language plpgsql as $$
declare v uuid := gen_random_uuid();
begin
  insert into public.ai_grammar_checks (id, kind, report_id, field, source_hash, original_text, suggested_text, run_id)
  values (v, 'uir', p_uir, p_field, encode(sha256(convert_to(p_orig, 'UTF8')), 'hex'), p_orig, p_sugg, 'f0000000-0000-4000-8000-000000000001');
  return v;
end $$;
create function pg_temp.await(p_uir uuid, p_op uuid) returns void language sql as $$
  update public.uir_mcdo_sends set state = 'awaiting_ai', ai_op_id = p_op, ai_tidy = 'pending', prepared_input_rev = input_rev where uir_id = p_uir
$$;
create temp table ctx (k text primary key, v text);

select pg_temp.mku(1, 'd0000000-0000-4000-8000-000000000001', 'approved');
select pg_temp.mku(2, 'd0000000-0000-4000-8000-000000000001', 'approved');
select pg_temp.mku(3, 'd0000000-0000-4000-8000-000000000001', 'approved');
select pg_temp.mku(4, 'd0000000-0000-4000-8000-000000000001', 'pending');
select pg_temp.mku(5, 'd0000000-0000-4000-8000-000000000002', 'approved');
select pg_temp.mku(6, 'd0000000-0000-4000-8000-000000000001', 'approved');
select pg_temp.mku(7, 'd0000000-0000-4000-8000-000000000001', 'approved');

select pg_temp.await('b2000000-0000-4000-8000-000000000001', '01000000-0000-4000-8000-000000000001');
select pg_temp.await('b2000000-0000-4000-8000-000000000002', '01000000-0000-4000-8000-000000000002');
select pg_temp.await('b2000000-0000-4000-8000-000000000006', '01000000-0000-4000-8000-000000000006');
select pg_temp.await('b2000000-0000-4000-8000-000000000007', '01000000-0000-4000-8000-000000000007');

-- one check per UIR (what_text), plus a how_text check on U1
insert into ctx select 'c' || n, pg_temp.mkchk(('b2000000-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid, 'what_text',
                                              'synthetic what ' || n, 'Synthetic what ' || n || '.')::text
  from generate_series(1, 7) n;
insert into ctx select 'c1how', pg_temp.mkchk('b2000000-0000-4000-8000-000000000001', 'how_text', 'synthetic how 1', 'Synthetic how 1.')::text;
create function pg_temp.items(p_k text, p_text text) returns jsonb language sql as $$
  select jsonb_build_array(jsonb_build_object('check_id', (select v from ctx where k = p_k), 'final_text', p_text))
$$;
create function pg_temp.rev(n int) returns bigint language sql as $$
  select narrative_rev from public.guard_uirs where id = ('b2000000-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid
$$;

-- the service role's JWT (the history trigger refuses the AI marker for any other role)
select set_config('request.jwt.claims', '{"role":"service_role"}', true);

-- ---- privileges -----------------------------------------------------------------------------------------------------------
select ok(not has_function_privilege('authenticated', 'public.ai_grammar_apply_system(uuid,uuid,uuid,bigint,jsonb,text)', 'execute'), 'authenticated has no EXECUTE');
select ok(not has_function_privilege('anon', 'public.ai_grammar_apply_system(uuid,uuid,uuid,bigint,jsonb,text)', 'execute'), 'anon has no EXECUTE');
select ok(has_function_privilege('service_role', 'public.ai_grammar_apply_system(uuid,uuid,uuid,bigint,jsonb,text)', 'execute'), 'service_role has EXECUTE');
select is((select proconfig::text from pg_proc where proname = 'ai_grammar_apply_system'), '{"search_path=public, pg_temp"}', 'search_path is pinned');
select is((select column_default || '/' || is_nullable from information_schema.columns
            where table_schema = 'public' and table_name = 'ai_grammar_apply_ops' and column_name = 'source'), '''user''::text/NO', 'ops.source defaults to user, not null');
select throws_ok($$ insert into public.ai_grammar_apply_ops (op_id, kind, report_id, actor, expected_rev, fingerprint, new_rev, source)
                     values (gen_random_uuid(), 'uir', gen_random_uuid(), gen_random_uuid(), 1, 'x', 2, 'bogus') $$,
                 '23514', null, 'ops.source only allows user / mcdo_presend');

set local role authenticated;
select throws_ok($$ select * from public.ai_grammar_apply_system('b2000000-0000-4000-8000-000000000006', '01000000-0000-4000-8000-000000000006',
                      'a0000000-0000-4000-8000-000000000007', 1, '[]'::jsonb, 'fp') $$,
                 '42501', null, 'an authenticated caller is refused');
reset role;
select is((select state from public.uir_mcdo_sends where uir_id = 'b2000000-0000-4000-8000-000000000006'), 'awaiting_ai', 'the refused call changed nothing');

-- ---- refusals (empty result = "no longer changeable"; nothing is written) --------------------------------------------------
select is_empty($$ select * from public.ai_grammar_apply_system('b2000000-0000-4000-8000-000000000004', '01000000-0000-4000-8000-000000000004',
                     'a0000000-0000-4000-8000-000000000007', pg_temp.rev(4), pg_temp.items('c4', 'Synthetic what 4.'), 'fp') $$,
               'refuses a pending UIR');
select is((select what_text from public.guard_uirs where id = 'b2000000-0000-4000-8000-000000000004'), 'synthetic what 4', 'pending UIR text untouched');

-- U5: approved, other client: give it a send row anyway so only the McDo test can refuse it
insert into public.uir_mcdo_sends (uir_id, lane, state, ai_op_id, incident_day, filed_at)
values ('b2000000-0000-4000-8000-000000000005', 'backlog', 'awaiting_ai', '01000000-0000-4000-8000-000000000005', '2026-11-01', now());
select is_empty($$ select * from public.ai_grammar_apply_system('b2000000-0000-4000-8000-000000000005', '01000000-0000-4000-8000-000000000005',
                     'a0000000-0000-4000-8000-000000000007', pg_temp.rev(5), pg_temp.items('c5', 'Synthetic what 5.'), 'fp') $$,
               'refuses a non-McDo UIR');
select is((select what_text from public.guard_uirs where id = 'b2000000-0000-4000-8000-000000000005'), 'synthetic what 5', 'non-McDo UIR text untouched');

select is_empty($$ select * from public.ai_grammar_apply_system('b2000000-0000-4000-8000-000000000002', '01000000-0000-4000-8000-0000000000ff',
                     'a0000000-0000-4000-8000-000000000007', pg_temp.rev(2), pg_temp.items('c2', 'Synthetic what 2.'), 'fp') $$,
               'refuses a wrong op id');
select is((select what_text from public.guard_uirs where id = 'b2000000-0000-4000-8000-000000000002'), 'synthetic what 2', 'wrong-op UIR text untouched');

select is_empty($$ select * from public.ai_grammar_apply_system('b2000000-0000-4000-8000-000000000003', '01000000-0000-4000-8000-000000000003',
                     'a0000000-0000-4000-8000-000000000007', pg_temp.rev(3), pg_temp.items('c3', 'Synthetic what 3.'), 'fp') $$,
               'refuses a send row that is not awaiting_ai');
select is((select what_text from public.guard_uirs where id = 'b2000000-0000-4000-8000-000000000003'), 'synthetic what 3', 'not-awaiting UIR text untouched');
select is((select count(*)::int from public.ai_grammar_apply_ops), 0, 'no refusal wrote an op row');

-- ---- success ---------------------------------------------------------------------------------------------------------------
insert into ctx values ('rev0', (select input_rev::text from public.uir_mcdo_sends where uir_id = 'b2000000-0000-4000-8000-000000000001'));
insert into ctx values ('nrev0', pg_temp.rev(1)::text);

select is((select new_rev from public.ai_grammar_apply_system('b2000000-0000-4000-8000-000000000001', '01000000-0000-4000-8000-000000000001',
             'a0000000-0000-4000-8000-000000000007', pg_temp.rev(1),
             jsonb_build_array(
               jsonb_build_object('check_id', (select v from ctx where k = 'c1'), 'final_text', 'Synthetic what 1.'),
               jsonb_build_object('check_id', (select v from ctx where k = 'c1how'), 'final_text', 'Synthetic how 1.')), 'fp1')),
          (select v::bigint + 1 from ctx where k = 'nrev0'), 'success: returns the new narrative_rev');
select is((select what_text || '|' || how_text from public.guard_uirs where id = 'b2000000-0000-4000-8000-000000000001'),
          'Synthetic what 1.|Synthetic how 1.', 'success: both fields changed');
select is((select count(*)::int from public.report_text_history where kind = 'uir' and report_id = 'b2000000-0000-4000-8000-000000000001' and actor = 'a0000000-0000-4000-8000-000000000007'
            and source = 'ai_approved' and ai_stage = 'review' and op_id = '01000000-0000-4000-8000-000000000001'),
          2, 'success: a history row per field under the actor and op, ai_approved');
select is((select source from public.ai_grammar_apply_ops where op_id = '01000000-0000-4000-8000-000000000001'), 'mcdo_presend', 'success: op row has source mcdo_presend');
select is((select state || '/' || ai_tidy from public.uir_mcdo_sends where uir_id = 'b2000000-0000-4000-8000-000000000001'), 'queued/applied', 'success: send row queued, ai_tidy applied');
select is((select input_rev - (select v::int from ctx where k = 'rev0') from public.uir_mcdo_sends where uir_id = 'b2000000-0000-4000-8000-000000000001'), 1, 'success: input_rev bumped exactly once');
select is((select prepared_input_rev = input_rev from public.uir_mcdo_sends where uir_id = 'b2000000-0000-4000-8000-000000000001'), true, 'success: prepared_input_rev = input_rev');
select is((select count(*)::int from public.uir_mcdo_send_events where uir_id = 'b2000000-0000-4000-8000-000000000001' and from_state = 'awaiting_ai' and to_state = 'queued' and source = 'ai'),
          1, 'success: one awaiting_ai -> queued event');

-- ---- idempotency -----------------------------------------------------------------------------------------------------------
select is((select new_rev from public.ai_grammar_apply_system('b2000000-0000-4000-8000-000000000001', '01000000-0000-4000-8000-000000000001',
             'a0000000-0000-4000-8000-000000000007', (select v::bigint from ctx where k = 'nrev0'),
             jsonb_build_array(
               jsonb_build_object('check_id', (select v from ctx where k = 'c1'), 'final_text', 'Synthetic what 1.'),
               jsonb_build_object('check_id', (select v from ctx where k = 'c1how'), 'final_text', 'Synthetic how 1.')), 'fp1')),
          pg_temp.rev(1), 'same op id again: returns the recorded result');
select is((select count(*)::int from public.report_text_history where report_id = 'b2000000-0000-4000-8000-000000000001'), 2, 'same op id again: no second history row');
select is((select input_rev - (select v::int from ctx where k = 'rev0') from public.uir_mcdo_sends where uir_id = 'b2000000-0000-4000-8000-000000000001'), 1, 'same op id again: input_rev not bumped again');

-- ---- the user path is unchanged ---------------------------------------------------------------------------------------------
select is_empty($$ select * from public.ai_grammar_apply('uir', 'b2000000-0000-4000-8000-000000000007', '07000000-0000-4000-8000-000000000007',
                     'a0000000-0000-4000-8000-000000000007', pg_temp.rev(7), pg_temp.items('c7', 'Synthetic what 7.'), 'fp') $$,
               'user path ai_grammar_apply still refuses an approved UIR (pending only)');

select * from finish();
rollback;
