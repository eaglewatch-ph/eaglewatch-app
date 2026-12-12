-- scripts/test_ai_grammar_reserve_review.sql
--
-- Proves 3a Task 4A (migration 20261006100100_ai_grammar_reserve_review) on the
-- LOCAL stack only, in one transaction that rolls back. Cases:
--   1  nothing in flight                                  => reserved, 1 pending review run
--   2  same report + same texts while that run is pending => in_flight, no new run
--   3  a SUBSET of those texts                            => in_flight
--   4  different text for the field                       => reserved (new text needs its own check)
--   5  another report                                     => reserved
--   6  a pending run older than the window (backdated)    => reserved (stale never blocks)
--   7  a FINISHED run (outcome ok) with the same texts    => reserved
--   8  a pending BATCH run (batch_id set), same texts     => reserved (batch never blocks live)
--   9  a pending FILING run, same texts                   => reserved
--  10  budget exhausted (cap 0)                           => paused, no run
--  11  bad input (no report_id / sent_texts not an object / window < 1) => 22023
--  12  EXECUTE: service_role only (anon / authenticated / PUBLIC none)
--  13  as service_role with a service JWT                 => reserved
--  14a a PUBLISHED check for the same report/field/text    => already_checked, no run
--  14b ANY sent field already checked (one of two)        => already_checked
--  14c a FILING check (filing_token set) for the same report/text also counts (field_state reuses it)
--  14d same field, DIFFERENT text                         => reserved
--  14e ORDERING PIN: a report with BOTH a pending in-flight run AND a matching published
--      check => in_flight, never already_checked (the in-flight check must run first; see
--      the ordering argument in the migration)
--  15  near the cap: with the primary still PENDING (its estimate still counted), a fallback
--      reservation that would fit after the primary's release is REFUSED (documented 3a behaviour)
--  16  SQL sha256 of a multi-byte string == the TS textHash pinned digest
--      (lib/ai-grammar/__tests__/kinds-categories-config-modes-hash.test.ts)
-- HOW TO RUN:
--   docker exec -i supabase_db_e2e-ci psql -U postgres -d postgres -v ON_ERROR_STOP=1 \
--     -f - < scripts/test_ai_grammar_reserve_review.sql
-- Expected output ends: NOTICE:  ai_grammar_reserve_review proof: ALL PASS
\set ON_ERROR_STOP on
begin;
update public.ai_grammar_budget set cap_usd = 1000000 where id = true;   -- headroom (rolled back)

create function pg_temp.rr(p_report uuid, p_sent jsonb, p_secs int default 90)
returns table (status text, run_id uuid) language sql as $f$
  select * from public.ai_grammar_reserve_review(
    'e3a10000-0000-0000-0000-000000000001'::uuid,
    jsonb_build_object('kind', 'ci', 'report_id', p_report, 'model', 'test-3a', 'field_count', 1,
                       'estimated_cost_usd', 0.01, 'sent_texts', p_sent, 'filing_token', null, 'batch_id', null),
    p_secs)
$f$;

-- Fixtures that need FKs/triggers off. session_replication_role can only be set at
-- TOP LEVEL here (the local postgres role is not a superuser; inside a DO block
-- set_config is denied), so every such row is inserted up front, under replica:
--   C8  a pending BATCH run (batch_id has an FK to ai_grammar_batches)
--   C9  a pending FILING run
--   D   a review check (run_id FK to ai_grammar_runs), E a FILING check
set local session_replication_role = replica;
insert into public.ai_grammar_runs (kind, report_id, model, outcome, stage, sent_texts, batch_id)
  values ('ci', 'e3a10000-0000-0000-0000-0000000000c8', 'test-3a', 'pending', 'review',
          '{"what_text":"guard seen sleep","how_text":"nag roving si guard"}', 'e3a10000-0000-0000-0000-0000000000d1');
insert into public.ai_grammar_runs (kind, report_id, model, outcome, stage, sent_texts, filing_token)
  values ('ci', 'e3a10000-0000-0000-0000-0000000000c9', 'test-3a', 'pending', 'filing',
          '{"what_text":"guard seen sleep","how_text":"nag roving si guard"}', 'e3a10000-0000-0000-0000-0000000000e1');
insert into public.ai_grammar_checks (kind, report_id, field, source_hash, original_text, suggested_text, run_id)
  values ('ci', 'e3a10000-0000-0000-0000-0000000000d2', 'what_text', encode(sha256(convert_to('guard seen sleep', 'UTF8')), 'hex'),
          'guard seen sleep', 'The guard was seen sleeping.', 'e3a10000-0000-0000-0000-0000000000f9');
insert into public.ai_grammar_checks (kind, report_id, filing_token, field, source_hash, original_text, suggested_text, run_id)
  values ('ci', 'e3a10000-0000-0000-0000-0000000000e2', 'e3a10000-0000-0000-0000-0000000000fa', 'what_text', encode(sha256(convert_to('guard seen sleep', 'UTF8')), 'hex'),
          'guard seen sleep', 'The guard was seen sleeping.', 'e3a10000-0000-0000-0000-0000000000fb');
-- G: a report that has BOTH a recent pending review run AND a published check for the same text (case 14e)
insert into public.ai_grammar_runs (kind, report_id, model, outcome, stage, sent_texts)
  values ('ci', 'e3a10000-0000-0000-0000-0000000000a7', 'test-3a', 'pending', 'review',
          '{"what_text":"guard seen sleep"}');
insert into public.ai_grammar_checks (kind, report_id, field, source_hash, original_text, suggested_text, run_id)
  values ('ci', 'e3a10000-0000-0000-0000-0000000000a7', 'what_text', encode(sha256(convert_to('guard seen sleep', 'UTF8')), 'hex'),
          'guard seen sleep', 'The guard was seen sleeping.', 'e3a10000-0000-0000-0000-0000000000fc');
set local session_replication_role = origin;

do $proof$
declare
  A uuid := 'e3a10000-0000-0000-0000-0000000000a1';
  B uuid := 'e3a10000-0000-0000-0000-0000000000b1';
  C uuid := 'e3a10000-0000-0000-0000-0000000000c1';
  C8 uuid := 'e3a10000-0000-0000-0000-0000000000c8';
  C9 uuid := 'e3a10000-0000-0000-0000-0000000000c9';
  D uuid := 'e3a10000-0000-0000-0000-0000000000d2';
  E uuid := 'e3a10000-0000-0000-0000-0000000000e2';
  F uuid := 'e3a10000-0000-0000-0000-0000000000f2';
  G uuid := 'e3a10000-0000-0000-0000-0000000000a7';
  s2 jsonb := '{"what_text":"guard seen sleep","how_text":"nag roving si guard"}';
  v record;
  n int;
  v_state text;
begin
  -- 1
  select * into v from pg_temp.rr(A, s2);
  if v.status <> 'reserved' or v.run_id is null then raise exception '1: want reserved+id, got % %', v.status, v.run_id; end if;
  select count(*) into n from public.ai_grammar_runs r where r.report_id = A and r.outcome = 'pending' and r.stage = 'review';
  if n <> 1 then raise exception '1: want 1 pending review run, got %', n; end if;
  -- 2
  select * into v from pg_temp.rr(A, s2);
  if v.status <> 'in_flight' or v.run_id is not null then raise exception '2: want in_flight, got %', v.status; end if;
  select count(*) into n from public.ai_grammar_runs r where r.report_id = A;
  if n <> 1 then raise exception '2: in_flight must not insert a run (have %)', n; end if;
  -- 3
  select * into v from pg_temp.rr(A, '{"what_text":"guard seen sleep"}');
  if v.status <> 'in_flight' then raise exception '3: subset want in_flight, got %', v.status; end if;
  -- 4
  select * into v from pg_temp.rr(A, '{"what_text":"guard was seen sleeping"}');
  if v.status <> 'reserved' then raise exception '4: different text want reserved, got %', v.status; end if;
  -- 5
  select * into v from pg_temp.rr(B, s2);
  if v.status <> 'reserved' then raise exception '5: other report want reserved, got %', v.status; end if;
  -- 6: backdate every pending run of B past the window, then the same request again
  update public.ai_grammar_runs r set created_at = now() - interval '120 seconds' where r.report_id = B;
  select * into v from pg_temp.rr(B, s2);
  if v.status <> 'reserved' then raise exception '6: stale pending run must not block, got %', v.status; end if;
  -- 7: finish every run of C's predecessor shape: insert a FINISHED run with the same texts
  insert into public.ai_grammar_runs (kind, report_id, model, outcome, stage, sent_texts)
    values ('ci', C, 'test-3a', 'ok', 'review', s2);
  select * into v from pg_temp.rr(C, s2);
  if v.status <> 'reserved' then raise exception '7: finished run must not block, got %', v.status; end if;
  delete from public.ai_grammar_runs r where r.report_id = C;
  -- 8: C8 holds a pending BATCH run (fixture above) with the same texts
  select * into v from pg_temp.rr(C8, s2);
  if v.status <> 'reserved' then raise exception '8: pending batch run must not block a live review, got %', v.status; end if;
  -- 9: C9 holds a pending FILING run (stage 'filing' + a filing_token) with the same texts
  select * into v from pg_temp.rr(C9, s2);
  if v.status <> 'reserved' then raise exception '9: pending filing run must not block a live review, got %', v.status; end if;
  -- 10
  update public.ai_grammar_budget set cap_usd = 0 where id = true;
  select * into v from pg_temp.rr(C, s2);
  if v.status <> 'paused' or v.run_id is not null then raise exception '10: want paused, got %', v.status; end if;
  select count(*) into n from public.ai_grammar_runs r where r.report_id = C;
  if n <> 0 then raise exception '10: paused must not insert a run (have %)', n; end if;
  update public.ai_grammar_budget set cap_usd = 1000000 where id = true;
  -- 11
  v_state := 'no error';
  begin perform * from public.ai_grammar_reserve_review(null, '{"kind":"ci","sent_texts":{}}'::jsonb, 90);
  exception when sqlstate '22023' then v_state := 'ok'; end;
  if v_state <> 'ok' then raise exception '11a: missing report_id must raise 22023'; end if;
  v_state := 'no error';
  begin perform * from public.ai_grammar_reserve_review(null, jsonb_build_object('kind','ci','report_id',C,'sent_texts','x'), 90);
  exception when sqlstate '22023' then v_state := 'ok'; end;
  if v_state <> 'ok' then raise exception '11b: non-object sent_texts must raise 22023'; end if;
  v_state := 'no error';
  begin perform * from pg_temp.rr(C, s2, 0);
  exception when sqlstate '22023' then v_state := 'ok'; end;
  if v_state <> 'ok' then raise exception '11c: window < 1 must raise 22023'; end if;
  -- 12
  if has_function_privilege('anon', 'public.ai_grammar_reserve_review(uuid,jsonb,integer)', 'execute')
  or has_function_privilege('authenticated', 'public.ai_grammar_reserve_review(uuid,jsonb,integer)', 'execute')
  or not has_function_privilege('service_role', 'public.ai_grammar_reserve_review(uuid,jsonb,integer)', 'execute') then
    raise exception '12: EXECUTE must be service_role only';
  end if;
  if exists (select 1 from pg_proc p, aclexplode(p.proacl) a
              where p.oid = 'public.ai_grammar_reserve_review(uuid,jsonb,integer)'::regprocedure and a.grantee = 0) then
    raise exception '12: PUBLIC must not hold EXECUTE';
  end if;
  -- 14a–d: checks published by ANOTHER request after this caller classified its text
  --        (D has a review check, E a filing check — fixtures above).
  select * into v from pg_temp.rr(D, '{"what_text":"guard seen sleep"}');
  if v.status <> 'already_checked' or v.run_id is not null then raise exception '14a: want already_checked, got %', v.status; end if;
  select count(*) into n from public.ai_grammar_runs r where r.report_id = D;
  if n <> 0 then raise exception '14a: already_checked must not insert a run (have %)', n; end if;
  select * into v from pg_temp.rr(D, s2);
  if v.status <> 'already_checked' then raise exception '14b: one of two fields checked, want already_checked, got %', v.status; end if;
  select * into v from pg_temp.rr(E, '{"what_text":"guard seen sleep"}');
  if v.status <> 'already_checked' then raise exception '14c: a filing check must count, got %', v.status; end if;
  select * into v from pg_temp.rr(D, '{"what_text":"guard was asleep"}');
  if v.status <> 'reserved' then raise exception '14d: different text want reserved, got %', v.status; end if;
  -- 14e: ordering pin. G has a live pending review run AND a published check for the same
  --      text: the in-flight guard must win (runs are read BEFORE checks).
  select * into v from pg_temp.rr(G, '{"what_text":"guard seen sleep"}');
  if v.status <> 'in_flight' then raise exception '14e: pending run + matching check must be in_flight (in-flight check first), got %', v.status; end if;
  -- 15: near-cap fallback admission (Codex note on the 3a lifecycle). cap_usd is
  --     numeric(10,2), so the cap is the smallest whole-cent value >= this month's
  --     spend + 0.01 (never spend + 0.015, which rounds to a cent and would make this
  --     proof wrong): the primary (0.01) is admitted; while it is still PENDING its
  --     estimate counts toward spend, so a 0.01 fallback no longer fits
  --     (spend + 0.01 + 0.01 > cap, since cap < spend + 0.02) and is refused — under 2b
  --     the primary was finalized first and the fallback would have fit.
  update public.ai_grammar_budget set cap_usd = ceil((
    (select coalesce(sum(r.cost_usd), 0) from public.ai_grammar_runs r, public.ai_grammar_pht_month_bounds() b
      where r.created_at >= b.month_from and r.created_at < b.month_to) + 0.01) * 100) / 100 where id = true;
  select * into v from pg_temp.rr(F, '{"what_text":"near the cap"}');
  if v.status <> 'reserved' then raise exception '15: the primary must still fit, got %', v.status; end if;
  select count(*) into n from public.ai_grammar_reserve('review', null, jsonb_build_array(jsonb_build_object(
    'kind', 'ci', 'report_id', F, 'model', 'test-fb', 'field_count', 1, 'estimated_cost_usd', 0.01,
    'sent_texts', '{"what_text":"near the cap"}'::jsonb)), false);
  if n <> 0 then raise exception '15: fallback admitted (%) while the pending primary still holds its estimate', n; end if;
  update public.ai_grammar_budget set cap_usd = 1000000 where id = true;
  -- 16: the SQL hash the wrapper compares with must equal the app's textHash. The input and
  --     digest are the multi-byte pin from the TS hash unit test (computed with shasum -a 256).
  if encode(sha256(convert_to('Nakita ñ 🚓', 'UTF8')), 'hex') <> '56eed50e886bdc914ad7c281e886c69bd50df05898c8f2b7f7f7e970c5cac99d' then
    raise exception '16: SQL sha256 of the multi-byte string differs from the TS textHash pin';
  end if;
  raise notice 'ai_grammar_reserve_review proof: cases 1-12 + 14 + 15 + 16 PASS';
end
$proof$;

-- 13: through the role the app actually uses
set local role service_role;
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
do $p13$
declare v record;
begin
  select * into v from public.ai_grammar_reserve_review(null,
    jsonb_build_object('kind','ci','report_id','e3a10000-0000-0000-0000-0000000000f1','model','test-3a','field_count',1,
                       'estimated_cost_usd',0.01,'sent_texts','{"what_text":"x y z"}'::jsonb), 90);
  if v.status <> 'reserved' then raise exception '13: service_role want reserved, got %', v.status; end if;
  raise notice 'ai_grammar_reserve_review proof: ALL PASS';
end
$p13$;
reset role;
rollback;
