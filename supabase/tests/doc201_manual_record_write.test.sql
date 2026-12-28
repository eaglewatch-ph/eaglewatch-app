-- Proof for doc201_manual_record_write (migration 20261103120000_doc201_manual_record_write.sql).
-- Run by `supabase test db`; everything rolls back, synthetic fixtures only (.invalid address, fixed UUIDs).
--
-- Under test: a hand edit of a 201 record (insert / update / delete) and the manual_edit history event(s) it causes are
-- written by ONE function in ONE transaction; updates are compare-and-swap on the previous expiry; the event stamp is a
-- per-employee+type high-water; an event-insert failure is never swallowed.
--
-- Employees are numbered: pg_temp.eid(n). Types: TA / TB / TC are 201 types, TN is a non-201 type (not in doc201_type_ids).
-- Sections: 1 grants + definition   2 insert   3 update (CAS, type change, reset, files, allowlist)   4 delete
--           5 invalid op + duplicate   6 stamps (ordering, monotonic)   7 an event failure is not swallowed
--           8 delete guard (a pending / approved renewal's marker refuses the delete; stale marker and missing id allowed)
-- The cross-session ordering (waiting on another transaction's lock) is proved by scripts/sql-arms/20261103120000-*.mjs.
begin;
create extension if not exists pgtap with schema extensions;
select plan(91);

-- ---- fixtures, created as the privileged connection ------------------------------------------------------------------
insert into auth.users (id, email, aud, role) values
  ('d0c20400-0000-4000-8000-0000000000a1', 'pgtap-dmrw-admin@pgtap.invalid', 'authenticated', 'authenticated');
insert into public.clients (id, name) values ('d0c20400-0000-4000-8000-0000000000d1', 'pgTAP DMRW Client');
insert into public.detachments (id, name, area, city, client_id, start_date) values
  ('d0c20400-0000-4000-8000-000000000001', 'pgTAP DMRW D1', 'NCR', 'Pgtap City', 'd0c20400-0000-4000-8000-0000000000d1', '2025-01-01');
insert into public.document_types (id, key, label) values
  ('d0c20400-0000-4000-8000-00000000a001', 'pgtap_dmrw_a', 'pgTAP DMRW A'),
  ('d0c20400-0000-4000-8000-00000000a002', 'pgtap_dmrw_b', 'pgTAP DMRW B'),
  ('d0c20400-0000-4000-8000-00000000a003', 'pgtap_dmrw_c', 'pgTAP DMRW C'),
  ('d0c20400-0000-4000-8000-00000000a004', 'pgtap_dmrw_n', 'pgTAP DMRW N (not 201)');
update public.document_types set chase_hard_copy = true, hr_only = false where key like 'pgtap%';  -- these stand for existing types: chased, open to supervisors

create function pg_temp.eid(n int) returns uuid language sql immutable as
  $$ select ('d0c20400-0000-4000-8000-' || lpad(to_hex(n), 12, '0'))::uuid $$;
create function pg_temp.ta() returns uuid language sql immutable as $$ select 'd0c20400-0000-4000-8000-00000000a001'::uuid $$;
create function pg_temp.tb() returns uuid language sql immutable as $$ select 'd0c20400-0000-4000-8000-00000000a002'::uuid $$;
create function pg_temp.tc() returns uuid language sql immutable as $$ select 'd0c20400-0000-4000-8000-00000000a003'::uuid $$;
create function pg_temp.tn() returns uuid language sql immutable as $$ select 'd0c20400-0000-4000-8000-00000000a004'::uuid $$;
create function pg_temp.usr() returns uuid language sql immutable as $$ select 'd0c20400-0000-4000-8000-0000000000a1'::uuid $$;
create function pg_temp.ids() returns jsonb language sql immutable as
  $$ select jsonb_build_array(pg_temp.ta(), pg_temp.tb(), pg_temp.tc()) $$;

insert into public.employees (id, employee_type, status, detachment_id, first_name, last_name)
select pg_temp.eid(n), 'guard', 'on_duty', 'd0c20400-0000-4000-8000-000000000001'::uuid, 'pgtap', 'dmrw-' || n
  from generate_series(1, 30) n;

-- Payload builders. row = the allowlisted columns; extra is merged on top (to add file columns or stray keys).
create function pg_temp.ins(emp int, typ uuid, expiry date, extra jsonb default '{}') returns jsonb language sql as $$
  select jsonb_build_object('op', 'insert', 'doc201_type_ids', pg_temp.ids(), 'employee_id', pg_temp.eid(emp),
    'row', jsonb_build_object('document_type_id', typ, 'document_number', 'N-1', 'issue_date', null, 'expiry_date', expiry,
                              'remarks', null, 'updated_by', pg_temp.usr(), 'created_by', pg_temp.usr()) || extra)
$$;
create function pg_temp.upd(rid uuid, emp int, prev_typ uuid, prev_exp date, typ uuid, expiry date,
                            reset boolean default false, extra jsonb default '{}') returns jsonb language sql as $$
  select jsonb_build_object('op', 'update', 'doc201_type_ids', pg_temp.ids(), 'id', rid, 'reset_reminders', reset,
    'prev', jsonb_build_object('employee_id', pg_temp.eid(emp), 'document_type_id', prev_typ, 'expiry_date', prev_exp),
    'row', jsonb_build_object('document_type_id', typ, 'document_number', 'N-2', 'issue_date', null, 'expiry_date', expiry,
                              'remarks', 'edited', 'updated_by', pg_temp.usr()) || extra)
$$;
create function pg_temp.del(rid uuid) returns jsonb language sql as $$
  select jsonb_build_object('op', 'delete', 'doc201_type_ids', pg_temp.ids(), 'id', rid)
$$;
create function pg_temp.rid(emp int, typ uuid) returns uuid language sql as
  $$ select id from public.employee_document_records where employee_id = pg_temp.eid(emp) and document_type_id = typ $$;
create function pg_temp.exp(emp int, typ uuid) returns date language sql as
  $$ select expiry_date from public.employee_document_records where employee_id = pg_temp.eid(emp) and document_type_id = typ $$;
create function pg_temp.evn(emp int, typ uuid) returns bigint language sql as
  $$ select count(*) from public.employee_document_events where employee_id = pg_temp.eid(emp) and document_type_id = typ $$;
-- newest event of a key (by created_at, then id)
create function pg_temp.lastev(emp int, typ uuid) returns public.employee_document_events language sql as
  $$ select e from public.employee_document_events e where e.employee_id = pg_temp.eid(emp) and e.document_type_id = typ
      order by e.created_at desc, e.id limit 1 $$;
create table pg_temp.res (name text primary key, j jsonb);
create function pg_temp.run(nm text, p jsonb) returns jsonb language plpgsql as $$
declare r jsonb;
begin
  r := public.doc201_manual_record_write(p);
  insert into pg_temp.res values (nm, r) on conflict (name) do update set j = excluded.j;
  return r;
end $$;
create function pg_temp.j(nm text) returns jsonb language sql as $$ select j from pg_temp.res where name = nm $$;

-- ---- 1. grants + definition -------------------------------------------------------------------------------------------
select ok(not has_function_privilege('anon', 'public.doc201_manual_record_write(jsonb)', 'EXECUTE'), '1a. anon cannot execute the function');
select ok(not has_function_privilege('authenticated', 'public.doc201_manual_record_write(jsonb)', 'EXECUTE'), '1b. authenticated cannot execute the function');
select ok(has_function_privilege('service_role', 'public.doc201_manual_record_write(jsonb)', 'EXECUTE'), '1c. service_role can execute the function');
select ok(not exists (select 1 from pg_proc p, aclexplode(p.proacl) a
                       where p.oid = 'public.doc201_manual_record_write(jsonb)'::regprocedure and a.grantee = 0),
          '1d. PUBLIC has no EXECUTE');
select ok((select prosecdef and provolatile = 'v' and proconfig @> array['search_path=public']
                  and proconfig @> array['lock_timeout=10s'] and proconfig @> array['statement_timeout=30s']
             from pg_proc where oid = 'public.doc201_manual_record_write(jsonb)'::regprocedure),
          '1e. SECURITY DEFINER, VOLATILE, search_path / lock_timeout / statement_timeout pinned');
select ok(exists (select 1 from pg_indexes where schemaname = 'public' and indexname = 'idx_ede_employee_type_created'
                    and indexdef like '%(employee_id, document_type_id, created_at DESC)%'),
          '1f. the high-water index exists on (employee_id, document_type_id, created_at desc)');
set local role anon;
select throws_ok($$ select public.doc201_manual_record_write('{}'::jsonb) $$, '42501', null, '1g. anon is refused at the door');
reset role;
set local role authenticated;
select throws_ok($$ select public.doc201_manual_record_write('{}'::jsonb) $$, '42501', null, '1h. authenticated is refused at the door');
reset role;

-- ---- 2. insert ---------------------------------------------------------------------------------------------------------
select lives_ok($$ select pg_temp.run('i1', pg_temp.ins(1, pg_temp.ta(), '2026-06-01')) $$, '2a. insert of a dated 201 record succeeds');
select ok((pg_temp.j('i1')->'row'->>'id') is not null and (pg_temp.j('i1')->>'events')::int = 1
          and pg_temp.j('i1')->'row'->>'employee_id' = pg_temp.eid(1)::text
          and pg_temp.j('i1')->'row'->>'document_type_id' = pg_temp.ta()::text
          and pg_temp.j('i1')->'row'->>'expiry_date' = '2026-06-01' and (pg_temp.j('i1')->'row'->>'updated_at') is not null,
          '2b. it returns the row identity and 1 event');
select ok(pg_temp.j('i1')->'row'->>'id' = pg_temp.rid(1, pg_temp.ta())::text, '2c. ...the returned id is the stored row''s');
select ok((select document_number = 'N-1' and created_by = pg_temp.usr() and updated_by = pg_temp.usr() and reminded_thresholds = '{}'
                  and file_path is null and file_name is null and file_size is null and mime_type is null
             from public.employee_document_records where employee_id = pg_temp.eid(1)),
          '2d. the allowlisted columns are stored, no file columns when the row has no file_path');
select ok((select kind = 'manual_edit' and old_expiry is null and new_expiry = '2026-06-01' and batch_id is null and submission_id is null
             from pg_temp.lastev(1, pg_temp.ta())), '2e. the event is manual_edit null -> 2026-06-01 with no source');
select ok((select e.created_at >= r.updated_at from pg_temp.lastev(1, pg_temp.ta()) e, public.employee_document_records r
            where r.employee_id = pg_temp.eid(1)), '2f. the event is stamped no earlier than the record''s updated_at');
select lives_ok($$ select pg_temp.run('i2', pg_temp.ins(2, pg_temp.tn(), '2026-06-01')) $$, '2g. insert of a dated NON-201 record succeeds');
select ok((pg_temp.j('i2')->>'events')::int = 0 and pg_temp.evn(2, pg_temp.tn()) = 0 and pg_temp.exp(2, pg_temp.tn()) = '2026-06-01',
          '2h. ...the record is written, no event');
select lives_ok($$ select pg_temp.run('i3', pg_temp.ins(3, pg_temp.ta(), null)) $$, '2i. insert of an undated 201 record succeeds');
select ok((pg_temp.j('i3')->>'events')::int = 0 and pg_temp.evn(3, pg_temp.ta()) = 0 and pg_temp.rid(3, pg_temp.ta()) is not null,
          '2j. ...the record is written, no event');
select lives_ok($$ select pg_temp.run('i4', pg_temp.ins(4, pg_temp.ta(), '2026-07-01',
    '{"file_path":"pgtap/dmrw-4.pdf","file_name":"dmrw-4.pdf","file_size":1234,"mime_type":"application/pdf"}')) $$,
  '2k. insert with file columns succeeds');
select ok((select file_path = 'pgtap/dmrw-4.pdf' and file_name = 'dmrw-4.pdf' and file_size = 1234 and mime_type = 'application/pdf'
             from public.employee_document_records where employee_id = pg_temp.eid(4)), '2l. ...the four file columns are stored');
select lives_ok($$ select pg_temp.run('i5', pg_temp.ins(5, pg_temp.ta(), '2026-07-01', '{"updated_at":"2001-01-01T00:00:00Z","reminded_thresholds":[7,14],"employee_id":"d0c20400-0000-4000-8000-000000000009","id":"d0c20400-0000-4000-8000-0000000000ff"}')) $$,
  '2m. insert with stray keys in row succeeds');
select ok((select reminded_thresholds = '{}' and updated_at > '2020-01-01' and employee_id = pg_temp.eid(5) and id <> 'd0c20400-0000-4000-8000-0000000000ff'
             from public.employee_document_records where employee_id = pg_temp.eid(5) and document_type_id = pg_temp.ta()),
          '2n. ...stray keys (reminded_thresholds, updated_at, employee_id, id) are ignored');

-- ---- 3. update ---------------------------------------------------------------------------------------------------------
-- e10: TA 2026-01-01, reminded {7}, file f10.  CAS hit with an expiry change.
insert into public.employee_document_records (employee_id, document_type_id, document_number, expiry_date, reminded_thresholds, file_path, file_name, file_size, mime_type)
values (pg_temp.eid(10), pg_temp.ta(), 'OLD', '2026-01-01', '{7}', 'pgtap/f10.pdf', 'f10.pdf', 99, 'application/pdf');
select lives_ok(format($f$ select pg_temp.run('u1', %L::jsonb) $f$, pg_temp.upd(pg_temp.rid(10, pg_temp.ta()), 10, pg_temp.ta(), '2026-01-01', pg_temp.ta(), '2026-09-09')),
  '3a. update with a matching previous expiry succeeds');
select ok((pg_temp.j('u1')->>'events')::int = 1 and pg_temp.j('u1')->'row'->>'expiry_date' = '2026-09-09' and pg_temp.exp(10, pg_temp.ta()) = '2026-09-09',
          '3b. ...the record holds the new date, 1 event');
select ok((select kind = 'manual_edit' and old_expiry = '2026-01-01' and new_expiry = '2026-09-09' and batch_id is null and submission_id is null
             from pg_temp.lastev(10, pg_temp.ta())), '3c. ...event old -> new');
select ok((select e.created_at >= r.updated_at from pg_temp.lastev(10, pg_temp.ta()) e, public.employee_document_records r
            where r.employee_id = pg_temp.eid(10) and r.document_type_id = pg_temp.ta()), '3d. ...stamped no earlier than the record''s updated_at');
select ok((select document_number = 'N-2' and remarks = 'edited' and updated_by = pg_temp.usr() and reminded_thresholds = '{7}'
                  and file_path = 'pgtap/f10.pdf' and file_name = 'f10.pdf' and file_size = 99 and mime_type = 'application/pdf'
             from public.employee_document_records where employee_id = pg_temp.eid(10)),
          '3e. ...columns written; reminders kept (reset false) and file columns untouched (row has no file_path)');

-- CAS miss: wrong previous expiry
select lives_ok(format($f$ select pg_temp.run('u2', %L::jsonb) $f$, pg_temp.upd(pg_temp.rid(10, pg_temp.ta()), 10, pg_temp.ta(), '2026-01-01', pg_temp.ta(), '2026-12-12')),
  '3f. update with a STALE previous expiry does not error');
select ok(pg_temp.j('u2') = '{"row": null, "events": 0}'::jsonb, '3g. ...returns row null, 0 events');
select ok(pg_temp.exp(10, pg_temp.ta()) = '2026-09-09' and pg_temp.evn(10, pg_temp.ta()) = 1
          and (select document_number from public.employee_document_records where employee_id = pg_temp.eid(10)) = 'N-2',
          '3h. ...nothing was written (record and events unchanged)');
-- CAS miss: prev NULL while the record has a date
select pg_temp.run('u3', pg_temp.upd(pg_temp.rid(10, pg_temp.ta()), 10, pg_temp.ta(), null, pg_temp.ta(), '2026-12-12'));
select ok(pg_temp.j('u3') = '{"row": null, "events": 0}'::jsonb
          and pg_temp.exp(10, pg_temp.ta()) = '2026-09-09', '3i. CAS miss: prev NULL against a dated record -> row null, nothing written');
-- CAS miss: prev a date while the record is undated, and CAS hit: prev NULL against an undated record
insert into public.employee_document_records (employee_id, document_type_id, expiry_date) values (pg_temp.eid(11), pg_temp.ta(), null);
select pg_temp.run('u4', pg_temp.upd(pg_temp.rid(11, pg_temp.ta()), 11, pg_temp.ta(), '2026-01-01', pg_temp.ta(), '2026-12-12'));
select ok(pg_temp.j('u4') = '{"row": null, "events": 0}'::jsonb
          and pg_temp.exp(11, pg_temp.ta()) is null, '3j. CAS miss: prev date against an undated record -> row null, nothing written');
select pg_temp.run('u5', pg_temp.upd(pg_temp.rid(11, pg_temp.ta()), 11, pg_temp.ta(), null, pg_temp.ta(), '2026-12-12'));
select ok((pg_temp.j('u5')->>'events')::int = 1
          and pg_temp.exp(11, pg_temp.ta()) = '2026-12-12', '3k. CAS hit: prev NULL against an undated record -> written, 1 event');
select ok((select old_expiry is null and new_expiry = '2026-12-12' from pg_temp.lastev(11, pg_temp.ta())), '3l. ...event null -> new');
-- CAS miss: prev names a different employee / type than the stored row
select pg_temp.run('u6', pg_temp.upd(pg_temp.rid(10, pg_temp.ta()), 10, pg_temp.tb(), '2026-09-09', pg_temp.ta(), '2026-12-12'));
select pg_temp.run('u7', pg_temp.upd(pg_temp.rid(10, pg_temp.ta()), 12, pg_temp.ta(), '2026-09-09', pg_temp.ta(), '2026-12-12'));
select ok(pg_temp.j('u6') = '{"row": null, "events": 0}'::jsonb
          and pg_temp.j('u7') = '{"row": null, "events": 0}'::jsonb
          and pg_temp.exp(10, pg_temp.ta()) = '2026-09-09', '3m. CAS miss: prev type or employee differs from the stored row -> row null');
select pg_temp.run('u8', pg_temp.upd('d0c20400-0000-4000-8000-0000000000fe', 10, pg_temp.ta(), '2026-09-09', pg_temp.ta(), '2026-12-12'));
select ok(pg_temp.j('u8') = '{"row": null, "events": 0}'::jsonb,
          '3n. update of a missing id -> row null');

-- Same-expiry edit: remarks change, no event.
select pg_temp.run('u9', pg_temp.upd(pg_temp.rid(10, pg_temp.ta()), 10, pg_temp.ta(), '2026-09-09', pg_temp.ta(), '2026-09-09'));
select ok((pg_temp.j('u9')->>'events')::int = 0
          and pg_temp.evn(10, pg_temp.ta()) = 1 and (select updated_by from public.employee_document_records where employee_id = pg_temp.eid(10)) = pg_temp.usr(),
          '3o. an edit that keeps the expiry writes the record and NO event');
-- Clearing the expiry writes old -> null.
select pg_temp.run('u10', pg_temp.upd(pg_temp.rid(10, pg_temp.ta()), 10, pg_temp.ta(), '2026-09-09', pg_temp.ta(), null));
select ok((pg_temp.j('u10')->>'events')::int = 1
          and (select old_expiry = '2026-09-09' and new_expiry is null from pg_temp.lastev(10, pg_temp.ta())), '3p. clearing the expiry writes old -> null');
-- Non-201 type: update changes the date, no event.
insert into public.employee_document_records (employee_id, document_type_id, expiry_date) values (pg_temp.eid(12), pg_temp.tn(), '2026-01-01');
select pg_temp.run('u11', pg_temp.upd(pg_temp.rid(12, pg_temp.tn()), 12, pg_temp.tn(), '2026-01-01', pg_temp.tn(), '2026-02-02'));
select ok((pg_temp.j('u11')->>'events')::int = 0
          and pg_temp.exp(12, pg_temp.tn()) = '2026-02-02' and pg_temp.evn(12, pg_temp.tn()) = 0, '3q. a non-201 type edit writes the record, no event');

-- Type change A -> B on e13 (A 2026-01-01 -> B 2026-05-05): two events.
insert into public.employee_document_records (employee_id, document_type_id, expiry_date) values (pg_temp.eid(13), pg_temp.ta(), '2026-01-01');
select lives_ok(format($f$ select pg_temp.run('t1', %L::jsonb) $f$, pg_temp.upd(pg_temp.rid(13, pg_temp.ta()), 13, pg_temp.ta(), '2026-01-01', pg_temp.tb(), '2026-05-05')),
  '3r. a type change A -> B succeeds');
select ok((pg_temp.j('t1')->>'events')::int = 2 and pg_temp.j('t1')->'row'->>'document_type_id' = pg_temp.tb()::text
          and pg_temp.rid(13, pg_temp.ta()) is null and pg_temp.exp(13, pg_temp.tb()) = '2026-05-05', '3s. ...the record moved to B, 2 events');
select ok((select old_expiry = '2026-01-01' and new_expiry is null and kind = 'manual_edit' from pg_temp.lastev(13, pg_temp.ta()))
          and (select old_expiry is null and new_expiry = '2026-05-05' and kind = 'manual_edit' from pg_temp.lastev(13, pg_temp.tb())),
          '3t. ...A gets old -> null and B gets null -> new');
-- Type change with an undated old side: only the after event. Type change 201 -> non-201: only the before event.
insert into public.employee_document_records (employee_id, document_type_id, expiry_date) values (pg_temp.eid(14), pg_temp.ta(), null);
select pg_temp.run('t2', pg_temp.upd(pg_temp.rid(14, pg_temp.ta()), 14, pg_temp.ta(), null, pg_temp.tb(), '2026-05-05'));
select ok((pg_temp.j('t2')->>'events')::int = 1
          and pg_temp.evn(14, pg_temp.ta()) = 0 and pg_temp.evn(14, pg_temp.tb()) = 1, '3u. type change from an undated record writes only the after event');
insert into public.employee_document_records (employee_id, document_type_id, expiry_date) values (pg_temp.eid(15), pg_temp.ta(), '2026-01-01');
select pg_temp.run('t3', pg_temp.upd(pg_temp.rid(15, pg_temp.ta()), 15, pg_temp.ta(), '2026-01-01', pg_temp.tn(), '2026-05-05'));
select ok((pg_temp.j('t3')->>'events')::int = 1
          and (select old_expiry = '2026-01-01' and new_expiry is null from pg_temp.lastev(15, pg_temp.ta())) and pg_temp.evn(15, pg_temp.tn()) = 0,
          '3v. type change 201 -> non-201 writes only the before event');

-- reset_reminders
insert into public.employee_document_records (employee_id, document_type_id, expiry_date, reminded_thresholds) values (pg_temp.eid(16), pg_temp.ta(), '2026-01-01', '{7,14}');
select pg_temp.run('r1', pg_temp.upd(pg_temp.rid(16, pg_temp.ta()), 16, pg_temp.ta(), '2026-01-01', pg_temp.ta(), '2026-08-08', true));
select ok((pg_temp.j('r1')->>'events')::int = 1
          and (select reminded_thresholds = '{}' from public.employee_document_records where employee_id = pg_temp.eid(16)),
          '3w. reset_reminders true clears reminded_thresholds');
update public.employee_document_records set reminded_thresholds = '{3}' where employee_id = pg_temp.eid(16);
select pg_temp.run('r2', pg_temp.upd(pg_temp.rid(16, pg_temp.ta()), 16, pg_temp.ta(), '2026-08-08', pg_temp.ta(), '2026-09-09', false));
select ok((pg_temp.j('r2')->>'events')::int = 1
          and (select reminded_thresholds = '{3}' from public.employee_document_records where employee_id = pg_temp.eid(16)),
          '3x. reset_reminders false keeps them');
select pg_temp.run('r3', pg_temp.upd(pg_temp.rid(16, pg_temp.ta()), 16, pg_temp.ta(), '2026-01-01', pg_temp.ta(), '2026-10-10', true));
select ok(pg_temp.j('r3') = '{"row": null, "events": 0}'::jsonb
          and (select reminded_thresholds = '{3}' from public.employee_document_records where employee_id = pg_temp.eid(16)),
          '3y. a CAS miss with reset_reminders true does not clear them');

-- file columns: written when the row carries file_path (incl. clearing), untouched otherwise (3e above)
select pg_temp.run('f1', pg_temp.upd(pg_temp.rid(10, pg_temp.ta()), 10, pg_temp.ta(), null, pg_temp.ta(), '2026-11-11',
             false, '{"file_path":"pgtap/f10b.pdf","file_name":"f10b.pdf","file_size":5,"mime_type":"image/png"}'));
select ok((pg_temp.j('f1')->>'events')::int = 1
          and (select file_path = 'pgtap/f10b.pdf' and file_name = 'f10b.pdf' and file_size = 5 and mime_type = 'image/png'
                 from public.employee_document_records where employee_id = pg_temp.eid(10)),
          '3z. file columns are written when the row carries file_path');
select pg_temp.run('f2', pg_temp.upd(pg_temp.rid(10, pg_temp.ta()), 10, pg_temp.ta(), '2026-11-11', pg_temp.ta(), '2026-11-11',
             false, '{"file_path":null}'));
select ok((pg_temp.j('f2')->>'events')::int = 0
          and (select file_path is null and file_name is null and file_size is null and mime_type is null
                 from public.employee_document_records where employee_id = pg_temp.eid(10)),
          '3aa. a row with file_path null clears the four file columns');

-- column allowlist: stray keys on update are ignored
insert into public.employee_document_records (employee_id, document_type_id, expiry_date, reminded_thresholds, created_by, created_at)
values (pg_temp.eid(17), pg_temp.ta(), '2026-01-01', '{5}', null, '2020-02-02');
select pg_temp.run('x1', pg_temp.upd(pg_temp.rid(17, pg_temp.ta()), 17, pg_temp.ta(), '2026-01-01', pg_temp.ta(), '2026-02-02', false,
             jsonb_build_object('employee_id', pg_temp.eid(18), 'reminded_thresholds', jsonb_build_array(1, 2), 'created_by', pg_temp.usr(),
                                'created_at', '2001-01-01T00:00:00Z', 'id', 'd0c20400-0000-4000-8000-0000000000ff',
                                'pending_renewal_id', null, 'guard_last_nudged_at', '2001-01-01T00:00:00Z')));
select ok((pg_temp.j('x1')->>'events')::int = 1
          and (select employee_id = pg_temp.eid(17) and reminded_thresholds = '{5}' and created_by is null and created_at = '2020-02-02'
                      and guard_last_nudged_at is null and expiry_date = '2026-02-02'
                 from public.employee_document_records where document_type_id = pg_temp.ta() and employee_id = pg_temp.eid(17)),
          '3ab. stray keys (employee_id, reminded_thresholds, created_by, created_at, id, ...) in an update row are ignored');
select ok(not exists (select 1 from public.employee_document_records where employee_id = pg_temp.eid(18)), '3ac. ...the record did not move to another employee');

-- ---- 4. delete ---------------------------------------------------------------------------------------------------------
insert into public.employee_document_records (employee_id, document_type_id, expiry_date, file_path) values
  (pg_temp.eid(20), pg_temp.ta(), '2026-03-03', 'pgtap/d20.pdf'),
  (pg_temp.eid(21), pg_temp.ta(), null, 'pgtap/d21.pdf'),
  (pg_temp.eid(22), pg_temp.tn(), '2026-03-03', null);
select lives_ok(format($f$ select pg_temp.run('d1', %L::jsonb) $f$, pg_temp.del(pg_temp.rid(20, pg_temp.ta()))), '4a. delete of a dated 201 record succeeds');
select ok((pg_temp.j('d1')->>'events')::int = 1 and pg_temp.j('d1')->'row'->>'file_path' = 'pgtap/d20.pdf'
          and pg_temp.j('d1')->'row'->>'employee_id' = pg_temp.eid(20)::text and pg_temp.j('d1')->'row'->>'document_type_id' = pg_temp.ta()::text
          and pg_temp.j('d1')->'row'->>'expiry_date' = '2026-03-03' and pg_temp.rid(20, pg_temp.ta()) is null,
          '4b. ...the row is gone and the result carries its identity, expiry and file_path');
select ok((select kind = 'manual_edit' and old_expiry = '2026-03-03' and new_expiry is null and batch_id is null and submission_id is null
             from pg_temp.lastev(20, pg_temp.ta())), '4c. ...event old -> null');
select pg_temp.run('d2', pg_temp.del(pg_temp.rid(21, pg_temp.ta())));
select ok((pg_temp.j('d2')->>'events')::int = 0 and pg_temp.evn(21, pg_temp.ta()) = 0
          and pg_temp.rid(21, pg_temp.ta()) is null and pg_temp.j('d2')->'row'->>'file_path' = 'pgtap/d21.pdf',
          '4d. deleting an undated record writes no event (the file_path is still returned)');
select pg_temp.run('d3', pg_temp.del(pg_temp.rid(22, pg_temp.tn())));
select ok((pg_temp.j('d3')->>'events')::int = 0 and pg_temp.evn(22, pg_temp.tn()) = 0,
          '4e. deleting a non-201 record writes no event');
select pg_temp.run('d4', pg_temp.del('d0c20400-0000-4000-8000-0000000000fd'));
select ok(pg_temp.j('d4') = '{"row": null, "events": 0}'::jsonb,
          '4f. deleting a missing id returns row null, 0 events');
select pg_temp.run('d5', pg_temp.del(pg_temp.rid(20, pg_temp.ta())));
select ok(pg_temp.j('d5') = '{"row": null, "events": 0}'::jsonb and pg_temp.evn(20, pg_temp.ta()) = 1,
          '4g. deleting the same id twice: the second is row null and adds no event');

-- ---- 5. invalid op, duplicate insert -------------------------------------------------------------------------------------
select throws_ok($$ select public.doc201_manual_record_write('{"op":"upsert","doc201_type_ids":[]}'::jsonb) $$, '22023', null, '5a. an unknown op raises 22023');
select throws_ok($$ select public.doc201_manual_record_write('{"doc201_type_ids":[]}'::jsonb) $$, '22023', null, '5b. a missing op raises 22023');
select throws_ok($$ select public.doc201_manual_record_write('{}'::jsonb) $$, '22023', null, '5c. an empty payload raises 22023');
select throws_ok(format($f$ select public.doc201_manual_record_write(%L::jsonb) $f$, pg_temp.ins(1, pg_temp.ta(), '2026-08-08')),
                 '23505', null, '5d. a duplicate insert (same employee and type) raises 23505');
select ok(pg_temp.exp(1, pg_temp.ta()) = '2026-06-01' and pg_temp.evn(1, pg_temp.ta()) = 1, '5e. ...and wrote nothing (record and events unchanged)');

-- ---- 6. stamps ----------------------------------------------------------------------------------------------------------
-- delete then re-create in sequence: the re-create's event sorts after the delete's.
insert into public.employee_document_records (employee_id, document_type_id, expiry_date) values (pg_temp.eid(23), pg_temp.ta(), '2026-01-01');
select pg_temp.run('o1', pg_temp.del(pg_temp.rid(23, pg_temp.ta())));
select pg_temp.run('o2', pg_temp.ins(23, pg_temp.ta(), '2026-02-02'));
select ok((select count(*) = 2 and (array_agg(new_expiry order by created_at, id))[1] is null
                  and (array_agg(new_expiry order by created_at, id))[2] = '2026-02-02'
             from public.employee_document_events where employee_id = pg_temp.eid(23) and document_type_id = pg_temp.ta()),
          '6a. delete then re-create: the re-create event sorts after the delete event');
select ok((select (array_agg(created_at order by created_at, id))[2] > (array_agg(created_at order by created_at, id))[1]
             from public.employee_document_events where employee_id = pg_temp.eid(23) and document_type_id = pg_temp.ta()),
          '6b. ...strictly later');
-- update, update, delete in a row: stamps strictly increase per key
select pg_temp.run('o3', pg_temp.upd(pg_temp.rid(23, pg_temp.ta()), 23, pg_temp.ta(), '2026-02-02', pg_temp.ta(), '2026-03-03'));
select pg_temp.run('o4', pg_temp.upd(pg_temp.rid(23, pg_temp.ta()), 23, pg_temp.ta(), '2026-03-03', pg_temp.ta(), '2026-04-04'));
select pg_temp.run('o5', pg_temp.del(pg_temp.rid(23, pg_temp.ta())));
select ok((select count(*) = 5 and count(distinct created_at) = 5 from public.employee_document_events
            where employee_id = pg_temp.eid(23) and document_type_id = pg_temp.ta())
          and (select (array_agg(new_expiry order by created_at))[2:5] = array['2026-02-02', '2026-03-03', '2026-04-04', null]::date[]
                 and (array_agg(new_expiry order by created_at))[1] is null
                 from public.employee_document_events where employee_id = pg_temp.eid(23) and document_type_id = pg_temp.ta()),
          '6c. a run of edits on one key leaves five events in order with five distinct stamps');
-- clock stepped back: an event for the key already sits in the FUTURE; the manual edit lands exactly 1 microsecond after it.
insert into public.employee_document_records (employee_id, document_type_id, expiry_date) values (pg_temp.eid(24), pg_temp.ta(), '2026-01-01');
insert into public.doc201_import_batches (id, status) values ('d0c20400-0000-4000-8000-00000000b001', 'committed');
insert into public.employee_document_events (batch_id, employee_id, document_type_id, kind, old_expiry, new_expiry, created_at)
values ('d0c20400-0000-4000-8000-00000000b001', pg_temp.eid(24), pg_temp.ta(), 'renewed', '2025-01-01', '2026-01-01', now() + interval '1 day 0.5 seconds');
select pg_temp.run('m1', pg_temp.upd(pg_temp.rid(24, pg_temp.ta()), 24, pg_temp.ta(), '2026-01-01', pg_temp.ta(), '2026-06-06'));
select is((select created_at from public.employee_document_events where employee_id = pg_temp.eid(24) and document_type_id = pg_temp.ta() and kind = 'manual_edit'),
          (select created_at + interval '1 microsecond' from public.employee_document_events
            where employee_id = pg_temp.eid(24) and document_type_id = pg_temp.ta() and kind = 'renewed'),
          '6d. monotonic: an event already stamped in the future makes the manual edit land at exactly that + 1 microsecond');
-- a type change reads each key''s own high-water: B has a future event, A has none.
insert into public.employee_document_records (employee_id, document_type_id, expiry_date) values (pg_temp.eid(25), pg_temp.ta(), '2026-01-01');
insert into public.employee_document_events (batch_id, employee_id, document_type_id, kind, old_expiry, new_expiry, created_at)
values ('d0c20400-0000-4000-8000-00000000b001', pg_temp.eid(25), pg_temp.tb(), 'renewed', '2025-01-01', '2026-01-01', now() + interval '2 days');
select pg_temp.run('m2', pg_temp.upd(pg_temp.rid(25, pg_temp.ta()), 25, pg_temp.ta(), '2026-01-01', pg_temp.tb(), '2026-07-07'));
select ok((select created_at = now() + interval '2 days' + interval '1 microsecond' from public.employee_document_events
            where employee_id = pg_temp.eid(25) and document_type_id = pg_temp.tb() and kind = 'manual_edit'),
          '6e. a type change: the B event is high-water of B''s own key (future + 1 microsecond)');
select ok((select created_at < now() + interval '1 day' from public.employee_document_events
            where employee_id = pg_temp.eid(25) and document_type_id = pg_temp.ta() and kind = 'manual_edit'),
          '6f. ...and the A event is not dragged ahead by B''s future event');
-- the stamp survives the record: events outlive deletes
select pg_temp.run('m3', pg_temp.del(pg_temp.rid(24, pg_temp.ta())));
select is((select created_at from pg_temp.lastev(24, pg_temp.ta())), (select created_at + interval '1 microsecond' from public.employee_document_events
            where employee_id = pg_temp.eid(24) and document_type_id = pg_temp.ta() and old_expiry = '2026-01-01' and new_expiry = '2026-06-06' and kind = 'manual_edit'),
          '6g. the delete event follows the previous manual edit by 1 microsecond (the future renewal event is older)');

-- ---- 7. an event failure is NOT swallowed -------------------------------------------------------------------------------
-- A temporary trigger makes the event insert fail for one type (created and dropped inside this transaction). The call must
-- raise (a best-effort "log and carry on" implementation would return normally), and the record must be unchanged.
create function pg_temp.dmrw_boom() returns trigger language plpgsql as $$ begin raise exception 'pgtap: event refused' using errcode = 'P0001'; end $$;
create trigger dmrw_boom before insert on public.employee_document_events for each row
  when (new.document_type_id = 'd0c20400-0000-4000-8000-00000000a003') execute function pg_temp.dmrw_boom();
insert into public.employee_document_records (employee_id, document_type_id, expiry_date, reminded_thresholds, file_path, file_name, file_size, mime_type)
values (pg_temp.eid(26), pg_temp.tc(), '2026-01-01', '{7}', 'pgtap/f26.pdf', 'f26.pdf', 7, 'application/pdf');
create temp table dmrw_audit_before as select count(*) as n from public.employee_document_records_audit;
select throws_ok(format($f$ select public.doc201_manual_record_write(%L::jsonb) $f$,
                        pg_temp.upd(pg_temp.rid(26, pg_temp.tc()), 26, pg_temp.tc(), '2026-01-01', pg_temp.tc(), '2026-09-09', true,
                                    '{"file_path":null}')),
                 'P0001', 'pgtap: event refused', '7a. update: an event-insert failure is NOT swallowed, the call errors');
select ok((select expiry_date = '2026-01-01' and reminded_thresholds = '{7}' and file_path = 'pgtap/f26.pdf' and file_name = 'f26.pdf'
                  and file_size = 7 and mime_type = 'application/pdf' and document_number is null
             from public.employee_document_records where employee_id = pg_temp.eid(26) and document_type_id = pg_temp.tc()),
          '7b. ...the record is unchanged (expiry, reminders, file columns)');
select ok((select n from dmrw_audit_before) = (select count(*) from public.employee_document_records_audit)
          and pg_temp.evn(26, pg_temp.tc()) = 0, '7c. ...no audit row was added and no event exists');
select throws_ok(format($f$ select public.doc201_manual_record_write(%L::jsonb) $f$, pg_temp.ins(27, pg_temp.tc(), '2026-09-09')),
                 'P0001', 'pgtap: event refused', '7d. insert: an event-insert failure is not swallowed');
select ok(pg_temp.rid(27, pg_temp.tc()) is null and pg_temp.evn(27, pg_temp.tc()) = 0, '7e. ...no record and no event');
select throws_ok(format($f$ select public.doc201_manual_record_write(%L::jsonb) $f$, pg_temp.del(pg_temp.rid(26, pg_temp.tc()))),
                 'P0001', 'pgtap: event refused', '7f. delete: an event-insert failure is not swallowed');
select ok(pg_temp.rid(26, pg_temp.tc()) is not null and pg_temp.exp(26, pg_temp.tc()) = '2026-01-01', '7g. ...the record is still there');
-- type change A -> C where only the SECOND (after-side) event fails: the first event and the move are not left behind.
insert into public.employee_document_records (employee_id, document_type_id, expiry_date) values (pg_temp.eid(28), pg_temp.ta(), '2026-01-01');
select throws_ok(format($f$ select public.doc201_manual_record_write(%L::jsonb) $f$,
                        pg_temp.upd(pg_temp.rid(28, pg_temp.ta()), 28, pg_temp.ta(), '2026-01-01', pg_temp.tc(), '2026-05-05')),
                 'P0001', 'pgtap: event refused', '7h. type change: a failing second event fails the call');
select ok(pg_temp.exp(28, pg_temp.ta()) = '2026-01-01' and pg_temp.rid(28, pg_temp.tc()) is null
          and pg_temp.evn(28, pg_temp.ta()) = 0 and pg_temp.evn(28, pg_temp.tc()) = 0,
          '7i. ...the record is still on A, and neither event exists');
drop trigger dmrw_boom on public.employee_document_events;
select lives_ok(format($f$ select public.doc201_manual_record_write(%L::jsonb) $f$, pg_temp.ins(27, pg_temp.tc(), '2026-09-09')),
                '7j. control: with the trigger gone the same insert succeeds');

-- ---- 8. delete guard: a record carrying a live renewal's marker cannot be deleted (20270227100200) ----------------------------
-- Failure caught: deleting the record under a pending/approved renewal left that submission pending with no marker (never confirmed by the
-- import, the guard nagged forever, Renewals listed it with the record gone). Deny: P0001, MESSAGE = the human sentence (the old app shows
-- it verbatim), DETAIL = doc201_pending_renewal. Allow: a STALE marker (rejected submission) and a missing id.
create function pg_temp.errdetail(q text) returns text language plpgsql as $$
declare d text;
begin
  execute q;
  return 'no error';
exception when others then
  get stacked diagnostics d = pg_exception_detail;
  return d;
end $$;
insert into public.doc201_renewal_submissions (id, employee_id, document_type_id, detachment_id, status, proposed_expiry, file_path, submitted_by, claim_id) values
  ('d0c20400-0000-4000-8000-0000000c0001', pg_temp.eid(29), pg_temp.ta(), 'd0c20400-0000-4000-8000-000000000001', 'pending',  '2031-01-01', 'renewals/pgtap-dmrw-1', pg_temp.usr(), null),
  ('d0c20400-0000-4000-8000-0000000c0002', pg_temp.eid(30), pg_temp.ta(), 'd0c20400-0000-4000-8000-000000000001', 'approved', '2031-01-01', 'renewals/pgtap-dmrw-2', pg_temp.usr(), 'd0c20400-0000-4000-8000-0000000c00a2'),
  ('d0c20400-0000-4000-8000-0000000c0003', pg_temp.eid(19), pg_temp.ta(), 'd0c20400-0000-4000-8000-000000000001', 'rejected', '2031-01-01', 'renewals/pgtap-dmrw-3', pg_temp.usr(), null);
insert into public.employee_document_records (employee_id, document_type_id, expiry_date, pending_renewal_id) values
  (pg_temp.eid(29), pg_temp.ta(), '2026-03-03', 'd0c20400-0000-4000-8000-0000000c0001'),
  (pg_temp.eid(30), pg_temp.ta(), '2026-03-03', 'd0c20400-0000-4000-8000-0000000c0002'),
  (pg_temp.eid(19), pg_temp.ta(), '2026-03-03', 'd0c20400-0000-4000-8000-0000000c0003');
select throws_ok(format($f$ select public.doc201_manual_record_write(%L::jsonb) $f$, pg_temp.del(pg_temp.rid(29, pg_temp.ta()))),
                 'P0001', 'A renewal for this document is awaiting review — approve or reject it before deleting the document.',
                 '8a. deny: deleting a record marked by a PENDING submission raises P0001 with the human sentence');
select is(pg_temp.errdetail(format($f$ select public.doc201_manual_record_write(%L::jsonb) $f$, pg_temp.del(pg_temp.rid(29, pg_temp.ta())))),
          'doc201_pending_renewal', '8b. ... and DETAIL = doc201_pending_renewal (what the new app matches on)');
select ok(pg_temp.rid(29, pg_temp.ta()) is not null and pg_temp.exp(29, pg_temp.ta()) = '2026-03-03' and pg_temp.evn(29, pg_temp.ta()) = 0
          and (select pending_renewal_id from public.employee_document_records where employee_id = pg_temp.eid(29)) = 'd0c20400-0000-4000-8000-0000000c0001',
          '8c. ... the record, its marker and the (empty) event history are untouched');
select throws_ok(format($f$ select public.doc201_manual_record_write(%L::jsonb) $f$, pg_temp.del(pg_temp.rid(30, pg_temp.ta()))),
                 'P0001', 'A renewal for this document is awaiting review — approve or reject it before deleting the document.',
                 '8d. deny: an APPROVED submission holding a live claim (mid-copy) refuses the delete too');
select ok(pg_temp.rid(30, pg_temp.ta()) is not null and pg_temp.evn(30, pg_temp.ta()) = 0, '8e. ... the record is still there, no event');
select lives_ok(format($f$ select pg_temp.run('d8', %L::jsonb) $f$, pg_temp.del(pg_temp.rid(19, pg_temp.ta()))),
                '8f. allow: a record whose marker is STALE (the submission was rejected) deletes');
select ok((pg_temp.j('d8')->>'events')::int = 1 and pg_temp.rid(19, pg_temp.ta()) is null and pg_temp.j('d8')->'row'->>'id' is not null,
          '8g. ... the row is gone and its manual_edit event was written');
select lives_ok(format($f$ select pg_temp.run('d9', %L::jsonb) $f$, pg_temp.del('d0c20400-0000-4000-8000-0000000000fc')),
                '8h. allow: a missing id does not raise');
select ok(pg_temp.j('d9') = '{"row": null, "events": 0}'::jsonb, '8i. ... it answers the already-gone shape (row null, events 0)');

-- Failure caught: a gate that refuses EVERY approved submission (the old IN ('pending','approved')) leaves a completed approval's leftover marker
-- (approved, claim consumed: claim_id null) undeletable, and approve / reject both answer already-decided, so nobody could clear it.
insert into public.doc201_renewal_submissions (id, employee_id, document_type_id, detachment_id, status, proposed_expiry, file_path, submitted_by, claim_id) values
  ('d0c20400-0000-4000-8000-0000000c0004', pg_temp.eid(29), pg_temp.tb(), 'd0c20400-0000-4000-8000-000000000001', 'approved', '2031-01-01', 'renewals/pgtap-dmrw-4', pg_temp.usr(), null);
insert into public.employee_document_records (employee_id, document_type_id, expiry_date, pending_renewal_id) values
  (pg_temp.eid(29), pg_temp.tb(), '2026-03-03', 'd0c20400-0000-4000-8000-0000000c0004');
select lives_ok(format($f$ select pg_temp.run('d10', %L::jsonb) $f$, pg_temp.del(pg_temp.rid(29, pg_temp.tb()))),
                '8j. allow: a marker whose submission is APPROVED with no claim (a completed approval''s leftover) deletes');
select ok((pg_temp.j('d10')->>'events')::int = 1 and pg_temp.rid(29, pg_temp.tb()) is null and pg_temp.evn(29, pg_temp.tb()) = 1,
          '8k. ... the row is gone and its manual_edit event was written');

select * from finish();
rollback;
