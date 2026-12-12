-- Proof for migration 20261220100000_doc201_month_end_list.sql (#2048: the month-end freeze also saves the list of outstanding 201 documents)
-- and 20270119120000_doc201_month_end_list_moved.sql (#2980: today_kind 'moved' for a transferred guard whose current record the caller cannot read).
-- Run by `supabase test db`; everything rolls back, synthetic fixtures only (.invalid addresses, fixed UUIDs).
--
-- Under test: doc201_expired_items_asof (the row-level twin of doc201_expired_counts_asof), the items table + its RLS / grants, the freeze body
-- (items + check + retry + run result), the repair doc201_rebuild_expired_items, and the page read doc201_month_end_list.
-- Two-session behaviour (table locks vs a user's write, the busy repair, the lock-never-obtained fallback) is NOT here (pgTAP is one session): see
-- scripts/sql-arms/20261220100000-doc201-month-end-list.mjs.
--
-- Cutoff C = 2026-12-01 (the November month-end); the freeze runs with p_today = 2026-12-02. One guard per case:
--   g1  det A  neuro_psych expired record                                       -> expired_record
--   g2  det A  drug_test, current record valid, renewed event proves the lapse  -> renewal_event (event e2)
--   g3  det A  nbi_clearance, hand edit (manual_edit) proves the lapse          -> renewal_event
--   g4  det B  medical_cert expired + a renewal awaiting verification           -> pending_renewal
--   g5  det B  chest_xray, REHIRED (two episodes)                               -> exactly one row
--   g6  det A  LESC by the licence column                                       -> expired_record, record_id NULL
--   g7  det B  LESC by a renewal event                                          -> renewal_event
--   g8  det B  LESC by column + a security_license renewal pending              -> pending_renewal
--   g9  none   barangay_clearance, NO detachment                                -> det_id NULL
--   g10 det A  police_clearance, resigned AFTER the cutoff (episode ends 12-15) -> still a member at C
--   g11 det A  drug_test record expired AND a qualifying event                  -> ONE row, expired_record, event_id NULL
--   g12 det B  police_clearance, two qualifying events                          -> the newest by created_at
--   g13 det B  medical_cert, two qualifying events with the SAME created_at     -> the higher id
--   g14 det A  barangay_clearance, NULL full_name                               -> guard_name ''
--   g15 det A  valid record, no events                                          -> NOT listed (control)
--   g16 det A  expired record but hired 2027-01-01                              -> NOT listed (not employed at C)
begin;
create extension if not exists pgtap with schema extensions;
select plan(139);

-- ---- fixtures, created as the privileged connection ------------------------------------------------------------------
create function pg_temp.u(n int) returns uuid language sql immutable as $$ select ('d0c20a00-0000-4000-8000-0000000a' || lpad(n::text, 4, '0'))::uuid $$;
create function pg_temp.g(n int) returns uuid language sql immutable as $$ select ('d0c20a00-0000-4000-8000-0000000b' || lpad(n::text, 4, '0'))::uuid $$;
create function pg_temp.d(n int) returns uuid language sql immutable as $$ select ('d0c20a00-0000-4000-8000-0000000d' || lpad(n::text, 4, '0'))::uuid $$;
create function pg_temp.ev(n int) returns uuid language sql immutable as $$ select ('d0c20a00-0000-4000-8000-0000000e' || lpad(n::text, 4, '0'))::uuid $$;
create function pg_temp.ty(k text) returns uuid language sql stable as $$ select id from public.document_types where key = k $$;
create function pg_temp.act(n int) returns void language plpgsql as $$
begin perform set_config('request.jwt.claims', json_build_object('sub', pg_temp.u(n), 'role', 'authenticated')::text, true); end $$;
create function pg_temp.reset_freeze() returns void language plpgsql as $$
begin
  delete from public.doc201_expired_history_months;   -- cascades to snapshots and items
  delete from public.cron_run_result_history where job_name = 'doc201-freeze-expired-history';
  delete from public.cron_run_results where job_name = 'doc201-freeze-expired-history';
  drop trigger if exists pgtap_mel_gate on public.doc201_expired_history_items;
  drop function if exists public.pgtap_mel_gate();
end $$;
create function pg_temp.st(p_sql text) returns text language plpgsql as $$ begin execute p_sql; return 'ok'; exception when others then return sqlstate; end $$;

-- hermetic against the nightly freeze (#3329): the local pg_cron job doc201-freeze-expired-history fires with the REAL clock and COMMITS month
-- markers, which would make the closed months read as frozen. The freeze takes this advisory lock first, so a cron run waits until this
-- transaction ends; the reset then starts every month unfrozen. All undone by the final rollback.
do $$ begin
  perform pg_advisory_xact_lock(hashtext('doc201_freeze_expired_history'));
  perform pg_temp.reset_freeze();
end $$;

insert into auth.users (id, email, aud, role)
select pg_temp.u(i), 'pgtap-mel-' || i || '@pgtap.invalid', 'authenticated', 'authenticated' from generate_series(1, 6) i;
update public.profiles set roles = array['admin'],      status = 'active'   where id = pg_temp.u(1);
update public.profiles set roles = array['supervisor'], status = 'active'   where id in (pg_temp.u(2), pg_temp.u(3), pg_temp.u(4));
update public.profiles set roles = array['guard'],      status = 'active'   where id = pg_temp.u(5);
update public.profiles set roles = array['supervisor'], status = 'inactive' where id = pg_temp.u(6);

insert into public.clients (id, name) values ('d0c20a00-0000-4000-8000-0000000d9999', 'pgTAP MEL Client');
insert into public.detachments (id, name, area, city, client_id, start_date) values
  (pg_temp.d(1), 'pgTAP MEL A', 'NCR', 'Pgtap City', 'd0c20a00-0000-4000-8000-0000000d9999', '2025-01-01'),
  (pg_temp.d(2), 'pgTAP MEL B', 'NCR', 'Pgtap City', 'd0c20a00-0000-4000-8000-0000000d9999', '2025-01-01');

-- the scenario guards g1..g16 (supervisors are g21..g24, linked to the users above)
insert into public.employees (id, employee_type, status, detachment_id, first_name, last_name, guard_code, start_date, license_expiry_date)
select pg_temp.g(n), 'guard', case when n = 10 then 'resigned' else 'on_duty' end,
       case when n in (1, 2, 3, 6, 10, 11, 14, 15, 16) then pg_temp.d(1) when n in (4, 5, 7, 8, 12, 13) then pg_temp.d(2) end,
       case when n = 14 then null else 'pgtap' end, case when n = 14 then null else 'mel-g' || n end,
       'MEL' || lpad(n::text, 3, '0'), case when n = 16 then date '2027-01-01' else date '2025-01-01' end,
       case n when 6 then date '2026-10-20' when 7 then date '2031-01-01' when 8 then date '2026-10-20' end
  from generate_series(1, 16) n;
update public.employees set full_name = null where id = pg_temp.g(14);

-- the employees insert trigger wrote one open episode per guard: replace them with the explicit histories
delete from public.employee_employment_episodes where employee_id in (select pg_temp.g(n) from generate_series(1, 16) n);
insert into public.employee_employment_episodes (employee_id, start_date, end_date, exit_reason, source)
select pg_temp.g(n), '2025-01-01', null, null, 'manual' from generate_series(1, 16) n where n not in (5, 10, 16);
insert into public.employee_employment_episodes (employee_id, start_date, end_date, exit_reason, source) values
  (pg_temp.g(5), '2025-01-01', '2026-03-01', 'resigned', 'manual'),   -- g5: rehired
  (pg_temp.g(5), '2026-06-01', null, null, 'manual'),
  (pg_temp.g(10), '2025-01-01', '2026-12-15', 'resigned', 'manual'),  -- g10: left AFTER the cutoff
  (pg_temp.g(16), '2027-01-01', null, null, 'manual');                -- g16: hired after the cutoff

-- supervisors: s2 by user_id (det A), s3 by linked_user_ids only (det A), s4 by user_id (det B), s6 inactive (det A)
insert into public.employees (id, employee_type, status, detachment_id, user_id, linked_user_ids, start_date) values
  (pg_temp.g(22), 'guard', 'on_duty', pg_temp.d(1), pg_temp.u(2), '{}', '2025-01-01'),
  (pg_temp.g(23), 'guard', 'on_duty', pg_temp.d(1), null, array[pg_temp.u(3)], '2025-01-01'),
  (pg_temp.g(24), 'guard', 'on_duty', pg_temp.d(2), pg_temp.u(4), '{}', '2025-01-01'),
  (pg_temp.g(26), 'guard', 'on_duty', pg_temp.d(1), null, array[pg_temp.u(6)], '2025-01-01');
insert into public.detachment_supervisors (detachment_id, employee_id) values
  (pg_temp.d(1), pg_temp.g(22)), (pg_temp.d(1), pg_temp.g(23)), (pg_temp.d(2), pg_temp.g(24)), (pg_temp.d(1), pg_temp.g(26));

-- the renewal awaiting verification of g4 (medical_cert) and g8 (security_license)
insert into public.doc201_renewal_submissions (id, employee_id, document_type_id, status, proposed_expiry, file_path, submitted_by) values
  (pg_temp.ev(91), pg_temp.g(4), pg_temp.ty('medical_cert'),     'pending', '2027-10-05', 'pgtap/mel-g4.pdf', pg_temp.u(1)),
  (pg_temp.ev(92), pg_temp.g(8), pg_temp.ty('security_license'), 'pending', '2027-10-20', 'pgtap/mel-g8.pdf', pg_temp.u(1));

insert into public.employee_document_records (employee_id, document_type_id, expiry_date, pending_renewal_id) values
  (pg_temp.g(1),  pg_temp.ty('neuro_psych'),        '2026-10-01', null),
  (pg_temp.g(2),  pg_temp.ty('drug_test'),          '2031-01-01', null),
  (pg_temp.g(3),  pg_temp.ty('nbi_clearance'),      '2027-12-20', null),
  (pg_temp.g(4),  pg_temp.ty('medical_cert'),       '2026-10-05', pg_temp.ev(91)),
  (pg_temp.g(5),  pg_temp.ty('chest_xray'),         '2026-09-01', null),
  (pg_temp.g(8),  pg_temp.ty('security_license'),   null,         pg_temp.ev(92)),
  (pg_temp.g(9),  pg_temp.ty('barangay_clearance'), '2026-10-01', null),
  (pg_temp.g(10), pg_temp.ty('police_clearance'),   '2026-10-01', null),
  (pg_temp.g(11), pg_temp.ty('drug_test'),          '2026-10-01', null),
  (pg_temp.g(12), pg_temp.ty('police_clearance'),   '2031-01-01', null),
  (pg_temp.g(13), pg_temp.ty('medical_cert'),       '2031-01-01', null),
  (pg_temp.g(14), pg_temp.ty('barangay_clearance'), '2026-10-01', null),
  (pg_temp.g(15), pg_temp.ty('neuro_psych'),        '2031-01-01', null),
  (pg_temp.g(16), pg_temp.ty('neuro_psych'),        '2026-10-01', null);
-- g9 has NO detachment: employees.detachment_id is NULL by the case expression above

insert into public.doc201_import_batches (id, status) values (pg_temp.ev(99), 'committed'), (pg_temp.ev(98), 'committed');
-- events (chk_ede_source: manual_edit has no batch, every other kind needs one). Each proves a lapse at C: old_expiry < C and the issue date >= C.
insert into public.employee_document_events (id, batch_id, employee_id, document_type_id, kind, old_expiry, new_expiry, new_issue_date, created_at) values
  (pg_temp.ev(2),  pg_temp.ev(99), pg_temp.g(2),  pg_temp.ty('drug_test'),        'renewed',     '2026-10-01', '2027-11-20', '2026-12-05', '2026-12-10 10:00:00+08'),
  (pg_temp.ev(3),  null,           pg_temp.g(3),  pg_temp.ty('nbi_clearance'),    'manual_edit', '2026-11-30', '2027-12-20', '2026-12-01', '2026-12-10 10:00:00+08'),
  (pg_temp.ev(7),  pg_temp.ev(99), pg_temp.g(7),  pg_temp.ty('security_license'), 'renewed',     '2026-10-01', '2027-11-20', '2026-12-05', '2026-12-10 10:00:00+08'),
  (pg_temp.ev(11), pg_temp.ev(99), pg_temp.g(11), pg_temp.ty('drug_test'),        'renewed',     '2026-09-01', '2027-11-20', '2026-12-05', '2026-12-10 10:00:00+08'),
  (pg_temp.ev(121), pg_temp.ev(99), pg_temp.g(12), pg_temp.ty('police_clearance'), 'renewed',    '2026-09-01', '2027-11-20', '2026-12-05', '2026-12-10 09:00:00+08'),
  (pg_temp.ev(122), pg_temp.ev(98), pg_temp.g(12), pg_temp.ty('police_clearance'), 'renewed',    '2026-10-01', '2027-11-20', '2026-12-05', '2026-12-11 09:00:00+08'),
  (pg_temp.ev(131), pg_temp.ev(99), pg_temp.g(13), pg_temp.ty('medical_cert'),    'renewed',     '2026-09-01', '2027-11-20', '2026-12-05', '2026-12-10 09:00:00+08'),
  (pg_temp.ev(132), pg_temp.ev(98), pg_temp.g(13), pg_temp.ty('medical_cert'),    'renewed',     '2026-09-02', '2027-11-20', '2026-12-05', '2026-12-10 09:00:00+08');

-- the rows of the items function at C, once, for the row-level assertions below
create temp table ia on commit drop as select * from public.doc201_expired_items_asof('2026-12-01');
create function pg_temp.row_of(n int, k text) returns setof ia language sql stable as
  $$ select * from ia where employee_id = pg_temp.g(n) and doc_key = k $$;

-- ---- 1. the fixture is not vacuous ------------------------------------------------------------------------------------
select cmp_ok((select count(*)::int from ia), '>=', 13, '1a. the as-of items function returns the scenario rows');
select is((select count(*)::int from ia where employee_id in (pg_temp.g(15), pg_temp.g(16))), 0,
  '1b. a guard with a valid document and a guard hired after the cutoff are NOT listed');

-- ---- 2. parity with the counts function (the proof the freeze relies on) -------------------------------------------------------------
select results_eq(
  $$ select det_id, doc_key, count(*)::bigint from public.doc201_expired_items_asof('2026-12-01') group by 1, 2 order by 1 nulls last, 2 $$,
  $$ select det_id, doc_key, expired_count from public.doc201_expired_counts_asof('2026-12-01') order by 1 nulls last, 2 $$,
  '2a. items grouped by (detachment, doc key) equal the counts function, company-wide');
select results_eq(
  $$ select det_id, doc_key, count(*)::bigint from public.doc201_expired_items_asof('2026-12-01', pg_temp.d(1)) group by 1, 2 order by 1 nulls last, 2 $$,
  $$ select det_id, doc_key, expired_count from public.doc201_expired_counts_asof('2026-12-01', pg_temp.d(1)) order by 1 nulls last, 2 $$,
  '2b. ... and for one detachment (p_detachment_id reaches the shared scope CTE)');
select results_eq(
  $$ select det_id, doc_key, count(*)::bigint from public.doc201_expired_items_asof('2026-11-01') group by 1, 2 order by 1 nulls last, 2 $$,
  $$ select det_id, doc_key, expired_count from public.doc201_expired_counts_asof('2026-11-01') order by 1 nulls last, 2 $$,
  '2c. ... and at another cutoff (2026-11-01)');
select is((select count(*)::int from (select employee_id, doc_key from ia group by 1, 2 having count(*) > 1) x), 0,
  '2d. exactly one row per (guard, doc type): the rehired guard and the guard with expired record + event are not doubled');

-- ---- 3. the rows ----------------------------------------------------------------------------------------------------------------
select is((select proof from pg_temp.row_of(1, 'neuro_psych')), 'expired_record', '3a. expired record: proof expired_record');
select is((select outstanding_expiry from pg_temp.row_of(1, 'neuro_psych')), date '2026-10-01', '3b. ... outstanding_expiry is the record''s expiry');
select is((select record_id from pg_temp.row_of(1, 'neuro_psych')),
  (select id from public.employee_document_records where employee_id = pg_temp.g(1) and document_type_id = pg_temp.ty('neuro_psych')), '3c. ... record_id is the record');
select is((select event_id from pg_temp.row_of(1, 'neuro_psych')), null::uuid, '3d. ... and there is no event');
select is((select employee_no from pg_temp.row_of(1, 'neuro_psych')), 'MEL001', '3e. the employee number is guard_code');
select is((select guard_name from pg_temp.row_of(1, 'neuro_psych')), (select full_name from public.employees where id = pg_temp.g(1)), '3f. the guard name is full_name');
select is((select detachment_name from pg_temp.row_of(1, 'neuro_psych')), 'pgTAP MEL A', '3g. the detachment name is detachments.name');
select is((select proof from pg_temp.row_of(2, 'drug_test')), 'renewal_event', '3h. renewed-event proof: proof renewal_event');
select is((select outstanding_expiry from pg_temp.row_of(2, 'drug_test')), date '2026-10-01', '3i. ... outstanding_expiry is the event''s old_expiry');
select is((select event_id from pg_temp.row_of(2, 'drug_test')), pg_temp.ev(2), '3j. ... event_id is the event');
select is((select proof || ':' || outstanding_expiry::text || ':' || (event_id = pg_temp.ev(3))::text from pg_temp.row_of(3, 'nbi_clearance')),
  'renewal_event:2026-11-30:true', '3k. manual_edit proof: renewal_event, the edit''s old_expiry, the edit''s event');
select is((select pending_renewal from pg_temp.row_of(4, 'medical_cert')), true, '3l. a pending renewal is shown (pending_renewal = true), not filtered');
select is((select pending_renewal from pg_temp.row_of(1, 'neuro_psych')), false, '3m. ... and false where nothing awaits');
select is((select count(*)::int from ia where employee_id = pg_temp.g(5)), 1, '3n. a rehire (two episodes) is ONE row');
select is((select proof || ':' || (record_id is null)::text || ':' || outstanding_expiry::text from pg_temp.row_of(6, 'lesc')),
  'expired_record:true:2026-10-20', '3o. LESC by column: expired_record, record_id NULL, the licence expiry');
select is((select proof || ':' || (event_id = pg_temp.ev(7))::text || ':' || outstanding_expiry::text from pg_temp.row_of(7, 'lesc')),
  'renewal_event:true:2026-10-01', '3p. LESC by event: renewal_event with the security_license event');
select is((select pending_renewal from pg_temp.row_of(8, 'lesc')), true, '3q. LESC pending renewal comes from the security_license record');
select is((select det_id from pg_temp.row_of(9, 'barangay_clearance')), null::uuid, '3r. a NULL detachment is kept NULL');
select is((select detachment_name from pg_temp.row_of(9, 'barangay_clearance')), null::text, '3s. ... with no detachment name');
select is((select count(*)::int from pg_temp.row_of(10, 'police_clearance')), 1, '3t. a guard who left AFTER the cutoff is still listed');
select is((select proof || ':' || (event_id is null)::text || ':' || outstanding_expiry::text from pg_temp.row_of(11, 'drug_test')),
  'expired_record:true:2026-10-01', '3u. expired record AND a qualifying event: exactly one row, expired_record (not the event)');
select is((select count(*)::int from ia where employee_id = pg_temp.g(11)), 1, '3v. ... one row in total');
select is((select event_id from pg_temp.row_of(12, 'police_clearance')), pg_temp.ev(122), '3w. two qualifying events: the newest by created_at');
select is((select outstanding_expiry from pg_temp.row_of(12, 'police_clearance')), date '2026-10-01', '3x. ... and its old_expiry is the outstanding expiry');
select is((select event_id from pg_temp.row_of(13, 'medical_cert')), pg_temp.ev(132), '3y. two events with the same created_at: the higher id');
select is((select guard_name from pg_temp.row_of(14, 'barangay_clearance')), '', '3z. a NULL full_name is saved as an empty name (a NULL would be NOT NULL 23502 and lose the month)');

-- ---- 4. who can run what ---------------------------------------------------------------------------------------------------------
select ok(has_function_privilege('service_role', 'public.doc201_expired_items_asof(date, uuid)', 'EXECUTE')
          and not has_function_privilege('authenticated', 'public.doc201_expired_items_asof(date, uuid)', 'EXECUTE')
          and not has_function_privilege('anon', 'public.doc201_expired_items_asof(date, uuid)', 'EXECUTE'),
  '4a. the items function: EXECUTE for service_role only');
select ok(has_function_privilege('service_role', 'public.doc201_rebuild_expired_items(date, uuid)', 'EXECUTE')
          and not has_function_privilege('authenticated', 'public.doc201_rebuild_expired_items(date, uuid)', 'EXECUTE')
          and not has_function_privilege('anon', 'public.doc201_rebuild_expired_items(date, uuid)', 'EXECUTE'),
  '4b. the repair: EXECUTE for service_role only');
select ok(has_function_privilege('service_role', 'public.doc201_freeze_expired_history(date)', 'EXECUTE')
          and not has_function_privilege('authenticated', 'public.doc201_freeze_expired_history(date)', 'EXECUTE')
          and not has_function_privilege('anon', 'public.doc201_freeze_expired_history(date)', 'EXECUTE'),
  '4c. the freeze keeps its grants: service_role only');
select ok(not has_function_privilege('service_role', 'public.doc201_month_items_write(date, date)', 'EXECUTE')
          and not has_function_privilege('authenticated', 'public.doc201_month_items_write(date, date)', 'EXECUTE')
          and not has_function_privilege('anon', 'public.doc201_month_items_write(date, date)', 'EXECUTE'),
  '4d. the private helper: nobody but its owner');
select ok(has_table_privilege('authenticated', 'public.doc201_expired_history_items', 'SELECT')
          and not has_table_privilege('authenticated', 'public.doc201_expired_history_items', 'INSERT, UPDATE, DELETE, TRUNCATE')
          and not has_table_privilege('anon', 'public.doc201_expired_history_items', 'SELECT, INSERT, UPDATE, DELETE, TRUNCATE'),
  '4e. the items table: SELECT only for signed-in sessions, nothing for anon');
select ok((select relrowsecurity from pg_class where oid = 'public.doc201_expired_history_items'::regclass), '4f. RLS is on for the items table');

-- ---- 5. the freeze ------------------------------------------------------------------------------------------------------------------
-- (pgTAP's test counter lives in a temp table, so a ROLLBACK TO SAVEPOINT would rewind the numbering: scenarios reset the freeze state by hand instead.)
-- Scenario A: a normal run.
create temp table lt_before on commit drop as select current_setting('lock_timeout') as v;
select is(public.doc201_freeze_expired_history('2026-12-02'), 11, '5a. the freeze marks Jan..Nov');
select is((select current_setting('lock_timeout')), (select v from lt_before), '5b. lock_timeout is back at its prior value after the freeze');
select is((select detail_status from public.doc201_expired_history_months where month = '2026-11-01'), 'complete', '5c. November: detail_status complete');
select is((select detail_count from public.doc201_expired_history_months where month = '2026-11-01'),
  (select sum(expired_count)::int from public.doc201_expired_history_snapshots where month = '2026-11-01'), '5d. ... detail_count = the sum of the month''s snapshots');
select is((select count(*)::int from public.doc201_expired_history_items where month = '2026-11-01'),
  (select detail_count from public.doc201_expired_history_months where month = '2026-11-01'), '5e. ... and that many items were saved');
select results_eq(
  $$ select detachment_id, doc_key, count(*)::bigint from public.doc201_expired_history_items where month = '2026-11-01' group by 1, 2 order by 1 nulls last, 2 $$,
  $$ select detachment_id, doc_key, expired_count::bigint from public.doc201_expired_history_snapshots where month = '2026-11-01' order by 1 nulls last, 2 $$,
  '5f. the saved list adds up to the saved counts per (detachment, doc key)');
select is((select count(*)::int from public.doc201_expired_history_items where month < '2026-11-01'), 0, '5g. an earlier catch-up month (Jan..Oct) gets no items');
select is((select count(*)::int from public.doc201_expired_history_months where month < '2026-11-01' and detail_status is not null), 0,
  '5h. ... and its detail_status stays NULL');
select is((select errors || ':' || coalesce(first_sqlstate, '-') || ':' || returned from public.cron_run_results where job_name = 'doc201-freeze-expired-history'),
  '0:-:11', '5i. a normal run writes errors = 0 and returned = the months frozen');
select is((select count(*)::int from public.cron_run_result_history where job_name = 'doc201-freeze-expired-history'), 1, '5j. ... and one history row');

-- a second run changes nothing
create temp table fr_before on commit drop as
  select (select md5(coalesce(string_agg(month::text || employee_id::text || doc_key || coalesce(event_id::text, ''), ',' order by month, employee_id, doc_key), '')) from public.doc201_expired_history_items) as items,
         (select md5(coalesce(string_agg(month::text || coalesce(detachment_id::text, '-') || doc_key || expired_count::text, ',' order by month, detachment_id, doc_key), '')) from public.doc201_expired_history_snapshots) as snaps,
         (select string_agg(month::text || method || frozen_at::text || coalesce(detail_status, '-') || coalesce(detail_count::text, '-'), ',' order by month) from public.doc201_expired_history_months) as marks;
update public.employee_document_records set expiry_date = '2026-09-01' where employee_id = pg_temp.g(15);   -- the data moves; a frozen month must not
select is(public.doc201_freeze_expired_history('2026-12-02'), 0, '5k. a second run freezes nothing');
select is((select md5(coalesce(string_agg(month::text || employee_id::text || doc_key || coalesce(event_id::text, ''), ',' order by month, employee_id, doc_key), '')) from public.doc201_expired_history_items),
  (select items from fr_before), '5l. ... and rewrites no item');
select is((select string_agg(month::text || method || frozen_at::text || coalesce(detail_status, '-') || coalesce(detail_count::text, '-'), ',' order by month) from public.doc201_expired_history_months),
  (select marks from fr_before), '5m. ... and no marker row');
select is((select returned from public.cron_run_results where job_name = 'doc201-freeze-expired-history'), 0, '5n. ... the run result of the second run says 0 frozen');

-- ---- 6. who can read the items (RLS: allow AND deny, twin rules) ----------------------------------------------------------------
create function pg_temp.vis(p_det uuid) returns int language sql as
  $$ select count(*)::int from public.doc201_expired_history_items where month = '2026-11-01' and detachment_id is not distinct from p_det $$;
create function pg_temp.vis_all() returns int language sql as
  $$ select count(*)::int from public.doc201_expired_history_items where month = '2026-11-01' $$;
create temp table want on commit drop as
  select (select count(*)::int from public.doc201_expired_history_items where month = '2026-11-01' and detachment_id = pg_temp.d(1)) as a,
         (select count(*)::int from public.doc201_expired_history_items where month = '2026-11-01' and detachment_id = pg_temp.d(2)) as b,
         (select count(*)::int from public.doc201_expired_history_items where month = '2026-11-01' and detachment_id is null) as n,
         (select count(*)::int from public.doc201_expired_history_items where month = '2026-11-01') as t;
grant select on want to authenticated;
select cmp_ok((select least(a, b, n) from want), '>', 0, '6a. the fixture has rows in detachment A, detachment B and with no detachment');
set local role authenticated;
select pg_temp.act(1); select is(pg_temp.vis_all(), (select t from want), '6b. ALLOW: admin tier reads every row (also the NULL-detachment ones)');
select pg_temp.act(2); select is(pg_temp.vis(pg_temp.d(1)), (select a from want), '6c. ALLOW: a supervisor of A (by user_id) reads A''s rows');
select pg_temp.act(2); select is(pg_temp.vis(pg_temp.d(2)) + pg_temp.vis(null), 0, '6d. DENY: ... but nothing of B and no NULL-detachment row');
select pg_temp.act(3); select is(pg_temp.vis(pg_temp.d(1)), (select a from want), '6e. ALLOW: a supervisor of A linked ONLY by linked_user_ids reads A''s rows');
select pg_temp.act(4); select is(pg_temp.vis(pg_temp.d(2)), (select b from want), '6f. ALLOW: a supervisor of B reads B''s rows (twin of the denies)');
select pg_temp.act(4); select is(pg_temp.vis(pg_temp.d(1)) + pg_temp.vis(null), 0, '6g. DENY: a supervisor of another detachment reads none of A''s rows, nor the NULL ones');
select pg_temp.act(5); select is(pg_temp.vis_all(), 0, '6h. DENY: a guard reads nothing');
select pg_temp.act(6); select is(pg_temp.vis_all(), 0, '6i. DENY: an inactive supervisor reads nothing');
select is(pg_temp.st($$ insert into public.doc201_expired_history_items (month, employee_id, guard_name, doc_key, proof) values ('2026-11-01', gen_random_uuid(), 'x', 'neuro_psych', 'expired_record') $$),
  '42501', '6j. DENY: a signed-in session cannot insert');
select is(pg_temp.st($$ delete from public.doc201_expired_history_items $$), '42501', '6k. DENY: ... nor delete');
reset role;
set local role anon;
select is(pg_temp.st($$ select count(*) from public.doc201_expired_history_items $$), '42501', '6l. DENY: anon cannot read the table');
select is(pg_temp.st($$ select * from public.doc201_month_end_list('2026-11-01', '2026-12-05') $$), '42501', '6m. DENY: anon cannot call the list read');
reset role;

-- ---- 7. the page read (doc201_month_end_list) ---------------------------------------------------------------------------------------
-- Today moves AFTER the freeze: g2 stays valid (renewed), g1 moves to B (outstanding, moved), g9's record is "renewed" to a date still in the past (still outstanding),
-- g6's licence is renewed, g10 resigned (left), g14 is deleted (the saved name stays), g4 keeps its pending renewal.
update public.employees set detachment_id = pg_temp.d(2) where id = pg_temp.g(1);
-- g3 (frozen in A, its nbi_clearance renewed to 2027-12-20 by the record above) is transferred to B too: #2980, the supervisor of A cannot read its current record
update public.employees set detachment_id = pg_temp.d(2) where id = pg_temp.g(3);
update public.employee_document_records set expiry_date = '2026-11-15' where employee_id = pg_temp.g(9);
update public.employees set license_expiry_date = '2031-02-01' where id = pg_temp.g(6);
delete from public.employees where id = pg_temp.g(14);
-- "moved" is decided from the CALLER's read scope (doc201_caller_reads_guard_docs, #2980): this whole-list read is the privileged connection (no end-user identity, RLS
-- bypassed like the service role), whose scope covers every guard, so g1 / g3 (transferred, record readable) are NOT moved here (7f).
create temp table lst on commit drop as
  select * from public.doc201_month_end_list('2026-11-01', '2026-12-05', null, null, null, 'all', 1000, 0);
create function pg_temp.kind(n int, k text) returns text language sql stable as $$ select today_kind from lst where employee_id = pg_temp.g(n) and doc_key = k $$;
select is((select count(*)::int from lst), (select t from want), '7a. the list holds every saved row of the month');
select is((select min(total_count) from lst), (select max(total_count) from lst), '7b. total_count is the same on every row');
select is((select max(total_count)::int from lst), (select t from want), '7c. ... and equals the history cell (the sum of the month''s counts)');
select is(pg_temp.kind(2, 'drug_test'), 'renewed', '7d. a current record later than the saved expiry and not expired: renewed');
select is((select today_valid_to from lst where employee_id = pg_temp.g(2) and doc_key = 'drug_test'), date '2031-01-01', '7e. ... valid to its current expiry');
select is(pg_temp.kind(1, 'neuro_psych'), 'outstanding', '7f. the same expiry: still outstanding');
select is((select today_det_id from lst where employee_id = pg_temp.g(1) and doc_key = 'neuro_psych'), pg_temp.d(2), '7g. ... and today_det_id says where the guard is now (moved to B)');
select is((select detachment_id from lst where employee_id = pg_temp.g(1) and doc_key = 'neuro_psych'), pg_temp.d(1), '7h. ... while the saved detachment stays A');
select is(pg_temp.kind(9, 'barangay_clearance'), 'outstanding', '7i. a "renewal" to a date still in the past is NOT renewed');
select is(pg_temp.kind(4, 'medical_cert'), 'pending', '7j. a renewal awaiting verification: pending');
select is(pg_temp.kind(10, 'police_clearance'), 'left', '7k. a guard now in a terminal status: left');
select is(pg_temp.kind(14, 'barangay_clearance'), 'deleted', '7l. a hard-deleted employee: deleted, not an error');
select is((select guard_name from lst where employee_id = pg_temp.g(14)), '', '7m. ... and the saved name (here empty) comes from the saved row, not the missing employee');
select is((select today_det_id is null and today_valid_to is null from lst where employee_id = pg_temp.g(14)), true, '7n. ... with no current detachment');
select is(pg_temp.kind(6, 'lesc'), 'renewed', '7o. LESC reads the licence column: renewed');
select is((select today_valid_to from lst where employee_id = pg_temp.g(6) and doc_key = 'lesc'), date '2031-02-01', '7p. ... valid to the new licence date');
select is(pg_temp.kind(8, 'lesc'), 'pending', '7q. LESC pending comes from the security_license record');
select is(pg_temp.kind(7, 'lesc'), 'renewed', '7r. LESC by event, licence still valid after the saved expiry: renewed');
select is((select count(*)::int from public.doc201_month_end_list('2026-11-01', '2026-12-05', array['neuro_psych', 'drug_test'], null, null, 'all', 1000, 0)),
  (select count(*)::int from public.doc201_expired_history_items where month = '2026-11-01' and doc_key in ('neuro_psych', 'drug_test')), '7s. a multi-key filter returns exactly those keys');
select is((select max(total_count)::int from public.doc201_month_end_list('2026-11-01', '2026-12-05', array['neuro_psych', 'drug_test'], pg_temp.d(1), null, 'all', 1000, 0)),
  (select sum(expired_count)::int from public.doc201_expired_history_snapshots where month = '2026-11-01' and detachment_id = pg_temp.d(1) and doc_key in ('neuro_psych', 'drug_test')),
  '7t. the count line for keys + detachment equals the sum of the clicked cells (Clinic-docs style grouped view)');
select is((select count(*)::int from public.doc201_month_end_list('2026-11-01', '2026-12-05', null, null, 'MEL003', 'all', 1000, 0)), 1, '7u. the search matches an employee number');
select is((select count(*)::int from public.doc201_month_end_list('2026-11-01', '2026-12-05', null, null, '%', 'all', 1000, 0)), 0, '7v. a % in the search is a literal, not a wildcard');
select is((select count(*)::int from public.doc201_month_end_list('2026-11-01', '2026-12-05', null, null, null, 'outstanding', 1000, 0)),
  (select count(*)::int from lst where today_kind = 'outstanding'), '7w. the Today filter keeps only the outstanding rows');
select is((select max(total_count)::int from public.doc201_month_end_list('2026-11-01', '2026-12-05', null, null, null, 'outstanding', 2, 2)),
  (select count(*)::int from lst where today_kind = 'outstanding'), '7x. ... filtered BEFORE limit / offset: total_count is the filtered total, and a later page is found');
select is((select count(*)::int from public.doc201_month_end_list('2026-11-01', '2026-12-05', null, null, null, 'all', 3, 0)), 3, '7y. the limit applies');
select is((select count(*)::int from public.doc201_month_end_list('2026-11-01', '2026-12-05', null, null, null, 'all', 5000, 0)), (select t from want), '7z. an oversized limit is capped, not an error');
select is((select string_agg(employee_id::text || doc_key, ',' order by o) from (select employee_id, doc_key, row_number() over () o from public.doc201_month_end_list('2026-11-01', '2026-12-05', null, null, null, 'all', 1000, 0)) z),
  (select string_agg(employee_id::text || doc_key, ',' order by detachment_name nulls last, guard_name, employee_id, doc_key) from public.doc201_expired_history_items where month = '2026-11-01'),
  '7aa. the order is detachment name (NULLS LAST), guard name, employee id, doc key');
select is(pg_temp.st($$ select * from public.doc201_month_end_list('2026-11-01', '2026-12-05', null, null, null, 'bogus', 10, 0) $$), '22023', '7ab. an unknown Today filter is refused');
select is(pg_temp.st($$ select * from public.doc201_month_end_list('2026-11-01', null) $$), '22023', '7ac. p_today is required');
-- as a signed-in caller the RLS applies to the page read too
set local role authenticated;
select pg_temp.act(2);
select is((select count(*)::int from public.doc201_month_end_list('2026-11-01', '2026-12-05', null, null, null, 'all', 1000, 0)), (select a from want),
  '7ad. ALLOW: a supervisor of A gets exactly A''s rows from the page read');
select is((select today_kind from public.doc201_month_end_list('2026-11-01', '2026-12-05', null, null, null, 'all', 1000, 0) where employee_id = pg_temp.g(1)), 'moved',
  '7ae. ... and sees neither a false "deleted" nor a false "outstanding" for a guard who moved to B (g1): his current record is B''s to read, so: moved (#2980)');
select is((select today_kind from public.doc201_month_end_list('2026-11-01', '2026-12-05', null, null, null, 'all', 1000, 0) where employee_id = pg_temp.g(3) and doc_key = 'nbi_clearance'), 'moved',
  '7ah. ... a transferred guard whose document WAS renewed (g3) is moved, not outstanding');
select is((select count(*)::int from public.doc201_month_end_list('2026-11-01', '2026-12-05', null, null, null, 'outstanding', 1000, 0) where employee_id in (pg_temp.g(1), pg_temp.g(3))), 0,
  '7ai. ... and the Today filter "outstanding" does not return either of them');
select is((select today_det_id from public.doc201_month_end_list('2026-11-01', '2026-12-05', null, null, null, 'all', 1000, 0) where employee_id = pg_temp.g(3) and doc_key = 'nbi_clearance'), pg_temp.d(2),
  '7aj. ... and today_det_id still says where he is now (B)');
select is((select today_kind from public.doc201_month_end_list('2026-11-01', '2026-12-05', null, null, null, 'all', 1000, 0) where employee_id = pg_temp.g(2) and doc_key = 'drug_test'), 'renewed',
  '7ak. ALLOW (control): a guard who stayed in A keeps his real answer (g2: renewed)');
select pg_temp.act(1);
select is((select today_kind || ':' || coalesce(today_valid_to::text, '') from public.doc201_month_end_list('2026-11-01', '2026-12-05', null, null, null, 'all', 1000, 0) where employee_id = pg_temp.g(3) and doc_key = 'nbi_clearance'),
  'renewed:2027-12-20', '7al. ALLOW: an admin-tier caller reads the current record of the same row and still gets renewed');
-- #2980 review: "moved" is a question about the caller's READ SCOPE over the guard, not about a row existing. g1's neuro_psych record is deleted (g1 is at B now):
-- an admin-tier caller still reads g1, so the row stays outstanding (the outstanding report must keep it); the supervisor of A still has no scope over g1: moved.
reset role;
delete from public.employee_document_records where employee_id = pg_temp.g(1) and document_type_id = pg_temp.ty('neuro_psych');
set local role authenticated;
select pg_temp.act(1);
select is((select today_kind from public.doc201_month_end_list('2026-11-01', '2026-12-05', null, null, null, 'all', 1000, 0) where employee_id = pg_temp.g(1) and doc_key = 'neuro_psych'), 'outstanding',
  '7am. ALLOW: an admin-tier caller on a transferred guard whose record was deleted gets outstanding (in scope, so not moved)');
select pg_temp.act(2);
select is((select today_kind from public.doc201_month_end_list('2026-11-01', '2026-12-05', null, null, null, 'all', 1000, 0) where employee_id = pg_temp.g(1) and doc_key = 'neuro_psych'), 'moved',
  '7an. DENY: the supervisor of the old detachment is still outside the guard''s scope (moved), record or no record');
select pg_temp.act(4);
select is((select count(*)::int from public.doc201_month_end_list('2026-11-01', '2026-12-05', array['neuro_psych'], pg_temp.d(1), null, 'all', 1000, 0)), 0,
  '7af. DENY: asking for A''s rows as a supervisor of B returns nothing');
select pg_temp.act(5);
select is((select count(*)::int from public.doc201_month_end_list('2026-11-01', '2026-12-05', null, null, null, 'all', 1000, 0)), 0, '7ag. DENY: a guard gets nothing from the page read');
reset role;

-- ---- 8. a month frozen before the run is untouched -------------------------------------------------------------------------------------
select pg_temp.reset_freeze();
insert into public.doc201_expired_history_months (month, method) values ('2026-11-01', 'catch-up');
insert into public.doc201_expired_history_snapshots (month, detachment_id, doc_key, expired_count) values ('2026-11-01', pg_temp.d(1), 'neuro_psych', 7);
select is(public.doc201_freeze_expired_history('2026-12-02'), 10, '8a. a pre-existing November marker is skipped (Jan..Oct frozen)');
select is((select coalesce(detail_status, '-') || ':' || (select count(*) from public.doc201_expired_history_items)::text from public.doc201_expired_history_months where month = '2026-11-01'),
  '-:0', '8b. ... it gets no items and no detail status');
select is((select expired_count from public.doc201_expired_history_snapshots where month = '2026-11-01'), 7, '8c. ... and its counts are not rewritten');

-- ---- 9. a forced mismatch: the counts survive, the list is unavailable, the run result alerts ------------------------------------------------
select pg_temp.reset_freeze();
create function public.pgtap_mel_gate() returns trigger language plpgsql as $$
begin
  if current_setting('pgtap.mel_mode', true) = 'always' then return null; end if;
  if current_setting('pgtap.mel_mode', true) = 'first' and coalesce(current_setting('pgtap.mel_done', true), '') <> '1' then
    perform set_config('pgtap.mel_done', '1', true);
    return null;
  end if;
  if current_setting('pgtap.mel_mode', true) = 'throw' then raise exception 'pgtap forced items failure'; end if;
  return new;
end $$;
create trigger pgtap_mel_gate before insert on public.doc201_expired_history_items for each row execute function public.pgtap_mel_gate();
select set_config('pgtap.mel_mode', 'always', true);
create temp table lt2 on commit drop as select current_setting('lock_timeout') as v;
select is(public.doc201_freeze_expired_history('2026-12-02'), 11, '9a. the freeze still completes and marks Jan..Nov although the items cannot be saved');
select is((select detail_status || ':' || coalesce(detail_count::text, '-') from public.doc201_expired_history_months where month = '2026-11-01'), 'unavailable:-',
  '9b. November: unavailable, no detail_count');
select is((select count(*)::int from public.doc201_expired_history_snapshots where month = '2026-11-01'), (select count(*)::int from public.doc201_expired_counts_asof('2026-12-01') where expired_count > 0),
  '9c. ... the counts are all saved (the totals are never lost)');
select is((select count(*)::int from public.doc201_expired_history_items), 0, '9d. ... no items remain');
select is((select errors || ':' || first_sqlstate from public.cron_run_results where job_name = 'doc201-freeze-expired-history'), '1:DL001',
  '9e. the run result says errors = 1, DL001 (Cron Health alerts the same night)');
select is((select current_setting('lock_timeout')), (select v from lt2), '9f. lock_timeout is back at its prior value');

-- the repair: refused while the mismatch lasts, then rebuilt once the cause is gone
create temp table rp_before on commit drop as
  select (select md5(coalesce(string_agg(month::text || coalesce(detachment_id::text, '-') || doc_key || expired_count::text, ',' order by month, detachment_id, doc_key), '')) from public.doc201_expired_history_snapshots) as snaps;
select is(public.doc201_rebuild_expired_items('2026-11-01', pg_temp.u(1)), 'still_mismatch', '9g. repair on a still-mismatching month: still_mismatch');
select is((select detail_status || ':' || (detail_rebuilt_at is null)::text || ':' || (select count(*) from public.doc201_expired_history_items)::text
             from public.doc201_expired_history_months where month = '2026-11-01'), 'unavailable:true:0', '9h. ... and nothing changed');
select is(public.doc201_rebuild_expired_items('2026-10-01', pg_temp.u(1)), 'not_unavailable', '9i. repair on a month with no list status (before November): not_unavailable');
select is(public.doc201_rebuild_expired_items('2027-05-01', pg_temp.u(1)), 'not_unavailable', '9j. repair on a month that was never frozen: not_unavailable');
select set_config('pgtap.mel_mode', 'off', true);
select is(public.doc201_rebuild_expired_items('2026-11-01', pg_temp.u(1)), 'rebuilt', '9k. after the cause is gone: rebuilt');
select is((select detail_status || ':' || (detail_rebuilt_at is not null)::text || ':' || (detail_rebuilt_by = pg_temp.u(1))::text || ':' || (detail_count = (select count(*) from public.doc201_expired_history_items))::text
             from public.doc201_expired_history_months where month = '2026-11-01'), 'complete:true:true:true', '9l. ... complete, rebuilt_at / rebuilt_by set, detail_count = the rows');
select is((select md5(coalesce(string_agg(month::text || coalesce(detachment_id::text, '-') || doc_key || expired_count::text, ',' order by month, detachment_id, doc_key), '')) from public.doc201_expired_history_snapshots),
  (select snaps from rp_before), '9m. the repair never changes the counts');
select is(public.doc201_rebuild_expired_items('2026-11-01', pg_temp.u(1)), 'not_unavailable', '9n. repair on a complete month: not_unavailable, no change');

-- a November-or-later marker with no list status (written by the previous freeze body) is repairable; an earlier one stays refused (9i)
update public.doc201_expired_history_months set detail_status = null, detail_count = null, detail_rebuilt_at = null, detail_rebuilt_by = null where month = '2026-11-01';
delete from public.doc201_expired_history_items;
select is(public.doc201_rebuild_expired_items('2027-05-01', pg_temp.u(1)), 'not_unavailable', '9o. a month with no marker row is still refused although its status reads NULL');
select is(public.doc201_rebuild_expired_items('2026-11-01', pg_temp.u(1)), 'rebuilt', '9p. a November marker with NULL detail_status: rebuilt');
select is((select detail_status || ':' || (detail_rebuilt_by = pg_temp.u(1))::text || ':' || (detail_count = (select count(*) from public.doc201_expired_history_items))::text
             from public.doc201_expired_history_months where month = '2026-11-01'), 'complete:true:true', '9q. ... complete, with its rows');

-- ---- 10. a mismatch on the first attempt only: the retry saves the list --------------------------------------------------------------------
select pg_temp.reset_freeze();
create function public.pgtap_mel_gate() returns trigger language plpgsql as $$
begin
  if current_setting('pgtap.mel_mode', true) = 'first' and coalesce(current_setting('pgtap.mel_done', true), '') <> '1' then
    perform set_config('pgtap.mel_done', '1', true);
    return null;
  end if;
  return new;
end $$;
create trigger pgtap_mel_gate before insert on public.doc201_expired_history_items for each row execute function public.pgtap_mel_gate();
select set_config('pgtap.mel_mode', 'first', true);
select is(public.doc201_freeze_expired_history('2026-12-02'), 11, '10a. the freeze runs');
select is((select detail_status from public.doc201_expired_history_months where month = '2026-11-01'), 'complete', '10b. a mismatch on the first attempt only gives complete (the retry)');
select is((select errors from public.cron_run_results where job_name = 'doc201-freeze-expired-history'), 0, '10c. ... and the run result has no error');
select is((select current_setting('pgtap.mel_done', true)), '1', '10d. the forcing really fired once (the test is not vacuous)');

-- ---- 11. a raise in the items insert: the handler persists the state, the counts survive ---------------------------------------------------------
select pg_temp.reset_freeze();
create function public.pgtap_mel_gate() returns trigger language plpgsql as $$
begin raise exception 'pgtap forced items failure'; end $$;
create trigger pgtap_mel_gate before insert on public.doc201_expired_history_items for each row execute function public.pgtap_mel_gate();
select is(public.doc201_freeze_expired_history('2026-12-02'), 11, '11a. a THROWING items insert does not fail the freeze');
select is((select detail_status || ':' || coalesce(detail_count::text, '-') from public.doc201_expired_history_months where month = '2026-11-01'), 'unavailable:-',
  '11b. November is unavailable (the handler wrote it: the items subtransaction had rolled back)');
select is((select count(*)::int from public.doc201_expired_history_months), 11, '11c. ... every marker survived');
select is((select count(*)::int from public.doc201_expired_history_snapshots where month = '2026-11-01'), (select count(*)::int from public.doc201_expired_counts_asof('2026-12-01') where expired_count > 0),
  '11d. ... and the counts');
select is((select count(*)::int from public.doc201_expired_history_items), 0, '11e. ... and no item');
select is((select errors || ':' || first_sqlstate from public.cron_run_results where job_name = 'doc201-freeze-expired-history'), '1:DL001', '11f. the run result is written: errors 1, DL001');
select is(public.doc201_rebuild_expired_items('2026-11-01', pg_temp.u(1)), 'still_mismatch', '11g. repair while the insert still raises: still_mismatch, nothing changed');

-- ---- 12. no table lock on a night with nothing to freeze, and no list before November ----------------------------------------------------------------
select pg_temp.reset_freeze();
select is(public.doc201_freeze_expired_history('2026-11-15'), 10, '12a. a run on 2026-11-15 freezes Jan..Oct');
select is((select count(*)::int from public.doc201_expired_history_items) + (select count(*)::int from public.doc201_expired_history_months where detail_status is not null), 0,
  '12b. ... with no items and no detail status (earlier months freeze counts exactly as before)');
select is((select errors || ':' || returned from public.cron_run_results where job_name = 'doc201-freeze-expired-history'), '0:10', '12c. ... and the run result is still written');

select * from finish();
rollback;
