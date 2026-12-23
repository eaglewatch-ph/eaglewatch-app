-- Proof for migrations 20261109150000 / 20261109150100 (section 1 generation: the document-version token, its triggers, its backfill and the
-- writers that stamp it).
-- Run by `supabase test db`; everything rolls back, synthetic fixtures only (.invalid address, fixed UUIDs).
--
-- Under test:
--   T  trg_edr_generation on employee_document_records: mint on expiry / type (issue date only for undated types), explicit generation
--      honoured, the file rule (stamp survives only if it equals the FINAL generation; version move keeps the file = "old scan"; file
--      removed = NULL), delete + recreate never matches.
--   E  trg_employees_license_generation: NULL -> value mints, value -> value mints, value -> NULL sets NULL, explicit honoured.
--   B  doc201_backfill_copy_generations(): the file tri-state (current / old / unverified) from employee_document_records_audit, the
--      Security License scan against the employee licence, the licence token of every licence.
--   W  doc201_manual_record_write: p.prev.generation CAS (stale = {row: null, events: 0}; key absent = no check), file stamps, the
--      Security License scan stamp.  doc201_apply_renewal: generation = file_generation (+ licence side for Security License).
-- Employees are numbered: pg_temp.eid(n). TA / TB are dated 201 types, TU is undated (requires_expiry = false), TL the seeded Security License.
begin;
create extension if not exists pgtap with schema extensions;
select plan(99);

-- ---- fixtures, created as the privileged connection ------------------------------------------------------------------
insert into auth.users (id, email, aud, role) values
  ('d0c21500-0000-4000-b000-000000000001', 'pgtap-dg-admin@pgtap.invalid', 'authenticated', 'authenticated');
insert into public.clients (id, name) values ('d0c21500-0000-4000-8000-0000000000d1', 'pgTAP DG Client');
insert into public.detachments (id, name, area, city, client_id, start_date) values
  ('d0c21500-0000-4000-8000-000000000001', 'pgTAP DG D1', 'NCR', 'Pgtap City', 'd0c21500-0000-4000-8000-0000000000d1', '2025-01-01');
insert into public.document_types (id, key, label, requires_expiry) values
  ('d0c21500-0000-4000-8000-00000000a001', 'pgtap_dg_a', 'pgTAP DG A', true),
  ('d0c21500-0000-4000-8000-00000000a002', 'pgtap_dg_b', 'pgTAP DG B', true),
  ('d0c21500-0000-4000-8000-00000000a003', 'pgtap_dg_u', 'pgTAP DG U (undated)', false);
update public.document_types set chase_hard_copy = true, hr_only = false where key like 'pgtap%';  -- these stand for existing types: chased, open to supervisors

create function pg_temp.eid(n int) returns uuid language sql immutable as
  $$ select ('d0c21500-0000-4000-9000-' || lpad(to_hex(n), 12, '0'))::uuid $$;
create function pg_temp.ta() returns uuid language sql immutable as $$ select 'd0c21500-0000-4000-8000-00000000a001'::uuid $$;
create function pg_temp.tb() returns uuid language sql immutable as $$ select 'd0c21500-0000-4000-8000-00000000a002'::uuid $$;
create function pg_temp.tu() returns uuid language sql immutable as $$ select 'd0c21500-0000-4000-8000-00000000a003'::uuid $$;
create function pg_temp.tl() returns uuid language sql stable as $$ select id from public.document_types where key = 'security_license' $$;
create function pg_temp.usr() returns uuid language sql immutable as $$ select 'd0c21500-0000-4000-b000-000000000001'::uuid $$;
create function pg_temp.ids() returns jsonb language sql stable as
  $$ select jsonb_build_array(pg_temp.ta(), pg_temp.tb(), pg_temp.tu(), pg_temp.tl()) $$;

insert into public.employees (id, employee_type, status, detachment_id, first_name, last_name)
select pg_temp.eid(n), 'guard', 'on_duty', 'd0c21500-0000-4000-8000-000000000001'::uuid, 'pgtap', 'dg-' || n
  from generate_series(1, 90) n;

-- a record; file => file_path set at insert (no stamp: the plain INSERT path of an old caller)
create function pg_temp.mk(emp int, typ uuid, issue date, expiry date, file text default null) returns uuid language sql as
  $$ insert into public.employee_document_records (employee_id, document_type_id, document_number, issue_date, expiry_date, file_path)
     values (pg_temp.eid(emp), typ, 'OLD', issue, expiry, file) returning id $$;
create function pg_temp.rid(emp int, typ uuid) returns uuid language sql as
  $$ select id from public.employee_document_records where employee_id = pg_temp.eid(emp) and document_type_id = typ $$;
create function pg_temp.gen(rid uuid) returns uuid language sql as $$ select generation from public.employee_document_records where id = rid $$;
create function pg_temp.fgen(rid uuid) returns uuid language sql as $$ select file_generation from public.employee_document_records where id = rid $$;
-- the scan reading of a record: 'none' (no file), 'unverified' (file, no stamp), 'current' (stamp = generation), 'old' (stamp <> generation)
create function pg_temp.scan(rid uuid) returns text language sql as $$
  select case when file_path is null then 'none'
              when file_generation is null then 'unverified'
              when file_generation = generation then 'current' else 'old' end
    from public.employee_document_records where id = rid $$;
create function pg_temp.lscan(rid uuid) returns text language sql as $$
  select case when r.file_path is null then 'none'
              when r.file_license_generation is null then 'unverified'
              when r.file_license_generation = em.license_generation then 'current' else 'old' end
    from public.employee_document_records r join public.employees em on em.id = r.employee_id where r.id = rid $$;
create function pg_temp.lgen(emp int) returns uuid language sql as $$ select license_generation from public.employees where id = pg_temp.eid(emp) $$;
create function pg_temp.setlic(emp int, d date) returns void language sql as $$ update public.employees set license_expiry_date = d where id = pg_temp.eid(emp) $$;

-- ---- 1. definitions ------------------------------------------------------------------------------------------------------
select ok(not has_function_privilege('anon', 'public.edr_stamp_generation()', 'EXECUTE')
          and not has_function_privilege('authenticated', 'public.edr_stamp_generation()', 'EXECUTE')
          and not has_function_privilege('anon', 'public.employees_stamp_license_generation()', 'EXECUTE')
          and not has_function_privilege('authenticated', 'public.employees_stamp_license_generation()', 'EXECUTE'),
  '1a. the trigger functions are not callable by anon / authenticated');
select ok(not has_function_privilege('anon', 'public.doc201_backfill_copy_generations()', 'EXECUTE')
          and not has_function_privilege('authenticated', 'public.doc201_backfill_copy_generations()', 'EXECUTE')
          and not has_function_privilege('service_role', 'public.doc201_backfill_copy_generations()', 'EXECUTE'),
  '1b. the backfill is owner only (no EXECUTE for anon / authenticated / service_role)');
select is((select pg_get_triggerdef(oid) from pg_trigger where tgname = 'trg_edr_generation' and tgrelid = 'public.employee_document_records'::regclass),
  'CREATE TRIGGER trg_edr_generation BEFORE INSERT OR UPDATE OF expiry_date, document_type_id, issue_date, file_path, generation, file_generation ON public.employee_document_records FOR EACH ROW EXECUTE FUNCTION edr_stamp_generation()',
  '1c. the record trigger: BEFORE INSERT OR UPDATE OF the six columns');
select is((select pg_get_triggerdef(oid) from pg_trigger where tgname = 'trg_employees_license_generation' and tgrelid = 'public.employees'::regclass),
  'CREATE TRIGGER trg_employees_license_generation BEFORE INSERT OR UPDATE OF license_expiry_date, license_generation ON public.employees FOR EACH ROW EXECUTE FUNCTION employees_stamp_license_generation()',
  '1d. the employees trigger: BEFORE INSERT OR UPDATE OF license_expiry_date, license_generation');
select ok((select a.attnotnull and a.atthasdef from pg_attribute a where a.attrelid = 'public.employee_document_records'::regclass and a.attname = 'generation'),
  '1e. generation is NOT NULL with a default');
select ok((select a.attnotnull from pg_attribute a where a.attrelid = 'public.employee_document_records'::regclass and a.attname = 'file_generation') is false
          and (select a.attnotnull from pg_attribute a where a.attrelid = 'public.employee_document_records'::regclass and a.attname = 'file_license_generation') is false
          and (select a.attnotnull from pg_attribute a where a.attrelid = 'public.employees'::regclass and a.attname = 'license_generation') is false,
  '1f. file_generation, file_license_generation and license_generation are nullable');
select ok(has_column_privilege('authenticated', 'public.employees', 'license_generation', 'SELECT'), '1g. sessions read license_generation like license_expiry_date');
select ok((select prosrc like '%-- doc201-generation: begin%' from pg_proc where oid = 'public.doc201_manual_record_write(jsonb)'::regprocedure)
          and (select prosrc like '%-- doc201-generation: begin%' from pg_proc where oid = 'public.doc201_apply_renewal(jsonb)'::regprocedure)
          and (select prosrc like '%-- BEGIN doc201-issue-cas%' and prosrc like '%-- BEGIN doc201-license-sync%' from pg_proc where oid = 'public.doc201_manual_record_write(jsonb)'::regprocedure),
  '1h. both writers carry the generation blocks and the record writer still carries the earlier ones');
select is((select array(select unnest(proconfig) order by 1) from pg_proc where oid = 'public.doc201_manual_record_write(jsonb)'::regprocedure),
  array['lock_timeout=10s', 'search_path=public', 'statement_timeout=30s'], '1i. the record writer keeps its SET list');
select ok(not has_function_privilege('anon', 'public.doc201_manual_record_write(jsonb)', 'EXECUTE')
          and not has_function_privilege('authenticated', 'public.doc201_manual_record_write(jsonb)', 'EXECUTE')
          and has_function_privilege('service_role', 'public.doc201_manual_record_write(jsonb)', 'EXECUTE')
          and not has_function_privilege('anon', 'public.doc201_apply_renewal(jsonb)', 'EXECUTE')
          and not has_function_privilege('authenticated', 'public.doc201_apply_renewal(jsonb)', 'EXECUTE')
          and has_function_privilege('service_role', 'public.doc201_apply_renewal(jsonb)', 'EXECUTE'),
  '1j. both writers stay service_role only');

-- ---- 2. T: the version token ----------------------------------------------------------------------------------------------
select pg_temp.mk(1, pg_temp.ta(), '2020-01-01', '2026-01-01');
select ok(pg_temp.gen(pg_temp.rid(1, pg_temp.ta())) is not null, '2a. an insert gets a generation');
create temp table g1 as select pg_temp.gen(pg_temp.rid(1, pg_temp.ta())) as g;

update public.employee_document_records set expiry_date = '2031-01-01' where id = pg_temp.rid(1, pg_temp.ta());
select isnt(pg_temp.gen(pg_temp.rid(1, pg_temp.ta())), (select g from g1), '2b. an expiry change mints a new generation');

create temp table g2 as select pg_temp.gen(pg_temp.rid(1, pg_temp.ta())) as g;
update public.employee_document_records set issue_date = '2021-02-02' where id = pg_temp.rid(1, pg_temp.ta());
select is(pg_temp.gen(pg_temp.rid(1, pg_temp.ta())), (select g from g2), '2c. an issue-date correction on a dated type does NOT mint');
update public.employee_document_records set remarks = 'x', document_number = 'N-9' where id = pg_temp.rid(1, pg_temp.ta());
select is(pg_temp.gen(pg_temp.rid(1, pg_temp.ta())), (select g from g2), '2d. a remarks / number edit does not mint');

update public.employee_document_records set document_type_id = pg_temp.tb() where id = pg_temp.rid(1, pg_temp.ta());
select isnt(pg_temp.gen(pg_temp.rid(1, pg_temp.tb())), (select g from g2), '2e. a type change mints');

select pg_temp.mk(2, pg_temp.tu(), '2020-01-01', null);
create temp table g3 as select pg_temp.gen(pg_temp.rid(2, pg_temp.tu())) as g;
update public.employee_document_records set issue_date = '2021-03-03' where id = pg_temp.rid(2, pg_temp.tu());
select isnt(pg_temp.gen(pg_temp.rid(2, pg_temp.tu())), (select g from g3), '2f. an issue-date change on an UNDATED type mints');
create temp table g3b as select pg_temp.gen(pg_temp.rid(2, pg_temp.tu())) as g;
update public.employee_document_records set issue_date = '2021-03-03', remarks = 'again' where id = pg_temp.rid(2, pg_temp.tu());
select is(pg_temp.gen(pg_temp.rid(2, pg_temp.tu())), (select g from g3b), '2g. ...but re-saving the same issue date does not');

select pg_temp.mk(3, pg_temp.ta(), null, '2026-01-01');
update public.employee_document_records set expiry_date = '2032-02-02', generation = 'd0c21500-0000-4000-8000-0000000000e1'
 where id = pg_temp.rid(3, pg_temp.ta());
select is(pg_temp.gen(pg_temp.rid(3, pg_temp.ta())), 'd0c21500-0000-4000-8000-0000000000e1'::uuid,
  '2h. an explicit generation is honoured even when the expiry moves in the same statement');
update public.employee_document_records set generation = 'd0c21500-0000-4000-8000-0000000000e2' where id = pg_temp.rid(3, pg_temp.ta());
select is(pg_temp.gen(pg_temp.rid(3, pg_temp.ta())), 'd0c21500-0000-4000-8000-0000000000e2'::uuid, '2i. an explicit generation alone is honoured');

select pg_temp.mk(4, pg_temp.ta(), null, '2026-01-01');
create temp table g4 as select pg_temp.gen(pg_temp.rid(4, pg_temp.ta())) as g;
delete from public.employee_document_records where id = pg_temp.rid(4, pg_temp.ta());
select pg_temp.mk(4, pg_temp.ta(), null, '2026-01-01');
select isnt(pg_temp.gen(pg_temp.rid(4, pg_temp.ta())), (select g from g4), '2j. delete + recreate (same type, same expiry) never matches the old generation');
select lives_ok($$ insert into public.employee_document_records (employee_id, document_type_id, generation)
                   values (pg_temp.eid(5), pg_temp.ta(), 'd0c21500-0000-4000-8000-0000000000e3') $$, '2k. an insert may carry its own generation');
select is(pg_temp.gen(pg_temp.rid(5, pg_temp.ta())), 'd0c21500-0000-4000-8000-0000000000e3'::uuid, '2l. ...and it is kept');

-- ---- 3. T: the file rule ---------------------------------------------------------------------------------------------------
-- 3a. new file with a matching stamp = current
select pg_temp.mk(6, pg_temp.ta(), null, '2026-01-01');
update public.employee_document_records set file_path = 'f/6', file_generation = generation where id = pg_temp.rid(6, pg_temp.ta());
select is(pg_temp.scan(pg_temp.rid(6, pg_temp.ta())), 'current', '3a. a new file stamped with the row''s generation reads current');
-- 3b. new file without a stamp, on a row that had none = NULL (unverified)
select pg_temp.mk(7, pg_temp.ta(), null, '2026-01-01');
update public.employee_document_records set file_path = 'f/7' where id = pg_temp.rid(7, pg_temp.ta());
select is(pg_temp.scan(pg_temp.rid(7, pg_temp.ta())), 'unverified', '3b. a new file without a stamp reads unverified');
-- 3c. a stamp for another generation is dropped
select pg_temp.mk(8, pg_temp.ta(), null, '2026-01-01');
update public.employee_document_records set file_path = 'f/8', file_generation = 'd0c21500-0000-4000-8000-0000000000e4' where id = pg_temp.rid(8, pg_temp.ta());
select is(pg_temp.scan(pg_temp.rid(8, pg_temp.ta())), 'unverified', '3c. a stamp that is not the final generation is cleared');
-- 3d. version move keeping the same file = old scan
update public.employee_document_records set file_path = 'f/6b', file_generation = generation where id = pg_temp.rid(6, pg_temp.ta());
update public.employee_document_records set expiry_date = '2031-01-01' where id = pg_temp.rid(6, pg_temp.ta());
select is(pg_temp.scan(pg_temp.rid(6, pg_temp.ta())), 'old', '3d. an expiry move that keeps the file reads old (stamp <> generation, never a false tick)');
select ok(pg_temp.fgen(pg_temp.rid(6, pg_temp.ta())) is not null, '3e. ...the old stamp is kept (not NULL)');
-- 3f. replacing the scan of the same version without a stamp leaves it current
select pg_temp.mk(9, pg_temp.ta(), null, '2026-01-01');
update public.employee_document_records set file_path = 'f/9a', file_generation = generation where id = pg_temp.rid(9, pg_temp.ta());
update public.employee_document_records set file_path = 'f/9b' where id = pg_temp.rid(9, pg_temp.ta());
select is(pg_temp.scan(pg_temp.rid(9, pg_temp.ta())), 'current', '3f. replacing the scan of the same version (no version move) stays current');
-- 3g. file removed = NULL, also the licence side
update public.employee_document_records set file_path = null where id = pg_temp.rid(9, pg_temp.ta());
select ok(pg_temp.scan(pg_temp.rid(9, pg_temp.ta())) = 'none' and pg_temp.fgen(pg_temp.rid(9, pg_temp.ta())) is null,
  '3g. a removed file clears file_generation');
select pg_temp.mk(10, pg_temp.tl(), null, '2026-01-01');
update public.employee_document_records set file_path = 'f/10', file_license_generation = 'd0c21500-0000-4000-8000-0000000000e5' where id = pg_temp.rid(10, pg_temp.tl());
update public.employee_document_records set file_path = null where id = pg_temp.rid(10, pg_temp.tl());
select is((select file_license_generation from public.employee_document_records where id = pg_temp.rid(10, pg_temp.tl())), null,
  '3h. a removed file clears file_license_generation too');
-- 3i. a file and a version move in one statement: an explicit new generation + matching stamp survives; a stale stamp does not
select pg_temp.mk(11, pg_temp.ta(), null, '2026-01-01');
update public.employee_document_records set file_path = 'f/11', file_generation = generation where id = pg_temp.rid(11, pg_temp.ta());
update public.employee_document_records set expiry_date = '2031-01-01', file_path = 'f/11b', file_generation = (select generation from public.employee_document_records where id = pg_temp.rid(11, pg_temp.ta()))
 where id = pg_temp.rid(11, pg_temp.ta());
select is(pg_temp.scan(pg_temp.rid(11, pg_temp.ta())), 'unverified', '3i. a stamp of the OLD generation written with the version move is cleared');
update public.employee_document_records set expiry_date = '2032-01-01', generation = 'd0c21500-0000-4000-8000-0000000000e6', file_path = 'f/11c', file_generation = 'd0c21500-0000-4000-8000-0000000000e6'
 where id = pg_temp.rid(11, pg_temp.ta());
select is(pg_temp.scan(pg_temp.rid(11, pg_temp.ta())), 'current', '3j. an explicit generation with the same stamp (the writer''s mint) survives');
-- 3k. insert rules
select lives_ok($$ insert into public.employee_document_records (employee_id, document_type_id, file_path, generation, file_generation)
                   values (pg_temp.eid(12), pg_temp.ta(), 'f/12', 'd0c21500-0000-4000-8000-0000000000e7', 'd0c21500-0000-4000-8000-0000000000e7') $$, '3k. insert with file and matching stamp');
select is(pg_temp.scan(pg_temp.rid(12, pg_temp.ta())), 'current', '3l. ...reads current');
insert into public.employee_document_records (employee_id, document_type_id, file_path, file_generation)
values (pg_temp.eid(13), pg_temp.ta(), 'f/13', 'd0c21500-0000-4000-8000-0000000000e8');
select is(pg_temp.scan(pg_temp.rid(13, pg_temp.ta())), 'unverified', '3m. insert with a stamp that is not its generation: cleared');
insert into public.employee_document_records (employee_id, document_type_id, file_generation)
values (pg_temp.eid(14), pg_temp.ta(), 'd0c21500-0000-4000-8000-0000000000e9');
select is(pg_temp.fgen(pg_temp.rid(14, pg_temp.ta())), null, '3n. insert without a file never carries a stamp');

-- ---- 4. E: the licence token ----------------------------------------------------------------------------------------------
select ok(pg_temp.lgen(20) is null, '4a. a guard without a licence has no token');
select pg_temp.setlic(20, '2026-05-05');
select ok(pg_temp.lgen(20) is not null, '4b. NULL -> value mints');
create temp table l20 as select pg_temp.lgen(20) as g;
select pg_temp.setlic(20, '2031-05-05');
select isnt(pg_temp.lgen(20), (select g from l20), '4c. value -> another value mints');
create temp table l20b as select pg_temp.lgen(20) as g;
select pg_temp.setlic(20, '2031-05-05');
select is(pg_temp.lgen(20), (select g from l20b), '4d. re-saving the same date does not mint');
update public.employees set first_name = 'renamed' where id = pg_temp.eid(20);
select is(pg_temp.lgen(20), (select g from l20b), '4e. an unrelated column does not touch it');
update public.employees set license_expiry_date = null where id = pg_temp.eid(20);
select is(pg_temp.lgen(20), null, '4f. value -> NULL sets NULL');
update public.employees set license_expiry_date = '2033-03-03', license_generation = 'd0c21500-0000-4000-8000-0000000000f1' where id = pg_temp.eid(20);
select is(pg_temp.lgen(20), 'd0c21500-0000-4000-8000-0000000000f1'::uuid, '4g. an explicit token is honoured');
insert into public.employees (id, employee_type, status, detachment_id, first_name, last_name, license_expiry_date)
values (pg_temp.eid(91), 'guard', 'on_duty', 'd0c21500-0000-4000-8000-000000000001', 'pgtap', 'dg-91', '2030-01-01');
select ok(pg_temp.lgen(91) is not null, '4h. a guard inserted with a licence gets a token');
insert into public.employees (id, employee_type, status, detachment_id, first_name, last_name, license_generation)
values (pg_temp.eid(92), 'guard', 'on_duty', 'd0c21500-0000-4000-8000-000000000001', 'pgtap', 'dg-92', 'd0c21500-0000-4000-8000-0000000000f2');
select is(pg_temp.lgen(92), null, '4i. ...and a guard inserted without a licence has none, whatever was passed');

-- ---- 5. B: the backfill ------------------------------------------------------------------------------------------------------
-- Every case is built through the live triggers (so the audit holds real snapshots), then all stamps are wiped and the backfill runs ONCE.
-- Audit timestamps all equal now() inside this transaction (ties); the two cases that need an order move the earlier events back explicitly.
create function pg_temp.audit_back(rid uuid, ev text, back interval) returns void language sql as $$
  -- moves the insert audit row ('insert') or the audit row that removed the file ('remove') of a record back in time
  update public.employee_document_records_audit a set changed_at = a.changed_at - back
   where a.document_record_id = rid
     and ((ev = 'insert' and a.op = 'insert')
          or (ev = 'remove' and a.op = 'update' and a.changed_fields @> array['file_path']::text[] and a.new_row ->> 'file_path' is null)) $$;

-- b1 insert with file, then a renewal that does not touch the file -> old
select pg_temp.mk(30, pg_temp.ta(), null, '2026-01-01', 'f/b1');
update public.employee_document_records set expiry_date = '2031-01-01' where id = pg_temp.rid(30, pg_temp.ta());
-- b2 insert with file, renewal, replacement scan (later) -> current
select pg_temp.mk(31, pg_temp.ta(), null, '2026-01-01', 'f/b2a');
update public.employee_document_records set expiry_date = '2031-01-01' where id = pg_temp.rid(31, pg_temp.ta());
update public.employee_document_records set file_path = 'f/b2b' where id = pg_temp.rid(31, pg_temp.ta());
select pg_temp.audit_back(pg_temp.rid(31, pg_temp.ta()), 'insert', interval '3 days');
-- b3 insert with file, removed -> NULL (no file); removed, then re-added later -> current
select pg_temp.mk(32, pg_temp.ta(), null, '2026-01-01', 'f/b3');
update public.employee_document_records set file_path = null where id = pg_temp.rid(32, pg_temp.ta());
select pg_temp.mk(33, pg_temp.ta(), null, '2026-01-01', 'f/b3a');
update public.employee_document_records set file_path = null where id = pg_temp.rid(33, pg_temp.ta());
update public.employee_document_records set file_path = 'f/b3b' where id = pg_temp.rid(33, pg_temp.ta());
select pg_temp.audit_back(pg_temp.rid(33, pg_temp.ta()), 'insert', interval '3 days');
select pg_temp.audit_back(pg_temp.rid(33, pg_temp.ta()), 'remove', interval '2 days');
-- b4 tied timestamps: insert with file A and replacement B in the same instant -> the order is unprovable -> NULL (unverified)
select pg_temp.mk(34, pg_temp.ta(), null, '2026-01-01', 'f/b4a');
update public.employee_document_records set file_path = 'f/b4b' where id = pg_temp.rid(34, pg_temp.ta());
-- b5 no audit at all -> NULL
alter table public.employee_document_records disable trigger trg_edr_audit;
select pg_temp.mk(35, pg_temp.ta(), null, '2026-01-01', 'f/b5');
alter table public.employee_document_records enable trigger trg_edr_audit;
-- b6 undated: issue date unchanged -> current; changed afterwards -> old
select pg_temp.mk(36, pg_temp.tu(), '2025-01-01', null, 'f/b6');
select pg_temp.mk(37, pg_temp.tu(), '2025-01-01', null, 'f/b6b');
update public.employee_document_records set issue_date = '2026-06-06' where id = pg_temp.rid(37, pg_temp.tu());
-- b7 re-typed after the scan -> old
select pg_temp.mk(38, pg_temp.ta(), null, '2026-01-01', 'f/b7');
update public.employee_document_records set document_type_id = pg_temp.tb() where id = pg_temp.rid(38, pg_temp.ta());
-- b8 a plain insert with a file, nothing after -> current
select pg_temp.mk(39, pg_temp.ta(), null, '2026-01-01', 'f/b8');
-- b9 a record without a file -> none
select pg_temp.mk(40, pg_temp.ta(), null, '2026-01-01');
-- b10 the file was attached by an UPDATE (not the insert) -> that update is the file event
select pg_temp.mk(41, pg_temp.ta(), null, '2026-01-01');
update public.employee_document_records set file_path = 'f/b10' where id = pg_temp.rid(41, pg_temp.ta());
-- Security License: l1 current, l2 licence renewed after the scan -> old, l3 no audit -> unverified, l4 no file -> none
select pg_temp.setlic(50, '2030-05-05');
select pg_temp.mk(50, pg_temp.tl(), null, '2030-05-05', 'f/l1');
select pg_temp.setlic(51, '2030-05-05');
select pg_temp.mk(51, pg_temp.tl(), null, '2030-05-05', 'f/l2');
select pg_temp.setlic(51, '2035-05-05');
select pg_temp.setlic(52, '2030-05-05');
alter table public.employee_document_records disable trigger trg_edr_audit;
select pg_temp.mk(52, pg_temp.tl(), null, '2030-05-05', 'f/l3');
alter table public.employee_document_records enable trigger trg_edr_audit;
select pg_temp.setlic(53, '2030-05-05');
select pg_temp.mk(53, pg_temp.tl(), null, '2030-05-05');
-- l5 a licence with no token yet (as on prod before this migration)
select pg_temp.setlic(54, '2030-05-05');
update public.employees set license_generation = null where id = pg_temp.eid(54);

-- wipe every stamp the live triggers wrote, remember the generations and run the backfill
update public.employee_document_records set file_generation = null, file_license_generation = null
 where employee_id in (select pg_temp.eid(n) from generate_series(30, 54) n);
create temp table pre_gen as
  select id, generation from public.employee_document_records where employee_id in (select pg_temp.eid(n) from generate_series(30, 54) n);
create temp table pre_audit as select count(*) as n from public.employee_document_records_audit;
create temp table bf as select public.doc201_backfill_copy_generations() as j;

select is(pg_temp.scan(pg_temp.rid(30, pg_temp.ta())), 'old', '5a. insert-with-file, then a renewal that kept the file: old scan');
select is(pg_temp.scan(pg_temp.rid(31, pg_temp.ta())), 'current', '5b. ...a replacement scan after the renewal: current');
select is(pg_temp.scan(pg_temp.rid(32, pg_temp.ta())), 'none', '5c. a removed file: no file, no stamp');
select is(pg_temp.scan(pg_temp.rid(33, pg_temp.ta())), 'current', '5d. removed and re-added later: current');
select is(pg_temp.scan(pg_temp.rid(34, pg_temp.ta())), 'unverified', '5e. tied last events that disagree: unverified (NULL), never asserted current');
select is(pg_temp.scan(pg_temp.rid(35, pg_temp.ta())), 'unverified', '5f. a file with no audit trail: unverified');
select is(pg_temp.scan(pg_temp.rid(36, pg_temp.tu())), 'current', '5g. undated, issue date unchanged: current');
select is(pg_temp.scan(pg_temp.rid(37, pg_temp.tu())), 'old', '5h. undated, issue date changed after the scan: old');
select is(pg_temp.scan(pg_temp.rid(38, pg_temp.tb())), 'old', '5i. re-typed after the scan: old');
select is(pg_temp.scan(pg_temp.rid(39, pg_temp.ta())), 'current', '5j. insert with a file, nothing since: current');
select is(pg_temp.scan(pg_temp.rid(40, pg_temp.ta())), 'none', '5k. no file: nothing stamped');
select is(pg_temp.scan(pg_temp.rid(41, pg_temp.ta())), 'current', '5l. a file attached by an update: that update is the file event');
select is(pg_temp.lscan(pg_temp.rid(50, pg_temp.tl())), 'current', '5m. Security License scan, licence unchanged: current');
select is(pg_temp.lscan(pg_temp.rid(51, pg_temp.tl())), 'old', '5n. Security License scan, licence renewed since: old');
select is(pg_temp.lscan(pg_temp.rid(52, pg_temp.tl())), 'unverified', '5o. Security License scan with no audit: unverified');
select is(pg_temp.lscan(pg_temp.rid(53, pg_temp.tl())), 'none', '5p. Security License record without a scan: none');
select ok(pg_temp.fgen(pg_temp.rid(30, pg_temp.ta())) <> pg_temp.gen(pg_temp.rid(30, pg_temp.ta())), '5q. an old stamp is a fresh uuid, not the generation');
select ok(not exists (select 1 from pre_gen p join public.employee_document_records r on r.id = p.id where r.generation <> p.generation),
  '5r. the backfill left every existing generation alone');
select ok(pg_temp.lgen(54) is not null and (bf.j ->> 'licences_without_token')::int = 0 and (bf.j ->> 'license_generation_backfilled')::int >= 1,
  '5s. a licence without a token got one, and none remain') from bf;
select is((select count(*) from public.employee_document_records_audit), (select n from pre_audit),
  '5t. the backfill wrote no audit rows (trg_edr_audit was off for it)');
select ok((select tgenabled = 'O' from pg_trigger where tgname = 'trg_edr_audit' and tgrelid = 'public.employee_document_records'::regclass)
          and (select tgenabled = 'O' from pg_trigger where tgname = 'trg_edr_generation' and tgrelid = 'public.employee_document_records'::regclass),
  '5u. ...and both triggers are enabled again afterwards');
select ok((bf.j ->> 'file_current')::int >= 7 and (bf.j ->> 'file_old')::int >= 3 and (bf.j ->> 'file_unverified')::int >= 2
          and (bf.j ->> 'lesc_current')::int >= 1 and (bf.j ->> 'lesc_old')::int >= 1 and (bf.j ->> 'lesc_unverified')::int >= 1,
  '5v. the counts report current / old / unverified') from bf;
-- idempotent: a second run changes nothing
create temp table snap as select id, generation, file_generation, file_license_generation from public.employee_document_records where employee_id in (select pg_temp.eid(n) from generate_series(30, 54) n);
select public.doc201_backfill_copy_generations();
select is((select count(*) from snap s join public.employee_document_records r on r.id = s.id
            where (s.generation, s.file_generation, s.file_license_generation) is distinct from (r.generation, r.file_generation, r.file_license_generation)
              and s.file_generation is not null), 0::bigint, '5w. a second run does not move a stamp it already wrote');

-- ---- 6. W: doc201_manual_record_write ---------------------------------------------------------------------------------------
create function pg_temp.upd(emp int, prev_typ uuid, prev_exp date, typ uuid, issue date, expiry date,
                            prev_gen uuid default null, filej jsonb default null, prevlic jsonb default null) returns jsonb language sql as $$
  select jsonb_build_object('op', 'update', 'doc201_type_ids', pg_temp.ids(), 'id', pg_temp.rid(emp, prev_typ), 'reset_reminders', false,
    'prev', jsonb_build_object('employee_id', pg_temp.eid(emp), 'document_type_id', prev_typ, 'expiry_date', prev_exp)
            || case when prev_gen is not null then jsonb_build_object('generation', prev_gen) else '{}'::jsonb end,
    'row', jsonb_build_object('document_type_id', typ, 'document_number', 'N-2', 'issue_date', issue, 'expiry_date', expiry,
                              'remarks', 'edited', 'updated_by', pg_temp.usr()) || coalesce(filej, '{}'::jsonb))
    || case when prevlic is not null then jsonb_build_object('prev_license', prevlic) else '{}'::jsonb end
$$;
create function pg_temp.ins(emp int, typ uuid, issue date, expiry date, filej jsonb default null, prevlic jsonb default null) returns jsonb language sql as $$
  select jsonb_build_object('op', 'insert', 'doc201_type_ids', pg_temp.ids(), 'employee_id', pg_temp.eid(emp),
    'row', jsonb_build_object('document_type_id', typ, 'document_number', 'N-1', 'issue_date', issue, 'expiry_date', expiry,
                              'created_by', pg_temp.usr(), 'updated_by', pg_temp.usr()) || coalesce(filej, '{}'::jsonb))
    || case when prevlic is not null then jsonb_build_object('prev_license', prevlic) else '{}'::jsonb end
$$;
create function pg_temp.filej(path text) returns jsonb language sql as
  $$ select jsonb_build_object('file_path', path, 'file_name', 'x', 'file_size', 1, 'mime_type', 'image/png') $$;
create function pg_temp.missed(j jsonb) returns boolean language sql as $$ select (j->'row') = 'null'::jsonb and (j->>'events')::int = 0 $$;

-- w1 CAS miss: a stale generation changes nothing
select pg_temp.mk(60, pg_temp.ta(), null, '2026-01-01');
create temp table w1 as select pg_temp.gen(pg_temp.rid(60, pg_temp.ta())) as g;
create temp table w1r as select public.doc201_manual_record_write(
  pg_temp.upd(60, pg_temp.ta(), '2026-01-01', pg_temp.ta(), null, '2031-01-01', 'd0c21500-0000-4000-8000-0000000000aa')) as j;
select ok(pg_temp.missed((select j from w1r)), '6a. a stale p.prev.generation is a CAS miss: {row: null, events: 0}');
select ok((select expiry_date from public.employee_document_records where id = pg_temp.rid(60, pg_temp.ta())) = '2026-01-01'
          and pg_temp.gen(pg_temp.rid(60, pg_temp.ta())) = (select g from w1), '6b. ...and nothing was written');
-- w2 the right generation lands, moves the version
create temp table w2r as select public.doc201_manual_record_write(
  pg_temp.upd(60, pg_temp.ta(), '2026-01-01', pg_temp.ta(), null, '2031-01-01', (select g from w1))) as j;
select ok(not pg_temp.missed((select j from w2r)) and ((select j from w2r)->>'events')::int = 1
          and pg_temp.gen(pg_temp.rid(60, pg_temp.ta())) <> (select g from w1), '6c. the matching generation lands, one event, and the version moved');
-- w3 key absent = no check
select pg_temp.mk(61, pg_temp.ta(), null, '2026-01-01');
select ok(not pg_temp.missed(public.doc201_manual_record_write(pg_temp.upd(61, pg_temp.ta(), '2026-01-01', pg_temp.ta(), null, '2031-01-01'))),
  '6d. key absent: no generation check (the currently deployed app)');
-- w3b JSON null = no check
select pg_temp.mk(62, pg_temp.ta(), null, '2026-01-01');
select ok(not pg_temp.missed(public.doc201_manual_record_write(
  jsonb_set(pg_temp.upd(62, pg_temp.ta(), '2026-01-01', pg_temp.ta(), null, '2031-01-01'), '{prev,generation}', 'null'::jsonb))),
  '6e. prev.generation = JSON null: no check');
-- w4 a same-version save with a new scan: stamped current, generation unchanged
select pg_temp.mk(63, pg_temp.ta(), null, '2026-01-01');
create temp table w4 as select pg_temp.gen(pg_temp.rid(63, pg_temp.ta())) as g;
select public.doc201_manual_record_write(pg_temp.upd(63, pg_temp.ta(), '2026-01-01', pg_temp.ta(), null, '2026-01-01', (select g from w4), pg_temp.filej('f/w4')));
select ok(pg_temp.scan(pg_temp.rid(63, pg_temp.ta())) = 'current' and pg_temp.gen(pg_temp.rid(63, pg_temp.ta())) = (select g from w4),
  '6f. a new scan on an unchanged version is stamped with the (unchanged) generation: current');
-- w5 an expiry move WITH a new scan: stamped with the NEW generation
select public.doc201_manual_record_write(pg_temp.upd(63, pg_temp.ta(), '2026-01-01', pg_temp.ta(), null, '2031-01-01', (select g from w4), pg_temp.filej('f/w5')));
select ok(pg_temp.scan(pg_temp.rid(63, pg_temp.ta())) = 'current' and pg_temp.gen(pg_temp.rid(63, pg_temp.ta())) <> (select g from w4),
  '6g. an expiry move that writes a scan: the new generation, stamped current');
-- w6 an expiry move without a file key: the old scan stays old
select public.doc201_manual_record_write(pg_temp.upd(63, pg_temp.ta(), '2031-01-01', pg_temp.ta(), null, '2036-01-01'));
select is(pg_temp.scan(pg_temp.rid(63, pg_temp.ta())), 'old', '6h. an expiry move with no file key leaves the scan behind: old');
-- w7 removing the file
select public.doc201_manual_record_write(pg_temp.upd(63, pg_temp.ta(), '2036-01-01', pg_temp.ta(), null, '2036-01-01', null, jsonb_build_object('file_path', null, 'file_name', null, 'file_size', null, 'mime_type', null)));
select ok(pg_temp.scan(pg_temp.rid(63, pg_temp.ta())) = 'none' and pg_temp.fgen(pg_temp.rid(63, pg_temp.ta())) is null, '6i. removing the file clears the stamp');
-- w8 issue-date-only edit of a dated type does not move the version; of an undated type it does
select pg_temp.mk(64, pg_temp.ta(), '2020-01-01', '2026-01-01');
create temp table w8 as select pg_temp.gen(pg_temp.rid(64, pg_temp.ta())) as g;
select public.doc201_manual_record_write(pg_temp.upd(64, pg_temp.ta(), '2026-01-01', pg_temp.ta(), '2021-01-01', '2026-01-01', (select g from w8)));
select is(pg_temp.gen(pg_temp.rid(64, pg_temp.ta())), (select g from w8), '6j. a dated type''s issue-date correction keeps the generation');
select pg_temp.mk(65, pg_temp.tu(), '2020-01-01', null);
create temp table w8u as select pg_temp.gen(pg_temp.rid(65, pg_temp.tu())) as g;
select public.doc201_manual_record_write(pg_temp.upd(65, pg_temp.tu(), null, pg_temp.tu(), '2021-01-01', null, (select g from w8u), pg_temp.filej('f/w8u')));
select ok(pg_temp.gen(pg_temp.rid(65, pg_temp.tu())) <> (select g from w8u) and pg_temp.scan(pg_temp.rid(65, pg_temp.tu())) = 'current',
  '6k. an undated type''s issue-date change moves the version, and its new scan is current');
-- w9 insert
select public.doc201_manual_record_write(pg_temp.ins(66, pg_temp.ta(), null, '2030-01-01', pg_temp.filej('f/w9')));
select is(pg_temp.scan(pg_temp.rid(66, pg_temp.ta())), 'current', '6l. an insert that writes a scan: generation = file_generation');
select public.doc201_manual_record_write(pg_temp.ins(67, pg_temp.ta(), null, '2030-01-01'));
select ok(pg_temp.scan(pg_temp.rid(67, pg_temp.ta())) = 'none' and pg_temp.gen(pg_temp.rid(67, pg_temp.ta())) is not null, '6m. an insert without a file: a generation, no stamp');
-- w10 Security License: scan stamped with the licence token, also when the licence moves in the same call
select pg_temp.setlic(68, '2026-01-01');
select pg_temp.mk(68, pg_temp.tl(), null, '2026-01-01');
create temp table w10 as select pg_temp.lgen(68) as g;
select public.doc201_manual_record_write(pg_temp.upd(68, pg_temp.tl(), '2026-01-01', pg_temp.tl(), null, '2026-01-01', null, pg_temp.filej('f/w10')));
select ok(pg_temp.lscan(pg_temp.rid(68, pg_temp.tl())) = 'current' and pg_temp.lgen(68) = (select g from w10),
  '6n. a Security License scan written without a licence change is stamped with the current licence token');
select public.doc201_manual_record_write(pg_temp.upd(68, pg_temp.tl(), '2026-01-01', pg_temp.tl(), null, '2031-01-01', null, pg_temp.filej('f/w10b'), jsonb_build_object('expiry_date', '2026-01-01')));
select ok(pg_temp.lgen(68) <> (select g from w10) and pg_temp.lscan(pg_temp.rid(68, pg_temp.tl())) = 'current'
          and (select license_expiry_date from public.employees where id = pg_temp.eid(68)) = '2031-01-01',
  '6o. ...and when the call also moves the licence it is stamped with the token the sync minted');
select is(pg_temp.scan(pg_temp.rid(68, pg_temp.tl())), 'current', '6p. ...and the record-side stamp is current too');
-- w10b exactly one audit row per Security License hand save with a file, and the stamp equals the employee token afterwards
select pg_temp.setlic(77, '2026-01-01');
select pg_temp.mk(77, pg_temp.tl(), null, '2026-01-01');
create temp table w10b_a as select count(*) as n from public.employee_document_records_audit where document_record_id = pg_temp.rid(77, pg_temp.tl());
select public.doc201_manual_record_write(pg_temp.upd(77, pg_temp.tl(), '2026-01-01', pg_temp.tl(), null, '2026-01-01', null, pg_temp.filej('f/w10b1')));
select is((select count(*) from public.employee_document_records_audit where document_record_id = pg_temp.rid(77, pg_temp.tl())) - (select n from w10b_a), 1::bigint,
  '6r. same expiry, new scan: exactly one audit row for the record');
select ok((select r.file_license_generation = em.license_generation from public.employee_document_records r join public.employees em on em.id = r.employee_id where r.id = pg_temp.rid(77, pg_temp.tl())),
  '6s. ...and file_license_generation = employees.license_generation');
create temp table w10b_b as select count(*) as n from public.employee_document_records_audit where document_record_id = pg_temp.rid(77, pg_temp.tl());
create temp table w10b_t as select pg_temp.lgen(77) as g;
select public.doc201_manual_record_write(pg_temp.upd(77, pg_temp.tl(), '2026-01-01', pg_temp.tl(), null, '2031-01-01', null, pg_temp.filej('f/w10b2'), jsonb_build_object('expiry_date', '2026-01-01')));
select is((select count(*) from public.employee_document_records_audit where document_record_id = pg_temp.rid(77, pg_temp.tl())) - (select n from w10b_b), 1::bigint,
  '6t. expiry changes with a new scan: exactly one audit row for the record');
select ok((select r.file_license_generation = em.license_generation and em.license_generation <> (select g from w10b_t)
                  and r.generation = em.license_generation and r.file_generation = r.generation
             from public.employee_document_records r join public.employees em on em.id = r.employee_id where r.id = pg_temp.rid(77, pg_temp.tl())),
  '6u. ...file_license_generation = the new employees.license_generation (minted once, shared with the record generation)');
-- an insert of the Security License record with a scan and a licence change in one call
select pg_temp.setlic(78, '2026-01-01');
select public.doc201_manual_record_write(pg_temp.ins(78, pg_temp.tl(), null, '2031-01-01', pg_temp.filej('f/w10c'), jsonb_build_object('expiry_date', '2026-01-01')));
select is(pg_temp.lscan(pg_temp.rid(78, pg_temp.tl())), 'current', '6v. an insert with a scan that also moves the licence: licence-side stamp current');
-- w11 a Security License save with no file key leaves the licence-side stamp alone (still old after a licence move)
select pg_temp.setlic(69, '2026-01-01');
select pg_temp.mk(69, pg_temp.tl(), null, '2026-01-01');
select public.doc201_manual_record_write(pg_temp.upd(69, pg_temp.tl(), '2026-01-01', pg_temp.tl(), null, '2026-01-01', null, pg_temp.filej('f/w11')));
select public.doc201_manual_record_write(pg_temp.upd(69, pg_temp.tl(), '2026-01-01', pg_temp.tl(), null, '2031-01-01', null, null, jsonb_build_object('expiry_date', '2026-01-01')));
select is(pg_temp.lscan(pg_temp.rid(69, pg_temp.tl())), 'old', '6q. a licence move with no new scan leaves the Security License scan old');

-- ---- 7. W: doc201_apply_renewal -----------------------------------------------------------------------------------------------
-- the submission as the app leaves it when it applies: claimed (approved, this attempt's claim_id); doc201_apply_renewal requires and consumes it (20270108100500)
create function pg_temp.clm(emp int, typ uuid, expiry date) returns jsonb language sql as $$
  insert into public.doc201_renewal_submissions (employee_id, document_type_id, proposed_expiry, file_path, submitted_by, status, approved_expiry, decided_by, claim_id)
  values (pg_temp.eid(emp), typ, '2030-01-01', 'pgtap-dg/' || gen_random_uuid(), pg_temp.usr(), 'approved', expiry, pg_temp.usr(), gen_random_uuid())
  returning jsonb_build_object('submission_id', id, 'claim_id', claim_id, 'claim_expiry', approved_expiry) $$;
create function pg_temp.ren(emp int, typ uuid, expiry date, old date, is_lesc boolean, withfile boolean default true) returns jsonb language sql as $$
  select jsonb_build_object('employee_id', pg_temp.eid(emp), 'document_type_id', typ,
    'expiry_date', expiry, 'document_number', 'N-R', 'file_path', case when withfile then 'p/x' end, 'file_name', 'x', 'file_size', 1, 'mime_type', 'image/png',
    'reminded_thresholds', '[]'::jsonb, 'updated_by', pg_temp.usr(), 'is_lesc', is_lesc, 'event_kind', 'renewed',
    'old_expiry', old, 'new_expiry', expiry) || pg_temp.clm(emp, typ, expiry)
$$;
-- r1 no record yet
select public.doc201_apply_renewal(pg_temp.ren(70, pg_temp.ta(), '2031-01-01', null, false));
select ok(pg_temp.scan(pg_temp.rid(70, pg_temp.ta())) = 'current', '7a. an approval that creates the record with a scan: generation = file_generation');
-- r2 renewal of an existing record with a scan
select pg_temp.mk(71, pg_temp.ta(), null, '2026-01-01', 'f/old');
create temp table r2 as select pg_temp.gen(pg_temp.rid(71, pg_temp.ta())) as g;
select public.doc201_apply_renewal(pg_temp.ren(71, pg_temp.ta(), '2031-01-01', '2026-01-01', false));
select ok(pg_temp.scan(pg_temp.rid(71, pg_temp.ta())) = 'current' and pg_temp.gen(pg_temp.rid(71, pg_temp.ta())) <> (select g from r2),
  '7b. a renewal with a scan: a new generation, the scan stamped current');
-- r3 renewal without a scan clears the old file and its stamp but still mints
select pg_temp.mk(72, pg_temp.ta(), null, '2026-01-01', 'f/old');
update public.employee_document_records set file_generation = generation where id = pg_temp.rid(72, pg_temp.ta());
create temp table r3 as select pg_temp.gen(pg_temp.rid(72, pg_temp.ta())) as g;
select public.doc201_apply_renewal(pg_temp.ren(72, pg_temp.ta(), '2031-01-01', '2026-01-01', false, false));
select ok(pg_temp.scan(pg_temp.rid(72, pg_temp.ta())) = 'none' and pg_temp.fgen(pg_temp.rid(72, pg_temp.ta())) is null
          and pg_temp.gen(pg_temp.rid(72, pg_temp.ta())) <> (select g from r3), '7c. a renewal without a scan: new generation, no file, no stamp');
-- r4 same expiry, still a new version (the approval is explicit)
select pg_temp.mk(73, pg_temp.ta(), null, '2031-01-01', 'f/old');
create temp table r4 as select pg_temp.gen(pg_temp.rid(73, pg_temp.ta())) as g;
select public.doc201_apply_renewal(pg_temp.ren(73, pg_temp.ta(), '2031-01-01', '2031-01-01', false));
select isnt(pg_temp.gen(pg_temp.rid(73, pg_temp.ta())), (select g from r4), '7d. an approval always mints, even for an unchanged expiry');
-- r5 Security License: licence token, record generation and both stamps are the one v_gen
select pg_temp.setlic(74, '2026-01-01');
select pg_temp.mk(74, pg_temp.tl(), null, '2026-01-01');
create temp table r5 as select pg_temp.lgen(74) as g;
select public.doc201_apply_renewal(pg_temp.ren(74, pg_temp.tl(), '2031-01-01', '2026-01-01', true));
select ok(pg_temp.lgen(74) = pg_temp.gen(pg_temp.rid(74, pg_temp.tl())) and pg_temp.lgen(74) = pg_temp.fgen(pg_temp.rid(74, pg_temp.tl()))
          and pg_temp.lgen(74) <> (select g from r5), '7e. Security License: license_generation = generation = file_generation, newly minted');
select is(pg_temp.lscan(pg_temp.rid(74, pg_temp.tl())), 'current', '7f. ...and the licence-side scan stamp is current');
-- r6 Security License without a scan: no licence-side stamp
select pg_temp.setlic(75, '2026-01-01');
select pg_temp.mk(75, pg_temp.tl(), null, '2026-01-01', 'f/old');
select public.doc201_apply_renewal(pg_temp.ren(75, pg_temp.tl(), '2031-01-01', '2026-01-01', true, false));
select ok(pg_temp.lscan(pg_temp.rid(75, pg_temp.tl())) = 'none' and pg_temp.lgen(75) is not null and pg_temp.lgen(75) = pg_temp.gen(pg_temp.rid(75, pg_temp.tl())),
  '7g. Security License renewal without a scan: licence token minted, no scan stamp');
-- r7 a non-LESC renewal never touches the licence token
select pg_temp.setlic(76, '2026-01-01');
create temp table r7 as select pg_temp.lgen(76) as g;
select public.doc201_apply_renewal(pg_temp.ren(76, pg_temp.ta(), '2031-01-01', null, false));
select ok(pg_temp.lgen(76) = (select g from r7) and (select file_license_generation from public.employee_document_records where id = pg_temp.rid(76, pg_temp.ta())) is null,
  '7h. a non-LESC renewal leaves the licence token alone and writes no licence-side stamp');
-- r8 the renewal event is still written (the body is otherwise unchanged)
select is((select count(*) from public.employee_document_events where employee_id = pg_temp.eid(71) and document_type_id = pg_temp.ta() and kind = 'renewed'), 1::bigint,
  '7i. the renewed event is still written');

select * from finish();
rollback;
