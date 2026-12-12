-- Proof for the LOOSER duplicate matcher's database half (issue #2387, migrations 20261224100000_mcdo_loose_duplicates.sql + 20261224100100_mcdo_loose_duplicates_rpcs.sql).
-- Each block names the production failure it catches. Synthetic fixtures only; everything rolls back. Run by `supabase test db`.
-- The races are sequences of committed steps (pgTAP is one connection): the two-tab preview race, the bulk-undo-after-relink race, the
-- uncertain / chain refusals. Real concurrency of the generation RPCs is a row lock on mcdo_form_imports, proved by the lock-order test.
begin;
create extension if not exists pgtap with schema extensions;
select * from no_plan();

-- ---- fixtures ---------------------------------------------------------------------------------------------------------------------
insert into auth.users (id, email, aud, role) values
  ('a0000000-0000-4000-8000-0000000000b1', 'pgtap-lj-admin@pgtap.invalid', 'authenticated', 'authenticated'),
  ('a0000000-0000-4000-8000-0000000000b2', 'pgtap-lj-guard@pgtap.invalid', 'authenticated', 'authenticated'),
  ('a0000000-0000-4000-8000-0000000000b3', 'pgtap-lj-actor@pgtap.invalid', 'authenticated', 'authenticated');
update public.profiles set roles = array['admin'], status = 'active' where id = 'a0000000-0000-4000-8000-0000000000b1';
update public.profiles set roles = array['guard'], status = 'active' where id = 'a0000000-0000-4000-8000-0000000000b2';
insert into public.clients (id, name) values ('c0000000-0000-4000-8000-0000000000b1', 'McDonalds');
insert into public.detachments (id, name, area, city, client_id, start_date)
  values ('d0000000-0000-4000-8000-0000000000b1', 'pgTAP LJ D1', 'NCR', 'Pgtap City', 'c0000000-0000-4000-8000-0000000000b1', '2025-01-01');
insert into public.employees (id, employee_type, user_id) values ('e0000000-0000-4000-8000-0000000000b2', 'guard', 'a0000000-0000-4000-8000-0000000000b2');
update public.mcdo_form_settings set mcdo_client_id = 'c0000000-0000-4000-8000-0000000000b1', new_enabled_at = null;

create function pg_temp.uid(n integer) returns uuid language sql immutable as $$ select ('b3000000-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid $$;
-- an approved McDo UIR whose send row is `queued` on a fixed day
create function pg_temp.mkq(n int) returns uuid language plpgsql as $$
declare v uuid := pg_temp.uid(n);
begin
  insert into public.guard_uirs (id, guard_id, submitted_by, detachment_id, review_status, incident_date, incident_type, risk_category, what_text)
  values (v, 'e0000000-0000-4000-8000-0000000000b2', 'a0000000-0000-4000-8000-0000000000b2', 'd0000000-0000-4000-8000-0000000000b1',
          'approved', '2026-11-01 02:00+00', 'Theft', 'blue', 'synthetic ' || n);
  update public.uir_mcdo_sends set state = 'queued', incident_day = '2026-11-01', ready_at = now() - interval '1 minute', input_rev = 1 where uir_id = v;
  return v;
end $$;
create function pg_temp.try(p_sql text) returns text language plpgsql as $$
declare r text;
begin execute p_sql into r; return coalesce(r, '<null>'); exception when others then return 'ERR:' || sqlstate; end $$;

-- UIRs: 1 plain (apply), 2 uncertain, 3 chain member whose chain has a skipped_repeat row, 4 its skipped_repeat twin, 5 second plain, 6 third plain,
-- 7 fourth plain (two-tab race), 8 fifth plain (relink race), 9 sixth plain (legacy receipt)
select pg_temp.mkq(n) from generate_series(1, 9) n;
update public.uir_mcdo_sends set state = 'uncertain' where uir_id = pg_temp.uid(2);
update public.uir_mcdo_sends set chain_group = 'pgtap-lj-chain' where uir_id in (pg_temp.uid(3), pg_temp.uid(4));
update public.uir_mcdo_sends set state = 'skipped_repeat' where uir_id = pg_temp.uid(4);

-- imports: I1 (finished, has a summary) carries the previews; I2 finished later (relink race); I3 still loading (never previewable)
insert into public.mcdo_form_imports (id, filename, status, summary) values
  ('f3000000-0000-4000-8000-000000000001', 'pgtap-lj-1.xlsx', 'finished', '{}'::jsonb),
  ('f3000000-0000-4000-8000-000000000002', 'pgtap-lj-2.xlsx', 'confirmed', '{}'::jsonb);
insert into public.mcdo_form_imports (id, filename, status) values ('f3000000-0000-4000-8000-000000000003', 'pgtap-lj-3.xlsx', 'loading');
insert into public.mcdo_form_import_rows (import_id, response_id, store_number, agency) values
  ('f3000000-0000-4000-8000-000000000001', '7001', '701', 'EAGLEWATCH'), ('f3000000-0000-4000-8000-000000000001', '7002', '702', 'EAGLEWATCH'),
  ('f3000000-0000-4000-8000-000000000001', '7003', '703', 'EAGLEWATCH'), ('f3000000-0000-4000-8000-000000000001', '7005', '705', 'EAGLEWATCH'),
  ('f3000000-0000-4000-8000-000000000001', '7006', '706', 'EAGLEWATCH'), ('f3000000-0000-4000-8000-000000000001', '7007', '707', 'EAGLEWATCH'),
  ('f3000000-0000-4000-8000-000000000001', '7008', '708', 'EAGLEWATCH'), ('f3000000-0000-4000-8000-000000000001', '7009', '709', 'EAGLEWATCH'),
  ('f3000000-0000-4000-8000-000000000001', '7010', '710', 'EAGLEWATCH'),
  ('f3000000-0000-4000-8000-000000000002', '7108', '708', 'EAGLEWATCH'),
  ('f3000000-0000-4000-8000-000000000003', '7301', '730', 'EAGLEWATCH');

-- the proposal sets (one pair json per response)
create function pg_temp.pair(p_resp text, p_uir int, p_rev int, p_kind text default 'apply') returns jsonb language sql as $$
  select jsonb_build_object('response_id', p_resp, 'uir_id', pg_temp.uid(p_uir), 'input_rev', p_rev, 'score', 0.62, 'margin', 0.31, 'kind', p_kind) $$;
create function pg_temp.loose_meta() returns jsonb language sql as $$ select '{"algo": 1, "t_hi": 0.35, "would_skip": 3, "weak": 1}'::jsonb $$;
create function pg_temp.import_i1() returns uuid language sql as $$ select 'f3000000-0000-4000-8000-000000000001'::uuid $$;
create function pg_temp.actor() returns uuid language sql as $$ select 'a0000000-0000-4000-8000-0000000000b3'::uuid $$;
-- the preview generation an import row of import 1 carries now: what a caller that read the link passes to the bulk undo
create function pg_temp.pid(p_resp text) returns uuid language sql as $$ select preview_id from public.mcdo_form_import_rows where import_id = pg_temp.import_i1() and response_id = p_resp $$;

-- ================================================================================================================================
-- A. The apply function: exactly ONE by that name, the old named-argument call still resolves (a second overload would make every
--    existing 7-argument caller ambiguous and break the sender-side apply path in production)
-- ================================================================================================================================
select is((select count(*)::int from pg_proc where pronamespace = 'public'::regnamespace and proname = 'mcdo_import_apply_match'), 1,
  'A1: exactly one function named mcdo_import_apply_match (no 7-argument overload left behind)');
select is(pg_temp.try($$select public.mcdo_import_apply_match(p_uir => pg_temp.uid(1), p_expected_state => 'queued', p_expected_input_rev => 1, p_response_id => '7001',
    p_import_id => 'f3000000-0000-4000-8000-000000000001', p_actor => pg_temp.actor(), p_source => 'import')$$), 'ok',
  'A2: the old named-argument call (no p_link_kind) still resolves and behaves as before');
select is((select link_kind from public.mcdo_form_import_rows where import_id = pg_temp.import_i1() and response_id = '7001'), 'duplicate',
  'A3: with p_link_kind omitted the link kind is the receipt source (today''s behaviour)');
select is((select source from public.mcdo_receipts where uir_id = pg_temp.uid(1)), 'duplicate', 'A4: and the receipt is a duplicate receipt');
select is(public.mcdo_import_apply_match(pg_temp.uid(5), 'queued', 1, '7005', pg_temp.import_i1(), pg_temp.actor(), 'import', 'bogus'), 'invalid_link_kind',
  'A5: an unknown p_link_kind is refused before anything is written');
select is((select state from public.uir_mcdo_sends where uir_id = pg_temp.uid(5)), 'queued', 'A6: the refused call left the UIR untouched');

-- ================================================================================================================================
-- B. No narrative text reaches the database: the fingerprint columns hold numbers, hashes and fixed enums only
-- ================================================================================================================================
select is(pg_temp.try($$update public.mcdo_form_import_rows set desc_nums = array['camera 1'] where import_id = pg_temp.import_i1() and response_id = '7006'$$), 'ERR:23514',
  'B1: a numbers array carrying words is refused (a narrative cannot ride in desc_nums)');
select is(pg_temp.try($$update public.mcdo_form_import_rows set desc_nums = array['19:00', '1500', '2.5'], desc_sig = array[-2147483648, 0, 2147483647], desc_format = 1,
    when_time = '19:00', nums_overflow = false where import_id = pg_temp.import_i1() and response_id = '7006' returning 'ok'$$), 'ok',
  'B2: times, plain numbers, decimals and the extreme signed 32-bit hashes are accepted (browser to DB round trip of the frozen format)');
select is(pg_temp.try($$update public.mcdo_form_import_rows set desc_sig = (select array_agg(g) from generate_series(1, 65) g) where import_id = pg_temp.import_i1() and response_id = '7006'$$), 'ERR:23514',
  'B3: a signature longer than the bottom-k cap is refused');
select is(pg_temp.try($$update public.mcdo_form_import_rows set desc_sig = array[1, null, 3] where import_id = pg_temp.import_i1() and response_id = '7006'$$), 'ERR:23514',
  'B4: a signature with a null hash is refused');
select is(pg_temp.try($$update public.mcdo_form_import_rows set desc_nums = (select array_agg(g::text) from generate_series(1, 33) g) where import_id = pg_temp.import_i1() and response_id = '7006'$$), 'ERR:23514',
  'B5: more numeric tokens than the cap are refused (overflow is flagged on the row, never stored)');
select is(pg_temp.try($$insert into public.mcdo_form_import_rows (import_id, response_id, store_number, agency, desc_sig) values (pg_temp.import_i1(), '7901', '790', 'ACME GUARDS', array[1, 2])$$), 'ERR:23514',
  'B6: another agency''s row cannot carry a fingerprint (their text never leaves the browser, and no sketch of it either)');
select is(pg_temp.try($$insert into public.mcdo_form_import_rows (import_id, response_id, store_number, agency, desc_sig) values (pg_temp.import_i1(), '7902', '790', '  eaglewatch ', array[1, 2]) returning 'ok'$$), 'ok',
  'B7: our own agency''s row (case and spacing as the matcher folds it) can carry one');
select is(public.mcdo_loose_preview_store(pg_temp.import_i1(), gen_random_uuid(), pg_temp.actor(), 1, '{"note": "someone was seen near the camera at night"}'::jsonb, '[]'::jsonb), 'invalid',
  'B8: a provenance object with free text in it is refused (values are numbers, booleans or short tokens)');
select is(public.mcdo_loose_preview_store(pg_temp.import_i1(), gen_random_uuid(), pg_temp.actor(), 1, '{"nested": {"a": 1}}'::jsonb, '[]'::jsonb), 'invalid',
  'B9: a nested provenance object is refused');
select is(pg_temp.try($$update public.mcdo_form_imports set loose = jsonb_build_object('pad', repeat('1', 4000)) where id = pg_temp.import_i1()$$), 'ERR:23514',
  'B10: an oversized provenance object is refused by the table itself');

-- ================================================================================================================================
-- C. Link kind and the proposal columns: the CHECKs
-- ================================================================================================================================
select is(pg_temp.try($$update public.mcdo_form_import_rows set link_kind = 'duplicate_loose', linked_uir_id = pg_temp.uid(9) where import_id = pg_temp.import_i1() and response_id = '7010' returning 'ok'$$), 'ok',
  'C1: link_kind accepts duplicate_loose');
update public.mcdo_form_import_rows set link_kind = null, linked_uir_id = null where import_id = pg_temp.import_i1() and response_id = '7010';
select is(pg_temp.try($$update public.mcdo_form_import_rows set link_kind = 'whatever' where import_id = pg_temp.import_i1() and response_id = '7010'$$), 'ERR:23514', 'C2: link_kind rejects junk');
select is(pg_temp.try($$update public.mcdo_form_import_rows set proposed_uir_id = pg_temp.uid(9) where import_id = pg_temp.import_i1() and response_id = '7010'$$), 'ERR:23514',
  'C3: a proposed UIR without its kind, preview id and score is refused (a half-written proposal)');
select is(pg_temp.try($$update public.mcdo_form_import_rows set proposal_kind = 'maybe' where import_id = pg_temp.import_i1() and response_id = '7010'$$), 'ERR:23514', 'C4: an unknown proposal kind is refused');

-- ================================================================================================================================
-- D. Preview generations: store, replace, refusals
-- ================================================================================================================================
select is(public.mcdo_loose_preview_store('f3000000-0000-4000-8000-000000000003', gen_random_uuid(), pg_temp.actor(), 1, pg_temp.loose_meta(), '[]'::jsonb), 'not_finished',
  'D1: an import that has not finished cannot be previewed');
select is(public.mcdo_loose_preview_store('f3000000-0000-4000-8000-0000000000ff', gen_random_uuid(), pg_temp.actor(), 1, pg_temp.loose_meta(), '[]'::jsonb), 'unknown_import', 'D2: an unknown import is refused');
select is(pg_temp.try($$select public.mcdo_loose_preview_store(pg_temp.import_i1(), gen_random_uuid(), pg_temp.actor(), 1, pg_temp.loose_meta(), jsonb_build_array(
    jsonb_build_object('response_id', 'no-such-response', 'uir_id', pg_temp.uid(6), 'input_rev', 1, 'score', 0.5, 'margin', 0.2, 'kind', 'apply')))$$), 'ERR:P0001',
  'D3: a proposal naming a response that is not an unlinked row of this import fails the whole preview');
select is((select count(*)::int from public.mcdo_form_import_rows where import_id = pg_temp.import_i1() and proposal_kind is not null), 0, 'D4: and wrote none of the pairs (one transaction)');

-- tab A previews, tab B re-checks, tab A applies
create temp table gen(tab text primary key, id uuid);
insert into gen values ('A', gen_random_uuid()), ('B', gen_random_uuid());
select is(public.mcdo_loose_preview_store(pg_temp.import_i1(), (select id from gen where tab = 'A'), pg_temp.actor(), 1, pg_temp.loose_meta(),
    jsonb_build_array(pg_temp.pair('7007', 7, 1), pg_temp.pair('7008', 8, 1))), 'ok', 'D5: tab A stores its preview');
select is(public.mcdo_loose_preview_store(pg_temp.import_i1(), (select id from gen where tab = 'B'), pg_temp.actor(), 1, pg_temp.loose_meta(),
    jsonb_build_array(pg_temp.pair('7007', 7, 1))), 'ok', 'D6: tab B re-checks; its generation replaces tab A''s');
select is((select count(*)::int from public.mcdo_form_import_rows where import_id = pg_temp.import_i1() and proposal_kind is not null and preview_id = (select id from gen where tab = 'B')), 1,
  'D7: only tab B''s single pair is proposed now (tab A''s second pair is gone)');
select is(public.mcdo_loose_apply_claim(pg_temp.import_i1(), (select id from gen where tab = 'A'), pg_temp.actor()), 'preview_replaced',
  'D8: tab A applying its old generation is refused ("preview replaced, review again")');
select is(public.mcdo_import_apply_match(pg_temp.uid(7), 'queued', 1, '7007', pg_temp.import_i1(), pg_temp.actor(), 'import', 'duplicate_loose'), 'preview_stale',
  'D9: and without a claimed generation the apply function itself writes nothing, even for a proposed pair');
select is((select state from public.uir_mcdo_sends where uir_id = pg_temp.uid(7)), 'queued', 'D10: the UIR is untouched');
select is((select count(*)::int from public.mcdo_receipts where uir_id = pg_temp.uid(7)), 0, 'D11: and no receipt was written');

-- ================================================================================================================================
-- E. Claim: one apply per generation; the apply function writes only the claimed, proposed pair
-- ================================================================================================================================
select is(public.mcdo_loose_apply_claim(pg_temp.import_i1(), (select id from gen where tab = 'B'), pg_temp.actor()), 'ok', 'E1: tab B claims its generation');
select is(public.mcdo_loose_apply_claim(pg_temp.import_i1(), (select id from gen where tab = 'B'), pg_temp.actor()), 'in_progress', 'E2: a second claim of the same generation is refused while it runs');
select is(public.mcdo_loose_preview_store(pg_temp.import_i1(), gen_random_uuid(), pg_temp.actor(), 1, pg_temp.loose_meta(), '[]'::jsonb), 'applying',
  'E3: a new preview cannot replace a generation that is being applied');
-- a pair the preview did not propose is never written, even when the UIR is eligible and the response unlinked
select is(public.mcdo_import_apply_match(pg_temp.uid(6), 'queued', 1, '7006', pg_temp.import_i1(), pg_temp.actor(), 'import', 'duplicate_loose'), 'preview_stale',
  'E4: a pair that was never proposed is refused');
select is(public.mcdo_import_apply_match(pg_temp.uid(6), 'queued', 1, '7007', pg_temp.import_i1(), pg_temp.actor(), 'import', 'duplicate_loose'), 'preview_stale',
  'E5: a proposed response paired with a different UIR is refused');
select is(public.mcdo_import_apply_match(pg_temp.uid(7), 'queued', null, '7007', pg_temp.import_i1(), pg_temp.actor(), 'import', 'duplicate_loose'), 'stale',
  'E6: a loose apply that does not pin the previewed input revision is refused');
update public.uir_mcdo_sends set input_rev = 2 where uir_id = pg_temp.uid(7);
select is(public.mcdo_import_apply_match(pg_temp.uid(7), 'queued', 1, '7007', pg_temp.import_i1(), pg_temp.actor(), 'import', 'duplicate_loose'), 'stale',
  'E7: the UIR text changed after the preview (input_rev moved): stale, never applied');
update public.uir_mcdo_sends set input_rev = 1 where uir_id = pg_temp.uid(7);
select is(public.mcdo_import_apply_match(pg_temp.uid(7), 'queued', 1, '7007', pg_temp.import_i1(), pg_temp.actor(), 'import', 'duplicate_loose'), 'ok', 'E8: the claimed, proposed, still-current pair is applied');
select is((select state || '/' || duplicate_response_id from public.uir_mcdo_sends where uir_id = pg_temp.uid(7)), 'skipped_duplicate/7007', 'E9: the UIR is skipped_duplicate with the response id');
select is((select source || '/' || (import_row_id = (select id from public.mcdo_form_import_rows where import_id = pg_temp.import_i1() and response_id = '7007'))::text from public.mcdo_receipts where uir_id = pg_temp.uid(7)),
  'duplicate/true', 'E10: the receipt stays a duplicate receipt (CHECK unchanged) and remembers the import row that wrote it');
select is((select link_kind || '/' || proposal_outcome from public.mcdo_form_import_rows where import_id = pg_temp.import_i1() and response_id = '7007'), 'duplicate_loose/applied',
  'E11: the link carries its provenance (duplicate_loose) and the proposal is recorded as applied');
select is(public.mcdo_import_apply_match(pg_temp.uid(7), 'queued', 1, '7007', pg_temp.import_i1(), pg_temp.actor(), 'import', 'duplicate_loose'), 'stale', 'E12: applying the same pair twice is stale the second time');
select is(public.mcdo_loose_apply_finish(pg_temp.import_i1(), gen_random_uuid(), true, '{"applied": 1}'::jsonb), 'preview_replaced', 'E13: finish with a generation that is not the claimed one is refused');
select is(public.mcdo_loose_apply_finish(pg_temp.import_i1(), (select id from gen where tab = 'B'), true, '{"applied": "a long sentence about a person"}'::jsonb), 'invalid', 'E14: finish refuses a result object with free text');
select is(public.mcdo_loose_apply_finish(pg_temp.import_i1(), (select id from gen where tab = 'B'), true, '{"applied": 1, "stale": 0}'::jsonb), 'ok', 'E15: finish marks the generation applied');
select is(public.mcdo_loose_apply_claim(pg_temp.import_i1(), (select id from gen where tab = 'B'), pg_temp.actor()), 'already_applied', 'E16: an applied generation cannot be applied again');
select is((select loose ->> 'applied' from public.mcdo_form_imports where id = pg_temp.import_i1()), '1', 'E17: the provenance counts were merged into the import');

-- ================================================================================================================================
-- F. Uncertain is never mutated by a loose match; chain repeats are excluded; tier 1 is unchanged for both
-- ================================================================================================================================
create temp table gen2(id uuid);
insert into gen2 values (gen_random_uuid());
select is(public.mcdo_loose_preview_store(pg_temp.import_i1(), (select id from gen2), pg_temp.actor(), 1, pg_temp.loose_meta(), jsonb_build_array(
    pg_temp.pair('7002', 2, 1), pg_temp.pair('7003', 3, 1), pg_temp.pair('7009', 4, 1))), 'ok', 'F1: a new generation proposing an uncertain UIR and two chain rows is stored');
select is(public.mcdo_loose_apply_claim(pg_temp.import_i1(), (select id from gen2), pg_temp.actor()), 'ok', 'F2: and claimed');
select is(public.mcdo_import_apply_match(pg_temp.uid(2), 'uncertain', 1, '7002', pg_temp.import_i1(), pg_temp.actor(), 'import', 'duplicate_loose'), 'uncertain_refused',
  'F3: a loose match on an uncertain UIR is refused (it would become sent with a receipt nobody can undo)');
select is((select state || '/' || (select count(*) from public.mcdo_receipts where uir_id = pg_temp.uid(2))::text from public.uir_mcdo_sends where uir_id = pg_temp.uid(2)), 'uncertain/0',
  'F4: the uncertain UIR is still uncertain with no receipt');
select is((select coalesce(linked_uir_id::text, 'unlinked') from public.mcdo_form_import_rows where import_id = pg_temp.import_i1() and response_id = '7002'), 'unlinked', 'F5: and its response stays unlinked for the manual resolve');
select is(public.mcdo_import_apply_match(pg_temp.uid(3), 'queued', 1, '7003', pg_temp.import_i1(), pg_temp.actor(), 'import', 'duplicate_loose'), 'chain_excluded',
  'F6: a chain member whose chain holds a skipped_repeat row is excluded (a later anchor cannot suppress an earlier queued member)');
select is(public.mcdo_import_apply_match(pg_temp.uid(4), 'skipped_repeat', 1, '7009', pg_temp.import_i1(), pg_temp.actor(), 'import', 'duplicate_loose'), 'chain_excluded', 'F7: a skipped_repeat row itself is excluded');
select is((select count(*)::int from public.mcdo_receipts where uir_id in (pg_temp.uid(3), pg_temp.uid(4))), 0, 'F8: no receipt was written for either chain row');
select is((select string_agg(state, ',' order by uir_id) from public.uir_mcdo_sends where uir_id in (pg_temp.uid(3), pg_temp.uid(4))), 'queued,skipped_repeat', 'F9: both chain rows keep their state');
select is(public.mcdo_import_apply_match(pg_temp.uid(2), 'uncertain', 1, '7002', pg_temp.import_i1(), pg_temp.actor(), 'import'), 'ok',
  'F10: tier 1 (no p_link_kind) still resolves an uncertain UIR as before');
select is((select source from public.mcdo_receipts where uir_id = pg_temp.uid(2)), 'import_resolved', 'F11: with its import_resolved receipt');

-- ================================================================================================================================
-- G. Undo: the bulk undo proves the exact link; the single undo clears the import-row link
-- ================================================================================================================================
-- the happy path: uid(7) (E8) is a proven loose link of this import
-- #2784 R2-B1: a call without the preview id (the old app's four-argument call) is refused and changes nothing. Failure caught: it skips the generation check, so a delayed old-app undo
-- clears a link a later preview approved and requeues the report.
select is(public.mcdo_loose_undo_link(pg_temp.import_i1(), '7007', pg_temp.uid(7), pg_temp.actor()), 'changed', 'G0: deny: a four-argument (no preview id) undo of a proven loose link answers changed');
select is((select state from public.uir_mcdo_sends where uir_id = pg_temp.uid(7)) || '/' || (select count(*)::int from public.mcdo_receipts where uir_id = pg_temp.uid(7)) || '/'
  || (select link_kind from public.mcdo_form_import_rows where import_id = pg_temp.import_i1() and response_id = '7007'), 'skipped_duplicate/1/duplicate_loose',
  'G0a: and nothing moved: not requeued, the receipt and the link stay');
select is(public.mcdo_loose_undo_link(pg_temp.import_i1(), '7007', pg_temp.uid(7), pg_temp.actor(), pg_temp.pid('7007')), 'ok', 'G1: a proven loose link is undone (with the preview id the caller read)');
select is((select state from public.uir_mcdo_sends where uir_id = pg_temp.uid(7)), 'received', 'G2: the UIR is back to received (the engine re-decides it)');
select is((select count(*)::int from public.mcdo_receipts where uir_id = pg_temp.uid(7)), 0, 'G3: its duplicate receipt is gone');
select is((select coalesce(link_kind, 'none') || '/' || proposal_outcome from public.mcdo_form_import_rows where import_id = pg_temp.import_i1() and response_id = '7007'), 'none/undone',
  'G4: the response is unlinked and recorded as undone, so it can pair with its true UIR next time');
select is(public.mcdo_loose_undo_link(pg_temp.import_i1(), '7007', pg_temp.uid(7), pg_temp.actor(), pg_temp.pid('7007')), 'changed', 'G5: undoing it again is refused (changed since)');
-- #2721 (owner decision): the bulk undo is NOT a rejection (only a single clear from a report page is: G8b). Failure caught: undoing a whole import's links records every pair
-- (mcdo_clear_duplicate inserts it AND the undone trigger inserts it), so none of those pairs is ever proposed again and the admin cannot re-check them.
select is((select count(*)::int from public.mcdo_duplicate_rejections where response_id = '7007' and uir_id = pg_temp.uid(7)), 0, 'G5a: deny: the bulk undo leaves no rejection for the pair it undid');
select is(public.mcdo_import_apply_match(pg_temp.uid(7), 'received', null, '7007', pg_temp.import_i1(), pg_temp.actor(), 'import'), 'ok',
  'G5a2: and the pair is proposable again: the apply does not refuse it as pair_rejected');

-- the relink race: A's link is cleared, import B relinks the same UIR (tier 1), then A's bulk undo arrives
update public.uir_mcdo_sends set state = 'queued', ready_at = now() - interval '1 minute' where uir_id = pg_temp.uid(8);
select is(public.mcdo_loose_apply_finish(pg_temp.import_i1(), (select id from gen2), false, '{"applied": 0}'::jsonb), 'ok', 'G5b: the previous generation''s apply ends (a not-done finish frees the generation)');
create temp table gen3(id uuid);
insert into gen3 values (gen_random_uuid());
select is(public.mcdo_loose_preview_store(pg_temp.import_i1(), (select id from gen3), pg_temp.actor(), 1, pg_temp.loose_meta(), jsonb_build_array(pg_temp.pair('7008', 8, 1))), 'ok', 'G5c: a third generation proposes UIR 8');
select is(public.mcdo_loose_apply_claim(pg_temp.import_i1(), (select id from gen3), pg_temp.actor()), 'ok', 'G5d: and claims it');
select is(public.mcdo_import_apply_match(pg_temp.uid(8), 'queued', 1, '7008', pg_temp.import_i1(), pg_temp.actor(), 'import', 'duplicate_loose'), 'ok', 'G6: import 1 links UIR 8 loosely');
select is(public.mcdo_clear_duplicate(pg_temp.uid(8), null, pg_temp.actor(), 'admin cleared it on the UIR page', 'admin'), 'ok', 'G7: an admin clears that duplicate from the UIR page');
select is((select coalesce(linked_uir_id::text, 'unlinked') from public.mcdo_form_import_rows where import_id = pg_temp.import_i1() and response_id = '7008'), 'unlinked',
  'G8: clearing the duplicate also cleared import 1''s link (no stale link to relink over)');
-- #2399: the clear remembers the loose pair (the import row's own link is gone). Allow: service_role reads it; deny: anon and authenticated can neither read nor write it.
select is((select cleared_by::text from public.mcdo_duplicate_rejections where response_id = '7008' and uir_id = pg_temp.uid(8)), pg_temp.actor()::text,
  'G8b: clearing a loose duplicate records the (response, report) pair and who cleared it');
set local role service_role;
select lives_ok($$ select count(*) from public.mcdo_duplicate_rejections $$, 'G8c: service_role reads the cleared pairs (the preview needs them)');
reset role;
set local role anon;
select throws_ok($$ select count(*) from public.mcdo_duplicate_rejections $$, '42501', null, 'G8d: anon cannot read the cleared pairs');
reset role;
set local role authenticated;
select throws_ok($$ select count(*) from public.mcdo_duplicate_rejections $$, '42501', null, 'G8e: authenticated cannot read the cleared pairs');
select throws_ok($$ insert into public.mcdo_duplicate_rejections (response_id, uir_id) select '9999', uir_id from public.uir_mcdo_sends limit 1 $$, '42501', null,
  'G8f: authenticated cannot write a cleared pair');
reset role;
-- #2399 (R1-B2, R1-B3): the apply refuses the recorded pair itself, for a loose AND an exact (tier 1) link, with nothing written; an unrecorded pair (G9) still applies.
-- Failure caught: a later exact match, or a concurrent import whose preview predates the clear, links the pair the admin just cleared and sets the report aside again.
select is(public.mcdo_import_apply_match(pg_temp.uid(8), 'received', 1, '7008', pg_temp.import_i1(), pg_temp.actor(), 'import', 'duplicate_loose'), 'pair_rejected',
  'G8g: deny: a recorded pair is refused as a loose link');
select is(public.mcdo_import_apply_match(pg_temp.uid(8), 'received', null, '7008', pg_temp.import_i1(), pg_temp.actor(), 'import'), 'pair_rejected',
  'G8h: deny: the same recorded pair is refused as an exact (tier 1) link');
select is((select state from public.uir_mcdo_sends where uir_id = pg_temp.uid(8)) || '/' || (select count(*)::int from public.mcdo_receipts where uir_id = pg_temp.uid(8)),
  'received/0', 'G8i: the refused calls wrote nothing (the report is still received, no receipt)');
select is(public.mcdo_import_apply_match(pg_temp.uid(8), 'received', 1, '7108', 'f3000000-0000-4000-8000-000000000002', pg_temp.actor(), 'import'), 'ok', 'G9: import 2 relinks UIR 8 to its own response');
select is(public.mcdo_loose_undo_link(pg_temp.import_i1(), '7008', pg_temp.uid(8), pg_temp.actor(), pg_temp.pid('7008')), 'changed', 'G10: import 1''s bulk undo is refused (changed since)');
select is((select state || '/' || (select response_id from public.mcdo_receipts where uir_id = pg_temp.uid(8)) from public.uir_mcdo_sends where uir_id = pg_temp.uid(8)), 'skipped_duplicate/7108',
  'G11: import 2''s duplicate and receipt are intact');
select is((select link_kind from public.mcdo_form_import_rows where import_id = 'f3000000-0000-4000-8000-000000000002' and response_id = '7108'), 'duplicate', 'G12: and so is its link');

-- #2784 R1-B1: the bulk undo is bound to the link the caller read. Failure caught: two overlapping bulk undos, an admin re-checks and re-applies the same pair (same import row, response and
-- report, NEW preview id) before the delayed call that read the OLD link arrives; every other proof passes, so the delayed call would clear the newly approved link and requeue the report.
-- (G0 above is the old app's four-argument call: refused.)
create temp table gen_u(id uuid);
insert into gen_u values (gen_random_uuid());
update public.uir_mcdo_sends set state = 'skipped_duplicate', duplicate_response_id = '7010' where uir_id = pg_temp.uid(9);
insert into public.mcdo_receipts (response_id, uir_id, source, import_row_id)
  select '7010', pg_temp.uid(9), 'duplicate', id from public.mcdo_form_import_rows where import_id = pg_temp.import_i1() and response_id = '7010';
update public.mcdo_form_import_rows set linked_uir_id = pg_temp.uid(9), link_kind = 'duplicate_loose', preview_id = (select id from gen_u)
 where import_id = pg_temp.import_i1() and response_id = '7010';
select is(public.mcdo_loose_undo_link(pg_temp.import_i1(), '7010', pg_temp.uid(9), pg_temp.actor(), gen_random_uuid()), 'changed',
  'G12a: deny: a link re-applied under another preview id is not undone by a call that read the old one');
select is((select state from public.uir_mcdo_sends where uir_id = pg_temp.uid(9)) || '/' || (select count(*)::int from public.mcdo_receipts where uir_id = pg_temp.uid(9))
  || '/' || (select link_kind from public.mcdo_form_import_rows where import_id = pg_temp.import_i1() and response_id = '7010'),
  'skipped_duplicate/1/duplicate_loose', 'G12b: and nothing moved: the report is not requeued, its receipt and link stay');
select is(public.mcdo_loose_undo_link(pg_temp.import_i1(), '7010', pg_temp.uid(9), pg_temp.actor(), (select id from gen_u)), 'ok',
  'G12c: allow: the call that read this very link (same preview id) undoes it');
select is((select state from public.uir_mcdo_sends where uir_id = pg_temp.uid(9)) || '/' || (select count(*)::int from public.mcdo_receipts where uir_id = pg_temp.uid(9)),
  'received/0', 'G12d: and the report is requeued without its receipt');
select is((select count(*)::int from public.mcdo_duplicate_rejections where response_id = '7010' and uir_id = pg_temp.uid(9)), 0, 'G12e: with no rejection recorded for the pair');
-- back to the row's state before this block (G18b needs the row to BECOME undone again)
update public.mcdo_form_import_rows set proposal_outcome = null where import_id = pg_temp.import_i1() and response_id = '7010';

-- a legacy / foreign receipt: the row says duplicate_loose but the receipt was not written by this import row
update public.uir_mcdo_sends set state = 'skipped_duplicate', duplicate_response_id = '7010' where uir_id = pg_temp.uid(9);
insert into public.mcdo_receipts (response_id, uir_id, source, import_row_id) values ('7010', pg_temp.uid(9), 'duplicate', null);
update public.mcdo_form_import_rows set linked_uir_id = pg_temp.uid(9), link_kind = 'duplicate_loose' where import_id = pg_temp.import_i1() and response_id = '7010';
select is(public.mcdo_loose_undo_link(pg_temp.import_i1(), '7010', pg_temp.uid(9), pg_temp.actor(), pg_temp.pid('7010')), 'changed', 'G13: a receipt this link did not write is never deleted by the bulk undo');
select is((select count(*)::int from public.mcdo_receipts where uir_id = pg_temp.uid(9)), 1, 'G14: it is still there');
-- a tier-1 link is not a loose link
update public.mcdo_form_import_rows set link_kind = 'duplicate' where import_id = pg_temp.import_i1() and response_id = '7010';
select is(public.mcdo_loose_undo_link(pg_temp.import_i1(), '7010', pg_temp.uid(9), pg_temp.actor(), pg_temp.pid('7010')), 'changed', 'G15: the bulk undo leaves exact (tier 1) links alone');
-- the single undo (existing action) clears the duplicate but KEEPS a tier-1 link (the base behaviour): a cleared tier-1 match must not be re-applied
-- by the next cumulative workbook import, which skips a response that is still linked (alreadyLinked)
select is(public.mcdo_clear_duplicate(pg_temp.uid(9), null, pg_temp.actor(), 'tier 1 duplicate cleared', 'admin'), 'ok', 'G16: the single undo clears a tier-1 duplicate');
select is((select state from public.uir_mcdo_sends where uir_id = pg_temp.uid(9)), 'received', 'G16b: the UIR is back to received and its receipt is gone');
select is((select count(*)::int from public.mcdo_duplicate_rejections where uir_id = pg_temp.uid(9)), 0, 'G16c: a cleared tier-1 duplicate is not recorded as a rejected loose pair');
select is((select coalesce(linked_uir_id::text, 'unlinked') || '/' || coalesce(link_kind, 'none') from public.mcdo_form_import_rows where import_id = pg_temp.import_i1() and response_id = '7010'),
  pg_temp.uid(9)::text || '/duplicate',
  'G17: but the tier-1 link stays, so the next workbook import still sees the response as linked and does not re-apply it to the same UIR');
-- ...while the loose link of G7 was cleared (G8): only duplicate_loose links are unlinked

-- #2399 (R2-B1): a clear still running the OLD mcdo_clear_duplicate body during the migration marks the import row 'undone' but never inserts a rejection. Simulated by the
-- old body's own UPDATE (no rejection insert). Failure caught: that pair is missing from mcdo_duplicate_rejections, so a later import passes the rejection check and
-- sets the report aside again.
select is((select count(*)::int from public.mcdo_duplicate_rejections where uir_id = pg_temp.uid(9)), 0, 'G18a: precondition: UIR 9 has no recorded pair');
update public.mcdo_form_import_rows set proposal_kind = 'apply', preview_id = gen_random_uuid(), proposed_score = 0.9, proposed_margin = 0.5, proposal_algo = 1, proposed_input_rev = 1,
       proposed_uir_id = pg_temp.uid(9), linked_uir_id = null, link_kind = null, proposal_outcome = 'undone'
 where import_id = pg_temp.import_i1() and response_id = '7010';
select is((select count(*)::int from public.mcdo_duplicate_rejections where response_id = '7010' and uir_id = pg_temp.uid(9)), 1,
  'G18b: a row that becomes undone records its pair, whichever function did it');
select is(public.mcdo_import_apply_match(pg_temp.uid(9), 'received', null, '7010', pg_temp.import_i1(), pg_temp.actor(), 'import'), 'pair_rejected',
  'G18c: deny: the pair cleared by the old body is refused by a later import');
select is((select state from public.uir_mcdo_sends where uir_id = pg_temp.uid(9)), 'received', 'G18d: and the report stays received');

-- #2399 (R3-B1): an exact-match apply already running the OLD mcdo_import_apply_match body (no rejection check) waits on the migration's table lock and resumes after it: it writes
-- the receipt, sets the report to skipped_duplicate and links the import row (the UPDATE keeps proposal_outcome, so the undone trigger does not fire). Simulated by that body's
-- own three writes in one call. Failure caught: the recorded pair is applied after all (report set aside, link written); the refuse-link trigger raises and the whole call rolls back.
create function pg_temp.old_body_link(p_uir uuid, p_response text) returns text language plpgsql as $$
declare v_id bigint;
begin
  select id into v_id from public.mcdo_form_import_rows where import_id = pg_temp.import_i1() and response_id = p_response;
  insert into public.mcdo_receipts (response_id, uir_id, source, import_row_id) values (p_response, p_uir, 'duplicate', v_id);
  perform public.mcdo_patch_send(p_uir, 'skipped_duplicate', jsonb_build_object('duplicate_response_id', p_response));
  update public.mcdo_form_import_rows set linked_uir_id = p_uir, link_kind = 'duplicate', proposal_outcome = proposal_outcome where id = v_id;
  return 'linked';
end $$;
select is(pg_temp.try($q$select pg_temp.old_body_link(pg_temp.uid(9), '7010')$q$), 'ERR:P0001', 'G19a: deny: the old body''s link of a recorded pair is refused');
select is((select state from public.uir_mcdo_sends where uir_id = pg_temp.uid(9)), 'received', 'G19b: and its whole call rolled back: the report is still received');
select is((select count(*)::int from public.mcdo_receipts where uir_id = pg_temp.uid(9)), 0, 'G19c: with no receipt written');
select is((select linked_uir_id is null from public.mcdo_form_import_rows where import_id = pg_temp.import_i1() and response_id = '7010'), true, 'G19d: and the import row unlinked');
-- allow: an unrecorded pair still links (the old and the new body, tier 1 included, are unaffected)
select is(pg_temp.try($q$update public.mcdo_form_import_rows set linked_uir_id = pg_temp.uid(9), link_kind = 'duplicate' where import_id = 'f3000000-0000-4000-8000-000000000003' and response_id = '7301' returning 'linked'$q$), 'linked',
  'G19e: allow: a link to a pair that is not recorded is written');
update public.mcdo_form_import_rows set linked_uir_id = null, link_kind = null where import_id = 'f3000000-0000-4000-8000-000000000003' and response_id = '7301';

-- #2399 (R5-B1): an old-body exact-match apply that commits BEFORE the migration's cutover block links an import row but keeps proposal_outcome = 'undone'. The backfill
-- (R1-B4) must not record that pair: it would leave a committed link + receipt AND an active rejection for the same pair. The DO block cannot be called from here, so the
-- backfill's own SELECT is repeated between the markers below (a faithful copy; the scratch run replaces the block with the migration file itself).
-- R6-B1: the re-link may sit on ANOTHER import's row for the same response (rows are unique per import, rejections per response and report): 7304 is 'undone' in this import,
-- linked to the same report by import 4's row. Failure caught: the re-linked pair (7302, 7304) is recorded as rejected; the cleared and still-unlinked pair (7303) must still be recorded.
insert into public.mcdo_form_import_rows (import_id, response_id, store_number, agency, proposal_kind, preview_id, proposed_score, proposed_margin, proposal_algo, proposed_input_rev,
    proposed_uir_id, linked_uir_id, link_kind, proposal_outcome) values
  ('f3000000-0000-4000-8000-000000000003', '7302', '732', 'EAGLEWATCH', 'apply', gen_random_uuid(), 0.9, 0.5, 1, 1, pg_temp.uid(5), pg_temp.uid(5), 'duplicate', 'undone'),
  ('f3000000-0000-4000-8000-000000000003', '7303', '733', 'EAGLEWATCH', 'apply', gen_random_uuid(), 0.9, 0.5, 1, 1, pg_temp.uid(6), null, null, 'undone'),
  ('f3000000-0000-4000-8000-000000000003', '7304', '734', 'EAGLEWATCH', 'apply', gen_random_uuid(), 0.9, 0.5, 1, 1, pg_temp.uid(7), null, null, 'undone');
insert into public.mcdo_form_imports (id, filename, status) values ('f3000000-0000-4000-8000-000000000004', 'pgtap-lj-4.xlsx', 'finished');
insert into public.mcdo_form_import_rows (import_id, response_id, store_number, agency, link_kind, linked_uir_id)
  values ('f3000000-0000-4000-8000-000000000004', '7304', '734', 'EAGLEWATCH', 'duplicate', pg_temp.uid(7));
select is((select count(*)::int from public.mcdo_duplicate_rejections where response_id in ('7302', '7303', '7304')), 0, 'G20a: precondition: no pair is recorded yet');
-- >>> backfill
insert into public.mcdo_duplicate_rejections (response_id, uir_id)
select distinct i.response_id, i.proposed_uir_id
  from public.mcdo_form_import_rows i
  join public.guard_uirs g on g.id = i.proposed_uir_id
 where i.proposal_outcome = 'undone' and i.proposed_uir_id is not null
   and not exists (select 1 from public.mcdo_form_import_rows l where l.response_id = i.response_id and l.linked_uir_id = i.proposed_uir_id)
on conflict (response_id, uir_id) do nothing;
-- <<< backfill
select is((select count(*)::int from public.mcdo_duplicate_rejections where response_id = '7302'), 0, 'G20b: deny: a pair re-linked before the cutover is not recorded as rejected');
select is((select count(*)::int from public.mcdo_duplicate_rejections where response_id = '7303' and uir_id = pg_temp.uid(6)), 1, 'G20c: allow: a cleared pair that is still unlinked is recorded');
select is((select count(*)::int from public.mcdo_duplicate_rejections where response_id = '7304'), 0, 'G20d: deny: a pair re-linked by another import''s row is not recorded as rejected');
delete from public.mcdo_duplicate_rejections where response_id in ('7302', '7303', '7304');
delete from public.mcdo_form_import_rows where response_id in ('7302', '7303', '7304');
delete from public.mcdo_form_imports where id = 'f3000000-0000-4000-8000-000000000004';

-- ================================================================================================================================
-- H. Real roles. The new RPCs are service_role only; session roles cannot write the proposal columns; only an admin reads them
-- ================================================================================================================================
reset role;
set local role anon;
select throws_ok($$select public.mcdo_loose_preview_store(gen_random_uuid(), gen_random_uuid(), gen_random_uuid(), 1, '{}'::jsonb, '[]'::jsonb)$$, '42501', null, 'H1: anon cannot call mcdo_loose_preview_store');
select throws_ok($$select public.mcdo_loose_undo_link(gen_random_uuid(), 'x', gen_random_uuid(), gen_random_uuid())$$, '42501', null, 'H2: anon cannot call mcdo_loose_undo_link');
reset role;
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"a0000000-0000-4000-8000-0000000000b1","role":"authenticated"}', true);
select throws_ok($$select public.mcdo_loose_preview_store(gen_random_uuid(), gen_random_uuid(), gen_random_uuid(), 1, '{}'::jsonb, '[]'::jsonb)$$, '42501', null, 'H3: even an admin session cannot call mcdo_loose_preview_store');
select throws_ok($$select public.mcdo_loose_apply_claim(gen_random_uuid(), gen_random_uuid(), gen_random_uuid())$$, '42501', null, 'H4: or mcdo_loose_apply_claim');
select throws_ok($$select public.mcdo_loose_apply_finish(gen_random_uuid(), gen_random_uuid(), true, '{}'::jsonb)$$, '42501', null, 'H5: or mcdo_loose_apply_finish');
select throws_ok($$select public.mcdo_loose_undo_link(gen_random_uuid(), 'x', gen_random_uuid(), gen_random_uuid())$$, '42501', null, 'H6: or mcdo_loose_undo_link');
select throws_ok($$select public.mcdo_import_apply_match(gen_random_uuid(), 'queued', 1, 'x', gen_random_uuid(), gen_random_uuid(), 'import', 'duplicate_loose')$$, '42501', null,
  'H7: or the 8-argument mcdo_import_apply_match');
select throws_ok($$update public.mcdo_form_import_rows set proposed_uir_id = gen_random_uuid()$$, '42501', null, 'H8: an admin session cannot write the proposal columns (service role only)');
select throws_ok($$update public.mcdo_form_imports set loose_apply_state = 'applied'$$, '42501', null, 'H9: nor the apply claim');
select throws_ok($$update public.mcdo_receipts set import_row_id = 1$$, '42501', null, 'H10: nor the receipt''s import_row_id');
select cmp_ok((select count(*)::int from public.mcdo_form_import_rows where proposal_kind is not null), '>', 0, 'H11: an admin reads the proposals (the preview screen needs them)');
select cmp_ok((select count(*)::int from public.mcdo_form_imports where loose_preview_id is not null), '>', 0, 'H12: and the preview generation of an import');
select set_config('request.jwt.claims', '{"sub":"a0000000-0000-4000-8000-0000000000b2","role":"authenticated"}', true);
select is((select count(*)::int from public.mcdo_form_import_rows), 0, 'H13: a guard session reads no import row at all');
select is((select count(*)::int from public.mcdo_form_imports), 0, 'H14: and no import');
reset role;
set local role service_role;
select is(public.mcdo_loose_apply_claim('f3000000-0000-4000-8000-0000000000ff', gen_random_uuid(), 'a0000000-0000-4000-8000-0000000000b3'), 'unknown_import', 'H15: service_role can call the generation RPCs');
select is(public.mcdo_loose_undo_link('f3000000-0000-4000-8000-000000000001', '9999', 'b3000000-0000-4000-8000-000000000001', 'a0000000-0000-4000-8000-0000000000b3'), 'changed', 'H16: and the undo RPC');
select is(public.mcdo_import_apply_match('b3000000-0000-4000-8000-000000000001', 'queued', 1, '9999', 'f3000000-0000-4000-8000-000000000001', 'a0000000-0000-4000-8000-0000000000b3', 'import', 'duplicate_loose'), 'stale', 'H17: and the 8-argument apply (a refusal, not a permission error)');
reset role;
-- #2721: the replaced bulk-undo function keeps its grants and its pinned search_path, and the table gains no delete grant (only the DEFINER function deletes)
select ok(has_function_privilege('service_role', 'public.mcdo_loose_undo_link(uuid,text,uuid,uuid,uuid)', 'execute')
  and not has_function_privilege('anon', 'public.mcdo_loose_undo_link(uuid,text,uuid,uuid,uuid)', 'execute')
  and not has_function_privilege('authenticated', 'public.mcdo_loose_undo_link(uuid,text,uuid,uuid,uuid)', 'execute')
  and not exists (select 1 from pg_proc q, aclexplode(q.proacl) a where q.oid = 'public.mcdo_loose_undo_link(uuid,text,uuid,uuid,uuid)'::regprocedure and a.grantee = 0),
  'H18: mcdo_loose_undo_link is still service_role only');
select ok((select prosecdef and exists (select 1 from unnest(proconfig) c where c like 'search_path=%') from pg_proc where oid = 'public.mcdo_loose_undo_link(uuid,text,uuid,uuid,uuid)'::regprocedure),
  'H19: and still SECURITY DEFINER with a pinned search_path');
select ok(not has_table_privilege('service_role', 'public.mcdo_duplicate_rejections', 'delete') and not has_table_privilege('authenticated', 'public.mcdo_duplicate_rejections', 'delete'),
  'H20: deny: neither service_role nor a session role can delete a recorded rejection directly');

select * from finish();
rollback;
