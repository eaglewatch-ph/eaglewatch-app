-- scripts/test_ai_grammar_filing.sql
--
-- Proves this PR's database half (spec §17.5, §17.7 2c bullets), on the LOCAL
-- stack only, in one session (everything rolls back):
--   * ai_grammar_runs / ai_grammar_checks accept all five kinds and their
--     per-kind fields; a foreign field for a kind is refused;
--   * ai_grammar_switches accepts the five filing keys, seeded 'off';
--   * All fixture runs/checks start UNBOUND (report_id/report_ref null,
--     filing_token set) — the exact shape Task C3's insertChecks produces —
--     never pre-linked to a report (Codex P1-1: the earlier draft of this
--     proof inserted already-linked checks and so could not prove binding).
--   * ai_grammar_record_filing, executed AS service_role:
--       - first call for a token BINDS the actor's unbound runs and checks
--         (report_id for ci/uir, report_ref for ias/inspection/dar) and
--         records decisions in the same transaction (the P1-1 fix itself);
--         a foreign-actor's run/check is left unbound, same as it is dropped
--         from decisions;
--       - a check/run inserted for the SAME token AFTER it is already bound
--         (a late model result) is NEVER retroactively bound by a later
--         replay call;
--       - same token + same target replayed ⇒ no second decision row, no
--         second history row (idempotent no-op, returns the stored receipt);
--       - same token + a DIFFERENT target ⇒ raises (rebind refused);
--       - a checkId whose run's requested_by is a DIFFERENT actor ⇒ dropped,
--         not recorded, reported back;
--       - choice derivation: saved = suggestion ⇒ use; saved = original ⇒
--         keep; saved = neither ⇒ edit; saved = null/missing ⇒ superseded;
--       - CI/UIR history: rev unchanged + column still equals saved text ⇒
--         history row written, ai_stage = 'filing'; rev moved on ⇒ no history
--         row, decision.history_written = false (interleaved-save case);
--       - a UIR resubmit's manual history row (written by the save's own
--         UPDATE, same rev) plus the recorder's ai_edited row: the ai_* row
--         has the higher id and is the "latest" by id ordering;
--       - a 'keep' decision (saved = original) leaves the check's source_hash
--         equal to the current column text, so ai_grammar_field_state reports
--         it pending with writer_kept = true (asserted via a real call to
--         ai_grammar_field_state, not inferred from the decisions table);
--       - a report_ref kind (dar) round-trips end to end, including a DS
--         row_key composing the saved-text lookup key as field:rowKey.
--   * ias/inspection/dar rows satisfy the widened kind/field CHECK; a
--     foreign (ci/uir-only) field for ias is refused.
--   * anon/authenticated hold no GRANT on the two new tables (an explicit
--     IF … RAISE, not `select 1/0`, which a planner can constant-fold) AND
--     cannot actually CALL ai_grammar_record_filing — tested by executing it
--     as each role and asserting insufficient_privilege (42501), not just by
--     reading pg_proc/information_schema.
--
-- HOW TO RUN (local stack only; everything rolls back):
--   docker exec -i supabase_db_e2e-ci psql -U postgres -d postgres -v ON_ERROR_STOP=1 \
--     -f - < scripts/test_ai_grammar_filing.sql
-- Expected output ends with three NOTICEs and no ERROR — see Step 8.

\set ON_ERROR_STOP on
begin;

set local session_replication_role = replica;
insert into auth.users (id, email) values
  ('d1000000-0000-0000-0000-000000000001', 'zz-agf-writer@example.test'),   -- SA who files the CI
  ('d1000000-0000-0000-0000-000000000002', 'zz-agf-other@example.test');    -- a different actor
insert into public.profiles (id, email, full_name, roles, status) values
  ('d1000000-0000-0000-0000-000000000001', 'zz-agf-writer@example.test', 'ZZ AGF Writer', array['sa']::text[], 'active'),
  ('d1000000-0000-0000-0000-000000000002', 'zz-agf-other@example.test', 'ZZ AGF Other', array['sa']::text[], 'active')
on conflict (id) do update set roles = excluded.roles, status = excluded.status;
insert into public.employees (id, employee_type, status, full_name, user_id) values
  ('d2000000-0000-0000-0000-000000000001', 'sa', 'on_duty', 'ZZ AGF Writer SA', 'd1000000-0000-0000-0000-000000000001');
insert into public.clients (id, name) values ('d3000000-0000-0000-0000-000000000001', 'ZZ AGF Client');
insert into public.detachments (id, name, area, city, client_id)
values ('d4000000-0000-0000-0000-000000000001', 'ZZ AGF Det', 'NCR', 'Test', 'd3000000-0000-0000-0000-000000000001');
insert into public.sa_critical_incidents (id, sa_id, submitted_by, assigned_to, detachment_id, risk_category,
  incident_date, status, what_text)
values ('d5000000-0000-0000-0000-000000000001', 'd2000000-0000-0000-0000-000000000001',
  'd1000000-0000-0000-0000-000000000001', 'd1000000-0000-0000-0000-000000000001',
  'd4000000-0000-0000-0000-000000000001', 'red', now(), 'unresolved', 'guard seen asleep');
insert into public.guard_uirs (id, guard_id, submitted_by, incident_date, risk_category, uir_ref, narrative_rev, why_text)
values ('d7000000-0000-0000-0000-000000000001', 'd2000000-0000-0000-0000-000000000001',
  'd1000000-0000-0000-0000-000000000001', now(), 'blue', 'ZZ-AGF-UIR-1', 0, 'kasi umulan');
set local session_replication_role = origin;

set local role service_role;
select set_config('request.jwt.claims', '{"role":"service_role"}', true);

do $proof$
declare
  v_ci      uuid := 'd5000000-0000-0000-0000-000000000001';
  v_uir     uuid := 'd7000000-0000-0000-0000-000000000001';
  v_writer  uuid := 'd1000000-0000-0000-0000-000000000001';
  v_other   uuid := 'd1000000-0000-0000-0000-000000000002';
  v_run     uuid; v_run1 uuid; v_ias_run uuid; v_insp_run uuid; v_dar_run uuid;
  v_chk_use uuid; v_chk_keep uuid; v_chk_edit uuid; v_chk_none uuid; v_chk_foreign uuid;
  v_chk_late uuid; v_chk_uir uuid; v_dar_check uuid; v_chk_use_mismatch uuid;
  v_tok1    uuid := 'd6000000-0000-0000-0000-000000000001';
  v_tok_uir uuid := 'd6000000-0000-0000-0000-000000000009';
  v_tok_dar uuid := 'd6000000-0000-0000-0000-000000000010';
  v_result  jsonb; v_n int; v_rev bigint; v_choice text; v_hw boolean;
  v_writer_kept boolean; v_rejected boolean; v_manual_hist_id bigint; v_ai_hist_id bigint;
begin
  -- Fixture run + five checks: one per derivation outcome, plus one whose
  -- run belongs to a DIFFERENT actor (ownership test). Created UNBOUND
  -- (report_id null) the way Task C3's insertChecks creates a filing run/
  -- check — this is the fixture shape Codex's P1-1 finding said the proof
  -- was missing ("the proof masks this by inserting already-linked checks").
  insert into public.ai_grammar_runs (id, kind, stage, report_id, model, outcome, requested_by, filing_token)
  values (gen_random_uuid(), 'ci', 'filing', null, 'test', 'ok', v_writer, v_tok1)
  returning id into v_run1;

  insert into public.ai_grammar_checks (id, kind, report_id, field, filing_token, source_hash, original_text, suggested_text, run_id)
  values
    (gen_random_uuid(), 'ci', null, 'what_text', v_tok1, 'h1', 'guard seen asleep', 'The guard was seen sleeping.', v_run1)
  returning id into v_chk_use;
  insert into public.ai_grammar_checks (id, kind, report_id, field, filing_token, source_hash, original_text, suggested_text, run_id)
  values (gen_random_uuid(), 'ci', null, 'how_text', v_tok1, 'h2', 'nag roving', 'While doing rounds.', v_run1)
  returning id into v_chk_keep;
  insert into public.ai_grammar_checks (id, kind, report_id, field, filing_token, source_hash, original_text, suggested_text, run_id)
  values (gen_random_uuid(), 'ci', null, 'why_text', v_tok1, 'h3', 'kasi umulan', 'Because it was raining.', v_run1)
  returning id into v_chk_edit;
  insert into public.ai_grammar_checks (id, kind, report_id, field, filing_token, source_hash, original_text, suggested_text, run_id)
  values (gen_random_uuid(), 'ci', null, 'where_text', v_tok1, 'h4', 'sa loob', 'Inside the store.', v_run1)
  returning id into v_chk_none;
  -- P2-6 fixture: saved text will equal the SUGGESTION, but the decision's
  -- claimed finalText will be something else — must NOT derive 'use'.
  insert into public.ai_grammar_checks (id, kind, report_id, field, filing_token, source_hash, original_text, suggested_text, run_id)
  values (gen_random_uuid(), 'ci', null, 'investigation_result', v_tok1, 'h10', 'orig inv', 'Suggested investigation text.', v_run1)
  returning id into v_chk_use_mismatch;

  insert into public.ai_grammar_runs (id, kind, stage, report_id, model, outcome, requested_by, filing_token)
  values (gen_random_uuid(), 'ci', 'filing', null, 'test', 'ok', v_other, v_tok1)
  returning id into v_run;
  insert into public.ai_grammar_checks (id, kind, report_id, field, filing_token, source_hash, original_text, suggested_text, run_id)
  values (gen_random_uuid(), 'ci', null, 'why_text', v_tok1, 'h5', 'other field', 'Other suggestion.', v_run)
  returning id into v_chk_foreign;

  -- 1. First call: use / keep / edit / a dropped foreign check / a key with
  --    no saved value (superseded).
  select public.ai_grammar_record_filing(
    'ci', 'critical-incident', v_writer, v_tok1,
    jsonb_build_object('reportId', v_ci, 'narrativeRev', 0),
    jsonb_build_object(
      'what_text', 'The guard was seen sleeping.',   -- = suggestion ⇒ use
      'how_text',  'nag roving',                     -- = original   ⇒ keep
      'why_text',  'Kasi umuulan nang malakas.',      -- ≠ both       ⇒ edit
      -- where_text intentionally omitted ⇒ superseded for v_chk_none
      'investigation_result', 'Suggested investigation text.'  -- = suggestion, but claim below disagrees ⇒ superseded (P2-6)
    ),
    jsonb_build_array(
      jsonb_build_object('checkId', v_chk_use,  'finalText', 'The guard was seen sleeping.'),
      jsonb_build_object('checkId', v_chk_keep, 'finalText', 'nag roving'),
      jsonb_build_object('checkId', v_chk_edit, 'finalText', 'Kasi umuulan nang malakas.'),
      jsonb_build_object('checkId', v_chk_none, 'finalText', null),
      jsonb_build_object('checkId', v_chk_foreign, 'finalText', 'Other suggestion.'),
      jsonb_build_object('checkId', v_chk_use_mismatch, 'finalText', 'A completely different edit the writer typed.')
    )
  ) into v_result;

  select choice into v_choice from public.ai_grammar_filing_decisions where check_id = v_chk_use;
  if v_choice is distinct from 'use' then raise exception 'FAIL use derivation: %', v_choice; end if;
  select choice into v_choice from public.ai_grammar_filing_decisions where check_id = v_chk_keep;
  if v_choice is distinct from 'keep' then raise exception 'FAIL keep derivation: %', v_choice; end if;
  select choice into v_choice from public.ai_grammar_filing_decisions where check_id = v_chk_edit;
  if v_choice is distinct from 'edit' then raise exception 'FAIL edit derivation: %', v_choice; end if;
  select choice into v_choice from public.ai_grammar_filing_decisions where check_id = v_chk_none;
  if v_choice is distinct from 'superseded' then raise exception 'FAIL superseded derivation: %', v_choice; end if;
  select count(*) into v_n from public.ai_grammar_filing_decisions where check_id = v_chk_foreign;
  if v_n <> 0 then raise exception 'FAIL foreign-actor check was recorded'; end if;
  -- P2-6: saved text equals the suggestion, but the writer's approved claim
  -- was something else entirely — must be 'superseded', never 'use'.
  select choice into v_choice from public.ai_grammar_filing_decisions where check_id = v_chk_use_mismatch;
  if v_choice is distinct from 'superseded' then
    raise exception 'FAIL use requires claim match: saved=suggestion but claim differs should be superseded, got %', v_choice;
  end if;

  -- P1-1: the run and its owned checks are now BOUND to the real report —
  -- this is the fix itself, not just the decision derivation. Before this
  -- fix the recorder never touched ai_grammar_runs/ai_grammar_checks, so
  -- report_id stayed null forever and the checks were invisible to the
  -- apply RPC and to ai_grammar_field_state.
  if (select report_id from public.ai_grammar_runs where id = v_run1) is distinct from v_ci then
    raise exception 'FAIL run was not bound to report_id after record_filing';
  end if;
  if (select report_id from public.ai_grammar_checks where id = v_chk_use) is distinct from v_ci
     or (select report_id from public.ai_grammar_checks where id = v_chk_keep) is distinct from v_ci
     or (select report_id from public.ai_grammar_checks where id = v_chk_edit) is distinct from v_ci
     or (select report_id from public.ai_grammar_checks where id = v_chk_none) is distinct from v_ci then
    raise exception 'FAIL an owned check was not bound to report_id after record_filing';
  end if;
  -- The foreign-actor check's run belongs to v_other, so binding (which is
  -- scoped to requested_by = p_actor) must leave it unbound, same as it was
  -- dropped from the decisions loop.
  if (select report_id from public.ai_grammar_checks where id = v_chk_foreign) is not null then
    raise exception 'FAIL foreign-actor check was bound to report_id';
  end if;

  -- writer_kept surfaces through ai_grammar_field_state (spec §17.5.4): the
  -- 'keep' check above (how_text, source_hash 'h2') must now be pending with
  -- writer_kept = true. Mutation to verify not vacuous: change Task C1 Step
  -- 6's `exists (… d.choice = 'keep')` to `false` and re-run this proof —
  -- this exact assertion must FAIL.
  select writer_kept, rejected into v_writer_kept, v_rejected from public.ai_grammar_field_state(
    'ci', jsonb_build_array(jsonb_build_object('report_id', v_ci, 'field', 'how_text', 'hash', 'h2'))
  );
  if v_writer_kept is distinct from true then
    raise exception 'FAIL field_state writer_kept expected true, got %', v_writer_kept;
  end if;

  -- Late model result: a check inserted for the SAME token AFTER it is
  -- already bound (the model call was still in flight when the writer
  -- filed) must stay unbound forever — a replay call must NOT retroactively
  -- bind it (contract-v2 item 4 / Codex "define how late model results
  -- interact with an already-bound token").
  insert into public.ai_grammar_runs (id, kind, stage, report_id, model, outcome, requested_by, filing_token)
  values (gen_random_uuid(), 'ci', 'filing', null, 'test', 'ok', v_writer, v_tok1)
  returning id into v_run;
  insert into public.ai_grammar_checks (id, kind, report_id, field, filing_token, source_hash, original_text, suggested_text, run_id)
  values (gen_random_uuid(), 'ci', null, 'when_text', v_tok1, 'h8', 'kahapon', 'Yesterday.', v_run)
  returning id into v_chk_late;
  select public.ai_grammar_record_filing(
    'ci', 'critical-incident', v_writer, v_tok1,
    jsonb_build_object('reportId', v_ci, 'narrativeRev', 0),
    '{}'::jsonb, '[]'::jsonb
  ) into v_result;
  if (v_result->>'replay')::boolean is distinct from true then
    raise exception 'FAIL expected a replay result for an already-bound token';
  end if;
  if (select report_id from public.ai_grammar_checks where id = v_chk_late) is not null then
    raise exception 'FAIL a late-arriving check was retroactively bound on replay';
  end if;
  if (select report_id from public.ai_grammar_runs where id = v_run) is not null then
    raise exception 'FAIL a late-arriving run was retroactively bound on replay';
  end if;

  -- Codex P2 finding 1: ai_grammar_insert_checks ITSELF (Task C1 Step 7b),
  -- not merely "nothing rebinds it afterward," must refuse to bind a row for
  -- a token that is already recorded — v_tok1 is already bound by the first
  -- ai_grammar_record_filing call above. A single session can't exercise the
  -- concurrent-blocking half of the fix (that's scripts/test_ai_grammar_races.sh
  -- Race 6/6b), but it CAN prove this sequential half: calling the function
  -- for an already-bound token must insert the check UNBOUND regardless of
  -- what report_id/report_ref is passed.
  perform public.ai_grammar_insert_checks(jsonb_build_array(jsonb_build_object(
    'kind', 'ci', 'report_id', v_ci, 'report_ref', null, 'filing_token', v_tok1,
    'field', 'recommendation', 'row_key', null, 'source_hash', 'h-late-direct',
    'original_text', 'orig', 'suggested_text', 'Suggested.', 'drift_flags', '[]'::jsonb,
    'categories', '[]'::jsonb, 'run_id', v_run1
  )));
  if (select report_id from public.ai_grammar_checks where filing_token = v_tok1 and source_hash = 'h-late-direct')
     is not null then
    raise exception 'FAIL ai_grammar_insert_checks bound a check for an already-recorded token despite report_id being passed';
  end if;

  -- New kinds (P2-10): the widened CHECK accepts a valid field for ias and
  -- inspection, and still refuses a foreign (ci/uir-only) field for ias.
  insert into public.ai_grammar_runs (id, kind, stage, report_id, model, outcome, requested_by, filing_token)
  values (gen_random_uuid(), 'ias', 'filing', null, 'test', 'ok', v_writer, gen_random_uuid())
  returning id into v_ias_run;
  insert into public.ai_grammar_checks (id, kind, report_ref, field, filing_token, source_hash, original_text, suggested_text, run_id)
  select gen_random_uuid(), 'ias', null, 'incident_what', r.filing_token, 'hx1', 'a', 'b', r.id
    from public.ai_grammar_runs r where r.id = v_ias_run;

  insert into public.ai_grammar_runs (id, kind, stage, report_id, model, outcome, requested_by, filing_token)
  values (gen_random_uuid(), 'inspection', 'filing', null, 'test', 'ok', v_writer, gen_random_uuid())
  returning id into v_insp_run;
  insert into public.ai_grammar_checks (id, kind, report_ref, field, filing_token, source_hash, original_text, suggested_text, run_id)
  select gen_random_uuid(), 'inspection', null, 'sa_recommendation', r.filing_token, 'hx2', 'a', 'b', r.id
    from public.ai_grammar_runs r where r.id = v_insp_run;

  begin
    insert into public.ai_grammar_checks (id, kind, report_ref, field, filing_token, source_hash, original_text, suggested_text, run_id)
    values (gen_random_uuid(), 'ias', null, 'what_text', gen_random_uuid(), 'hx3', 'a', 'b', v_ias_run);
    raise exception 'FAIL ias accepted a ci/uir-only field';
  exception when check_violation then
    null; -- expected
  end;

  -- Full round trip for a report_ref kind (dar): binding sets report_ref
  -- (not report_id) on both the run and the check, and a DS/NS row_key
  -- composes the saved-text lookup key as field:rowKey.
  insert into public.ai_grammar_runs (id, kind, stage, report_id, model, outcome, requested_by, filing_token)
  values (gen_random_uuid(), 'dar', 'filing', null, 'test', 'ok', v_writer, v_tok_dar)
  returning id into v_dar_run;
  insert into public.ai_grammar_checks (id, kind, report_id, field, row_key, filing_token, source_hash, original_text, suggested_text, run_id)
  values (gen_random_uuid(), 'dar', null, 'handover_notes', 'DS', v_tok_dar, 'hx4', 'sample note', 'Sample note.', v_dar_run)
  returning id into v_dar_check;
  select public.ai_grammar_record_filing(
    'dar', 'dar-supervisor', v_writer, v_tok_dar,
    jsonb_build_object('reportRef', 'dar:d4000000-0000-0000-0000-000000000001:2026-09-28'),
    jsonb_build_object('handover_notes:DS', 'Sample note.'),
    jsonb_build_array(jsonb_build_object('checkId', v_dar_check, 'finalText', 'Sample note.'))
  ) into v_result;
  if (select report_ref from public.ai_grammar_runs where id = v_dar_run)
     is distinct from 'dar:d4000000-0000-0000-0000-000000000001:2026-09-28' then
    raise exception 'FAIL dar run was not bound to report_ref';
  end if;
  if (select report_ref from public.ai_grammar_checks where id = v_dar_check)
     is distinct from 'dar:d4000000-0000-0000-0000-000000000001:2026-09-28' then
    raise exception 'FAIL dar check was not bound to report_ref';
  end if;
  select choice into v_choice from public.ai_grammar_filing_decisions where check_id = v_dar_check;
  if v_choice is distinct from 'use' then raise exception 'FAIL dar row_key derivation: %', v_choice; end if;

  -- UIR resubmit ordering (P2-10): PR 1's trigger writes a 'manual' history
  -- row in the resubmit's own UPDATE statement; the recorder's 'ai_edited'
  -- row must land with a HIGHER id at the same rev, so id-ordering (which
  -- §7.4 row 2 relies on) shows the ai_* row as latest.
  update public.guard_uirs set narrative_rev = 1, why_text = 'Kasi umuulan nang malakas.' where id = v_uir;
  insert into public.report_text_history (kind, report_id, field, old_text, new_text, new_hash, rev, source, ai_stage)
  values ('uir', v_uir, 'why_text', 'kasi umulan', 'Kasi umuulan nang malakas.', 'hmanual', 1, 'manual', null)
  returning id into v_manual_hist_id;
  insert into public.ai_grammar_runs (id, kind, stage, report_id, model, outcome, requested_by, filing_token)
  values (gen_random_uuid(), 'uir', 'filing', null, 'test', 'ok', v_writer, v_tok_uir)
  returning id into v_run;
  insert into public.ai_grammar_checks (id, kind, report_id, field, filing_token, source_hash, original_text, suggested_text, run_id)
  values (gen_random_uuid(), 'uir', null, 'why_text', v_tok_uir, 'h9', 'kasi umulan', 'Kasi umuulan nang malakas.', v_run)
  returning id into v_chk_uir;
  select public.ai_grammar_record_filing(
    'uir', 'guard-uir-resubmit', v_writer, v_tok_uir,
    jsonb_build_object('reportId', v_uir, 'narrativeRev', 1),
    jsonb_build_object('why_text', 'Kasi umuulan nang malakas.'),
    jsonb_build_array(jsonb_build_object('checkId', v_chk_uir, 'finalText', 'Kasi umuulan nang malakas.'))
  ) into v_result;
  select id into v_ai_hist_id from public.report_text_history where check_id = v_chk_uir and ai_stage = 'filing';
  if v_ai_hist_id is null then raise exception 'FAIL expected a filing history row for the UIR resubmit'; end if;
  if v_ai_hist_id <= v_manual_hist_id then
    raise exception 'FAIL ai_* history row (%) is not ordered after the manual row (%) by id', v_ai_hist_id, v_manual_hist_id;
  end if;

  -- CI narrative_rev started at 0 (no prior narrative write) and what_text /
  -- why_text still hold their pre-filing DB values (the fixture inserted them
  -- before this call, matching "the report is still at the rev the save
  -- returned" only if the column ALREADY equals the saved text — the save
  -- action's own UPDATE, not this RPC, writes the column; this proof updates
  -- the row first to simulate that, then re-runs the same call with a fresh
  -- token to prove the history-write path in isolation).
  update public.sa_critical_incidents
    set what_text = 'The guard was seen sleeping.', how_text = 'nag roving', why_text = 'Kasi umuulan nang malakas.'
    where id = v_ci;
  select narrative_rev into v_rev from public.sa_critical_incidents where id = v_ci;

  -- Re-run with the SAME rev value as p_target so the history branch fires.
  -- (A fresh token — the first token is already bound.)
  insert into public.ai_grammar_runs (id, kind, stage, report_id, model, outcome, requested_by, filing_token)
  values (gen_random_uuid(), 'ci', 'filing', null, 'test', 'ok', v_writer, 'd6000000-0000-0000-0000-000000000002')
  returning id into v_run;
  insert into public.ai_grammar_checks (id, kind, report_id, field, filing_token, source_hash, original_text, suggested_text, run_id)
  values (gen_random_uuid(), 'ci', null, 'what_text', 'd6000000-0000-0000-0000-000000000002', 'h6', 'guard seen asleep', 'The guard was seen sleeping.', v_run)
  returning id into v_chk_use;

  select public.ai_grammar_record_filing(
    'ci', 'critical-incident', v_writer, 'd6000000-0000-0000-0000-000000000002',
    jsonb_build_object('reportId', v_ci, 'narrativeRev', v_rev),
    jsonb_build_object('what_text', 'The guard was seen sleeping.'),
    jsonb_build_array(jsonb_build_object('checkId', v_chk_use, 'finalText', 'The guard was seen sleeping.'))
  ) into v_result;
  select history_written into v_hw from public.ai_grammar_filing_decisions where check_id = v_chk_use;
  if v_hw is distinct from true then raise exception 'FAIL history_written expected true, got %', v_hw; end if;
  select count(*) into v_n from public.report_text_history
    where check_id = v_chk_use and ai_stage = 'filing' and field = 'what_text';
  if v_n <> 1 then raise exception 'FAIL expected 1 filing history row, got %', v_n; end if;

  -- Rev-only interleave (isolates the rev guard): the column ends EQUAL to the
  -- saved text, but another save moved narrative_rev past the rev the caller
  -- holds. Only the rev check can refuse this one — the column-equality guard
  -- passes. (The case below changes the column, so the column guard refuses it.)
  update public.sa_critical_incidents set what_text = 'Interim edit.' where id = v_ci;
  update public.sa_critical_incidents set what_text = 'The guard was seen sleeping.' where id = v_ci;
  if (select narrative_rev from public.sa_critical_incidents where id = v_ci) = v_rev then
    raise exception 'FAIL fixture: narrative_rev did not advance';
  end if;
  if (select what_text from public.sa_critical_incidents where id = v_ci) is distinct from 'The guard was seen sleeping.' then
    raise exception 'FAIL fixture: column should equal the saved text';
  end if;
  insert into public.ai_grammar_runs (id, kind, stage, report_id, model, outcome, requested_by, filing_token)
  values (gen_random_uuid(), 'ci', 'filing', null, 'test', 'ok', v_writer, 'd6000000-0000-0000-0000-000000000004')
  returning id into v_run;
  insert into public.ai_grammar_checks (id, kind, report_id, field, filing_token, source_hash, original_text, suggested_text, run_id)
  values (gen_random_uuid(), 'ci', null, 'what_text', 'd6000000-0000-0000-0000-000000000004', 'h7r', 'guard seen asleep', 'The guard was seen sleeping.', v_run)
  returning id into v_chk_use;
  select public.ai_grammar_record_filing(
    'ci', 'critical-incident', v_writer, 'd6000000-0000-0000-0000-000000000004',
    jsonb_build_object('reportId', v_ci, 'narrativeRev', v_rev),  -- STALE rev, column still equal
    jsonb_build_object('what_text', 'The guard was seen sleeping.'),
    jsonb_build_array(jsonb_build_object('checkId', v_chk_use, 'finalText', 'The guard was seen sleeping.'))
  ) into v_result;
  select history_written into v_hw from public.ai_grammar_filing_decisions where check_id = v_chk_use;
  if v_hw is distinct from false then raise exception 'FAIL stale rev with equal column must refuse history, got %', v_hw; end if;
  select count(*) into v_n from public.report_text_history where check_id = v_chk_use and ai_stage = 'filing';
  if v_n <> 0 then raise exception 'FAIL stale-rev case wrote a history row anyway'; end if;

  -- Interleaved save: bump the rev (simulating another writer/manual save)
  -- BETWEEN "the save returned rev N" and "the recorder runs" — no history.
  update public.sa_critical_incidents set what_text = 'Someone else edited this.' where id = v_ci;
  insert into public.ai_grammar_runs (id, kind, stage, report_id, model, outcome, requested_by, filing_token)
  values (gen_random_uuid(), 'ci', 'filing', null, 'test', 'ok', v_writer, 'd6000000-0000-0000-0000-000000000003')
  returning id into v_run;
  insert into public.ai_grammar_checks (id, kind, report_id, field, filing_token, source_hash, original_text, suggested_text, run_id)
  values (gen_random_uuid(), 'ci', null, 'what_text', 'd6000000-0000-0000-0000-000000000003', 'h7', 'guard seen asleep', 'The guard was seen sleeping.', v_run)
  returning id into v_chk_use;
  select public.ai_grammar_record_filing(
    'ci', 'critical-incident', v_writer, 'd6000000-0000-0000-0000-000000000003',
    jsonb_build_object('reportId', v_ci, 'narrativeRev', v_rev),  -- STALE rev on purpose
    jsonb_build_object('what_text', 'The guard was seen sleeping.'),
    jsonb_build_array(jsonb_build_object('checkId', v_chk_use, 'finalText', 'The guard was seen sleeping.'))
  ) into v_result;
  select history_written into v_hw from public.ai_grammar_filing_decisions where check_id = v_chk_use;
  if v_hw is distinct from false then raise exception 'FAIL interleaved-save should refuse history, got %', v_hw; end if;
  select count(*) into v_n from public.report_text_history where check_id = v_chk_use and ai_stage = 'filing';
  if v_n <> 0 then raise exception 'FAIL interleaved-save wrote a history row anyway'; end if;

  -- Replay: same token, same target, called again ⇒ no second decision row,
  -- no second history row, returns the stored receipt (replay = true).
  select public.ai_grammar_record_filing(
    'ci', 'critical-incident', v_writer, 'd6000000-0000-0000-0000-000000000002',
    jsonb_build_object('reportId', v_ci, 'narrativeRev', v_rev),
    jsonb_build_object('what_text', 'The guard was seen sleeping.'),
    jsonb_build_array(jsonb_build_object('checkId', v_chk_use, 'finalText', 'The guard was seen sleeping.'))
  ) into v_result;
  if (v_result->>'replay')::boolean is distinct from true then raise exception 'FAIL replay flag missing'; end if;
  select count(*) into v_n from public.ai_grammar_filing_decisions where filing_token = 'd6000000-0000-0000-0000-000000000002';
  if v_n <> 1 then raise exception 'FAIL replay inserted a second decision row (%)', v_n; end if;

  -- Rebind refused: same token, a DIFFERENT target ⇒ raises.
  begin
    perform public.ai_grammar_record_filing(
      'ci', 'critical-incident', v_writer, 'd6000000-0000-0000-0000-000000000002',
      jsonb_build_object('reportId', gen_random_uuid(), 'narrativeRev', 0),
      '{}'::jsonb, '[]'::jsonb
    );
    raise exception 'FAIL rebind to a different target did not raise';
  exception when others then
    if sqlerrm not like '%already bound to a different target%' then raise; end if;
  end;

  -- A DIFFERENT actor replaying an already-bound token is refused (no receipt leak).
  begin
    perform public.ai_grammar_record_filing(
      'ci', 'critical-incident', v_other, 'd6000000-0000-0000-0000-000000000002',
      jsonb_build_object('reportId', v_ci, 'narrativeRev', v_rev),
      '{}'::jsonb, '[]'::jsonb
    );
    raise exception 'FAIL another actor replayed a bound token';
  exception when others then
    if sqlerrm not like '%already bound to a different target%' then raise; end if;
  end;

  -- Codex recheck finding 2: ONE client-minted token reused across a CI run/
  -- check AND a UIR run/check by the same actor. Filing the CI report binds
  -- only the CI rows; the UIR rows must stay unbound (report_id null).
  declare
    v_tok_mix  uuid := 'd6000000-0000-0000-0000-000000000011';
    v_mix_ci_run uuid; v_mix_uir_run uuid; v_mix_ci_chk uuid; v_mix_uir_chk uuid;
  begin
    insert into public.ai_grammar_runs (id, kind, stage, report_id, model, outcome, requested_by, filing_token)
    values (gen_random_uuid(), 'ci', 'filing', null, 'test', 'ok', v_writer, v_tok_mix) returning id into v_mix_ci_run;
    insert into public.ai_grammar_checks (id, kind, report_id, field, filing_token, source_hash, original_text, suggested_text, run_id)
    values (gen_random_uuid(), 'ci', null, 'what_text', v_tok_mix, 'hm1', 'mix ci', 'Mix CI.', v_mix_ci_run) returning id into v_mix_ci_chk;
    insert into public.ai_grammar_runs (id, kind, stage, report_id, model, outcome, requested_by, filing_token)
    values (gen_random_uuid(), 'uir', 'filing', null, 'test', 'ok', v_writer, v_tok_mix) returning id into v_mix_uir_run;
    insert into public.ai_grammar_checks (id, kind, report_id, field, filing_token, source_hash, original_text, suggested_text, run_id)
    values (gen_random_uuid(), 'uir', null, 'why_text', v_tok_mix, 'hm2', 'mix uir', 'Mix UIR.', v_mix_uir_run) returning id into v_mix_uir_chk;

    perform public.ai_grammar_record_filing(
      'ci', 'critical-incident', v_writer, v_tok_mix,
      jsonb_build_object('reportId', v_ci, 'narrativeRev', 0),
      '{}'::jsonb, '[]'::jsonb);

    if (select report_id from public.ai_grammar_runs where id = v_mix_ci_run) is distinct from v_ci
       or (select report_id from public.ai_grammar_checks where id = v_mix_ci_chk) is distinct from v_ci then
      raise exception 'FAIL mixed-kind token: the CI run/check was not bound to the CI report';
    end if;
    if (select report_id from public.ai_grammar_runs where id = v_mix_uir_run) is not null
       or (select report_id from public.ai_grammar_checks where id = v_mix_uir_chk) is not null then
      raise exception 'FAIL mixed-kind token: a UIR run/check was bound to the CI report';
    end if;
  end;

  raise notice 'ai grammar filing proof: ALL PASS';
end
$proof$;

reset role;

-- Table-privilege check as an explicit IF … RAISE (not `select 1/0`, which a
-- planner can constant-fold and evaluate at plan time regardless of whether
-- the EXISTS is true — Codex P2-10).
do $tblgrants$
begin
  if exists (
    select 1 from information_schema.role_table_grants
    where table_name in ('ai_grammar_filing_tokens','ai_grammar_filing_decisions')
      and grantee in ('anon','authenticated')
  ) then
    raise exception 'FAIL anon/authenticated hold a privilege on the new filing tables';
  end if;
end
$tblgrants$;

-- Session-role EXECUTION denial (P2-10): prove the REVOKE on
-- ai_grammar_record_filing actually holds by calling it as `authenticated`
-- and as `anon`, not just by reading pg_proc/information_schema. Each must
-- fail with insufficient_privilege (42501) before the function body ever runs.
set local role authenticated;
do $deny_authenticated$
begin
  perform public.ai_grammar_record_filing(
    'ci', 'critical-incident', 'd1000000-0000-0000-0000-000000000001'::uuid,
    gen_random_uuid(), '{}'::jsonb, '{}'::jsonb, '[]'::jsonb);
  raise exception 'FAIL authenticated role was able to call ai_grammar_record_filing';
exception when insufficient_privilege then
  raise notice 'ai grammar filing proof: authenticated denial confirmed';
end
$deny_authenticated$;
reset role;

set local role anon;
do $deny_anon$
begin
  perform public.ai_grammar_record_filing(
    'ci', 'critical-incident', 'd1000000-0000-0000-0000-000000000001'::uuid,
    gen_random_uuid(), '{}'::jsonb, '{}'::jsonb, '[]'::jsonb);
  raise exception 'FAIL anon role was able to call ai_grammar_record_filing';
exception when insufficient_privilege then
  raise notice 'ai grammar filing proof: anon denial confirmed';
end
$deny_anon$;
reset role;

rollback;
