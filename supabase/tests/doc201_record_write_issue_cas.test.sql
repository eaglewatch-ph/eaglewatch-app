-- Proof for migration 20261108140100_doc201_record_write_issue_cas.sql (issue-date compare-and-swap on the hand record write).
-- Run by `supabase test db`; everything rolls back, synthetic fixtures only (.invalid address, fixed UUIDs).
--
-- Under test: doc201_manual_record_write's update is additionally compare-and-swap on the stored issue_date WHEN p.prev has the key
-- issue_date (a JSON null = "expected NULL"); the key absent = the previous predicate. A miss returns {row: null, events: 0} and
-- writes nothing. The event's new_issue_date provenance (20261107140000) is untouched: an untouched issue date (issue_date_original =
-- the value written) records NULL; an edited one records the typed date.
-- Employees are numbered: pg_temp.eid(n). TA / TB are 201 types (listed in doc201_type_ids).
-- Sections: 1 grants + definition   2 key absent (old payload)   3 key present: match / mismatch / NULLs   4 other predicates still bite
--           5 provenance   6 event cardinality   7 insert / delete unchanged
begin;
create extension if not exists pgtap with schema extensions;
select plan(33);

-- ---- fixtures, created as the privileged connection ------------------------------------------------------------------
insert into auth.users (id, email, aud, role) values
  ('d0c21000-0000-4000-8000-0000000000a1', 'pgtap-dric-admin@pgtap.invalid', 'authenticated', 'authenticated');
insert into public.clients (id, name) values ('d0c21000-0000-4000-8000-0000000000d1', 'pgTAP DRIC Client');
insert into public.detachments (id, name, area, city, client_id, start_date) values
  ('d0c21000-0000-4000-8000-000000000001', 'pgTAP DRIC D1', 'NCR', 'Pgtap City', 'd0c21000-0000-4000-8000-0000000000d1', '2025-01-01');
insert into public.document_types (id, key, label) values
  ('d0c21000-0000-4000-8000-00000000a001', 'pgtap_dric_a', 'pgTAP DRIC A'),
  ('d0c21000-0000-4000-8000-00000000a002', 'pgtap_dric_b', 'pgTAP DRIC B');

create function pg_temp.eid(n int) returns uuid language sql immutable as
  $$ select ('d0c21000-0000-4000-8000-' || lpad(to_hex(n), 12, '0'))::uuid $$;
create function pg_temp.ta() returns uuid language sql immutable as $$ select 'd0c21000-0000-4000-8000-00000000a001'::uuid $$;
create function pg_temp.tb() returns uuid language sql immutable as $$ select 'd0c21000-0000-4000-8000-00000000a002'::uuid $$;
create function pg_temp.usr() returns uuid language sql immutable as $$ select 'd0c21000-0000-4000-8000-0000000000a1'::uuid $$;
create function pg_temp.ids() returns jsonb language sql immutable as $$ select jsonb_build_array(pg_temp.ta(), pg_temp.tb()) $$;

insert into public.employees (id, employee_type, status, detachment_id, first_name, last_name)
select pg_temp.eid(n), 'guard', 'on_duty', 'd0c21000-0000-4000-8000-000000000001'::uuid, 'pgtap', 'dric-' || n
  from generate_series(1, 30) n;

-- a record with the given issue / expiry (no history: direct inserts write no events)
create function pg_temp.mk(emp int, typ uuid, issue date, expiry date) returns void language sql as
  $$ insert into public.employee_document_records (employee_id, document_type_id, document_number, issue_date, expiry_date)
     values (pg_temp.eid(emp), typ, 'OLD', issue, expiry) $$;
create function pg_temp.rid(emp int, typ uuid) returns uuid language sql as
  $$ select id from public.employee_document_records where employee_id = pg_temp.eid(emp) and document_type_id = typ $$;
-- 'issue/expiry/number' of the record, 'none' when absent
create function pg_temp.rec(emp int, typ uuid) returns text language sql as
  $$ select coalesce((select coalesce(issue_date::text, 'null') || '/' || coalesce(expiry_date::text, 'null') || '/' || coalesce(document_number, 'null')
                        from public.employee_document_records where employee_id = pg_temp.eid(emp) and document_type_id = typ), 'none') $$;
create function pg_temp.evn(emp int, typ uuid) returns bigint language sql as
  $$ select count(*) from public.employee_document_events where employee_id = pg_temp.eid(emp) and document_type_id = typ $$;
-- new_issue_date of the newest event of a key: the date as text, 'null', or 'none' when there is no event
create function pg_temp.nid(emp int, typ uuid) returns text language sql as
  $$ select coalesce((select coalesce(e.new_issue_date::text, 'null') from public.employee_document_events e
                       where e.employee_id = pg_temp.eid(emp) and e.document_type_id = typ order by e.created_at desc, e.id limit 1), 'none') $$;

-- Update payload. prev_issue: SQL NULL = the prev.issue_date KEY ABSENT; jsonb 'null' = JSON null (expected NULL); '"2021-10-01"' = a date.
-- orig: SQL NULL = issue_date_original KEY ABSENT; otherwise passed through (jsonb 'null' = JSON null).
create function pg_temp.upd(emp int, prev_typ uuid, prev_exp date, typ uuid, issue date, expiry date,
                            prev_issue jsonb default null, orig jsonb default null) returns jsonb language sql as $$
  select jsonb_build_object('op', 'update', 'doc201_type_ids', pg_temp.ids(), 'id', pg_temp.rid(emp, prev_typ), 'reset_reminders', false,
    'prev', jsonb_build_object('employee_id', pg_temp.eid(emp), 'document_type_id', prev_typ, 'expiry_date', prev_exp)
            || case when prev_issue is not null then jsonb_build_object('issue_date', prev_issue) else '{}'::jsonb end,
    'row', jsonb_build_object('document_type_id', typ, 'document_number', 'N-2', 'issue_date', issue, 'expiry_date', expiry,
                              'remarks', 'edited', 'updated_by', pg_temp.usr()))
    || case when orig is not null then jsonb_build_object('issue_date_original', orig) else '{}'::jsonb end
$$;
create table pg_temp.res (name text primary key, j jsonb);
create function pg_temp.run(nm text, p jsonb) returns jsonb language plpgsql as $$
declare r jsonb;
begin
  r := public.doc201_manual_record_write(p);
  insert into pg_temp.res values (nm, r) on conflict (name) do update set j = excluded.j;
  return r;
end $$;
create function pg_temp.j(nm text) returns jsonb language sql as $$ select j from pg_temp.res where name = nm $$;
-- a CAS miss: row null, zero events
create function pg_temp.missed(nm text) returns boolean language sql as
  $$ select (pg_temp.j(nm)->'row') = 'null'::jsonb and (pg_temp.j(nm)->>'events')::int = 0 $$;

-- ---- 1. grants + definition --------------------------------------------------------------------------------------------
select ok(not has_function_privilege('anon', 'public.doc201_manual_record_write(jsonb)', 'EXECUTE')
          and not has_function_privilege('authenticated', 'public.doc201_manual_record_write(jsonb)', 'EXECUTE')
          and has_function_privilege('service_role', 'public.doc201_manual_record_write(jsonb)', 'EXECUTE'),
  '1a. service_role only (anon and authenticated denied)');
select ok(not exists (select 1 from pg_proc p, aclexplode(p.proacl) a where p.oid = 'public.doc201_manual_record_write(jsonb)'::regprocedure and a.grantee = 0),
  '1b. PUBLIC has no EXECUTE');
select ok((select prosecdef and provolatile = 'v' from pg_proc where oid = 'public.doc201_manual_record_write(jsonb)'::regprocedure),
  '1c. SECURITY DEFINER, VOLATILE');
select is((select array(select unnest(proconfig) order by 1) from pg_proc where oid = 'public.doc201_manual_record_write(jsonb)'::regprocedure),
  array['lock_timeout=10s', 'search_path=public', 'statement_timeout=30s'], '1d. search_path / lock_timeout / statement_timeout pinned');
select ok((select prosrc like '%-- BEGIN doc201-issue-cas%' and prosrc like '%v_cas_issue%' and prosrc like '%-- BEGIN doc201-event-issue-date%'
                  and prosrc like '%-- BEGIN doc201-license-sync%'
             from pg_proc where oid = 'public.doc201_manual_record_write(jsonb)'::regprocedure),
  '1e. the live body carries the issue-cas block and still the licence-sync and event-issue-date blocks');
select ok((select obj_description('public.doc201_manual_record_write(jsonb)'::regprocedure, 'pg_proc') like '%Issue-date CAS (20261108140100)%'
                  and obj_description('public.doc201_manual_record_write(jsonb)'::regprocedure, 'pg_proc') like '%Licence sync (20261105140000)%'),
  '1f. the COMMENT documents the new CAS and keeps the earlier text');

-- ---- 2. key ABSENT (the old app / any other caller): exactly today's behaviour, whatever the stored issue date ---------------
select pg_temp.mk(1, pg_temp.ta(), null, '2026-10-01');
select pg_temp.run('o1', pg_temp.upd(1, pg_temp.ta(), '2026-10-01', pg_temp.ta(), '2021-10-01', '2031-12-10'));
select ok((pg_temp.j('o1')->>'events')::int = 1 and pg_temp.rec(1, pg_temp.ta()) = '2021-10-01/2031-12-10/N-2',
  '2a. key absent, stored issue NULL: the write lands (issue and expiry), one event');
select pg_temp.mk(2, pg_temp.ta(), '2020-01-01', '2026-10-01');
select pg_temp.run('o2', pg_temp.upd(2, pg_temp.ta(), '2026-10-01', pg_temp.ta(), '2021-10-01', '2031-12-10'));
select ok((pg_temp.j('o2')->>'events')::int = 1 and pg_temp.rec(2, pg_temp.ta()) = '2021-10-01/2031-12-10/N-2',
  '2b. key absent, stored issue non-NULL: the write lands (last writer wins, as before), one event');
select is(pg_temp.nid(2, pg_temp.ta()), 'null', '2c. key absent and no issue_date_original: provenance NULL, as before');

-- ---- 3. key PRESENT --------------------------------------------------------------------------------------------------------
-- 3a. matching date
select pg_temp.mk(3, pg_temp.ta(), '2020-01-01', '2026-10-01');
select pg_temp.run('m1', pg_temp.upd(3, pg_temp.ta(), '2026-10-01', pg_temp.ta(), '2021-10-01', '2031-12-10', '"2020-01-01"'::jsonb, '"2020-01-01"'::jsonb));
select ok((pg_temp.j('m1')->>'events')::int = 1 and pg_temp.rec(3, pg_temp.ta()) = '2021-10-01/2031-12-10/N-2',
  '3a. prev.issue_date = the stored date: the write lands, one event');
-- 3b. mismatching date: a miss, nothing written
select pg_temp.mk(4, pg_temp.ta(), '2020-01-01', '2026-10-01');
select pg_temp.run('x1', pg_temp.upd(4, pg_temp.ta(), '2026-10-01', pg_temp.ta(), '2021-10-01', '2031-12-10', '"2019-05-05"'::jsonb, '"2019-05-05"'::jsonb));
select ok(pg_temp.missed('x1'), '3b. prev.issue_date <> the stored date: {row: null, events: 0}');
select is(pg_temp.rec(4, pg_temp.ta()), '2020-01-01/2026-10-01/OLD', '3c. ...and the record is untouched');
select is(pg_temp.evn(4, pg_temp.ta()), 0::bigint, '3d. ...and no event was written');
-- 3e. explicit JSON null vs stored NULL: writes
select pg_temp.mk(5, pg_temp.ta(), null, '2026-10-01');
select pg_temp.run('n1', pg_temp.upd(5, pg_temp.ta(), '2026-10-01', pg_temp.ta(), '2021-10-01', '2031-12-10', 'null'::jsonb, 'null'::jsonb));
select ok((pg_temp.j('n1')->>'events')::int = 1 and pg_temp.rec(5, pg_temp.ta()) = '2021-10-01/2031-12-10/N-2',
  '3e. prev.issue_date = JSON null and the stored date is NULL: the write lands');
-- 3f. explicit JSON null vs stored date: a miss
select pg_temp.mk(6, pg_temp.ta(), '2020-01-01', '2026-10-01');
select pg_temp.run('n2', pg_temp.upd(6, pg_temp.ta(), '2026-10-01', pg_temp.ta(), '2021-10-01', '2031-12-10', 'null'::jsonb, 'null'::jsonb));
select ok(pg_temp.missed('n2') and pg_temp.rec(6, pg_temp.ta()) = '2020-01-01/2026-10-01/OLD' and pg_temp.evn(6, pg_temp.ta()) = 0,
  '3f. prev.issue_date = JSON null but a date is stored: a miss, record and history untouched');
-- 3g. a date vs stored NULL: a miss
select pg_temp.mk(7, pg_temp.ta(), null, '2026-10-01');
select pg_temp.run('n3', pg_temp.upd(7, pg_temp.ta(), '2026-10-01', pg_temp.ta(), '2021-10-01', '2031-12-10', '"2020-01-01"'::jsonb, '"2020-01-01"'::jsonb));
select ok(pg_temp.missed('n3') and pg_temp.rec(7, pg_temp.ta()) = 'null/2026-10-01/OLD' and pg_temp.evn(7, pg_temp.ta()) = 0,
  '3g. prev.issue_date is a date but the stored date is NULL: a miss, record and history untouched');
-- 3h. the miss then a re-read with the new value lands (what the app's retry does)
select pg_temp.run('x2', pg_temp.upd(4, pg_temp.ta(), '2026-10-01', pg_temp.ta(), '2021-10-01', '2031-12-10', '"2020-01-01"'::jsonb, '"2019-05-05"'::jsonb));
select ok((pg_temp.j('x2')->>'events')::int = 1 and pg_temp.rec(4, pg_temp.ta()) = '2021-10-01/2031-12-10/N-2',
  '3h. after a miss, the same write with the re-read stored date lands');

-- ---- 4. the other predicates still bite ----------------------------------------------------------------------------------
select pg_temp.mk(8, pg_temp.ta(), '2020-01-01', '2026-10-01');
select pg_temp.run('p1', pg_temp.upd(8, pg_temp.ta(), '2027-01-01', pg_temp.ta(), '2021-10-01', '2031-12-10', '"2020-01-01"'::jsonb, '"2020-01-01"'::jsonb));
select ok(pg_temp.missed('p1') and pg_temp.rec(8, pg_temp.ta()) = '2020-01-01/2026-10-01/OLD',
  '4a. a matching issue date does not rescue a wrong prev.expiry_date: still a miss');
select pg_temp.run('p2', pg_temp.upd(8, pg_temp.tb(), '2026-10-01', pg_temp.ta(), '2021-10-01', '2031-12-10', '"2020-01-01"'::jsonb, '"2020-01-01"'::jsonb)
                          || jsonb_build_object('id', pg_temp.rid(8, pg_temp.ta())));
select ok(pg_temp.missed('p2') and pg_temp.rec(8, pg_temp.ta()) = '2020-01-01/2026-10-01/OLD',
  '4b. ...nor a wrong prev.document_type_id');
select pg_temp.run('p3', pg_temp.upd(8, pg_temp.ta(), '2026-10-01', pg_temp.ta(), '2021-10-01', '2031-12-10', '"2020-01-01"'::jsonb, '"2020-01-01"'::jsonb));
select ok((pg_temp.j('p3')->>'events')::int = 1, '4c. with every predicate matching, the same write lands');

-- ---- 5. provenance (new_issue_date) ----------------------------------------------------------------------------------------
-- 5a. untouched issue date: the form re-sends the stored value and issue_date_original = it => NULL, though the expiry moved
select pg_temp.mk(9, pg_temp.ta(), '2020-01-01', '2026-10-01');
select pg_temp.run('v1', pg_temp.upd(9, pg_temp.ta(), '2026-10-01', pg_temp.ta(), '2020-01-01', '2031-12-10', '"2020-01-01"'::jsonb, '"2020-01-01"'::jsonb));
select ok((pg_temp.j('v1')->>'events')::int = 1 and pg_temp.nid(9, pg_temp.ta()) = 'null',
  '5a. untouched issue date (issue_date_original = the written value): the event''s new_issue_date is NULL');
-- 5b. untouched on a record whose stored issue is NULL
select pg_temp.mk(10, pg_temp.ta(), null, '2026-10-01');
select pg_temp.run('v2', pg_temp.upd(10, pg_temp.ta(), '2026-10-01', pg_temp.ta(), null, '2031-12-10', 'null'::jsonb, 'null'::jsonb));
select ok((pg_temp.j('v2')->>'events')::int = 1 and pg_temp.nid(10, pg_temp.ta()) = 'null' and pg_temp.rec(10, pg_temp.ta()) = 'null/2031-12-10/N-2',
  '5b. untouched, stored NULL (prev and original JSON null): the write lands with NULL provenance');
-- 5c. edited issue date: the typed date is the provenance, as before
select pg_temp.mk(11, pg_temp.ta(), '2020-01-01', '2026-10-01');
select pg_temp.run('v3', pg_temp.upd(11, pg_temp.ta(), '2026-10-01', pg_temp.ta(), '2026-11-20', '2031-12-10', '"2020-01-01"'::jsonb, '"2020-01-01"'::jsonb));
select ok((pg_temp.j('v3')->>'events')::int = 1 and pg_temp.nid(11, pg_temp.ta()) = '2026-11-20',
  '5c. edited issue date: the event carries the typed date');
-- 5d. the app's untouched-over-a-newer-date write: the form opened on X, someone saved Y, this save writes Y (original = Y): NULL
select pg_temp.mk(12, pg_temp.ta(), '2022-02-02', '2026-10-01');
select pg_temp.run('v4', pg_temp.upd(12, pg_temp.ta(), '2026-10-01', pg_temp.ta(), '2022-02-02', '2031-12-10', '"2022-02-02"'::jsonb, '"2022-02-02"'::jsonb));
select ok(pg_temp.nid(12, pg_temp.ta()) = 'null' and pg_temp.rec(12, pg_temp.ta()) = '2022-02-02/2031-12-10/N-2',
  '5d. another session''s issue date written back untouched is never recorded as typed here');

-- ---- 6. event cardinality is unchanged ---------------------------------------------------------------------------------------
select pg_temp.mk(13, pg_temp.ta(), '2020-01-01', '2026-10-01');
select pg_temp.run('c1', pg_temp.upd(13, pg_temp.ta(), '2026-10-01', pg_temp.ta(), '2021-10-01', '2026-10-01', '"2020-01-01"'::jsonb, '"2020-01-01"'::jsonb));
select ok((pg_temp.j('c1')->>'events')::int = 0 and pg_temp.evn(13, pg_temp.ta()) = 0 and pg_temp.rec(13, pg_temp.ta()) = '2021-10-01/2026-10-01/N-2',
  '6a. an issue-date-only edit: the issue date is written, zero events');
select pg_temp.mk(14, pg_temp.ta(), '2020-01-01', '2026-10-01');
select pg_temp.run('c2', pg_temp.upd(14, pg_temp.ta(), '2026-10-01', pg_temp.tb(), '2021-10-01', '2031-12-10', '"2020-01-01"'::jsonb, '"2020-01-01"'::jsonb));
select ok((pg_temp.j('c2')->>'events')::int = 2 and pg_temp.evn(14, pg_temp.ta()) = 1 and pg_temp.evn(14, pg_temp.tb()) = 1
          and pg_temp.nid(14, pg_temp.ta()) = 'null' and pg_temp.nid(14, pg_temp.tb()) = '2021-10-01',
  '6b. a type move between two 201 types with the issue CAS: two events, provenance on the after-side only');
select pg_temp.mk(15, pg_temp.ta(), null, '2026-10-01');
select pg_temp.run('c3', pg_temp.upd(15, pg_temp.ta(), '2026-10-01', pg_temp.ta(), null, null, 'null'::jsonb, 'null'::jsonb));
select ok((pg_temp.j('c3')->>'events')::int = 1 and pg_temp.rec(15, pg_temp.ta()) = 'null/null/N-2' and pg_temp.nid(15, pg_temp.ta()) = 'null',
  '6c. clearing the expiry with a NULL issue date: one event (new NULL), the write lands');
select pg_temp.mk(16, pg_temp.ta(), '2020-01-01', '2026-10-01');
select pg_temp.run('c4', pg_temp.upd(16, pg_temp.ta(), '2026-10-01', pg_temp.ta(), '2020-01-01', '2026-10-01', '"2020-01-01"'::jsonb, '"2020-01-01"'::jsonb));
select ok((pg_temp.j('c4')->>'events')::int = 0 and pg_temp.rec(16, pg_temp.ta()) = '2020-01-01/2026-10-01/N-2',
  '6d. nothing but metadata changed: the write lands, zero events');
-- a miss never writes an event even when the expiry would have moved
select pg_temp.mk(17, pg_temp.ta(), '2020-01-01', '2026-10-01');
select pg_temp.run('c5', pg_temp.upd(17, pg_temp.ta(), '2026-10-01', pg_temp.ta(), '2021-10-01', '2031-12-10', '"2018-08-08"'::jsonb, '"2018-08-08"'::jsonb));
select ok(pg_temp.missed('c5') and pg_temp.evn(17, pg_temp.ta()) = 0, '6e. a miss on the issue date writes no event even though the expiry would have moved');

-- ---- 7. insert and delete ignore the key ------------------------------------------------------------------------------------
select pg_temp.run('i1', jsonb_build_object('op', 'insert', 'doc201_type_ids', pg_temp.ids(), 'employee_id', pg_temp.eid(18),
  'prev', jsonb_build_object('issue_date', '1999-01-01'),
  'row', jsonb_build_object('document_type_id', pg_temp.ta(), 'document_number', 'N-1', 'issue_date', '2021-10-01', 'expiry_date', '2031-12-10',
                            'remarks', null, 'updated_by', pg_temp.usr(), 'created_by', pg_temp.usr()),
  'issue_date_original', 'null'::jsonb));
select ok((pg_temp.j('i1')->>'events')::int = 1 and pg_temp.rec(18, pg_temp.ta()) = '2021-10-01/2031-12-10/N-1' and pg_temp.nid(18, pg_temp.ta()) = '2021-10-01',
  '7a. insert: a stray prev.issue_date is ignored; the Add form''s provenance is as before');
select pg_temp.mk(19, pg_temp.ta(), '2020-01-01', '2026-10-01');
select pg_temp.run('d1', jsonb_build_object('op', 'delete', 'doc201_type_ids', pg_temp.ids(), 'id', pg_temp.rid(19, pg_temp.ta()),
  'prev', jsonb_build_object('issue_date', '1999-01-01')));
select ok((pg_temp.j('d1')->>'events')::int = 1 and pg_temp.rec(19, pg_temp.ta()) = 'none' and pg_temp.nid(19, pg_temp.ta()) = 'null',
  '7b. delete: a stray prev.issue_date is ignored; one event, NULL provenance');

-- the CAS arm is skipped on the same payload shape the previous migration's tests use (reset_reminders and files still work)
select pg_temp.mk(20, pg_temp.ta(), '2020-01-01', '2026-10-01');
update public.employee_document_records set reminded_thresholds = '{30}' where employee_id = pg_temp.eid(20);
select pg_temp.run('r1', jsonb_set(pg_temp.upd(20, pg_temp.ta(), '2026-10-01', pg_temp.ta(), '2020-01-01', '2031-12-10', '"2020-01-01"'::jsonb, '"2020-01-01"'::jsonb),
                                   '{reset_reminders}', 'true'::jsonb));
select ok((select reminded_thresholds = '{}' from public.employee_document_records where employee_id = pg_temp.eid(20)),
  '7c. reset_reminders still clears the reminder tiers on a CAS write');
select is((select count(*) from public.employee_document_events where employee_id = pg_temp.eid(20) and kind = 'manual_edit'), 1::bigint,
  '7d. ...with the one event');

select * from finish();
rollback;
