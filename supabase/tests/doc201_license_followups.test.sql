-- Proof for migration 20261107140000_doc201_license_followups.sql (licence follow-ups after #1670).
-- Run by `supabase test db`; everything rolls back, synthetic fixtures only (.invalid address, fixed UUIDs).
--
-- Under test:
--   R  doc201_apply_renewal: the licence CAS (p.prev_license), key absent = old behaviour, non-LESC ignores it.
--   W  doc201_manual_license_write: the new CAS-only licence writer (validation order, source_record, no-op before CAS, events).
--   C  doc201_expired_counts_asof / doc201_expired_backlog_by_detachment: the LESC history arm (NULL validity = the old bodies).
--   V  v_expiring_document_records: license_expiry_date appended last, invoker, grants.
-- Employees are numbered: pg_temp.eid(n). TL = the seeded Security License type (document_types.key = security_license).
-- The cross-session orderings are proved by scripts/sql-arms/20261107140000-license-followups-race.mjs.
begin;
create extension if not exists pgtap with schema extensions;
select plan(201);

-- ---- fixtures, created as the privileged connection ------------------------------------------------------------------
insert into auth.users (id, email, aud, role) values
  ('d0c20800-0000-4000-b000-000000000001', 'pgtap-dlf-admin@pgtap.invalid', 'authenticated', 'authenticated');
insert into public.clients (id, name) values ('d0c20800-0000-4000-8000-0000000000d1', 'pgTAP DLF Client');
insert into public.detachments (id, name, area, city, client_id, start_date) values
  ('d0c20800-0000-4000-8000-000000000001', 'pgTAP DLF D1', 'NCR', 'Pgtap City', 'd0c20800-0000-4000-8000-0000000000d1', '2025-01-01');
insert into public.doc201_import_batches (id, status) values
  ('d0c20800-0000-4000-a000-00000000000a', 'committed');

create function pg_temp.eid(n int) returns uuid language sql immutable as
  $$ select ('d0c20800-0000-4000-9000-' || lpad(to_hex(n), 12, '0'))::uuid $$;
create function pg_temp.tl() returns uuid language sql stable as $$ select id from public.document_types where key = 'security_license' $$;
create function pg_temp.td() returns uuid language sql stable as $$ select id from public.document_types where key = 'drug_test' $$;
create function pg_temp.usr() returns uuid language sql immutable as $$ select 'd0c20800-0000-4000-b000-000000000001'::uuid $$;

insert into public.employees (id, employee_type, status, detachment_id, first_name, last_name)
select pg_temp.eid(n), 'guard', 'on_duty', 'd0c20800-0000-4000-8000-000000000001'::uuid, 'pgtap', 'dlf-' || n
  from generate_series(1, 60) n;

create function pg_temp.lic(emp int) returns date language sql as $$ select license_expiry_date from public.employees where id = pg_temp.eid(emp) $$;
create function pg_temp.setlic(emp int, d date) returns void language sql as $$ update public.employees set license_expiry_date = d where id = pg_temp.eid(emp) $$;
create function pg_temp.evn(emp int, typ uuid) returns bigint language sql as
  $$ select count(*) from public.employee_document_events where employee_id = pg_temp.eid(emp) and document_type_id = typ $$;
-- the licence-type history, oldest first: 'kind:old>new'
create function pg_temp.hist(emp int) returns text language sql as $$
  select coalesce(string_agg(e.kind || ':' || coalesce(e.old_expiry::text, '-') || '>' || coalesce(e.new_expiry::text, '-'), ' ' order by e.created_at, e.id), '')
    from public.employee_document_events e where e.employee_id = pg_temp.eid(emp) and e.document_type_id = pg_temp.tl() $$;
create function pg_temp.mkrec(emp int, typ uuid, d date, num text default 'OLD') returns uuid language sql as
  $$ insert into public.employee_document_records (employee_id, document_type_id, document_number, expiry_date)
     values (pg_temp.eid(emp), typ, num, d) returning id $$;
create function pg_temp.rid(emp int, typ uuid) returns uuid language sql as
  $$ select id from public.employee_document_records where employee_id = pg_temp.eid(emp) and document_type_id = typ $$;
create function pg_temp.rexp(emp int, typ uuid) returns text language sql as
  $$ select coalesce((select coalesce(expiry_date::text, 'null') || '/' || coalesce(document_number, 'null')
                        from public.employee_document_records where employee_id = pg_temp.eid(emp) and document_type_id = typ), 'none') $$;
-- the submission as the app leaves it when it applies: claimed (approved, this attempt's claim_id); doc201_apply_renewal requires and consumes it (20270108100500)
create function pg_temp.clm(emp int, typ uuid, expiry date) returns jsonb language sql as $$
  insert into public.doc201_renewal_submissions (employee_id, document_type_id, proposed_expiry, file_path, submitted_by, status, approved_expiry, decided_by, claim_id)
  values (pg_temp.eid(emp), typ, '2030-01-01', 'pgtap-dlf/' || gen_random_uuid(), pg_temp.usr(), 'approved', expiry, pg_temp.usr(), gen_random_uuid())
  returning jsonb_build_object('submission_id', id, 'claim_id', claim_id, 'claim_expiry', approved_expiry) $$;

-- ---- R. payload builder for the renewal approval -------------------------------------------------------------------------
-- prevlic: SQL NULL = the key is ABSENT; pass jsonb 'null'::jsonb / '"x"' / an object explicitly otherwise.
create function pg_temp.ren(emp int, typ uuid, expiry date, old date, is_lesc boolean, prevlic jsonb default null) returns jsonb language sql as $$
  select jsonb_build_object('employee_id', pg_temp.eid(emp), 'document_type_id', typ,
    'expiry_date', expiry, 'document_number', 'N-R', 'file_path', 'p/x', 'file_name', 'x', 'file_size', 1, 'mime_type', 'image/png',
    'reminded_thresholds', '[]'::jsonb, 'updated_by', pg_temp.usr(), 'is_lesc', is_lesc, 'event_kind', 'renewed',
    'old_expiry', old, 'new_expiry', expiry)
    || case when prevlic is not null then jsonb_build_object('prev_license', prevlic) else '{}'::jsonb end
    || pg_temp.clm(emp, typ, expiry)
$$;
create function pg_temp.pl(d date) returns jsonb language sql immutable as $$ select jsonb_build_object('expiry_date', d) $$;
create function pg_temp.cas(emp int, p jsonb) returns text language sql as
  $$ select format('select public.doc201_apply_renewal(%L::jsonb)', p) $$;

-- ---- 1. grants + definition: the renewal writer ------------------------------------------------------------------------
select ok(not has_function_privilege('anon', 'public.doc201_apply_renewal(jsonb)', 'EXECUTE')
          and not has_function_privilege('authenticated', 'public.doc201_apply_renewal(jsonb)', 'EXECUTE')
          and has_function_privilege('service_role', 'public.doc201_apply_renewal(jsonb)', 'EXECUTE'),
  '1a. renewal: service_role only (anon and authenticated denied)');
select ok(not exists (select 1 from pg_proc p, aclexplode(p.proacl) a where p.oid = 'public.doc201_apply_renewal(jsonb)'::regprocedure and a.grantee = 0),
  '1b. renewal: PUBLIC has no EXECUTE');
select ok((select prosecdef and provolatile = 'v' from pg_proc where oid = 'public.doc201_apply_renewal(jsonb)'::regprocedure),
  '1c. renewal: SECURITY DEFINER, VOLATILE');
select is((select array(select unnest(proconfig) order by 1) from pg_proc where oid = 'public.doc201_apply_renewal(jsonb)'::regprocedure),
  array['lock_timeout=10s', 'search_path=public', 'statement_timeout=30s'], '1d. renewal: search_path / lock_timeout / statement_timeout pinned');
select ok((select prosrc like '%-- BEGIN doc201-renewal-license-cas%' and prosrc like '%doc201_license_changed%'
             from pg_proc where oid = 'public.doc201_apply_renewal(jsonb)'::regprocedure),
  '1e. renewal: the live body carries the licence CAS block');
select ok((select obj_description('public.doc201_apply_renewal(jsonb)'::regprocedure, 'pg_proc') like '%Licence CAS (20261107140000)%'),
  '1f. renewal: the function comment describes the CAS');

-- ---- 2. renewal CAS ----------------------------------------------------------------------------------------------------
-- e1: key ABSENT = exactly the old behaviour: the licence is overwritten whatever it held, the renewed event keeps the caller's old.
select pg_temp.setlic(1, '2026-01-01');
select lives_ok(format($f$ select public.doc201_apply_renewal(%L::jsonb) $f$, pg_temp.ren(1, pg_temp.tl(), '2031-06-01', '2025-01-01', true)),
  '2a. is_lesc, prev_license ABSENT: the approval succeeds (old app)');
select ok(pg_temp.lic(1) = '2031-06-01' and pg_temp.rexp(1, pg_temp.tl()) = '2031-06-01/N-R' and pg_temp.hist(1) = 'renewed:2025-01-01>2031-06-01',
  '2b. ...licence and record written, the event keeps the caller''s old_expiry (nothing compared)');
-- e2: prev_license matches
select pg_temp.setlic(2, '2026-01-01');
select pg_temp.mkrec(2, pg_temp.tl(), '2026-01-01');
select lives_ok(format($f$ select public.doc201_apply_renewal(%L::jsonb) $f$, pg_temp.ren(2, pg_temp.tl(), '2031-06-01', '2026-01-01', true, pg_temp.pl('2026-01-01'))),
  '2c. is_lesc, prev_license matching the licence: the approval succeeds');
select ok(pg_temp.lic(2) = '2031-06-01' and pg_temp.rexp(2, pg_temp.tl()) = '2031-06-01/N-R' and pg_temp.hist(2) = 'renewed:2026-01-01>2031-06-01',
  '2d. ...licence, record and the one event written');
-- e3: mismatch => raises, record / event / licence untouched
select pg_temp.setlic(3, '2026-09-09');
select pg_temp.mkrec(3, pg_temp.tl(), '2026-01-01');
select throws_ok(format($f$ select public.doc201_apply_renewal(%L::jsonb) $f$, pg_temp.ren(3, pg_temp.tl(), '2031-06-01', '2026-01-01', true, pg_temp.pl('2026-01-01'))),
  'P0001', 'doc201_license_changed', '2e. is_lesc, licence moved since the read: RAISES doc201_license_changed (P0001)');
select ok(pg_temp.lic(3) = '2026-09-09' and pg_temp.rexp(3, pg_temp.tl()) = '2026-01-01/OLD' and pg_temp.hist(3) = '',
  '2f. ...licence, record and history untouched (the upsert and the event rolled back)');
-- e4: mismatch with no record yet => the INSERT is rolled back too
select pg_temp.setlic(4, '2026-09-09');
select throws_ok(format($f$ select public.doc201_apply_renewal(%L::jsonb) $f$, pg_temp.ren(4, pg_temp.tl(), '2031-06-01', null, true, pg_temp.pl(null))),
  'P0001', 'doc201_license_changed', '2g. JSON-null baseline against a non-NULL licence: raises');
select ok(pg_temp.rexp(4, pg_temp.tl()) = 'none' and pg_temp.lic(4) = '2026-09-09' and pg_temp.hist(4) = '',
  '2h. ...no record was created');
-- e5: JSON null baseline vs NULL licence => writes (a NULL licence on file is a real baseline)
select lives_ok(format($f$ select public.doc201_apply_renewal(%L::jsonb) $f$, pg_temp.ren(5, pg_temp.tl(), '2031-06-01', null, true, pg_temp.pl(null))),
  '2i. JSON-null baseline against a NULL licence: succeeds');
select ok(pg_temp.lic(5) = '2031-06-01' and pg_temp.hist(5) = 'renewed:->2031-06-01', '2j. ...licence written, event old NULL');
-- e6: a non-NULL baseline against a NULL licence raises
select throws_ok(format($f$ select public.doc201_apply_renewal(%L::jsonb) $f$, pg_temp.ren(6, pg_temp.tl(), '2031-06-01', '2026-01-01', true, pg_temp.pl('2026-01-01'))),
  'P0001', 'doc201_license_changed', '2k. a dated baseline against a NULL licence: raises');
-- e7: non-LESC ignores the key (even a mismatching one) and never touches the licence
select pg_temp.setlic(7, '2026-09-09');
select lives_ok(format($f$ select public.doc201_apply_renewal(%L::jsonb) $f$, pg_temp.ren(7, pg_temp.td(), '2031-06-01', '2026-01-01', false, pg_temp.pl('2020-02-02'))),
  '2l. non-LESC with a mismatching prev_license: ignored, the approval succeeds');
select ok(pg_temp.lic(7) = '2026-09-09' and pg_temp.rexp(7, pg_temp.td()) = '2031-06-01/N-R' and pg_temp.evn(7, pg_temp.td()) = 1,
  '2m. ...the licence is untouched, the drug_test record and its event written');
-- e8: is_lesc with a prev_license that is not an object behaves as the key absent (the old behaviour)
select pg_temp.setlic(8, '2026-09-09');
select lives_ok(format($f$ select public.doc201_apply_renewal(%L::jsonb) $f$, pg_temp.ren(8, pg_temp.tl(), '2031-06-01', '2026-01-01', true, '"x"'::jsonb)),
  '2n. is_lesc with a string prev_license: no check (the old behaviour)');
select is(pg_temp.lic(8), '2031-06-01'::date, '2o. ...and the licence is overwritten as before');
-- e9: the CAS is on the licence, not the record: a record that holds another date does not matter
select pg_temp.setlic(9, '2026-01-01');
select pg_temp.mkrec(9, pg_temp.tl(), '2029-09-09');
select lives_ok(format($f$ select public.doc201_apply_renewal(%L::jsonb) $f$, pg_temp.ren(9, pg_temp.tl(), '2031-06-01', '2026-01-01', true, pg_temp.pl('2026-01-01'))),
  '2p. the baseline is the licence read: a differing record date does not affect the CAS');

-- ---- 3. grants + definition: the licence writer -------------------------------------------------------------------------
select ok(not has_function_privilege('anon', 'public.doc201_manual_license_write(jsonb)', 'EXECUTE'), '3a. anon cannot execute the writer');
select ok(not has_function_privilege('authenticated', 'public.doc201_manual_license_write(jsonb)', 'EXECUTE'), '3b. authenticated cannot execute the writer');
select ok(has_function_privilege('service_role', 'public.doc201_manual_license_write(jsonb)', 'EXECUTE'), '3c. service_role can execute the writer');
select ok(not exists (select 1 from pg_proc p, aclexplode(p.proacl) a where p.oid = 'public.doc201_manual_license_write(jsonb)'::regprocedure and a.grantee = 0),
  '3d. PUBLIC has no EXECUTE');
select ok((select prosecdef and provolatile = 'v' and prorettype = 'jsonb'::regtype from pg_proc where oid = 'public.doc201_manual_license_write(jsonb)'::regprocedure),
  '3e. SECURITY DEFINER, VOLATILE, returns jsonb');
select is((select array(select unnest(proconfig) order by 1) from pg_proc where oid = 'public.doc201_manual_license_write(jsonb)'::regprocedure),
  array['lock_timeout=10s', 'search_path=public', 'statement_timeout=30s'], '3f. search_path / lock_timeout / statement_timeout pinned');
select ok((select obj_description('public.doc201_manual_license_write(jsonb)'::regprocedure, 'pg_proc') like '%doc201_license_changed%'),
  '3g. the function comment describes the CAS');
set local role anon;
select throws_ok($$ select public.doc201_manual_license_write('{}'::jsonb) $$, '42501', null, '3h. anon is refused at the door');
reset role;
set local role authenticated;
select throws_ok($$ select public.doc201_manual_license_write('{}'::jsonb) $$, '42501', null, '3i. authenticated is refused at the door');
reset role;

-- ---- 4. the licence writer ---------------------------------------------------------------------------------------------
create function pg_temp.w(emp int, expiry date, prevlic jsonb, src jsonb default null, with_expiry boolean default true) returns jsonb language sql as $$
  select (case when with_expiry then jsonb_build_object('expiry_date', expiry) else '{}'::jsonb end)
    || jsonb_build_object('employee_id', pg_temp.eid(emp))
    || case when prevlic is not null then jsonb_build_object('prev_license', prevlic) else '{}'::jsonb end
    || case when src is not null then jsonb_build_object('source_record', src) else '{}'::jsonb end
$$;
create function pg_temp.wsql(p jsonb) returns text language sql as $$ select format('select public.doc201_manual_license_write(%L::jsonb)', p) $$;
create table pg_temp.res (name text primary key, j jsonb);
create function pg_temp.run(nm text, p jsonb) returns jsonb language plpgsql as $$
declare r jsonb;
begin
  r := public.doc201_manual_license_write(p);
  insert into pg_temp.res values (nm, r) on conflict (name) do update set j = excluded.j;
  return r;
end $$;
create function pg_temp.j(nm text) returns jsonb language sql as $$ select j from pg_temp.res where name = nm $$;
create function pg_temp.src(rid uuid, d date) returns jsonb language sql as $$ select jsonb_build_object('id', rid, 'expiry_date', d) $$;

-- 4.1 validation: prev_license is required and must be an object holding an expiry_date key
select pg_temp.setlic(10, '2026-01-01');
select throws_ok(pg_temp.wsql(pg_temp.w(10, '2027-01-01', null)), '22023', 'doc201_prev_license_required', '4a. prev_license ABSENT: raises doc201_prev_license_required (22023)');
select throws_ok(pg_temp.wsql(pg_temp.w(10, '2027-01-01', 'null'::jsonb)), '22023', 'doc201_prev_license_required', '4b. prev_license JSON null: raises');
select throws_ok(pg_temp.wsql(pg_temp.w(10, '2027-01-01', '"2026-01-01"'::jsonb)), '22023', 'doc201_prev_license_required', '4c. prev_license a string: raises');
select throws_ok(pg_temp.wsql(pg_temp.w(10, '2027-01-01', '["2026-01-01"]'::jsonb)), '22023', 'doc201_prev_license_required', '4d. prev_license an array: raises');
select throws_ok(pg_temp.wsql(pg_temp.w(10, '2027-01-01', '{}'::jsonb)), '22023', 'doc201_prev_license_required', '4e. prev_license an object WITHOUT expiry_date: raises (an absent key is not a NULL baseline)');
select throws_ok(pg_temp.wsql(pg_temp.w(10, '2027-01-01', '{"other": 1}'::jsonb)), '22023', 'doc201_prev_license_required', '4f. prev_license an object with another key only: raises');
select throws_ok(pg_temp.wsql(pg_temp.w(10, null, pg_temp.pl('2026-01-01'), null, false)), '22023', 'doc201_expiry_required',
  '4g. the target expiry_date KEY absent: raises (an omitted key never clears a licence)');
select is(pg_temp.lic(10), '2026-01-01'::date, '4h. ...the licence is untouched by every refusal');
select throws_ok(pg_temp.wsql(pg_temp.w(10, '2027-01-01', pg_temp.pl('2026-01-01'), '"x"'::jsonb)), '22023', 'doc201_source_record_invalid',
  '4i. source_record a string: raises doc201_source_record_invalid');
-- the nested value may be JSON null: a NULL licence on file is a real baseline
select lives_ok(format($f$ select pg_temp.run('n1', %L::jsonb) $f$, pg_temp.w(11, '2027-03-01', pg_temp.pl(null))),
  '4j. prev_license {expiry_date: null} against a NULL licence: accepted');
select ok(pg_temp.j('n1') = '{"synced": true, "events": 1}'::jsonb and pg_temp.lic(11) = '2027-03-01' and pg_temp.hist(11) = 'manual_edit:->2027-03-01',
  '4k. ...synced, one event Added by hand (null -> 2027-03-01), licence set');
select ok((select batch_id is null and submission_id is null from public.employee_document_events
            where employee_id = pg_temp.eid(11) and document_type_id = pg_temp.tl()), '4l. ...the event has no import / submission source');

-- 4.2 type resolution
-- the key is locked (20270311110000): off while the rename stands for "no such type"
alter table public.document_types disable trigger zz_dt_close_scan_check;
update public.document_types set key = 'security_license_x' where key = 'security_license';
select throws_ok(pg_temp.wsql(pg_temp.w(12, '2027-01-01', pg_temp.pl(null))), '22023', 'doc201_lesc_type_missing', '4m. no security_license type row: raises doc201_lesc_type_missing');
update public.document_types set key = 'security_license' where key = 'security_license_x';
alter table public.document_types enable trigger zz_dt_close_scan_check;

-- 4.3 set / change / clear, equal no-op, CAS
select pg_temp.setlic(13, '2026-01-01');
select lives_ok(format($f$ select pg_temp.run('s1', %L::jsonb) $f$, pg_temp.w(13, '2027-06-01', pg_temp.pl('2026-01-01'))), '4n. change with a matching baseline succeeds');
select ok(pg_temp.j('s1') = '{"synced": true, "events": 1}'::jsonb and pg_temp.lic(13) = '2027-06-01' and pg_temp.hist(13) = 'manual_edit:2026-01-01>2027-06-01',
  '4o. ...licence changed, one event old -> new');
select lives_ok(format($f$ select pg_temp.run('s2', %L::jsonb) $f$, pg_temp.w(13, null, pg_temp.pl('2027-06-01'))), '4p. clear (expiry_date null) with a matching baseline succeeds');
select ok(pg_temp.j('s2') = '{"synced": true, "events": 1}'::jsonb and pg_temp.lic(13) is null and pg_temp.hist(13) = 'manual_edit:2026-01-01>2027-06-01 manual_edit:2027-06-01>-',
  '4q. ...licence NULL, a second event Cleared by hand (old -> null)');
-- equal = no-op, even with a stale baseline (the no-op comes BEFORE the CAS)
select lives_ok(format($f$ select pg_temp.run('s3', %L::jsonb) $f$, pg_temp.w(13, null, pg_temp.pl('2027-06-01'))), '4r. identical replay (target = current NULL, stale baseline) succeeds');
select ok(pg_temp.j('s3') = '{"synced": false, "events": 0}'::jsonb and pg_temp.evn(13, pg_temp.tl()) = 2, '4s. ...a no-op: synced false, 0 events, still exactly two events in total');
select lives_ok(format($f$ select pg_temp.run('s4', %L::jsonb) $f$, pg_temp.w(13, null, pg_temp.pl('1999-09-09'))), '4t. equal target with a baseline that never matched: still a no-op');
select ok(pg_temp.j('s4') = '{"synced": false, "events": 0}'::jsonb, '4u. ...{synced: false, events: 0}');
select pg_temp.setlic(14, '2026-02-02');
select lives_ok(format($f$ select pg_temp.run('s5', %L::jsonb) $f$, pg_temp.w(14, '2026-02-02', pg_temp.pl('2026-02-02'))), '4v. target = current with a matching baseline: no-op');
select ok(pg_temp.j('s5') = '{"synced": false, "events": 0}'::jsonb and pg_temp.hist(14) = '', '4w. ...no event');
-- CAS raise
select pg_temp.setlic(15, '2026-09-09');
select throws_ok(pg_temp.wsql(pg_temp.w(15, '2027-01-01', pg_temp.pl('2026-01-01'))), 'P0001', 'doc201_license_changed', '4x. the licence moved since the read: RAISES doc201_license_changed (P0001)');
select ok(pg_temp.lic(15) = '2026-09-09' and pg_temp.hist(15) = '', '4y. ...licence and history untouched');
select pg_temp.setlic(16, null);
select throws_ok(pg_temp.wsql(pg_temp.w(16, '2027-01-01', pg_temp.pl('2026-01-01'))), 'P0001', 'doc201_license_changed', '4z. a dated baseline against a NULL licence: raises');
select pg_temp.setlic(17, '2026-01-01');
select throws_ok(pg_temp.wsql(pg_temp.w(17, '2027-01-01', pg_temp.pl(null))), 'P0001', 'doc201_license_changed', '4aa. a NULL baseline against a dated licence: raises');
select throws_ok(format($f$ select public.doc201_manual_license_write(%L::jsonb) $f$,
    jsonb_build_object('employee_id', 'd0c20800-0000-4000-9000-00000000ffff'::uuid, 'expiry_date', '2027-01-01'::date, 'prev_license', pg_temp.pl(null))),
  'P0002', 'doc201_employee_missing', '4ab. an unknown employee: raises doc201_employee_missing (P0002)');

-- 4.4 source_record (the "sync from this record" button)
create function pg_temp.sr(emp int, expiry date, prevlic date, rid uuid, rexp date) returns jsonb language sql as
  $$ select pg_temp.w(emp, expiry, pg_temp.pl(prevlic), pg_temp.src(rid, rexp)) $$;
select pg_temp.setlic(20, '2026-01-01');
select pg_temp.mkrec(20, pg_temp.tl(), '2028-08-08');
select lives_ok(format($f$ select pg_temp.run('r1', %L::jsonb) $f$, pg_temp.sr(20, '2028-08-08', '2026-01-01', pg_temp.rid(20, pg_temp.tl()), '2028-08-08')),
  '4ac. source_record matching the stored record and the target: succeeds');
select ok(pg_temp.j('r1') = '{"synced": true, "events": 1}'::jsonb and pg_temp.lic(20) = '2028-08-08' and pg_temp.hist(20) = 'manual_edit:2026-01-01>2028-08-08',
  '4ad. ...licence synced to the record date, one event');
select ok(pg_temp.rexp(20, pg_temp.tl()) = '2028-08-08/OLD', '4ae. ...the record itself is not modified');
-- every record mismatch raises doc201_record_changed and writes nothing
select pg_temp.setlic(21, '2026-01-01');
select pg_temp.mkrec(21, pg_temp.tl(), '2028-08-08');
select throws_ok(pg_temp.wsql(pg_temp.sr(21, '2028-08-08', '2026-01-01', pg_temp.rid(21, pg_temp.tl()), '2029-09-09')), 'P0001', 'doc201_record_changed',
  '4af. the record no longer holds the date the dialog showed: raises doc201_record_changed (P0001)');
select throws_ok(pg_temp.wsql(pg_temp.sr(21, '2029-09-09', '2026-01-01', pg_temp.rid(21, pg_temp.tl()), '2028-08-08')), 'P0001', 'doc201_record_changed',
  '4ag. the target differs from the record''s date: raises doc201_record_changed');
select throws_ok(pg_temp.wsql(pg_temp.sr(21, '2028-08-08', '2026-01-01', 'd0c20800-0000-4000-a000-0000000000ff'::uuid, '2028-08-08')), 'P0001', 'doc201_record_changed',
  '4ah. the record is gone (unknown id): raises doc201_record_changed');
select pg_temp.mkrec(22, pg_temp.td(), '2028-08-08');
select pg_temp.setlic(22, '2026-01-01');
select throws_ok(pg_temp.wsql(pg_temp.sr(22, '2028-08-08', '2026-01-01', pg_temp.rid(22, pg_temp.td()), '2028-08-08')), 'P0001', 'doc201_record_changed',
  '4ai. a record of another document type: raises doc201_record_changed');
select pg_temp.setlic(23, '2026-01-01');
select throws_ok(pg_temp.wsql(pg_temp.sr(23, '2028-08-08', '2026-01-01', pg_temp.rid(20, pg_temp.tl()), '2028-08-08')), 'P0001', 'doc201_record_changed',
  '4aj. another employee''s record: raises doc201_record_changed');
select pg_temp.mkrec(24, pg_temp.tl(), null);
select pg_temp.setlic(24, '2026-01-01');
select throws_ok(pg_temp.wsql(pg_temp.sr(24, null, '2026-01-01', pg_temp.rid(24, pg_temp.tl()), null)), 'P0001', 'doc201_record_changed',
  '4ak. a record with a NULL expiry: raises (nothing to sync from)');
select ok(pg_temp.lic(21) = '2026-01-01' and pg_temp.hist(21) = '' and pg_temp.lic(22) = '2026-01-01' and pg_temp.lic(23) = '2026-01-01'
          and pg_temp.lic(24) = '2026-01-01' and pg_temp.hist(24) = '', '4al. ...none of the refused calls changed a licence or wrote an event');
-- the record check runs BEFORE the no-op: a replay whose record has since moved is refused, not silently accepted
select pg_temp.setlic(25, '2028-08-08');
select pg_temp.mkrec(25, pg_temp.tl(), '2030-03-03');
select throws_ok(pg_temp.wsql(pg_temp.sr(25, '2028-08-08', '2028-08-08', pg_temp.rid(25, pg_temp.tl()), '2028-08-08')), 'P0001', 'doc201_record_changed',
  '4am. target = current but the record moved since the dialog: the record check still runs first');
-- no-op with a valid record: success, one event in total across replays
select pg_temp.setlic(26, '2026-01-01');
select pg_temp.mkrec(26, pg_temp.tl(), '2028-08-08');
select pg_temp.run('r2', pg_temp.sr(26, '2028-08-08', '2026-01-01', pg_temp.rid(26, pg_temp.tl()), '2028-08-08'));
select lives_ok(format($f$ select pg_temp.run('r3', %L::jsonb) $f$, pg_temp.sr(26, '2028-08-08', '2026-01-01', pg_temp.rid(26, pg_temp.tl()), '2028-08-08')),
  '4an. replaying the same sync (lost-response retry) succeeds');
select ok(pg_temp.j('r3') = '{"synced": false, "events": 0}'::jsonb and pg_temp.evn(26, pg_temp.tl()) = 1, '4ao. ...a no-op, exactly one event in total');

-- 4.5 stamps: the per-employee+type high-water rule
select pg_temp.setlic(30, '2026-01-01');
insert into public.employee_document_events (batch_id, submission_id, employee_id, document_type_id, kind, old_expiry, new_expiry, created_at)
values (null, null, pg_temp.eid(30), pg_temp.tl(), 'manual_edit', null, '2026-01-01', now() + interval '1 day');
select pg_temp.run('t1', pg_temp.w(30, '2027-01-01', pg_temp.pl('2026-01-01')));
select ok((select max(created_at) from public.employee_document_events where employee_id = pg_temp.eid(30) and document_type_id = pg_temp.tl()
             and new_expiry = '2027-01-01') = (select created_at + interval '1 microsecond' from public.employee_document_events
             where employee_id = pg_temp.eid(30) and document_type_id = pg_temp.tl() and new_expiry = '2026-01-01'),
  '4ap. a future-dated earlier event: the new event is stamped exactly 1 microsecond after it (never earlier)');
select pg_temp.setlic(31, '2026-01-01');
select pg_temp.run('t2', pg_temp.w(31, '2027-01-01', pg_temp.pl('2026-01-01')));
select pg_temp.run('t3', pg_temp.w(31, '2028-01-01', pg_temp.pl('2027-01-01')));
select pg_temp.run('t4', pg_temp.w(31, null, pg_temp.pl('2028-01-01')));
select is(pg_temp.hist(31), 'manual_edit:2026-01-01>2027-01-01 manual_edit:2027-01-01>2028-01-01 manual_edit:2028-01-01>-',
  '4aq. three writes read back oldest-first in write order');
select ok((select count(distinct created_at) = 3 from public.employee_document_events where employee_id = pg_temp.eid(31) and document_type_id = pg_temp.tl()),
  '4ar. ...with three distinct stamps');
-- the writer works as service_role (the app''s client)
set local role service_role;
select pg_temp.setlic(32, '2026-01-01');
reset role;
select lives_ok(format($f$ select pg_temp.run('sr', %L::jsonb) $f$, pg_temp.w(32, current_date + 400, pg_temp.pl('2026-01-01'))), '4as. runs for the privileged connection');
set local role service_role;
select lives_ok(format($f$ select public.doc201_manual_license_write(%L::jsonb) $f$, pg_temp.w(33, '2027-01-01', pg_temp.pl(null))),
  '4at. runs as service_role (SECURITY DEFINER writes the employee row and the event)');
reset role;
select ok(pg_temp.lic(33) = '2027-01-01' and pg_temp.hist(33) = 'manual_edit:->2027-01-01', '4au. ...and wrote them');
-- a hand renewal of an expired licence is recognised by the existing rule, exactly like the HR Documents one
select ok((select e.doc201_is_renewal from public.employee_document_events e
            where e.employee_id = pg_temp.eid(32) and e.document_type_id = pg_temp.tl()), '4av. doc201_is_renewal: the writer''s event for an expired licence moved into the future is a hand renewal');

-- ---- 5. LESC history counts --------------------------------------------------------------------------------------------
-- C = 2026-12-01 (asof cutoff; backlog p_prev = C, p_today = 2026-12-20). One guard per case, each in its OWN detachment.
-- lic = the current licence; the event is on the Security License type unless ev_type = 'drug'.
create temp table lc_cases (
  n int primary key, label text not null, lic date, emp_status text not null default 'on_duty', pending boolean not null default false,
  ev_type text, kind text, old_expiry date, new_expiry date, created_at timestamptz,
  a60 int not null, b60 int not null, anull int not null, bnull int not null
) on commit drop;
insert into lc_cases values
  (1,  'renewed AFTER C (old < C, inferred issue 12-10 >= C), licence valid now',  '2031-12-10', 'on_duty', false, 'lesc', 'renewed',     '2026-10-01', '2031-12-10', '2026-12-10 10:00:00+08', 1, 1, 0, 0),
  (2,  'renewed BEFORE C (inferred issue 11-10 < C): valid at C',                  '2031-11-10', 'on_duty', false, 'lesc', 'renewed',     '2026-10-01', '2031-11-10', '2026-11-10 10:00:00+08', 0, 0, 0, 0),
  (3,  'hand renewal AFTER C (old < edit day <= new)',                             '2031-12-10', 'on_duty', false, 'lesc', 'manual_edit', '2026-10-01', '2031-12-10', '2026-12-10 10:00:00+08', 1, 1, 0, 0),
  (4,  'pre-lapse hand extension (old >= edit day) is not a renewal',              '2031-12-10', 'on_duty', false, 'lesc', 'manual_edit', '2026-12-20', '2031-12-10', '2026-12-10 10:00:00+08', 0, 0, 0, 0),
  (5,  'renewed after C then CLEARED by hand: still counts at C (prev 1, current 0)', null,     'on_duty', false, 'lesc', 'renewed',     '2026-10-01', '2031-12-10', '2026-12-10 10:00:00+08', 1, 1, 0, 0),
  (6,  'CONTROL: valid licence, no event',                                         '2031-12-10', 'on_duty', false, null,   null,          null,         null,         null,                      0, 0, 0, 0),
  (7,  'current arm: licence expired before C, no event',                          '2026-11-01', 'on_duty', false, null,   null,          null,         null,         null,                      1, 1, 1, 1),
  (8,  'the same event shape on ANOTHER type (drug_test) does not count',          '2031-12-10', 'on_duty', false, 'drug', 'renewed',     '2026-10-01', '2031-12-10', '2026-12-10 10:00:00+08', 0, 0, 0, 0),
  (9,  'pending renewal stub: backlog excludes it, asof (pending counted) does not', '2031-12-10', 'on_duty', true,  'lesc', 'renewed',     '2026-10-01', '2031-12-10', '2026-12-10 10:00:00+08', 1, 0, 0, 0),
  (10, 'resigned guard: backlog status filter drops it',                           '2031-12-10', 'resigned', false, 'lesc', 'renewed',     '2026-10-01', '2031-12-10', '2026-12-10 10:00:00+08', 1, 0, 0, 0),
  (11, 'renewed AFTER C but old_expiry >= C (not expired at C)',                   '2031-12-10', 'on_duty', false, 'lesc', 'renewed',     '2026-12-05', '2031-12-10', '2026-12-10 10:00:00+08', 0, 0, 0, 0),
  (12, 'renewal event whose new_expiry is NULL',                                   '2031-12-10', 'on_duty', false, 'lesc', 'renewed',     '2026-10-01', null,         '2026-12-10 10:00:00+08', 0, 0, 0, 0),
  (13, 'two events: renewed after C, then renewed again (earlier lapse still counts)', '2032-06-10', 'on_duty', false, 'lesc', 'renewed', '2026-10-01', '2031-12-10', '2026-12-10 10:00:00+08', 1, 1, 0, 0);

insert into public.detachments (id, name, area, city, client_id, start_date)
select ('d0c20800-0000-4000-8000-' || lpad(to_hex(100 + c.n), 12, '0'))::uuid, 'pgTAP DLF C' || c.n, 'NCR', 'Pgtap City',
       'd0c20800-0000-4000-8000-0000000000d1', '2025-01-01'
  from lc_cases c;
insert into public.employees (id, employee_type, status, detachment_id, first_name, last_name, start_date, license_expiry_date)
select ('d0c20800-0000-4000-9000-' || lpad(to_hex(100 + c.n), 12, '0'))::uuid, 'guard', c.emp_status,
       ('d0c20800-0000-4000-8000-' || lpad(to_hex(100 + c.n), 12, '0'))::uuid, 'pgtap', 'dlf-c' || c.n, '2025-01-01', c.lic
  from lc_cases c;
delete from public.employee_employment_episodes where employee_id::text like 'd0c20800-0000-4000-9000-%';
insert into public.employee_employment_episodes (employee_id, start_date, end_date, exit_reason, source)
select ('d0c20800-0000-4000-9000-' || lpad(to_hex(100 + c.n), 12, '0'))::uuid, '2025-01-01', null, null, 'manual'
  from lc_cases c;
-- the events (chk_ede_source: manual_edit has no batch / submission, every other kind needs a batch)
insert into public.employee_document_events (batch_id, employee_id, document_type_id, kind, old_expiry, new_expiry, created_at)
select case when c.kind = 'renewed' then 'd0c20800-0000-4000-a000-00000000000a'::uuid end,
       ('d0c20800-0000-4000-9000-' || lpad(to_hex(100 + c.n), 12, '0'))::uuid,
       case when c.ev_type = 'drug' then pg_temp.td() else pg_temp.tl() end, c.kind, c.old_expiry, c.new_expiry, c.created_at
  from lc_cases c where c.kind is not null;
-- case 13: the earlier renewal is the one that matters; a later renewal (old 2031-12-10 -> 2032-06-10) must not displace it
insert into public.doc201_import_batches (id, status) values ('d0c20800-0000-4000-a000-00000000000b', 'committed');
insert into public.employee_document_events (batch_id, employee_id, document_type_id, kind, old_expiry, new_expiry, created_at)
values ('d0c20800-0000-4000-a000-00000000000b', ('d0c20800-0000-4000-9000-' || lpad(to_hex(113), 12, '0'))::uuid, pg_temp.tl(),
       'renewed', '2031-12-10', '2032-06-10', '2026-12-15 10:00:00+08');
-- case 9: a pending-renewal stub on the Security License record
insert into public.doc201_renewal_submissions (id, employee_id, document_type_id, proposed_expiry, file_path, submitted_by) values
  ('d0c20800-0000-4000-c000-000000000009', ('d0c20800-0000-4000-9000-' || lpad(to_hex(109), 12, '0'))::uuid, pg_temp.tl(), '2031-12-10',
   'pgtap-dlf/stub-9', pg_temp.usr());
insert into public.employee_document_records (employee_id, document_type_id, expiry_date, pending_renewal_id) values
  (('d0c20800-0000-4000-9000-' || lpad(to_hex(109), 12, '0'))::uuid, pg_temp.tl(), null, 'd0c20800-0000-4000-c000-000000000009');

create function pg_temp.dn(n int) returns uuid language sql immutable as $$ select ('d0c20800-0000-4000-8000-' || lpad(to_hex(100 + n), 12, '0'))::uuid $$;
create function pg_temp.la(n int) returns bigint language sql stable as $$
  select coalesce((select a.expired_count from public.doc201_expired_counts_asof('2026-12-01', pg_temp.dn(n)) a where a.doc_key = 'lesc'), 0) $$;
create function pg_temp.lb(n int) returns bigint language sql stable as $$
  select coalesce((select b.prev_count from public.doc201_expired_backlog_by_detachment('2026-12-01', '2026-12-20') b where b.det_id = pg_temp.dn(n)), 0) $$;
create function pg_temp.lbc(n int) returns bigint language sql stable as $$
  select coalesce((select b.current_count from public.doc201_expired_backlog_by_detachment('2026-12-01', '2026-12-20') b where b.det_id = pg_temp.dn(n)), 0) $$;

-- 5.0 the fixture is not vacuous
select is((select count(*)::int from lc_cases c join public.employees e on e.id = ('d0c20800-0000-4000-9000-' || lpad(to_hex(100 + c.n), 12, '0'))::uuid
            where e.license_expiry_date < '2026-12-01'), 1, '5a. exactly one fixture licence is expired at C by itself (case 7): every other case can only count through its event');
select is((select count(*)::int from lc_cases c where pg_temp.lbc(c.n) <> 0 and c.n <> 7), 0,
  '5b. no history case counts as expired TODAY (the history arm is for p_prev only; today stays ground truth)');

-- 5.1 validity NULL (the prod state today): every LESC figure is exactly the old bodies' (current arm only)
update public.document_types set default_validity_months = null where key = 'security_license';
select is(pg_temp.la(c.n), c.anull::bigint, 'NULL validity, asof case ' || c.n || ': ' || c.label) from lc_cases c order by c.n;
select is(pg_temp.lb(c.n), c.bnull::bigint, 'NULL validity, backlog case ' || c.n || ': ' || c.label) from lc_cases c order by c.n;
-- 5.2 NO security_license row at all: the scalar subqueries are NULL, the current arm survives (never an emptied LESC branch)
-- the key is locked (20270311110000): off while the rename stands for "no such type"
alter table public.document_types disable trigger zz_dt_close_scan_check;
update public.document_types set key = 'security_license_x' where key = 'security_license';
select is(pg_temp.la(7), 1::bigint, '5c. no security_license row: asof still counts a licence expired before C (current arm intact)');
select is(pg_temp.lb(7), 1::bigint, '5d. no security_license row: backlog still counts it');
select is((select count(*)::int from lc_cases c where c.n <> 7 and (pg_temp.la(c.n) <> 0 or pg_temp.lb(c.n) <> 0)), 0, '5e. ...and no history case counts');
update public.document_types set key = 'security_license' where key = 'security_license_x';
alter table public.document_types enable trigger zz_dt_close_scan_check;
-- 5.3 validity 60 (what the owner sets): the matrix
update public.document_types set default_validity_months = 60 where key = 'security_license';
select is(pg_temp.la(c.n), c.a60::bigint, '60 months, asof case ' || c.n || ': ' || c.label) from lc_cases c order by c.n;
select is(pg_temp.lb(c.n), c.b60::bigint, '60 months, backlog case ' || c.n || ': ' || c.label) from lc_cases c order by c.n;
select is(pg_temp.lbc(5), 0::bigint, '5f. renewal-then-clear: backlog prev 1 (above), current 0');

-- ---- 6. v_expiring_document_records: the licence on file is the LAST column ---------------------------------------------------
select is((select column_name::text from information_schema.columns where table_schema = 'public' and table_name = 'v_expiring_document_records'
            order by ordinal_position desc limit 1), 'license_expiry_date', '6a. license_expiry_date is the view''s last column');
select is((select count(*)::int from information_schema.columns where table_schema = 'public' and table_name = 'v_expiring_document_records'), 20,
  '6b. exactly one column was appended (19 before + 1)');
select is((select column_name::text from information_schema.columns where table_schema = 'public' and table_name = 'v_expiring_document_records'
            and ordinal_position = 19), 'document_type_key', '6c. the previous last column (document_type_key) kept its position');
select is((select c.reloptions from pg_class c where c.oid = 'public.v_expiring_document_records'::regclass), array['security_invoker=true'],
  '6d. security_invoker = true is re-asserted');
select ok(not has_table_privilege('anon', 'public.v_expiring_document_records', 'SELECT')
          and has_table_privilege('authenticated', 'public.v_expiring_document_records', 'SELECT')
          and has_table_privilege('service_role', 'public.v_expiring_document_records', 'SELECT'),
  '6e. SELECT: authenticated + service_role, not anon');
select ok(not has_table_privilege('authenticated', 'public.v_expiring_document_records', 'INSERT')
          and not has_table_privilege('authenticated', 'public.v_expiring_document_records', 'UPDATE')
          and not has_table_privilege('authenticated', 'public.v_expiring_document_records', 'DELETE')
          and not has_table_privilege('anon', 'public.v_expiring_document_records', 'INSERT'),
  '6f. no write privileges for the session roles');
select is((select license_expiry_date from public.v_expiring_document_records where employee_id = pg_temp.eid(20) and document_type_key = 'security_license'),
  '2028-08-08'::date, '6g. the view row of a Security License record carries the employee''s licence on file');
select is((select license_expiry_date from public.v_expiring_document_records where employee_id = pg_temp.eid(7) and document_type_key = 'drug_test'),
  '2026-09-09'::date, '6h. ...and every other record carries its employee''s licence too');
select is((select count(*)::int from public.v_expiring_document_records where employee_id = pg_temp.eid(24)), 0,
  '6i. the view still hides records without an expiry (case 24: NULL expiry)');

-- ---- 7. A: the event's real issue date (new_issue_date) ----------------------------------------------------------------------
-- 7.0 the column: nullable, no default, a named CHECK as a backstop, a comment; no explicit column grants (pg_attribute.attacl NULL), so access
-- is exactly the table-level grants.
select ok((select a.attname is not null and not a.attnotnull and not a.atthasdef and format_type(a.atttypid, a.atttypmod) = 'date'
             from pg_attribute a where a.attrelid = 'public.employee_document_events'::regclass and a.attname = 'new_issue_date' and not a.attisdropped),
  '7a. employee_document_events.new_issue_date is a nullable date without a default');
select is((select pg_get_constraintdef(c.oid) from pg_constraint c
            where c.conrelid = 'public.employee_document_events'::regclass and c.conname = 'employee_document_events_issue_before_expiry'),
  'CHECK (((new_issue_date IS NULL) OR (new_expiry IS NULL) OR (new_issue_date < new_expiry)))', '7b. the CHECK backstop exists (issue before expiry, NULLs allowed)');
select ok(col_description('public.employee_document_events'::regclass,
            (select attnum from pg_attribute where attrelid = 'public.employee_document_events'::regclass and attname = 'new_issue_date')) like '%NULL = unknown%',
  '7c. the column has a comment');
select ok((select a.attacl is null from pg_attribute a where a.attrelid = 'public.employee_document_events'::regclass and a.attname = 'new_issue_date'),
  '7d. pg_attribute.attacl is NULL: no explicit column grants (nothing to restate)');
select ok(not exists (select 1 from unnest(array['anon', 'authenticated', 'service_role']) r, unnest(array['SELECT', 'INSERT', 'UPDATE']) pr
                       where has_column_privilege(r, 'public.employee_document_events', 'new_issue_date', pr)
                             is distinct from has_table_privilege(r, 'public.employee_document_events', pr))
          and has_column_privilege('authenticated', 'public.employee_document_events', 'new_issue_date', 'SELECT')
          and has_column_privilege('service_role', 'public.employee_document_events', 'new_issue_date', 'INSERT'),
  '7e. effective access on the new column equals the table-level grants for anon, authenticated and service_role (SELECT / INSERT / UPDATE)');
select ok(not has_column_privilege('anon', 'public.employee_document_events', 'new_issue_date', 'SELECT')
          and not has_column_privilege('anon', 'public.employee_document_events', 'new_issue_date', 'INSERT')
          and not has_column_privilege('anon', 'public.employee_document_events', 'new_issue_date', 'UPDATE'),
  '7f. anon has no access to the new column');
select throws_ok($$ insert into public.employee_document_events (batch_id, employee_id, document_type_id, kind, old_expiry, new_expiry, new_issue_date)
                    values ('d0c20800-0000-4000-a000-00000000000a', 'd0c20800-0000-4000-9000-000000000001', (select id from public.document_types where key = 'security_license'),
                            'renewed', '2026-01-01', '2031-12-10', '2031-12-10') $$,
  '23514', null, '7g. the CHECK rejects a direct insert with an issue date that is not before the expiry');
select lives_ok($$ insert into public.employee_document_events (batch_id, employee_id, document_type_id, kind, old_expiry, new_expiry, new_issue_date)
                   values ('d0c20800-0000-4000-a000-00000000000a', 'd0c20800-0000-4000-9000-000000000001', (select id from public.document_types where key = 'security_license'),
                           'renewed', '2026-01-01', null, '2031-12-10') $$,
  '7h. ...but allows an issue date when new_expiry is NULL (and a valid pair)');
delete from public.employee_document_events where employee_id = pg_temp.eid(1) and new_issue_date is not null;
select ok((select prosrc like '%-- BEGIN doc201-event-issue-date%' and prosrc like '%new_issue_date%' from pg_proc where oid = 'public.doc201_apply_renewal(jsonb)'::regprocedure)
          and (select prosrc like '%-- BEGIN doc201-event-issue-date%' and prosrc like '%issue_date_original%' from pg_proc where oid = 'public.doc201_manual_record_write(jsonb)'::regprocedure),
  '7i. both writers carry the marked event-issue-date blocks');
select ok(not has_function_privilege('anon', 'public.doc201_manual_record_write(jsonb)', 'EXECUTE')
          and not has_function_privilege('authenticated', 'public.doc201_manual_record_write(jsonb)', 'EXECUTE')
          and has_function_privilege('service_role', 'public.doc201_manual_record_write(jsonb)', 'EXECUTE')
          and not exists (select 1 from pg_proc p, aclexplode(p.proacl) a where p.oid = 'public.doc201_manual_record_write(jsonb)'::regprocedure and a.grantee = 0),
  '7j. the replaced hand writer is service_role only (PUBLIC, anon, authenticated denied)');
select ok((select prosecdef and provolatile = 'v' and proconfig @> array['search_path=public', 'lock_timeout=10s', 'statement_timeout=30s']
             from pg_proc where oid = 'public.doc201_manual_record_write(jsonb)'::regprocedure),
  '7k. ...SECURITY DEFINER, VOLATILE, search_path / lock_timeout / statement_timeout carried');
select ok((select obj_description('public.doc201_manual_record_write(jsonb)'::regprocedure, 'pg_proc') like '%Licence sync (20261105140000)%'
                  and obj_description('public.doc201_manual_record_write(jsonb)'::regprocedure, 'pg_proc') like '%issue_date_original%'),
  '7l. ...the comment keeps the sync rule and describes the issue-date rule');

create function pg_temp.exp(emp int, typ uuid) returns date language sql as
  $$ select expiry_date from public.employee_document_records where employee_id = pg_temp.eid(emp) and document_type_id = typ $$;
insert into public.employees (id, employee_type, status, detachment_id, first_name, last_name)
select pg_temp.eid(n), 'guard', 'on_duty', 'd0c20800-0000-4000-8000-000000000001'::uuid, 'pgtap', 'dlf-w' || n from generate_series(141, 156) n;

-- Case employees 21..40 (the n+100 scheme of section 5; each in its OWN detachment so a count is that one guard). Validity is 60 here.
insert into public.detachments (id, name, area, city, client_id, start_date)
select pg_temp.dn(n), 'pgTAP DLF A' || n, 'NCR', 'Pgtap City', 'd0c20800-0000-4000-8000-0000000000d1', '2025-01-01' from generate_series(21, 40) n;
insert into public.employees (id, employee_type, status, detachment_id, first_name, last_name, start_date, license_expiry_date)
select pg_temp.eid(100 + n), 'guard', 'on_duty', pg_temp.dn(n), 'pgtap', 'dlf-a' || n, '2025-01-01', null from generate_series(21, 40) n;
delete from public.employee_employment_episodes where employee_id in (select pg_temp.eid(100 + n) from generate_series(21, 40) n);
insert into public.employee_employment_episodes (employee_id, start_date, end_date, exit_reason, source)
select pg_temp.eid(100 + n), '2025-01-01', null, null, 'manual' from generate_series(21, 40) n;

-- the issue date of the newest Security License event / the event count, for a case employee (emp = 100 + n)
create function pg_temp.nid(emp int, typ uuid default null) returns text language sql as
  $$ select coalesce((select coalesce(e.new_issue_date::text, 'null') from public.employee_document_events e
                       where e.employee_id = pg_temp.eid(emp) and e.document_type_id = coalesce(typ, pg_temp.tl())
                       order by e.created_at desc, e.id desc limit 1), 'none') $$;
create function pg_temp.mkrec2(emp int, typ uuid, issue date, d date) returns void language sql as
  $$ insert into public.employee_document_records (employee_id, document_type_id, document_number, issue_date, expiry_date)
     values (pg_temp.eid(emp), typ, 'OLD', issue, d) $$;
create function pg_temp.tn() returns uuid language sql stable as $$ select id from public.document_types where key = 'neuro_psych' $$;

-- 7.1 renewal approval (doc201_apply_renewal)
-- Codex addendum P1 THROUGH THE WRITER: record issue 2021-10-01 / expiry 2026-10-01, a printed-expiry renewal (issue NULL) to 2031-12-10.
select pg_temp.setlic(121, '2026-10-01');
select pg_temp.mkrec2(121, pg_temp.tl(), '2021-10-01', '2026-10-01');
select lives_ok(format($f$ select public.doc201_apply_renewal(%L::jsonb) $f$,
    pg_temp.ren(121, pg_temp.tl(), '2031-12-10', '2026-10-01', true, pg_temp.pl('2026-10-01'))),
  '7m. printed-expiry renewal (no issue date) over a record that holds an old issue date: succeeds');
select ok(pg_temp.nid(121) = 'null' and pg_temp.hist(121) = 'renewed:2026-10-01>2031-12-10',
  '7n. ...the event''s new_issue_date is NULL (the record''s old 2021-10-01 is NOT handed to the new expiry)');
select ok(pg_temp.la(21) = 1 and pg_temp.lb(21) = 1, '7o. ...so the licence counts at 2026-12-01 (inferred 2026-12-10 >= cutoff): asof and backlog prev both 1');
-- a renewal that carries an issue date
create function pg_temp.reni(emp int, expiry date, old date, issue date) returns jsonb language sql as $$
  select pg_temp.ren(emp, pg_temp.tl(), expiry, old, true, pg_temp.pl(old)) || jsonb_build_object('issue_date', issue) $$;
select pg_temp.setlic(122, '2026-10-01');
select pg_temp.setlic(123, '2026-10-01');
select pg_temp.setlic(124, '2026-10-01');
select pg_temp.setlic(125, '2026-10-01');
select pg_temp.setlic(126, '2026-10-01');
select lives_ok(format($f$ select public.doc201_apply_renewal(%L::jsonb) $f$, pg_temp.reni(122, '2031-12-10', '2026-10-01', '2026-11-20')), '7p. renewal carrying an issue date 2026-11-20 succeeds');
select is(pg_temp.nid(122), '2026-11-20', '7q. ...the event carries it');
select lives_ok(format($f$ select public.doc201_apply_renewal(%L::jsonb) $f$, pg_temp.reni(123, '2031-11-10', '2026-10-01', '2026-12-05')), '7r. renewal carrying issue 2026-12-05 for expiry 2031-11-10 succeeds');
select lives_ok(format($f$ select public.doc201_apply_renewal(%L::jsonb) $f$, pg_temp.reni(124, '2031-12-10', '2026-10-01', '2031-12-10')), '7s. renewal whose issue date equals the expiry succeeds (no CHECK error)');
select lives_ok(format($f$ select public.doc201_apply_renewal(%L::jsonb) $f$, pg_temp.reni(125, '2031-12-10', '2026-10-01', '2032-01-01')), '7t. renewal whose issue date is after the expiry succeeds');
select ok(pg_temp.nid(124) = 'null' and pg_temp.nid(125) = 'null', '7u. ...issue >= expiry is not recorded (NULL)');
-- counts: per event, the real date wins over the inferred one in BOTH directions
select ok(pg_temp.la(23) = 1 and pg_temp.lb(23) = 1, '7v. real issue 2026-12-05 >= cutoff while inferred 2026-11-10 < cutoff: counts (asof, backlog prev)');
select ok(pg_temp.la(22) = 0 and pg_temp.lb(22) = 0, '7w. real issue 2026-11-20 < cutoff while inferred 2026-12-10 >= cutoff: does not count');
select ok(pg_temp.lbc(23) = 0 and pg_temp.lbc(21) = 0, '7x. backlog p_today stays the current-value arm only (licences valid today: 0)');

-- 7.2 hand writer (doc201_manual_record_write): the form-intent rule. TD = drug_test (record-backed), TN = neuro_psych; the app lists
-- them in doc201_type_ids and never the Security License.
create function pg_temp.hids() returns jsonb language sql stable as $$ select jsonb_build_array(pg_temp.td(), pg_temp.tn()) $$;
-- orig: SQL NULL = the issue_date_original KEY ABSENT; jsonb 'null' = the Add form's JSON null; otherwise a date string.
create function pg_temp.hins(emp int, typ uuid, issue date, expiry date, orig jsonb default null, prevlic jsonb default null) returns jsonb language sql as $$
  select jsonb_build_object('op', 'insert', 'doc201_type_ids', pg_temp.hids(), 'employee_id', pg_temp.eid(emp),
    'row', jsonb_build_object('document_type_id', typ, 'document_number', 'N-1', 'issue_date', issue, 'expiry_date', expiry,
                              'remarks', null, 'updated_by', pg_temp.usr(), 'created_by', pg_temp.usr()))
    || case when orig is not null then jsonb_build_object('issue_date_original', orig) else '{}'::jsonb end
    || case when prevlic is not null then jsonb_build_object('prev_license', prevlic) else '{}'::jsonb end
$$;
create function pg_temp.hupd(emp int, prev_typ uuid, prev_exp date, typ uuid, issue date, expiry date, orig jsonb default null, prevlic jsonb default null) returns jsonb language sql as $$
  select jsonb_build_object('op', 'update', 'doc201_type_ids', pg_temp.hids(), 'id', pg_temp.rid(emp, prev_typ), 'reset_reminders', false,
    'prev', jsonb_build_object('employee_id', pg_temp.eid(emp), 'document_type_id', prev_typ, 'expiry_date', prev_exp),
    'row', jsonb_build_object('document_type_id', typ, 'document_number', 'N-2', 'issue_date', issue, 'expiry_date', expiry,
                              'remarks', 'edited', 'updated_by', pg_temp.usr()))
    || case when orig is not null then jsonb_build_object('issue_date_original', orig) else '{}'::jsonb end
    || case when prevlic is not null then jsonb_build_object('prev_license', prevlic) else '{}'::jsonb end
$$;
create function pg_temp.hdel(emp int, typ uuid, orig jsonb default null) returns jsonb language sql as $$
  select jsonb_build_object('op', 'delete', 'doc201_type_ids', pg_temp.hids(), 'id', pg_temp.rid(emp, typ))
    || case when orig is not null then jsonb_build_object('issue_date_original', orig) else '{}'::jsonb end
$$;
create table pg_temp.hres (name text primary key, j jsonb);
create function pg_temp.hrun(nm text, p jsonb) returns jsonb language plpgsql as $$
declare r jsonb;
begin
  r := public.doc201_manual_record_write(p);
  insert into pg_temp.hres values (nm, r) on conflict (name) do update set j = excluded.j;
  return r;
end $$;
create function pg_temp.hj(nm text) returns jsonb language sql as $$ select j from pg_temp.hres where name = nm $$;

-- 3a. hand edit changing ONLY the expiry (the prefilled old issue re-sent, issue_date_original = it): NULL
select pg_temp.mkrec2(141, pg_temp.td(), '2021-10-01', '2026-10-01');
select pg_temp.hrun('a1', pg_temp.hupd(141, pg_temp.td(), '2026-10-01', pg_temp.td(), '2021-10-01', '2031-12-10', '"2021-10-01"'::jsonb));
select ok((pg_temp.hj('a1')->>'events')::int = 1 and pg_temp.nid(141, pg_temp.td()) = 'null' and pg_temp.exp(141, pg_temp.td()) = '2031-12-10',
  '7y. non-LESC hand edit changing only the expiry (old issue re-sent, original = it): one event, new_issue_date NULL');
-- 3b. changing BOTH: the ONE record event carries the typed issue date
select pg_temp.mkrec2(142, pg_temp.td(), '2021-10-01', '2026-10-01');
select pg_temp.hrun('a2', pg_temp.hupd(142, pg_temp.td(), '2026-10-01', pg_temp.td(), '2026-11-20', '2031-12-10', '"2021-10-01"'::jsonb));
select ok((pg_temp.hj('a2')->>'events')::int = 1 and pg_temp.evn(142, pg_temp.td()) = 1 and pg_temp.nid(142, pg_temp.td()) = '2026-11-20',
  '7z. non-LESC hand edit changing the expiry AND the issue date: the ONE record event carries the typed issue date');
-- 3c. insert with an issue date (the Add form: original JSON null)
select pg_temp.hrun('a3', pg_temp.hins(143, pg_temp.td(), '2026-11-20', '2031-12-10', 'null'::jsonb));
select ok(pg_temp.nid(143, pg_temp.td()) = '2026-11-20' and pg_temp.evn(143, pg_temp.td()) = 1, '7aa. insert with an issue date (original JSON null): the event carries it');
-- Add form without an issue date
select pg_temp.hrun('a3b', pg_temp.hins(144, pg_temp.td(), null, '2031-12-10', 'null'::jsonb));
select ok(pg_temp.nid(144, pg_temp.td()) = 'null' and pg_temp.evn(144, pg_temp.td()) = 1, '7ab. insert without an issue date: one event, NULL');
-- key ABSENT (old app / any other caller): NULL even though the issue date is set and differs
select pg_temp.hrun('a4', pg_temp.hins(145, pg_temp.td(), '2026-11-20', '2031-12-10'));
select ok(pg_temp.nid(145, pg_temp.td()) = 'null' and pg_temp.evn(145, pg_temp.td()) = 1, '7ac. insert, issue_date_original key ABSENT: NULL (no provenance)');
select pg_temp.mkrec2(146, pg_temp.td(), '2021-10-01', '2026-10-01');
select pg_temp.hrun('a5', pg_temp.hupd(146, pg_temp.td(), '2026-10-01', pg_temp.td(), '2026-11-20', '2031-12-10'));
select ok(pg_temp.nid(146, pg_temp.td()) = 'null' and pg_temp.exp(146, pg_temp.td()) = '2031-12-10', '7ad. update, key ABSENT: NULL, the record itself is written as before');
-- 3d. delete: NULL
select pg_temp.mkrec2(147, pg_temp.td(), '2021-10-01', '2026-10-01');
select pg_temp.hrun('a6', pg_temp.hdel(147, pg_temp.td(), '"2020-01-01"'::jsonb));
select ok((pg_temp.hj('a6')->>'events')::int = 1 and pg_temp.nid(147, pg_temp.td()) = 'null' and pg_temp.rid(147, pg_temp.td()) is null,
  '7ae. delete: the event''s new_issue_date is NULL');
-- issue >= new expiry is not recorded and does not trip the CHECK
select pg_temp.mkrec2(148, pg_temp.td(), '2021-10-01', '2026-10-01');
select lives_ok(format($f$ select pg_temp.hrun('a7', %L::jsonb) $f$, pg_temp.hupd(148, pg_temp.td(), '2026-10-01', pg_temp.td(), '2032-01-01', '2031-12-10', '"2021-10-01"'::jsonb)),
  '7af. a typed issue date after the new expiry: the write succeeds (no CHECK violation)');
select is(pg_temp.nid(148, pg_temp.td()), 'null', '7ag. ...and the event carries NULL');
-- type move TD -> TN: the before-side event (new NULL) is NULL, the after-side event carries the typed issue date
select pg_temp.mkrec2(149, pg_temp.td(), '2021-10-01', '2026-10-01');
select pg_temp.hrun('a8', pg_temp.hupd(149, pg_temp.td(), '2026-10-01', pg_temp.tn(), '2026-11-20', '2031-12-10', '"2021-10-01"'::jsonb));
select ok((pg_temp.hj('a8')->>'events')::int = 2 and pg_temp.nid(149, pg_temp.td()) = 'null' and pg_temp.nid(149, pg_temp.tn()) = '2026-11-20',
  '7ah. type move: the before-side event is NULL, the after-side event carries the typed issue date');
-- the record's own issue_date write is unchanged (today's last-writer behaviour)
select is((select issue_date from public.employee_document_records where employee_id = pg_temp.eid(142) and document_type_id = pg_temp.td()), '2026-11-20'::date,
  '7ai. the record itself still stores the submitted issue date');

-- Security License through the hand writer: the single licence-sync event carries it (the ONE-event invariant).
-- 3e. both changed
select pg_temp.setlic(150, '2020-10-01');
select pg_temp.mkrec2(150, pg_temp.tl(), '2015-10-01', '2020-10-01');
select pg_temp.hrun('l1', pg_temp.hupd(150, pg_temp.tl(), '2020-10-01', pg_temp.tl(), '2026-11-20', '2031-12-10', '"2015-10-01"'::jsonb, pg_temp.pl('2020-10-01')));
select ok((pg_temp.hj('l1')->>'events')::int = 1 and pg_temp.hj('l1')->>'license_synced' = 'true' and pg_temp.evn(150, pg_temp.tl()) = 1
          and pg_temp.nid(150) = '2026-11-20' and pg_temp.lic(150) = '2031-12-10',
  '7aj. LESC hand edit, expiry and issue both changed: still exactly ONE event (the licence sync), carrying the issue date');
-- 3f. expiry only
select pg_temp.setlic(151, '2020-10-01');
select pg_temp.mkrec2(151, pg_temp.tl(), '2015-10-01', '2020-10-01');
select pg_temp.hrun('l2', pg_temp.hupd(151, pg_temp.tl(), '2020-10-01', pg_temp.tl(), '2015-10-01', '2031-12-10', '"2015-10-01"'::jsonb, pg_temp.pl('2020-10-01')));
select ok((pg_temp.hj('l2')->>'events')::int = 1 and pg_temp.evn(151, pg_temp.tl()) = 1 and pg_temp.nid(151) = 'null',
  '7ak. LESC hand edit changing only the expiry: one event, NULL');
-- 3g. licence already equal: zero events, nothing to carry
select pg_temp.setlic(152, '2031-12-10');
select pg_temp.mkrec2(152, pg_temp.tl(), '2015-10-01', '2020-10-01');
select pg_temp.hrun('l3', pg_temp.hupd(152, pg_temp.tl(), '2020-10-01', pg_temp.tl(), '2026-11-20', '2031-12-10', '"2015-10-01"'::jsonb, pg_temp.pl('2031-12-10')));
select ok((pg_temp.hj('l3')->>'events')::int = 0 and pg_temp.evn(152, pg_temp.tl()) = 0 and pg_temp.hj('l3')->>'license_synced' = 'false',
  '7al. LESC hand edit with the licence already equal: zero events (nothing to carry the issue date)');
-- 3h. key absent
select pg_temp.setlic(153, '2020-10-01');
select pg_temp.mkrec2(153, pg_temp.tl(), '2015-10-01', '2020-10-01');
select pg_temp.hrun('l4', pg_temp.hupd(153, pg_temp.tl(), '2020-10-01', pg_temp.tl(), '2026-11-20', '2031-12-10', null, pg_temp.pl('2020-10-01')));
select ok((pg_temp.hj('l4')->>'events')::int = 1 and pg_temp.nid(153) = 'null', '7am. LESC hand edit, issue_date_original key ABSENT: the licence-sync event is NULL');
-- LESC insert (Add form) with an issue date
select pg_temp.setlic(154, null);
select pg_temp.hrun('l5', pg_temp.hins(154, pg_temp.tl(), '2026-11-20', '2031-12-10', 'null'::jsonb, pg_temp.pl(null)));
select ok((pg_temp.hj('l5')->>'events')::int = 1 and pg_temp.nid(154) = '2026-11-20', '7an. LESC insert (Add form) with an issue date: the one licence-sync event carries it');
-- LESC issue after the new expiry: NULL, no CHECK error
select pg_temp.setlic(155, '2020-10-01');
select pg_temp.mkrec2(155, pg_temp.tl(), '2015-10-01', '2020-10-01');
select lives_ok(format($f$ select pg_temp.hrun('l6', %L::jsonb) $f$,
    pg_temp.hupd(155, pg_temp.tl(), '2020-10-01', pg_temp.tl(), '2040-01-01', '2031-12-10', '"2015-10-01"'::jsonb, pg_temp.pl('2020-10-01'))),
  '7ao. LESC edit with a typed issue date after the new expiry: succeeds');
select is(pg_temp.nid(155), 'null', '7ap. ...NULL on the event');
-- LESC delete never touches the licence or writes an event
select pg_temp.setlic(156, '2020-10-01');
select pg_temp.mkrec2(156, pg_temp.tl(), '2015-10-01', '2020-10-01');
select pg_temp.hrun('l7', pg_temp.hdel(156, pg_temp.tl(), '"2015-10-01"'::jsonb));
select ok(pg_temp.evn(156, pg_temp.tl()) = 0 and pg_temp.lic(156) = '2020-10-01', '7aq. LESC delete: no event, licence untouched (as before)');

-- 3b (Codex recheck P1) THROUGH THE WRITER: A opens (issue 2015-10-01, expiry 2020-10-01); B clears the issue date; A changes only the
-- expiry to 2031-12-10 submitting the prefilled 2015-10-01 with issue_date_original 2015-10-01 => NULL => counted at 2026-12-01.
select pg_temp.setlic(126, '2020-10-01');
select pg_temp.mkrec2(126, pg_temp.tl(), '2015-10-01', '2020-10-01');
update public.employee_document_records set issue_date = null where employee_id = pg_temp.eid(126) and document_type_id = pg_temp.tl();   -- B
select pg_temp.hrun('s1', pg_temp.hupd(126, pg_temp.tl(), '2020-10-01', pg_temp.tl(), '2015-10-01', '2031-12-10', '"2015-10-01"'::jsonb, pg_temp.pl('2020-10-01')));
select ok(pg_temp.nid(126) = 'null' and pg_temp.la(26) = 1 and pg_temp.lb(26) = 1,
  '7ar. stale form re-sending the prefilled old issue date (original = it): the event is NULL and the licence counts at 2026-12-01');
-- the writer-carried date is what the counts read
select pg_temp.setlic(127, '2020-10-01');
select pg_temp.mkrec2(127, pg_temp.tl(), '2015-10-01', '2020-10-01');
select pg_temp.hrun('s2', pg_temp.hupd(127, pg_temp.tl(), '2020-10-01', pg_temp.tl(), '2026-12-05', '2031-11-10', '"2015-10-01"'::jsonb, pg_temp.pl('2020-10-01')));
select pg_temp.setlic(128, '2020-10-01');
select pg_temp.mkrec2(128, pg_temp.tl(), '2015-10-01', '2020-10-01');
select pg_temp.hrun('s3', pg_temp.hupd(128, pg_temp.tl(), '2020-10-01', pg_temp.tl(), '2026-11-20', '2031-12-10', '"2015-10-01"'::jsonb, pg_temp.pl('2020-10-01')));
select ok(pg_temp.la(27) = 1 and pg_temp.lb(27) = 1 and pg_temp.la(28) = 0 and pg_temp.lb(28) = 0,
  '7as. hand-typed issue dates drive the counts both ways (2026-12-05 counts although inferred 2026-11-10 < cutoff; 2026-11-20 does not although inferred 2026-12-10 >= cutoff)');

-- 7.3 per-event judgement: two events with the same new_expiry, one with and one without an issue date
insert into public.employee_document_events (batch_id, employee_id, document_type_id, kind, old_expiry, new_expiry, new_issue_date, created_at) values
  ('d0c20800-0000-4000-a000-00000000000a', pg_temp.eid(129), pg_temp.tl(), 'renewed', '2026-10-01', '2031-12-10', '2026-11-20', '2026-12-10 10:00:00+08'),
  ('d0c20800-0000-4000-a000-00000000000b', pg_temp.eid(129), pg_temp.tl(), 'renewed', '2026-10-01', '2031-12-10', null,         '2026-12-11 10:00:00+08'),
  ('d0c20800-0000-4000-a000-00000000000a', pg_temp.eid(130), pg_temp.tl(), 'renewed', '2026-10-01', '2031-12-10', '2026-11-20', '2026-12-10 10:00:00+08'),
  ('d0c20800-0000-4000-a000-00000000000b', pg_temp.eid(130), pg_temp.tl(), 'renewed', '2026-10-01', '2031-12-10', '2026-11-25', '2026-12-11 10:00:00+08');
select ok(pg_temp.la(29) = 1 and pg_temp.lb(29) = 1, '7at. same new_expiry, one event with a real issue before the cutoff and one without: the NULL one is judged on its inferred date and counts');
select ok(pg_temp.la(30) = 0 and pg_temp.lb(30) = 0, '7au. ...the same two events both with real issue dates before the cutoff: neither counts (each judged on its own row)');

-- 7.4 NULL validity (the prod state today): an event issue date still counts on its real date; no event issue date = the old bodies
insert into public.employee_document_events (batch_id, employee_id, document_type_id, kind, old_expiry, new_expiry, new_issue_date, created_at) values
  ('d0c20800-0000-4000-a000-00000000000a', pg_temp.eid(131), pg_temp.tl(), 'renewed', '2026-10-01', '2031-12-10', '2026-12-05', '2026-12-10 10:00:00+08'),
  ('d0c20800-0000-4000-a000-00000000000a', pg_temp.eid(132), pg_temp.tl(), 'renewed', '2026-10-01', '2031-12-10', null,         '2026-12-10 10:00:00+08'),
  ('d0c20800-0000-4000-a000-00000000000a', pg_temp.eid(133), pg_temp.tl(), 'renewed', '2026-10-01', '2031-12-10', '2026-11-20', '2026-12-10 10:00:00+08');
update public.document_types set default_validity_months = null where key = 'security_license';
select ok(pg_temp.la(31) = 1 and pg_temp.lb(31) = 1, '7av. NULL validity + event issue 2026-12-05 >= cutoff: counts (asof and backlog prev)');
select ok(pg_temp.la(32) = 0 and pg_temp.lb(32) = 0, '7aw. NULL validity + no event issue date: does not count (= the old bodies)');
select ok(pg_temp.la(33) = 0 and pg_temp.lb(33) = 0, '7ax. NULL validity + event issue 2026-11-20 < cutoff: does not count');
select ok(pg_temp.la(21) = 0 and pg_temp.la(26) = 0 and pg_temp.la(22) = 0 and pg_temp.la(23) = 1,
  '7ay. NULL validity over the earlier cases: NULL-issue events stop counting (21, 26), a real issue date still decides (22: 0, 23: 1)');
update public.document_types set default_validity_months = 60 where key = 'security_license';
-- the backlog arm: p_prev only, today = current-value arm
select ok(pg_temp.lbc(31) = 0 and pg_temp.lbc(29) = 0 and pg_temp.lbc(23) = 0, '7az. backlog current_count (p_today) is the current-value arm only: the renewed licences are 0 today');

-- 7.5 the other writers leave new_issue_date NULL
select pg_temp.setlic(134, '2020-10-01');
select pg_temp.run('lw', pg_temp.w(134, '2031-12-10', pg_temp.pl('2020-10-01')));
select ok(pg_temp.evn(134, pg_temp.tl()) = 1 and pg_temp.nid(134) = 'null', '7ba. doc201_manual_license_write: the event''s new_issue_date is NULL');
select pg_temp.setlic(135, '2020-10-01');
select pg_temp.mkrec2(135, pg_temp.tl(), '2026-11-20', '2031-12-10');
select pg_temp.run('lws', pg_temp.w(135, '2031-12-10', pg_temp.pl('2020-10-01'), pg_temp.src(pg_temp.rid(135, pg_temp.tl()), '2031-12-10')));
select ok(pg_temp.nid(135) = 'null', '7bb. ...also with a source_record whose record holds an issue date (no provenance): NULL');
insert into public.doc201_import_batches (id, status, commit_plan, commit_started_at) values
  ('d0c20800-0000-4000-a000-0000000000c1', 'preview', '{}'::jsonb, '2026-10-30 10:00:00+00');
select public.doc201_apply_import_writes(jsonb_build_object('batchId', 'd0c20800-0000-4000-a000-0000000000c1', 'claimedAt', '2026-10-30 10:00:00+00'::timestamptz,
  'userId', pg_temp.usr(), 'lescTypeId', pg_temp.tl(), 'recordWrites', '[]'::jsonb, 'licenseWrites', '[]'::jsonb,
  'events', jsonb_build_array(jsonb_build_object('employeeId', pg_temp.eid(136), 'documentTypeId', pg_temp.tl(), 'kind', 'renewed',
                                                 'oldExpiry', '2026-10-01', 'newExpiry', '2031-12-10')),
  'confirmSubmissionIds', '[]'::jsonb));
select ok(pg_temp.evn(136, pg_temp.tl()) = 1 and pg_temp.nid(136) = 'null', '7bc. doc201_apply_import_writes: the import event''s new_issue_date is NULL');

select * from finish();
rollback;
