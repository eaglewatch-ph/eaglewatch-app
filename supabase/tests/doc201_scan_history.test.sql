-- Proof for migrations 20261109150000 / 20261109150100 section 3 (scan history: doc201_scan_history, its capture / refusal triggers,
-- the backfill and the purge writers).
-- Run by `supabase test db`; everything rolls back, synthetic fixtures only (.invalid addresses, fixed UUIDs).
--
-- Under test:
--   S  structure: RLS on, ONE select policy gated on is_admin_tier (never the literal admin array), no session write grants, no sequence
--      grant, no FK on employee_id / record_id, writers closed to anon / authenticated, CHECKs tying the purge columns together.
--   C  capture: a renewal (version moves with the file) keeps the old scan ('renewal'), a plain replace keeps it ('replaced'), a delete keeps
--      it ('record_deleted'), a file removed (path -> NULL) archives it; expiry-only / remarks-only edits and the first attach write nothing;
--      the Security License record archives its file_license_generation; superseded_by is the session user.
--   E  an employee delete holding history + receipts succeeds (no FK) and leaves the rows.
--   R  RLS under REAL roles: guard sees own history only, supervisor / admin / department_manager as edr_read, a plain sa and anon nothing,
--      sessions cannot INSERT / UPDATE / DELETE and cannot EXECUTE the writers.
--   P  purge: begin refuses a live path (record / pending submission), begin -> finish stamps, finish idempotent and refused while the object
--      exists, the table is immutable apart from forward purge steps, the refusal trigger blocks reuse of a pending / purged path.
--   W  sweep candidates list pending rows and rows whose object is gone (never a live path).
--   B  backfill: an expiry edit's audit snapshot produces no row, duplicates collapse, live / pending-submission paths and missing objects
--      are excluded, a delete with a file is archived, a second run adds nothing.
begin;
create extension if not exists pgtap with schema extensions;
select plan(136);

-- ---- fixtures, created as the privileged connection ------------------------------------------------------------------
insert into auth.users (id, email, aud, role) values
  ('d0c22700-0000-4000-b000-000000000001', 'pgtap-sh-admin@pgtap.invalid', 'authenticated', 'authenticated'),
  ('d0c22700-0000-4000-b000-000000000002', 'pgtap-sh-sup@pgtap.invalid', 'authenticated', 'authenticated'),
  ('d0c22700-0000-4000-b000-000000000003', 'pgtap-sh-g1@pgtap.invalid', 'authenticated', 'authenticated'),
  ('d0c22700-0000-4000-b000-000000000004', 'pgtap-sh-g2@pgtap.invalid', 'authenticated', 'authenticated'),
  ('d0c22700-0000-4000-b000-000000000005', 'pgtap-sh-sa@pgtap.invalid', 'authenticated', 'authenticated'),
  ('d0c22700-0000-4000-b000-000000000006', 'pgtap-sh-dm@pgtap.invalid', 'authenticated', 'authenticated'),
  ('d0c22700-0000-4000-b000-000000000007', 'pgtap-sh-g1alt@pgtap.invalid', 'authenticated', 'authenticated');
update public.profiles set roles = array['admin'], status = 'active', full_name = 'SH Admin' where id = 'd0c22700-0000-4000-b000-000000000001';
update public.profiles set roles = array['supervisor'], status = 'active', full_name = 'SH Sup' where id = 'd0c22700-0000-4000-b000-000000000002';
update public.profiles set roles = array['guard'], status = 'active', full_name = 'SH G1' where id = 'd0c22700-0000-4000-b000-000000000003';
update public.profiles set roles = array['guard'], status = 'active', full_name = 'SH G2' where id = 'd0c22700-0000-4000-b000-000000000004';
update public.profiles set roles = array['sa'], status = 'active', full_name = 'SH SA' where id = 'd0c22700-0000-4000-b000-000000000005';
alter table public.profiles drop constraint if exists profiles_elevated_implies_admin;
update public.profiles set roles = array['department_manager'], status = 'active', full_name = 'SH DM' where id = 'd0c22700-0000-4000-b000-000000000006';
update public.profiles set roles = array['guard'], status = 'active', full_name = 'SH G1 Alt' where id = 'd0c22700-0000-4000-b000-000000000007';

insert into public.clients (id, name) values ('d0c22700-0000-4000-8000-0000000000d1', 'pgTAP SH Client');
insert into public.detachments (id, name, area, city, client_id, start_date)
values ('d0c22700-0000-4000-8000-000000000001', 'pgTAP SH D1', 'NCR', 'Pgtap City', 'd0c22700-0000-4000-8000-0000000000d1', '2025-01-01');
-- these stand for existing types, open to the in-scope supervisor: a new type is HR-only unless said otherwise
insert into public.document_types (id, key, label, requires_expiry, hr_only) values
  ('d0c22700-0000-4000-8000-00000000a001', 'pgtap_sh_a', 'pgTAP SH A', true, false),
  ('d0c22700-0000-4000-8000-00000000a002', 'pgtap_sh_u', 'pgTAP SH U (undated)', false, false);

create function pg_temp.eid(n int) returns uuid language sql immutable as
  $$ select ('d0c22700-0000-4000-9000-' || lpad(to_hex(n), 12, '0'))::uuid $$;
create function pg_temp.ta() returns uuid language sql immutable as $$ select 'd0c22700-0000-4000-8000-00000000a001'::uuid $$;
create function pg_temp.tu() returns uuid language sql immutable as $$ select 'd0c22700-0000-4000-8000-00000000a002'::uuid $$;
create function pg_temp.tl() returns uuid language sql stable as $$ select id from public.document_types where key = 'security_license' $$;
create function pg_temp.u_admin() returns uuid language sql immutable as $$ select 'd0c22700-0000-4000-b000-000000000001'::uuid $$;
create function pg_temp.rid(n int, t uuid) returns uuid language sql stable as
  $$ select id from public.employee_document_records where employee_id = pg_temp.eid(n) and document_type_id = t $$;
-- a record with a file; the scan is stamped as the current version's
create function pg_temp.mk(n int, t uuid, exp date, p text) returns void language plpgsql as $$
begin
  insert into public.employee_document_records (employee_id, document_type_id, expiry_date, issue_date, file_path, file_name, file_size, mime_type)
  values (pg_temp.eid(n), t, exp, '2026-01-01', p, 'f-' || p, 1234, 'application/pdf');
  update public.employee_document_records set file_generation = generation where id = pg_temp.rid(n, t) and file_path is not null;
end $$;
create function pg_temp.hist(n int) returns bigint language sql stable as
  $$ select count(*) from public.doc201_scan_history where employee_id = pg_temp.eid(n) $$;
create function pg_temp.hid(p text) returns bigint language sql stable as
  $$ select id from public.doc201_scan_history where file_path = p order by id desc limit 1 $$;
create function pg_temp.obj(p text) returns void language sql as
  $$ insert into storage.objects (bucket_id, name) values ('employee-documents', p) $$;
create function pg_temp.st(j jsonb) returns text language sql immutable as $$ select j ->> 'status' $$;

-- employees: 1,2 (guards with accounts), 3..12 capture / purge / sweep / backfill fixtures, 13 delete
insert into public.employees (id, employee_type, status, detachment_id, first_name, last_name, user_id)
select pg_temp.eid(n), 'guard', 'on_duty', 'd0c22700-0000-4000-8000-000000000001', 'pgtap', 'sh-' || n,
       case n when 1 then 'd0c22700-0000-4000-b000-000000000003'::uuid when 2 then 'd0c22700-0000-4000-b000-000000000004'::uuid end
  from generate_series(1, 16) n;
update public.employees set linked_user_ids = array['d0c22700-0000-4000-b000-000000000007'::uuid] where id = pg_temp.eid(1);
-- the supervisor account supervises D1, where every fixture guard works (#2697: a supervisor reads only the guards of their detachments)
insert into public.employees (id, employee_type, status, detachment_id, first_name, last_name, user_id)
values (pg_temp.eid(901), 'supervisor', 'on_duty', null, 'pgtap', 'sh-sup', 'd0c22700-0000-4000-b000-000000000002');
insert into public.detachment_supervisors (detachment_id, employee_id, position)
values ('d0c22700-0000-4000-8000-000000000001', pg_temp.eid(901), 'Supervisor');

-- ---- S. structure ------------------------------------------------------------------------------------------------------
select is((select relrowsecurity from pg_class where oid = 'public.doc201_scan_history'::regclass), true, 'S1. RLS is on');
select is((select string_agg(policyname || ':' || permissive, ',' order by policyname) from pg_policies where schemaname = 'public' and tablename = 'doc201_scan_history'),
          'doc201_scan_history_hr_only_types:RESTRICTIVE,doc201_scan_history_read:PERMISSIVE', 'S2. exactly the read policy and the restrictive HR-only narrowing');
select is((select cmd from pg_policies where schemaname = 'public' and tablename = 'doc201_scan_history' and policyname = 'doc201_scan_history_read'), 'SELECT', 'S3. ... and it is the SELECT policy');
select ok((select qual from pg_policies where schemaname = 'public' and tablename = 'doc201_scan_history' and policyname = 'doc201_scan_history_read') = (select qual from pg_policies where schemaname = 'public' and tablename = 'doc201_hard_copy_receipts' and policyname = 'doc201_hard_copy_receipts_read')
          or replace((select qual from pg_policies where schemaname = 'public' and tablename = 'doc201_scan_history' and policyname = 'doc201_scan_history_read'), 'doc201_scan_history', 'T')
           = replace((select qual from pg_policies where schemaname = 'public' and tablename = 'doc201_hard_copy_receipts' and policyname = 'doc201_hard_copy_receipts_read'), 'doc201_hard_copy_receipts', 'T'),
  'S4. the policy predicate is the receipts ledger''s, table name aside');
select ok((select qual from pg_policies where schemaname = 'public' and tablename = 'doc201_scan_history' and policyname = 'doc201_scan_history_read') like '%is_admin_tier%'
          and (select qual from pg_policies where schemaname = 'public' and tablename = 'doc201_scan_history' and policyname = 'doc201_scan_history_read') not like '%''admin''%', 'S5. gated on is_admin_tier, not the literal admin array');
select is((select string_agg(privilege_type, ',' order by privilege_type) from information_schema.role_table_grants
            where table_schema = 'public' and table_name = 'doc201_scan_history' and grantee = 'authenticated'), 'SELECT', 'S6. authenticated holds SELECT only');
select is((select count(*) from information_schema.role_table_grants where table_schema = 'public' and table_name = 'doc201_scan_history' and grantee in ('anon', 'PUBLIC')),
  0::bigint, 'S7. anon / PUBLIC hold nothing');
select ok(has_table_privilege('service_role', 'public.doc201_scan_history', 'INSERT'), 'S8. service_role has ALL');
select ok(not has_sequence_privilege('authenticated', 'public.doc201_scan_history_id_seq', 'USAGE'), 'S9. the identity sequence is granted to nobody');
select is((select count(*) from pg_constraint where conrelid = 'public.doc201_scan_history'::regclass and contype = 'f'), 0::bigint, 'S10. no foreign keys at all (employee delete is never blocked)');
select ok(not has_function_privilege('authenticated', 'public.doc201_scan_history_purge_begin(bigint,uuid,text)', 'EXECUTE'), 'S11. begin: no EXECUTE for authenticated');
select ok(not has_function_privilege('anon', 'public.doc201_scan_history_purge_finish(bigint,uuid)', 'EXECUTE'), 'S12. finish: no EXECUTE for anon');
select ok(not has_function_privilege('authenticated', 'public.doc201_scan_history_sweep_candidates(int)', 'EXECUTE'), 'S13. sweep: no EXECUTE for authenticated');
select ok(has_function_privilege('service_role', 'public.doc201_scan_history_purge_begin(bigint,uuid,text)', 'EXECUTE')
          and has_function_privilege('service_role', 'public.doc201_scan_history_purge_finish(bigint,uuid)', 'EXECUTE')
          and has_function_privilege('service_role', 'public.doc201_scan_history_sweep_candidates(int)', 'EXECUTE'), 'S14. service_role can EXECUTE all three');
select ok(not has_function_privilege('service_role', 'public.doc201_backfill_scan_history()', 'EXECUTE'), 'S15. the backfill function is owner-only');
select is((select string_agg(tgname, ',' order by tgname) from pg_trigger where tgrelid = 'public.employee_document_records'::regclass and not tgisinternal and tgname like 'trg_edr_scan_history%'),
  'trg_edr_scan_history_capture,trg_edr_scan_history_delete,trg_edr_scan_history_refuse', 'S16. the three triggers exist on the records table');
select throws_ok($$ insert into public.doc201_scan_history (employee_id, file_path, reason) values ('d0c22700-0000-4000-9000-000000000001', 'x', 'bogus') $$,
  '23514', null, 'S17. reason CHECK');
select throws_ok($$ insert into public.doc201_scan_history (employee_id, file_path, reason, purge_state) values ('d0c22700-0000-4000-9000-000000000001', 'x', 'replaced', 'pending') $$,
  '23514', null, 'S18. a pending row needs purge_reason and purge_requested_at');
select throws_ok($$ insert into public.doc201_scan_history (employee_id, file_path, reason, purge_reason) values ('d0c22700-0000-4000-9000-000000000001', 'x', 'replaced', 'manual') $$,
  '23514', null, 'S19. a kept row carries no purge columns');
select throws_ok($$ insert into public.doc201_scan_history (employee_id, file_path, reason, purge_state, purge_reason, purge_requested_at)
                    values ('d0c22700-0000-4000-9000-000000000001', 'x', 'replaced', 'purged', 'manual', now()) $$, '23514', null, 'S20. a purged row needs purged_at');
select throws_ok($$ insert into public.doc201_scan_history (employee_id, file_path, reason, purge_state, purge_reason, purge_requested_at, purged_at)
                    values ('d0c22700-0000-4000-9000-000000000001', 'x', 'replaced', 'pending', 'bogus', now(), now()) $$, '23514', null, 'S21. purge_reason CHECK');

-- ---- C. capture ---------------------------------------------------------------------------------------------------------
select pg_temp.mk(3, pg_temp.ta(), '2027-01-01', 'sh/e3/a1');
select is(pg_temp.hist(3), 0::bigint, 'C1. the first attach (insert, and the stamp update) archives nothing');
update public.employee_document_records set expiry_date = '2027-02-01' where id = pg_temp.rid(3, pg_temp.ta());
update public.employee_document_records set remarks = 'checked' where id = pg_temp.rid(3, pg_temp.ta());
update public.employee_document_records set document_number = 'N-1', issue_date = '2026-02-01' where id = pg_temp.rid(3, pg_temp.ta());
select is(pg_temp.hist(3), 0::bigint, 'C2. expiry-only, remarks-only and number / issue-date edits produce NO history row');
-- renewal: the version moves with the file; no explicit generation, so the BEFORE generation trigger mints it
update public.employee_document_records set file_path = 'sh/e3/a2', file_name = 'f-sh/e3/a2', expiry_date = '2028-01-01' where id = pg_temp.rid(3, pg_temp.ta());
select is(pg_temp.hist(3), 1::bigint, 'C3. a renewal (file + expiry in one statement) archives the old scan');
select is((select reason from public.doc201_scan_history where file_path = 'sh/e3/a1'), 'renewal', 'C4. ... reason renewal');
select is((select for_expiry from public.doc201_scan_history where file_path = 'sh/e3/a1'), '2027-02-01'::date, 'C5. ... for_expiry is the OLD expiry');
select ok((select file_generation from public.doc201_scan_history where file_path = 'sh/e3/a1') is not null
          and (select file_generation from public.doc201_scan_history where file_path = 'sh/e3/a1') <> (select generation from public.employee_document_records where id = pg_temp.rid(3, pg_temp.ta())),
  'C6. ... file_generation is the version the old scan was for (not the new generation)');
select is((select doc_key from public.doc201_scan_history where file_path = 'sh/e3/a1'), 'pgtap_sh_a', 'C7. ... doc_key from the catalog');
select is((select (file_name, file_size, mime_type)::text from public.doc201_scan_history where file_path = 'sh/e3/a1'), '(f-sh/e3/a1,1234,application/pdf)', 'C8. ... the old file metadata is kept');
select ok((select uploaded_at from public.doc201_scan_history where file_path = 'sh/e3/a1') is not null
          and (select record_id from public.doc201_scan_history where file_path = 'sh/e3/a1') = pg_temp.rid(3, pg_temp.ta()), 'C9. ... uploaded_at set, record_id points at the record');
select is((select superseded_by from public.doc201_scan_history where file_path = 'sh/e3/a1'), null::uuid, 'C10. no session: superseded_by is NULL');
-- the new scan is current; replace it without moving the version
update public.employee_document_records set file_generation = generation where id = pg_temp.rid(3, pg_temp.ta());
select set_config('request.jwt.claims', '{"sub":"d0c22700-0000-4000-b000-000000000001","role":"authenticated"}', true);
update public.employee_document_records set file_path = 'sh/e3/a3' where id = pg_temp.rid(3, pg_temp.ta());
select set_config('request.jwt.claims', '', true);
select is((select reason from public.doc201_scan_history where file_path = 'sh/e3/a2'), 'replaced', 'C11. a file swap on the same version is reason replaced');
select is((select superseded_by from public.doc201_scan_history where file_path = 'sh/e3/a2'), pg_temp.u_admin(), 'C12. ... superseded_by is the session user');
select is((select for_expiry from public.doc201_scan_history where file_path = 'sh/e3/a2'), '2028-01-01'::date, 'C13. ... for_expiry is the (unchanged) expiry');
-- a writer-style statement: explicit new generation + file
update public.employee_document_records set file_path = 'sh/e3/a4', generation = gen_random_uuid() where id = pg_temp.rid(3, pg_temp.ta());
select is((select reason from public.doc201_scan_history where file_path = 'sh/e3/a3'), 'renewal', 'C14. an explicit generation mint with a new file is a renewal');
-- file removed
update public.employee_document_records set file_path = null where id = pg_temp.rid(3, pg_temp.ta());
select is((select reason from public.doc201_scan_history where file_path = 'sh/e3/a4'), 'replaced', 'C15. a file removed (path -> NULL) archives the scan (replaced)');
select is(pg_temp.hist(3), 4::bigint, 'C16. four archived scans for the record so far');
-- attach to a fileless record writes nothing; then a delete
update public.employee_document_records set file_path = 'sh/e3/a5' where id = pg_temp.rid(3, pg_temp.ta());
select is(pg_temp.hist(3), 4::bigint, 'C17. attaching a file to a fileless record archives nothing');
delete from public.employee_document_records where id = pg_temp.rid(3, pg_temp.ta());
select is(pg_temp.hist(3), 5::bigint, 'C18. a record delete archives its file');
select is((select reason from public.doc201_scan_history where file_path = 'sh/e3/a5'), 'record_deleted', 'C19. ... reason record_deleted');
-- a fileless record delete archives nothing
insert into public.employee_document_records (employee_id, document_type_id, expiry_date) values (pg_temp.eid(4), pg_temp.ta(), '2027-01-01');
delete from public.employee_document_records where employee_id = pg_temp.eid(4);
select is(pg_temp.hist(4), 0::bigint, 'C20. deleting a record without a file archives nothing');
-- an undated type: the issue date is the version
select pg_temp.mk(4, pg_temp.tu(), null, 'sh/e4/u1');
update public.employee_document_records set file_path = 'sh/e4/u2', issue_date = '2026-06-01' where id = pg_temp.rid(4, pg_temp.tu());
select is((select reason from public.doc201_scan_history where file_path = 'sh/e4/u1'), 'renewal', 'C21. an undated type moving issue_date with the file is a renewal');
-- the Security License record archives file_license_generation, not file_generation
select pg_temp.mk(5, pg_temp.tl(), '2027-05-01', 'sh/e5/l1');
update public.employee_document_records set file_license_generation = '11111111-1111-4111-8111-111111111111', file_generation = null where id = pg_temp.rid(5, pg_temp.tl());
update public.employee_document_records set file_path = 'sh/e5/l2' where id = pg_temp.rid(5, pg_temp.tl());
select is((select file_generation from public.doc201_scan_history where file_path = 'sh/e5/l1'), '11111111-1111-4111-8111-111111111111'::uuid, 'C22. a Security License scan archives its file_license_generation');
select is((select doc_key from public.doc201_scan_history where file_path = 'sh/e5/l1'), 'security_license', 'C23. ... doc_key security_license');
-- a no-op file_path write (same value) archives nothing
update public.employee_document_records set file_path = 'sh/e5/l2' where id = pg_temp.rid(5, pg_temp.tl());
select is(pg_temp.hist(5), 1::bigint, 'C24. re-writing the same file_path archives nothing');
-- the history insert in the capture does not break a bulk statement over several rows
select pg_temp.mk(6, pg_temp.ta(), '2027-01-01', 'sh/e6/a1');
select pg_temp.mk(7, pg_temp.ta(), '2027-01-01', 'sh/e7/a1');
update public.employee_document_records set file_path = file_path || '-v2' where employee_id in (pg_temp.eid(6), pg_temp.eid(7));
select is((select count(*) from public.doc201_scan_history where employee_id in (pg_temp.eid(6), pg_temp.eid(7))), 2::bigint, 'C25. a multi-row UPDATE archives each row''s old scan');

-- ---- E. employee delete ---------------------------------------------------------------------------------------------------
select pg_temp.mk(13, pg_temp.ta(), '2027-01-01', 'sh/e13/a1');
update public.employee_document_records set file_path = 'sh/e13/a2' where id = pg_temp.rid(13, pg_temp.ta());
insert into public.doc201_hard_copy_receipts (employee_id, document_type_id, doc_key, for_generation, action, received_on, recorded_by)
values (pg_temp.eid(13), pg_temp.ta(), 'pgtap_sh_a', gen_random_uuid(), 'received', '2026-11-01', pg_temp.u_admin());
select is(pg_temp.hist(13), 1::bigint, 'E1. the employee holds one archived scan before the delete');
select lives_ok($$ delete from public.employees where id = 'd0c22700-0000-4000-9000-00000000000d' $$, 'E2. deleting an employee with history, a live scan and receipts succeeds');
select is(pg_temp.hist(13), 2::bigint, 'E3. the archive survives and gains the cascade-deleted record''s live scan');
select is((select reason from public.doc201_scan_history where file_path = 'sh/e13/a2'), 'record_deleted', 'E4. ... reason record_deleted');
select is((select count(*) from public.doc201_hard_copy_receipts where employee_id = pg_temp.eid(13)), 1::bigint, 'E5. the receipts survive too');

-- ---- R. RLS under real roles ----------------------------------------------------------------------------------------------
select pg_temp.mk(1, pg_temp.ta(), '2027-01-01', 'sh/e1/a1');
update public.employee_document_records set file_path = 'sh/e1/a2' where id = pg_temp.rid(1, pg_temp.ta());
select pg_temp.mk(2, pg_temp.ta(), '2027-01-01', 'sh/e2/a1');
update public.employee_document_records set file_path = 'sh/e2/a2' where id = pg_temp.rid(2, pg_temp.ta());
create temp table sh_ids as select pg_temp.hid('sh/e1/a1') as h1, pg_temp.hid('sh/e2/a1') as h2;
grant select on sh_ids to authenticated, anon;

set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"d0c22700-0000-4000-b000-000000000003","role":"authenticated"}', true);
select is((select count(*) from public.doc201_scan_history where employee_id in ('d0c22700-0000-4000-9000-000000000001', 'd0c22700-0000-4000-9000-000000000002')), 1::bigint,
  'R1a. guard 1 reads only their own history');
select is((select count(*) from public.doc201_scan_history where employee_id = 'd0c22700-0000-4000-9000-000000000002'), 0::bigint, 'R1b. ... not guard 2''s');
select throws_ok($$ insert into public.doc201_scan_history (employee_id, file_path, reason) values ('d0c22700-0000-4000-9000-000000000001', 'x', 'replaced') $$,
  '42501', null, 'R2a. a session cannot INSERT');
select throws_ok($$ update public.doc201_scan_history set purge_state = 'pending' $$, '42501', null, 'R2b. a session cannot UPDATE');
select throws_ok($$ delete from public.doc201_scan_history $$, '42501', null, 'R2c. a session cannot DELETE');
select throws_ok($$ select public.doc201_scan_history_purge_begin(1, null, 'manual') $$, '42501', null, 'R2d. a session cannot EXECUTE purge_begin');
select throws_ok($$ select public.doc201_scan_history_purge_finish(1, null) $$, '42501', null, 'R2e. a session cannot EXECUTE purge_finish');
select throws_ok($$ select * from public.doc201_scan_history_sweep_candidates(10) $$, '42501', null, 'R2f. a session cannot EXECUTE the sweep reader');
select set_config('request.jwt.claims', '{"sub":"d0c22700-0000-4000-b000-000000000007","role":"authenticated"}', true);
select is((select count(*) from public.doc201_scan_history where employee_id = 'd0c22700-0000-4000-9000-000000000001'), 1::bigint, 'R3a. the guard''s linked account reads the guard''s history');
select is((select count(*) from public.doc201_scan_history where employee_id = 'd0c22700-0000-4000-9000-000000000002'), 0::bigint, 'R3b. ... and nobody else''s');
select set_config('request.jwt.claims', '{"sub":"d0c22700-0000-4000-b000-000000000004","role":"authenticated"}', true);
select is((select count(*) from public.doc201_scan_history where employee_id = 'd0c22700-0000-4000-9000-000000000001'), 0::bigint, 'R4a. guard 2 cannot read guard 1''s history');
select is((select count(*) from public.doc201_scan_history where employee_id = 'd0c22700-0000-4000-9000-000000000002'), 1::bigint, 'R4b. ... reads their own');
select set_config('request.jwt.claims', '{"sub":"d0c22700-0000-4000-b000-000000000005","role":"authenticated"}', true);
select is((select count(*) from public.doc201_scan_history), 0::bigint, 'R5. a plain sa reads no history');
select set_config('request.jwt.claims', '{"sub":"d0c22700-0000-4000-b000-000000000002","role":"authenticated"}', true);
select cmp_ok((select count(*) from public.doc201_scan_history where employee_id in ('d0c22700-0000-4000-9000-000000000001', 'd0c22700-0000-4000-9000-000000000002')), '=', 2::bigint, 'R6. a supervisor of D1 reads the history of D1''s guards');
select set_config('request.jwt.claims', '{"sub":"d0c22700-0000-4000-b000-000000000001","role":"authenticated"}', true);
select cmp_ok((select count(*) from public.doc201_scan_history where employee_id in ('d0c22700-0000-4000-9000-000000000001', 'd0c22700-0000-4000-9000-000000000002')), '=', 2::bigint, 'R7. an admin reads all history');
select set_config('request.jwt.claims', '{"sub":"d0c22700-0000-4000-b000-000000000006","role":"authenticated"}', true);
select cmp_ok((select count(*) from public.doc201_scan_history where employee_id in ('d0c22700-0000-4000-9000-000000000001', 'd0c22700-0000-4000-9000-000000000002')), '=', 2::bigint, 'R8. an admin-tier user without the literal admin role reads all history');
reset role;
set local role service_role;
select cmp_ok((select count(*) from public.doc201_scan_history), '>=', 2::bigint, 'R9. the service role reads the archive');
reset role;
set local role anon;
select throws_ok($$ select count(*) from public.doc201_scan_history $$, '42501', null, 'R10a. anon cannot read the archive');
select throws_ok($$ select public.doc201_scan_history_purge_begin(1, null, 'manual') $$, '42501', null, 'R10b. anon cannot EXECUTE purge_begin');
reset role;
-- the real writer is the service role: the DEFINER capture trigger archives for it too
set local role service_role;
select lives_ok($$ update public.employee_document_records set file_path = 'sh/e1/a3' where employee_id = 'd0c22700-0000-4000-9000-000000000001' $$,
  'R11a. a service-role write replaces a scan and the capture trigger archives it');
reset role;
select is((select count(*) from public.doc201_scan_history where file_path = 'sh/e1/a2'), 1::bigint, 'R11b. ... the row is there');

-- ---- P. purge -----------------------------------------------------------------------------------------------------------
select pg_temp.mk(8, pg_temp.ta(), '2027-01-01', 'sh/e8/a1');
update public.employee_document_records set file_path = 'sh/e8/a2' where id = pg_temp.rid(8, pg_temp.ta());
select pg_temp.obj('sh/e8/a1');
select pg_temp.obj('sh/e8/a2');
set local role service_role;
select is(pg_temp.st(public.doc201_scan_history_purge_begin(pg_temp.hid('sh/e8/a1'), pg_temp.u_admin(), 'bogus')), 'invalid', 'P1. an unknown reason is invalid');
select is(pg_temp.st(public.doc201_scan_history_purge_begin(-1, pg_temp.u_admin(), 'manual')), 'not_found', 'P2. an unknown id is not_found');
reset role;
-- a history row whose path is the record''s CURRENT scan (a stale / reused path) is a live reference
insert into public.doc201_scan_history (employee_id, record_id, file_path, reason) values (pg_temp.eid(8), pg_temp.rid(8, pg_temp.ta()), 'sh/e8/a2', 'replaced');
set local role service_role;
select is(pg_temp.st(public.doc201_scan_history_purge_begin(pg_temp.hid('sh/e8/a2'), pg_temp.u_admin(), 'manual')), 'live_reference', 'P3. begin refuses a path a record still points at');
reset role;
select is((select purge_state from public.doc201_scan_history where id = pg_temp.hid('sh/e8/a2')), null::text, 'P4. ... and changes nothing');
-- a pending renewal submission's file is a live reference too
insert into public.doc201_renewal_submissions (employee_id, document_type_id, proposed_expiry, file_path, submitted_by, status)
values (pg_temp.eid(9), pg_temp.ta(), '2028-01-01', 'sh/e9/sub1', pg_temp.u_admin(), 'pending');
insert into public.doc201_scan_history (employee_id, file_path, reason) values (pg_temp.eid(9), 'sh/e9/sub1', 'replaced');
set local role service_role;
select is(pg_temp.st(public.doc201_scan_history_purge_begin(pg_temp.hid('sh/e9/sub1'), pg_temp.u_admin(), 'manual')), 'live_reference', 'P5. begin refuses a path a pending renewal submission points at');
reset role;
update public.doc201_renewal_submissions set status = 'withdrawn' where file_path = 'sh/e9/sub1';
set local role service_role;
select is(pg_temp.st(public.doc201_scan_history_purge_begin(pg_temp.hid('sh/e9/sub1'), pg_temp.u_admin(), 'manual')), 'pending', 'P6. ... once the submission is no longer pending the path is purgeable');
reset role;
-- the happy path
set local role service_role;
select is(pg_temp.st(public.doc201_scan_history_purge_begin(pg_temp.hid('sh/e8/a1'), pg_temp.u_admin(), 'manual')), 'pending', 'P7. begin on a kept, unreferenced scan -> pending');
select is(public.doc201_scan_history_purge_begin(pg_temp.hid('sh/e8/a1'), pg_temp.u_admin(), 'manual') ->> 'file_path' || '|' || 'employee-documents', 'sh/e8/a1|employee-documents', 'P8. ... returns the file path and the bucket');
reset role;
select is((select (purge_state, purge_reason, purge_requested_by)::text from public.doc201_scan_history where id = pg_temp.hid('sh/e8/a1')),
  '(pending,manual,d0c22700-0000-4000-b000-000000000001)', 'P9. ... the row is pending with reason and actor');
select ok((select purge_requested_at from public.doc201_scan_history where id = pg_temp.hid('sh/e8/a1')) is not null and (select purged_at from public.doc201_scan_history where id = pg_temp.hid('sh/e8/a1')) is null, 'P10. ... requested_at set, purged_at not yet');
set local role service_role;
select is(pg_temp.st(public.doc201_scan_history_purge_begin(pg_temp.hid('sh/e8/a1'), '00000000-0000-4000-8000-000000000099', 'retention')), 'pending', 'P11. begin on a pending row is idempotent');
reset role;
select is((select purge_reason from public.doc201_scan_history where id = pg_temp.hid('sh/e8/a1')), 'manual', 'P12. ... and keeps the first request''s reason');
set local role service_role;
select is(pg_temp.st(public.doc201_scan_history_purge_finish(pg_temp.hid('sh/e8/a1'), pg_temp.u_admin())), 'object_exists', 'P13. finish refuses while the object is still in storage');
reset role;
select set_config('storage.allow_delete_query', 'true', true);   -- what the Storage API sets when it deletes an object
delete from storage.objects where bucket_id = 'employee-documents' and name = 'sh/e8/a1';
set local role service_role;
select is(pg_temp.st(public.doc201_scan_history_purge_finish(pg_temp.hid('sh/e8/a1'), pg_temp.u_admin())), 'purged', 'P14. finish after the object delete stamps purged');
reset role;
select is((select (purge_state, purged_by)::text from public.doc201_scan_history where id = pg_temp.hid('sh/e8/a1')), '(purged,d0c22700-0000-4000-b000-000000000001)', 'P15. ... purge_state purged, purged_by the actor');
create temp table p8at as select purged_at as t from public.doc201_scan_history where id = pg_temp.hid('sh/e8/a1');
set local role service_role;
select is(pg_temp.st(public.doc201_scan_history_purge_finish(pg_temp.hid('sh/e8/a1'), '00000000-0000-4000-8000-000000000099')), 'already_purged', 'P16. finish is idempotent');
select is(pg_temp.st(public.doc201_scan_history_purge_begin(pg_temp.hid('sh/e8/a1'), pg_temp.u_admin(), 'manual')), 'already_purged', 'P17. begin on a purged row -> already_purged');
select is(pg_temp.st(public.doc201_scan_history_purge_finish(pg_temp.hid('sh/e1/a1'), null)), 'not_pending', 'P18. finish on a row never begun -> not_pending');
select is(pg_temp.st(public.doc201_scan_history_purge_finish(-1, null)), 'not_found', 'P19. finish on an unknown id -> not_found');
reset role;
select is((select purged_at from public.doc201_scan_history where id = pg_temp.hid('sh/e8/a1')), (select t from p8at), 'P20. the second finish did not re-stamp purged_at');
-- immutability
select throws_ok($$ update public.doc201_scan_history set file_path = 'elsewhere' where file_path = 'sh/e1/a1' $$, 'P0001', null, 'P21. the archived fields cannot change');
select throws_ok($$ update public.doc201_scan_history set reason = 'backfill' where file_path = 'sh/e1/a1' $$, 'P0001', null, 'P22. ... reason included');
select throws_ok($$ update public.doc201_scan_history set purge_state = 'purged', purge_reason = 'manual', purge_requested_at = now(), purged_at = now() where file_path = 'sh/e1/a1' $$,
  'P0001', null, 'P23. a purge cannot skip the pending step');
select throws_ok($$ update public.doc201_scan_history set purge_state = null, purge_reason = null, purge_requested_at = null, purge_requested_by = null, purged_at = null, purged_by = null
                    where file_path = 'sh/e8/a1' $$, 'P0001', null, 'P24. a purged row cannot go back');
select throws_ok($$ update public.doc201_scan_history set purged_at = now() - interval '1 day' where file_path = 'sh/e8/a1' $$, 'P0001', null, 'P25. a purged row''s stamps are frozen');
-- refusal trigger
select throws_ok($$ insert into public.employee_document_records (employee_id, document_type_id, expiry_date, file_path) values ('d0c22700-0000-4000-9000-00000000000a', 'd0c22700-0000-4000-8000-00000000a001', '2027-01-01', 'sh/e8/a1') $$,
  '23514', null, 'P26. a NEW record cannot be created on a purged path');
select pg_temp.mk(10, pg_temp.ta(), '2027-01-01', 'sh/e10/a1');
select throws_ok($$ update public.employee_document_records set file_path = 'sh/e8/a1' where employee_id = 'd0c22700-0000-4000-9000-00000000000a' $$, '23514', null, 'P27. an UPDATE cannot point a record at a purged path');
set local role service_role;
select is(pg_temp.st(public.doc201_scan_history_purge_begin(pg_temp.hid('sh/e9/sub1'), null, 'retention')), 'pending', 'P28. (setup) a second row goes pending');
reset role;
select throws_ok($$ update public.employee_document_records set file_path = 'sh/e9/sub1' where employee_id = 'd0c22700-0000-4000-9000-00000000000a' $$, '23514', null, 'P29. ... a PENDING path is refused too');
select lives_ok($$ update public.employee_document_records set file_path = 'sh/e1/a1' where employee_id = 'd0c22700-0000-4000-9000-00000000000a' $$, 'P30. a path whose history row is merely kept is allowed (positive control)');
select lives_ok($$ update public.employee_document_records set remarks = 'x' where employee_id = 'd0c22700-0000-4000-9000-00000000000a' $$, 'P31. editing other columns of a record is never refused');
-- R1-B1: the attach trigger and purge_begin serialise on ONE transaction-scoped advisory lock keyed by the path (a plain EXISTS on either
-- side cannot see the other's uncommitted write). Both writes above ran in this transaction, so both keys are held by this backend.
create function pg_temp.path_lock_held(p text) returns boolean language sql stable as $$
  select exists (
    select 1 from pg_locks l,
         lateral (select hashtextextended('doc201_scan_path|' || p, 0) as k) x
     where l.locktype = 'advisory' and l.pid = pg_backend_pid() and l.objsubid = 1
       and l.classid = ((x.k >> 32) & 4294967295)::oid and l.objid = (x.k & 4294967295)::oid)
$$;
select ok(pg_temp.path_lock_held('sh/e1/a1'), 'P32. attaching a file_path takes the path advisory lock (the refusal trigger)');
select ok(pg_temp.path_lock_held('sh/e9/sub1'), 'P33. purge_begin takes the SAME path advisory lock');
select ok(not pg_temp.path_lock_held('sh/never/touched'), 'P34. (negative control) a path nobody touched holds no lock');

-- ---- W. sweep -------------------------------------------------------------------------------------------------------------
-- state now: sh/e9/sub1 pending (object absent, no live ref); sh/e8/a1 purged; sh/e2/a1 kept + object absent (-> missing); sh/e8/a2 kept, live (no object? it exists)
select pg_temp.mk(11, pg_temp.ta(), '2027-01-01', 'sh/e11/a1');
update public.employee_document_records set file_path = 'sh/e11/a2' where id = pg_temp.rid(11, pg_temp.ta());
select pg_temp.obj('sh/e11/a1');                                     -- kept, object present: NOT a candidate
select pg_temp.mk(12, pg_temp.ta(), '2027-01-01', 'sh/e12/a1');
update public.employee_document_records set file_path = 'sh/e12/a2' where id = pg_temp.rid(12, pg_temp.ta());
select pg_temp.obj('sh/e12/a1');
set local role service_role;
select public.doc201_scan_history_purge_begin(pg_temp.hid('sh/e12/a1'), null, 'manual');   -- pending with the object still present: retry candidate
reset role;
set local role service_role;
create temp table sweep as select * from public.doc201_scan_history_sweep_candidates(1000);
reset role;
select is((select kind from sweep where file_path = 'sh/e9/sub1'), 'pending', 'W1. a pending row (delete done, stamp lost) is a pending candidate');
select is((select object_exists from sweep where file_path = 'sh/e9/sub1'), false, 'W2. ... with the object gone');
select is((select (kind, object_exists)::text from sweep where file_path = 'sh/e12/a1'), '(pending,t)', 'W3. a pending row whose object still exists is flagged so the sweep retries the delete');
select is((select (kind, purge_reason)::text from sweep where file_path = 'sh/e2/a1'), '(missing,missing)', 'W4. a kept row whose object is gone is a missing candidate with reason missing');
select is((select count(*) from sweep where file_path = 'sh/e11/a1'), 0::bigint, 'W5. a kept row whose object exists is not a candidate');
select is((select count(*) from sweep where file_path = 'sh/e8/a1'), 0::bigint, 'W6. a purged row is not a candidate');
select is((select count(*) from sweep where file_path = 'sh/e8/a2'), 0::bigint, 'W7. a path a record still points at is never a candidate (even with the object missing)');
set local role service_role;
select is((select count(*) from public.doc201_scan_history_sweep_candidates(2)), 2::bigint, 'W8. the limit is honoured');
select is(pg_temp.st(public.doc201_scan_history_purge_begin(pg_temp.hid('sh/e11/a1'), null, 'missing')), 'object_exists', 'W9. begin(missing) is refused while the object exists');
select is(pg_temp.st(public.doc201_scan_history_purge_begin(pg_temp.hid('sh/e2/a1'), null, 'missing')), 'pending', 'W10. begin(missing) on a gone object -> pending');
select is(pg_temp.st(public.doc201_scan_history_purge_finish(pg_temp.hid('sh/e2/a1'), null)), 'purged', 'W11. ... finish stamps it purged');
select is(pg_temp.st(public.doc201_scan_history_purge_finish(pg_temp.hid('sh/e9/sub1'), null)), 'purged', 'W12. a pending row with the object gone is completed by finish');
reset role;
select is((select purge_reason from public.doc201_scan_history where file_path = 'sh/e2/a1'), 'missing', 'W13. the missing row carries purge_reason missing');
select is((select count(*) from public.doc201_scan_history where file_path = 'sh/e2/a1' and purge_requested_by is null and purged_by is null), 1::bigint, 'W14. a system stamp has no actor');

-- ---- B. backfill ----------------------------------------------------------------------------------------------------------
-- audit fixtures for record B1 (employee 14): file p1 -> p2 (object p1 exists), a later duplicate transition of the same path, a pure expiry
-- edit, and an earlier insert that fixes uploaded_at; a live path, a gone path, a pending-submission path, a delete with a file.
insert into public.employee_document_records (id, employee_id, document_type_id, expiry_date, file_path)
values ('d0c22700-0000-4000-a000-0000000000b1', pg_temp.eid(14), pg_temp.ta(), '2029-01-01', 'sh/bf/p2');
insert into public.employee_document_records (id, employee_id, document_type_id, expiry_date, file_path)
values ('d0c22700-0000-4000-a000-0000000000b2', pg_temp.eid(15), pg_temp.ta(), '2029-01-01', 'sh/bf/live-now');
delete from public.employee_document_records_audit where document_record_id in ('d0c22700-0000-4000-a000-0000000000b1', 'd0c22700-0000-4000-a000-0000000000b2');
insert into public.employee_document_records_audit (document_record_id, employee_id, op, changed_at, changed_by, old_row, new_row, changed_fields) values
  ('d0c22700-0000-4000-a000-0000000000b1', pg_temp.eid(14), 'insert', '2026-01-10 08:00+08', null, null,
     jsonb_build_object('file_path', 'sh/bf/p1', 'expiry_date', '2026-12-01'), null),
  -- a pure expiry edit: same file both sides -> never a row
  ('d0c22700-0000-4000-a000-0000000000b1', pg_temp.eid(14), 'update', '2026-02-01 08:00+08', null,
     jsonb_build_object('file_path', 'sh/bf/p1', 'expiry_date', '2026-12-01'), jsonb_build_object('file_path', 'sh/bf/p1', 'expiry_date', '2027-12-01'), array['expiry_date']),
  -- the real transition p1 -> p2
  ('d0c22700-0000-4000-a000-0000000000b1', pg_temp.eid(14), 'update', '2026-03-01 08:00+08', 'd0c22700-0000-4000-b000-000000000001',
     jsonb_build_object('file_path', 'sh/bf/p1', 'expiry_date', '2027-12-01', 'document_type_id', 'd0c22700-0000-4000-8000-00000000a001', 'file_name', 'p1.pdf', 'file_size', 99, 'mime_type', 'application/pdf'),
     jsonb_build_object('file_path', 'sh/bf/p2', 'expiry_date', '2027-12-01'), array['file_path']),
  -- the same old path again later (a duplicate): collapses into the earliest
  ('d0c22700-0000-4000-a000-0000000000b1', pg_temp.eid(14), 'update', '2026-04-01 08:00+08', null,
     jsonb_build_object('file_path', 'sh/bf/p1', 'expiry_date', '2028-12-01'), jsonb_build_object('file_path', 'sh/bf/p3', 'expiry_date', '2028-12-01'), array['file_path']),
  -- a path a record still points at
  ('d0c22700-0000-4000-a000-0000000000b2', pg_temp.eid(15), 'update', '2026-03-05 08:00+08', null,
     jsonb_build_object('file_path', 'sh/bf/live-now'), jsonb_build_object('file_path', 'sh/bf/other'), array['file_path']),
  -- an object that is gone
  ('d0c22700-0000-4000-a000-0000000000b2', pg_temp.eid(15), 'update', '2026-03-06 08:00+08', null,
     jsonb_build_object('file_path', 'sh/bf/gone'), jsonb_build_object('file_path', 'sh/bf/other2'), array['file_path']),
  -- a pending renewal submission's file
  ('d0c22700-0000-4000-a000-0000000000b2', pg_temp.eid(15), 'update', '2026-03-07 08:00+08', null,
     jsonb_build_object('file_path', 'sh/bf/sub'), jsonb_build_object('file_path', 'sh/bf/other3'), array['file_path']),
  -- a delete of a record that had a file
  ('d0c22700-0000-4000-a000-0000000000b3', pg_temp.eid(16), 'delete', '2026-03-08 08:00+08', null,
     jsonb_build_object('file_path', 'sh/bf/del', 'expiry_date', '2027-07-07', 'document_type_id', 'd0c22700-0000-4000-8000-00000000a001'), null, null),
  -- a delete of a record without a file, and an insert with a file: never rows
  ('d0c22700-0000-4000-a000-0000000000b4', pg_temp.eid(16), 'delete', '2026-03-09 08:00+08', null, jsonb_build_object('file_path', null), null, null),
  ('d0c22700-0000-4000-a000-0000000000b5', pg_temp.eid(16), 'insert', '2026-03-10 08:00+08', null, null, jsonb_build_object('file_path', 'sh/bf/ins-only'), null);
select pg_temp.obj('sh/bf/p1');
select pg_temp.obj('sh/bf/live-now');
select pg_temp.obj('sh/bf/sub');
select pg_temp.obj('sh/bf/del');
select pg_temp.obj('sh/bf/ins-only');
insert into public.doc201_renewal_submissions (employee_id, document_type_id, proposed_expiry, file_path, submitted_by, status)
values (pg_temp.eid(15), pg_temp.ta(), '2030-01-01', 'sh/bf/sub', pg_temp.u_admin(), 'pending');
create temp table bf1 as select public.doc201_backfill_scan_history() as j;
select is((select (j ->> 'inserted')::int from bf1), 2, 'B1. exactly the two real, unreferenced, still-stored transitions are archived (p1, del)');
select is((select count(*) from public.doc201_scan_history where file_path like 'sh/bf/%'), 2::bigint, 'B2. ... no other bf path got a row');
select is((select count(*) from public.doc201_scan_history where file_path = 'sh/bf/p1'), 1::bigint, 'B3. the two transitions of p1 collapse into one row (an expiry-only audit snapshot adds none)');
select is((select reason from public.doc201_scan_history where file_path = 'sh/bf/p1'), 'backfill', 'B4. reason backfill');
select is((select superseded_at from public.doc201_scan_history where file_path = 'sh/bf/p1'), '2026-03-01 08:00+08'::timestamptz, 'B5. superseded_at is the earliest real transition');
select is((select uploaded_at from public.doc201_scan_history where file_path = 'sh/bf/p1'), '2026-01-10 08:00+08'::timestamptz, 'B6. uploaded_at is the earlier file write in the audit');
select is((select for_expiry from public.doc201_scan_history where file_path = 'sh/bf/p1'), '2027-12-01'::date, 'B7. for_expiry comes from the audit row of the transition');
select is((select (file_name, file_size, mime_type, doc_key, superseded_by)::text from public.doc201_scan_history where file_path = 'sh/bf/p1'),
  '(p1.pdf,99,application/pdf,pgtap_sh_a,d0c22700-0000-4000-b000-000000000001)', 'B8. file metadata, doc_key and the changer come from the audit row');
select is((select for_expiry from public.doc201_scan_history where file_path = 'sh/bf/del'), '2027-07-07'::date, 'B9. a delete with a file is archived with its expiry');
select is((select count(*) from public.doc201_scan_history where file_path in ('sh/bf/live-now', 'sh/bf/gone', 'sh/bf/sub', 'sh/bf/ins-only')), 0::bigint, 'B10. live, missing-object, pending-submission and insert-only paths are excluded');
select cmp_ok((select (j ->> 'skipped_live_record')::int from bf1), '>=', 1, 'B11. the counts report the live skip');
select is((select (j ->> 'skipped_pending_submission')::int from bf1), 1, 'B12. ... the pending-submission skip');
select cmp_ok((select (j ->> 'skipped_object_missing')::int from bf1), '>=', 1, 'B13. ... and the missing-object skip');
create temp table bf2 as select public.doc201_backfill_scan_history() as j;
select is((select (j ->> 'inserted')::int from bf2), 0, 'B14. a second run adds nothing (idempotent)');
select is((select count(*) from public.doc201_scan_history where file_path like 'sh/bf/%'), 2::bigint, 'B15. ... still two rows');
-- the backfill itself writes no audit rows and leaves no live path unreferenced
select is((select count(*) from public.employee_document_records_audit where document_record_id in ('d0c22700-0000-4000-a000-0000000000b1') and changed_at > now() - interval '1 hour'), 0::bigint,
  'B16. the backfill wrote no audit rows');

select * from finish();
rollback;
