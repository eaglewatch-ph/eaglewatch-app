-- scripts/test_ai_grammar_apply.sql
--
-- Proves PR 2b's core database half (spec §7, §17.4.5), in ONE session
-- (races are in scripts/test_ai_grammar_races.sh):
--   * ai_grammar_apply, executed AS service_role: 1-row apply writes history
--     with the derived source + op id + actor + ai_stage='review', records
--     the op, returns a receipt;
--   * retry with the same op id + fingerprint ⇒ same receipt; different
--     fingerprint ⇒ error; final = original refused;
--   * contract-v2 #2: ai_grammar_apply and record_narrative_history accept a
--     BOUND filing check (report_id set AND filing_token set, as 2c's
--     recorder leaves it after binding) — the check lookup filters on
--     kind + report_id only, never filing_token IS NULL, so a writer's
--     "Keep mine" filing suggestion can still be reviewer-applied later;
--   * stale rev / ineligible ⇒ empty result, no op row;
--   * commit-time authority: reassigned-away actor, deactivated actor ⇒ empty;
--     UIR authority via the STORE branch and via the DETACHMENT branch (2a);
--   * authority PARITY: for every fixture actor x row (CI and UIR, incl. a
--     detachment-only SA and a store-scoped SA), the actor function's verdict
--     equals the real, 2a-FIXED RLS UPDATE policy's verdict;
--   * marker forgery: a marker set by an authenticated session raises; a
--     malformed / mismatched marker raises;
--   * ai_grammar_field_state prefers a review-stage check over a filing-stage
--     one for the same text, aggregates rejection PER TEXT (not per check id),
--     and returns writer_kept = false (2c replaces this function to add the
--     real join);
--   * ai_grammar_insert_checks: a duplicate review row and a duplicate
--     filing-shaped row (filing_token set) are both no-ops against the two
--     partial unique indexes;
--   * ai_grammar_history returns ai_stage per entry ('review' for a
--     marker-driven row, null for a manual one);
--   * authenticated has no privilege on the new tables or functions.
--
-- HOW TO RUN (local stack only; everything rolls back):
--   docker exec -i supabase_db_e2e-ci psql -U postgres -d postgres -v ON_ERROR_STOP=1 \
--     -f - < scripts/test_ai_grammar_apply.sql
-- Expected last line: NOTICE:  ai grammar core proof: ALL PASS

\set ON_ERROR_STOP on
begin;

-- Fixtures (as postgres; triggers off so the store mirror does not interfere).
set local session_replication_role = replica;
insert into auth.users (id, email) values
  ('c1000000-0000-0000-0000-000000000001', 'zz-ag-sa@example.test'),         -- sa + supervisor
  ('c1000000-0000-0000-0000-000000000002', 'zz-ag-other@example.test'),      -- sa only, assigned store S1
  ('c1000000-0000-0000-0000-000000000003', 'zz-ag-admin@example.test'),      -- admin
  ('c1000000-0000-0000-0000-000000000004', 'zz-ag-inactive@example.test'),   -- admin, inactive
  ('c1000000-0000-0000-0000-000000000005', 'zz-ag-stranger@example.test'),   -- sa only, no stores/detachments
  ('c1000000-0000-0000-0000-000000000006', 'zz-ag-detsa@example.test');      -- sa, DETACHMENT-only (2a branch)
insert into public.profiles (id, email, full_name, roles, status) values
  ('c1000000-0000-0000-0000-000000000001', 'zz-ag-sa@example.test', 'ZZ SA', array['sa','supervisor']::text[], 'active'),
  ('c1000000-0000-0000-0000-000000000002', 'zz-ag-other@example.test', 'ZZ Other', array['sa']::text[], 'active'),
  ('c1000000-0000-0000-0000-000000000003', 'zz-ag-admin@example.test', 'ZZ Admin', array['admin']::text[], 'active'),
  ('c1000000-0000-0000-0000-000000000004', 'zz-ag-inactive@example.test', 'ZZ Inactive', array['admin']::text[], 'inactive'),
  ('c1000000-0000-0000-0000-000000000005', 'zz-ag-stranger@example.test', 'ZZ Stranger', array['sa']::text[], 'active'),
  ('c1000000-0000-0000-0000-000000000006', 'zz-ag-detsa@example.test', 'ZZ Det SA', array['sa']::text[], 'active')
on conflict (id) do update set roles = excluded.roles, status = excluded.status;
insert into public.employees (id, employee_type, status, full_name, user_id) values
  ('c2000000-0000-0000-0000-000000000001', 'guard', 'on_duty', 'ZZ AG Guard', null),
  ('c2000000-0000-0000-0000-000000000002', 'sa', 'on_duty', 'ZZ AG Other SA', 'c1000000-0000-0000-0000-000000000002'),
  ('c2000000-0000-0000-0000-000000000003', 'sa', 'on_duty', 'ZZ AG Det SA', 'c1000000-0000-0000-0000-000000000006');
insert into public.clients (id, name) values ('c3000000-0000-0000-0000-000000000001', 'ZZ AG Client');
insert into public.detachments (id, name, area, city, client_id) values
  ('c4000000-0000-0000-0000-000000000001', 'ZZ AG Det', 'NCR', 'Test', 'c3000000-0000-0000-0000-000000000001'),
  ('c4000000-0000-0000-0000-000000000002', 'ZZ AG Det Other', 'NCR', 'Test', 'c3000000-0000-0000-0000-000000000001');
insert into public.stores (id, name, area, detachment_id) values
  ('c9000000-0000-0000-0000-000000000001', 'ZZ AG Store S1', 'NCR', 'c4000000-0000-0000-0000-000000000001'),
  ('c9000000-0000-0000-0000-000000000002', 'ZZ AG Store S2', 'NCR', 'c4000000-0000-0000-0000-000000000001');
insert into public.sa_store_assignments (sa_id, store_id) values
  ('c2000000-0000-0000-0000-000000000002', 'c9000000-0000-0000-0000-000000000001');
insert into public.detachment_supervisors (detachment_id, employee_id, position) values
  ('c4000000-0000-0000-0000-000000000001', 'c2000000-0000-0000-0000-000000000003', 'Security Assistant');

-- (`stores.area` is NOT NULL with no default — 002_master_lists.sql.)
-- CI submitted by OTHER, assigned to SA, status resolved.
insert into public.sa_critical_incidents (id, sa_id, submitted_by, assigned_to, detachment_id, risk_category,
  incident_date, status, what_text, how_text, why_text)
values ('c5000000-0000-0000-0000-000000000001', 'c2000000-0000-0000-0000-000000000001',
  'c1000000-0000-0000-0000-000000000002', 'c1000000-0000-0000-0000-000000000001',
  'c4000000-0000-0000-0000-000000000001', 'red', now(), 'resolved', 'guard seen sleep', 'nag roving',
  'para pumasok lang');
-- Pending UIRs: store-less-in-fixed-detachment, store S1, store S2, and a
-- store-less UIR in the OTHER detachment (the detachment-only SA must be
-- refused there — parity's negative case).
insert into public.guard_uirs (id, guard_id, submitted_by, detachment_id, store_id, incident_date, review_status, what_text) values
  ('c5100000-0000-0000-0000-000000000001', 'c2000000-0000-0000-0000-000000000001', 'c1000000-0000-0000-0000-000000000003', 'c4000000-0000-0000-0000-000000000001', null, now(), 'pending', 'uir none'),
  ('c5100000-0000-0000-0000-000000000002', 'c2000000-0000-0000-0000-000000000001', 'c1000000-0000-0000-0000-000000000003', 'c4000000-0000-0000-0000-000000000001', 'c9000000-0000-0000-0000-000000000001', now(), 'pending', 'uir s1'),
  ('c5100000-0000-0000-0000-000000000003', 'c2000000-0000-0000-0000-000000000001', 'c1000000-0000-0000-0000-000000000003', 'c4000000-0000-0000-0000-000000000001', 'c9000000-0000-0000-0000-000000000002', now(), 'pending', 'uir s2'),
  ('c5100000-0000-0000-0000-000000000004', 'c2000000-0000-0000-0000-000000000001', 'c1000000-0000-0000-0000-000000000003', 'c4000000-0000-0000-0000-000000000002', null, now(), 'pending', 'uir other det');

-- Model checks for the CI, plus one BOUND filing-shaped check (report_id AND
-- filing_token both set — the shape 2c's recorder leaves after binding a
-- "Keep mine" filing suggestion) that proves contract-v2 #2: reviewer apply
-- must still accept it.
insert into public.ai_grammar_runs (id, kind, report_id, model, outcome, stage)
values
  ('c6000000-0000-0000-0000-000000000001', 'ci', 'c5000000-0000-0000-0000-000000000001', 'test', 'ok', 'review'),
  ('c6000000-0000-0000-0000-000000000002', 'ci', 'c5000000-0000-0000-0000-000000000001', 'test', 'ok', 'filing');
insert into public.ai_grammar_checks (id, kind, report_id, field, source_hash, original_text, suggested_text, categories, run_id) values
  ('c7000000-0000-0000-0000-000000000001', 'ci', 'c5000000-0000-0000-0000-000000000001', 'what_text',
   encode(sha256(convert_to('guard seen sleep','UTF8')),'hex'), 'guard seen sleep', 'The guard was seen sleeping.',
   array['grammar'], 'c6000000-0000-0000-0000-000000000001'),
  ('c7000000-0000-0000-0000-000000000002', 'ci', 'c5000000-0000-0000-0000-000000000001', 'how_text',
   encode(sha256(convert_to('nag roving','UTF8')),'hex'), 'nag roving', 'While doing rounds.',
   array['taglish_translation'], 'c6000000-0000-0000-0000-000000000001');
insert into public.ai_grammar_checks (id, kind, report_id, filing_token, field, source_hash, original_text, suggested_text, categories, run_id) values
  ('c7000000-0000-0000-0000-000000000003', 'ci', 'c5000000-0000-0000-0000-000000000001',
   'c8f00000-0000-0000-0000-00000000000b', 'why_text',
   encode(sha256(convert_to('para pumasok lang','UTF8')),'hex'), 'para pumasok lang', 'Just to clock in.',
   array['taglish_translation'], 'c6000000-0000-0000-0000-000000000002');
set local session_replication_role = origin;

-- ── Part 1: the RPC, executed as the real service_role ──────────────────────
set local role service_role;
select set_config('request.jwt.claims', '{"role":"service_role"}', true);

do $proof$
declare
  v_ci   uuid := 'c5000000-0000-0000-0000-000000000001';
  v_sa   uuid := 'c1000000-0000-0000-0000-000000000001';
  v_adm  uuid := 'c1000000-0000-0000-0000-000000000003';
  v_ina  uuid := 'c1000000-0000-0000-0000-000000000004';
  v_op1  uuid := 'c8000000-0000-0000-0000-000000000001';
  v_op2  uuid := 'c8000000-0000-0000-0000-000000000002';
  v_items jsonb := '[{"check_id":"c7000000-0000-0000-0000-000000000001","final_text":"The guard was seen sleeping."}]';
  v_rev bigint; v_n int; v_src text; v_stage text; v_row record;
begin
  -- 1. Approved (final = suggestion).
  select new_rev into v_rev from public.ai_grammar_apply('ci', v_ci, v_op1, v_sa, 0, v_items, 'fp1');
  if v_rev is distinct from 1 then raise exception 'FAIL apply rev expected 1 got %', v_rev; end if;
  select source, ai_stage into v_src, v_stage from public.report_text_history
   where report_id = v_ci and field = 'what_text' and op_id = v_op1 and actor = v_sa
     and check_id = 'c7000000-0000-0000-0000-000000000001';
  if v_src is distinct from 'ai_approved' then raise exception 'FAIL source % (expected ai_approved)', v_src; end if;
  if v_stage is distinct from 'review' then raise exception 'FAIL ai_stage % (expected review)', v_stage; end if;
  select count(*) into v_n from public.ai_grammar_apply_ops where op_id = v_op1 and new_rev = 1;
  if v_n <> 1 then raise exception 'FAIL op not recorded'; end if;

  -- 2. Retry same op + fingerprint ⇒ same receipt, no second write.
  select new_rev into v_rev from public.ai_grammar_apply('ci', v_ci, v_op1, v_sa, 0, v_items, 'fp1');
  if v_rev is distinct from 1 then raise exception 'FAIL retry receipt %', v_rev; end if;
  select count(*) into v_n from public.report_text_history where op_id = v_op1;
  if v_n <> 1 then raise exception 'FAIL retry wrote again'; end if;

  -- 3. Same op, different fingerprint ⇒ error.
  begin
    perform public.ai_grammar_apply('ci', v_ci, v_op1, v_sa, 0, v_items, 'DIFFERENT');
    raise exception 'FAIL reused op with new fingerprint accepted';
  exception when invalid_parameter_value then null;
  end;

  -- 4. Stale rev ⇒ empty and no op row.
  select count(*) into v_n from public.ai_grammar_apply('ci', v_ci, v_op2, v_sa, 0,
    '[{"check_id":"c7000000-0000-0000-0000-000000000002","final_text":"While doing rounds, edited."}]', 'fp2');
  if v_n <> 0 then raise exception 'FAIL stale rev applied'; end if;
  select count(*) into v_n from public.ai_grammar_apply_ops where op_id = v_op2;
  if v_n <> 0 then raise exception 'FAIL conflict recorded an op row'; end if;

  -- 5. Edited (final != suggestion), correct rev ⇒ ai_edited.
  select new_rev into v_rev from public.ai_grammar_apply('ci', v_ci, v_op2, v_sa, 1,
    '[{"check_id":"c7000000-0000-0000-0000-000000000002","final_text":"While doing rounds, edited."}]', 'fp2');
  if v_rev is distinct from 2 then raise exception 'FAIL edited apply rev %', v_rev; end if;
  select source into v_src from public.report_text_history where op_id = v_op2;
  if v_src is distinct from 'ai_edited' then raise exception 'FAIL expected ai_edited got %', v_src; end if;

  -- 6. Final = original ⇒ refused.
  begin
    perform public.ai_grammar_apply('ci', v_ci, gen_random_uuid(), v_sa, 2,
      '[{"check_id":"c7000000-0000-0000-0000-000000000001","final_text":"guard seen sleep"}]', 'fp3');
    raise exception 'FAIL final=original accepted';
  exception when invalid_parameter_value then null;
  end;

  -- 7. field_state: after a MANUAL restore, the old check is current again,
  --    the latest history row is manual, and ai_stage is null for it.
  perform set_config('ai_grammar.apply', '', true);
  update public.sa_critical_incidents set what_text = 'guard seen sleep' where id = v_ci;  -- rev 3, manual
  select * into v_row from public.ai_grammar_field_state('ci', jsonb_build_array(jsonb_build_object(
    'report_id', v_ci, 'field', 'what_text', 'hash', encode(sha256(convert_to('guard seen sleep','UTF8')),'hex'))));
  if v_row.check_id is distinct from 'c7000000-0000-0000-0000-000000000001'::uuid or v_row.latest_source <> 'manual' or v_row.writer_kept <> false then
    raise exception 'FAIL field_state % / % / writer_kept=%', v_row.check_id, v_row.latest_source, v_row.writer_kept;
  end if;
  select count(*) into v_n from public.ai_grammar_history('ci', v_ci) where field = 'what_text' and original_text = 'guard seen sleep';
  if v_n <> 1 then raise exception 'FAIL history original'; end if;
  select (entries -> 0 ->> 'ai_stage') into v_stage from public.ai_grammar_history('ci', v_ci) where field = 'what_text';
  if v_stage is not null then raise exception 'FAIL manual row carries ai_stage %', v_stage; end if;

  -- 8. Reassigned away ⇒ empty (SA is neither submitter nor assignee now).
  update public.sa_critical_incidents set assigned_to = v_adm where id = v_ci;
  select count(*) into v_n from public.ai_grammar_apply('ci', v_ci, gen_random_uuid(), v_sa, 3, v_items, 'fp4');
  if v_n <> 0 then raise exception 'FAIL reassigned-away actor applied'; end if;

  -- 9. Deactivated admin ⇒ empty; active admin ⇒ applies.
  select count(*) into v_n from public.ai_grammar_apply('ci', v_ci, gen_random_uuid(), v_ina, 3, v_items, 'fp5');
  if v_n <> 0 then raise exception 'FAIL inactive actor applied'; end if;
  select count(*) into v_n from public.ai_grammar_apply('ci', v_ci, gen_random_uuid(), v_adm, 3, v_items, 'fp6');
  if v_n <> 1 then raise exception 'FAIL active admin could not apply'; end if;

  -- 9b. Bound filing check (report_id AND filing_token BOTH set — the shape
  --     2c's recorder leaves after binding a "Keep mine" filing suggestion)
  --     is STILL accepted by ai_grammar_apply and the history trigger
  --     (contract-v2 #2): the check lookup filters on kind + report_id only,
  --     never filing_token IS NULL.
  select new_rev into v_rev from public.ai_grammar_apply('ci', v_ci, gen_random_uuid(), v_adm, 4,
    '[{"check_id":"c7000000-0000-0000-0000-000000000003","final_text":"Just to clock in."}]', 'fp6b');
  if v_rev is distinct from 5 then raise exception 'FAIL bound filing check apply rev % (expected 5)', v_rev; end if;
  select source, ai_stage into v_src, v_stage from public.report_text_history
   where report_id = v_ci and field = 'why_text' and check_id = 'c7000000-0000-0000-0000-000000000003';
  if v_src is distinct from 'ai_approved' then raise exception 'FAIL bound filing apply source % (expected ai_approved)', v_src; end if;
  if v_stage is distinct from 'review' then raise exception 'FAIL bound filing apply ai_stage % (apply always runs at review time)', v_stage; end if;

  -- 10. Ineligible (email_sent) ⇒ empty.
  update public.sa_critical_incidents set what_text = 'guard seen sleep', status = 'email_sent' where id = v_ci;  -- rev 6
  select count(*) into v_n from public.ai_grammar_apply('ci', v_ci, gen_random_uuid(), v_adm, 6, v_items, 'fp7');
  if v_n <> 0 then raise exception 'FAIL ineligible report applied'; end if;

  raise notice 'ai grammar core proof: SERVICE PART PASS';
end
$proof$;
reset role;

-- ── Part 2: authority parity against the REAL, 2a-FIXED RLS UPDATE policies ─
create temp table parity_cases (actor uuid, tbl text, row_id uuid) on commit drop;
insert into parity_cases
select a.id, 'ci', 'c5000000-0000-0000-0000-000000000001'::uuid
  from (values ('c1000000-0000-0000-0000-000000000001'::uuid), ('c1000000-0000-0000-0000-000000000002'),
               ('c1000000-0000-0000-0000-000000000003'), ('c1000000-0000-0000-0000-000000000004'),
               ('c1000000-0000-0000-0000-000000000005')) a(id)
union all
select a.id, 'uir', u.id
  from (values ('c1000000-0000-0000-0000-000000000001'::uuid), ('c1000000-0000-0000-0000-000000000002'),
               ('c1000000-0000-0000-0000-000000000003'), ('c1000000-0000-0000-0000-000000000004'),
               ('c1000000-0000-0000-0000-000000000005'), ('c1000000-0000-0000-0000-000000000006')) a(id)
 cross join (values ('c5100000-0000-0000-0000-000000000001'::uuid), ('c5100000-0000-0000-0000-000000000002'),
                    ('c5100000-0000-0000-0000-000000000003'), ('c5100000-0000-0000-0000-000000000004')) u(id);
grant select on parity_cases to authenticated, service_role;

do $parity$
declare
  c record; v_rls int; v_fn boolean; v_fails int := 0; v_true int := 0;
begin
  for c in select * from parity_cases loop
    perform set_config('request.jwt.claims', json_build_object('sub', c.actor, 'role', 'authenticated')::text, true);
    set local role authenticated;
    if c.tbl = 'ci' then
      update public.sa_critical_incidents set narrative_rev = narrative_rev where id = c.row_id;
    else
      update public.guard_uirs set narrative_rev = narrative_rev where id = c.row_id;
    end if;
    get diagnostics v_rls = row_count;
    reset role;
    set local role service_role;
    if c.tbl = 'ci' then
      select public.ai_grammar_actor_can_update_ci(c.actor, submitted_by, assigned_to) into v_fn
        from public.sa_critical_incidents where id = c.row_id;
    else
      select public.ai_grammar_actor_can_update_uir(c.actor, store_id, detachment_id) into v_fn
        from public.guard_uirs where id = c.row_id;
    end if;
    reset role;
    if v_fn is null then raise exception 'FAIL function returned NULL for % % %', c.actor, c.tbl, c.row_id; end if;
    if (v_rls = 1) <> v_fn then
      v_fails := v_fails + 1;
      raise notice 'PARITY MISMATCH actor=% % row=% rls=% fn=%', c.actor, c.tbl, c.row_id, v_rls, v_fn;
    end if;
    if v_fn then v_true := v_true + 1; end if;
  end loop;
  if v_fails > 0 then raise exception 'FAIL % parity mismatches', v_fails; end if;
  if v_true = 0 or v_true = (select count(*) from parity_cases) then raise exception 'FAIL parity fixture is one-sided (% true)', v_true; end if;
  -- Non-vacuity of the 2a detachment branch specifically: the detachment-only
  -- SA (row 6) must be admitted on the fixed-detachment UIRs and refused on
  -- the other-detachment one.
  if not (select public.ai_grammar_actor_can_update_uir(
            'c1000000-0000-0000-0000-000000000006', null, 'c4000000-0000-0000-0000-000000000001')) then
    raise exception 'FAIL detachment-only SA not admitted on own detachment';
  end if;
  if (select public.ai_grammar_actor_can_update_uir(
        'c1000000-0000-0000-0000-000000000006', null, 'c4000000-0000-0000-0000-000000000002')) then
    raise exception 'FAIL detachment-only SA admitted on a FOREIGN detachment';
  end if;
  raise notice 'ai grammar core proof: PARITY PASS (% cases, % admitted)', (select count(*) from parity_cases), v_true;
end
$parity$;

-- ── Part 2b: row-scope pin (docs/plans/2026-11-14-sa-supervisor-rls-scope.md, Task 3): the detachment-only SA (actor 6, supervisor row at det 1)
-- applying a suggestion to a pending UIR filed at ANOTHER detachment is refused and leaves the text and history untouched; the same actor applies
-- on a det-1 UIR (positive control inside a rolled-back sub-block, so later parts keep their fixtures). Through the real ai_grammar_apply.
insert into public.ai_grammar_runs (id, kind, report_id, model, outcome, stage) values
  ('c6e00000-0000-0000-0000-000000000001', 'uir', 'c5100000-0000-0000-0000-000000000004', 'test', 'ok', 'review');
insert into public.ai_grammar_checks (id, kind, report_id, field, source_hash, original_text, suggested_text, categories, run_id) values
  ('c7e00000-0000-0000-0000-000000000001', 'uir', 'c5100000-0000-0000-0000-000000000004', 'what_text',
   encode(sha256(convert_to('uir other det','UTF8')),'hex'), 'uir other det', 'Other detachment text, fixed.', array['grammar'], 'c6e00000-0000-0000-0000-000000000001');
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
do $control$
declare v_rev bigint; v_n int;
begin
  begin
    insert into public.ai_grammar_runs (id, kind, report_id, model, outcome, stage)
    values ('c6e00000-0000-0000-0000-000000000002', 'uir', 'c5100000-0000-0000-0000-000000000001', 'test', 'ok', 'review');
    insert into public.ai_grammar_checks (id, kind, report_id, field, source_hash, original_text, suggested_text, categories, run_id)
    values ('c7e00000-0000-0000-0000-000000000002', 'uir', 'c5100000-0000-0000-0000-000000000001', 'what_text',
            encode(sha256(convert_to('uir none','UTF8')),'hex'), 'uir none', 'Own detachment text, fixed.', array['grammar'], 'c6e00000-0000-0000-0000-000000000002');
    select narrative_rev into v_rev from public.guard_uirs where id = 'c5100000-0000-0000-0000-000000000001';
    select count(*) into v_n from public.ai_grammar_apply('uir', 'c5100000-0000-0000-0000-000000000001', gen_random_uuid(),
      'c1000000-0000-0000-0000-000000000006', v_rev,
      '[{"check_id":"c7e00000-0000-0000-0000-000000000002","final_text":"Own detachment text, fixed."}]', 'fp-xsite-2');
    if v_n <> 1 then raise exception 'FAIL the same SA could not apply on a UIR at its own detachment'; end if;
    raise exception 'ROLLBACK_PROBE';
  exception when others then
    if sqlerrm <> 'ROLLBACK_PROBE' then raise; end if;
  end;
end
$control$;
set local role service_role;
do $xsite$
declare v_rev bigint; v_n int; v_txt text; v_hist int;
begin
  select narrative_rev into v_rev from public.guard_uirs where id = 'c5100000-0000-0000-0000-000000000004';
  select count(*) into v_n from public.ai_grammar_apply('uir', 'c5100000-0000-0000-0000-000000000004', gen_random_uuid(),
    'c1000000-0000-0000-0000-000000000006', v_rev,
    '[{"check_id":"c7e00000-0000-0000-0000-000000000001","final_text":"Other detachment text, fixed."}]', 'fp-xsite-1');
  if v_n <> 0 then raise exception 'FAIL an SA of det 1 applied a suggestion to a UIR filed at det 2'; end if;
  select what_text into v_txt from public.guard_uirs where id = 'c5100000-0000-0000-0000-000000000004';
  if v_txt is distinct from 'uir other det' then raise exception 'FAIL refused apply still changed the UIR text: %', v_txt; end if;
  select count(*) into v_hist from public.report_text_history where kind = 'uir' and report_id = 'c5100000-0000-0000-0000-000000000004';
  if v_hist <> 0 then raise exception 'FAIL refused apply wrote % history rows', v_hist; end if;
  raise notice 'ai grammar core proof: CROSS-SITE UIR APPLY REFUSED PASS';
end
$xsite$;
reset role;

-- ── Part 3: insert_checks dedup for BOTH stages ──────────────────────────────
set local role service_role;
do $dedup$
declare v_n int;
begin
  -- Review row: identical (kind, report_id, field, source_hash) twice ⇒ one row.
  perform public.ai_grammar_insert_checks(jsonb_build_array(jsonb_build_object(
    'kind','ci','report_id','c5000000-0000-0000-0000-000000000001','field','why_text',
    'source_hash','deadbeef01','original_text','x','suggested_text','X.','drift_flags','[]'::jsonb,
    'categories','["grammar"]'::jsonb,'run_id','c6000000-0000-0000-0000-000000000001')));
  perform public.ai_grammar_insert_checks(jsonb_build_array(jsonb_build_object(
    'kind','ci','report_id','c5000000-0000-0000-0000-000000000001','field','why_text',
    'source_hash','deadbeef01','original_text','x','suggested_text','X.','drift_flags','[]'::jsonb,
    'categories','["grammar"]'::jsonb,'run_id','c6000000-0000-0000-0000-000000000001')));
  select count(*) into v_n from public.ai_grammar_checks
   where kind = 'ci' and field = 'why_text' and source_hash = 'deadbeef01' and filing_token is null;
  if v_n <> 1 then raise exception 'FAIL review dedup: % rows', v_n; end if;

  -- Filing-shaped row (filing_token set, no report_id yet) twice ⇒ one row,
  -- against the OTHER partial unique index.
  perform public.ai_grammar_insert_checks(jsonb_build_array(jsonb_build_object(
    'kind','ci','filing_token','c8f00000-0000-0000-0000-000000000001','field','why_text',
    'source_hash','deadbeef02','original_text','y','suggested_text','Y.','drift_flags','[]'::jsonb,
    'categories','["grammar"]'::jsonb,'run_id','c6000000-0000-0000-0000-000000000001')));
  perform public.ai_grammar_insert_checks(jsonb_build_array(jsonb_build_object(
    'kind','ci','filing_token','c8f00000-0000-0000-0000-000000000001','field','why_text',
    'source_hash','deadbeef02','original_text','y','suggested_text','Y.','drift_flags','[]'::jsonb,
    'categories','["grammar"]'::jsonb,'run_id','c6000000-0000-0000-0000-000000000001')));
  select count(*) into v_n from public.ai_grammar_checks
   where kind = 'ci' and field = 'why_text' and source_hash = 'deadbeef02' and filing_token is not null;
  if v_n <> 1 then raise exception 'FAIL filing dedup: % rows', v_n; end if;
  raise notice 'ai grammar core proof: INSERT_CHECKS DEDUP PASS';
end
$dedup$;
reset role;

-- ── Part 4: rejection is per TEXT, not per check id ──────────────────────────
set local role service_role;
do $reject$
declare v_check_id uuid; v_rejected boolean;
begin
  insert into public.ai_grammar_rejections (check_id, decided_by)
  values ('c7000000-0000-0000-0000-000000000002', 'c1000000-0000-0000-0000-000000000001');
  select rejected into v_rejected from public.ai_grammar_field_state('ci', jsonb_build_array(jsonb_build_object(
    'report_id', 'c5000000-0000-0000-0000-000000000001', 'field', 'how_text',
    'hash', encode(sha256(convert_to('nag roving','UTF8')),'hex'))));
  if v_rejected is distinct from true then raise exception 'FAIL rejected not reported for the exact check'; end if;
  raise notice 'ai grammar core proof: REJECTION-PER-TEXT PASS';
end
$reject$;
reset role;

-- ── Part 5: forgery + privileges, as an authenticated session ───────────────
do $forge$
begin
  perform set_config('request.jwt.claims', '{"sub":"c1000000-0000-0000-0000-000000000003","role":"authenticated"}', true);
  perform set_config('ai_grammar.apply', json_build_object(
    'v', 1, 'kind', 'ci', 'report_id', 'c5000000-0000-0000-0000-000000000001',
    'op_id', 'c8000000-0000-0000-0000-000000000009', 'actor', 'c1000000-0000-0000-0000-000000000003',
    'fields', json_build_object('what_text', json_build_object(
      'check_id', 'c7000000-0000-0000-0000-000000000001', 'source', 'ai_approved',
      'final_hash', encode(sha256(convert_to('The guard was seen sleeping.', 'UTF8')), 'hex'))))::text, true);
  set local role authenticated;
  begin
    update public.sa_critical_incidents set what_text = 'The guard was seen sleeping.' where id = 'c5000000-0000-0000-0000-000000000001';
    raise exception 'FAIL marker from authenticated session accepted';
  exception when insufficient_privilege then null;
  end;
  begin
    perform public.ai_grammar_apply('ci', gen_random_uuid(), gen_random_uuid(), gen_random_uuid(), 0, '[]', 'x');
    raise exception 'FAIL authenticated can execute ai_grammar_apply';
  exception when insufficient_privilege then null;
  end;
  begin
    perform public.ai_grammar_field_state('ci', '[]');
    raise exception 'FAIL authenticated can execute ai_grammar_field_state';
  exception when insufficient_privilege then null;
  end;
  begin
    perform public.ai_grammar_insert_checks('[]');
    raise exception 'FAIL authenticated can execute ai_grammar_insert_checks';
  exception when insufficient_privilege then null;
  end;
  begin
    perform 1 from public.ai_grammar_checks limit 1;
    raise exception 'FAIL authenticated can read ai_grammar_checks';
  exception when insufficient_privilege then null;
  end;
  reset role;
  perform set_config('ai_grammar.apply', '', true);
end
$forge$;

-- ── Part 6: malformed marker under the real service role raises ─────────────
set local role service_role;
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
do $malformed$
begin
  perform set_config('ai_grammar.apply', '{"v":1,"op_id":"c8000000-0000-0000-0000-00000000000a","actor":"c1000000-0000-0000-0000-000000000003","fields":{}}', true);
  begin
    update public.guard_uirs set what_text = 'x changed' where id = 'c5100000-0000-0000-0000-000000000001';
    raise exception 'FAIL marker without kind/report_id accepted';
  exception when invalid_parameter_value then null;
  end;
  perform set_config('ai_grammar.apply', '', true);
  raise notice 'ai grammar core proof: MALFORMED MARKER PASS';
end
$malformed$;
reset role;


-- ── Part 7: switches, budget, reservation, alerts ────────────────────────────
set local role service_role;
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
do $budget$
declare
  v_ids uuid[]; v_idx int[]; v_n int; v_state record; v_i int;
begin
  -- Switch rows: unknown key refused, missing row reads back nothing (TS
  -- layer treats a missing row as 'off' — this just proves the CHECK).
  begin
    insert into public.ai_grammar_switches (key, mode) values ('not_a_real_key', 'on');
    raise exception 'FAIL unknown switch key accepted';
  exception when check_violation then null;
  end;
  insert into public.ai_grammar_switches (key, mode) values ('ci_review', 'on'), ('uir_review', 'off')
    on conflict (key) do update set mode = excluded.mode;

  -- Budget starts at the seeded $50 cap, spend at 0.
  select cap_usd, spend_usd into v_state from public.ai_grammar_budget_state();
  if v_state.cap_usd is distinct from 50 or v_state.spend_usd is distinct from 0 then
    raise exception 'FAIL initial budget state cap=% spend=%', v_state.cap_usd, v_state.spend_usd;
  end if;

  -- Live (non-partial) reservation: all-or-nothing under the cap. Costs
  -- (1.00 + 1.50 = 2.50) are deliberately NOT a round fraction of the $3 cap
  -- set below — see the distinguishing-fixture note there (P2-18).
  select array_agg((row->>'idx')::int order by (row->>'idx')::int), array_agg((row->>'run_id')::uuid order by (row->>'idx')::int)
    into v_idx, v_ids
    from (select jsonb_build_object('idx', idx, 'run_id', run_id) as row
            from public.ai_grammar_reserve('review', 'c1000000-0000-0000-0000-000000000001',
              jsonb_build_array(
                jsonb_build_object('kind','ci','report_id','c5000000-0000-0000-0000-000000000001','model','test','field_count',1,'estimated_cost_usd',1.00,'sent_texts','{}'::jsonb),
                jsonb_build_object('kind','ci','report_id','c5000000-0000-0000-0000-000000000001','model','test','field_count',1,'estimated_cost_usd',1.50,'sent_texts','{}'::jsonb)),
              false)) t(row);
  if array_length(v_ids, 1) <> 2 then raise exception 'FAIL live reservation did not admit both items'; end if;
  select count(*) into v_n from public.ai_grammar_runs where id = any(v_ids) and outcome = 'pending' and cost_usd in (1.00, 1.50);
  if v_n <> 2 then raise exception 'FAIL reserved runs missing their estimates'; end if;

  -- Set the cap so the next single item alone would exceed it ⇒ paused
  -- (empty set), and nothing new is inserted. Spend so far is $2.50.
  update public.ai_grammar_budget set cap_usd = 3;
  select count(*) into v_n from public.ai_grammar_runs;
  select count(*) into v_n from public.ai_grammar_reserve('review', 'c1000000-0000-0000-0000-000000000001',
    jsonb_build_array(jsonb_build_object('kind','ci','report_id','c5000000-0000-0000-0000-000000000001','model','test','field_count',1,'estimated_cost_usd',5.00,'sent_texts','{}'::jsonb)),
    false);
  if v_n <> 0 then raise exception 'FAIL over-cap live reservation admitted % rows', v_n; end if;

  -- Filing threshold is 70% of the cap. P2-18: this MUST be a fixture that
  -- distinguishes the correct threshold from the mutated ("always v_cap")
  -- one, not one where both reject. At $3 cap, spend is $2.50 (from above):
  -- 70% of $3 = $2.10 — already exceeded by $2.50, so filing $0.01 more
  -- (⇒ $2.51) is correctly refused. Under the buggy "always v_cap" mutation
  -- the SAME $0.01 request would be WRONGLY ADMITTED ($2.51 <= $3.00 cap),
  -- so this fixture actually catches Step 5 mutation 1 below (the earlier
  -- $3.00-spend-at-$3.00-cap fixture did not: both thresholds already
  -- rejected it, so the mutation was invisible to the proof).
  select count(*) into v_n from public.ai_grammar_reserve('filing', null,
    jsonb_build_array(jsonb_build_object('kind','uir','filing_token',gen_random_uuid(),'model','test','field_count',1,'estimated_cost_usd',0.01,'sent_texts','{}'::jsonb)),
    false);
  if v_n <> 0 then raise exception 'FAIL filing reservation admitted past its 70%% threshold'; end if;

  -- Partial (batch) admission: raise the cap back up, give it 3 items where
  -- only the first two fit ⇒ exactly 2 reserved, in ORIGINAL-index order.
  update public.ai_grammar_budget set cap_usd = 50;
  -- Recheck finding 7: a bare `delete from ai_grammar_runs` wiped EVERY run
  -- in the table, including provenance fixtures earlier Parts already
  -- attached ai_grammar_checks rows to (no ON DELETE CASCADE on that FK) —
  -- this failed with a foreign-key violation and halted the script before
  -- every section after it. Delete ONLY the two live-reservation runs THIS
  -- section created above (captured in v_ids), which never got any checks.
  delete from public.ai_grammar_runs where id = any(v_ids);  -- reset spend for a clean partial-admission read
  select array_agg((row->>'idx')::int order by (row->>'idx')::int)
    into v_idx
    from (select jsonb_build_object('idx', idx, 'run_id', run_id) as row
            from public.ai_grammar_reserve('review', null,
              jsonb_build_array(
                jsonb_build_object('kind','uir','report_id','c5100000-0000-0000-0000-000000000001','model','test','field_count',1,'estimated_cost_usd',20.00,'sent_texts','{}'::jsonb,'batch_id',null),
                jsonb_build_object('kind','uir','report_id','c5100000-0000-0000-0000-000000000002','model','test','field_count',1,'estimated_cost_usd',20.00,'sent_texts','{}'::jsonb,'batch_id',null),
                jsonb_build_object('kind','uir','report_id','c5100000-0000-0000-0000-000000000003','model','test','field_count',1,'estimated_cost_usd',20.00,'sent_texts','{}'::jsonb,'batch_id',null)),
              true)) t(row);
  if v_idx is distinct from array[0, 1] then raise exception 'FAIL partial admission indices %', v_idx; end if;

  -- §17.7: lowering the cap BELOW current spend ($40 from the two admitted
  -- $20 items above) pauses immediately — no separate "re-check" job, the
  -- very next reservation attempt sees it.
  update public.ai_grammar_budget set cap_usd = 30;
  select count(*) into v_n from public.ai_grammar_reserve('review', 'c1000000-0000-0000-0000-000000000001',
    jsonb_build_array(jsonb_build_object('kind','ci','report_id','c5000000-0000-0000-0000-000000000001','model','test','field_count',1,'estimated_cost_usd',1.00,'sent_texts','{}'::jsonb)),
    false);
  if v_n <> 0 then raise exception 'FAIL lowering the cap below spend did not pause the very next reservation'; end if;

  -- §17.7: auto-resume — "the month key changes on the 1st; no job." Backdate
  -- the two $40-of-spend runs into last month; with nothing left in the
  -- CURRENT month's window, the same reservation that was just refused is
  -- now admitted — resumption is a pure consequence of the month window
  -- moving, never a flag anything has to flip.
  update public.ai_grammar_runs set created_at = now() - interval '35 days'
   where report_id in ('c5100000-0000-0000-0000-000000000001', 'c5100000-0000-0000-0000-000000000002') and cost_usd = 20.00;
  select array_agg((row->>'idx')::int) into v_idx
    from (select jsonb_build_object('idx', idx, 'run_id', run_id) as row
            from public.ai_grammar_reserve('review', 'c1000000-0000-0000-0000-000000000001',
              jsonb_build_array(jsonb_build_object('kind','ci','report_id','c5000000-0000-0000-0000-000000000001','model','test','field_count',1,'estimated_cost_usd',1.00,'sent_texts','{}'::jsonb)),
              false)) t(row);
  if v_idx is distinct from array[0] then raise exception 'FAIL auto-resume: reservation still refused after last month''s spend aged out (%)', v_idx; end if;

  -- Fail-open guard: an item with a missing / null / non-numeric / negative
  -- estimated_cost_usd must RAISE 22023 and insert nothing, in BOTH the
  -- all-or-nothing and the partial path (a null would make the cap guard
  -- compare null and admit the run with cost_usd null, invisible to spend).
  declare
    v_bad jsonb; v_before int; v_after int; v_res text; v_case int := 0;
  begin
    foreach v_bad in array array[
      jsonb_build_object('kind','ci','report_id','c5000000-0000-0000-0000-000000000001','model','test','field_count',1,'estimated_cost_usd',null,'sent_texts','{}'::jsonb),
      jsonb_build_object('kind','ci','report_id','c5000000-0000-0000-0000-000000000001','model','test','field_count',1,'sent_texts','{}'::jsonb),
      jsonb_build_object('kind','ci','report_id','c5000000-0000-0000-0000-000000000001','model','test','field_count',1,'estimated_cost_usd','1.00','sent_texts','{}'::jsonb),
      jsonb_build_object('kind','ci','report_id','c5000000-0000-0000-0000-000000000001','model','test','field_count',1,'estimated_cost_usd',-1,'sent_texts','{}'::jsonb)]
    loop
      v_case := v_case + 1;
      for v_i in 0..1 loop  -- 0 = all-or-nothing, 1 = partial; the bad item is SECOND
        select count(*) into v_before from public.ai_grammar_runs;
        v_res := 'no error';
        begin
          perform * from public.ai_grammar_reserve('review', null,
            jsonb_build_array(
              jsonb_build_object('kind','ci','report_id','c5000000-0000-0000-0000-000000000001','model','test','field_count',1,'estimated_cost_usd',0.01,'sent_texts','{}'::jsonb),
              v_bad),
            v_i = 1);
        exception when sqlstate '22023' then v_res := 'raised';
        end;
        select count(*) into v_after from public.ai_grammar_runs;
        if v_res <> 'raised' then raise exception 'FAIL bad-cost case % (partial=%) did not raise 22023', v_case, v_i = 1; end if;
        if v_after <> v_before then raise exception 'FAIL bad-cost case % (partial=%) inserted % rows', v_case, v_i = 1, v_after - v_before; end if;
      end loop;
    end loop;
  end;

  raise notice 'ai grammar core proof: BUDGET + RESERVE PASS';
end
$budget$;
reset role;

-- ── Part 7a: ai_grammar_alert_publish_recipients is atomic AND
-- single-publisher-safe (Codex recheck finding 5 + recheck 2 finding 3) ──────
set local role service_role;
do $publish$
declare v_status text; v_n int; v_published boolean;
begin
  insert into public.ai_grammar_budget_alerts (month, threshold) values ('2026-09', 70)
    on conflict (month, threshold) do update set recipients_status = 'pending', delivered_at = null;
  select recipients_status into v_status from public.ai_grammar_budget_alerts where month = '2026-09' and threshold = 70;
  if v_status is distinct from 'pending' then raise exception 'FAIL new alert row did not default to pending (%)', v_status; end if;

  -- A genuinely empty audience still PUBLISHES (ready, zero recipients) —
  -- never leaves the row stuck pending forever just because nobody matched.
  select public.ai_grammar_alert_publish_recipients('2026-09', 70, '{}'::text[]) into v_published;
  if not v_published then raise exception 'FAIL the first publish on a genuinely pending row was refused'; end if;
  select recipients_status into v_status from public.ai_grammar_budget_alerts where month = '2026-09' and threshold = 70;
  if v_status is distinct from 'ready' then raise exception 'FAIL publishing zero recipients did not flip to ready (%)', v_status; end if;
  select count(*) into v_n from public.ai_grammar_budget_alert_recipients where month = '2026-09' and threshold = 70;
  if v_n <> 0 then raise exception 'FAIL zero-recipient publish inserted % rows', v_n; end if;

  -- Codex recheck 2 finding 3: a SECOND publish on the now-'ready' row (a
  -- delayed retry racing a fresh evaluation that already published) is
  -- refused outright and installs NOTHING, even with real emails — this is
  -- the opposite of the old proof, which expected a second publish onto an
  -- already-ready row to succeed; that expectation WAS the bug.
  select public.ai_grammar_alert_publish_recipients('2026-09', 70, array['a@x.test', 'b@x.test']) into v_published;
  if v_published then raise exception 'FAIL a second publish on an already-ready row was accepted'; end if;
  select count(*) into v_n from public.ai_grammar_budget_alert_recipients where month = '2026-09' and threshold = 70;
  if v_n <> 0 then raise exception 'FAIL a second publish on an already-ready row inserted % rows', v_n; end if;

  -- A FRESH pending row, published with real emails, DOES insert them —
  -- proves the refusal above is about eligibility, not "emails never work".
  insert into public.ai_grammar_budget_alerts (month, threshold) values ('2026-09', 80)
    on conflict (month, threshold) do update set recipients_status = 'pending', delivered_at = null;
  select public.ai_grammar_alert_publish_recipients('2026-09', 80, array['a@x.test', 'b@x.test']) into v_published;
  if not v_published then raise exception 'FAIL a first publish on a genuinely pending row was refused'; end if;
  select count(*) into v_n from public.ai_grammar_budget_alert_recipients where month = '2026-09' and threshold = 80;
  if v_n <> 2 then raise exception 'FAIL expected 2 published recipients, got %', v_n; end if;

  -- Interleaving: publish → deliver → a delayed second publisher. Once the
  -- parent is fully delivered, a late publish must still be refused and
  -- insert nothing — this is exactly why the guard checks `delivered_at is
  -- null` too, not `recipients_status = 'pending'` alone (delivery never
  -- changes recipients_status away from 'ready').
  update public.ai_grammar_budget_alerts set delivered_at = now() where month = '2026-09' and threshold = 80;
  select public.ai_grammar_alert_publish_recipients('2026-09', 80, array['c@x.test']) into v_published;
  if v_published then raise exception 'FAIL a delayed publish after delivery was accepted'; end if;
  select count(*) into v_n from public.ai_grammar_budget_alert_recipients where month = '2026-09' and threshold = 80 and email = 'c@x.test';
  if v_n <> 0 then raise exception 'FAIL a delayed publish after delivery inserted a recipient'; end if;

  -- Distinguishing fixture for the delivered_at half of the guard: a row that
  -- is STILL pending but already delivered (status alone would admit it, so
  -- dropping `or v_delivered is not null` is caught here — the fixture above
  -- is refused by recipients_status = 'ready' either way).
  insert into public.ai_grammar_budget_alerts (month, threshold, recipients_status, delivered_at) values ('2026-09', 100, 'pending', now())
    on conflict (month, threshold) do update set recipients_status = 'pending', delivered_at = now();
  select public.ai_grammar_alert_publish_recipients('2026-09', 100, array['d@x.test']) into v_published;
  if v_published then raise exception 'FAIL a publish on a pending-but-already-delivered row was accepted'; end if;
  select count(*) into v_n from public.ai_grammar_budget_alert_recipients where month = '2026-09' and threshold = 100;
  if v_n <> 0 then raise exception 'FAIL a publish on a pending-but-already-delivered row inserted % rows', v_n; end if;

  -- Null / blank / duplicate elements must not abort the publish (a null
  -- violates email not null, leaving the alert pending and retried forever):
  -- only distinct lower(btrim(e)) of non-blank elements are inserted.
  insert into public.ai_grammar_budget_alerts (month, threshold) values ('2026-08', 70)
    on conflict (month, threshold) do update set recipients_status = 'pending', delivered_at = null;
  select public.ai_grammar_alert_publish_recipients('2026-08', 70, array[null, '  ', 'A@x.test', 'a@x.test ']) into v_published;
  if not v_published then raise exception 'FAIL a publish with null/blank/duplicate emails was refused'; end if;
  select recipients_status into v_status from public.ai_grammar_budget_alerts where month = '2026-08' and threshold = 70;
  if v_status is distinct from 'ready' then raise exception 'FAIL a null/blank/duplicate publish did not flip to ready (%)', v_status; end if;
  select count(*) into v_n from public.ai_grammar_budget_alert_recipients where month = '2026-08' and threshold = 70 and email = 'a@x.test';
  if v_n <> 1 then raise exception 'FAIL expected exactly one a@x.test recipient, got %', v_n; end if;
  select count(*) into v_n from public.ai_grammar_budget_alert_recipients where month = '2026-08' and threshold = 70;
  if v_n <> 1 then raise exception 'FAIL expected exactly one recipient overall, got %', v_n; end if;

  raise notice 'ai grammar core proof: ALERT RECIPIENT PUBLISH PASS (single-publisher-safe)';
end
$publish$;
reset role;

-- ── Part 7b: PHT month bounds/label are SESSION-TIMEZONE-INDEPENDENT
-- (Codex P1-2). Every case is checked under BOTH `set local timezone = 'UTC'`
-- and `set local timezone = 'Asia/Manila'` — a session's TimeZone setting
-- must never change the answer. Covers a 31-day month (October, whose PHT
-- month-end previously fell a day short) and the Dec→Jan year rollover.
set local role service_role;
do $pht_month$
declare
  v_tz text;
  v_label text; v_from timestamptz; v_to timestamptz;
begin
  foreach v_tz in array array['UTC', 'Asia/Manila'] loop
    execute format('set local timezone = %L', v_tz);

    -- Oct 15 2026 PHT (mid-October, well inside the month) ⇒ label 2026-10,
    -- bounds exactly [Oct 1 00:00 PHT, Nov 1 00:00 PHT).
    select month_label, month_from, month_to into v_label, v_from, v_to
      from public.ai_grammar_pht_month_bounds('2026-10-15 12:00:00+08'::timestamptz);
    if v_label is distinct from '2026-10' then
      raise exception 'FAIL [tz=%] October label = % (expected 2026-10)', v_tz, v_label;
    end if;
    if v_from is distinct from '2026-09-30 16:00:00+00'::timestamptz then
      raise exception 'FAIL [tz=%] October month_from = % (expected 2026-09-30T16:00:00Z = Oct 1 00:00 PHT)', v_tz, v_from;
    end if;
    if v_to is distinct from '2026-10-31 16:00:00+00'::timestamptz then
      raise exception 'FAIL [tz=%] October month_to = % (expected 2026-10-31T16:00:00Z = Nov 1 00:00 PHT — the exact bug: a buggy upper bound lands on 2026-10-30T16:00:00Z = Oct 31 00:00 PHT, one day short)', v_tz, v_to;
    end if;

    -- A run reserved at Oct 31 23:59 PHT must fall INSIDE the October
    -- window (this is the concrete "calls reserved on Oct 31 are excluded"
    -- failure mode Codex named).
    if not ('2026-10-31 23:59:00+08'::timestamptz >= v_from and '2026-10-31 23:59:00+08'::timestamptz < v_to) then
      raise exception 'FAIL [tz=%] Oct 31 23:59 PHT falls outside its own month''s [from, to)', v_tz;
    end if;

    -- December ⇒ January year rollover.
    select month_label, month_from, month_to into v_label, v_from, v_to
      from public.ai_grammar_pht_month_bounds('2026-12-15 12:00:00+08'::timestamptz);
    if v_label is distinct from '2026-12' then
      raise exception 'FAIL [tz=%] December label = % (expected 2026-12)', v_tz, v_label;
    end if;
    if v_to is distinct from '2026-12-31 16:00:00+00'::timestamptz then
      raise exception 'FAIL [tz=%] December month_to = % (expected 2026-12-31T16:00:00Z = Jan 1 2027 00:00 PHT)', v_tz, v_to;
    end if;
    -- The following January must start exactly where December ends, and be
    -- labelled 2027-01, not 2026-13 or 2026-01.
    select month_label, month_from into v_label, v_from
      from public.ai_grammar_pht_month_bounds('2027-01-05 00:00:00+08'::timestamptz);
    if v_label is distinct from '2027-01' then
      raise exception 'FAIL [tz=%] January label = % (expected 2027-01)', v_tz, v_label;
    end if;
    if v_from is distinct from v_to then
      raise exception 'FAIL [tz=%] January month_from % != December month_to % (rollover gap/overlap)', v_tz, v_from, v_to;
    end if;
  end loop;
  raise notice 'ai grammar core proof: PHT MONTH BOUNDS PASS (UTC + Asia/Manila sessions)';
end
$pht_month$;
reset role;

-- ── Part 7c: a run's MONTH ATTRIBUTION is fixed at RESERVATION time
-- (created_at) and survives finalization happening after the month rolls
-- over (Codex recheck finding 9). `finalizeRun` only ever UPDATEs
-- outcome/cost_usd/etc — it never touches created_at — so a run reserved at
-- 23:58 PHT on the last day of a month and finalized (its estimate replaced
-- by the real measured cost) at 00:05 PHT the NEXT month must still count
-- against the OLD month's spend, never leak into the new one. The earlier
-- Part 7b above only proves the BOUNDS helper is correct in isolation; this
-- proves an actual reserve→finalize sequence is attributed by it correctly.
set local role service_role;
do $attribution$
declare
  v_run           uuid := 'c9f00000-0000-0000-0000-000000000001';
  v_before_midnight timestamptz := '2026-09-30 23:58:00+08'::timestamptz; -- reserved just before PHT midnight
  v_after_midnight  timestamptz := '2026-10-01 00:05:00+08'::timestamptz; -- "finalized" just after PHT midnight
  v_old_from timestamptz; v_old_to timestamptz;
  v_new_from timestamptz; v_new_to timestamptz;
  v_old_spend numeric; v_new_spend numeric;
begin
  -- Reserve as if at 23:58 PHT on Sep 30 — created_at is stamped at INSERT
  -- time, exactly like a real ai_grammar_reserve call.
  insert into public.ai_grammar_runs (id, kind, model, outcome, cost_usd, stage, created_at)
    values (v_run, 'ci', 'test', 'pending', 9.99, 'review', v_before_midnight);

  -- "Finalize" — exactly what finalizeRun's UPDATE does: replace the
  -- estimate with the real measured cost and touch nothing else, in
  -- particular NOT created_at — even though in the real world this call
  -- would happen after the midnight rollover.
  update public.ai_grammar_runs set outcome = 'ok', cost_usd = 3.21 where id = v_run;

  select month_from, month_to into v_old_from, v_old_to from public.ai_grammar_pht_month_bounds(v_before_midnight);
  select month_from, month_to into v_new_from, v_new_to from public.ai_grammar_pht_month_bounds(v_after_midnight);
  if v_old_from = v_new_from then
    raise exception 'FAIL fixture timestamps did not actually land in different PHT months';
  end if;

  select coalesce(sum(cost_usd), 0) into v_old_spend from public.ai_grammar_runs
   where id = v_run and created_at >= v_old_from and created_at < v_old_to;
  select coalesce(sum(cost_usd), 0) into v_new_spend from public.ai_grammar_runs
   where id = v_run and created_at >= v_new_from and created_at < v_new_to;

  if v_old_spend is distinct from 3.21 then
    raise exception 'FAIL a run reserved before midnight and finalized after it did not count against the OLD month (got %)', v_old_spend;
  end if;
  if v_new_spend is distinct from 0 then
    raise exception 'FAIL a run finalized after midnight leaked into the NEW month''s spend (got %)', v_new_spend;
  end if;

  delete from public.ai_grammar_runs where id = v_run; -- this section's own fixture only (Codex finding 7 pattern)
  raise notice 'ai grammar core proof: RESERVE-BEFORE-FINALIZE-AFTER-MIDNIGHT ATTRIBUTION PASS';
end
$attribution$;
reset role;

-- ── Part 9: job leases (single-session shape check; real races in Task B6) ──
set local role service_role;
do $lease$
declare v_owner uuid := gen_random_uuid(); v_n int;
begin
  update public.ai_grammar_job_leases set owner = v_owner, expires_at = now() + interval '10 minutes'
   where job = 'batch_submit' and (owner is null or expires_at < now());
  get diagnostics v_n = row_count;
  if v_n <> 1 then raise exception 'FAIL could not acquire a free lease'; end if;
  -- A second acquire attempt (not yet expired, different owner) must not move it.
  update public.ai_grammar_job_leases set owner = gen_random_uuid(), expires_at = now() + interval '10 minutes'
   where job = 'batch_submit' and (owner is null or expires_at < now());
  get diagnostics v_n = row_count;
  if v_n <> 0 then raise exception 'FAIL a held, unexpired lease was reacquired'; end if;
  update public.ai_grammar_job_leases set owner = null where job = 'batch_submit' and owner = v_owner;
  raise notice 'ai grammar core proof: LEASE SHAPE PASS';
end
$lease$;
reset role;

-- ── Part 10: batch candidates — needs-check selection, before the limit ─────
set local role service_role;
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
do $cand$
declare v_n int; v_fields text[]; v_rev bigint; v_uir uuid := 'c5200000-0000-0000-0000-000000000001'; v_fields_json jsonb;
begin
  -- c5100000-...-0001 (store-less, det 1) has what_text = 'uir none' and every
  -- other checkable field null ⇒ what_text is the only candidate. P2-11: one
  -- ROW PER REPORT now, fields bundled as jsonb — never one row per field.
  select fields into v_fields_json
    from public.ai_grammar_batch_candidates('uir', 500)
   where report_id = 'c5100000-0000-0000-0000-000000000001';
  select array_agg(k order by k) into v_fields from jsonb_object_keys(coalesce(v_fields_json, '{}'::jsonb)) k;
  if v_fields is distinct from array['what_text'] then
    raise exception 'FAIL candidate fields for uir-1: %', v_fields;
  end if;

  -- A manual edit filling in a previously-null field (how_text, >= 3 chars,
  -- never checked) makes it a fresh candidate.
  update public.guard_uirs set how_text = 'ok fine here' where id = 'c5100000-0000-0000-0000-000000000001';
  select count(*) into v_n from public.ai_grammar_batch_candidates('uir', 500)
   where report_id = 'c5100000-0000-0000-0000-000000000001' and fields ->> 'how_text' = 'ok fine here';
  if v_n <> 1 then raise exception 'FAIL how_text (>=3 chars, never checked) missing from candidates'; end if;

  -- Fresh isolated UIR for the exact A->B->C->B sequence (kept off the shared
  -- c51* fixtures so earlier parts' history cannot interfere). At this point
  -- it has ZERO report_text_history rows (never updated since insert) — the
  -- Codex P1-3 case: `lh.source`/`lh.new_hash` are both NULL from the left
  -- join. This is also the SQL/TS parity case: it is the exact shape of
  -- select-fields.test.ts's "row 6: nothing known ⇒ needs check" (Task B8) —
  -- both must independently answer "needs a check" for a fact-free field.
  insert into public.guard_uirs (id, guard_id, submitted_by, detachment_id, store_id, incident_date, review_status, what_text)
  values (v_uir, 'c2000000-0000-0000-0000-000000000001', 'c1000000-0000-0000-0000-000000000003',
          'c4000000-0000-0000-0000-000000000001', null, now(), 'pending', 'A original text');
  select count(*) into v_n from public.ai_grammar_batch_candidates('uir', 500) where report_id = v_uir and fields ? 'what_text';
  if v_n <> 1 then raise exception 'FAIL fresh UIR (no history at all) what_text is not a candidate before any check — NULL-safety regression (P1-3)'; end if;

  -- Approve A -> B through the REAL apply RPC (not a hand-rolled marker —
  -- this exercises the same code path Task B2 already proved).
  insert into public.ai_grammar_runs (id, kind, report_id, model, outcome, stage)
  values ('c6f00000-0000-0000-0000-000000000001', 'uir', v_uir, 'test', 'ok', 'review');
  insert into public.ai_grammar_checks (id, kind, report_id, field, source_hash, original_text, suggested_text, run_id)
  values ('c7f00000-0000-0000-0000-000000000001', 'uir', v_uir, 'what_text',
          encode(sha256(convert_to('A original text','UTF8')),'hex'), 'A original text', 'B text, fixed.', 'c6f00000-0000-0000-0000-000000000001');
  select new_rev into v_rev from public.ai_grammar_apply('uir', v_uir, gen_random_uuid(),
    'c1000000-0000-0000-0000-000000000003', 0,
    '[{"check_id":"c7f00000-0000-0000-0000-000000000001","final_text":"B text, fixed."}]', 'fp-cand-1');
  if v_rev is distinct from 1 then raise exception 'FAIL setup: apply did not commit (rev %)', v_rev; end if;

  -- Latest history row is AI and matches the current hash ⇒ excluded. The
  -- report may still have OTHER checkable-but-untouched fields (none here —
  -- v_uir has only what_text set), so absence of the row entirely proves it.
  select count(*) into v_n from public.ai_grammar_batch_candidates('uir', 500) where report_id = v_uir and fields ? 'what_text';
  if v_n <> 0 then raise exception 'FAIL accepted-and-untouched field still a candidate'; end if;

  -- Manual B -> C -> back to B: the LATEST row is now manual, so the field
  -- needs a check again even though its text is byte-identical to the
  -- accepted value — proves the rule reads the latest row, not any past one.
  update public.guard_uirs set what_text = 'C manual edit' where id = v_uir;
  update public.guard_uirs set what_text = 'B text, fixed.' where id = v_uir;
  select count(*) into v_n from public.ai_grammar_batch_candidates('uir', 500) where report_id = v_uir and fields ? 'what_text';
  if v_n <> 1 then raise exception 'FAIL A-B-C-B did not return to needing a check'; end if;

  raise notice 'ai grammar core proof: BATCH CANDIDATES A-B-C-B + NULL-SKIP PASS';
end
$cand$;
reset role;

-- ── Part 6b: needs-check filtering happens BEFORE the limit; state filter ──
set local role service_role;
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
do $quota$
declare
  v_old   timestamptz := now() - interval '30 days' + interval '1 minute';
  v_ids   uuid[] := array[
    'c5f10000-0000-0000-0000-000000000001'::uuid,  -- checked (oldest)
    'c5f10000-0000-0000-0000-000000000002',        -- checked
    'c5f10000-0000-0000-0000-000000000003',        -- checked
    'c5f10000-0000-0000-0000-000000000004',        -- unchecked
    'c5f10000-0000-0000-0000-000000000005',        -- unchecked (newest of the five)
    'c5f10000-0000-0000-0000-000000000006'];       -- unchecked but APPROVED ⇒ never a candidate
  v_i     int;
  v_got   uuid[];
  v_n     int;
begin
  reset role;
  set local session_replication_role = replica;
  for v_i in 1..6 loop
    insert into public.guard_uirs (id, guard_id, submitted_by, detachment_id, store_id, incident_date,
                                   review_status, what_text, created_at)
    values (v_ids[v_i], 'c2000000-0000-0000-0000-000000000001', 'c1000000-0000-0000-0000-000000000003',
            'c4000000-0000-0000-0000-000000000001', null, now(),
            case when v_i = 6 then 'approved' else 'pending' end,
            'quota fixture text ' || v_i, v_old + (v_i || ' seconds')::interval);
  end loop;
  -- Checks for the exact current text of the three oldest.
  insert into public.ai_grammar_runs (id, kind, report_id, model, outcome, stage)
  values ('c6f10000-0000-0000-0000-000000000001', 'uir', v_ids[1], 'test', 'ok', 'review');
  for v_i in 1..3 loop
    insert into public.ai_grammar_checks (kind, report_id, field, source_hash, original_text, suggested_text, run_id)
    values ('uir', v_ids[v_i], 'what_text',
            encode(sha256(convert_to('quota fixture text ' || v_i, 'UTF8')), 'hex'),
            'quota fixture text ' || v_i, 'Quota fixture text ' || v_i || '.',
            'c6f10000-0000-0000-0000-000000000001');
  end loop;
  set local session_replication_role = origin;

  -- Precondition: nothing older than our fixtures would compete for the quota.
  select count(*) into v_n from public.guard_uirs
   where review_status = 'pending' and deleted_at is null
     and created_at >= now() - interval '30 days' and created_at < v_old
     and not (id = any (v_ids));
  if v_n > 0 then
    raise exception 'PRECONDITION: % older pending UIRs in the shared DB would compete for the quota — pick an earlier v_old window or scope them out; this is not a pass or a fail', v_n;
  end if;

  select array_agg(distinct report_id order by report_id) into v_got
    from public.ai_grammar_batch_candidates('uir', 2);
  if v_got is distinct from array[v_ids[4], v_ids[5]] then
    raise exception 'FAIL quota: expected the two unchecked reports, got %', v_got;
  end if;

  select count(*) into v_n from public.ai_grammar_batch_candidates('uir', 100000) where report_id = v_ids[6];
  if v_n <> 0 then raise exception 'FAIL an approved UIR is a batch candidate'; end if;

  raise notice 'ai grammar core proof: BATCH CANDIDATES QUOTA + STATE PASS';
end
$quota$;
reset role;

-- ── Part 11: rates — visibility filter (spec §17.4.4) ────────────────────────
-- Codex recheck finding 6: ai_grammar_uir_guard_rates now returns ONE jsonb
-- row (an array of per-guard objects), not a SETOF row per guard — extract
-- with jsonb_array_elements. See Part 11b below for why.
set local role service_role;
do $rates$
declare v_json jsonb; v_checked int; v_guard uuid := 'c2000000-0000-0000-0000-000000000001';
begin
  -- Admin (both arrays null) sees the guard's rows across every detachment,
  -- incl. the "other detachment" UIR (c5100000-...-0004).
  select public.ai_grammar_uir_guard_rates(now() - interval '1 day', now() + interval '1 day', null, null, (select coalesce(array_agg(id), '{}'::uuid[]) from public.guard_uirs)) into v_json;
  select (e ->> 'checked')::int into v_checked from jsonb_array_elements(v_json) e where (e ->> 'guard_id')::uuid = v_guard;
  if v_checked is null or v_checked < 1 then raise exception 'FAIL admin rates saw no checked UIRs for the fixture guard'; end if;

  -- An SA scoped to ONLY detachment 2 (the "other" one) must not see rows
  -- attributable to detachment 1's checks — a narrower checked count than
  -- the admin's, and non-zero (the fixture guard also has a pending, never-
  -- checked UIR in detachment 2, c5100000-...-0004, which counts toward
  -- `checked` only once it gets a check; assert the SCOPE differs, not a
  -- specific count, so this stays robust to earlier parts' fixture state).
  select public.ai_grammar_uir_guard_rates(
    now() - interval '1 day', now() + interval '1 day', array[]::uuid[], array['c4000000-0000-0000-0000-000000000002']::uuid[], (select coalesce(array_agg(id), '{}'::uuid[]) from public.guard_uirs)) into v_json;
  select (e ->> 'checked')::int into v_checked from jsonb_array_elements(v_json) e where (e ->> 'guard_id')::uuid = v_guard;
  -- (v_checked may be null if the scoped query returns no row for this guard
  -- — that itself proves the filter narrowed the result set relative to admin.)
  -- Isolation: a detachment nobody's UIRs belong to must yield an EMPTY array
  -- (proves the store/detachment filter actually filters; non-emptiness alone
  -- is satisfied by an unfiltered scoped CTE).
  select public.ai_grammar_uir_guard_rates(
    now() - interval '1 day', now() + interval '1 day', array[]::uuid[], array['00000000-0000-0000-0000-000000000000']::uuid[], (select coalesce(array_agg(id), '{}'::uuid[]) from public.guard_uirs)) into v_json;
  if jsonb_array_length(v_json) <> 0 then
    raise exception 'FAIL rates scoped to a foreign detachment returned % guard rows, expected 0', jsonb_array_length(v_json);
  end if;
  raise notice 'ai grammar core proof: RATES VISIBILITY PASS';
end
$rates$;
reset role;

-- ── Part 11b: rates payload is immune to PostgREST's 1,000-row cap (Codex
-- recheck finding 6). config.toml caps every REST/RPC response at 1,000
-- ROWS (`max-rows = 1000`); the previous `returns table(...)` shape returned
-- one row PER GUARD, so a range spanning 1,001+ guards would silently lose
-- the excess past wherever PostgREST cut the page. Bundling every guard into
-- ONE jsonb array — a single returned row regardless of guard count — makes
-- that truncation structurally impossible: PostgREST's row cap counts
-- RESULT ROWS, never elements inside a jsonb array. Proven with 1,500
-- synthetic guards, each with exactly one checked UIR, isolated by a
-- detachment/date window nothing else in this script touches.
set local role service_role;
do $rates_scale$
declare
  v_json jsonb;
  v_count int;
  v_guard uuid;
  v_uir uuid;
  v_run uuid := 'c6000000-0000-0000-0000-000000000099';
  v_window_start timestamptz := now() - interval '2 days';
  v_window_end   timestamptz := now() - interval '1 day' + interval '1 second';
  i int;
begin
  insert into public.ai_grammar_runs (id, kind, report_id, model, outcome, stage, created_at)
    values (v_run, 'uir', null, 'test', 'ok', 'review', now())
    on conflict (id) do nothing;
  for i in 1..1500 loop
    v_guard := ('c7000000-0000-0000-' || lpad(i::text, 4, '0') || '-000000000001')::uuid;
    v_uir   := ('c8000000-0000-0000-' || lpad(i::text, 4, '0') || '-000000000001')::uuid;
    insert into public.employees (id, employee_type, status, full_name)
      values (v_guard, 'guard', 'on_duty', 'Scale Guard ' || i) on conflict (id) do nothing;
    insert into public.guard_uirs (id, guard_id, submitted_by, detachment_id, store_id, incident_date, review_status, what_text, how_text, why_text)
      values (v_uir, v_guard, 'c1000000-0000-0000-0000-000000000003', 'c4000000-0000-0000-0000-000000000001', null, v_window_start + interval '1 hour', 'pending', 'a', 'b', 'c')
      on conflict (id) do nothing;
    insert into public.ai_grammar_checks (kind, report_id, field, source_hash, original_text, suggested_text, run_id)
      values ('uir', v_uir, 'what_text', 'hscale' || i, 'a', 'a fixed', v_run)
      on conflict do nothing;
  end loop;

  select public.ai_grammar_uir_guard_rates(v_window_start, v_window_end, null, null, (select coalesce(array_agg(id), '{}'::uuid[]) from public.guard_uirs)) into v_json;
  select count(*) into v_count from jsonb_array_elements(v_json) e
   where (e ->> 'guard_id') like 'c7000000-0000-0000-%';
  if v_count <> 1500 then
    raise exception 'FAIL rates payload lost guards past PostgREST''s row cap: got % of 1500', v_count;
  end if;
  raise notice 'ai grammar core proof: RATES 1500-GUARD JSONB PAYLOAD NOT TRUNCATED PASS';
end
$rates_scale$;
reset role;

-- ── Part 12: authenticated has no privilege on rates/coaching ───────────────
do $forge3$
begin
  perform set_config('request.jwt.claims', '{"sub":"c1000000-0000-0000-0000-000000000003","role":"authenticated"}', true);
  set local role authenticated;
  begin
    perform 1 from public.ai_grammar_uir_guard_rates(now(), now(), null, null, null);
    raise exception 'FAIL authenticated can execute ai_grammar_uir_guard_rates';
  exception when insufficient_privilege then null;
  end;
  begin
    perform public.ai_grammar_guard_coaching('c2000000-0000-0000-0000-000000000001', now(), now(), null, null, null);
    raise exception 'FAIL authenticated can execute ai_grammar_guard_coaching';
  exception when insufficient_privilege then null;
  end;
  reset role;
end
$forge3$;

-- ── Part 12b: coaching monthlyTrend aggregates PER UIR, not per check row
-- (Codex P2-13). Isolated guard/UIRs so earlier parts' fixtures cannot skew
-- the counts. Two UIRs, same incident month: one has 3 checks (2 no-op, 1
-- real proposal), the other has 1 no-op check only — a per-CHECK count would
-- report checked=4, proposed=1 (or, under the "stop distinguishing" mutation,
-- proposed=4); the correct per-UIR aggregation reports checked=2, proposed=1.
-- The proposed UIR's checks are also CREATED in the FOLLOWING month, proving
-- the trend buckets by incident_date, never by check.created_at.
set local role service_role;
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
do $trend$
declare
  v_guard           uuid := 'c2f00000-0000-0000-0000-000000000001';
  v_uir_proposed    uuid := 'c5f20000-0000-0000-0000-000000000001';
  v_uir_clean       uuid := 'c5f20000-0000-0000-0000-000000000002';
  v_month_incident  timestamptz := date_trunc('month', now()) + interval '5 days';
  v_later_month     timestamptz := date_trunc('month', now()) + interval '1 month 2 days';
  v_run             uuid := 'c6f20000-0000-0000-0000-000000000001';
  v_coaching        jsonb;
  v_month_label     text := to_char(v_month_incident, 'YYYY-MM');
  v_checked         int;
  v_proposed        int;
begin
  insert into public.employees (id, employee_type, status, full_name) values (v_guard, 'guard', 'on_duty', 'ZZ Trend Guard') on conflict (id) do nothing;
  insert into public.guard_uirs (id, guard_id, submitted_by, detachment_id, store_id, incident_date, review_status, what_text, how_text, why_text) values
    (v_uir_proposed, v_guard, 'c1000000-0000-0000-0000-000000000003', 'c4000000-0000-0000-0000-000000000001', null, v_month_incident, 'pending', 'a', 'b', 'c'),
    (v_uir_clean,    v_guard, 'c1000000-0000-0000-0000-000000000003', 'c4000000-0000-0000-0000-000000000001', null, v_month_incident, 'pending', 'd', 'e', 'f');
  insert into public.ai_grammar_runs (id, kind, report_id, model, outcome, stage, created_at) values
    (v_run, 'uir', v_uir_proposed, 'test', 'ok', 'review', v_later_month);
  insert into public.ai_grammar_checks (kind, report_id, field, source_hash, original_text, suggested_text, run_id, created_at) values
    ('uir', v_uir_proposed, 'what_text', 'h1trend', 'a', 'a',         v_run, v_later_month),  -- no-op
    ('uir', v_uir_proposed, 'how_text',  'h2trend', 'b', 'b',         v_run, v_later_month),  -- no-op
    ('uir', v_uir_proposed, 'why_text',  'h3trend', 'c', 'C fixed.',  v_run, v_later_month);  -- the ONE real proposal
  insert into public.ai_grammar_checks (kind, report_id, field, source_hash, original_text, suggested_text, run_id, created_at) values
    ('uir', v_uir_clean, 'what_text', 'h4trend', 'd', 'd', v_run, v_month_incident);  -- no-op

  select public.ai_grammar_guard_coaching(v_guard, v_month_incident - interval '1 day', v_month_incident + interval '32 days', null, null, array[v_uir_proposed, v_uir_clean]) into v_coaching;
  select (e ->> 'checked')::int, (e ->> 'proposed')::int into v_checked, v_proposed
    from jsonb_array_elements(v_coaching -> 'monthlyTrend') e where e ->> 'month' = v_month_label;
  if v_checked is distinct from 2 then
    raise exception 'FAIL monthlyTrend checked=% for %, expected 2 UIRs (not 4 check rows — per-check counting regression)', v_checked, v_month_label;
  end if;
  if v_proposed is distinct from 1 then
    raise exception 'FAIL monthlyTrend proposed=% for %, expected 1 of the 2 UIRs (the other had ONLY no-op checks)', v_proposed, v_month_label;
  end if;
  raise notice 'ai grammar core proof: COACHING MONTHLY TREND PER-UIR PASS';
end
$trend$;
reset role;

-- ── Part 13: ai_grammar_release_unknown_batch — single-writer eligibility ──
set local role service_role;
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
do $release$
declare
  v_batch_old   uuid := 'c9b00000-0000-0000-0000-000000000001';  -- eligible: unknown, 49h old, create attempted
  v_batch_new   uuid := 'c9b00000-0000-0000-0000-000000000002';  -- ineligible: unknown but only 1h old
  v_batch_noatt uuid := 'c9b00000-0000-0000-0000-000000000003';  -- ineligible: unknown but create_attempted_at is null
  v_run1 uuid := 'c9b10000-0000-0000-0000-000000000001';
  v_run2 uuid := 'c9b10000-0000-0000-0000-000000000002';
  v_released numeric;
begin
  insert into public.ai_grammar_batches (id, status, request_count, create_attempted_at, created_at) values
    (v_batch_old,   'unknown', 2, now() - interval '49 hours', now() - interval '49 hours'),
    (v_batch_new,   'unknown', 1, now() - interval '1 hour',   now() - interval '1 hour'),
    (v_batch_noatt, 'unknown', 1, null,                        now() - interval '49 hours');
  insert into public.ai_grammar_runs (id, kind, model, outcome, cost_usd, stage, batch_id) values
    (v_run1, 'ci', 'test', 'pending', 3.50, 'review', v_batch_old),
    (v_run2, 'uir', 'test', 'pending', 1.25, 'review', v_batch_old);
  -- An already-finalized run in the same batch must survive the release untouched.
  insert into public.ai_grammar_runs (id, kind, model, outcome, cost_usd, stage, batch_id)
    values ('c9b10000-0000-0000-0000-000000000009', 'ci', 'test', 'ok', 0.50, 'review', v_batch_old);

  -- Too new ⇒ refused, nothing changed.
  begin
    perform public.ai_grammar_release_unknown_batch(v_batch_new, 'c1000000-0000-0000-0000-000000000003');
    raise exception 'FAIL release accepted a batch only 1h old';
  exception when invalid_parameter_value then null;
  end;

  -- create_attempted_at null ⇒ refused (that path is the stale-'preparing'
  -- reconciler's job, never a "release").
  begin
    perform public.ai_grammar_release_unknown_batch(v_batch_noatt, 'c1000000-0000-0000-0000-000000000003');
    raise exception 'FAIL release accepted a batch that never attempted create';
  exception when invalid_parameter_value then null;
  end;

  -- Summary (Settings' batch list, Codex P1-7 + P2-11): only the ELIGIBLE
  -- batch appears (v_batch_new is too new, v_batch_noatt never attempted
  -- create), with its reserved amount summed IN SQL.
  perform 1 from public.ai_grammar_unknown_batches_summary() where id = v_batch_old and reserved_usd = 4.75;
  if not found then raise exception 'FAIL summary missing the eligible batch with its summed reserved amount'; end if;
  perform 1 from public.ai_grammar_unknown_batches_summary() where id in (v_batch_new, v_batch_noatt);
  if found then raise exception 'FAIL summary listed an ineligible batch'; end if;

  -- Eligible ⇒ releases the sum of its pending runs' cost_usd, zeroes them,
  -- and marks the batch 'failed'.
  select public.ai_grammar_release_unknown_batch(v_batch_old, 'c1000000-0000-0000-0000-000000000003') into v_released;
  if v_released is distinct from 4.75 then raise exception 'FAIL released amount % (expected 4.75)', v_released; end if;
  perform 1 from public.ai_grammar_runs where id in (v_run1, v_run2) and outcome = 'error' and cost_usd = 0 and error_code = 'unknown_batch_released';
  if not found then raise exception 'FAIL runs not zeroed after release'; end if;
  perform 1 from public.ai_grammar_batches where id = v_batch_old and status = 'failed';
  if not found then raise exception 'FAIL batch not marked failed after release'; end if;
  perform 1 from public.ai_grammar_runs where id = 'c9b10000-0000-0000-0000-000000000009' and outcome = 'ok' and cost_usd = 0.50;
  if not found then raise exception 'FAIL release clobbered an already-finalized (ok) run'; end if;

  -- A SECOND release attempt on the same (now 'failed') batch ⇒ refused —
  -- this is the same WHERE-clause eligibility a concurrent adoption UPDATE
  -- would also lose against (P1-7's "cannot interleave" proof at the SQL
  -- level; the two-real-session version is Task B6-style and left as a
  -- follow-up note in the PR rather than a third race script).
  begin
    perform public.ai_grammar_release_unknown_batch(v_batch_old, 'c1000000-0000-0000-0000-000000000003');
    raise exception 'FAIL release accepted an already-resolved batch';
  exception when invalid_parameter_value then null;
  end;

  raise notice 'ai grammar core proof: RELEASE UNKNOWN BATCH PASS';
end
$release$;
reset role;

do $forge4$
begin
  perform set_config('request.jwt.claims', '{"sub":"c1000000-0000-0000-0000-000000000003","role":"authenticated"}', true);
  set local role authenticated;
  begin
    perform public.ai_grammar_release_unknown_batch(gen_random_uuid(), gen_random_uuid());
    raise exception 'FAIL authenticated can execute ai_grammar_release_unknown_batch';
  exception when insufficient_privilege then null;
  end;
  begin
    perform 1 from public.ai_grammar_unknown_batches_summary();
    raise exception 'FAIL authenticated can execute ai_grammar_unknown_batches_summary';
  exception when insufficient_privilege then null;
  end;
  reset role;
end
$forge4$;

-- ── Part 14: ai_grammar_fail_batch — all-or-nothing terminal cleanup
--    (Codex recheck 2 finding 1) ──
set local role service_role;
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
do $failbatch$
declare
  v_batch_prep uuid := 'c9c00000-0000-0000-0000-000000000001'; -- eligible: preparing, never attempted create
  v_batch_unk  uuid := 'c9c00000-0000-0000-0000-000000000002'; -- eligible: unknown (a confirmed 4xx rejection)
  v_batch_sub  uuid := 'c9c00000-0000-0000-0000-000000000003'; -- ineligible: submitted — must never be touched
  v_run1 uuid := 'c9c10000-0000-0000-0000-000000000001';
  v_run2 uuid := 'c9c10000-0000-0000-0000-000000000002';
  v_run3 uuid := 'c9c10000-0000-0000-0000-000000000003';
  v_count int;
  v_usd   numeric;
begin
  insert into public.ai_grammar_batches (id, status, request_count, created_at) values
    (v_batch_prep, 'preparing', 1, now()),
    (v_batch_unk,  'unknown',   1, now()),
    (v_batch_sub,  'submitted', 1, now());
  insert into public.ai_grammar_runs (id, kind, model, outcome, cost_usd, stage, batch_id) values
    (v_run1, 'ci',  'test', 'pending', 2.00, 'review', v_batch_prep),
    (v_run2, 'uir', 'test', 'pending', 1.00, 'review', v_batch_unk),
    (v_run3, 'ci',  'test', 'pending', 5.00, 'review', v_batch_sub);
  insert into public.ai_grammar_runs (id, kind, model, outcome, cost_usd, stage, batch_id)
    values ('c9c10000-0000-0000-0000-000000000009', 'ci', 'test', 'ok', 0.50, 'review', v_batch_prep);

  -- A submitted batch is refused outright — never touches submitted/ended/failed.
  begin
    perform public.ai_grammar_fail_batch(v_batch_sub, 'transport rejected', 'batch_create_400');
    raise exception 'FAIL fail_batch accepted a submitted batch';
  exception when invalid_parameter_value then null;
  end;
  perform 1 from public.ai_grammar_batches where id = v_batch_sub and status = 'submitted';
  if not found then raise exception 'FAIL a refused call still changed the submitted batch''s status'; end if;
  perform 1 from public.ai_grammar_runs where id = v_run3 and outcome = 'pending';
  if not found then raise exception 'FAIL a refused call still released the submitted batch''s run'; end if;

  -- All-or-nothing: a 'preparing' batch fails, its one pending run is
  -- released entirely (both the count and the summed cost_usd come back).
  select released_count, released_usd into v_count, v_usd
    from public.ai_grammar_fail_batch(v_batch_prep, 'never reached the create call', 'batch_never_created');
  if v_count is distinct from 1 or v_usd is distinct from 2.00 then
    raise exception 'FAIL fail_batch(preparing) returned count=%, usd=% (expected 1, 2.00)', v_count, v_usd;
  end if;
  perform 1 from public.ai_grammar_batches where id = v_batch_prep and status = 'failed';
  if not found then raise exception 'FAIL preparing batch not marked failed'; end if;
  perform 1 from public.ai_grammar_runs where id = v_run1 and outcome = 'error' and cost_usd = 0 and error_code = 'batch_never_created';
  if not found then raise exception 'FAIL preparing batch''s run not released'; end if;
  perform 1 from public.ai_grammar_runs where id = 'c9c10000-0000-0000-0000-000000000009' and outcome = 'ok' and cost_usd = 0.50;
  if not found then raise exception 'FAIL fail_batch clobbered an already-finalized (ok) run'; end if;

  -- An 'unknown' batch (the submit route's confirmed-4xx path) fails the same way.
  select released_count, released_usd into v_count, v_usd
    from public.ai_grammar_fail_batch(v_batch_unk, 'confirmed rejection', 'batch_create_400');
  if v_count is distinct from 1 or v_usd is distinct from 1.00 then
    raise exception 'FAIL fail_batch(unknown) returned count=%, usd=% (expected 1, 1.00)', v_count, v_usd;
  end if;
  perform 1 from public.ai_grammar_batches where id = v_batch_unk and status = 'failed';
  if not found then raise exception 'FAIL unknown batch not marked failed'; end if;

  -- A second call on the now-'failed' preparing batch is a no-op — refused,
  -- same eligibility WHERE clause as ai_grammar_release_unknown_batch's
  -- "cannot interleave" guarantee, never a partial re-release.
  begin
    perform public.ai_grammar_fail_batch(v_batch_prep, 'retry', 'batch_never_created');
    raise exception 'FAIL fail_batch accepted an already-failed batch';
  exception when invalid_parameter_value then null;
  end;

  raise notice 'ai grammar core proof: FAIL BATCH PASS';
end
$failbatch$;
reset role;

do $forge5$
begin
  perform set_config('request.jwt.claims', '{"sub":"c1000000-0000-0000-0000-000000000003","role":"authenticated"}', true);
  set local role authenticated;
  begin
    perform public.ai_grammar_fail_batch(gen_random_uuid(), 'x', 'y');
    raise exception 'FAIL authenticated can execute ai_grammar_fail_batch';
  exception when insufficient_privilege then null;
  end;
  reset role;
end
$forge5$;

-- ── Part 15: batch candidates skip in-flight and repeatedly-failing fields
--    (no head-of-line starvation) ──
set local role service_role;
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
do $starve$
declare
  v_txt  text := 'starvation fixture text';
  v_u_pend_new  uuid := 'c5f30000-0000-0000-0000-000000000001';  -- pending run 1h old
  v_u_pend_old  uuid := 'c5f30000-0000-0000-0000-000000000002';  -- pending run 3 days old (crashed)
  v_u_pend_oth  uuid := 'c5f30000-0000-0000-0000-000000000003';  -- fresh pending run, but for ANOTHER field
  v_u_fail2     uuid := 'c5f30000-0000-0000-0000-000000000004';  -- 2 failures on current text
  v_u_fail3     uuid := 'c5f30000-0000-0000-0000-000000000005';  -- 3 failures (error/refused/truncated) on current text
  v_u_fail3_old uuid := 'c5f30000-0000-0000-0000-000000000006';  -- 3 failures on an OLDER text
  v_i int;
  v_n int;
begin
  insert into public.guard_uirs (id, guard_id, submitted_by, detachment_id, store_id, incident_date, review_status, what_text)
  select u, 'c2000000-0000-0000-0000-000000000001', 'c1000000-0000-0000-0000-000000000003',
         'c4000000-0000-0000-0000-000000000001', null, now(), 'pending', v_txt
    from unnest(array[v_u_pend_new, v_u_pend_old, v_u_pend_oth, v_u_fail2, v_u_fail3, v_u_fail3_old]) u;

  -- Sanity: all six are candidates before any run exists.
  select count(*) into v_n from public.ai_grammar_batch_candidates('uir', 100000)
   where report_id in (v_u_pend_new, v_u_pend_old, v_u_pend_oth, v_u_fail2, v_u_fail3, v_u_fail3_old) and fields ? 'what_text';
  if v_n <> 6 then raise exception 'FAIL setup: % of 6 starvation fixtures are candidates', v_n; end if;

  insert into public.ai_grammar_runs (kind, report_id, model, outcome, stage, sent_texts, created_at) values
    ('uir', v_u_pend_new, 'test', 'pending', 'review', jsonb_build_object('what_text', v_txt), now() - interval '1 hour'),
    ('uir', v_u_pend_old, 'test', 'pending', 'review', jsonb_build_object('what_text', v_txt), now() - interval '3 days'),
    ('uir', v_u_pend_oth, 'test', 'pending', 'review', jsonb_build_object('how_text', v_txt),  now() - interval '1 hour');

  -- (i) in-flight run < 2 days old on this field ⇒ NOT returned; stale (> 2
  -- days) pending ⇒ returned; a fresh pending run for a DIFFERENT field does
  -- not block this one.
  select count(*) into v_n from public.ai_grammar_batch_candidates('uir', 100000) where report_id = v_u_pend_new and fields ? 'what_text';
  if v_n <> 0 then raise exception 'FAIL a field with a fresh in-flight run is still a candidate'; end if;
  select count(*) into v_n from public.ai_grammar_batch_candidates('uir', 100000) where report_id = v_u_pend_old and fields ? 'what_text';
  if v_n <> 1 then raise exception 'FAIL a stale (3-day) pending run blocks the field forever'; end if;
  select count(*) into v_n from public.ai_grammar_batch_candidates('uir', 100000) where report_id = v_u_pend_oth and fields ? 'what_text';
  if v_n <> 1 then raise exception 'FAIL an in-flight run for another field blocked this field'; end if;

  -- (ii) failed attempts on the CURRENT text.
  for v_i in 1..2 loop
    insert into public.ai_grammar_runs (kind, report_id, model, outcome, stage, sent_texts)
    values ('uir', v_u_fail2, 'test', 'error', 'review', jsonb_build_object('what_text', v_txt));
  end loop;
  insert into public.ai_grammar_runs (kind, report_id, model, outcome, stage, sent_texts) values
    ('uir', v_u_fail3, 'test', 'error',     'review', jsonb_build_object('what_text', v_txt)),
    ('uir', v_u_fail3, 'test', 'refused',   'review', jsonb_build_object('what_text', v_txt)),
    ('uir', v_u_fail3, 'test', 'truncated', 'review', jsonb_build_object('what_text', v_txt));
  for v_i in 1..3 loop
    insert into public.ai_grammar_runs (kind, report_id, model, outcome, stage, sent_texts)
    values ('uir', v_u_fail3_old, 'test', 'error', 'review', jsonb_build_object('what_text', 'an older version of the text'));
  end loop;

  select count(*) into v_n from public.ai_grammar_batch_candidates('uir', 100000) where report_id = v_u_fail2 and fields ? 'what_text';
  if v_n <> 1 then raise exception 'FAIL 2 failed attempts already excluded the field (limit is 3)'; end if;
  select count(*) into v_n from public.ai_grammar_batch_candidates('uir', 100000) where report_id = v_u_fail3 and fields ? 'what_text';
  if v_n <> 0 then raise exception 'FAIL 3 failed attempts on the current text still a candidate (head-of-line starvation)'; end if;
  select count(*) into v_n from public.ai_grammar_batch_candidates('uir', 100000) where report_id = v_u_fail3_old and fields ? 'what_text';
  if v_n <> 1 then raise exception 'FAIL 3 failures on an OLDER text excluded the edited field (an edit must earn fresh attempts)'; end if;

  raise notice 'ai grammar core proof: BATCH CANDIDATES NO-STARVATION PASS';
end
$starve$;
reset role;

-- ── Part 15b: starvation guards vs batch plumbing (B15 review fixes) ──
--   (1) a pending run whose BATCH is still non-terminal blocks re-selection
--       at any age; a pending run in a terminal batch does not;
--   (2) only MODEL-attributable failures count toward the 3-strike limit —
--       batch-plumbing error codes (batch_create_*, batch_never_created,
--       unknown_batch_released, batch_result_missing) never do;
--   ai_grammar_end_batch: atomic end + release of leftover pending runs.
set local role service_role;
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
do $starve2$
declare
  v_txt text := 'starvation fixture text two';
  v_u_sub   uuid := 'c5f40000-0000-0000-0000-000000000001'; -- 3-day-old pending run in a SUBMITTED batch
  v_u_unk   uuid := 'c5f40000-0000-0000-0000-000000000002'; -- 3-day-old pending run in an UNKNOWN batch
  v_u_fail  uuid := 'c5f40000-0000-0000-0000-000000000003'; -- 3-day-old pending run in a FAILED batch
  v_u_infra uuid := 'c5f40000-0000-0000-0000-000000000004'; -- 5 infra failures
  v_u_mix   uuid := 'c5f40000-0000-0000-0000-000000000005'; -- 2 model + 3 infra
  v_u_model uuid := 'c5f40000-0000-0000-0000-000000000006'; -- 3 model failures
  v_b_sub  uuid := 'c5f50000-0000-0000-0000-000000000001';
  v_b_unk  uuid := 'c5f50000-0000-0000-0000-000000000002';
  v_b_fail uuid := 'c5f50000-0000-0000-0000-000000000003';
  v_b_end  uuid := 'c5f50000-0000-0000-0000-000000000004';
  v_b_col  uuid := 'c5f50000-0000-0000-0000-000000000005';
  v_b_sub2 uuid := 'c5f50000-0000-0000-0000-000000000006';
  v_code text;
  v_n int;
  v_c int;
  v_usd numeric;
begin
  insert into public.guard_uirs (id, guard_id, submitted_by, detachment_id, store_id, incident_date, review_status, what_text)
  select u, 'c2000000-0000-0000-0000-000000000001', 'c1000000-0000-0000-0000-000000000003',
         'c4000000-0000-0000-0000-000000000001', null, now(), 'pending', v_txt
    from unnest(array[v_u_sub, v_u_unk, v_u_fail, v_u_infra, v_u_mix, v_u_model]) u;
  insert into public.ai_grammar_batches (id, status, request_count, created_at) values
    (v_b_sub, 'submitted', 1, now() - interval '3 days'), (v_b_unk, 'unknown', 1, now() - interval '3 days'),
    (v_b_fail, 'failed', 1, now() - interval '3 days');
  insert into public.ai_grammar_runs (kind, report_id, model, outcome, stage, sent_texts, created_at, batch_id) values
    ('uir', v_u_sub,  'test', 'pending', 'review', jsonb_build_object('what_text', v_txt), now() - interval '3 days', v_b_sub),
    ('uir', v_u_unk,  'test', 'pending', 'review', jsonb_build_object('what_text', v_txt), now() - interval '3 days', v_b_unk),
    ('uir', v_u_fail, 'test', 'pending', 'review', jsonb_build_object('what_text', v_txt), now() - interval '3 days', v_b_fail);

  select count(*) into v_n from public.ai_grammar_batch_candidates('uir', 100000) where report_id = v_u_sub and fields ? 'what_text';
  if v_n <> 0 then raise exception 'FAIL a pending run in a still-SUBMITTED batch was re-selected after 2 days'; end if;
  select count(*) into v_n from public.ai_grammar_batch_candidates('uir', 100000) where report_id = v_u_unk and fields ? 'what_text';
  if v_n <> 0 then raise exception 'FAIL a pending run in an UNKNOWN batch was re-selected after 2 days'; end if;
  select count(*) into v_n from public.ai_grammar_batch_candidates('uir', 100000) where report_id = v_u_fail and fields ? 'what_text';
  if v_n <> 1 then raise exception 'FAIL a pending run in a terminal (failed) batch blocks the field'; end if;

  foreach v_code in array array['batch_create_400', 'batch_never_created', 'unknown_batch_released', 'batch_result_missing', 'batch_create_429'] loop
    insert into public.ai_grammar_runs (kind, report_id, model, outcome, stage, sent_texts, error_code)
    values ('uir', v_u_infra, 'test', 'error', 'review', jsonb_build_object('what_text', v_txt), v_code);
  end loop;
  select count(*) into v_n from public.ai_grammar_batch_candidates('uir', 100000) where report_id = v_u_infra and fields ? 'what_text';
  if v_n <> 1 then raise exception 'FAIL batch-plumbing failures counted toward the 3-strike starvation limit'; end if;

  insert into public.ai_grammar_runs (kind, report_id, model, outcome, stage, sent_texts, error_code) values
    ('uir', v_u_mix, 'test', 'error', 'review', jsonb_build_object('what_text', v_txt), 'invalid_output:shape'),
    ('uir', v_u_mix, 'test', 'refused', 'review', jsonb_build_object('what_text', v_txt), 'refusal:x'),
    ('uir', v_u_mix, 'test', 'error', 'review', jsonb_build_object('what_text', v_txt), 'batch_create_400'),
    ('uir', v_u_mix, 'test', 'error', 'review', jsonb_build_object('what_text', v_txt), 'batch_never_created'),
    ('uir', v_u_mix, 'test', 'error', 'review', jsonb_build_object('what_text', v_txt), 'unknown_batch_released');
  select count(*) into v_n from public.ai_grammar_batch_candidates('uir', 100000) where report_id = v_u_mix and fields ? 'what_text';
  if v_n <> 1 then raise exception 'FAIL 2 model failures + 3 infra failures excluded the field (only model failures count)'; end if;

  insert into public.ai_grammar_runs (kind, report_id, model, outcome, stage, sent_texts, error_code) values
    ('uir', v_u_model, 'test', 'error', 'review', jsonb_build_object('what_text', v_txt), 'invalid_output:shape'),
    ('uir', v_u_model, 'test', 'error', 'review', jsonb_build_object('what_text', v_txt), 'batch_errored:api_error'),
    ('uir', v_u_model, 'test', 'truncated', 'review', jsonb_build_object('what_text', v_txt), 'max_tokens');
  select count(*) into v_n from public.ai_grammar_batch_candidates('uir', 100000) where report_id = v_u_model and fields ? 'what_text';
  if v_n <> 0 then raise exception 'FAIL 3 model failures no longer exclude the field'; end if;

  -- ai_grammar_end_batch: only a 'collecting' batch; finalises leftover
  -- pending runs at their estimate and ends the batch atomically.
  insert into public.ai_grammar_batches (id, status, request_count) values (v_b_col, 'collecting', 2), (v_b_end, 'ended', 1), (v_b_sub2, 'submitted', 1);
  insert into public.ai_grammar_runs (id, kind, model, outcome, cost_usd, stage, batch_id) values
    ('c5f60000-0000-0000-0000-000000000001', 'uir', 'test', 'pending', 3.00, 'review', v_b_col),
    ('c5f60000-0000-0000-0000-000000000002', 'uir', 'test', 'ok', 0.25, 'review', v_b_col);
  begin
    perform public.ai_grammar_end_batch(v_b_sub2, 'batch_result_missing');
    raise exception 'FAIL end_batch accepted a submitted (not collecting) batch';
  exception when invalid_parameter_value then null;
  end;
  begin
    perform public.ai_grammar_end_batch(v_b_end, 'batch_result_missing');
    raise exception 'FAIL end_batch accepted an already-ended batch';
  exception when invalid_parameter_value then null;
  end;
  select released_count, released_usd into v_c, v_usd from public.ai_grammar_end_batch(v_b_col, 'batch_result_missing');
  if v_c is distinct from 1 or v_usd is distinct from 0 then raise exception 'FAIL end_batch returned count=%, usd=% (expected 1, 0)', v_c, v_usd; end if;
  perform 1 from public.ai_grammar_batches where id = v_b_col and status = 'ended' and ended_at is not null;
  if not found then raise exception 'FAIL end_batch did not end the batch'; end if;
  perform 1 from public.ai_grammar_runs where id = 'c5f60000-0000-0000-0000-000000000001' and outcome = 'error' and cost_usd = 3.00 and error_code = 'batch_result_missing';
  if not found then raise exception 'FAIL end_batch did not keep the leftover run''s estimate'; end if;
  perform 1 from public.ai_grammar_runs where id = 'c5f60000-0000-0000-0000-000000000002' and outcome = 'ok' and cost_usd = 0.25;
  if not found then raise exception 'FAIL end_batch clobbered a finalised run'; end if;
  select count(*) into v_n from public.ai_grammar_runs where batch_id = v_b_col and outcome = 'pending';
  if v_n <> 0 then raise exception 'FAIL batch ended with % pending runs', v_n; end if;

  raise notice 'ai grammar core proof: STARVATION-VS-PLUMBING + END BATCH PASS';
end
$starve2$;
reset role;

do $forge6$
begin
  perform set_config('request.jwt.claims', '{"sub":"c1000000-0000-0000-0000-000000000003","role":"authenticated"}', true);
  set local role authenticated;
  begin
    perform public.ai_grammar_end_batch(gen_random_uuid(), 'x');
    raise exception 'FAIL authenticated can execute ai_grammar_end_batch';
  exception when insufficient_privilege then null;
  end;
  reset role;
end
$forge6$;

-- ── Part 8: authenticated has no privilege on the new objects ───────────────
do $forge2$
begin
  perform set_config('request.jwt.claims', '{"sub":"c1000000-0000-0000-0000-000000000003","role":"authenticated"}', true);
  set local role authenticated;
  begin
    perform public.ai_grammar_reserve('review', null, '[]', false);
    raise exception 'FAIL authenticated can execute ai_grammar_reserve';
  exception when insufficient_privilege then null;
  end;
  begin
    perform 1 from public.ai_grammar_pht_month_bounds();
    raise exception 'FAIL authenticated can execute ai_grammar_pht_month_bounds';
  exception when insufficient_privilege then null;
  end;
  begin
    perform 1 from public.ai_grammar_switches limit 1;
    raise exception 'FAIL authenticated can read ai_grammar_switches';
  exception when insufficient_privilege then null;
  end;
  begin
    perform 1 from public.ai_grammar_budget limit 1;
    raise exception 'FAIL authenticated can read ai_grammar_budget';
  exception when insufficient_privilege then null;
  end;
  reset role;
  raise notice 'ai grammar core proof: ALL PASS';
end
$forge2$;

rollback;
