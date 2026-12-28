-- Proof for doc201_license_scan_only_write (migration 20261109150100, R1-B2): the licence scan-only update is atomic with its version check.
-- Run by `supabase test db`; everything rolls back, synthetic fixtures only (.invalid address, fixed UUIDs).
--
-- Under test: a matching licence token writes the four file columns + file_license_generation; a token that moved meanwhile (an approval /
-- import / hand sync) writes NOTHING and answers 'stale'; NULL expected token matches a licence-less employee only; a record that is not
-- this employee's licence record is stale; the locks are taken record first, then employee; grants are service_role only.
-- The cross-session ordering itself cannot run in one pgTAP transaction: the lock order is asserted on the function body, the stale path
-- functionally (the token moved BEFORE the call is the state a blocked writer sees after the approval commits).
begin;
create extension if not exists pgtap with schema extensions;
select plan(20);

insert into auth.users (id, email, aud, role) values
  ('d0c22900-0000-4000-b000-000000000001', 'pgtap-lsw-admin@pgtap.invalid', 'authenticated', 'authenticated');
insert into public.clients (id, name) values ('d0c22900-0000-4000-8000-0000000000d1', 'pgTAP LSW Client');
insert into public.detachments (id, name, area, city, client_id, start_date) values
  ('d0c22900-0000-4000-8000-000000000001', 'pgTAP LSW D1', 'NCR', 'Pgtap City', 'd0c22900-0000-4000-8000-0000000000d1', '2025-01-01');
insert into public.document_types (id, key, label, requires_expiry) values
  ('d0c22900-0000-4000-8000-00000000a001', 'pgtap_lsw_other', 'pgTAP LSW other', true);
update public.document_types set chase_hard_copy = true, hr_only = false where key like 'pgtap%';  -- these stand for existing types: chased, open to supervisors

create function pg_temp.eid(n int) returns uuid language sql immutable as
  $$ select ('d0c22900-0000-4000-9000-' || lpad(to_hex(n), 12, '0'))::uuid $$;
create function pg_temp.tl() returns uuid language sql stable as $$ select id from public.document_types where key = 'security_license' $$;
create function pg_temp.g(n int) returns uuid language sql immutable as
  $$ select ('d0c22900-0000-4000-a000-' || lpad(to_hex(n), 12, '0'))::uuid $$;
create function pg_temp.rid(n int, t uuid) returns uuid language sql stable as
  $$ select id from public.employee_document_records where employee_id = pg_temp.eid(n) and document_type_id = t $$;
create function pg_temp.st(j jsonb) returns text language sql immutable as $$ select j ->> 'status' $$;
create function pg_temp.write(n int, expected uuid, p text) returns jsonb language sql as $$
  select public.doc201_license_scan_only_write(pg_temp.rid(n, pg_temp.tl()), pg_temp.eid(n), pg_temp.tl(), expected, p, 'f-' || p, 4321, 'application/pdf',
                                               'd0c22900-0000-4000-b000-000000000001')
$$;

-- employees 1..4 with a licence record (old scan lsw/eN/old); employee 3 has NO licence token
insert into public.employees (id, employee_type, status, detachment_id, first_name, last_name, license_expiry_date)
select pg_temp.eid(n), 'guard', 'on_duty', 'd0c22900-0000-4000-8000-000000000001', 'pgtap', 'lsw-' || n, case when n = 3 then null else '2027-06-01'::date end
  from generate_series(1, 4) n;
update public.employees set license_generation = pg_temp.g(1) where id in (pg_temp.eid(1), pg_temp.eid(2), pg_temp.eid(4));
update public.employees set license_generation = null where id = pg_temp.eid(3);
insert into public.employee_document_records (employee_id, document_type_id, expiry_date, issue_date, file_path, file_name, file_size, mime_type)
select pg_temp.eid(n), pg_temp.tl(), '2027-06-01', '2026-01-01', 'lsw/e' || n || '/old', 'old', 1, 'application/pdf' from generate_series(1, 4) n;
insert into public.employee_document_records (employee_id, document_type_id, expiry_date, issue_date, file_path, file_name, file_size, mime_type)
values (pg_temp.eid(4), 'd0c22900-0000-4000-8000-00000000a001', '2027-06-01', '2026-01-01', 'lsw/e4/other', 'other', 1, 'application/pdf');

-- structure
select ok(has_function_privilege('service_role', 'public.doc201_license_scan_only_write(uuid,uuid,uuid,uuid,text,text,int,text,uuid)', 'EXECUTE'), 'S1. service_role can EXECUTE');
select ok(not has_function_privilege('authenticated', 'public.doc201_license_scan_only_write(uuid,uuid,uuid,uuid,text,text,int,text,uuid)', 'EXECUTE'), 'S2. authenticated cannot');
select ok(not has_function_privilege('anon', 'public.doc201_license_scan_only_write(uuid,uuid,uuid,uuid,text,text,int,text,uuid)', 'EXECUTE'), 'S3. anon cannot');
select ok((select prosecdef from pg_proc where proname = 'doc201_license_scan_only_write'), 'S4. SECURITY DEFINER');
select ok((select proconfig::text like '%search_path=public%' from pg_proc where proname = 'doc201_license_scan_only_write'), 'S5. search_path pinned');
select ok(position('FOR UPDATE' in (select prosrc from pg_proc where proname = 'doc201_license_scan_only_write'))
          between 1 and position('FOR SHARE' in (select prosrc from pg_proc where proname = 'doc201_license_scan_only_write')) - 1,
  'S6. lock order: the record row (FOR UPDATE) before the employee row (FOR SHARE), the approval''s order');

-- matching token: written
select is(pg_temp.st(pg_temp.write(1, pg_temp.g(1), 'lsw/e1/new')), 'ok', 'W1. the token the uploader saw is current: ok');
select is((select file_path from public.employee_document_records where id = pg_temp.rid(1, pg_temp.tl())), 'lsw/e1/new', 'W2. ... the new scan is on the record');
select is((select file_license_generation from public.employee_document_records where id = pg_temp.rid(1, pg_temp.tl())), pg_temp.g(1), 'W3. ... stamped with the licence token');
select is((select count(*) from public.doc201_scan_history where file_path = 'lsw/e1/old'), 1::bigint, 'W4. ... and the replaced scan went to the history');

-- the token moved meanwhile (an approval installed a newer licence and scan): NOTHING is written
update public.employees set license_generation = pg_temp.g(2) where id = pg_temp.eid(2);
update public.employee_document_records set file_license_generation = pg_temp.g(2) where id = pg_temp.rid(2, pg_temp.tl());
select is(pg_temp.st(pg_temp.write(2, pg_temp.g(1), 'lsw/e2/stale')), 'stale', 'X1. a moved licence token is stale');
select is((select file_path from public.employee_document_records where id = pg_temp.rid(2, pg_temp.tl())), 'lsw/e2/old', 'X2. ... the newer scan is NOT replaced');
select is((select file_license_generation from public.employee_document_records where id = pg_temp.rid(2, pg_temp.tl())), pg_temp.g(2), 'X3. ... and keeps its stamp');
select is((select count(*) from public.doc201_scan_history where file_path = 'lsw/e2/old'), 0::bigint, 'X4. ... nothing was archived');
select is(pg_temp.st(pg_temp.write(2, pg_temp.g(2), 'lsw/e2/fresh')), 'ok', 'X5. (control) the current token writes');

-- NULL expected = "no licence then"
select is(pg_temp.st(pg_temp.write(3, null, 'lsw/e3/new')), 'ok', 'N1. NULL expected matches a licence-less employee');
select is(pg_temp.st(pg_temp.write(4, null, 'lsw/e4/new')), 'stale', 'N2. NULL expected is stale once a licence exists');
select is((select file_path from public.employee_document_records where id = pg_temp.rid(4, pg_temp.tl())), 'lsw/e4/old', 'N3. ... and writes nothing');

-- not the licence record of this employee
select is(pg_temp.st(public.doc201_license_scan_only_write(
  (select id from public.employee_document_records where file_path = 'lsw/e4/other'), pg_temp.eid(4), pg_temp.tl(), pg_temp.g(1), 'lsw/e4/x', 'x', 1, 'application/pdf', null)),
  'stale', 'R1. a record of another document type is stale');
select is(pg_temp.st(public.doc201_license_scan_only_write(pg_temp.rid(1, pg_temp.tl()), pg_temp.eid(2), pg_temp.tl(), pg_temp.g(1), 'lsw/x', 'x', 1, 'application/pdf', null)),
  'stale', 'R2. a record of another employee is stale');

select * from finish();
rollback;
