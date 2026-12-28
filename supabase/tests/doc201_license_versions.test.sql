-- Proof for migration 20261114100000 (doc201_license_versions, #1833): the ledger that maps an employees.license_generation token to the
-- licence expiry date it stood for.
-- Run by `supabase test db`; everything rolls back, synthetic fixtures only (.invalid addresses, fixed UUIDs).
--
-- Under test:
--   S  structure: RLS on, ONE select policy gated on is_admin_tier (never the literal admin array), no session write grants, no sequence
--      grant, FK to employees with ON DELETE CASCADE, UNIQUE (employee_id, license_generation), source CHECK, the trigger definitions,
--      the functions closed to anon / authenticated.
--   W  recorder: a direct date edit records the token the BEFORE trigger minted with the new date; an INSERT with a licence records its
--      token; an explicit token on INSERT is recorded as given; doc201_apply_renewal records its explicit token with its date; clearing
--      the licence (token -> NULL) records nothing; an unchanged date / token and an unrelated column edit record nothing.
--   C  conflict: an explicit write of an already-recorded token with a DIFFERENT date flags conflicted; the same date leaves it false.
--   G  guard: no column but conflicted can change; conflicted true -> false raises; false -> true and true -> true are allowed; the
--      employee delete cascades the rows away.
--   R  RLS under REAL roles: guard sees own rows only, supervisor and admin read all, a plain sa nothing, anon no privilege, sessions
--      cannot INSERT / UPDATE / DELETE.
--   B  backfill: the migration's INSERT ... SELECT adds one 'backfill' row per employee with a token, none for a licence-less employee,
--      never overwrites an existing row, and a second run adds nothing.
--   P  licence scan PROOFS (doc201_license_scan_proofs, R2-B1 / R2-B2): structure + grants + RLS; each of the three validated writers records a
--      proof on a valid licence scan write and none on a stale / token-less / file-less call; the attach path (a direct file_path UPDATE) and a
--      raw same-transaction "stamp with T, then set the employee to T" sequence record none; insert-only guard (UPDATE / DELETE / TRUNCATE);
--      service_role reads only; who can read; NO backfill (owner decision 2026-11-12: the migration inserts zero proofs, scans
--      filed before deploy stay unproven); a lagging record is proven against the employee's licence expiry by the scan-only writer only (R3-F1).
--   Q   a hand save is proven against the licence the EDITOR saw (p.seen_license_generation, #1869 / #1871): stale / JSON null refused, current proven,
--      key absent = today's rule, licence sync skips the check, non-licence record ignores it, no-licence employee, insert path.
begin;
create extension if not exists pgtap with schema extensions;
select plan(157);

-- (No P0 "zero proof rows" count here: a fresh stack has no employees, so it could not detect a reintroduced backfill. That is a static check
-- in __tests__/lib/doc201/license-proof-writers-parity.test.ts; P11b below proves the CHECK refuses a 'backfill' writer. R5-F1.)

-- ---- fixtures, created as the privileged connection ------------------------------------------------------------------
insert into auth.users (id, email, aud, role) values
  ('d0c23100-0000-4000-b000-000000000001', 'pgtap-lv-admin@pgtap.invalid', 'authenticated', 'authenticated'),
  ('d0c23100-0000-4000-b000-000000000002', 'pgtap-lv-sup@pgtap.invalid', 'authenticated', 'authenticated'),
  ('d0c23100-0000-4000-b000-000000000003', 'pgtap-lv-g1@pgtap.invalid', 'authenticated', 'authenticated'),
  ('d0c23100-0000-4000-b000-000000000004', 'pgtap-lv-g2@pgtap.invalid', 'authenticated', 'authenticated'),
  ('d0c23100-0000-4000-b000-000000000005', 'pgtap-lv-sa@pgtap.invalid', 'authenticated', 'authenticated');
update public.profiles set roles = array['admin'], status = 'active', full_name = 'LV Admin' where id = 'd0c23100-0000-4000-b000-000000000001';
update public.profiles set roles = array['supervisor'], status = 'active', full_name = 'LV Sup' where id = 'd0c23100-0000-4000-b000-000000000002';
update public.profiles set roles = array['guard'], status = 'active', full_name = 'LV G1' where id = 'd0c23100-0000-4000-b000-000000000003';
update public.profiles set roles = array['guard'], status = 'active', full_name = 'LV G2' where id = 'd0c23100-0000-4000-b000-000000000004';
update public.profiles set roles = array['sa'], status = 'active', full_name = 'LV SA' where id = 'd0c23100-0000-4000-b000-000000000005';

insert into public.clients (id, name) values ('d0c23100-0000-4000-8000-0000000000d1', 'pgTAP LV Client');
insert into public.detachments (id, name, area, city, client_id, start_date)
values ('d0c23100-0000-4000-8000-000000000001', 'pgTAP LV D1', 'NCR', 'Pgtap City', 'd0c23100-0000-4000-8000-0000000000d1', '2025-01-01');

create function pg_temp.eid(n int) returns uuid language sql immutable as
  $$ select ('d0c23100-0000-4000-9000-' || lpad(to_hex(n), 12, '0'))::uuid $$;
create function pg_temp.g(n int) returns uuid language sql immutable as
  $$ select ('d0c23100-0000-4000-a000-' || lpad(to_hex(n), 12, '0'))::uuid $$;
create function pg_temp.tl() returns uuid language sql stable as $$ select id from public.document_types where key = 'security_license' $$;
create function pg_temp.usr() returns uuid language sql immutable as $$ select 'd0c23100-0000-4000-b000-000000000001'::uuid $$;
create function pg_temp.lgen(n int) returns uuid language sql stable as $$ select license_generation from public.employees where id = pg_temp.eid(n) $$;
create function pg_temp.rows_of(n int) returns bigint language sql stable as
  $$ select count(*) from public.doc201_license_versions where employee_id = pg_temp.eid(n) $$;
create function pg_temp.dt(n int, g uuid) returns date language sql stable as
  $$ select license_expiry_date from public.doc201_license_versions where employee_id = pg_temp.eid(n) and license_generation = g $$;
create function pg_temp.cf(n int, g uuid) returns boolean language sql stable as
  $$ select conflicted from public.doc201_license_versions where employee_id = pg_temp.eid(n) and license_generation = g $$;
-- the submission as the app leaves it when it applies: claimed (approved, this attempt's claim_id); doc201_apply_renewal requires and consumes it (20270108100500)
create function pg_temp.clm(emp int, typ uuid, expiry date) returns jsonb language sql as $$
  insert into public.doc201_renewal_submissions (employee_id, document_type_id, proposed_expiry, file_path, submitted_by, status, approved_expiry, decided_by, claim_id)
  values (pg_temp.eid(emp), typ, '2030-01-01', 'pgtap-lv/' || gen_random_uuid(), pg_temp.usr(), 'approved', expiry, pg_temp.usr(), gen_random_uuid())
  returning jsonb_build_object('submission_id', id, 'claim_id', claim_id, 'claim_expiry', approved_expiry) $$;
create function pg_temp.ren(emp int, typ uuid, expiry date, old date) returns jsonb language sql as $$
  select jsonb_build_object('employee_id', pg_temp.eid(emp), 'document_type_id', typ,
    'expiry_date', expiry, 'document_number', 'N-R', 'file_path', 'p/x', 'file_name', 'x', 'file_size', 1, 'mime_type', 'image/png',
    'reminded_thresholds', '[]'::jsonb, 'updated_by', pg_temp.usr(), 'is_lesc', true, 'event_kind', 'renewed',
    'old_expiry', old, 'new_expiry', expiry) || pg_temp.clm(emp, typ, expiry)
$$;

-- employees 1..9 licence-less (1 and 2 belong to the guard accounts); 10 is created WITH a licence further down
insert into public.employees (id, employee_type, status, detachment_id, first_name, last_name, user_id)
select pg_temp.eid(n), 'guard', 'on_duty', 'd0c23100-0000-4000-8000-000000000001', 'pgtap', 'lv-' || n,
       case n when 1 then 'd0c23100-0000-4000-b000-000000000003'::uuid when 2 then 'd0c23100-0000-4000-b000-000000000004'::uuid end
  from generate_series(1, 9) n;
-- the supervisor account supervises D1, where every fixture guard works (#2697: a supervisor reads only the guards of their detachments)
insert into public.employees (id, employee_type, status, detachment_id, first_name, last_name, user_id)
values (pg_temp.eid(901), 'supervisor', 'on_duty', null, 'pgtap', 'lv-sup', 'd0c23100-0000-4000-b000-000000000002');
insert into public.detachment_supervisors (detachment_id, employee_id, position)
values ('d0c23100-0000-4000-8000-000000000001', pg_temp.eid(901), 'Supervisor');

-- ---- S. structure ------------------------------------------------------------------------------------------------------
select is((select relrowsecurity from pg_class where oid = 'public.doc201_license_versions'::regclass), true, 'S1. RLS is on');
select is((select count(*) from pg_policies where schemaname = 'public' and tablename = 'doc201_license_versions'), 1::bigint, 'S2. exactly one policy');
select is((select cmd from pg_policies where schemaname = 'public' and tablename = 'doc201_license_versions'), 'SELECT', 'S3. ... and it is the SELECT policy');
select ok(replace((select qual from pg_policies where schemaname = 'public' and tablename = 'doc201_license_versions'), 'doc201_license_versions', 'T')
        = replace((select qual from pg_policies where schemaname = 'public' and tablename = 'doc201_scan_history' and policyname = 'doc201_scan_history_read'), 'doc201_scan_history', 'T'),
  'S4. the policy predicate is the scan history''s, table name aside');
select ok((select qual from pg_policies where schemaname = 'public' and tablename = 'doc201_license_versions') like '%is_admin_tier%'
          and (select qual from pg_policies where schemaname = 'public' and tablename = 'doc201_license_versions') not like '%''admin''%',
  'S5. gated on is_admin_tier, not the literal admin array');
select is((select string_agg(privilege_type, ',' order by privilege_type) from information_schema.role_table_grants
            where table_schema = 'public' and table_name = 'doc201_license_versions' and grantee = 'authenticated'), 'SELECT', 'S6. authenticated holds SELECT only');
select is((select count(*) from information_schema.role_table_grants where table_schema = 'public' and table_name = 'doc201_license_versions' and grantee in ('anon', 'PUBLIC')),
  0::bigint, 'S7. anon / PUBLIC hold nothing');
select ok(has_table_privilege('service_role', 'public.doc201_license_versions', 'INSERT'), 'S8. service_role has ALL');
select ok(not has_sequence_privilege('authenticated', 'public.doc201_license_versions_id_seq', 'USAGE')
          and not has_sequence_privilege('anon', 'public.doc201_license_versions_id_seq', 'USAGE'), 'S9. the identity sequence is granted to nobody');
select is((select confdeltype::text from pg_constraint where conrelid = 'public.doc201_license_versions'::regclass and contype = 'f' and confrelid = 'public.employees'::regclass),
  'c', 'S10. employee_id is a foreign key to employees ON DELETE CASCADE');
select is((select count(*) from pg_constraint where conrelid = 'public.doc201_license_versions'::regclass and contype = 'u'), 1::bigint, 'S11. one UNIQUE constraint ...');
select is((select pg_get_constraintdef(oid) from pg_constraint where conrelid = 'public.doc201_license_versions'::regclass and contype = 'u'),
  'UNIQUE (employee_id, license_generation)', 'S12. ... on (employee_id, license_generation)');
select is((select pg_get_triggerdef(oid) from pg_trigger where tgname = 'trg_employees_license_versions' and tgrelid = 'public.employees'::regclass),
  'CREATE TRIGGER trg_employees_license_versions AFTER INSERT OR UPDATE OF license_expiry_date, license_generation ON public.employees FOR EACH ROW EXECUTE FUNCTION employees_record_license_version()',
  'S13. the recorder: AFTER INSERT OR UPDATE OF license_expiry_date, license_generation');
select ok(not has_function_privilege('anon', 'public.employees_record_license_version()', 'EXECUTE')
          and not has_function_privilege('authenticated', 'public.employees_record_license_version()', 'EXECUTE')
          and not has_function_privilege('anon', 'public.doc201_license_versions_guard_update()', 'EXECUTE')
          and not has_function_privilege('authenticated', 'public.doc201_license_versions_guard_update()', 'EXECUTE'),
  'S14. the trigger functions are closed to anon / authenticated');
select ok((select prosecdef from pg_proc where oid = 'public.employees_record_license_version()'::regprocedure)
          and (select proconfig::text like '%search_path=public%' from pg_proc where oid = 'public.employees_record_license_version()'::regprocedure),
  'S15. the recorder is SECURITY DEFINER with a pinned search_path');
select throws_ok($$ insert into public.doc201_license_versions (employee_id, license_generation, license_expiry_date, source)
                    values ('d0c23100-0000-4000-9000-000000000001', 'd0c23100-0000-4000-a000-0000000000f0', '2027-01-01', 'bogus') $$,
  '23514', null, 'S16. source CHECK');

-- ---- W. recorder -------------------------------------------------------------------------------------------------------
-- (a) a direct date edit records the minted token with the new date
select is(pg_temp.rows_of(1), 0::bigint, 'W1. a licence-less employee has no ledger row');
update public.employees set license_expiry_date = '2026-01-01' where id = pg_temp.eid(1);
create temp table w1 as select pg_temp.lgen(1) as t1;
select ok((select t1 from w1) is not null and pg_temp.rows_of(1) = 1 and pg_temp.dt(1, (select t1 from w1)) = '2026-01-01'::date,
  'W2. a direct date edit records the minted token with the new date');
select is((select source from public.doc201_license_versions where employee_id = pg_temp.eid(1)), 'write', 'W3. ... source write');
select is(pg_temp.cf(1, (select t1 from w1)), false, 'W4. ... not conflicted');
update public.employees set license_expiry_date = '2027-01-01' where id = pg_temp.eid(1);
create temp table w2 as select pg_temp.lgen(1) as t2;
select ok((select t2 from w2) <> (select t1 from w1) and pg_temp.rows_of(1) = 2 and pg_temp.dt(1, (select t2 from w2)) = '2027-01-01'::date
          and pg_temp.dt(1, (select t1 from w1)) = '2026-01-01'::date,
  'W5. a second edit adds the new token with the new date and leaves the first row alone');
-- (d) nothing changed -> nothing recorded
update public.employees set license_expiry_date = '2027-01-01' where id = pg_temp.eid(1);
update public.employees set license_expiry_date = license_expiry_date, license_generation = license_generation where id = pg_temp.eid(1);
update public.employees set first_name = 'pgtap-renamed' where id = pg_temp.eid(1);
select ok(pg_temp.rows_of(1) = 2 and pg_temp.lgen(1) = (select t2 from w2), 'W6. an unchanged date + token, and an unrelated column edit, record nothing new');
-- (c) clearing the licence records nothing
update public.employees set license_expiry_date = null where id = pg_temp.eid(1);
select ok(pg_temp.lgen(1) is null and pg_temp.rows_of(1) = 2, 'W7. clearing the date (token -> NULL) records nothing');
-- ... and re-dating after a clear mints a fresh token and records it
update public.employees set license_expiry_date = '2028-01-01' where id = pg_temp.eid(1);
select ok(pg_temp.lgen(1) is not null and pg_temp.rows_of(1) = 3 and pg_temp.dt(1, pg_temp.lgen(1)) = '2028-01-01'::date,
  'W8. re-dating after a clear mints and records a fresh token');
-- INSERT with a licence: the BEFORE trigger minted the token and the AFTER trigger sees it
insert into public.employees (id, employee_type, status, detachment_id, first_name, last_name, license_expiry_date)
values (pg_temp.eid(10), 'guard', 'on_duty', 'd0c23100-0000-4000-8000-000000000001', 'pgtap', 'lv-10', '2029-03-03');
select ok(pg_temp.lgen(10) is not null and pg_temp.rows_of(10) = 1 and pg_temp.dt(10, pg_temp.lgen(10)) = '2029-03-03'::date,
  'W9. an INSERT with a licence records the token minted for it');
-- INSERT with an explicit token
insert into public.employees (id, employee_type, status, detachment_id, first_name, last_name, license_expiry_date, license_generation)
values (pg_temp.eid(11), 'guard', 'on_duty', 'd0c23100-0000-4000-8000-000000000001', 'pgtap', 'lv-11', '2029-04-04', pg_temp.g(11));
select ok(pg_temp.lgen(11) = pg_temp.g(11) and pg_temp.dt(11, pg_temp.g(11)) = '2029-04-04'::date, 'W10. an INSERT with an explicit token records that token');
-- INSERT without a licence
insert into public.employees (id, employee_type, status, detachment_id, first_name, last_name)
values (pg_temp.eid(12), 'guard', 'on_duty', 'd0c23100-0000-4000-8000-000000000001', 'pgtap', 'lv-12');
select is(pg_temp.rows_of(12), 0::bigint, 'W11. an INSERT without a licence records nothing');
-- (b) doc201_apply_renewal writes its explicit token with its date
update public.employees set license_expiry_date = '2026-06-01' where id = pg_temp.eid(3);
insert into public.employee_document_records (employee_id, document_type_id, expiry_date, issue_date)
values (pg_temp.eid(3), pg_temp.tl(), '2026-06-01', '2026-01-01');
create temp table w3 as select pg_temp.lgen(3) as before_t;
select public.doc201_apply_renewal(pg_temp.ren(3, pg_temp.tl(), '2031-01-01', '2026-06-01'));
select ok(pg_temp.lgen(3) <> (select before_t from w3) and pg_temp.rows_of(3) = 2 and pg_temp.dt(3, pg_temp.lgen(3)) = '2031-01-01'::date
          and pg_temp.dt(3, (select before_t from w3)) = '2026-06-01'::date,
  'W12. doc201_apply_renewal records its explicit token with the approved date');
select is((select source from public.doc201_license_versions where employee_id = pg_temp.eid(3) and license_generation = pg_temp.lgen(3)), 'write', 'W13. ... source write');
select is(pg_temp.cf(3, pg_temp.lgen(3)), false, 'W14. ... not conflicted');
-- the Security License scan stamp the writer set is the recorded token (the mapping the ledger exists for)
select is((select file_license_generation from public.employee_document_records where employee_id = pg_temp.eid(3) and document_type_id = pg_temp.tl()), pg_temp.lgen(3),
  'W15. the record''s file_license_generation is a recorded token');

-- ---- C. conflict -------------------------------------------------------------------------------------------------------
update public.employees set license_expiry_date = '2026-01-01' where id = pg_temp.eid(4);
create temp table c1 as select pg_temp.lgen(4) as t1;
update public.employees set license_expiry_date = '2027-01-01' where id = pg_temp.eid(4);
select is(pg_temp.cf(4, (select t1 from c1)), false, 'C1. before any re-use the first token is not conflicted');
-- a writer puts the OLD token back with a DIFFERENT date
update public.employees set license_generation = (select t1 from c1), license_expiry_date = '2028-01-01' where id = pg_temp.eid(4);
select ok(pg_temp.lgen(4) = (select t1 from c1) and pg_temp.cf(4, (select t1 from c1)) = true, 'C2. an explicit re-write of a recorded token with another date flags conflicted');
select is(pg_temp.dt(4, (select t1 from c1)), '2026-01-01'::date, 'C3. ... the first recorded date is kept');
select is(pg_temp.rows_of(4), 2::bigint, 'C4. ... and no new row appears');
-- the same token again with the SAME date as first recorded: still conflicted (never un-flagged)
update public.employees set license_expiry_date = '2030-01-01' where id = pg_temp.eid(4);
update public.employees set license_generation = (select t1 from c1), license_expiry_date = '2026-01-01' where id = pg_temp.eid(4);
select is(pg_temp.cf(4, (select t1 from c1)), true, 'C5. a flagged token stays flagged');
-- same date: not conflicted
update public.employees set license_expiry_date = '2026-01-01' where id = pg_temp.eid(5);
create temp table c2 as select pg_temp.lgen(5) as t1;
update public.employees set license_expiry_date = '2027-01-01' where id = pg_temp.eid(5);
update public.employees set license_generation = (select t1 from c2), license_expiry_date = '2026-01-01' where id = pg_temp.eid(5);
select ok(pg_temp.lgen(5) = (select t1 from c2) and pg_temp.cf(5, (select t1 from c2)) = false and pg_temp.rows_of(5) = 2,
  'C6. an explicit re-write of a recorded token with the SAME date leaves conflicted false');

-- ---- G. insert-only guard ----------------------------------------------------------------------------------------------
select throws_ok($$ update public.doc201_license_versions set license_expiry_date = '2099-01-01' where employee_id = 'd0c23100-0000-4000-9000-000000000001' $$,
  'P0001', 'doc201_license_versions is insert-only: only conflicted can change', 'G1. the date cannot change');
select throws_ok($$ update public.doc201_license_versions set license_generation = gen_random_uuid() where employee_id = 'd0c23100-0000-4000-9000-000000000001' $$,
  'P0001', null, 'G2. the token cannot change');
select throws_ok($$ update public.doc201_license_versions set employee_id = 'd0c23100-0000-4000-9000-000000000002' where employee_id = 'd0c23100-0000-4000-9000-000000000001' $$,
  'P0001', null, 'G3. the employee cannot change');
select throws_ok($$ update public.doc201_license_versions set source = 'backfill' where employee_id = 'd0c23100-0000-4000-9000-000000000001' $$,
  'P0001', null, 'G4. the source cannot change');
select throws_ok($$ update public.doc201_license_versions set recorded_at = now() + interval '1 day' where employee_id = 'd0c23100-0000-4000-9000-000000000001' $$,
  'P0001', null, 'G5. recorded_at cannot change');
select throws_ok($$ update public.doc201_license_versions set id = id + 1000000 where employee_id = 'd0c23100-0000-4000-9000-000000000001' $$,
  '428C9', null, 'G6. the id cannot change (GENERATED ALWAYS)');
select throws_ok($$ update public.doc201_license_versions set license_expiry_date = '2099-01-01', conflicted = true where employee_id = 'd0c23100-0000-4000-9000-000000000001' $$,
  'P0001', null, 'G7. conflicted does not excuse another column');
select throws_ok($$ update public.doc201_license_versions set conflicted = false where employee_id = 'd0c23100-0000-4000-9000-000000000004' and conflicted $$,
  'P0001', 'doc201_license_versions.conflicted only moves from false to true', 'G8. conflicted true -> false raises');
select lives_ok($$ update public.doc201_license_versions set conflicted = true where employee_id = 'd0c23100-0000-4000-9000-000000000001' $$,
  'G9. conflicted false -> true is allowed');
select lives_ok($$ update public.doc201_license_versions set conflicted = true where employee_id = 'd0c23100-0000-4000-9000-000000000001' $$,
  'G10. ... and true -> true is a no-op, not an error');
select is((select count(*) from public.doc201_license_versions where employee_id = pg_temp.eid(1) and conflicted), 3::bigint, 'G11. only conflicted changed');
-- the employee delete cascades
select is(pg_temp.rows_of(11), 1::bigint, 'G12. employee 11 has a row ...');
delete from public.employees where id = pg_temp.eid(11);
select is(pg_temp.rows_of(11), 0::bigint, 'G13. ... the employee delete cascades it away');

-- ---- R. RLS under real roles -------------------------------------------------------------------------------------------
-- employee 1 (guard 1) has 3 rows, employee 2 (guard 2) gets 1 now
update public.employees set license_expiry_date = '2027-07-07' where id = pg_temp.eid(2);
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"d0c23100-0000-4000-b000-000000000003","role":"authenticated"}', true);
select is((select count(*) from public.doc201_license_versions where employee_id = 'd0c23100-0000-4000-9000-000000000001'), 3::bigint, 'R1a. guard 1 reads their own rows');
select is((select count(*) from public.doc201_license_versions where employee_id = 'd0c23100-0000-4000-9000-000000000002'), 0::bigint, 'R1b. ... not guard 2''s');
select is((select count(*) from public.doc201_license_versions where employee_id not in ('d0c23100-0000-4000-9000-000000000001')), 0::bigint, 'R1c. ... and nobody else''s');
select throws_ok($$ insert into public.doc201_license_versions (employee_id, license_generation, license_expiry_date, source)
                    values ('d0c23100-0000-4000-9000-000000000001', gen_random_uuid(), '2027-01-01', 'write') $$, '42501', null, 'R2a. a session cannot INSERT');
select throws_ok($$ update public.doc201_license_versions set conflicted = true $$, '42501', null, 'R2b. a session cannot UPDATE');
select throws_ok($$ delete from public.doc201_license_versions $$, '42501', null, 'R2c. a session cannot DELETE');
select set_config('request.jwt.claims', '{"sub":"d0c23100-0000-4000-b000-000000000004","role":"authenticated"}', true);
select is((select count(*) from public.doc201_license_versions where employee_id = 'd0c23100-0000-4000-9000-000000000001'), 0::bigint, 'R3a. guard 2 cannot read guard 1''s rows');
select is((select count(*) from public.doc201_license_versions where employee_id = 'd0c23100-0000-4000-9000-000000000002'), 1::bigint, 'R3b. ... reads their own');
select set_config('request.jwt.claims', '{"sub":"d0c23100-0000-4000-b000-000000000005","role":"authenticated"}', true);
select is((select count(*) from public.doc201_license_versions), 0::bigint, 'R4. a plain sa (no supervisor / admin tier, no linked employee) reads nothing');
select set_config('request.jwt.claims', '{"sub":"d0c23100-0000-4000-b000-000000000002","role":"authenticated"}', true);
select cmp_ok((select count(*) from public.doc201_license_versions where employee_id in ('d0c23100-0000-4000-9000-000000000001', 'd0c23100-0000-4000-9000-000000000002')), '=', 4::bigint, 'R5. a supervisor of D1 reads the rows of D1''s guards');
select set_config('request.jwt.claims', '{"sub":"d0c23100-0000-4000-b000-000000000001","role":"authenticated"}', true);
select cmp_ok((select count(*) from public.doc201_license_versions where employee_id in ('d0c23100-0000-4000-9000-000000000001', 'd0c23100-0000-4000-9000-000000000002')), '=', 4::bigint, 'R6. an admin-tier user reads every guard''s rows');
-- a session editing the licence still gets it recorded (the recorder is SECURITY DEFINER; the session holds no ledger write grant)
select lives_ok($$ update public.employees set license_expiry_date = '2027-08-08' where id = 'd0c23100-0000-4000-9000-000000000002' $$,
  'R7a. a session''s licence edit succeeds (the DEFINER recorder writes the ledger)');
reset role;
select is(pg_temp.rows_of(2), 2::bigint, 'R7b. ... and the ledger row was written');
set local role service_role;
select cmp_ok((select count(*) from public.doc201_license_versions), '>=', 4::bigint, 'R8. the service role reads the ledger');
reset role;
set local role anon;
select throws_ok($$ select count(*) from public.doc201_license_versions $$, '42501', null, 'R9. anon cannot read the ledger');
reset role;

-- ---- B. backfill (the migration's INSERT ... SELECT, re-run) -------------------------------------------------------------
-- employee 6: a licence whose ledger row is lost; employee 7: licence-less; employee 8: a row already recorded as 'write'
update public.employees set license_expiry_date = '2026-09-09' where id in (pg_temp.eid(6), pg_temp.eid(8));
delete from public.doc201_license_versions where employee_id = pg_temp.eid(6);
create function pg_temp.backfill() returns void language sql as $$
  INSERT INTO public.doc201_license_versions (employee_id, license_generation, license_expiry_date, source)
  SELECT e.id, e.license_generation, e.license_expiry_date, 'backfill'
    FROM public.employees e
   WHERE e.license_generation IS NOT NULL
  ON CONFLICT (employee_id, license_generation) DO NOTHING
$$;
create temp table b0 as select count(*) as n from public.doc201_license_versions;
select pg_temp.backfill();
select ok(pg_temp.rows_of(6) = 1 and pg_temp.dt(6, pg_temp.lgen(6)) = '2026-09-09'::date
          and (select source from public.doc201_license_versions where employee_id = pg_temp.eid(6)) = 'backfill',
  'B1. the backfill restores the current token with the current date, source backfill');
select is(pg_temp.rows_of(7), 0::bigint, 'B2. a licence-less employee gets no row');
select is((select source from public.doc201_license_versions where employee_id = pg_temp.eid(8)), 'write', 'B3. an existing row is not overwritten (still source write)');
select is((select count(*) from public.employees where license_generation is not null and id not in (select employee_id from public.doc201_license_versions)), 0::bigint,
  'B4. afterwards every employee with a token has a ledger row');
create temp table b1 as select count(*) as n from public.doc201_license_versions;
select pg_temp.backfill();
select is((select count(*) from public.doc201_license_versions), (select n from b1), 'B5. a second run adds nothing');
select cmp_ok((select n from b1), '>', (select n from b0), 'B6. the first run added rows');
-- a conflicted row is untouched by the backfill
select is(pg_temp.cf(4, (select t1 from c1)), true, 'B7. the backfill leaves a conflicted flag alone');

-- ======================================================================================================================================
-- P. licence scan PROOFS (doc201_license_scan_proofs, R2-B1 / R2-B2): explicit evidence written only by the three validated writers.
-- ======================================================================================================================================
create function pg_temp.pcount(rec uuid) returns bigint language sql stable as
  $$ select count(*) from public.doc201_license_scan_proofs where record_id = rec $$;
create function pg_temp.rid(n int) returns uuid language sql stable as
  $$ select id from public.employee_document_records where employee_id = pg_temp.eid(n) and document_type_id = pg_temp.tl() $$;
create function pg_temp.mk(n int, expiry date) returns void language sql as $$
  update public.employees set license_expiry_date = expiry where id = pg_temp.eid(n);
  insert into public.employee_document_records (employee_id, document_type_id, expiry_date, issue_date)
  values (pg_temp.eid(n), pg_temp.tl(), expiry, '2026-01-01')
$$;
-- a hand save of the Security License record through doc201_manual_record_write (update); filej null = no file key (remarks-only save)
create function pg_temp.mrw(n int, prev_expiry date, new_expiry date, filej jsonb, prevlic jsonb) returns jsonb language sql as $$
  select public.doc201_manual_record_write(
    jsonb_build_object('op', 'update', 'doc201_type_ids', '[]'::jsonb, 'employee_id', pg_temp.eid(n), 'id', pg_temp.rid(n), 'reset_reminders', false,
      'prev', jsonb_build_object('employee_id', pg_temp.eid(n), 'document_type_id', pg_temp.tl(), 'expiry_date', prev_expiry),
      'row', jsonb_build_object('document_type_id', pg_temp.tl(), 'document_number', 'N-2', 'issue_date', '2026-01-01', 'expiry_date', new_expiry,
                                'remarks', 'edited', 'updated_by', pg_temp.usr()) || coalesce(filej, '{}'::jsonb))
    || case when prevlic is not null then jsonb_build_object('prev_license', prevlic) else '{}'::jsonb end)
$$;
create function pg_temp.fj(path text) returns jsonb language sql as
  $$ select jsonb_build_object('file_path', path, 'file_name', 'x', 'file_size', 1, 'mime_type', 'image/png') $$;
create function pg_temp.sow(n int, expected uuid, path text) returns jsonb language sql as $$
  select public.doc201_license_scan_only_write(pg_temp.rid(n), pg_temp.eid(n), pg_temp.tl(), expected, path, 'f', 1, 'application/pdf', pg_temp.usr())
$$;

insert into public.employees (id, employee_type, status, detachment_id, first_name, last_name)
select pg_temp.eid(n), 'guard', 'on_duty', 'd0c23100-0000-4000-8000-000000000001', 'pgtap', 'lv-' || n
  from unnest(array[21, 22, 24, 25, 27, 31, 32, 33]) n;

-- ---- P1. structure ---------------------------------------------------------------------------------------------------------
select is((select relrowsecurity from pg_class where oid = 'public.doc201_license_scan_proofs'::regclass), true, 'P1. RLS is on');
select is((select count(*) from pg_policies where schemaname = 'public' and tablename = 'doc201_license_scan_proofs'), 1::bigint, 'P2. exactly one policy ...');
select is((select cmd from pg_policies where schemaname = 'public' and tablename = 'doc201_license_scan_proofs'), 'SELECT', 'P3. ... the SELECT policy');
select ok(replace((select qual from pg_policies where schemaname = 'public' and tablename = 'doc201_license_scan_proofs'), 'doc201_license_scan_proofs', 'T')
        = replace((select qual from pg_policies where schemaname = 'public' and tablename = 'doc201_scan_history' and policyname = 'doc201_scan_history_read'), 'doc201_scan_history', 'T'),
  'P4. its predicate is the scan history''s, table name aside');
select ok((select qual from pg_policies where schemaname = 'public' and tablename = 'doc201_license_scan_proofs') like '%is_admin_tier%'
          and (select qual from pg_policies where schemaname = 'public' and tablename = 'doc201_license_scan_proofs') not like '%''admin''%',
  'P5. gated on is_admin_tier, not the literal admin array');
select is((select string_agg(privilege_type, ',' order by privilege_type) from information_schema.role_table_grants
            where table_schema = 'public' and table_name = 'doc201_license_scan_proofs' and grantee = 'authenticated'), 'SELECT', 'P6. authenticated holds SELECT only');
select is((select count(*) from information_schema.role_table_grants where table_schema = 'public' and table_name = 'doc201_license_scan_proofs' and grantee in ('anon', 'PUBLIC')),
  0::bigint, 'P7. anon / PUBLIC hold nothing');
select ok(has_table_privilege('service_role', 'public.doc201_license_scan_proofs', 'SELECT')
          and not has_table_privilege('service_role', 'public.doc201_license_scan_proofs', 'INSERT')
          and not has_table_privilege('service_role', 'public.doc201_license_scan_proofs', 'UPDATE')
          and not has_table_privilege('service_role', 'public.doc201_license_scan_proofs', 'DELETE')
          and not has_table_privilege('service_role', 'public.doc201_license_scan_proofs', 'TRUNCATE')
          and not has_sequence_privilege('authenticated', 'public.doc201_license_scan_proofs_id_seq', 'USAGE')
          and not has_sequence_privilege('anon', 'public.doc201_license_scan_proofs_id_seq', 'USAGE'),
  'P8. service_role holds SELECT only (R3-F3); sessions hold no identity-sequence privilege');
select is((select count(*) from pg_constraint where conrelid = 'public.doc201_license_scan_proofs'::regclass and contype = 'f'), 0::bigint,
  'P9. no foreign key (the proof outlives the record and the employee, like doc201_scan_history)');
select is((select indexdef from pg_indexes where schemaname = 'public' and indexname = 'doc201_lsp_record_file_gen_key'),
  'CREATE UNIQUE INDEX doc201_lsp_record_file_gen_key ON public.doc201_license_scan_proofs USING btree (record_id, file_path, license_generation)',
  'P10. unique per (record_id, file_path, license_generation)');
select throws_ok($$ insert into public.doc201_license_scan_proofs (record_id, employee_id, file_path, license_generation, license_expiry, writer)
                    values (gen_random_uuid(), gen_random_uuid(), 'x', gen_random_uuid(), '2027-01-01', 'bogus') $$, '23514', null, 'P11. writer CHECK');
select throws_ok($$ insert into public.doc201_license_scan_proofs (record_id, employee_id, file_path, license_generation, license_expiry, writer)
                    values (gen_random_uuid(), gen_random_uuid(), 'x', gen_random_uuid(), '2027-01-01', 'backfill') $$, '23514', null,
  'P11b. the removed backfill writer value is refused by the CHECK (R5-F1)');
select ok(not has_function_privilege('anon', 'public.doc201_record_license_scan_proof(uuid,text,boolean)', 'EXECUTE')
          and not has_function_privilege('authenticated', 'public.doc201_record_license_scan_proof(uuid,text,boolean)', 'EXECUTE')
          and not has_function_privilege('service_role', 'public.doc201_record_license_scan_proof(uuid,text,boolean)', 'EXECUTE')
          and not exists (select 1 from pg_proc p, aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a
                   where p.oid = 'public.doc201_record_license_scan_proof(uuid,text,boolean)'::regprocedure and a.grantee = 0),
  'P12. the proof helper is closed to PUBLIC, anon, authenticated and service_role');
select ok((select prosecdef from pg_proc where oid = 'public.doc201_record_license_scan_proof(uuid,text,boolean)'::regprocedure)
          and (select proconfig::text like '%search_path=public%' from pg_proc where oid = 'public.doc201_record_license_scan_proof(uuid,text,boolean)'::regprocedure),
  'P13. ... SECURITY DEFINER with a pinned search_path');
select ok((select every(prosrc like '%doc201_record_license_scan_proof(%')
            from pg_proc where oid in ('public.doc201_apply_renewal(jsonb)'::regprocedure, 'public.doc201_manual_record_write(jsonb)'::regprocedure,
                                       'public.doc201_license_scan_only_write(uuid,uuid,uuid,uuid,text,text,int,text,uuid)'::regprocedure)),
  'P14. all three validated writers call the helper');
select is((select array(select unnest(proconfig) order by 1) from pg_proc where oid = 'public.doc201_apply_renewal(jsonb)'::regprocedure),
  array['lock_timeout=10s', 'search_path=public', 'statement_timeout=30s'], 'P15. the redefined writers keep every SET (checked on the renewal writer)');

-- ---- P2. each writer inserts a proof on a valid licence scan write ---------------------------------------------------------------
-- (a) doc201_apply_renewal
select pg_temp.mk(21, '2026-06-01');
select public.doc201_apply_renewal(pg_temp.ren(21, pg_temp.tl(), '2031-01-01', '2026-06-01'));
select ok(pg_temp.pcount(pg_temp.rid(21)) = 1
          and (select (writer, license_expiry, license_generation, file_path, employee_id) = ('apply_renewal', '2031-01-01'::date, pg_temp.lgen(21), 'p/x', pg_temp.eid(21))
                 from public.doc201_license_scan_proofs where record_id = pg_temp.rid(21)),
  'P16. doc201_apply_renewal records the proof: its writer, the approved expiry, the new token, the scan path');
select pg_temp.mk(27, '2026-06-01');
select public.doc201_apply_renewal(pg_temp.ren(27, pg_temp.tl(), '2031-02-02', '2026-06-01') - 'file_path');
select is(pg_temp.pcount(pg_temp.rid(27)), 0::bigint, 'P17. ... a renewal approved WITHOUT a scan proves nothing');
-- (b) doc201_manual_record_write: a file written with no expiry change, then with a licence move, then a remarks-only save
select pg_temp.mk(22, '2026-06-01');
select pg_temp.mrw(22, '2026-06-01', '2026-06-01', pg_temp.fj('p/m22a'), null);
select ok(pg_temp.pcount(pg_temp.rid(22)) = 1
          and (select (writer, license_expiry, license_generation, file_path) = ('manual_record_write', '2026-06-01'::date, pg_temp.lgen(22), 'p/m22a')
                 from public.doc201_license_scan_proofs where record_id = pg_temp.rid(22)),
  'P18. doc201_manual_record_write records the proof for a scan written under the current licence');
create temp table p22 as select pg_temp.lgen(22) as t_before;
select pg_temp.mrw(22, '2026-06-01', '2027-09-09', pg_temp.fj('p/m22b'), '{"expiry_date": "2026-06-01"}'::jsonb);
select ok(pg_temp.pcount(pg_temp.rid(22)) = 2 and pg_temp.lgen(22) <> (select t_before from p22)
          and exists (select 1 from public.doc201_license_scan_proofs where record_id = pg_temp.rid(22) and file_path = 'p/m22b'
                        and license_expiry = '2027-09-09' and license_generation = pg_temp.lgen(22)),
  'P19. ... and for a scan written with a licence move (the minted token, the new expiry)');
select pg_temp.mrw(22, '2027-09-09', '2027-09-09', null, null);
select is(pg_temp.pcount(pg_temp.rid(22)), 2::bigint, 'P20. ... a remarks-only save (no file written) records nothing');
-- (c) doc201_license_scan_only_write
select pg_temp.mk(24, '2027-06-01');
select is(pg_temp.sow(24, pg_temp.lgen(24), 'p/s24') ->> 'status', 'ok', 'P21a. the scan-only write succeeds');
select ok(pg_temp.pcount(pg_temp.rid(24)) = 1
          and (select (writer, license_expiry, license_generation, file_path) = ('license_scan_only_write', '2027-06-01'::date, pg_temp.lgen(24), 'p/s24')
                 from public.doc201_license_scan_proofs where record_id = pg_temp.rid(24)),
  'P21b. doc201_license_scan_only_write records the proof');
select is(pg_temp.sow(24, gen_random_uuid(), 'p/s24-stale') ->> 'status', 'stale', 'P22a. a stale scan-only write ...');
select is(pg_temp.pcount(pg_temp.rid(24)), 1::bigint, 'P22b. ... records nothing');
select pg_temp.sow(24, pg_temp.lgen(24), 'p/s24');
select is(pg_temp.pcount(pg_temp.rid(24)), 1::bigint, 'P23. writing the same scan again adds nothing (idempotent per record, file, token)');
select pg_temp.sow(24, pg_temp.lgen(24), 'p/s24b');
select is(pg_temp.pcount(pg_temp.rid(24)), 2::bigint, 'P24. a second scan under the same licence is its own proof');
-- a record whose expiry lags the licence (the licence moved on employees alone): the scan-only writer compared the token under the employee
-- lock, so its proof names the EMPLOYEE's licence expiry (R3-F1)
select pg_temp.mk(31, '2027-05-01');
update public.employees set license_expiry_date = '2027-06-01' where id = pg_temp.eid(31);
select is(pg_temp.sow(31, pg_temp.lgen(31), 'p/s31') ->> 'status', 'ok', 'P25a. a scan-only write on a record that lags the licence succeeds ...');
select ok(pg_temp.pcount(pg_temp.rid(31)) = 1
          and (select (writer, license_expiry, license_generation, file_path) = ('license_scan_only_write', '2027-06-01'::date, pg_temp.lgen(31), 'p/s31')
                 from public.doc201_license_scan_proofs where record_id = pg_temp.rid(31))
          and (select expiry_date from public.employee_document_records where id = pg_temp.rid(31)) = '2027-05-01',
  'P25b. ... and is proven against the EMPLOYEE''s licence expiry (the record''s expiry still lags)');
select is(pg_temp.sow(31, gen_random_uuid(), 'p/s31-stale') ->> 'status', 'stale', 'P25c. a stale token on the lagging record is still refused ...');
select is(pg_temp.pcount(pg_temp.rid(31)), 1::bigint, 'P25d. ... and proves nothing (token equality is still required)');
-- the sequence of the review: F1 proven for X, the licence moves to Y on employees only, the scan-only upload F2 is proven for Y; F1 keeps its X
select pg_temp.mk(33, '2027-05-01');
select pg_temp.sow(33, pg_temp.lgen(33), 'lag/f1');
update public.employees set license_expiry_date = '2027-07-01' where id = pg_temp.eid(33);
select pg_temp.sow(33, pg_temp.lgen(33), 'lag/f2');
select is((select jsonb_object_agg(file_path, license_expiry) from public.doc201_license_scan_proofs where record_id = pg_temp.rid(33)),
  '{"lag/f1": "2027-05-01", "lag/f2": "2027-07-01"}'::jsonb,
  'P25e. F1 stays proven for X; the later scan-only upload F2 on the lagging record is proven for Y');
-- the helper itself: p_match_record_expiry = true (manual writer, apply_renewal) keeps the record-expiry equality, false does not
select pg_temp.mk(32, '2027-05-01');
update public.employees set license_expiry_date = '2027-06-01' where id = pg_temp.eid(32);
update public.employee_document_records set file_path = 'lag/h32', file_name = 'f', file_license_generation = pg_temp.lgen(32) where id = pg_temp.rid(32);
select public.doc201_record_license_scan_proof(pg_temp.rid(32), 'manual_record_write', true);
select is(pg_temp.pcount(pg_temp.rid(32)), 0::bigint, 'P25f. with the record-expiry check on, a lagging record is not proven');
select public.doc201_record_license_scan_proof(pg_temp.rid(32), 'license_scan_only_write', false);
select ok(pg_temp.pcount(pg_temp.rid(32)) = 1
          and (select license_expiry from public.doc201_license_scan_proofs where record_id = pg_temp.rid(32)) = '2027-06-01',
  'P25g. ... and with it off, the proof names the employee''s expiry');

-- ---- P3. no token / no proof ---------------------------------------------------------------------------------------------------
insert into public.employees (id, employee_type, status, detachment_id, first_name, last_name)
values (pg_temp.eid(23), 'guard', 'on_duty', 'd0c23100-0000-4000-8000-000000000001', 'pgtap', 'lv-23');
select public.doc201_manual_record_write(jsonb_build_object('op', 'insert', 'doc201_type_ids', '[]'::jsonb, 'employee_id', pg_temp.eid(23),
  'row', jsonb_build_object('document_type_id', pg_temp.tl(), 'document_number', 'N-1', 'issue_date', '2026-01-01', 'expiry_date', '2027-01-01',
                            'created_by', pg_temp.usr(), 'updated_by', pg_temp.usr()) || pg_temp.fj('p/m23')));
select ok(pg_temp.lgen(23) is null and pg_temp.rid(23) is not null
          and (select file_path from public.employee_document_records where id = pg_temp.rid(23)) = 'p/m23'
          and pg_temp.pcount(pg_temp.rid(23)) = 0,
  'P26. doc201_manual_record_write for an employee WITHOUT a token writes the scan and records no proof');

-- ---- P4. the attach path (R2-B2): a direct file_path UPDATE as a session records nothing ---------------------------------------
-- licence G1/2027-01-01 with a proven scan F1; the licence then moves on (G2/2028-01-01) while the record stays at 2027-01-01
select pg_temp.mk(25, '2027-01-01');
create temp table p25 as select pg_temp.lgen(25) as g1;
select pg_temp.sow(25, pg_temp.lgen(25), 'lv/f1');
select is(pg_temp.pcount(pg_temp.rid(25)), 1::bigint, 'P27. the first scan F1 is proven for 2027-01-01');
update public.employees set license_expiry_date = '2028-01-01' where id = pg_temp.eid(25);
select ok(pg_temp.lgen(25) <> (select g1 from p25), 'P28. the licence moved on (a new token)');
-- the real attach path (attachDocumentFile) writes with the service-role client: sessions hold no write policy on employee_document_records
set local role service_role;
select lives_ok($$ update public.employee_document_records set file_path = 'lv/f2', file_name = 'f2'
                    where employee_id = 'd0c23100-0000-4000-9000-000000000019' and document_type_id = (select id from public.document_types where key = 'security_license') $$,
  'P29. a replacement scan is attached with a direct UPDATE of file_path (service-role client, like attachDocumentFile)');
reset role;
select ok((select file_path from public.employee_document_records where id = pg_temp.rid(25)) = 'lv/f2'
          and (select file_license_generation from public.employee_document_records where id = pg_temp.rid(25)) = (select g1 from p25),
  'P30. ... the stamp stays the old token (the "kept stamp" an inference would have trusted)');
select ok(pg_temp.pcount(pg_temp.rid(25)) = 1 and not exists (select 1 from public.doc201_license_scan_proofs where file_path = 'lv/f2'),
  'P31. ... and no proof is recorded for the replacement');

-- ---- P5. the same-transaction raw sequence (R2-B1): stamp with a not-yet-assigned token T, then set the employee to T ------------
insert into public.employees (id, employee_type, status, detachment_id, first_name, last_name)
values (pg_temp.eid(26), 'guard', 'on_duty', 'd0c23100-0000-4000-8000-000000000001', 'pgtap', 'lv-26');
set local role service_role;
select lives_ok($$ insert into public.employee_document_records (id, employee_id, document_type_id, expiry_date, issue_date, file_path, file_name, file_license_generation)
                    values ('d0c23100-0000-4000-c000-00000000001a', 'd0c23100-0000-4000-9000-00000000001a',
                            (select id from public.document_types where key = 'security_license'), '2029-02-02', '2026-01-01', 'lv/raw', 'raw',
                            'd0c23100-0000-4000-a000-0000000000a1') $$,
  'P32. raw access writes a scan stamped with a token no employee holds yet');
select lives_ok($$ update public.employees set license_generation = 'd0c23100-0000-4000-a000-0000000000a1', license_expiry_date = '2029-02-02'
                    where id = 'd0c23100-0000-4000-9000-00000000001a' $$,
  'P33. ... then, in the same transaction, sets the employee to that token and expiry');
reset role;
select ok((select file_license_generation from public.employee_document_records where id = 'd0c23100-0000-4000-c000-00000000001a') = pg_temp.lgen(26)
          and (select expiry_date from public.employee_document_records where id = 'd0c23100-0000-4000-c000-00000000001a') = '2029-02-02'
          and exists (select 1 from public.doc201_license_versions where employee_id = pg_temp.eid(26) and license_generation = pg_temp.lgen(26) and license_expiry_date = '2029-02-02'),
  'P34. stamp, expiry and ledger row all agree now (an inferred proof would be fooled) ...');
select is(pg_temp.pcount('d0c23100-0000-4000-c000-00000000001a'), 0::bigint, 'P35. ... but no proof was recorded');

-- ---- P6. insert-only guard, session writes -------------------------------------------------------------------------------------
select throws_ok($$ update public.doc201_license_scan_proofs set license_expiry = '2099-01-01' $$, 'P0001', 'doc201_license_scan_proofs is insert-only', 'P36. no UPDATE, even for the owner');
select throws_ok($$ delete from public.doc201_license_scan_proofs $$, 'P0001', 'doc201_license_scan_proofs is insert-only', 'P37. no DELETE, even for the owner');
select throws_ok($$ truncate public.doc201_license_scan_proofs $$, 'P0001', 'doc201_license_scan_proofs is insert-only', 'P37b. no TRUNCATE, even for the owner (R3-F3)');
select is((select count(*) from pg_trigger where tgrelid = 'public.doc201_license_scan_proofs'::regclass and not tgisinternal and (tgtype & 32) <> 0), 1::bigint,
  'P37c. exactly one TRUNCATE trigger is installed');
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"d0c23100-0000-4000-b000-000000000001","role":"authenticated"}', true);
select throws_ok($$ insert into public.doc201_license_scan_proofs (record_id, employee_id, file_path, license_generation, license_expiry, writer)
                    values (gen_random_uuid(), gen_random_uuid(), 'x', gen_random_uuid(), '2027-01-01', 'apply_renewal') $$, '42501', null, 'P38. a session (admin tier) cannot INSERT');
select throws_ok($$ update public.doc201_license_scan_proofs set license_expiry = '2099-01-01' $$, '42501', null, 'P39. ... cannot UPDATE');
select throws_ok($$ delete from public.doc201_license_scan_proofs $$, '42501', null, 'P40. ... cannot DELETE');
select throws_ok($$ select public.doc201_record_license_scan_proof(gen_random_uuid(), 'apply_renewal', true) $$, '42501', null, 'P41. ... cannot call the proof helper');
reset role;
set local role anon;
select throws_ok($$ select public.doc201_record_license_scan_proof(gen_random_uuid(), 'apply_renewal', true) $$, '42501', null, 'P42. anon cannot call the proof helper');
select throws_ok($$ select count(*) from public.doc201_license_scan_proofs $$, '42501', null, 'P43. anon cannot read the proofs');
reset role;

-- ---- P7. who can read -----------------------------------------------------------------------------------------------------------
-- (guard 1 = employee 1, guard 2 = employee 2; both get a hand-built row as the privileged connection)
insert into public.doc201_license_scan_proofs (record_id, employee_id, file_path, license_generation, license_expiry, writer) values
  (gen_random_uuid(), pg_temp.eid(1), 'lv/read-1', gen_random_uuid(), '2027-01-01', 'apply_renewal'),
  (gen_random_uuid(), pg_temp.eid(2), 'lv/read-2', gen_random_uuid(), '2027-01-01', 'apply_renewal');
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"d0c23100-0000-4000-b000-000000000003","role":"authenticated"}', true);
select is((select array_agg(file_path order by file_path) from public.doc201_license_scan_proofs), array['lv/read-1'], 'P44. a guard reads only their own proofs');
select set_config('request.jwt.claims', '{"sub":"d0c23100-0000-4000-b000-000000000005","role":"authenticated"}', true);
select is((select count(*) from public.doc201_license_scan_proofs), 0::bigint, 'P45. a plain sa (no supervisor / admin tier, no linked employee) reads nothing');
select set_config('request.jwt.claims', '{"sub":"d0c23100-0000-4000-b000-000000000002","role":"authenticated"}', true);
select cmp_ok((select count(*) from public.doc201_license_scan_proofs where file_path in ('lv/read-1', 'lv/read-2')), '=', 2::bigint, 'P46. a supervisor of D1 reads the proofs of D1''s guards');
select set_config('request.jwt.claims', '{"sub":"d0c23100-0000-4000-b000-000000000001","role":"authenticated"}', true);
select cmp_ok((select count(*) from public.doc201_license_scan_proofs where file_path in ('lv/read-1', 'lv/read-2')), '=', 2::bigint, 'P47. an admin-tier user reads every guard''s proofs');
reset role;

-- ---- P9. service_role reads and cannot write (R3-F3) ------------------------------------------------------------------------------
set local role service_role;
select lives_ok($$ select count(*) from public.doc201_license_scan_proofs $$, 'P54. service_role can read the proofs (the reader uses the admin client)');
select throws_ok($$ insert into public.doc201_license_scan_proofs (record_id, employee_id, file_path, license_generation, license_expiry, writer)
                    values (gen_random_uuid(), gen_random_uuid(), 'x', gen_random_uuid(), '2027-01-01', 'apply_renewal') $$, '42501', null, 'P55. ... but cannot INSERT a proof');
select throws_ok($$ truncate public.doc201_license_scan_proofs $$, '42501', null, 'P56. ... nor TRUNCATE');
reset role;

-- ---- Q. a hand save is proven against the licence the EDITOR saw (#1869 / #1871), through the real RPC ---------------------------
-- p.seen_license_generation: the licence token the dialog opened with (a uuid string, or JSON null = no licence then). Key ABSENT keeps today's
-- call (record expiry must equal the licence); key PRESENT and stale refuses the whole save (doc201_license_changed); key PRESENT and current
-- proves an expiry-preserving save against the EMPLOYEE's expiry (the lagging record). seen: SQL NULL = key absent, 'null'::jsonb = JSON null.
create function pg_temp.mrws(n int, prev_expiry date, new_expiry date, filej jsonb, prevlic jsonb, seen jsonb) returns jsonb language sql as $$
  select public.doc201_manual_record_write(
    jsonb_build_object('op', 'update', 'doc201_type_ids', '[]'::jsonb, 'employee_id', pg_temp.eid(n), 'id', pg_temp.rid(n), 'reset_reminders', false,
      'prev', jsonb_build_object('employee_id', pg_temp.eid(n), 'document_type_id', pg_temp.tl(), 'expiry_date', prev_expiry),
      'row', jsonb_build_object('document_type_id', pg_temp.tl(), 'document_number', 'N-2', 'issue_date', '2026-01-01', 'expiry_date', new_expiry,
                                'remarks', 'edited', 'updated_by', pg_temp.usr()) || coalesce(filej, '{}'::jsonb))
    || case when prevlic is not null then jsonb_build_object('prev_license', prevlic) else '{}'::jsonb end
    || case when seen is not null then jsonb_build_object('seen_license_generation', seen) else '{}'::jsonb end)
$$;
create function pg_temp.mrwi(n int, expiry date, filej jsonb, seen jsonb) returns jsonb language sql as $$
  select public.doc201_manual_record_write(
    jsonb_build_object('op', 'insert', 'doc201_type_ids', '[]'::jsonb, 'employee_id', pg_temp.eid(n), 'reset_reminders', false,
      'row', jsonb_build_object('document_type_id', pg_temp.tl(), 'document_number', 'N-3', 'issue_date', '2026-01-01', 'expiry_date', expiry,
                                'remarks', 'new', 'created_by', pg_temp.usr(), 'updated_by', pg_temp.usr()) || coalesce(filej, '{}'::jsonb))
    || case when seen is not null then jsonb_build_object('seen_license_generation', seen) else '{}'::jsonb end)
$$;
create function pg_temp.snap(n int) returns text language sql stable as $$
  select md5(coalesce((select row_to_json(r)::text from public.employee_document_records r where r.id = pg_temp.rid(n)), 'none')
             || (select count(*)::text from public.employee_document_events e where e.employee_id = pg_temp.eid(n))
             || (select count(*)::text from public.doc201_license_scan_proofs p where p.employee_id = pg_temp.eid(n))) $$;
insert into public.employees (id, employee_type, status, detachment_id, first_name, last_name)
select pg_temp.eid(n), 'guard', 'on_duty', 'd0c23100-0000-4000-8000-000000000001', 'pgtap', 'lv-' || n
  from generate_series(40, 49) n;

-- (a) the lagging record: X -> Y on employees alone, the record still says X
select pg_temp.mk(40, '2026-06-01');
create temp table p40 as select pg_temp.lgen(40) as t_x;
update public.employees set license_expiry_date = '2027-01-01' where id = pg_temp.eid(40);
create temp table p40b as select pg_temp.lgen(40) as t_y;
select pg_temp.mrws(40, '2026-06-01', '2026-06-01', pg_temp.fj('p/s40a'), null, null);
select is(pg_temp.pcount(pg_temp.rid(40)), 0::bigint,
  'P60. key ABSENT (an old client): an expiry-preserving save on a lagging record proves nothing (today''s record-expiry equality)');
create temp table s40 as select pg_temp.snap(40) as s;
select throws_ok(format($f$ select pg_temp.mrws(40, '2026-06-01', '2026-06-01', pg_temp.fj('p/s40b'), null, to_jsonb(%L::uuid)) $f$, (select t_x from p40)),
  'P0001', 'doc201_license_changed', 'P61. seen = the older token (X -> Y before the dialog opened): the save is refused with doc201_license_changed');
select is(pg_temp.snap(40), (select s from s40), 'P62. ... and nothing was written (record, events and proofs unchanged)');
select throws_ok($$ select pg_temp.mrws(40, '2026-06-01', '2026-06-01', pg_temp.fj('p/s40c'), null, 'null'::jsonb) $$,
  'P0001', 'doc201_license_changed', 'P63. seen = JSON null while a licence now exists: refused');
select is(pg_temp.snap(40), (select s from s40), 'P64. ... nothing written');
select pg_temp.mrws(40, '2026-06-01', '2026-06-01', pg_temp.fj('p/s40d'), null, to_jsonb((select t_y from p40b)));
select ok(pg_temp.pcount(pg_temp.rid(40)) = 1
          and (select (writer, license_expiry, license_generation, file_path) = ('manual_record_write', '2027-01-01'::date, (select t_y from p40b), 'p/s40d')
                 from public.doc201_license_scan_proofs where record_id = pg_temp.rid(40)),
  'P65. seen = the current token: the expiry-preserving save is proven against the EMPLOYEE''s expiry (2027-01-01, not the record''s 2026-06-01)');

-- (b) X -> Y -> X: the date is back but the token is new
select pg_temp.mk(41, '2026-06-01');
create temp table p41 as select pg_temp.lgen(41) as t_x;
update public.employees set license_expiry_date = '2027-01-01' where id = pg_temp.eid(41);
update public.employees set license_expiry_date = '2026-06-01' where id = pg_temp.eid(41);
select ok(pg_temp.lgen(41) <> (select t_x from p41) and (select license_expiry_date from public.employees where id = pg_temp.eid(41)) = '2026-06-01', 'P66. X -> Y -> X: the date is X again under a NEW token');
select throws_ok(format($f$ select pg_temp.mrws(41, '2026-06-01', '2026-06-01', pg_temp.fj('p/s41a'), null, to_jsonb(%L::uuid)) $f$, (select t_x from p41)),
  'P0001', 'doc201_license_changed', 'P67. seen = the first X token: refused even though the date matches');
select is(pg_temp.pcount(pg_temp.rid(41)), 0::bigint, 'P68. ... no proof');
select pg_temp.mrws(41, '2026-06-01', '2026-06-01', pg_temp.fj('p/s41b'), null, to_jsonb(pg_temp.lgen(41)));
select is(pg_temp.pcount(pg_temp.rid(41)), 1::bigint, 'P69. seen = the new token: proven');

-- (c) a licence-sync save: its own CAS guards the licence, the seen check is skipped
select pg_temp.mk(42, '2026-06-01');
select pg_temp.mrws(42, '2026-06-01', '2028-01-01', pg_temp.fj('p/s42'), '{"expiry_date": "2026-06-01"}'::jsonb, to_jsonb(pg_temp.lgen(42)));
select ok(pg_temp.pcount(pg_temp.rid(42)) = 1
          and (select (writer, license_expiry, license_generation) = ('manual_record_write', '2028-01-01'::date, pg_temp.lgen(42))
                 from public.doc201_license_scan_proofs where record_id = pg_temp.rid(42)),
  'P70. a licence-sync save with the key: proven as before (the new licence and the token it minted)');
select pg_temp.mk(43, '2026-06-01');
select lives_ok($$ select pg_temp.mrws(43, '2026-06-01', '2028-01-01', pg_temp.fj('p/s43'), '{"expiry_date": "2026-06-01"}'::jsonb, to_jsonb('d0c23100-0000-4000-a000-0000000000c3'::uuid)) $$,
  'P71. ... the seen check is skipped when the licence sync ran (a token that was never the licence does not refuse it)');
select is(pg_temp.pcount(pg_temp.rid(43)), 1::bigint, 'P72. ... and it is proven');

-- (d) a save that sets the record's expiry to Z != the licence, without a sync
select pg_temp.mk(44, '2026-06-01');
select lives_ok(format($f$ select pg_temp.mrws(44, '2026-06-01', '2030-01-01', pg_temp.fj('p/s44'), null, to_jsonb(%L::uuid)) $f$, pg_temp.lgen(44)),
  'P73. a save setting the record expiry to Z (no sync), key current: allowed');
select is(pg_temp.pcount(pg_temp.rid(44)), 0::bigint, 'P74. ... but proves nothing (record expiry Z <> licence)');

-- (e) a non-Security-License record: the key is ignored
insert into public.employee_document_records (employee_id, document_type_id, expiry_date, issue_date)
select pg_temp.eid(45), dt.id, '2026-06-01', '2026-01-01' from public.document_types dt where dt.key <> 'security_license' and dt.requires_expiry order by dt.key limit 1;
select lives_ok($$ select public.doc201_manual_record_write(jsonb_build_object('op', 'update', 'doc201_type_ids', '[]'::jsonb, 'employee_id', pg_temp.eid(45),
    'id', (select id from public.employee_document_records where employee_id = pg_temp.eid(45)), 'reset_reminders', false,
    'prev', jsonb_build_object('employee_id', pg_temp.eid(45), 'document_type_id', (select document_type_id from public.employee_document_records where employee_id = pg_temp.eid(45)), 'expiry_date', '2026-06-01'),
    'row', jsonb_build_object('document_type_id', (select document_type_id from public.employee_document_records where employee_id = pg_temp.eid(45)), 'document_number', 'N', 'issue_date', '2026-01-01',
                              'expiry_date', '2026-06-01', 'remarks', 'x', 'updated_by', pg_temp.usr(), 'file_path', 'p/s45', 'file_name', 'x', 'file_size', 1, 'mime_type', 'image/png'),
    'seen_license_generation', 'd0c23100-0000-4000-a000-0000000000c5')) $$,
  'P75. a non-Security-License save with a bogus key is ignored (no refusal)');
select is((select count(*) from public.doc201_license_scan_proofs where employee_id = pg_temp.eid(45)), 0::bigint, 'P76. ... and proves nothing');

-- (f) an employee with NO licence: seen = JSON null matches (NULL = NULL); a uuid does not
insert into public.employee_document_records (employee_id, document_type_id, expiry_date, issue_date)
values (pg_temp.eid(46), pg_temp.tl(), '2026-06-01', '2026-01-01');
select lives_ok($$ select pg_temp.mrws(46, '2026-06-01', '2026-06-01', pg_temp.fj('p/s46a'), null, 'null'::jsonb) $$,
  'P77. key present with JSON null on an employee with no licence: no refusal');
select is((select count(*) from public.doc201_license_scan_proofs where employee_id = pg_temp.eid(46)), 0::bigint, 'P78. ... and no proof (the helper finds no current token)');
select throws_ok($$ select pg_temp.mrws(46, '2026-06-01', '2026-06-01', pg_temp.fj('p/s46b'), null, to_jsonb('d0c23100-0000-4000-a000-0000000000c6'::uuid)) $$,
  'P0001', 'doc201_license_changed', 'P79. ... a uuid for an employee with no licence is stale: refused');

-- (g) the insert path
select pg_temp.mk(47, '2026-06-01');
delete from public.employee_document_records where employee_id = pg_temp.eid(47);
select pg_temp.mrwi(47, '2026-06-01', pg_temp.fj('p/s47'), to_jsonb(pg_temp.lgen(47)));
select ok(pg_temp.pcount(pg_temp.rid(47)) = 1 and (select license_expiry from public.doc201_license_scan_proofs where record_id = pg_temp.rid(47)) = '2026-06-01',
  'P80. insert path, key = the current token: the new record is proven');
select pg_temp.mk(48, '2026-06-01');
delete from public.employee_document_records where employee_id = pg_temp.eid(48);
select throws_ok($$ select pg_temp.mrwi(48, '2026-06-01', pg_temp.fj('p/s48'), to_jsonb('d0c23100-0000-4000-a000-0000000000c8'::uuid)) $$,
  'P0001', 'doc201_license_changed', 'P81. insert path, stale key: refused');
select is((select count(*) from public.employee_document_records where employee_id = pg_temp.eid(48)), 0::bigint, 'P82. ... and the record was not inserted');
select pg_temp.mrwi(49, '2026-06-01', pg_temp.fj('p/s49'), null);
select is((select count(*) from public.doc201_license_scan_proofs where employee_id = pg_temp.eid(49)), 0::bigint, 'P83. insert path, key absent, employee without a licence: no proof (today''s behaviour)');

select * from finish();
rollback;
