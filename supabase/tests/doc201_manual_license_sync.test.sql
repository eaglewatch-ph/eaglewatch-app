-- Proof for migration 20261105140000_doc201_manual_license_sync.sql (a hand Security License write syncs the licence expiry).
-- Run by `supabase test db`; everything rolls back, synthetic fixtures only (.invalid address, fixed UUIDs).
--
-- Under test: doc201_manual_record_write after the licence sync. An insert, or a same-type update, of a Security License record
-- whose new expiry is NOT NULL and differs from the record's previous expiry, sent with p.prev_license = {expiry_date} (a JSON
-- object), also writes employees.license_expiry_date and ONE manual_edit event on the Security License type, in the same
-- transaction; a licence that moved since the dialog opened RAISES doc201_license_changed (P0001) and rolls the record back too.
--
-- Employees are numbered: pg_temp.eid(n). TL = the Security License type (the seeded document_types row, key security_license),
-- TA / TB are record-backed 201 types listed in doc201_type_ids.
-- Sections: 1 grants + definition   2 insert   3 update   4 delete   5 CAS (prev_license)   6 no-sync cases   7 type change guard
--           8 event plan (LESC in doc201_type_ids)   9 doc201_is_renewal on hand licence renewals   10 pending stub
--           11 forced event failure rolls back record AND employee   12 stamps
-- The cross-session orderings (waiting on the employee lock) are proved by scripts/sql-arms/20261105140000-license-sync-race.mjs.
begin;
create extension if not exists pgtap with schema extensions;
select plan(88);

-- ---- fixtures, created as the privileged connection ------------------------------------------------------------------
insert into auth.users (id, email, aud, role) values
  ('d0c20700-0000-4000-8000-0000000000a1', 'pgtap-dmls-admin@pgtap.invalid', 'authenticated', 'authenticated');
insert into public.clients (id, name) values ('d0c20700-0000-4000-8000-0000000000d1', 'pgTAP DMLS Client');
insert into public.detachments (id, name, area, city, client_id, start_date) values
  ('d0c20700-0000-4000-8000-000000000001', 'pgTAP DMLS D1', 'NCR', 'Pgtap City', 'd0c20700-0000-4000-8000-0000000000d1', '2025-01-01');
insert into public.document_types (id, key, label) values
  ('d0c20700-0000-4000-8000-00000000a001', 'pgtap_dmls_a', 'pgTAP DMLS A'),
  ('d0c20700-0000-4000-8000-00000000a002', 'pgtap_dmls_b', 'pgTAP DMLS B');

create function pg_temp.eid(n int) returns uuid language sql immutable as
  $$ select ('d0c20700-0000-4000-8000-' || lpad(to_hex(n), 12, '0'))::uuid $$;
create function pg_temp.ta() returns uuid language sql immutable as $$ select 'd0c20700-0000-4000-8000-00000000a001'::uuid $$;
create function pg_temp.tb() returns uuid language sql immutable as $$ select 'd0c20700-0000-4000-8000-00000000a002'::uuid $$;
create function pg_temp.tl() returns uuid language sql stable as $$ select id from public.document_types where key = 'security_license' $$;
create function pg_temp.usr() returns uuid language sql immutable as $$ select 'd0c20700-0000-4000-8000-0000000000a1'::uuid $$;
-- doc201_type_ids as the app sends it: the record-backed types only (never the Security License)
create function pg_temp.ids() returns jsonb language sql stable as $$ select jsonb_build_array(pg_temp.ta(), pg_temp.tb()) $$;

insert into public.employees (id, employee_type, status, detachment_id, first_name, last_name)
select pg_temp.eid(n), 'guard', 'on_duty', 'd0c20700-0000-4000-8000-000000000001'::uuid, 'pgtap', 'dmls-' || n
  from generate_series(1, 40) n;

-- Payload builders. prevlic = the prev_license object ({expiry_date}); SQL NULL = the key is ABSENT (the old app).
create function pg_temp.pl(d date) returns jsonb language sql immutable as $$ select jsonb_build_object('expiry_date', d) $$;
create function pg_temp.ins(emp int, typ uuid, expiry date, prevlic jsonb default null, ids jsonb default null) returns jsonb language sql as $$
  select jsonb_build_object('op', 'insert', 'doc201_type_ids', coalesce(ids, pg_temp.ids()), 'employee_id', pg_temp.eid(emp),
    'row', jsonb_build_object('document_type_id', typ, 'document_number', 'N-1', 'issue_date', null, 'expiry_date', expiry,
                              'remarks', null, 'updated_by', pg_temp.usr(), 'created_by', pg_temp.usr()))
    || case when prevlic is not null then jsonb_build_object('prev_license', prevlic) else '{}'::jsonb end
$$;
create function pg_temp.upd(rid uuid, emp int, prev_typ uuid, prev_exp date, typ uuid, expiry date, prevlic jsonb default null,
                            ids jsonb default null, num text default 'N-2') returns jsonb language sql as $$
  select jsonb_build_object('op', 'update', 'doc201_type_ids', coalesce(ids, pg_temp.ids()), 'id', rid, 'reset_reminders', false,
    'prev', jsonb_build_object('employee_id', pg_temp.eid(emp), 'document_type_id', prev_typ, 'expiry_date', prev_exp),
    'row', jsonb_build_object('document_type_id', typ, 'document_number', num, 'issue_date', null, 'expiry_date', expiry,
                              'remarks', 'edited', 'updated_by', pg_temp.usr()))
    || case when prevlic is not null then jsonb_build_object('prev_license', prevlic) else '{}'::jsonb end
$$;
create function pg_temp.del(rid uuid, prevlic jsonb default null) returns jsonb language sql as $$
  select jsonb_build_object('op', 'delete', 'doc201_type_ids', pg_temp.ids(), 'id', rid)
    || case when prevlic is not null then jsonb_build_object('prev_license', prevlic) else '{}'::jsonb end
$$;
create function pg_temp.rid(emp int, typ uuid) returns uuid language sql as
  $$ select id from public.employee_document_records where employee_id = pg_temp.eid(emp) and document_type_id = typ $$;
create function pg_temp.exp(emp int, typ uuid) returns date language sql as
  $$ select expiry_date from public.employee_document_records where employee_id = pg_temp.eid(emp) and document_type_id = typ $$;
create function pg_temp.num(emp int, typ uuid) returns text language sql as
  $$ select document_number from public.employee_document_records where employee_id = pg_temp.eid(emp) and document_type_id = typ $$;
create function pg_temp.lic(emp int) returns date language sql as $$ select license_expiry_date from public.employees where id = pg_temp.eid(emp) $$;
create function pg_temp.evn(emp int, typ uuid) returns bigint language sql as
  $$ select count(*) from public.employee_document_events where employee_id = pg_temp.eid(emp) and document_type_id = typ $$;
create function pg_temp.lastev(emp int, typ uuid) returns public.employee_document_events language sql as
  $$ select e from public.employee_document_events e where e.employee_id = pg_temp.eid(emp) and e.document_type_id = typ
      order by e.created_at desc, e.id limit 1 $$;
create function pg_temp.setlic(emp int, d date) returns void language sql as $$ update public.employees set license_expiry_date = d where id = pg_temp.eid(emp) $$;
create function pg_temp.mkrec(emp int, typ uuid, d date, num text default 'OLD') returns void language sql as
  $$ insert into public.employee_document_records (employee_id, document_type_id, document_number, expiry_date) values (pg_temp.eid(emp), typ, num, d) $$;
create table pg_temp.res (name text primary key, j jsonb);
create function pg_temp.run(nm text, p jsonb) returns jsonb language plpgsql as $$
declare r jsonb;
begin
  r := public.doc201_manual_record_write(p);
  insert into pg_temp.res values (nm, r) on conflict (name) do update set j = excluded.j;
  return r;
end $$;
create function pg_temp.j(nm text) returns jsonb language sql as $$ select j from pg_temp.res where name = nm $$;
create function pg_temp.callsql(p jsonb) returns text language sql as $$ select format('select public.doc201_manual_record_write(%L::jsonb)', p) $$;

-- ---- 1. grants + definition -------------------------------------------------------------------------------------------
select ok(not has_function_privilege('anon', 'public.doc201_manual_record_write(jsonb)', 'EXECUTE'), '1a. anon cannot execute the function');
select ok(not has_function_privilege('authenticated', 'public.doc201_manual_record_write(jsonb)', 'EXECUTE'), '1b. authenticated cannot execute the function');
select ok(has_function_privilege('service_role', 'public.doc201_manual_record_write(jsonb)', 'EXECUTE'), '1c. service_role can execute the function');
select ok(not exists (select 1 from pg_proc p, aclexplode(p.proacl) a
                       where p.oid = 'public.doc201_manual_record_write(jsonb)'::regprocedure and a.grantee = 0),
          '1d. PUBLIC has no EXECUTE');
select ok((select prosecdef from pg_proc where oid = 'public.doc201_manual_record_write(jsonb)'::regprocedure), '1e. SECURITY DEFINER');
select ok((select provolatile = 'v' from pg_proc where oid = 'public.doc201_manual_record_write(jsonb)'::regprocedure), '1f. VOLATILE');
select ok((select proconfig @> array['search_path=public'] and proconfig @> array['lock_timeout=10s'] and proconfig @> array['statement_timeout=30s']
             from pg_proc where oid = 'public.doc201_manual_record_write(jsonb)'::regprocedure),
          '1g. search_path / lock_timeout / statement_timeout pinned');
select ok((select prosrc like '%-- BEGIN doc201-license-sync%' and prosrc like '%doc201_license_changed%' and prosrc like '%doc201_lesc_type_change%'
             from pg_proc where oid = 'public.doc201_manual_record_write(jsonb)'::regprocedure),
          '1h. the live body is the licence-sync body');
select ok((select obj_description('public.doc201_manual_record_write(jsonb)'::regprocedure, 'pg_proc') like '%Licence sync (20261105140000)%'),
          '1i. the function comment describes the sync rule');
set local role anon;
select throws_ok($$ select public.doc201_manual_record_write('{}'::jsonb) $$, '42501', null, '1j. anon is refused at the door');
reset role;
set local role authenticated;
select throws_ok($$ select public.doc201_manual_record_write('{}'::jsonb) $$, '42501', null, '1k. authenticated is refused at the door');
reset role;

-- ---- 2. insert ---------------------------------------------------------------------------------------------------------
-- e1: licence NULL, prev_license {expiry_date: null} (a NULL baseline is a REAL baseline) => syncs
select lives_ok($$ select pg_temp.run('i1', pg_temp.ins(1, pg_temp.tl(), '2027-03-01', pg_temp.pl(null))) $$,
  '2a. insert of a dated Security License record with prev_license {expiry_date: null} and a NULL licence succeeds');
select ok(pg_temp.j('i1')->>'license_synced' = 'true' and (pg_temp.j('i1')->>'events')::int = 1 and pg_temp.lic(1) = '2027-03-01'
          and pg_temp.exp(1, pg_temp.tl()) = '2027-03-01',
          '2b. ...license_synced true, 1 event, the licence and the record hold the new date');
select ok((select kind = 'manual_edit' and old_expiry is null and new_expiry = '2027-03-01' and batch_id is null and submission_id is null
             from pg_temp.lastev(1, pg_temp.tl())) and pg_temp.evn(1, pg_temp.tl()) = 1,
          '2c. ...exactly one manual_edit event on the Security License type: null -> 2027-03-01, no source');
select ok(pg_temp.j('i1')->'row'->>'id' = pg_temp.rid(1, pg_temp.tl())::text and pg_temp.j('i1')->'row'->>'expiry_date' = '2027-03-01',
          '2d. ...the returned row is the stored record');
-- e2: licence 2026-01-01, prev_license matches
select pg_temp.setlic(2, '2026-01-01');
select lives_ok($$ select pg_temp.run('i2', pg_temp.ins(2, pg_temp.tl(), '2027-03-01', pg_temp.pl('2026-01-01'))) $$,
  '2e. insert with prev_license matching the on-file licence succeeds');
select ok(pg_temp.j('i2')->>'license_synced' = 'true' and pg_temp.lic(2) = '2027-03-01'
          and (select old_expiry = '2026-01-01' and new_expiry = '2027-03-01' and kind = 'manual_edit' from pg_temp.lastev(2, pg_temp.tl()))
          and pg_temp.evn(2, pg_temp.tl()) = 1,
          '2f. ...licence updated, one event 2026-01-01 -> 2027-03-01');
-- the employee's other columns are untouched by the sync
select ok((select first_name = 'pgtap' and last_name = 'dmls-2' and status = 'on_duty' from public.employees where id = pg_temp.eid(2)),
          '2g. ...the rest of the employee row is untouched');

-- ---- 3. update ---------------------------------------------------------------------------------------------------------
-- e3: record 2026-01-01, licence 2026-02-02 (differs from the record). Edit the date: the event's old is the LOCKED LICENCE.
select pg_temp.mkrec(3, pg_temp.tl(), '2026-01-01');
select pg_temp.setlic(3, '2026-02-02');
select lives_ok(format($f$ select pg_temp.run('u1', %L::jsonb) $f$,
  pg_temp.upd(pg_temp.rid(3, pg_temp.tl()), 3, pg_temp.tl(), '2026-01-01', pg_temp.tl(), '2027-04-04', pg_temp.pl('2026-02-02'))),
  '3a. update changing the expiry succeeds');
select ok(pg_temp.j('u1')->>'license_synced' = 'true' and (pg_temp.j('u1')->>'events')::int = 1 and pg_temp.lic(3) = '2027-04-04'
          and pg_temp.exp(3, pg_temp.tl()) = '2027-04-04' and pg_temp.num(3, pg_temp.tl()) = 'N-2',
          '3b. ...synced: the licence and the record hold the new date');
select ok((select old_expiry = '2026-02-02' and new_expiry = '2027-04-04' and kind = 'manual_edit' from pg_temp.lastev(3, pg_temp.tl()))
          and pg_temp.evn(3, pg_temp.tl()) = 1,
          '3c. ...one event, old = the licence that was on file (not the record''s old date), new = the new expiry');
-- e4: number only (expiry unchanged), licence NEWER than the record: untouched, no event
select pg_temp.mkrec(4, pg_temp.tl(), '2026-01-01');
select pg_temp.setlic(4, '2026-05-05');
select lives_ok(format($f$ select pg_temp.run('u2', %L::jsonb) $f$,
  pg_temp.upd(pg_temp.rid(4, pg_temp.tl()), 4, pg_temp.tl(), '2026-01-01', pg_temp.tl(), '2026-01-01', pg_temp.pl('2026-05-05'))),
  '3d. update of the number only (prev_license sent) succeeds');
select ok(pg_temp.j('u2')->>'license_synced' = 'false' and (pg_temp.j('u2')->>'events')::int = 0 and pg_temp.lic(4) = '2026-05-05'
          and pg_temp.num(4, pg_temp.tl()) = 'N-2' and pg_temp.evn(4, pg_temp.tl()) = 0,
          '3e. ...the number changed, the (newer) licence is untouched, no event, license_synced false');
-- e5: expiry cleared (update to NULL): licence untouched
select pg_temp.mkrec(5, pg_temp.tl(), '2026-01-01');
select pg_temp.setlic(5, '2026-05-05');
select lives_ok(format($f$ select pg_temp.run('u3', %L::jsonb) $f$,
  pg_temp.upd(pg_temp.rid(5, pg_temp.tl()), 5, pg_temp.tl(), '2026-01-01', pg_temp.tl(), null, pg_temp.pl('2026-05-05'))),
  '3f. update clearing the expiry (prev_license sent) succeeds');
select ok(pg_temp.j('u3')->>'license_synced' = 'false' and (pg_temp.j('u3')->>'events')::int = 0 and pg_temp.lic(5) = '2026-05-05'
          and pg_temp.exp(5, pg_temp.tl()) is null and pg_temp.evn(5, pg_temp.tl()) = 0,
          '3g. ...the record date is cleared, the licence is untouched, no event');

-- ---- 4. delete ---------------------------------------------------------------------------------------------------------
select pg_temp.mkrec(6, pg_temp.tl(), '2026-01-01');
select pg_temp.setlic(6, '2026-05-05');
select lives_ok(format($f$ select pg_temp.run('d1', %L::jsonb) $f$, pg_temp.del(pg_temp.rid(6, pg_temp.tl()), pg_temp.pl('2026-05-05'))),
  '4a. delete of a Security License record (prev_license sent) succeeds');
select ok(pg_temp.j('d1')->>'license_synced' = 'false' and (pg_temp.j('d1')->>'events')::int = 0 and pg_temp.rid(6, pg_temp.tl()) is null
          and pg_temp.lic(6) = '2026-05-05' and pg_temp.evn(6, pg_temp.tl()) = 0,
          '4b. ...the record is gone, the licence is untouched, no event, license_synced false');

-- ---- 5. compare-and-swap on the licence --------------------------------------------------------------------------------
-- e7 insert: licence 2026-05-05, the dialog showed 2026-06-06 => raises, nothing written
select pg_temp.setlic(7, '2026-05-05');
select throws_ok(format($f$ select public.doc201_manual_record_write(%L::jsonb) $f$, pg_temp.ins(7, pg_temp.tl(), '2027-01-01', pg_temp.pl('2026-06-06'))),
                 'P0001', 'doc201_license_changed', '5a. insert: a licence that is not the baseline raises doc201_license_changed (P0001)');
select ok(pg_temp.rid(7, pg_temp.tl()) is null and pg_temp.lic(7) = '2026-05-05' and pg_temp.evn(7, pg_temp.tl()) = 0,
          '5b. ...the record is rolled back, the licence is unchanged, no event');
-- e8 update: baseline {expiry_date: null} but the licence is non-NULL => raises, record unchanged
select pg_temp.mkrec(8, pg_temp.tl(), '2026-01-01');
select pg_temp.setlic(8, '2026-05-05');
select throws_ok(format($f$ select public.doc201_manual_record_write(%L::jsonb) $f$,
  pg_temp.upd(pg_temp.rid(8, pg_temp.tl()), 8, pg_temp.tl(), '2026-01-01', pg_temp.tl(), '2027-01-01', pg_temp.pl(null))),
  'P0001', 'doc201_license_changed', '5c. update: prev_license {expiry_date: null} against a non-NULL licence raises');
select ok(pg_temp.exp(8, pg_temp.tl()) = '2026-01-01' and pg_temp.num(8, pg_temp.tl()) = 'OLD' and pg_temp.lic(8) = '2026-05-05'
          and pg_temp.evn(8, pg_temp.tl()) = 0,
          '5d. ...the record is unchanged (date and number), the licence is unchanged, no event');
-- e9 the other direction: baseline is a date but the licence is NULL => raises
select throws_ok(format($f$ select public.doc201_manual_record_write(%L::jsonb) $f$, pg_temp.ins(9, pg_temp.tl(), '2027-01-01', pg_temp.pl('2026-06-06'))),
                 'P0001', 'doc201_license_changed', '5e. insert: a dated baseline against a NULL licence raises');
select ok(pg_temp.rid(9, pg_temp.tl()) is null and pg_temp.lic(9) is null, '5f. ...nothing written');
-- e10: the mismatch error is the ONLY message (no licence value leaks into it)
select throws_ok(format($f$ select public.doc201_manual_record_write(%L::jsonb) $f$, pg_temp.ins(10, pg_temp.tl(), '2027-01-01', pg_temp.pl('2026-06-06'))),
                 'P0001', 'doc201_license_changed', '5g. the message is exactly doc201_license_changed');
-- e11: the record CAS misses (wrong prev expiry): {"row": null}, no raise even with a stale prev_license, nothing locked or written
select pg_temp.mkrec(11, pg_temp.tl(), '2026-01-01');
select pg_temp.setlic(11, '2026-05-05');
select lives_ok(format($f$ select pg_temp.run('cm', %L::jsonb) $f$,
  pg_temp.upd(pg_temp.rid(11, pg_temp.tl()), 11, pg_temp.tl(), '2025-05-05', pg_temp.tl(), '2027-01-01', pg_temp.pl('2026-06-06'))),
  '5h. an update whose record compare-and-swap misses returns normally even with a stale prev_license');
select ok(pg_temp.j('cm') = '{"row": null, "events": 0}'::jsonb and pg_temp.exp(11, pg_temp.tl()) = '2026-01-01' and pg_temp.lic(11) = '2026-05-05'
          and pg_temp.evn(11, pg_temp.tl()) = 0, '5i. ...{"row": null, "events": 0}, nothing written');

-- ---- 6. cases that do NOT sync ------------------------------------------------------------------------------------------
-- e12: prev_license ABSENT (the old app): the record is written exactly as before, the licence is untouched, no event
select pg_temp.setlic(12, '2026-05-05');
select lives_ok($$ select pg_temp.run('n1', pg_temp.ins(12, pg_temp.tl(), '2027-01-01')) $$, '6a. insert without prev_license succeeds');
select ok(pg_temp.j('n1')->>'license_synced' = 'false' and (pg_temp.j('n1')->>'events')::int = 0 and pg_temp.exp(12, pg_temp.tl()) = '2027-01-01'
          and pg_temp.lic(12) = '2026-05-05' and pg_temp.evn(12, pg_temp.tl()) = 0,
          '6b. ...record written, licence untouched, no event, license_synced false (old-app compatibility)');
-- e13: prev_license present but not an object (JSON null): no sync
select pg_temp.setlic(13, '2026-05-05');
select lives_ok($$ select pg_temp.run('n2', pg_temp.ins(13, pg_temp.tl(), '2027-01-01') || '{"prev_license": null}'::jsonb) $$,
  '6c. insert with prev_license = JSON null succeeds');
select ok(pg_temp.j('n2')->>'license_synced' = 'false' and pg_temp.lic(13) = '2026-05-05' and pg_temp.evn(13, pg_temp.tl()) = 0,
          '6d. ...no sync (only an object is a baseline)');
select lives_ok($$ select pg_temp.run('n3', pg_temp.ins(14, pg_temp.tl(), '2027-01-01') || '{"prev_license": "2026-05-05"}'::jsonb) $$,
  '6e. insert with prev_license = a bare string succeeds');
select ok(pg_temp.j('n3')->>'license_synced' = 'false' and pg_temp.lic(14) is null and pg_temp.evn(14, pg_temp.tl()) = 0, '6f. ...no sync');
-- e15: the new date equals the licence already on file: record written, no licence write, no event, no raise (even with a stale baseline)
select pg_temp.setlic(15, '2027-01-01');
select lives_ok($$ select pg_temp.run('n4', pg_temp.ins(15, pg_temp.tl(), '2027-01-01', pg_temp.pl('2026-01-01'))) $$,
  '6g. insert whose date equals the licence on file succeeds (even with a stale baseline)');
select ok(pg_temp.j('n4')->>'license_synced' = 'false' and (pg_temp.j('n4')->>'events')::int = 0 and pg_temp.exp(15, pg_temp.tl()) = '2027-01-01'
          and pg_temp.lic(15) = '2027-01-01' and pg_temp.evn(15, pg_temp.tl()) = 0,
          '6h. ...record written, no licence write, no event, license_synced false');
-- e16: insert without an expiry (NULL): nothing to sync
select pg_temp.setlic(16, '2026-05-05');
select lives_ok($$ select pg_temp.run('n5', pg_temp.ins(16, pg_temp.tl(), null, pg_temp.pl('2026-05-05'))) $$, '6i. insert without an expiry succeeds');
select ok(pg_temp.j('n5')->>'license_synced' = 'false' and pg_temp.lic(16) = '2026-05-05' and pg_temp.evn(16, pg_temp.tl()) = 0
          and pg_temp.rid(16, pg_temp.tl()) is not null, '6j. ...record written, licence untouched, no event');
-- e17: a NON-Security-License type with prev_license sent: the normal event on its own type, the licence untouched
select pg_temp.setlic(17, '2026-05-05');
select lives_ok($$ select pg_temp.run('n6', pg_temp.ins(17, pg_temp.ta(), '2027-01-01', pg_temp.pl('2026-05-05'))) $$,
  '6k. insert of a record-backed type with prev_license sent succeeds');
select ok(pg_temp.j('n6')->>'license_synced' = 'false' and (pg_temp.j('n6')->>'events')::int = 1 and pg_temp.lic(17) = '2026-05-05'
          and pg_temp.evn(17, pg_temp.ta()) = 1 and pg_temp.evn(17, pg_temp.tl()) = 0,
          '6l. ...one event on its own type, the licence untouched, no licence-type event');
-- e18: same-type update where the record date is unchanged but the licence is stale: no sync (a stale record never moves the licence)
select pg_temp.mkrec(18, pg_temp.tl(), '2027-09-09');
select pg_temp.setlic(18, '2026-05-05');
select lives_ok(format($f$ select pg_temp.run('n7', %L::jsonb) $f$,
  pg_temp.upd(pg_temp.rid(18, pg_temp.tl()), 18, pg_temp.tl(), '2027-09-09', pg_temp.tl(), '2027-09-09', pg_temp.pl('2026-05-05'))),
  '6m. a same-date update on a record whose date differs from the licence succeeds');
select ok(pg_temp.j('n7')->>'license_synced' = 'false' and pg_temp.lic(18) = '2026-05-05' and pg_temp.evn(18, pg_temp.tl()) = 0,
          '6n. ...no sync (the date was not edited)');

-- ---- 7. a type change into or out of Security License is refused ---------------------------------------------------------
select pg_temp.mkrec(19, pg_temp.ta(), '2026-01-01');
select throws_ok(format($f$ select public.doc201_manual_record_write(%L::jsonb) $f$,
  pg_temp.upd(pg_temp.rid(19, pg_temp.ta()), 19, pg_temp.ta(), '2026-01-01', pg_temp.tl(), '2027-01-01', pg_temp.pl(null))),
  '22023', 'doc201_lesc_type_change', '7a. a type change INTO Security License raises doc201_lesc_type_change (22023)');
select ok(pg_temp.exp(19, pg_temp.ta()) = '2026-01-01' and pg_temp.rid(19, pg_temp.tl()) is null and pg_temp.lic(19) is null
          and pg_temp.evn(19, pg_temp.ta()) = 0 and pg_temp.evn(19, pg_temp.tl()) = 0,
          '7b. ...nothing moved, no event, the licence is untouched');
select pg_temp.mkrec(20, pg_temp.tl(), '2026-01-01');
select throws_ok(format($f$ select public.doc201_manual_record_write(%L::jsonb) $f$,
  pg_temp.upd(pg_temp.rid(20, pg_temp.tl()), 20, pg_temp.tl(), '2026-01-01', pg_temp.ta(), '2027-01-01')),
  '22023', 'doc201_lesc_type_change', '7c. a type change OUT OF Security License raises doc201_lesc_type_change (22023)');
select ok(pg_temp.exp(20, pg_temp.tl()) = '2026-01-01' and pg_temp.rid(20, pg_temp.ta()) is null and pg_temp.evn(20, pg_temp.tl()) = 0,
          '7d. ...the record is still on Security License, no event');
select pg_temp.mkrec(21, pg_temp.ta(), '2026-01-01');
select lives_ok(format($f$ select pg_temp.run('t1', %L::jsonb) $f$,
  pg_temp.upd(pg_temp.rid(21, pg_temp.ta()), 21, pg_temp.ta(), '2026-01-01', pg_temp.tb(), '2027-01-01', pg_temp.pl(null))),
  '7e. a type change between two other types is unaffected by the guard (prev_license ignored)');
select ok((pg_temp.j('t1')->>'events')::int = 2 and pg_temp.j('t1')->>'license_synced' = 'false' and pg_temp.lic(21) is null,
          '7f. ...two events as before, license_synced false');

-- ---- 8. the Security License id in doc201_type_ids never doubles the event ------------------------------------------------
select pg_temp.setlic(22, '2026-05-05');
select lives_ok($$ select pg_temp.run('p1', pg_temp.ins(22, pg_temp.tl(), '2027-01-01', pg_temp.pl('2026-05-05'),
                                       jsonb_build_array(pg_temp.ta(), pg_temp.tb(), pg_temp.tl()))) $$,
  '8a. insert with the Security License id listed in doc201_type_ids succeeds');
select ok(pg_temp.evn(22, pg_temp.tl()) = 1 and (pg_temp.j('p1')->>'events')::int = 1 and pg_temp.j('p1')->>'license_synced' = 'true'
          and pg_temp.lic(22) = '2027-01-01',
          '8b. ...still exactly one event (the sync''s), counted once, licence synced');
select pg_temp.setlic(23, '2026-05-05');
select lives_ok($$ select pg_temp.run('p2', pg_temp.ins(23, pg_temp.tl(), '2027-01-01', null,
                                       jsonb_build_array(pg_temp.ta(), pg_temp.tb(), pg_temp.tl()))) $$,
  '8c. insert with the Security License id listed and NO prev_license succeeds');
select ok(pg_temp.evn(23, pg_temp.tl()) = 0 and (pg_temp.j('p2')->>'events')::int = 0 and pg_temp.lic(23) = '2026-05-05',
          '8d. ...no event at all (the record-event plan skips the licence type), licence untouched');
-- the same through an update and through a delete
select pg_temp.mkrec(24, pg_temp.tl(), '2026-01-01');
select pg_temp.setlic(24, '2026-02-02');
select lives_ok(format($f$ select pg_temp.run('p3', %L::jsonb) $f$,
  pg_temp.upd(pg_temp.rid(24, pg_temp.tl()), 24, pg_temp.tl(), '2026-01-01', pg_temp.tl(), '2027-01-01', pg_temp.pl('2026-02-02'),
              jsonb_build_array(pg_temp.ta(), pg_temp.tl()))),
  '8e. update with the Security License id listed succeeds');
select ok(pg_temp.evn(24, pg_temp.tl()) = 1 and pg_temp.lic(24) = '2027-01-01', '8f. ...exactly one event, licence synced');
select lives_ok(format($f$ select pg_temp.run('p4', %L::jsonb) $f$, (pg_temp.del(pg_temp.rid(24, pg_temp.tl()))) || jsonb_build_object('doc201_type_ids', jsonb_build_array(pg_temp.tl()))),
  '8g. delete with the Security License id listed succeeds');
select ok(pg_temp.evn(24, pg_temp.tl()) = 1 and pg_temp.lic(24) = '2027-01-01', '8h. ...no delete event for the licence type, licence untouched');

-- ---- 9. doc201_is_renewal on hand licence renewals -----------------------------------------------------------------------
-- e25: an EXPIRED licence renewed by hand to the future => a renewal in the lists
select pg_temp.mkrec(25, pg_temp.tl(), '2020-01-01');
select pg_temp.setlic(25, '2020-01-01');
select lives_ok(format($f$ select pg_temp.run('r1', %L::jsonb) $f$,
  pg_temp.upd(pg_temp.rid(25, pg_temp.tl()), 25, pg_temp.tl(), '2020-01-01', pg_temp.tl(), (current_date + 400), pg_temp.pl('2020-01-01'))),
  '9a. a hand renewal of an expired licence succeeds');
select ok((select public.doc201_is_renewal(e) from pg_temp.lastev(25, pg_temp.tl()) e), '9b. ...doc201_is_renewal is true for its event');
-- e26: a licence that has NOT expired moved forward by hand => an edit, not a renewal
select pg_temp.setlic(26, current_date + 100);
select lives_ok($$ select pg_temp.run('r2', pg_temp.ins(26, pg_temp.tl(), current_date + 500, pg_temp.pl(current_date + 100))) $$,
  '9c. a hand edit of a licence that is still valid succeeds');
select ok(not (select public.doc201_is_renewal(e) from pg_temp.lastev(26, pg_temp.tl()) e), '9d. ...doc201_is_renewal is false (old is not before the day)');
-- Manila-midnight boundary: the edit's Manila day D decides. old = 2026-11-04, new = 2026-11-05.
--   created_at 2026-11-05 15:59:59Z = Manila 2026-11-05 23:59:59 => D = 11-05, new >= D => renewal
--   created_at 2026-11-05 16:00:00Z = Manila 2026-11-06 00:00:00 => D = 11-06, new <  D => not a renewal
select pg_temp.setlic(27, '2026-11-04');
select pg_temp.run('b1', pg_temp.ins(27, pg_temp.tl(), '2026-11-05', pg_temp.pl('2026-11-04')));
update public.employee_document_events set created_at = '2026-11-05 15:59:59+00'
 where employee_id = pg_temp.eid(27) and document_type_id = pg_temp.tl();
select ok((select old_expiry = '2026-11-04' and new_expiry = '2026-11-05' and kind = 'manual_edit' from pg_temp.lastev(27, pg_temp.tl())),
          '9e. boundary fixture: the licence event is manual_edit 2026-11-04 -> 2026-11-05');
select ok((select public.doc201_is_renewal(e) from pg_temp.lastev(27, pg_temp.tl()) e), '9f. at 15:59:59Z (Manila 23:59:59 on 11-05) it IS a renewal');
select pg_temp.setlic(28, '2026-11-04');
select pg_temp.run('b2', pg_temp.ins(28, pg_temp.tl(), '2026-11-05', pg_temp.pl('2026-11-04')));
update public.employee_document_events set created_at = '2026-11-05 16:00:00+00'
 where employee_id = pg_temp.eid(28) and document_type_id = pg_temp.tl();
select ok(not (select public.doc201_is_renewal(e) from pg_temp.lastev(28, pg_temp.tl()) e), '9g. at 16:00:00Z (Manila midnight, 11-06) it is NOT a renewal');

-- ---- 10. a pending renewal stub (NULL expiry + marker) ---------------------------------------------------------------------
insert into public.doc201_renewal_submissions (id, employee_id, document_type_id, status, proposed_expiry, file_path, submitted_by) values
  ('d0c20700-0000-4000-8000-0000000000c1', pg_temp.eid(29), pg_temp.tl(), 'pending', '2027-06-01', 'pgtap/dmls-29.pdf', pg_temp.usr());
insert into public.employee_document_records (employee_id, document_type_id, document_number, expiry_date, pending_renewal_id, guard_last_nudged_at) values
  (pg_temp.eid(29), pg_temp.tl(), null, null, 'd0c20700-0000-4000-8000-0000000000c1', '2026-10-01 00:00:00+00');
select pg_temp.setlic(29, '2026-01-01');
select lives_ok(format($f$ select pg_temp.run('s1', %L::jsonb) $f$,
  pg_temp.upd(pg_temp.rid(29, pg_temp.tl()), 29, pg_temp.tl(), null, pg_temp.tl(), '2027-02-02', pg_temp.pl('2026-01-01'))),
  '10a. a hand expiry edit of a pending renewal stub succeeds');
select ok(pg_temp.j('s1')->>'license_synced' = 'true' and pg_temp.lic(29) = '2027-02-02' and pg_temp.exp(29, pg_temp.tl()) = '2027-02-02'
          and (select old_expiry = '2026-01-01' and new_expiry = '2027-02-02' and kind = 'manual_edit' from pg_temp.lastev(29, pg_temp.tl()))
          and pg_temp.evn(29, pg_temp.tl()) = 1,
          '10b. ...the licence is synced and one manual_edit event is written (old = the licence)');
select ok((select pending_renewal_id = 'd0c20700-0000-4000-8000-0000000000c1' and guard_last_nudged_at = '2026-10-01 00:00:00+00'
             from public.employee_document_records where employee_id = pg_temp.eid(29) and document_type_id = pg_temp.tl()),
          '10c. ...the pending marker (and the nudge cooldown) is preserved on the record');

-- ---- 11. a forced event-insert failure rolls back the record AND the employee -------------------------------------------------
create function pg_temp.dmls_boom() returns trigger language plpgsql as $$ begin raise exception 'pgtap: event refused' using errcode = 'P0001'; end $$;
do $do$
begin
  execute format('create trigger dmls_boom before insert on public.employee_document_events for each row when (new.document_type_id = %L) execute function pg_temp.dmls_boom()',
                 (select id from public.document_types where key = 'security_license'));
end $do$;
select pg_temp.mkrec(30, pg_temp.tl(), '2026-01-01');
select pg_temp.setlic(30, '2026-02-02');
select throws_ok(format($f$ select public.doc201_manual_record_write(%L::jsonb) $f$,
  pg_temp.upd(pg_temp.rid(30, pg_temp.tl()), 30, pg_temp.tl(), '2026-01-01', pg_temp.tl(), '2027-01-01', pg_temp.pl('2026-02-02'))),
  'P0001', 'pgtap: event refused', '11a. update: a failing licence event fails the call');
select ok(pg_temp.exp(30, pg_temp.tl()) = '2026-01-01' and pg_temp.num(30, pg_temp.tl()) = 'OLD',
          '11b. ...the RECORD is rolled back (date and number unchanged)');
select ok(pg_temp.lic(30) = '2026-02-02' and pg_temp.evn(30, pg_temp.tl()) = 0, '11c. ...the EMPLOYEE licence is rolled back, no event exists');
select pg_temp.setlic(31, '2026-02-02');
select throws_ok(format($f$ select public.doc201_manual_record_write(%L::jsonb) $f$, pg_temp.ins(31, pg_temp.tl(), '2027-01-01', pg_temp.pl('2026-02-02'))),
                 'P0001', 'pgtap: event refused', '11d. insert: a failing licence event fails the call');
select ok(pg_temp.rid(31, pg_temp.tl()) is null and pg_temp.lic(31) = '2026-02-02' and pg_temp.evn(31, pg_temp.tl()) = 0,
          '11e. ...no record, the licence is unchanged, no event');
drop trigger dmls_boom on public.employee_document_events;
select lives_ok($$ select pg_temp.run('f1', pg_temp.ins(31, pg_temp.tl(), '2027-01-01', pg_temp.pl('2026-02-02'))) $$,
  '11f. control: with the trigger gone the same insert succeeds');
select ok(pg_temp.lic(31) = '2027-01-01' and pg_temp.evn(31, pg_temp.tl()) = 1, '11g. ...and syncs');

-- ---- 12. stamps: the licence event follows the per-employee+type high-water ---------------------------------------------------
-- two syncs in a row on one employee: two events, strictly increasing stamps, each old = the licence at the time
select pg_temp.setlic(32, '2026-01-01');
select pg_temp.run('h1', pg_temp.ins(32, pg_temp.tl(), '2027-01-01', pg_temp.pl('2026-01-01')));
select pg_temp.run('h2', pg_temp.upd(pg_temp.rid(32, pg_temp.tl()), 32, pg_temp.tl(), '2027-01-01', pg_temp.tl(), '2028-01-01', pg_temp.pl('2027-01-01')));
select ok((select count(*) = 2 and count(distinct created_at) = 2
                  and (array_agg(old_expiry order by created_at)) = array['2026-01-01', '2027-01-01']::date[]
                  and (array_agg(new_expiry order by created_at)) = array['2027-01-01', '2028-01-01']::date[]
             from public.employee_document_events where employee_id = pg_temp.eid(32) and document_type_id = pg_temp.tl()),
          '12a. two syncs on one employee leave two events in order (2026->2027, 2027->2028) with distinct stamps');
-- an event for the key already sits in the FUTURE (clock stepped back): the licence event lands exactly 1 microsecond after it
insert into public.doc201_import_batches (id, status) values ('d0c20700-0000-4000-8000-00000000b001', 'committed');
insert into public.employee_document_events (batch_id, employee_id, document_type_id, kind, old_expiry, new_expiry, created_at)
values ('d0c20700-0000-4000-8000-00000000b001', pg_temp.eid(33), pg_temp.tl(), 'renewed', '2025-01-01', '2026-01-01', now() + interval '1 day 0.5 seconds');
select pg_temp.setlic(33, '2026-01-01');
select pg_temp.run('h3', pg_temp.ins(33, pg_temp.tl(), '2027-01-01', pg_temp.pl('2026-01-01')));
select is((select created_at from public.employee_document_events where employee_id = pg_temp.eid(33) and document_type_id = pg_temp.tl() and kind = 'manual_edit'),
          (select created_at + interval '1 microsecond' from public.employee_document_events
            where employee_id = pg_temp.eid(33) and document_type_id = pg_temp.tl() and kind = 'renewed'),
          '12b. monotonic: an event already stamped in the future makes the licence event land at exactly that + 1 microsecond');
select ok((select e2.created_at >= r.updated_at from pg_temp.lastev(32, pg_temp.tl()) e2, public.employee_document_records r
            where r.employee_id = pg_temp.eid(32) and r.document_type_id = pg_temp.tl()),
          '12c. the licence event is stamped no earlier than the record''s updated_at');

-- ---- 13. existing behaviour of the other types is untouched (spot checks; the full proof is doc201_manual_record_write.test.sql) ----
select pg_temp.run('x1', pg_temp.ins(34, pg_temp.ta(), '2027-01-01'));
select ok((select (pg_temp.j('x1')->>'events')::int = 1 and pg_temp.j('x1')->>'license_synced' = 'false' and pg_temp.evn(34, pg_temp.ta()) = 1
                  and pg_temp.j('x1') ? 'license_synced'), '13a. an insert of a record-backed type: 1 event, license_synced false');
select pg_temp.run('x2', pg_temp.del(pg_temp.rid(34, pg_temp.ta())));
select ok((pg_temp.j('x2')->>'events')::int = 1 and pg_temp.j('x2')->>'license_synced' = 'false', '13b. its delete: 1 event, license_synced false');
select ok(public.doc201_manual_record_write(pg_temp.upd(pg_temp.eid(35), 35, pg_temp.ta(), '2026-01-01', pg_temp.ta(), '2027-01-01'))
          = '{"row": null, "events": 0}'::jsonb, '13c. a miss still returns exactly {"row": null, "events": 0}');
select throws_ok($$ select public.doc201_manual_record_write('{"op":"nope"}'::jsonb) $$, '22023', 'doc201_manual_record_write: invalid op',
                 '13d. an invalid op still raises 22023');

select * from finish();
rollback;
