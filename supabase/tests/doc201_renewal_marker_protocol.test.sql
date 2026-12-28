-- Proof for migrations 20270107100000 .. 20270107100300 and 20270121100300 (#2619 PR-1, #2629, #2664): the renewal marker protocol's first slice: the marker lock and release helpers, the
-- cleanup wrapper, the already_current closer's ownership checks, the import's step 5 helper (staging fence, status-aware marker clear, clear-only mode).
-- Run by `supabase test db`; everything rolls back, synthetic fixtures only (.invalid addresses, fixed UUIDs). Two-session races: scripts/sql-arms/20270107100000-doc201-marker-protocol.mjs.
--
--   S  privileges and settings (deny: nobody but service_role reaches the wrapper / closer, nobody at all reaches the helpers; allow: service_role does)
--   W  doc201_clear_renewal_marker: releases rejected / withdrawn only (an approved submission is mid-copy, a pending one was reopened)
--   C  doc201_close_submission_already_current: no_longer_holds / changed write and carry nothing; the ok path still closes and carries
--   F  the staging fence: the text forms PostgREST emits all match; one microsecond off does not
--   I  doc201_apply_import_writes step 5: confirm / keep / clear by status, the clear-only call, and the result as the OLD caller reads it
--   R  a rejected / withdrawn submission's marker is released like the reject cleanup (bare stub deleted); a request without fences uses the staged plan's
--   U  #2664: the import confirms a pending submission only when its OWN (employee, type) record already carries its marker (it stays pending otherwise)
--   T  #2664 R5-B2/R5-B3: doc201_stamp_renewal_marker (20270121100300): stamps only a PENDING submission, never over a live submission's marker (a stale one, 20270227100200, is taken over), never a stub for a decided one
begin;
create extension if not exists pgtap with schema extensions;
select plan(111);

create function pg_temp.uid(n int) returns uuid language sql immutable as $$ select ('d0c24b00-0000-4000-b000-' || lpad(to_hex(n), 12, '0'))::uuid $$;
create function pg_temp.eid(n int) returns uuid language sql immutable as $$ select ('d0c24b00-0000-4000-9000-' || lpad(to_hex(n), 12, '0'))::uuid $$;
create function pg_temp.sid(n int) returns uuid language sql immutable as $$ select ('d0c24b00-0000-4000-a000-' || lpad(to_hex(n), 12, '0'))::uuid $$;
create function pg_temp.ta() returns uuid language sql immutable as $$ select 'd0c24b00-0000-4000-8000-00000000a001'::uuid $$;
create function pg_temp.tl() returns uuid language sql stable as $$ select id from public.document_types where key = 'security_license' $$;
create function pg_temp.today() returns date language sql stable as $$ select (now() at time zone 'Asia/Manila')::date $$;

insert into auth.users (id, email, aud, role) values (pg_temp.uid(1), 'pgtap-mp-1@pgtap.invalid', 'authenticated', 'authenticated');
update public.profiles set roles = array['admin'], status = 'active', full_name = 'MP Admin' where id = pg_temp.uid(1);
insert into public.clients (id, name) values ('d0c24b00-0000-4000-8000-0000000000d1', 'pgTAP MP Client');
insert into public.detachments (id, name, area, city, client_id, start_date)
values ('d0c24b00-0000-4000-8000-000000000001', 'pgTAP MP D1', 'NCR', 'Pgtap City', 'd0c24b00-0000-4000-8000-0000000000d1', '2025-01-01');
-- open types, like every type renewed today (a new type is HR-only unless said otherwise)
insert into public.document_types (id, key, label, requires_expiry, hr_only) values (pg_temp.ta(), 'pgtap_mp_a', 'pgTAP MP A', true, false);
insert into public.employees (id, employee_type, status, detachment_id, first_name, last_name)
select pg_temp.eid(n), 'guard', 'on_duty', 'd0c24b00-0000-4000-8000-000000000001', 'pgtap', 'mp-' || n from generate_series(1, 50) n;
insert into public.employees (id, employee_type, status, detachment_id, first_name, last_name)
select pg_temp.eid(n), 'guard', 'on_duty', 'd0c24b00-0000-4000-8000-000000000001', 'pgtap', 'mp-' || n from generate_series(96, 97) n;
insert into public.doc201_import_batches (id, status, commit_plan, commit_started_at)
values ('d0c24b00-0000-4000-c000-000000000001', 'preview', '{}'::jsonb, '2026-10-30 10:00:00+00');

create function pg_temp.sub(n int, emp int, status text default 'pending', typ uuid default null) returns void language sql as
  $$ insert into public.doc201_renewal_submissions (id, employee_id, document_type_id, detachment_id, status, proposed_expiry, file_path, submitted_by)
     values (pg_temp.sid(n), pg_temp.eid(emp), coalesce(typ, pg_temp.ta()), 'd0c24b00-0000-4000-8000-000000000001', status, '2031-01-01', 'renewals/pgtap-mp-' || n, pg_temp.uid(1)) $$;
-- a record of (emp, type) carrying the marker of submission `marker`; expiry null + nothing else = a bare stub
create function pg_temp.rec(emp int, marker int, expiry date default null, remarks text default null, typ uuid default null) returns void language sql as
  $$ insert into public.employee_document_records (employee_id, document_type_id, expiry_date, remarks, pending_renewal_id)
     values (pg_temp.eid(emp), coalesce(typ, pg_temp.ta()), expiry, remarks, case when marker is null then null else pg_temp.sid(marker) end) $$;
create function pg_temp.marker(emp int, typ uuid default null) returns text language sql as
  $$ select coalesce((select coalesce(pending_renewal_id::text, 'null') from public.employee_document_records
                       where employee_id = pg_temp.eid(emp) and document_type_id = coalesce(typ, pg_temp.ta())), 'norow') $$;
create function pg_temp.status(n int) returns text language sql as $$ select status from public.doc201_renewal_submissions where id = pg_temp.sid(n) $$;
create function pg_temp.ledger(emp int) returns bigint language sql as $$ select count(*) from public.doc201_hard_copy_receipts where employee_id = pg_temp.eid(emp) $$;
create function pg_temp.imp(extra jsonb) returns jsonb language sql as $$
  select public.doc201_apply_import_writes(jsonb_build_object('batchId', 'd0c24b00-0000-4000-c000-000000000001'::uuid, 'claimedAt', '2026-10-30 10:00:00+00'::timestamptz,
    'userId', pg_temp.uid(1), 'lescTypeId', pg_temp.tl()) || extra) $$;
create function pg_temp.ids(variadic n int[]) returns jsonb language sql as $$ select coalesce(jsonb_agg(pg_temp.sid(x)), '[]'::jsonb) from unnest(n) x $$;
-- the text PostgREST emits for a timestamptz column
create function pg_temp.rest_ts(n int) returns text language sql as $$ select to_json(updated_at) #>> '{}' from public.doc201_renewal_submissions where id = pg_temp.sid(n) $$;

-- ---- S. privileges and settings ----------------------------------------------------------------------------------------------
select ok(not has_function_privilege('anon', 'public.doc201_marker_lock(uuid,uuid)', 'EXECUTE') and not has_function_privilege('authenticated', 'public.doc201_marker_lock(uuid,uuid)', 'EXECUTE')
          and not has_function_privilege('service_role', 'public.doc201_marker_lock(uuid,uuid)', 'EXECUTE'), 'S1. doc201_marker_lock: no EXECUTE for anon, authenticated or service_role');
select ok(not has_function_privilege('anon', 'public.doc201_marker_release_row(uuid,uuid,text[])', 'EXECUTE') and not has_function_privilege('authenticated', 'public.doc201_marker_release_row(uuid,uuid,text[])', 'EXECUTE')
          and not has_function_privilege('service_role', 'public.doc201_marker_release_row(uuid,uuid,text[])', 'EXECUTE'), 'S2. doc201_marker_release_row: no EXECUTE for anyone');
select ok(not has_function_privilege('anon', 'public.doc201_import_marker_locks(jsonb)', 'EXECUTE') and not has_function_privilege('authenticated', 'public.doc201_import_marker_locks(jsonb)', 'EXECUTE')
          and not has_function_privilege('service_role', 'public.doc201_import_marker_locks(jsonb)', 'EXECUTE'), 'S3. doc201_import_marker_locks: no EXECUTE for anyone');
select ok(not has_function_privilege('anon', 'public.doc201_import_confirm_step(jsonb)', 'EXECUTE') and not has_function_privilege('authenticated', 'public.doc201_import_confirm_step(jsonb)', 'EXECUTE')
          and not has_function_privilege('service_role', 'public.doc201_import_confirm_step(jsonb)', 'EXECUTE'), 'S4. doc201_import_confirm_step: no EXECUTE for anyone');
select ok(has_function_privilege('service_role', 'public.doc201_clear_renewal_marker(uuid)', 'EXECUTE') and not has_function_privilege('anon', 'public.doc201_clear_renewal_marker(uuid)', 'EXECUTE')
          and not has_function_privilege('authenticated', 'public.doc201_clear_renewal_marker(uuid)', 'EXECUTE'), 'S5. the cleanup wrapper: service_role only');
select ok(has_function_privilege('service_role', 'public.doc201_close_submission_already_current(uuid,uuid,date,date,bigint)', 'EXECUTE')
          and not has_function_privilege('anon', 'public.doc201_close_submission_already_current(uuid,uuid,date,date,bigint)', 'EXECUTE')
          and not has_function_privilege('authenticated', 'public.doc201_close_submission_already_current(uuid,uuid,date,date,bigint)', 'EXECUTE'), 'S6. the closer: service_role only');
select is((select proconfig from pg_proc where oid = 'public.doc201_clear_renewal_marker(uuid)'::regprocedure), array['search_path=public'], 'S7. wrapper keeps SET search_path = public');
select is((select proconfig from pg_proc where oid = 'public.doc201_import_confirm_step(jsonb)'::regprocedure), array['search_path=public'], 'S8. confirm step: search_path only (inherits the import''s 120s)');
select is((select proconfig from pg_proc where oid = 'public.doc201_import_marker_locks(jsonb)'::regprocedure), array['search_path=public'], 'S9. marker locks: search_path only');
select is((select proconfig from pg_proc where oid = 'public.doc201_close_submission_already_current(uuid,uuid,date,date,bigint)'::regprocedure),
          array['search_path=public', 'lock_timeout=10s', 'statement_timeout=30s'], 'S10. the closer keeps its three SETs');
select is((select proconfig from pg_proc where oid = 'public.doc201_apply_import_writes(jsonb)'::regprocedure), array['search_path=public', 'statement_timeout=120s'], 'S11. the import keeps its two SETs');
set local role authenticated;
select throws_ok($$ select public.doc201_clear_renewal_marker('d0c24b00-0000-4000-a000-000000000001') $$, '42501', null, 'S12. a signed-in user cannot call the wrapper');
select throws_ok($$ select public.doc201_marker_lock('d0c24b00-0000-4000-9000-000000000001', 'd0c24b00-0000-4000-8000-00000000a001') $$, '42501', null, 'S13. ... nor the internal lock');
reset role;

-- ---- W. the cleanup wrapper ---------------------------------------------------------------------------------------------------
select pg_temp.sub(1, 1, 'approved'); select pg_temp.rec(1, 1);
select is(public.doc201_clear_renewal_marker(pg_temp.sid(1)), 0, 'W1. an APPROVED submission (mid-copy): nothing released');
select is(pg_temp.marker(1), pg_temp.sid(1)::text, 'W1b. ... its marker (and stub) stay: the key stays busy');
select pg_temp.sub(2, 2, 'pending'); select pg_temp.rec(2, 2);
select is(public.doc201_clear_renewal_marker(pg_temp.sid(2)), 0, 'W2. a PENDING (reopened) submission: nothing released');
select is(pg_temp.marker(2), pg_temp.sid(2)::text, 'W2b. ... its marker stays');
select pg_temp.sub(3, 3, 'rejected'); select pg_temp.rec(3, 3);
select is(public.doc201_clear_renewal_marker(pg_temp.sid(3)), 1, 'W3. a REJECTED submission: the bare stub is deleted');
select is(pg_temp.marker(3), 'norow', 'W3b. ... the record is gone');
select pg_temp.sub(4, 4, 'withdrawn'); select pg_temp.rec(4, 4, '2031-05-05');
select is(public.doc201_clear_renewal_marker(pg_temp.sid(4)), 1, 'W4. a WITHDRAWN submission whose record holds an expiry: the marker is cleared');
select is(pg_temp.marker(4), 'null', 'W4b. ... and the record is kept');
select pg_temp.sub(5, 5, 'rejected'); select pg_temp.rec(5, 5, null, 'seen in person');
select is(public.doc201_clear_renewal_marker(pg_temp.sid(5)), 1, 'W5. a remarks-only record counts as filled: kept, marker cleared');
select is(pg_temp.marker(5), 'null', 'W5b. ... record kept');
select pg_temp.sub(6, 6, 'confirmed_by_import'); select pg_temp.rec(6, 6, '2031-01-01');
select is(public.doc201_clear_renewal_marker(pg_temp.sid(6)), 0, 'W6. a confirmed submission is not the cleanup''s business (status IN rejected / withdrawn only)');

-- ---- C. the closer -----------------------------------------------------------------------------------------------------------------
-- a promise on the submission row, so that a carry would leave ledger rows behind
create function pg_temp.setp(n int) returns jsonb language sql as
  $$ select public.doc201_set_submission_promise(pg_temp.sid(n), 'will_submit', pg_temp.today() + 7, 'guard', (select employee_id from public.doc201_renewal_submissions where id = pg_temp.sid(n)), null, pg_temp.uid(1), pg_temp.today()) $$;
create function pg_temp.close(n int, cur date) returns jsonb language sql as
  $$ select public.doc201_close_submission_already_current(pg_temp.sid(n), pg_temp.uid(1), '2031-01-01', cur) $$;
select pg_temp.sub(10, 10); select pg_temp.rec(10, null, '2031-01-01'); select pg_temp.setp(10);
select is(pg_temp.close(10, '2031-01-01') ->> 'status', 'no_longer_holds', 'C1. the record carries NO marker (hand-cleared): no_longer_holds');
select is(pg_temp.status(10), 'pending', 'C1b. ... the submission stays pending');
select is(pg_temp.ledger(10), 0::bigint, 'C1c. ... and nothing was carried');
select pg_temp.sub(11, 11); select pg_temp.rec(11, 11, '2031-01-01'); select pg_temp.setp(11);
select is(pg_temp.close(11, '2032-02-02') ->> 'status', 'changed', 'C2. the record expiry is not the one the caller read: changed');
select is(pg_temp.status(11) || '/' || pg_temp.marker(11), 'pending/' || pg_temp.sid(11)::text, 'C2b. ... still pending, marker kept');
select is(pg_temp.ledger(11), 0::bigint, 'C2c. ... nothing carried');
update public.employees set license_expiry_date = '2031-01-01' where id = pg_temp.eid(12);
select pg_temp.sub(12, 12, 'pending', pg_temp.tl()); select pg_temp.rec(12, 12, null, null, pg_temp.tl()); select pg_temp.setp(12);
select is(pg_temp.close(12, '2030-01-01') ->> 'status', 'changed', 'C3. LESC: the licence column differs from what the caller read: changed');
select is(pg_temp.status(12) || '/' || pg_temp.ledger(12)::text, 'pending/0', 'C3b. ... pending, nothing carried');
select pg_temp.sub(13, 13); select pg_temp.rec(13, 13, '2031-01-01'); select pg_temp.setp(13);
select is(pg_temp.close(13, '2031-01-01') ->> 'status', 'ok', 'C4. control: the same close with the right expiry and the marker held succeeds');
select ok(pg_temp.ledger(13) > 0 and pg_temp.status(13) = 'confirmed_by_import' and pg_temp.marker(13) = 'null', 'C4b. ... it claims, clears the marker (record kept) and carries');
-- the optional revision fence (fifth argument): a pending row at another revision (rejected and reopened after the approver's check) is not closed
select pg_temp.sub(90, 96); select pg_temp.rec(96, 90, '2031-01-01'); select pg_temp.setp(90);
select is(public.doc201_close_submission_already_current(pg_temp.sid(90), pg_temp.uid(1), '2031-01-01', '2031-01-01',
            (select rev - 1 from public.doc201_renewal_submissions where id = pg_temp.sid(90))) ->> 'status', 'rev_changed', 'C7. the revision the caller loaded is not the row''s: rev_changed');
select is(pg_temp.status(90) || '/' || pg_temp.marker(96) || '/' || pg_temp.ledger(96)::text, 'pending/' || pg_temp.sid(90)::text || '/0', 'C7b. ... still pending, marker kept, nothing carried');
select is(public.doc201_close_submission_already_current(pg_temp.sid(90), pg_temp.uid(1), '2031-01-01', '2031-01-01',
            (select rev from public.doc201_renewal_submissions where id = pg_temp.sid(90))) ->> 'status', 'ok', 'C7c. control: the row''s own revision closes it');
select is(pg_temp.status(90), 'confirmed_by_import', 'C7d. ... confirmed');
select pg_temp.sub(91, 97);
select is((select rev from public.v_doc201_renewal_submissions where id = pg_temp.sid(91)), (select rev from public.doc201_renewal_submissions where id = pg_temp.sid(91)), 'C8. the Renewals view carries rev (read with the shown fields)');
select pg_temp.sub(14, 14); select pg_temp.rec(14, 14);
select is(pg_temp.close(14, null) ->> 'status', 'ok', 'C5. a bare stub with the marker closes');
select is(pg_temp.marker(14), 'norow', 'C5b. ... and is deleted');
select pg_temp.sub(15, 15); select pg_temp.rec(15, 15, null, 'seen in person');
select is(pg_temp.close(15, null) ->> 'status', 'ok', 'C6. a remarks-only stub closes');
select is(pg_temp.marker(15), 'null', 'C6b. ... and is KEPT (the five-column stub rule; the old four-column rule deleted it)');
select pg_temp.sub(16, 16, 'rejected'); select pg_temp.rec(16, null, '2031-01-01');
select is(pg_temp.close(16, '2031-01-01') ->> 'status', 'already_decided', 'C7. a decided submission stays already_decided (not no_longer_holds)');

-- ---- F. the staging fence text forms ----------------------------------------------------------------------------------------
-- three submissions whose updated_at has 2, 0 and 6 fractional digits (PostgREST trims trailing zeros: ...00.12+00:00 / ...00+00:00 / ...00.123456+00:00)
select pg_temp.sub(n, n) from generate_series(20, 23) n;
select pg_temp.rec(n, n, '2031-01-01') from generate_series(20, 23) n;
update public.doc201_renewal_submissions set updated_at = '2026-11-27 10:00:00.120000+00' where id = pg_temp.sid(20);
update public.doc201_renewal_submissions set updated_at = '2026-11-27 10:00:00+00' where id = pg_temp.sid(21);
update public.doc201_renewal_submissions set updated_at = '2026-11-27 10:00:00.123456+00' where id = pg_temp.sid(22);
update public.doc201_renewal_submissions set updated_at = '2026-11-27 10:00:00.123456+00' where id = pg_temp.sid(23);
select is(pg_temp.rest_ts(20), '2026-11-27T10:00:00.12+00:00', 'F0. the REST form of .120000 is the trimmed ...00.12+00:00 (what the fence stores verbatim)');
select is(pg_temp.imp(jsonb_build_object('confirmSubmissionIds', pg_temp.ids(20), 'confirmSubmissionFences', jsonb_build_object(pg_temp.sid(20)::text, pg_temp.rest_ts(20))))->>'confirmed', '1',
          'F1. a two-digit fraction (...00.12+00:00) matches: confirmed');
select is(pg_temp.imp(jsonb_build_object('confirmSubmissionIds', pg_temp.ids(21), 'confirmSubmissionFences', jsonb_build_object(pg_temp.sid(21)::text, pg_temp.rest_ts(21))))->>'confirmed', '1',
          'F2. a whole second (...00+00:00) matches');
select is(pg_temp.imp(jsonb_build_object('confirmSubmissionIds', pg_temp.ids(22), 'confirmSubmissionFences', jsonb_build_object(pg_temp.sid(22)::text, pg_temp.rest_ts(22))))->>'confirmed', '1',
          'F3. six digits match');
create temp table f4 as select pg_temp.imp(jsonb_build_object('confirmSubmissionIds', pg_temp.ids(23),
  'confirmSubmissionFences', jsonb_build_object(pg_temp.sid(23)::text, '2026-11-27T10:00:00.123457+00:00'))) as r;
select is((select r->>'confirmed' || '/' || (r->>'fenceSkipped') from f4), '0/1', 'F4. ONE microsecond off: not confirmed, counted as fenceSkipped');
select is(pg_temp.status(23) || '/' || pg_temp.marker(23), 'pending/' || pg_temp.sid(23)::text, 'F4b. ... the submission stays pending and KEEPS its marker (the reopened-after-staging case)');

-- ---- I. import step 5 by status ----------------------------------------------------------------------------------------------------
select pg_temp.sub(30, 30, 'rejected'); select pg_temp.rec(30, 30, '2031-01-01');
select pg_temp.sub(31, 31, 'pending'); select pg_temp.rec(31, 31, '2031-01-01');
select pg_temp.sub(32, 32, 'approved'); select pg_temp.rec(32, 32, '2031-01-01');
create temp table i1 as select pg_temp.imp(jsonb_build_object('confirmSubmissionIds', '[]'::jsonb, 'clearMarkerSubmissionIds', pg_temp.ids(30, 31, 32))) as r;
select is((select r->>'confirmed' from i1), '0', 'I1. a clear-only call confirms nothing');
select is(pg_temp.marker(30), 'null', 'I1b. ... a REJECTED id''s stale marker is cleared (#2629: the old retry dropped it)');
select is(pg_temp.marker(31), pg_temp.sid(31)::text, 'I1c. ... a PENDING (reopened) id keeps its marker');
select is(pg_temp.marker(32), pg_temp.sid(32)::text, 'I1d. ... an APPROVED id (mid-copy) keeps its marker');
select is(pg_temp.status(30) || '/' || pg_temp.status(31) || '/' || pg_temp.status(32), 'rejected/pending/approved', 'I1e. ... no status moved');
select pg_temp.sub(33, 33, 'approved'); select pg_temp.rec(33, 33, '2031-01-01');
select pg_temp.imp(jsonb_build_object('confirmSubmissionIds', pg_temp.ids(33)));
select is(pg_temp.status(33) || '/' || pg_temp.marker(33), 'approved/' || pg_temp.sid(33)::text, 'I2. an approved id in the CONFIRM list is not confirmed and keeps its marker (the 0105 body cleared it mid-copy)');
select pg_temp.sub(34, 34, 'pending'); select pg_temp.rec(34, 34, '2031-01-01');
create temp table i3 as select pg_temp.imp(jsonb_build_object('confirmSubmissionIds', pg_temp.ids(34))) as r;
select is(pg_temp.status(34) || '/' || pg_temp.marker(34), 'confirmed_by_import/null', 'I3. the plain path (no fence): a pending id is confirmed and its marker cleared');
-- the OLD caller reads only confirmed / markersSkipped / confirmedIds
select is((select jsonb_build_object('c', r->'confirmed', 'm', r->'markersSkipped', 'ids', r->'confirmedIds') from i3),
          jsonb_build_object('c', 1, 'm', 0, 'ids', jsonb_build_array(pg_temp.sid(34))), 'I4. the keys the deployed caller reads keep their meaning');
select is((select r->'skippedMarkerIds' from i3), '[]'::jsonb, 'I4b. ... and the new keys are empty on the plain path');
select is((select r->'fenceSkipped' from i3), '0'::jsonb, 'I4c. ... fenceSkipped 0');
select pg_temp.sub(35, 35, 'rejected'); select pg_temp.rec(35, 35, '2031-01-01');
select is(pg_temp.imp(jsonb_build_object('confirmSubmissionIds', pg_temp.ids(35)))->>'confirmed', '0', 'I5. a rejected id in the confirm list is not confirmed');
select is(pg_temp.marker(35), 'null', 'I5b. ... but its stale marker is cleared');

-- ---- R. the import releases a rejected / withdrawn marker like the reject cleanup; a request without fences uses the staged plan's -----------------
-- R1-B3: a licence import writes the expiry to employees, so the Security License stub of a rejected renewal is still a bare five-column stub. The import
-- may win the marker lock before the cleanup: the stub must go either way (it used to be left, marker-less, only when the import ran first).
select pg_temp.sub(36, 36, 'rejected', pg_temp.tl()); select pg_temp.rec(36, 36, null, null, pg_temp.tl());
select pg_temp.sub(37, 37, 'rejected'); select pg_temp.rec(37, 37, null, 'seen in person');
select pg_temp.sub(38, 38, 'withdrawn'); select pg_temp.rec(38, 38);
select pg_temp.imp(jsonb_build_object('confirmSubmissionIds', pg_temp.ids(36, 37), 'clearMarkerSubmissionIds', pg_temp.ids(38)));
select is(pg_temp.marker(36, pg_temp.tl()), 'norow', 'R1. a REJECTED Security License bare stub is DELETED by the import (as the reject cleanup does), not left marker-less');
select is(pg_temp.marker(37), 'null', 'R1b. ... a rejected record with content (remarks) is KEPT, its marker nulled');
select is(pg_temp.marker(38), 'norow', 'R1c. ... a WITHDRAWN bare stub is deleted too (clear-only list)');
-- R1-B4: the plan staged by the new app holds a fence; a request from an older worker carries none (the key is absent)
update public.doc201_import_batches set commit_plan = jsonb_build_object('confirmedSubmissionFences', jsonb_build_object(
  pg_temp.sid(40)::text, '2026-01-01T00:00:00+00:00', pg_temp.sid(42)::text, '2026-11-27T10:00:00.123456+00:00'))
 where id = 'd0c24b00-0000-4000-c000-000000000001';
select pg_temp.sub(40, 40); select pg_temp.rec(40, 40, '2031-01-01');
select pg_temp.sub(41, 41); select pg_temp.rec(41, 41, '2031-01-01');
select pg_temp.sub(42, 42); select pg_temp.rec(42, 42, '2031-01-01');
update public.doc201_renewal_submissions set updated_at = '2026-11-27 10:00:00.123456+00' where id = pg_temp.sid(42);
create temp table r2 as select pg_temp.imp(jsonb_build_object('confirmSubmissionIds', pg_temp.ids(40, 41, 42))) as r;
select is(pg_temp.status(40) || '/' || pg_temp.marker(40), 'pending/' || pg_temp.sid(40)::text, 'R2. a request WITHOUT confirmSubmissionFences keeps the stored fence: a submission that moved since staging is NOT confirmed and keeps its marker');
select is((select r->>'fenceSkipped' from r2), '1', 'R2b. ... counted as fenceSkipped');
select is(pg_temp.status(41), 'confirmed_by_import', 'R2c. ... an id the stored plan holds no fence for is confirmed as before');
select is(pg_temp.status(42), 'confirmed_by_import', 'R2d. ... an id whose stored fence still matches is confirmed');
-- legacy plan: nothing stored, nothing in the request: unfenced, as the plans staged before the fence behaved
update public.doc201_import_batches set commit_plan = '{}'::jsonb where id = 'd0c24b00-0000-4000-c000-000000000001';
select pg_temp.sub(43, 43); select pg_temp.rec(43, 43, '2031-01-01');
select pg_temp.imp(jsonb_build_object('confirmSubmissionIds', pg_temp.ids(43)));
select is(pg_temp.status(43), 'confirmed_by_import', 'R3. a legacy plan (no stored fences) with a request without fences still confirms');

-- R2-B2: a rejected submission's marker displaced onto ANOTHER type's record (a hand type change): the import holds K only for the submission's type, so
-- it may only null that marker, never delete the other type's bare stub (the release rule is for the canonical record).
insert into public.document_types (id, key, label, requires_expiry, hr_only) values ('d0c24b00-0000-4000-8000-00000000a002', 'pgtap_mp_b', 'pgTAP MP B', true, false);
select pg_temp.sub(50, 50, 'rejected'); select pg_temp.rec(50, 50, null, null, 'd0c24b00-0000-4000-8000-00000000a002');
select pg_temp.imp(jsonb_build_object('confirmSubmissionIds', '[]'::jsonb, 'clearMarkerSubmissionIds', pg_temp.ids(50)));
select is(pg_temp.marker(50, 'd0c24b00-0000-4000-8000-00000000a002'), 'null',
          'R4. a rejected marker displaced onto another type''s bare stub: only the marker is nulled, the other type''s record is NOT deleted');
-- R2-B1: HR's rejection commits between the import's release loop and its plain marker UPDATE (simulated: releasing submission 52's record flips
-- submission 51 to rejected, after the loop's snapshot saw it pending). The plain UPDATE must not null the marker of a rejected canonical stub: that
-- would leave a marker-less stub the reject cleanup (waiting on K) can no longer find, and the import would report nothing to replay.
select pg_temp.sub(51, 44, 'pending'); select pg_temp.rec(44, 51);
select pg_temp.sub(52, 45, 'rejected'); select pg_temp.rec(45, 52, null, 'seen in person');
create function pg_temp.flip51() returns trigger language plpgsql as
  $$ begin update public.doc201_renewal_submissions set status = 'rejected' where id = pg_temp.sid(51); return new; end $$;
create trigger flip51 before update on public.employee_document_records for each row
  when (old.pending_renewal_id = 'd0c24b00-0000-4000-a000-000000000034' and new.pending_renewal_id is null) execute function pg_temp.flip51();
create temp table r5 as select pg_temp.imp(jsonb_build_object('confirmSubmissionIds', '[]'::jsonb, 'clearMarkerSubmissionIds', pg_temp.ids(51, 52))) as r;
drop trigger flip51 on public.employee_document_records;
select is(pg_temp.status(51) || '/' || pg_temp.marker(44), 'rejected/' || pg_temp.sid(51)::text,
          'R5. a canonical rejected marker is left to the release rule, never nulled by the plain UPDATE (the stub keeps its marker for the cleanup)');
select is((select r->'skippedMarkerIds' from r5), jsonb_build_array(pg_temp.sid(51)), 'R5b. ... and it is returned in skippedMarkerIds for the clear-only replay');

-- ---- U. #2664: confirm only a submission whose own record carries its marker --------------------------------------------------------
-- A submit inserts the submission, then stamps the marker in a separate unlocked call. An import landing between them used to confirm the submission, and
-- the stamp then put an already-confirmed id on the record, which blocks the guard's next renewal. The import now leaves an unstamped one pending.
select pg_temp.sub(60, 46); select pg_temp.rec(46, null, '2031-01-01');
create temp table u1 as select pg_temp.imp(jsonb_build_object('confirmSubmissionIds', pg_temp.ids(60))) as r;
select is(pg_temp.status(60), 'pending', 'U1. a pending submission whose record carries NO marker yet (the stamp has not landed) is NOT confirmed');
select is((select r->>'confirmed' from u1), '0', 'U1b. ... and the import reports nothing confirmed');
-- the same case WITH a fence that matches the submission's updated_at: it is pending only for want of its marker, not because the fence moved
select pg_temp.sub(64, 49); select pg_temp.rec(49, null, '2031-01-01');
create temp table u1c as select pg_temp.imp(jsonb_build_object('confirmSubmissionIds', pg_temp.ids(64),
  'confirmSubmissionFences', jsonb_build_object(pg_temp.sid(64)::text, pg_temp.rest_ts(64)))) as r;
select is(pg_temp.status(64) || '/' || (select r->>'fenceSkipped' from u1c), 'pending/0', 'U1c. an unstamped submission whose fence MATCHES stays pending and is NOT counted as fenceSkipped');
select pg_temp.sub(61, 47); select pg_temp.rec(47, 61, '2031-01-01');
create temp table u2 as select pg_temp.imp(jsonb_build_object('confirmSubmissionIds', pg_temp.ids(61))) as r;
select is(pg_temp.status(61) || '/' || pg_temp.marker(47), 'confirmed_by_import/null', 'U2. the same submission WITH its own-record marker is confirmed and the marker cleared (the predicate is not over-tight)');
select is((select r->>'confirmed' from u2), '1', 'U2b. ... and the import reports it confirmed');
-- a marker for submission 62 sits on the OTHER type's record (a displaced marker): the own (employee, type) record carries none
select pg_temp.sub(62, 48); select pg_temp.rec(48, null, '2031-01-01'); select pg_temp.rec(48, 62, null, null, 'd0c24b00-0000-4000-8000-00000000a002');
select pg_temp.imp(jsonb_build_object('confirmSubmissionIds', pg_temp.ids(62)));
select is(pg_temp.status(62), 'pending', 'U3. a marker on a DIFFERENT type''s record does not count: not confirmed');
select is(pg_temp.marker(48, 'd0c24b00-0000-4000-8000-00000000a002'), pg_temp.sid(62)::text, 'U3b. ... and that displaced marker is left alone (the submission is still pending)');
-- no record row at all for the submission's (employee, type)
select pg_temp.sub(63, 46, 'pending', 'd0c24b00-0000-4000-8000-00000000a002');
select pg_temp.imp(jsonb_build_object('confirmSubmissionIds', pg_temp.ids(63)));
select is(pg_temp.status(63), 'pending', 'U4. no record row at all (the first renewal of this type): not confirmed');

-- ---- T. #2664: doc201_stamp_renewal_marker (20270121100300) -----------------------------------------------------------------------
-- The app's stamp used to be separate statements; a late or retried one wrote a decided submission's id back onto the record (R5-B2) and its own cleanup could
-- fail (R5-B3). The function checks "still pending + marker free or own" under K and the record lock, in the one transaction.
insert into public.employees (id, employee_type, status, detachment_id, first_name, last_name)
select pg_temp.eid(n), 'guard', 'on_duty', 'd0c24b00-0000-4000-8000-000000000001', 'pgtap', 'mp-' || n from generate_series(51, 59) n;
create function pg_temp.stamp(n int) returns text language sql as $$ select public.doc201_stamp_renewal_marker(pg_temp.sid(n), pg_temp.uid(1)) $$;
select ok(has_function_privilege('service_role', 'public.doc201_stamp_renewal_marker(uuid,uuid)', 'EXECUTE') and not has_function_privilege('anon', 'public.doc201_stamp_renewal_marker(uuid,uuid)', 'EXECUTE')
          and not has_function_privilege('authenticated', 'public.doc201_stamp_renewal_marker(uuid,uuid)', 'EXECUTE'), 'T0a. the stamp function: service_role only');
select ok((select prosecdef from pg_proc where oid = 'public.doc201_stamp_renewal_marker(uuid,uuid)'::regprocedure), 'T0b. ... SECURITY DEFINER');
select is((select proconfig from pg_proc where oid = 'public.doc201_stamp_renewal_marker(uuid,uuid)'::regprocedure),
          array['search_path=public', 'lock_timeout=10s', 'statement_timeout=30s'], 'T0c. ... with search_path and both timeouts pinned');
set local role authenticated;
select throws_ok($$ select public.doc201_stamp_renewal_marker('d0c24b00-0000-4000-a000-000000000046', 'd0c24b00-0000-4000-b000-000000000001') $$, '42501', null, 'T0d. a signed-in user cannot call the stamp function');
reset role;

-- T1: pending, no record: the bare stub is inserted (called as service_role, the app's role: no trigger refuses it)
select pg_temp.sub(70, 51);
set local role service_role;
create temp table t1 as select pg_temp.stamp(70) as r;
reset role;
select is((select r from t1), 'stamped', 'T1. a pending submission with no record: stamped');
select ok((select expiry_date is null and file_path is null and document_number is null and issue_date is null and remarks is null
                  and pending_renewal_id = pg_temp.sid(70) and created_by = pg_temp.uid(1) and updated_by = pg_temp.uid(1)
             from public.employee_document_records where employee_id = pg_temp.eid(51) and document_type_id = pg_temp.ta()), 'T1b. ... a bare stub with the marker and the actor as creator and updater');

-- T2 / T3: an existing record without a marker is stamped, expiry untouched; the same call again changes nothing
select pg_temp.sub(71, 52); select pg_temp.rec(52, null, '2031-03-03');
select is(pg_temp.stamp(71), 'stamped', 'T2. a pending submission, record with an expiry and no marker: stamped');
select is(pg_temp.marker(52) || '/' || (select expiry_date::text from public.employee_document_records where employee_id = pg_temp.eid(52)), pg_temp.sid(71)::text || '/2031-03-03', 'T2b. ... marker set, expiry untouched');
select is(pg_temp.stamp(71), 'already_stamped', 'T3. the same call again (a retry whose first response was lost): already_stamped');
select is(pg_temp.marker(52), pg_temp.sid(71)::text, 'T3b. ... nothing changed');

-- T4: the record carries ANOTHER submission's marker and that submission is LIVE (pending; another employee's, so the unique index does not forbid the shape)
select pg_temp.sub(72, 58); select pg_temp.rec(53, 72, '2031-04-04'); select pg_temp.sub(73, 53);
select is(pg_temp.stamp(73), 'marker_taken', 'T4. a foreign marker of a pending submission: marker_taken');
select is(pg_temp.marker(53), pg_temp.sid(72)::text, 'T4b. ... the other submission''s marker is untouched');
-- T4c (20270227100200): the foreign marker names a REJECTED submission whose cleanup was delayed. Failure caught: the stamp answered marker_taken, so a
-- pending submission whose compensation lost its rev fence stayed without a marker for good. The takeover writes the stamper's marker, expiry untouched.
select pg_temp.sub(78, 59, 'rejected'); select pg_temp.rec(59, 78, '2031-04-05'); select pg_temp.sub(79, 59);
select is(pg_temp.stamp(79), 'stamped', 'T4c. a foreign marker of a rejected submission is taken over: stamped');
select is(pg_temp.marker(59) || '/' || (select expiry_date::text from public.employee_document_records where employee_id = pg_temp.eid(59)), pg_temp.sid(79)::text || '/2031-04-05', 'T4d. ... the marker is now the stamper''s, expiry untouched');

-- T5 / T6: a rejected or withdrawn submission (its cleanup already ran) is never stamped, and no stub is created for it
select pg_temp.sub(74, 54, 'rejected'); select pg_temp.sub(75, 55, 'withdrawn');
select is(pg_temp.stamp(74), 'not_pending', 'T5. a rejected submission: not_pending');
select is(pg_temp.marker(54), 'norow', 'T5b. ... no stub created');
select is(pg_temp.stamp(75), 'not_pending', 'T6. a withdrawn submission: not_pending');
select is(pg_temp.marker(55), 'norow', 'T6b. ... no stub created');

-- T7: the import confirmed it and cleared the marker; a late stamp must not write the confirmed id back (R1-B1 / R4-B2 / R5-B3 shape)
select pg_temp.sub(76, 56, 'confirmed_by_import'); select pg_temp.rec(56, null, '2031-05-05');
select is(pg_temp.stamp(76), 'not_pending', 'T7. a confirmed_by_import submission with a cleared marker: not_pending');
select is(pg_temp.marker(56), 'null', 'T7b. ... the marker stays null');

-- T8: an approval whose apply completed (claim consumed: claim_id null, applied_claim_id set; apply cleared the marker): a late stamp must not restore it (R5-B2 shape)
select pg_temp.sub(77, 57, 'approved'); select pg_temp.rec(57, null, '2031-06-06');
update public.doc201_renewal_submissions set claim_id = null, applied_claim_id = 'd0c24b00-0000-4000-d000-000000000001' where id = pg_temp.sid(77);
select is(pg_temp.stamp(77), 'not_pending', 'T8. an approved submission whose apply completed: not_pending');
select is(pg_temp.marker(57), 'null', 'T8b. ... the marker stays null');

-- T9: unknown id
select is(public.doc201_stamp_renewal_marker('d0c24b00-0000-4000-a000-0000000000ff', pg_temp.uid(1)), 'not_found', 'T9. an unknown submission id: not_found');

-- ---- V. doc201_renewal_submissions.rev (20270227100200): a database-kept row revision ---------------------------------------------
-- Failure caught: the app's undo writes (submit compensation deletes, reopen revert, approval claim) fence on rev; if the trigger skipped an
-- UPDATE shape (same timestamp, claim_id only) or let a caller set rev, an undo could still act on a LATER state of the row.
insert into public.employees (id, employee_type, status, detachment_id, first_name, last_name)
select pg_temp.eid(n), 'guard', 'on_duty', 'd0c24b00-0000-4000-8000-000000000001', 'pgtap', 'mp-' || n from generate_series(60, 63) n;
create function pg_temp.rev(n int) returns bigint language sql as $$ select rev from public.doc201_renewal_submissions where id = pg_temp.sid(n) $$;
select ok((select data_type = 'bigint' and is_nullable = 'NO' and column_default = '1' from information_schema.columns
            where table_schema = 'public' and table_name = 'doc201_renewal_submissions' and column_name = 'rev'), 'V0a. rev is bigint NOT NULL default 1');
select ok(not has_function_privilege('anon', 'public.doc201_renewal_submissions_rev()', 'EXECUTE') and not has_function_privilege('authenticated', 'public.doc201_renewal_submissions_rev()', 'EXECUTE'),
          'V0b. deny: the trigger function has no EXECUTE for anon or authenticated');
-- INSERT: a caller-supplied rev is overwritten with 1
insert into public.doc201_renewal_submissions (id, employee_id, document_type_id, detachment_id, status, proposed_expiry, file_path, submitted_by, rev)
values (pg_temp.sid(80), pg_temp.eid(60), pg_temp.ta(), 'd0c24b00-0000-4000-8000-000000000001', 'pending', '2031-01-01', 'renewals/pgtap-mp-80', pg_temp.uid(1), 7);
select is(pg_temp.rev(80), 1::bigint, 'V1. a fresh insert is always rev 1, even when the caller supplies another value');
-- UPDATE that writes the same value to the same timestamp column still bumps
update public.doc201_renewal_submissions set updated_at = updated_at where id = pg_temp.sid(80);
select is(pg_temp.rev(80), 2::bigint, 'V2. an UPDATE that keeps updated_at the same still bumps rev');
-- a caller-set rev on UPDATE is ignored: always OLD.rev + 1
update public.doc201_renewal_submissions set rev = 99 where id = pg_temp.sid(80);
select is(pg_temp.rev(80), 3::bigint, 'V3. a caller-set rev on UPDATE is ignored (OLD.rev + 1)');
-- an UPDATE that changes ONLY claim_id
select pg_temp.sub(81, 61, 'approved');
update public.doc201_renewal_submissions set claim_id = 'd0c24b00-0000-4000-d000-000000000002' where id = pg_temp.sid(81);
select is(pg_temp.rev(81), 2::bigint, 'V4. an UPDATE that changes only claim_id bumps rev');
-- a row that no UPDATE touched stays at 1 (the bump is per row, not global)
select pg_temp.sub(82, 62);
select is(pg_temp.rev(82), 1::bigint, 'V5. an untouched row stays at rev 1');

select * from finish();
rollback;
