-- scripts/test_ai_grammar_2d.sql — PR 2d single-session proofs. LOCAL ONLY.
-- Run: docker exec -i supabase_db_e2e-ci psql -U postgres -d postgres -v ON_ERROR_STOP=1 -f - < scripts/test_ai_grammar_2d.sql
-- Expected last notice: "ai grammar 2d proof: ALL PASS"
--
-- Proves (Codex review of PR 2):
--   #1  ai_grammar_reject is row-locked + eligibility/authority/rev checked,
--       and ai_grammar_apply refuses text that has a rejection (per TEXT: a
--       sibling check with the same kind/report/field/hash counts too);
--   #2  ai_grammar_end_batch keeps the reserved estimate on leftover pending
--       runs (count = n, usd released = 0).
-- The two-session races (reject vs apply) are in scripts/test_ai_grammar_races.sh.
\set ON_ERROR_STOP on
begin;

-- Fixtures (as postgres; triggers off so unrelated mirrors do not interfere).
set local session_replication_role = replica;
insert into auth.users (id, email) values
  ('e2d00000-0000-0000-0000-0000000000a1', 'zz-2d-actor@example.test'),   -- sa + supervisor, assignee + submitter of the CI
  ('e2d00000-0000-0000-0000-0000000000a2', 'zz-2d-other@example.test');   -- active sa, no authority over the CI
insert into public.profiles (id, email, full_name, roles, status) values
  ('e2d00000-0000-0000-0000-0000000000a1', 'zz-2d-actor@example.test', 'ZZ 2d Actor', array['sa','supervisor']::text[], 'active'),
  ('e2d00000-0000-0000-0000-0000000000a2', 'zz-2d-other@example.test', 'ZZ 2d Other', array['sa']::text[], 'active')
on conflict (id) do update set roles = excluded.roles, status = excluded.status;
insert into public.employees (id, employee_type, status, full_name) values
  ('e2d00000-0000-0000-0000-0000000000e0', 'guard', 'on_duty', 'ZZ 2d Guard');
insert into public.clients (id, name) values ('e2d00000-0000-0000-0000-0000000000f0', 'ZZ 2d Client');
insert into public.detachments (id, name, area, city, client_id) values
  ('e2d00000-0000-0000-0000-0000000000f1', 'ZZ 2d Det', 'NCR', 'Test', 'e2d00000-0000-0000-0000-0000000000f0');
insert into public.sa_critical_incidents (id, sa_id, submitted_by, assigned_to, detachment_id, risk_category,
  incident_date, status, what_text, how_text)
values ('e2d00000-0000-0000-0000-0000000000c1', 'e2d00000-0000-0000-0000-0000000000e0',
  'e2d00000-0000-0000-0000-0000000000a1', 'e2d00000-0000-0000-0000-0000000000a1',
  'e2d00000-0000-0000-0000-0000000000f1', 'red', now(), 'resolved', 'guard seen sleep', 'nag roving');
insert into public.ai_grammar_runs (id, kind, report_id, model, outcome, stage) values
  ('e2d00000-0000-0000-0000-000000000a01', 'ci', 'e2d00000-0000-0000-0000-0000000000c1', 'test', 'ok', 'review'),
  ('e2d00000-0000-0000-0000-000000000a02', 'ci', 'e2d00000-0000-0000-0000-0000000000c1', 'test', 'ok', 'filing');
-- chk1: the review check. chk2: a BOUND filing check (report_id + filing_token)
-- for the SAME text (same kind/report/field/hash) — the review unique index
-- forbids a second review row, and this is exactly the shape 2c leaves behind.
-- chk3: an unrelated field's review check (positive control for apply).
insert into public.ai_grammar_checks (id, kind, report_id, field, source_hash, original_text, suggested_text, categories, run_id) values
  ('e2d00000-0000-0000-0000-0000000000d1', 'ci', 'e2d00000-0000-0000-0000-0000000000c1', 'what_text',
   encode(sha256(convert_to('guard seen sleep','UTF8')),'hex'), 'guard seen sleep', 'The guard was seen sleeping.',
   array['grammar'], 'e2d00000-0000-0000-0000-000000000a01'),
  ('e2d00000-0000-0000-0000-0000000000d3', 'ci', 'e2d00000-0000-0000-0000-0000000000c1', 'how_text',
   encode(sha256(convert_to('nag roving','UTF8')),'hex'), 'nag roving', 'While doing rounds.',
   array['taglish_translation'], 'e2d00000-0000-0000-0000-000000000a01');
insert into public.ai_grammar_checks (id, kind, report_id, filing_token, field, source_hash, original_text, suggested_text, categories, run_id) values
  ('e2d00000-0000-0000-0000-0000000000d2', 'ci', 'e2d00000-0000-0000-0000-0000000000c1',
   'e2d00000-0000-0000-0000-00000000000b', 'what_text',
   encode(sha256(convert_to('guard seen sleep','UTF8')),'hex'), 'guard seen sleep', 'The guard was seen sleeping.',
   array['grammar'], 'e2d00000-0000-0000-0000-000000000a02');
-- UIR fixtures for R5 (the uir branch of ai_grammar_reject): one PENDING report
-- and one already-approved one, each with a review check on what_text.
insert into public.guard_uirs (id, guard_id, submitted_by, incident_date, review_status, what_text) values
  ('e2d00000-0000-0000-0000-0000000000b5', 'e2d00000-0000-0000-0000-0000000000e0', 'e2d00000-0000-0000-0000-0000000000a1', now(), 'pending',  'uir guard seen sleep'),
  ('e2d00000-0000-0000-0000-0000000000b6', 'e2d00000-0000-0000-0000-0000000000e0', 'e2d00000-0000-0000-0000-0000000000a1', now(), 'approved', 'uir guard seen sleep');
insert into public.ai_grammar_runs (id, kind, report_id, model, outcome, stage) values
  ('e2d00000-0000-0000-0000-000000000a05', 'uir', 'e2d00000-0000-0000-0000-0000000000b5', 'test', 'ok', 'review'),
  ('e2d00000-0000-0000-0000-000000000a06', 'uir', 'e2d00000-0000-0000-0000-0000000000b6', 'test', 'ok', 'review');
insert into public.ai_grammar_checks (id, kind, report_id, field, source_hash, original_text, suggested_text, categories, run_id) values
  ('e2d00000-0000-0000-0000-0000000000d5', 'uir', 'e2d00000-0000-0000-0000-0000000000b5', 'what_text',
   encode(sha256(convert_to('uir guard seen sleep','UTF8')),'hex'), 'uir guard seen sleep', 'The guard was seen sleeping.',
   array['grammar'], 'e2d00000-0000-0000-0000-000000000a05'),
  ('e2d00000-0000-0000-0000-0000000000d6', 'uir', 'e2d00000-0000-0000-0000-0000000000b6',  'what_text',
   encode(sha256(convert_to('uir guard seen sleep','UTF8')),'hex'), 'uir guard seen sleep', 'The guard was seen sleeping.',
   array['grammar'], 'e2d00000-0000-0000-0000-000000000a06');
set local session_replication_role = origin;

set local role service_role;
select set_config('request.jwt.claims', '{"role":"service_role"}', true);

do $p$
declare
  v_ci uuid := 'e2d00000-0000-0000-0000-0000000000c1';
  v_actor uuid := 'e2d00000-0000-0000-0000-0000000000a1';
  v_other uuid := 'e2d00000-0000-0000-0000-0000000000a2'; -- active SA with no authority over v_ci
  v_chk1 uuid := 'e2d00000-0000-0000-0000-0000000000d1';
  v_chk2 uuid := 'e2d00000-0000-0000-0000-0000000000d2'; -- same text as chk1 (bound filing check)
  v_chk3 uuid := 'e2d00000-0000-0000-0000-0000000000d3'; -- how_text, never rejected
  v_rev bigint; v_rev5 bigint; v_out text; v_n int; v_items jsonb; v_c int; v_usd numeric;
begin
  select narrative_rev into v_rev from public.sa_critical_incidents where id = v_ci;

  -- R1 wrong kind / foreign check => 22023
  begin perform public.ai_grammar_reject('xx', v_ci, v_chk1, v_actor, v_rev); raise exception 'FAIL R1 unknown kind accepted';
  exception when invalid_parameter_value then null; end;
  begin perform public.ai_grammar_reject('ci', gen_random_uuid(), v_chk1, v_actor, v_rev); raise exception 'FAIL R1b foreign check accepted';
  exception when invalid_parameter_value then null; end;

  -- R2 stale rev => conflict, nothing inserted
  v_out := public.ai_grammar_reject('ci', v_ci, v_chk1, v_actor, v_rev + 1);
  if v_out <> 'conflict' then raise exception 'FAIL R2 stale rev returned %', v_out; end if;
  select count(*) into v_n from public.ai_grammar_rejections where check_id = v_chk1;
  if v_n <> 0 then raise exception 'FAIL R2 stale rev inserted a rejection'; end if;

  -- R3 actor without authority => ineligible, nothing inserted
  v_out := public.ai_grammar_reject('ci', v_ci, v_chk1, v_other, v_rev);
  if v_out <> 'ineligible' then raise exception 'FAIL R3 unauthorised actor returned %', v_out; end if;
  select count(*) into v_n from public.ai_grammar_rejections where check_id = v_chk1;
  if v_n <> 0 then raise exception 'FAIL R3 unauthorised actor inserted a rejection'; end if;

  -- R4 ok, and idempotent
  v_out := public.ai_grammar_reject('ci', v_ci, v_chk1, v_actor, v_rev);
  if v_out <> 'ok' then raise exception 'FAIL R4 reject returned %', v_out; end if;
  v_out := public.ai_grammar_reject('ci', v_ci, v_chk1, v_actor, v_rev);
  if v_out <> 'ok' then raise exception 'FAIL R4b repeat reject returned %', v_out; end if;
  select count(*) into v_n from public.ai_grammar_rejections where check_id = v_chk1;
  if v_n <> 1 then raise exception 'FAIL R4 expected 1 rejection row, got %', v_n; end if;

  -- R5 the uir branch: a PENDING UIR + an authorised actor => ok (one rejection
  -- row); an actor without authority => ineligible; a non-pending UIR =>
  -- ineligible even for the authorised actor. Nothing is inserted on refusal.
  select narrative_rev into v_rev5 from public.guard_uirs where id = 'e2d00000-0000-0000-0000-0000000000b5';
  v_out := public.ai_grammar_reject('uir', 'e2d00000-0000-0000-0000-0000000000b5', 'e2d00000-0000-0000-0000-0000000000d5', v_other, v_rev5);
  if v_out <> 'ineligible' then raise exception 'FAIL R5a unauthorised actor on a uir returned %', v_out; end if;
  v_out := public.ai_grammar_reject('uir', 'e2d00000-0000-0000-0000-0000000000b6', 'e2d00000-0000-0000-0000-0000000000d6', v_actor, v_rev5);
  if v_out <> 'ineligible' then raise exception 'FAIL R5b non-pending uir returned %', v_out; end if;
  select count(*) into v_n from public.ai_grammar_rejections where check_id in ('e2d00000-0000-0000-0000-0000000000d5', 'e2d00000-0000-0000-0000-0000000000d6');
  if v_n <> 0 then raise exception 'FAIL R5a/b a refused uir reject inserted % rejection(s)', v_n; end if;
  v_out := public.ai_grammar_reject('uir', 'e2d00000-0000-0000-0000-0000000000b5', 'e2d00000-0000-0000-0000-0000000000d5', v_actor, v_rev5);
  if v_out <> 'ok' then raise exception 'FAIL R5c authorised actor on a pending uir returned %', v_out; end if;
  select count(*) into v_n from public.ai_grammar_rejections where check_id = 'e2d00000-0000-0000-0000-0000000000d5';
  if v_n <> 1 then raise exception 'FAIL R5c expected 1 rejection row, got %', v_n; end if;

  -- A1 apply of the rejected check => empty, no write, no op row
  v_items := jsonb_build_array(jsonb_build_object('check_id', v_chk1, 'final_text', 'The guard was seen sleeping.'));
  select count(*) into v_n from public.ai_grammar_apply('ci', v_ci, 'e2d00000-0000-0000-0000-0000000000f1', v_actor, v_rev, v_items, 'fp-a1');
  if v_n <> 0 then raise exception 'FAIL A1 apply of a rejected check returned a receipt'; end if;
  perform 1 from public.ai_grammar_apply_ops where op_id = 'e2d00000-0000-0000-0000-0000000000f1';
  if found then raise exception 'FAIL A1 op row written'; end if;

  -- A2 a DIFFERENT check id for the SAME text is also refused (rejection is per text)
  v_items := jsonb_build_array(jsonb_build_object('check_id', v_chk2, 'final_text', 'The guard was seen sleeping.'));
  select count(*) into v_n from public.ai_grammar_apply('ci', v_ci, 'e2d00000-0000-0000-0000-0000000000f2', v_actor, v_rev, v_items, 'fp-a2');
  if v_n <> 0 then raise exception 'FAIL A2 apply of a same-text sibling check returned a receipt'; end if;
  if (select what_text from public.sa_critical_incidents where id = v_ci) is distinct from 'guard seen sleep' then
    raise exception 'FAIL A2 report text changed';
  end if;
  if (select narrative_rev from public.sa_critical_incidents where id = v_ci) <> v_rev then
    raise exception 'FAIL A1/A2 narrative_rev moved';
  end if;

  -- A3 positive controls — A1/A2 must be refused BECAUSE of the rejection, not
  -- because the fixture cannot apply. (a) a different, unrejected field applies
  -- through the very same RPC and rev; (b) with the rejection removed the
  -- same-text sibling (chk2) applies. (The report rev moved by (a), so (b) uses
  -- the new rev; the original text of what_text is untouched by (a).)
  v_items := jsonb_build_array(jsonb_build_object('check_id', v_chk3, 'final_text', 'While doing rounds.'));
  select count(*) into v_n from public.ai_grammar_apply('ci', v_ci, 'e2d00000-0000-0000-0000-0000000000f3', v_actor, v_rev, v_items, 'fp-a3a');
  if v_n <> 1 then raise exception 'FAIL A3a an unrejected check on another field did not apply — the fixture cannot prove A1/A2'; end if;
  select narrative_rev into v_rev from public.sa_critical_incidents where id = v_ci;
  delete from public.ai_grammar_rejections where check_id = v_chk1;
  v_items := jsonb_build_array(jsonb_build_object('check_id', v_chk2, 'final_text', 'The guard was seen sleeping.'));
  select count(*) into v_n from public.ai_grammar_apply('ci', v_ci, 'e2d00000-0000-0000-0000-0000000000f4', v_actor, v_rev, v_items, 'fp-a3b');
  if v_n <> 1 then raise exception 'FAIL A3b chk2 did not apply once the rejection was removed — A2 is vacuous'; end if;

  -- E1 end_batch keeps the estimate on leftover pending runs
  insert into public.ai_grammar_batches (id, status, request_count) values ('e2d00000-0000-0000-0000-0000000000b1', 'collecting', 1);
  insert into public.ai_grammar_runs (id, kind, model, outcome, cost_usd, stage, batch_id)
  values ('e2d00000-0000-0000-0000-0000000000e1', 'uir', 'test', 'pending', 3.00, 'review', 'e2d00000-0000-0000-0000-0000000000b1');
  select released_count, released_usd into v_c, v_usd from public.ai_grammar_end_batch('e2d00000-0000-0000-0000-0000000000b1', 'batch_result_missing');
  if v_c <> 1 or v_usd <> 0 then raise exception 'FAIL E1 end_batch returned count=%, usd=% (expected 1, 0)', v_c, v_usd; end if;
  perform 1 from public.ai_grammar_runs where id = 'e2d00000-0000-0000-0000-0000000000e1' and outcome = 'error' and error_code = 'batch_result_missing' and cost_usd = 3.00;
  if not found then raise exception 'FAIL E1 leftover run did not keep its 3.00 estimate'; end if;

  -- G1 grants: reject is service-role only
  reset role;
  if has_function_privilege('authenticated', 'public.ai_grammar_reject(text,uuid,uuid,uuid,bigint)', 'execute')
     or has_function_privilege('anon', 'public.ai_grammar_reject(text,uuid,uuid,uuid,bigint)', 'execute') then
    raise exception 'FAIL G1 ai_grammar_reject executable by a session role';
  end if;
  raise notice 'ai grammar 2d proof: ALL PASS';
end $p$;
rollback;
