-- Proof for migration 20261111150000 (issues #1764 and #1765):
--   (b) public.doc201_hard_copy_receipts is append-only in the database: UPDATE / DELETE (row trigger) and TRUNCATE (statement trigger) are
--       refused for the owner too; service_role holds SELECT + INSERT only; INSERT through the writer and through service_role still works;
--       the owner's maintenance route is disabling the trigger explicitly.
--   (c) public.doc201_hard_copy_counts_by_detachment_json(date): one jsonb array with exactly the rows of the table function, ordered by
--       (detachment_id, doc_key, lane), SECURITY INVOKER (a non-admin gets '[]', an admin the same rows as the table function), closed to anon.
-- Run by `supabase test db`; everything rolls back, synthetic fixtures only (.invalid addresses, fixed UUIDs).
-- Every comparison of the two count functions runs over the whole stack (it may hold other seeded data); the fixture's own rows are checked
-- by value.
begin;
create extension if not exists pgtap with schema extensions;
select plan(42);

-- ---- fixtures, created as the privileged connection ------------------------------------------------------------------
insert into auth.users (id, email, aud, role) values
  ('d0c22a00-0000-4000-b000-000000000001', 'pgtap-ri-admin@pgtap.invalid', 'authenticated', 'authenticated'),
  ('d0c22a00-0000-4000-b000-000000000002', 'pgtap-ri-sa@pgtap.invalid', 'authenticated', 'authenticated');
update public.profiles set roles = array['admin'], status = 'active', full_name = 'RI Admin' where id = 'd0c22a00-0000-4000-b000-000000000001';
update public.profiles set roles = array['sa'], status = 'active', full_name = 'RI SA' where id = 'd0c22a00-0000-4000-b000-000000000002';

insert into public.clients (id, name) values ('d0c22a00-0000-4000-8000-0000000000d1', 'pgTAP RI Client');
insert into public.detachments (id, name, area, city, client_id, start_date) values
  ('d0c22a00-0000-4000-8000-000000000001', 'pgTAP RI D1', 'NCR', 'Pgtap City', 'd0c22a00-0000-4000-8000-0000000000d1', '2025-01-01'),
  ('d0c22a00-0000-4000-8000-000000000002', 'pgTAP RI D2', 'NCR', 'Pgtap City', 'd0c22a00-0000-4000-8000-0000000000d1', '2025-01-01');
insert into public.document_types (id, key, label, requires_expiry) values
  ('d0c22a00-0000-4000-8000-00000000a001', 'pgtap_ri_a', 'pgTAP RI A', true),
  ('d0c22a00-0000-4000-8000-00000000a002', 'pgtap_ri_b', 'pgTAP RI B', true);
update public.document_types set chase_hard_copy = true, hr_only = false where key like 'pgtap%';  -- these stand for existing types: chased, open to supervisors

create function pg_temp.eid(n int) returns uuid language sql immutable as
  $$ select ('d0c22a00-0000-4000-9000-' || lpad(to_hex(n), 12, '0'))::uuid $$;
create function pg_temp.did(n int) returns uuid language sql immutable as
  $$ select ('d0c22a00-0000-4000-8000-' || lpad(to_hex(n), 12, '0'))::uuid $$;
create function pg_temp.ta() returns uuid language sql immutable as $$ select 'd0c22a00-0000-4000-8000-00000000a001'::uuid $$;
create function pg_temp.tb() returns uuid language sql immutable as $$ select 'd0c22a00-0000-4000-8000-00000000a002'::uuid $$;
create function pg_temp.u_admin() returns uuid language sql immutable as $$ select 'd0c22a00-0000-4000-b000-000000000001'::uuid $$;

-- guards 1..4 on D1, 5..6 on D2, all on duty
insert into public.employees (id, employee_type, status, detachment_id, first_name, last_name)
select pg_temp.eid(n), 'guard', 'on_duty', case when n <= 4 then pg_temp.did(1) else pg_temp.did(2) end, 'pgtap', 'ri-' || n from generate_series(1, 6) n;
-- dated, not expired records of type A for guards 1..6 and of type B for guards 1..2
insert into public.employee_document_records (employee_id, document_type_id, issue_date, expiry_date)
select pg_temp.eid(n), pg_temp.ta(), '2025-01-01', '2028-01-01' from generate_series(1, 6) n;
insert into public.employee_document_records (employee_id, document_type_id, issue_date, expiry_date)
select pg_temp.eid(n), pg_temp.tb(), '2025-01-01', '2028-01-01' from generate_series(1, 2) n;
create function pg_temp.gen(emp int, typ uuid) returns uuid language sql as
  $$ select generation from public.employee_document_records where employee_id = pg_temp.eid(emp) and document_type_id = typ $$;
-- the writer, as the admin profile (guard 1 receives paper for type A: that row leaves hard_missing)
create function pg_temp.rcv(emp int, k text, d date, eg uuid) returns jsonb language sql as
  $$ select public.doc201_record_hard_copy(pg_temp.eid(emp), k, 'received', d, null, eg, null, null, pg_temp.u_admin(), '2026-11-09') $$;
select is(pg_temp.rcv(1, 'pgtap_ri_a', '2026-11-05', pg_temp.gen(1, pg_temp.ta())) ->> 'status', 'ok', 'F1. fixture: the writer records a receipt (INSERT still works for the owner / definer path)');

-- ---- B. the ledger is append-only --------------------------------------------------------------------------------------
select is((select count(*)::int from pg_trigger
            where tgrelid = 'public.doc201_hard_copy_receipts'::regclass and not tgisinternal and tgenabled = 'O'
              and tgname in ('trg_hcr_append_only_row', 'trg_hcr_append_only_truncate')), 2,
  'B1. both append-only triggers exist and are enabled');
-- pg_trigger.tgtype bits: 1 ROW, 2 BEFORE, 4 INSERT, 8 DELETE, 16 UPDATE, 32 TRUNCATE, 64 INSTEAD OF
select is((select tgtype & 127 from pg_trigger where tgname = 'trg_hcr_append_only_row' and tgrelid = 'public.doc201_hard_copy_receipts'::regclass),
          (1 | 2 | 8 | 16)::int, 'B2. the row trigger is BEFORE ... FOR EACH ROW on DELETE and UPDATE (not INSERT / TRUNCATE)');
select is((select tgtype & 127 from pg_trigger where tgname = 'trg_hcr_append_only_truncate' and tgrelid = 'public.doc201_hard_copy_receipts'::regclass),
          (2 | 32)::int, 'B3. the truncate trigger is a BEFORE statement trigger on TRUNCATE');
select ok(not has_function_privilege('anon', 'public.doc201_hcr_append_only()', 'EXECUTE')
          and not has_function_privilege('authenticated', 'public.doc201_hcr_append_only()', 'EXECUTE')
          and not exists (select 1 from pg_proc p, aclexplode(p.proacl) a where p.oid = 'public.doc201_hcr_append_only()'::regprocedure and a.grantee = 0),
  'B4. the trigger function is executable by none of PUBLIC, anon, authenticated');
select is((select proconfig from pg_proc where oid = 'public.doc201_hcr_append_only()'::regprocedure), array['search_path=public'], 'B5. the trigger function pins search_path');

-- privileges
select ok(not has_table_privilege('service_role', 'public.doc201_hard_copy_receipts', 'UPDATE'), 'P1. service_role cannot UPDATE the ledger');
select ok(not has_table_privilege('service_role', 'public.doc201_hard_copy_receipts', 'DELETE'), 'P2. service_role cannot DELETE from the ledger');
select ok(not has_table_privilege('service_role', 'public.doc201_hard_copy_receipts', 'TRUNCATE'), 'P3. service_role cannot TRUNCATE the ledger');
select ok(not has_table_privilege('service_role', 'public.doc201_hard_copy_receipts', 'REFERENCES')
          and not has_table_privilege('service_role', 'public.doc201_hard_copy_receipts', 'TRIGGER'), 'P4. service_role holds no REFERENCES / TRIGGER either');
select ok(has_table_privilege('service_role', 'public.doc201_hard_copy_receipts', 'SELECT') and has_table_privilege('service_role', 'public.doc201_hard_copy_receipts', 'INSERT'),
  'P5. service_role keeps SELECT and INSERT');
select ok(has_table_privilege('authenticated', 'public.doc201_hard_copy_receipts', 'SELECT')
          and not has_table_privilege('authenticated', 'public.doc201_hard_copy_receipts', 'INSERT, UPDATE, DELETE, TRUNCATE'),
  'P6. authenticated is unchanged: SELECT only');
select ok(not has_table_privilege('anon', 'public.doc201_hard_copy_receipts', 'SELECT'), 'P7. anon holds nothing');

-- the owner (this connection) is refused by the triggers, and nothing changed
select throws_ok($$ update public.doc201_hard_copy_receipts set note = 'tamper' $$, '42501', 'doc201_hard_copy_receipts is append-only', 'T1. the owner cannot UPDATE a receipt');
select throws_ok($$ delete from public.doc201_hard_copy_receipts where employee_id = 'd0c22a00-0000-4000-9000-000000000001' $$, '42501',
  'doc201_hard_copy_receipts is append-only', 'T2. the owner cannot DELETE a receipt');
select throws_ok($$ truncate public.doc201_hard_copy_receipts $$, '42501', 'doc201_hard_copy_receipts is append-only', 'T3. the owner cannot TRUNCATE the ledger');
select throws_ok($$ truncate public.doc201_hard_copy_receipts cascade $$, '42501', 'doc201_hard_copy_receipts is append-only', 'T4. ... nor TRUNCATE ... CASCADE');
select is((select count(*)::int from public.doc201_hard_copy_receipts where employee_id = pg_temp.eid(1) and doc_key = 'pgtap_ri_a' and note is null), 1,
  'T5. the receipt is still there, untouched');
select lives_ok($$ update public.doc201_hard_copy_receipts set note = 'x' where false $$, 'T6. an UPDATE matching no row fires no row trigger (row-level: nothing to refuse)');

-- service_role: refused at the privilege level (before any trigger); INSERT and SELECT still work
set local role service_role;
select throws_ok($$ update public.doc201_hard_copy_receipts set note = 'tamper' $$, '42501', 'permission denied for table doc201_hard_copy_receipts', 'S1. service_role UPDATE is refused');
select throws_ok($$ delete from public.doc201_hard_copy_receipts $$, '42501', 'permission denied for table doc201_hard_copy_receipts', 'S2. service_role DELETE is refused');
select throws_ok($$ truncate public.doc201_hard_copy_receipts $$, '42501', 'permission denied for table doc201_hard_copy_receipts', 'S3. service_role TRUNCATE is refused');
select lives_ok($$ insert into public.doc201_hard_copy_receipts (employee_id, document_type_id, doc_key, for_generation, action, received_on, recorded_by)
                   values ('d0c22a00-0000-4000-9000-000000000002', 'd0c22a00-0000-4000-8000-00000000a001', 'pgtap_ri_a', gen_random_uuid(), 'received', '2026-11-05',
                           'd0c22a00-0000-4000-b000-000000000001') $$, 'S4. service_role can still INSERT a receipt');
select is((select count(*)::int from public.doc201_hard_copy_receipts where employee_id in ('d0c22a00-0000-4000-9000-000000000001', 'd0c22a00-0000-4000-9000-000000000002')), 2,
  'S5. service_role can still SELECT the ledger');
select lives_ok($$ insert into public.doc201_hard_copy_receipts (employee_id, document_type_id, doc_key, for_generation, action, received_on, recorded_by)
                   values ('d0c22a00-0000-4000-9000-000000000003', 'd0c22a00-0000-4000-8000-00000000a001', 'pgtap_ri_a', '00000000-0000-4000-8000-000000000003', 'received', '2026-11-05',
                           'd0c22a00-0000-4000-b000-000000000001')
                   on conflict do nothing $$, 'S6. ... including INSERT ... ON CONFLICT DO NOTHING (needs INSERT alone)');
reset role;

-- the owner's maintenance route: disable the trigger explicitly, repair, enable it again
alter table public.doc201_hard_copy_receipts disable trigger trg_hcr_append_only_row;
select lives_ok($$ delete from public.doc201_hard_copy_receipts where employee_id = 'd0c22a00-0000-4000-9000-000000000003' $$,
  'M1. with the row trigger disabled the owner can repair (delete) a row');
alter table public.doc201_hard_copy_receipts enable trigger trg_hcr_append_only_row;
select throws_ok($$ delete from public.doc201_hard_copy_receipts where employee_id = 'd0c22a00-0000-4000-9000-000000000001' $$, '42501',
  'doc201_hard_copy_receipts is append-only', 'M2. once enabled again the guard holds');

-- ---- C. the json counts ------------------------------------------------------------------------------------------------
select is((select pg_get_function_result('public.doc201_hard_copy_counts_by_detachment_json(date)'::regprocedure)), 'jsonb', 'J1. the json function returns jsonb');
select ok((select not prosecdef and provolatile = 's' and prolang = (select oid from pg_language where lanname = 'sql')
             from pg_proc where oid = 'public.doc201_hard_copy_counts_by_detachment_json(date)'::regprocedure),
  'J2. it is a STABLE SQL SECURITY INVOKER function');
select is((select proconfig from pg_proc where oid = 'public.doc201_hard_copy_counts_by_detachment_json(date)'::regprocedure),
          (select proconfig from pg_proc where oid = 'public.doc201_hard_copy_counts_by_detachment(date)'::regprocedure),
  'J3. it carries every SET option of its sibling (h33)');
select ok(has_function_privilege('authenticated', 'public.doc201_hard_copy_counts_by_detachment_json(date)', 'EXECUTE')
          and has_function_privilege('service_role', 'public.doc201_hard_copy_counts_by_detachment_json(date)', 'EXECUTE')
          and not has_function_privilege('anon', 'public.doc201_hard_copy_counts_by_detachment_json(date)', 'EXECUTE')
          and not exists (select 1 from pg_proc p, aclexplode(p.proacl) a where p.oid = 'public.doc201_hard_copy_counts_by_detachment_json(date)'::regprocedure and a.grantee = 0),
  'J4. execute: authenticated and service_role yes, anon and PUBLIC no (same as the sibling)');

-- as the owner (sees every row): same rows, same count, fixture values, sorted
create temp table ri_json on commit drop as select public.doc201_hard_copy_counts_by_detachment_json('2026-11-09') as j;
select is((select jsonb_typeof(j) from ri_json), 'array', 'J5. the answer is one json array');
select is((select count(*)::int from ri_json, jsonb_array_elements(j)), (select count(*)::int from public.doc201_hard_copy_counts_by_detachment('2026-11-09')),
  'J6. as many elements as the table function has rows');
select cmp_ok((select jsonb_array_length(j) from ri_json), '>=', 3, 'J7. non-vacuous: the fixture alone contributes at least 3 groups');
select is((select count(*)::int from (
             select * from jsonb_to_recordset((select j from ri_json)) as x(detachment_id uuid, doc_key text, lane text, hard_missing bigint, promised bigint, overdue bigint, with_supervisor bigint)
             except
             select * from public.doc201_hard_copy_counts_by_detachment('2026-11-09')) q), 0, 'J8. every json element is a row of the table function');
select is((select count(*)::int from (
             select * from public.doc201_hard_copy_counts_by_detachment('2026-11-09')
             except
             select * from jsonb_to_recordset((select j from ri_json)) as x(detachment_id uuid, doc_key text, lane text, hard_missing bigint, promised bigint, overdue bigint, with_supervisor bigint)) q), 0,
  'J9. every table-function row is a json element (nothing dropped)');
select is((select (e ->> 'hard_missing')::int from ri_json, jsonb_array_elements(j) e
            where e ->> 'detachment_id' = pg_temp.did(1)::text and e ->> 'doc_key' = 'pgtap_ri_a' and e ->> 'lane' = 'current'), 3,
  'J10. D1 / type A: guards 2..4 are missing paper (guard 1 received it)');
select is((select (e ->> 'hard_missing')::int from ri_json, jsonb_array_elements(j) e
            where e ->> 'detachment_id' = pg_temp.did(2)::text and e ->> 'doc_key' = 'pgtap_ri_a' and e ->> 'lane' = 'current'), 2, 'J11. D2 / type A: guards 5 and 6');
select is((select array_agg((e ->> 'detachment_id') || '|' || (e ->> 'doc_key') || '|' || (e ->> 'lane') order by ord)
             from ri_json, jsonb_array_elements(j) with ordinality as t(e, ord)),
          (select array_agg(t.detachment_id::text || '|' || t.doc_key || '|' || t.lane order by t.detachment_id, t.doc_key, t.lane)
             from public.doc201_hard_copy_counts_by_detachment('2026-11-09') t),
  'J12. the array is ordered by (detachment_id, doc_key, lane)');

-- RLS applies to the caller (SECURITY INVOKER): a plain sa sees no groups, an admin the table function's
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"d0c22a00-0000-4000-b000-000000000002","role":"authenticated"}', true);
select is(public.doc201_hard_copy_counts_by_detachment_json('2026-11-09'), '[]'::jsonb, 'J13. a plain sa gets [] (RLS), never an error or a null');
select set_config('request.jwt.claims', '{"sub":"d0c22a00-0000-4000-b000-000000000001","role":"authenticated"}', true);
select is(jsonb_array_length(public.doc201_hard_copy_counts_by_detachment_json('2026-11-09')),
          (select count(*)::int from public.doc201_hard_copy_counts_by_detachment('2026-11-09')), 'J14. an admin gets the table function''s row count');
set local role anon;
select throws_ok($$ select public.doc201_hard_copy_counts_by_detachment_json('2026-11-09') $$, '42501', null, 'J15. anon cannot execute it');
reset role;

select * from finish();
rollback;
