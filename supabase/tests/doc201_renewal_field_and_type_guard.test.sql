-- Proof for migration 20261104180000_doc201_renewal_field_and_type_guard.sql.
-- Run by `supabase test db`; everything rolls back, synthetic fixtures only (.invalid address, fixed UUIDs).
--
-- Under test:
--   A. public.doc201_is_renewal(employee_document_events), the PostgREST computed field the Renewed lists filter on: the truth
--      table (renewed, hand renewals by the edit's Manila day, everything else false), its computed-field shape, attributes, grants.
--   B. doc201_manual_record_write after the type-change marker guard: a type change of a record holding a renewal marker misses
--      the compare-and-swap; a same-type edit still lands; a type change without a marker writes the two events (never renewals)
--      and clears the nudge cooldown; the function's attributes and grants are unchanged.
-- Sections: 1 truth table   2 field shape + grants   3 writer guard   4 writer attributes + grants
-- The cross-session orderings are proved by scripts/sql-arms/20261104180000-type-change-marker-race.mjs.
begin;
create extension if not exists pgtap with schema extensions;
select plan(47);

-- ---- fixtures, created as the privileged connection ------------------------------------------------------------------
insert into auth.users (id, email, aud, role) values
  ('d0c20600-0000-4000-8000-0000000000a1', 'pgtap-rftg-admin@pgtap.invalid', 'authenticated', 'authenticated');
insert into public.clients (id, name) values ('d0c20600-0000-4000-8000-0000000000d1', 'pgTAP RFTG Client');
insert into public.detachments (id, name, area, city, client_id, start_date) values
  ('d0c20600-0000-4000-8000-000000000001', 'pgTAP RFTG D1', 'NCR', 'Pgtap City', 'd0c20600-0000-4000-8000-0000000000d1', '2025-01-01');
-- open types, like every type renewed today (a new type is HR-only unless said otherwise)
insert into public.document_types (id, key, label, hr_only) values
  ('d0c20600-0000-4000-8000-00000000a001', 'pgtap_rftg_a', 'pgTAP RFTG A', false),
  ('d0c20600-0000-4000-8000-00000000a002', 'pgtap_rftg_b', 'pgTAP RFTG B', false);
insert into public.doc201_import_batches (id, status) values ('d0c20600-0000-4000-8000-0000000000b1', 'committed');

create function pg_temp.eid(n int) returns uuid language sql immutable as
  $$ select ('d0c20600-0000-4000-8000-' || lpad(to_hex(n), 12, '0'))::uuid $$;
create function pg_temp.ta() returns uuid language sql immutable as $$ select 'd0c20600-0000-4000-8000-00000000a001'::uuid $$;
create function pg_temp.tb() returns uuid language sql immutable as $$ select 'd0c20600-0000-4000-8000-00000000a002'::uuid $$;
create function pg_temp.usr() returns uuid language sql immutable as $$ select 'd0c20600-0000-4000-8000-0000000000a1'::uuid $$;
create function pg_temp.ids() returns jsonb language sql immutable as $$ select jsonb_build_array(pg_temp.ta(), pg_temp.tb()) $$;

insert into public.employees (id, employee_type, status, detachment_id, first_name, last_name)
select pg_temp.eid(n), 'guard', 'on_duty', 'd0c20600-0000-4000-8000-000000000001'::uuid, 'pgtap', 'rftg-' || n
  from generate_series(1, 60) n;

-- ---- truth table fixtures: one event per employee 1..14, all on type A ------------------------------------------------
-- chk_ede_source: manual_edit has NO batch / submission; every other kind needs one (the committed batch above).
insert into public.employee_document_events (batch_id, employee_id, document_type_id, kind, old_expiry, new_expiry, created_at)
select case when c.kind = 'manual_edit' then null else 'd0c20600-0000-4000-8000-0000000000b1'::uuid end,
       pg_temp.eid(c.n), pg_temp.ta(), c.kind, c.old_expiry, c.new_expiry, c.created_at
  from (values
    (1,  'renewed',       null::date,   '2027-01-01'::date, '2026-11-04 03:00:00+00'::timestamptz),
    (2,  'renewed',       '2026-01-01', '2027-01-01',       '2026-11-04 03:00:00+00'),
    (3,  'manual_edit',   '2026-10-01', '2027-01-01',       '2026-11-04 03:00:00+00'),   -- expired -> future
    (4,  'manual_edit',   '2027-01-01', '2028-01-01',       '2026-11-04 03:00:00+00'),   -- pre-lapse extension
    (5,  'manual_edit',   '2026-01-01', '2026-06-01',       '2026-11-04 03:00:00+00'),   -- past -> past
    (6,  'manual_edit',   '2028-01-01', '2027-01-01',       '2026-11-04 03:00:00+00'),   -- shortening
    (7,  'manual_edit',   null,         '2027-01-01',       '2026-11-04 03:00:00+00'),   -- Added by hand
    (8,  'manual_edit',   '2026-01-01', null,               '2026-11-04 03:00:00+00'),   -- Cleared by hand
    (9,  'newly_expired', '2026-01-01', '2027-01-01',       '2026-11-04 03:00:00+00'),   -- other kind
    (10, 'new_record',    null,         '2027-01-01',       '2026-11-04 03:00:00+00'),   -- other kind
    (11, 'manual_edit',   '2026-11-04', '2026-12-01',       '2026-11-04 15:59:59+00'),   -- Manila day 11-04: old = D, not expired
    (12, 'manual_edit',   '2026-11-04', '2026-12-01',       '2026-11-04 16:00:00+00'),   -- Manila day 11-05: old < D
    (13, 'manual_edit',   '2026-11-04', '2027-01-01',       '2026-11-04 03:00:00+00'),   -- old = D (still valid that day)
    (14, 'manual_edit',   '2026-10-01', '2026-11-04',       '2026-11-04 03:00:00+00')    -- new = D (valid through D)
  ) as c(n, kind, old_expiry, new_expiry, created_at);

-- ---- 1. truth table ---------------------------------------------------------------------------------------------------
select is((select e.doc201_is_renewal from public.employee_document_events e where e.employee_id = pg_temp.eid(1)),  true,  '1a. renewed with a NULL old expiry is a renewal');
select is((select e.doc201_is_renewal from public.employee_document_events e where e.employee_id = pg_temp.eid(2)),  true,  '1b. renewed with an old expiry is a renewal');
select is((select e.doc201_is_renewal from public.employee_document_events e where e.employee_id = pg_temp.eid(3)),  true,  '1c. manual_edit: expired -> future is a renewal');
select is((select e.doc201_is_renewal from public.employee_document_events e where e.employee_id = pg_temp.eid(4)),  false, '1d. manual_edit: extension before the lapse is not');
select is((select e.doc201_is_renewal from public.employee_document_events e where e.employee_id = pg_temp.eid(5)),  false, '1e. manual_edit: past -> past is not');
select is((select e.doc201_is_renewal from public.employee_document_events e where e.employee_id = pg_temp.eid(6)),  false, '1f. manual_edit: shortening is not');
select is((select e.doc201_is_renewal from public.employee_document_events e where e.employee_id = pg_temp.eid(7)),  false, '1g. manual_edit: Added by hand (NULL old) is not, and is false rather than NULL');
select is((select e.doc201_is_renewal from public.employee_document_events e where e.employee_id = pg_temp.eid(8)),  false, '1h. manual_edit: Cleared by hand (NULL new) is not, and is false rather than NULL');
select is((select e.doc201_is_renewal from public.employee_document_events e where e.employee_id = pg_temp.eid(9)),  false, '1i. newly_expired is not');
select is((select e.doc201_is_renewal from public.employee_document_events e where e.employee_id = pg_temp.eid(10)), false, '1j. new_record is not');
select is((select e.doc201_is_renewal from public.employee_document_events e where e.employee_id = pg_temp.eid(11)), false, '1k. Manila boundary: 15:59:59Z is still 11-04, old expiry 11-04 was not expired');
select is((select e.doc201_is_renewal from public.employee_document_events e where e.employee_id = pg_temp.eid(12)), true,  '1l. Manila boundary: 16:00:00Z is 11-05, the same expiries now were expired -> renewal');
select is((select e.doc201_is_renewal from public.employee_document_events e where e.employee_id = pg_temp.eid(13)), false, '1m. old expiry = the edit day is not expired -> not a renewal');
select is((select e.doc201_is_renewal from public.employee_document_events e where e.employee_id = pg_temp.eid(14)), true,  '1n. new expiry = the edit day is no longer expired -> renewal');
select is((select count(*) from public.employee_document_events e where e.doc201_is_renewal and e.employee_id between pg_temp.eid(1) and pg_temp.eid(14)),
          5::bigint, '1o. as a filter (the shape PostgREST builds) exactly cases 1, 2, 3, 12, 14 match');

-- ---- 2. computed-field shape, attributes, grants ----------------------------------------------------------------------
select is(pg_get_function_arguments('public.doc201_is_renewal(public.employee_document_events)'::regprocedure),
          'e employee_document_events', '2a. one argument named e of the table''s row type (what PostgREST needs for a computed field)');
select is((select pg_get_function_result(oid) from pg_proc where oid = 'public.doc201_is_renewal(public.employee_document_events)'::regprocedure),
          'boolean', '2b. returns boolean');
select ok((select provolatile = 's' and not prosecdef and not proisstrict and prolang = (select oid from pg_language where lanname = 'sql')
             from pg_proc where oid = 'public.doc201_is_renewal(public.employee_document_events)'::regprocedure),
          '2c. LANGUAGE sql, STABLE, SECURITY INVOKER, not STRICT');
select ok((select proconfig @> array['search_path=pg_catalog, public']
             from pg_proc where oid = 'public.doc201_is_renewal(public.employee_document_events)'::regprocedure),
          '2d. search_path is pinned to pg_catalog, public');
select ok(not has_function_privilege('anon', 'public.doc201_is_renewal(public.employee_document_events)', 'EXECUTE'), '2e. anon cannot execute it');
select ok(has_function_privilege('authenticated', 'public.doc201_is_renewal(public.employee_document_events)', 'EXECUTE'), '2f. authenticated can execute it');
select ok(has_function_privilege('service_role', 'public.doc201_is_renewal(public.employee_document_events)', 'EXECUTE'), '2g. service_role can execute it');
select ok(not exists (select 1 from pg_proc p, aclexplode(p.proacl) a
                       where p.oid = 'public.doc201_is_renewal(public.employee_document_events)'::regprocedure and a.grantee = 0),
          '2h. PUBLIC has no EXECUTE');
-- the reader is a real active admin: since #2697 the events table is read per guard (admin tier / supervisor of the detachment / SA of the client base), so a bare authenticated role sees none
update public.profiles set roles = array['admin'], status = 'active' where id = pg_temp.usr();
select set_config('request.jwt.claims', json_build_object('sub', pg_temp.usr(), 'role', 'authenticated')::text, true);
set local role authenticated;
select is((select count(*) from public.employee_document_events e
            where e.kind in ('renewed', 'manual_edit') and e.doc201_is_renewal and e.employee_id between pg_temp.eid(1) and pg_temp.eid(14)),
          5::bigint, '2i. an active admin gets the same 5 renewals through the field');
reset role;
select set_config('request.jwt.claims', '', true);
set local role anon;
select throws_ok($$ select e.doc201_is_renewal from public.employee_document_events e $$, '42501', null, '2j. anon is refused');
reset role;

-- ---- 3. writer: the type-change marker guard --------------------------------------------------------------------------
create function pg_temp.upd(rid uuid, emp int, prev_typ uuid, prev_exp date, typ uuid, expiry date) returns jsonb language sql as $$
  select jsonb_build_object('op', 'update', 'doc201_type_ids', pg_temp.ids(), 'id', rid, 'reset_reminders', false,
    'prev', jsonb_build_object('employee_id', pg_temp.eid(emp), 'document_type_id', prev_typ, 'expiry_date', prev_exp),
    'row', jsonb_build_object('document_type_id', typ, 'document_number', 'N-2', 'issue_date', null, 'expiry_date', expiry,
                              'remarks', 'edited', 'updated_by', pg_temp.usr()))
$$;
create function pg_temp.rid(emp int, typ uuid) returns uuid language sql as
  $$ select id from public.employee_document_records where employee_id = pg_temp.eid(emp) and document_type_id = typ $$;
create function pg_temp.evn(emp int, typ uuid) returns bigint language sql as
  $$ select count(*) from public.employee_document_events where employee_id = pg_temp.eid(emp) and document_type_id = typ and kind = 'manual_edit' $$;
create table pg_temp.res (name text primary key, j jsonb);
create function pg_temp.run(nm text, p jsonb) returns jsonb language plpgsql as $$
declare r jsonb;
begin
  r := public.doc201_manual_record_write(p);
  insert into pg_temp.res values (nm, r) on conflict (name) do update set j = excluded.j;
  return r;
end $$;
create function pg_temp.j(nm text) returns jsonb language sql as $$ select j from pg_temp.res where name = nm $$;

-- A live submission for the marker (the FK target). Employees 21 and 22 hold one on type A.
insert into public.doc201_renewal_submissions (id, employee_id, document_type_id, status, proposed_expiry, file_path, submitted_by) values
  ('d0c20600-0000-4000-8000-0000000000c1', pg_temp.eid(21), pg_temp.ta(), 'pending', '2027-06-01', 'pgtap/rftg-21.pdf', pg_temp.usr()),
  ('d0c20600-0000-4000-8000-0000000000c2', pg_temp.eid(22), pg_temp.ta(), 'pending', '2027-06-01', 'pgtap/rftg-22.pdf', pg_temp.usr());
insert into public.employee_document_records (employee_id, document_type_id, document_number, expiry_date, pending_renewal_id, guard_last_nudged_at) values
  (pg_temp.eid(21), pg_temp.ta(), 'OLD', '2026-01-01', 'd0c20600-0000-4000-8000-0000000000c1', '2026-10-01 00:00:00+00'),
  (pg_temp.eid(22), pg_temp.ta(), 'OLD', '2026-01-01', 'd0c20600-0000-4000-8000-0000000000c2', '2026-10-01 00:00:00+00'),
  (pg_temp.eid(23), pg_temp.ta(), 'OLD', '2026-01-01', null,                                    '2026-10-01 00:00:00+00'),
  (pg_temp.eid(24), pg_temp.ta(), 'OLD', '2026-01-01', null,                                    '2026-10-01 00:00:00+00');

-- 21: type change A -> B with a renewal marker: misses, writes nothing
select lives_ok(format($f$ select pg_temp.run('g1', %L::jsonb) $f$, pg_temp.upd(pg_temp.rid(21, pg_temp.ta()), 21, pg_temp.ta(), '2026-01-01', pg_temp.tb(), '2026-09-09')),
  '3a. type change of a record holding a renewal marker does not error');
select ok(pg_temp.j('g1') = '{"row": null, "events": 0}'::jsonb, '3b. ...returns row null, 0 events');
select ok((select document_type_id = pg_temp.ta() and expiry_date = '2026-01-01' and document_number = 'OLD' and remarks is null
                  and pending_renewal_id = 'd0c20600-0000-4000-8000-0000000000c1' and guard_last_nudged_at = '2026-10-01 00:00:00+00'
             from public.employee_document_records where employee_id = pg_temp.eid(21)),
          '3c. ...the record is unchanged (type, expiry, number, marker, nudge stamp)');
select ok(pg_temp.evn(21, pg_temp.ta()) = 0 and pg_temp.evn(21, pg_temp.tb()) = 0
          and not exists (select 1 from public.employee_document_records where employee_id = pg_temp.eid(21) and document_type_id = pg_temp.tb()),
          '3d. ...no event on either type and no record on the new type');

-- 22: same-type edit with the marker still succeeds and keeps marker and nudge
select lives_ok(format($f$ select pg_temp.run('g2', %L::jsonb) $f$, pg_temp.upd(pg_temp.rid(22, pg_temp.ta()), 22, pg_temp.ta(), '2026-01-01', pg_temp.ta(), '2026-09-09')),
  '3e. a same-type edit of a record holding a renewal marker succeeds');
select ok((pg_temp.j('g2')->>'events')::int = 1 and pg_temp.j('g2')->'row'->>'expiry_date' = '2026-09-09', '3f. ...1 event, the new date is returned');
select ok((select expiry_date = '2026-09-09' and document_number = 'N-2' and pending_renewal_id = 'd0c20600-0000-4000-8000-0000000000c2'
                  and guard_last_nudged_at = '2026-10-01 00:00:00+00'
             from public.employee_document_records where employee_id = pg_temp.eid(22)),
          '3g. ...the marker and the nudge stamp are kept (same type)');

-- 23: type change without a marker: two events, never renewals, nudge cleared
select lives_ok(format($f$ select pg_temp.run('g3', %L::jsonb) $f$, pg_temp.upd(pg_temp.rid(23, pg_temp.ta()), 23, pg_temp.ta(), '2026-01-01', pg_temp.tb(), '2099-01-01')),
  '3h. type change of a record without a marker succeeds');
select ok((pg_temp.j('g3')->>'events')::int = 2 and pg_temp.j('g3')->'row'->>'document_type_id' = pg_temp.tb()::text, '3i. ...2 events, the row is now on the new type');
select ok((select document_type_id = pg_temp.tb() and expiry_date = '2099-01-01' and pending_renewal_id is null
             from public.employee_document_records where employee_id = pg_temp.eid(23)), '3j. ...the record moved to the new type with the new date');
select ok(exists (select 1 from public.employee_document_events where employee_id = pg_temp.eid(23) and document_type_id = pg_temp.ta()
                    and kind = 'manual_edit' and old_expiry = '2026-01-01' and new_expiry is null)
          and pg_temp.evn(23, pg_temp.ta()) = 1, '3k. ...old type: one event old -> NULL (Cleared)');
select ok(exists (select 1 from public.employee_document_events where employee_id = pg_temp.eid(23) and document_type_id = pg_temp.tb()
                    and kind = 'manual_edit' and old_expiry is null and new_expiry = '2099-01-01')
          and pg_temp.evn(23, pg_temp.tb()) = 1, '3l. ...new type: one event NULL -> new (Added)');
select ok(not exists (select 1 from public.employee_document_events e where e.employee_id = pg_temp.eid(23) and e.doc201_is_renewal),
          '3m. ...neither event is a renewal, though the expiry moved from the past to the future');
select ok((select guard_last_nudged_at is null from public.employee_document_records where employee_id = pg_temp.eid(23)),
          '3n. ...the nudge cooldown stamp is cleared');

-- 24: same-type edit without a marker keeps the nudge stamp
select lives_ok(format($f$ select pg_temp.run('g4', %L::jsonb) $f$, pg_temp.upd(pg_temp.rid(24, pg_temp.ta()), 24, pg_temp.ta(), '2026-01-01', pg_temp.ta(), '2099-01-01')),
  '3o. a same-type edit without a marker succeeds');
select ok((select guard_last_nudged_at = '2026-10-01 00:00:00+00' and document_type_id = pg_temp.ta()
             from public.employee_document_records where employee_id = pg_temp.eid(24)), '3p. ...the nudge cooldown stamp is kept');
select ok(exists (select 1 from public.employee_document_events e where e.employee_id = pg_temp.eid(24) and e.doc201_is_renewal),
          '3q. ...and that same-type edit IS a renewal (expired -> future), so 3m is the type change, not the dates');

-- ---- 4. writer: attributes and grants are unchanged -------------------------------------------------------------------
select ok((select prosecdef and provolatile = 'v' and proconfig @> array['search_path=public']
                  and proconfig @> array['lock_timeout=10s'] and proconfig @> array['statement_timeout=30s']
             from pg_proc where oid = 'public.doc201_manual_record_write(jsonb)'::regprocedure),
          '4a. SECURITY DEFINER, VOLATILE, search_path / lock_timeout / statement_timeout pinned');
select ok(not has_function_privilege('anon', 'public.doc201_manual_record_write(jsonb)', 'EXECUTE')
          and not has_function_privilege('authenticated', 'public.doc201_manual_record_write(jsonb)', 'EXECUTE')
          and has_function_privilege('service_role', 'public.doc201_manual_record_write(jsonb)', 'EXECUTE'),
          '4b. anon and authenticated cannot execute it, service_role can');
select ok(not exists (select 1 from pg_proc p, aclexplode(p.proacl) a
                       where p.oid = 'public.doc201_manual_record_write(jsonb)'::regprocedure and a.grantee = 0),
          '4c. PUBLIC has no EXECUTE');
select ok((select obj_description(oid, 'pg_proc') like '%Marker guard (20261104180000)%'
             from pg_proc where oid = 'public.doc201_manual_record_write(jsonb)'::regprocedure),
          '4d. the comment describes the marker guard');
select ok((select obj_description(oid, 'pg_proc') like '%renewed event or a hand renewal%'
             from pg_proc where oid = 'public.doc201_is_renewal(public.employee_document_events)'::regprocedure),
          '4e. the computed field has its comment');

select * from finish();
rollback;
