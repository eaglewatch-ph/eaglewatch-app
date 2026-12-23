-- Proof for migrations 20261109150000 / 20261109150100 section 2 (the hard-copy ledger doc201_hard_copy_receipts, its writer
-- doc201_record_hard_copy, the projection doc201_copy_rows / doc201_copy_status / doc201_copy_status_count and the counts RPC
-- doc201_hard_copy_missing_by_detachment).
-- Run by `supabase test db`; everything rolls back, synthetic fixtures only (.invalid addresses, fixed UUIDs).
--
-- Under test:
--   S  structure: RLS on, ONE select policy gated on is_admin_tier (never the literal admin array), no session write grants, no sequence
--      grant, no FK on employee_id, writer closed to anon / authenticated, the projection RPCs open to authenticated only.
--   C  the CHECK constraints (binding one-of, key pairing, action shapes, the promise window relative to made_at incl. the PHT midnight,
--      promiser matches role, promise uniqueness for uncarried rows only, carry uniqueness).
--   R  RLS under REAL roles: a guard (and the guard's linked account) reads only their own receipts, a plain 'sa' reads none, supervisor /
--      admin / department_manager (admin tier without the literal admin) read all; anon nothing; sessions cannot INSERT / UPDATE / DELETE
--      and cannot EXECUTE the writer. The projection shows each role exactly its audience (the LESC arm included).
--   W  writer: received, stale generation, stale expected receipt, no_document (deleted record, pending stub by marker / by submission,
--      no record, no licence), invalid (future date, before the issue date, ...), undo and idempotent undo, latest-cleared-wins, a renewal
--      (generation move) makes a receipt hard_stale, delete + recreate never matches, LESC follows license_generation not the record.
--   P  projection: the four soft states for records and for LESC, no Security License double count, stubs / inactive guards excluded,
--      filters, sort allowlist, paging with a unique tiebreak above 1,000 rows, count RPC = rows, counts-by-detachment = the projection.
--   D  an employee delete with receipts succeeds (no FK) and the receipts stay.
--
-- CONCURRENCY (receipt vs renewal, both orders) cannot run inside one pgTAP transaction; it was proven with two psql sessions on the
-- private stack doc201-hsc (recorded in the PR description / task report): session A opens a transaction, takes the writer's advisory
-- lock path by calling doc201_record_hard_copy and holds it; session B moves the licence / record expiry (the renewal) -- B is NOT blocked
-- by A (no row locks), and after both commit the receipt is bound to the generation it saw, so the projection reads hard_stale. Reverse
-- order: B commits the renewal first, then A's receipt with the old expected generation returns 'stale'. The sequential halves of both
-- orders are asserted below (W9, W10, W11).
begin;
create extension if not exists pgtap with schema extensions;
select plan(209);

-- ---- fixtures, created as the privileged connection ------------------------------------------------------------------
insert into auth.users (id, email, aud, role) values
  ('d0c22600-0000-4000-b000-000000000001', 'pgtap-hc-admin@pgtap.invalid', 'authenticated', 'authenticated'),
  ('d0c22600-0000-4000-b000-000000000002', 'pgtap-hc-sup@pgtap.invalid', 'authenticated', 'authenticated'),
  ('d0c22600-0000-4000-b000-000000000003', 'pgtap-hc-g1@pgtap.invalid', 'authenticated', 'authenticated'),
  ('d0c22600-0000-4000-b000-000000000004', 'pgtap-hc-g2@pgtap.invalid', 'authenticated', 'authenticated'),
  ('d0c22600-0000-4000-b000-000000000005', 'pgtap-hc-sa@pgtap.invalid', 'authenticated', 'authenticated'),
  ('d0c22600-0000-4000-b000-000000000006', 'pgtap-hc-dm@pgtap.invalid', 'authenticated', 'authenticated'),
  ('d0c22600-0000-4000-b000-000000000007', 'pgtap-hc-g1alt@pgtap.invalid', 'authenticated', 'authenticated');
update public.profiles set roles = array['admin'], status = 'active', full_name = 'HC Admin' where id = 'd0c22600-0000-4000-b000-000000000001';
update public.profiles set roles = array['supervisor'], status = 'active', full_name = 'HC Sup' where id = 'd0c22600-0000-4000-b000-000000000002';
update public.profiles set roles = array['guard'], status = 'active', full_name = 'HC G1' where id = 'd0c22600-0000-4000-b000-000000000003';
update public.profiles set roles = array['guard'], status = 'active', full_name = 'HC G2' where id = 'd0c22600-0000-4000-b000-000000000004';
update public.profiles set roles = array['sa'], status = 'active', full_name = 'HC SA' where id = 'd0c22600-0000-4000-b000-000000000005';
alter table public.profiles drop constraint if exists profiles_elevated_implies_admin;
update public.profiles set roles = array['department_manager'], status = 'active', full_name = 'HC DM' where id = 'd0c22600-0000-4000-b000-000000000006';
update public.profiles set roles = array['guard'], status = 'active', full_name = 'HC G1 Alt' where id = 'd0c22600-0000-4000-b000-000000000007';

insert into public.clients (id, name) values ('d0c22600-0000-4000-8000-0000000000d1', 'pgTAP HC Client');
insert into public.detachments (id, name, area, city, client_id, start_date) values
  ('d0c22600-0000-4000-8000-000000000001', 'pgTAP HC D1', 'NCR', 'Pgtap City', 'd0c22600-0000-4000-8000-0000000000d1', '2025-01-01'),
  ('d0c22600-0000-4000-8000-000000000002', 'pgTAP HC D2', 'NCR', 'Pgtap City', 'd0c22600-0000-4000-8000-0000000000d1', '2025-01-01'),
  ('d0c22600-0000-4000-8000-000000000003', 'pgTAP HC D3', 'NCR', 'Pgtap City', 'd0c22600-0000-4000-8000-0000000000d1', '2025-01-01'),
  ('d0c22600-0000-4000-8000-000000000004', 'pgTAP HC D4', 'NCR', 'Pgtap City', 'd0c22600-0000-4000-8000-0000000000d1', '2025-01-01');
-- these stand for existing types, open to the in-scope supervisor: a new type is HR-only unless said otherwise
insert into public.document_types (id, key, label, requires_expiry, hr_only) values
  ('d0c22600-0000-4000-8000-00000000a001', 'pgtap_hc_a', 'pgTAP HC A', true, false),
  ('d0c22600-0000-4000-8000-00000000a002', 'pgtap_hc_b', 'pgTAP HC B', true, false),
  ('d0c22600-0000-4000-8000-00000000a003', 'pgtap_hc_u', 'pgTAP HC U (undated)', false, false);
update public.document_types set chase_hard_copy = true, hr_only = false where key like 'pgtap%';  -- these stand for existing types: chased, open to supervisors

create function pg_temp.eid(n int) returns uuid language sql immutable as
  $$ select ('d0c22600-0000-4000-9000-' || lpad(to_hex(n), 12, '0'))::uuid $$;
create function pg_temp.did(n int) returns uuid language sql immutable as
  $$ select ('d0c22600-0000-4000-8000-' || lpad(to_hex(n), 12, '0'))::uuid $$;
create function pg_temp.ta() returns uuid language sql immutable as $$ select 'd0c22600-0000-4000-8000-00000000a001'::uuid $$;
create function pg_temp.tb() returns uuid language sql immutable as $$ select 'd0c22600-0000-4000-8000-00000000a002'::uuid $$;
create function pg_temp.tu() returns uuid language sql immutable as $$ select 'd0c22600-0000-4000-8000-00000000a003'::uuid $$;
create function pg_temp.tl() returns uuid language sql stable as $$ select id from public.document_types where key = 'security_license' $$;
create function pg_temp.tk(k text) returns uuid language sql stable as $$ select id from public.document_types where key = k $$;
create function pg_temp.u_admin() returns uuid language sql immutable as $$ select 'd0c22600-0000-4000-b000-000000000001'::uuid $$;
create function pg_temp.u_sup() returns uuid language sql immutable as $$ select 'd0c22600-0000-4000-b000-000000000002'::uuid $$;

-- employees: 1..3 (RLS / audience, D1 + D2), 11..19 writer tests (D1), 21..27 projection (D2), 31..70 ties (D4), 101..230 bulk (D3)
insert into public.employees (id, employee_type, status, detachment_id, first_name, last_name, user_id)
select pg_temp.eid(n), 'guard', 'on_duty', pg_temp.did(1), 'pgtap', 'hc-' || n,
       case n when 1 then 'd0c22600-0000-4000-b000-000000000003'::uuid when 2 then 'd0c22600-0000-4000-b000-000000000004'::uuid end
  from generate_series(1, 2) n;
insert into public.employees (id, employee_type, status, detachment_id, first_name, last_name)
values (pg_temp.eid(3), 'guard', 'on_duty', pg_temp.did(2), 'pgtap', 'hc-3');
update public.employees set linked_user_ids = array['d0c22600-0000-4000-b000-000000000007'::uuid] where id = pg_temp.eid(1);
insert into public.employees (id, employee_type, status, detachment_id, first_name, last_name)
select pg_temp.eid(n), 'guard', 'on_duty', pg_temp.did(1), 'pgtap', 'hc-' || n from generate_series(11, 19) n;
insert into public.employees (id, employee_type, status, detachment_id, first_name, last_name)
select pg_temp.eid(n), 'guard', case when n = 25 then 'dismissed' else 'on_duty' end, pg_temp.did(2), 'pgtap', 'hc-' || n
  from generate_series(21, 27) n;
insert into public.employees (id, employee_type, status, detachment_id, first_name, last_name)
select pg_temp.eid(n), 'guard', 'on_duty', pg_temp.did(4), 'Tie', 'Same' from generate_series(31, 70) n;
insert into public.employees (id, employee_type, status, detachment_id, first_name, last_name)
select pg_temp.eid(n), 'guard', 'on_duty', pg_temp.did(3), 'pgtap', 'bulk-' || n from generate_series(101, 230) n;
-- the supervisor account supervises D1, D2 and D3 (#2697: a supervisor reads only the guards of the detachments they supervise); not D4
insert into public.employees (id, employee_type, status, detachment_id, first_name, last_name, user_id)
values (pg_temp.eid(900), 'supervisor', 'on_duty', null, 'pgtap', 'hc-sup', pg_temp.u_sup());
insert into public.detachment_supervisors (detachment_id, employee_id, position)
select pg_temp.did(g), pg_temp.eid(900), 'Supervisor' from generate_series(1, 3) g;

-- a record: file => file_path set (no stamp unless stamped explicitly afterwards)
create function pg_temp.mk(emp int, typ uuid, issue date, expiry date, file text default null) returns uuid language sql as
  $$ insert into public.employee_document_records (employee_id, document_type_id, issue_date, expiry_date, file_path)
     values (pg_temp.eid(emp), typ, issue, expiry, file) returning id $$;
create function pg_temp.rid(emp int, typ uuid) returns uuid language sql as
  $$ select id from public.employee_document_records where employee_id = pg_temp.eid(emp) and document_type_id = typ $$;
create function pg_temp.gen(emp int, typ uuid) returns uuid language sql as
  $$ select generation from public.employee_document_records where employee_id = pg_temp.eid(emp) and document_type_id = typ $$;
create function pg_temp.lgen(emp int) returns uuid language sql as $$ select license_generation from public.employees where id = pg_temp.eid(emp) $$;
-- the writer, called as the admin profile
create function pg_temp.hc(emp int, k text, a text, d date, note text, eg uuid, er bigint, cl bigint, today date default '2026-11-09')
  returns jsonb language sql as
  $$ select public.doc201_record_hard_copy(pg_temp.eid(emp), k, a, d, note, eg, er, cl, pg_temp.u_admin(), today) $$;
create function pg_temp.rcv(emp int, k text, d date, eg uuid, er bigint default null) returns jsonb language sql as
  $$ select pg_temp.hc(emp, k, 'received', d, null, eg, er, null) $$;
create function pg_temp.st(j jsonb) returns text language sql immutable as $$ select j ->> 'status' $$;
create function pg_temp.rid_of(j jsonb) returns bigint language sql immutable as $$ select (j ->> 'receipt_id')::bigint $$;
create function pg_temp.nrows(emp int, k text) returns bigint language sql as
  $$ select count(*) from public.doc201_hard_copy_receipts where employee_id = pg_temp.eid(emp) and doc_key = k $$;
-- a raw ledger insert (superuser), defaults overridable
create function pg_temp.raw(over jsonb) returns void language plpgsql as $$
declare r public.doc201_hard_copy_receipts;
begin
  r := jsonb_populate_record(null::public.doc201_hard_copy_receipts,
         jsonb_build_object('employee_id', pg_temp.eid(19), 'document_type_id', pg_temp.ta(), 'doc_key', 'pgtap_hc_a',
                            'for_generation', gen_random_uuid(), 'action', 'received', 'received_on', '2026-11-01',
                            'recorded_by', pg_temp.u_admin()) || over);
  insert into public.doc201_hard_copy_receipts
    (employee_id, document_type_id, doc_key, for_record_id, for_generation, for_submission_id, action, clears_id, received_on, note,
     promise_id, promise_kind, promised_by, made_at, collected_on, promiser_role, promiser_employee_id, promiser_user_id,
     version_check, carried_from_id, recorded_by)
  values (r.employee_id, r.document_type_id, r.doc_key, r.for_record_id, r.for_generation, r.for_submission_id, r.action, r.clears_id,
          r.received_on, r.note, r.promise_id, r.promise_kind, r.promised_by, r.made_at, r.collected_on, r.promiser_role,
          r.promiser_employee_id, r.promiser_user_id, r.version_check, r.carried_from_id, r.recorded_by);
end $$;

-- ---- S. structure and privileges ------------------------------------------------------------------------------------
select is((select relrowsecurity from pg_class where oid = 'public.doc201_hard_copy_receipts'::regclass), true, 'S1. RLS is enabled on the ledger');
select is((select string_agg(policyname || ':' || permissive, ',' order by policyname) from pg_policies where schemaname = 'public' and tablename = 'doc201_hard_copy_receipts'),
          'doc201_hard_copy_receipts_hr_only_types:RESTRICTIVE,doc201_hard_copy_receipts_read:PERMISSIVE', 'S2. exactly the read policy and the restrictive HR-only narrowing');
select is((select cmd from pg_policies where schemaname = 'public' and tablename = 'doc201_hard_copy_receipts' and policyname = 'doc201_hard_copy_receipts_read'), 'SELECT', 'S3. the policy is a SELECT policy');
select ok((select qual like '%is_admin_tier%' and qual not like '%''admin''%' from pg_policies where schemaname = 'public' and tablename = 'doc201_hard_copy_receipts' and policyname = 'doc201_hard_copy_receipts_read'),
  'S4. the policy gates on is_admin_tier, never the literal admin array');
select is((select qual from pg_policies where schemaname = 'public' and tablename = 'doc201_hard_copy_receipts' and policyname = 'doc201_hard_copy_receipts_read'),
          (select replace(qual, 'employee_document_records.employee_id', 'doc201_hard_copy_receipts.employee_id') from pg_policies where schemaname = 'public' and tablename = 'employee_document_records' and policyname = 'edr_read'),
          'S5. the policy predicate is exactly edr_read''s (modulo the table name)');
select ok(not has_table_privilege('anon', 'public.doc201_hard_copy_receipts', 'SELECT')
          and not has_table_privilege('anon', 'public.doc201_hard_copy_receipts', 'INSERT'), 'S6. anon holds nothing on the ledger');
select ok(has_table_privilege('authenticated', 'public.doc201_hard_copy_receipts', 'SELECT')
          and not has_table_privilege('authenticated', 'public.doc201_hard_copy_receipts', 'INSERT')
          and not has_table_privilege('authenticated', 'public.doc201_hard_copy_receipts', 'UPDATE')
          and not has_table_privilege('authenticated', 'public.doc201_hard_copy_receipts', 'DELETE')
          and not has_table_privilege('authenticated', 'public.doc201_hard_copy_receipts', 'TRUNCATE'), 'S7. authenticated can only SELECT');
select ok(has_table_privilege('service_role', 'public.doc201_hard_copy_receipts', 'INSERT'), 'S8. service_role writes the ledger');
select ok(not has_sequence_privilege('authenticated', 'public.doc201_hard_copy_receipts_id_seq', 'USAGE')
          and not has_sequence_privilege('anon', 'public.doc201_hard_copy_receipts_id_seq', 'USAGE'), 'S9. the identity sequence is granted to no session role');
select is((select count(*)::int from pg_constraint where conrelid = 'public.doc201_hard_copy_receipts'::regclass and contype = 'f'
              and confrelid <> 'public.doc201_hard_copy_receipts'::regclass), 0, 'S10. no foreign key to employees / records / types (only the self references)');
select ok(not has_function_privilege('anon', 'public.doc201_record_hard_copy(uuid,text,text,date,text,uuid,bigint,bigint,uuid,date,uuid)', 'EXECUTE')
          and not has_function_privilege('authenticated', 'public.doc201_record_hard_copy(uuid,text,text,date,text,uuid,bigint,bigint,uuid,date,uuid)', 'EXECUTE')
          and has_function_privilege('service_role', 'public.doc201_record_hard_copy(uuid,text,text,date,text,uuid,bigint,bigint,uuid,date,uuid)', 'EXECUTE'),
  'S11. the writer is service_role only');
select ok((select prosecdef and 'search_path=public' = any (proconfig) from pg_proc where oid = 'public.doc201_record_hard_copy(uuid,text,text,date,text,uuid,bigint,bigint,uuid,date,uuid)'::regprocedure),
  'S12. the writer is SECURITY DEFINER with a pinned search_path');
select ok(has_function_privilege('authenticated', 'public.doc201_copy_status(date,uuid,uuid[],text,text,int,int,boolean)', 'EXECUTE')
          and has_function_privilege('authenticated', 'public.doc201_copy_status_count(date,uuid,uuid[],text)', 'EXECUTE')
          and has_function_privilege('authenticated', 'public.doc201_hard_copy_missing_by_detachment(date)', 'EXECUTE')
          and not has_function_privilege('anon', 'public.doc201_copy_status(date,uuid,uuid[],text,text,int,int,boolean)', 'EXECUTE')
          and not has_function_privilege('anon', 'public.doc201_copy_status_count(date,uuid,uuid[],text)', 'EXECUTE')
          and not has_function_privilege('anon', 'public.doc201_hard_copy_missing_by_detachment(date)', 'EXECUTE')
          and not has_function_privilege('anon', 'public.doc201_copy_rows(date,uuid,uuid[],boolean,boolean)', 'EXECUTE'),
  'S13. the projection / count RPCs are open to authenticated, closed to anon');
select ok((select not prosecdef from pg_proc where oid = 'public.doc201_copy_status(date,uuid,uuid[],text,text,int,int,boolean)'::regprocedure)
          and (select not prosecdef from pg_proc where oid = 'public.doc201_copy_status_count(date,uuid,uuid[],text)'::regprocedure)
          and (select not prosecdef from pg_proc where oid = 'public.doc201_hard_copy_missing_by_detachment(date)'::regprocedure)
          and (select not prosecdef from pg_proc where oid = 'public.doc201_copy_rows(date,uuid,uuid[],boolean,boolean)'::regprocedure),
  'S14. the projection RPCs are SECURITY INVOKER (the caller''s RLS applies)');
select ok(not has_function_privilege('authenticated', 'public.doc201_hard_copy_lock(uuid,text)', 'EXECUTE')
          and not has_function_privilege('anon', 'public.doc201_hard_copy_lock(uuid,text)', 'EXECUTE'), 'S15. the advisory-lock helper is not callable by sessions');

-- ---- C. constraints (superuser inserts, one violated rule each) ---------------------------------------------------------
select lives_ok($$ select pg_temp.raw('{}') $$, 'C1. a plain received row is valid');
select throws_ok($$ select pg_temp.raw('{"doc_key":"lesc"}') $$, '23514', null, 'C2. lesc with a document type id is refused (pairing)');
select throws_ok($$ select pg_temp.raw('{"document_type_id":null}') $$, '23514', null, 'C3. a catalog key without a document type id is refused (pairing)');
select lives_ok($$ select pg_temp.raw('{"doc_key":"lesc","document_type_id":null}') $$, 'C4. lesc with no document type id is valid');
select throws_ok($$ select pg_temp.raw('{"doc_key":"security_license"}') $$, '23514', null, 'C5. security_license is never a ledger key');
select throws_ok($$ select pg_temp.raw(jsonb_build_object('for_submission_id', gen_random_uuid())) $$, '23514', null, 'C6. generation AND submission together are refused (one-of)');
select throws_ok($$ select pg_temp.raw('{"for_generation":null}') $$, '23514', null, 'C7. neither generation nor submission is refused (one-of)');
select lives_ok($$ select pg_temp.raw(jsonb_build_object('for_generation', null, 'for_submission_id', gen_random_uuid())) $$, 'C8. a submission-bound row is valid');
select throws_ok($$ select pg_temp.raw('{"action":"received","received_on":null}') $$, '23514', null, 'C9. received without received_on is refused');
select throws_ok($$ select pg_temp.raw('{"action":"cleared","received_on":null}') $$, '23514', null, 'C10. cleared without clears_id is refused');
select throws_ok($$ select pg_temp.raw(jsonb_build_object('clears_id', (select min(id) from public.doc201_hard_copy_receipts))) $$, '23514', null, 'C11. clears_id on a received row is refused');
select throws_ok($$ select pg_temp.raw('{"clears_id":999999999,"action":"cleared","received_on":null}') $$, '23503', null, 'C12. clears_id must name an existing row');
select throws_ok($$ select pg_temp.raw(jsonb_build_object('note', repeat('x', 201))) $$, '23514', null, 'C13. a note over 200 characters is refused');
select lives_ok($$ select pg_temp.raw(jsonb_build_object('note', repeat('x', 200))) $$, 'C14. a 200-character note is valid');
select throws_ok($$ select pg_temp.raw('{"promise_id":"d0c22600-0000-4000-8000-00000000c001"}') $$, '23514', null, 'C15. promise columns on a received row are refused');
select throws_ok($$ select pg_temp.raw('{"version_check":"mismatch"}') $$, '23514', null, 'C16. version_check on a received row is refused');
-- promised rows: base override
create function pg_temp.prom(extra jsonb default '{}') returns void language sql as $$
  select pg_temp.raw('{"action":"promised","received_on":null,"promise_id":"d0c22600-0000-4000-8000-00000000c001","promise_kind":"will_submit",
                       "promised_by":"2026-11-09","made_at":"2026-11-02T10:00:00+08:00","promiser_role":"supervisor",
                       "promiser_user_id":"d0c22600-0000-4000-b000-000000000002"}'::jsonb || extra) $$;
select lives_ok($$ select pg_temp.prom() $$, 'C17. a promised row (window 7 days, supervisor promiser) is valid');
select throws_ok($$ select pg_temp.prom('{"promise_kind":"nope"}') $$, '23514', null, 'C18. promise_kind is will_submit | collected');
select throws_ok($$ select pg_temp.prom('{"promiser_role":"boss"}') $$, '23514', null, 'C19. promiser_role is guard | supervisor | hr');
select throws_ok($$ select pg_temp.prom('{"promise_id":"d0c22600-0000-4000-8000-00000000c002","promised_by":"2026-12-03"}') $$, '23514', null, 'C20. 31 days after made_at is refused');
select lives_ok($$ select pg_temp.prom('{"promise_id":"d0c22600-0000-4000-8000-00000000c003","promised_by":"2026-12-02"}') $$, 'C21. exactly 30 days after made_at is valid');
select throws_ok($$ select pg_temp.prom('{"promise_id":"d0c22600-0000-4000-8000-00000000c004","promised_by":"2026-11-01"}') $$, '23514', null, 'C22. a date before the PHT day of made_at is refused');
select lives_ok($$ select pg_temp.prom('{"promise_id":"d0c22600-0000-4000-8000-00000000c005","promised_by":"2026-11-02","made_at":"2026-11-01T17:00:00+00:00"}') $$,
  'C23. PHT midnight: 17:00Z on the 1st is the 2nd in Manila, so promised_by the 2nd is today');
select throws_ok($$ select pg_temp.prom('{"promise_id":"d0c22600-0000-4000-8000-00000000c006","promised_by":"2026-11-01","made_at":"2026-11-01T17:00:00+00:00"}') $$, '23514', null,
  'C24. PHT midnight: promised_by the 1st is yesterday for that made_at');
select lives_ok($$ select pg_temp.prom('{"promise_id":"d0c22600-0000-4000-8000-00000000c007","promised_by":"2026-11-04"}') $$,
  'C25. a promise already overdue today is valid: the window is relative to made_at, never now()');
select throws_ok($$ select pg_temp.prom('{"promise_id":"d0c22600-0000-4000-8000-00000000c008","promiser_user_id":null}') $$, '23514', null, 'C26. a supervisor promiser needs promiser_user_id');
select throws_ok($$ select pg_temp.prom('{"promise_id":"d0c22600-0000-4000-8000-00000000c009","promiser_employee_id":"d0c22600-0000-4000-9000-000000000001"}') $$, '23514', null,
  'C27. exactly one promiser column: a supervisor with an employee id as well is refused');
select throws_ok($$ select pg_temp.prom('{"promise_id":"d0c22600-0000-4000-8000-00000000c00a","promiser_role":"guard"}') $$, '23514', null, 'C28. a guard promiser needs promiser_employee_id, not a user');
select lives_ok($$ select pg_temp.prom('{"promise_id":"d0c22600-0000-4000-8000-00000000c00b","promiser_role":"guard","promiser_user_id":null,"promiser_employee_id":"d0c22600-0000-4000-9000-000000000001"}') $$,
  'C29. a guard promiser with the employee id is valid');
select throws_ok($$ select pg_temp.prom('{"promise_id":"d0c22600-0000-4000-8000-00000000c00c","promise_kind":"collected"}') $$, '23514', null, 'C30. a collected promise needs collected_on');
select lives_ok($$ select pg_temp.prom('{"promise_id":"d0c22600-0000-4000-8000-00000000c00d","promise_kind":"collected","collected_on":"2026-11-02"}') $$, 'C31. a collected promise with collected_on is valid');
select throws_ok($$ select pg_temp.prom('{"promise_id":"d0c22600-0000-4000-8000-00000000c00e","collected_on":"2026-11-02"}') $$, '23514', null, 'C32. collected_on on a will_submit promise is refused');
select throws_ok($$ select pg_temp.prom('{}') $$, '23505', null, 'C33. the same promise_id twice (uncarried) is refused');
select throws_ok($$ select pg_temp.prom('{"promise_id":"d0c22600-0000-4000-8000-00000000c00f","version_check":"x"}') $$, '23514', null, 'C34. version_check is mismatch only');
select lives_ok($$ select pg_temp.prom('{"promise_id":"d0c22600-0000-4000-8000-00000000c010","version_check":"mismatch"}') $$, 'C35. version_check = mismatch is valid on a promise');
-- a carry of the c001 promise keeps its promise_id: allowed once per source (carried_from_id UNIQUE), not covered by the promise uniqueness
select lives_ok($$ select pg_temp.prom(jsonb_build_object('carried_from_id', (select id from public.doc201_hard_copy_receipts where promise_id = 'd0c22600-0000-4000-8000-00000000c001' and carried_from_id is null))) $$,
  'C36. a carried copy of a promise keeps its promise_id');
select throws_ok($$ select pg_temp.prom(jsonb_build_object('carried_from_id', (select id from public.doc201_hard_copy_receipts where promise_id = 'd0c22600-0000-4000-8000-00000000c001' and carried_from_id is null))) $$,
  '23505', null, 'C37. a second carry of the same source row is refused (carried_from_id is unique)');

-- ---- W. writer -------------------------------------------------------------------------------------------------------
select pg_temp.mk(11, pg_temp.ta(), '2026-06-01', '2027-06-01');
select pg_temp.mk(12, pg_temp.ta(), '2026-06-01', '2027-06-01');
select pg_temp.mk(16, pg_temp.ta(), '2026-06-01', '2027-06-01');
select pg_temp.mk(17, pg_temp.ta(), '2026-06-01', '2027-06-01');
select pg_temp.mk(19, pg_temp.ta(), '2026-06-01', '2027-06-01');
select pg_temp.mk(19, pg_temp.tu(), null, null);
select pg_temp.mk(1, pg_temp.ta(), '2026-06-01', '2027-06-01');
select pg_temp.mk(2, pg_temp.ta(), '2026-06-01', '2027-06-01');
select pg_temp.mk(3, pg_temp.ta(), '2026-06-01', '2027-06-01');
update public.employees set license_expiry_date = '2027-03-01' where id in (pg_temp.eid(1), pg_temp.eid(2), pg_temp.eid(3));

create temp table w (k text primary key, j jsonb);

insert into w select 'w1', pg_temp.rcv(11, 'pgtap_hc_a', '2026-11-05', pg_temp.gen(11, pg_temp.ta()));
select is(pg_temp.st((select j from w where k = 'w1')), 'ok', 'W1a. a receipt on the current generation is recorded');
select is((select j ->> 'current_generation' from w where k = 'w1'), pg_temp.gen(11, pg_temp.ta())::text, 'W1b. current_generation is returned');
select is((select (for_generation, for_record_id, document_type_id, doc_key, action, received_on, recorded_by)::text
             from public.doc201_hard_copy_receipts where id = pg_temp.rid_of((select j from w where k = 'w1'))),
          (pg_temp.gen(11, pg_temp.ta()), pg_temp.rid(11, pg_temp.ta()), pg_temp.ta(), 'pgtap_hc_a', 'received', '2026-11-05'::date, pg_temp.u_admin())::text,
          'W1c. the row binds to the generation, record, type and actor');
select is(pg_temp.st(pg_temp.rcv(11, 'pgtap_hc_a', '2026-11-05', gen_random_uuid())), 'stale', 'W2a. a wrong expected generation is stale');
select is(pg_temp.nrows(11, 'pgtap_hc_a'), 1::bigint, 'W2b. a stale call writes nothing');
select is(pg_temp.st(pg_temp.rcv(11, 'pgtap_hc_a', '2026-11-06', pg_temp.gen(11, pg_temp.ta()), null)), 'stale',
  'W3a. expected_receipt NULL while a receipt exists is stale');
select is(pg_temp.st(pg_temp.rcv(11, 'pgtap_hc_a', '2026-11-06', pg_temp.gen(11, pg_temp.ta()), 999999)), 'stale', 'W3b. a wrong expected_receipt is stale');
insert into w select 'w4', pg_temp.rcv(11, 'pgtap_hc_a', '2026-11-06', pg_temp.gen(11, pg_temp.ta()), pg_temp.rid_of((select j from w where k = 'w1')));
select is(pg_temp.st((select j from w where k = 'w4')), 'ok', 'W4a. re-receiving with the receipt the dialog saw succeeds');
select is((select hard_received_on from public.doc201_copy_rows('2026-11-09', null, array[pg_temp.eid(11)]) where doc_key = 'pgtap_hc_a'), '2026-11-06'::date,
  'W4b. the projection shows the latest receipt');
select is((select hard_receipt_id from public.doc201_copy_rows('2026-11-09', null, array[pg_temp.eid(11)]) where doc_key = 'pgtap_hc_a'),
          pg_temp.rid_of((select j from w where k = 'w4')), 'W4c. ... and its id');
-- invalid
select is(pg_temp.hc(12, 'pgtap_hc_a', 'received', '2026-11-10', null, pg_temp.gen(12, pg_temp.ta()), null, null) ->> 'status', 'invalid', 'W5a. received_on after p_today is invalid');
select is(pg_temp.hc(12, 'pgtap_hc_a', 'received', '2026-05-31', null, pg_temp.gen(12, pg_temp.ta()), null, null) ->> 'reason', 'received_before_issue_date',
  'W5b. received_on before the document issue date is invalid');
select is(pg_temp.st(pg_temp.rcv(12, 'pgtap_hc_a', '2026-06-01', pg_temp.gen(12, pg_temp.ta()))), 'ok', 'W5c. received_on equal to the issue date is valid (and equal to today: boundary arms)');
select is(pg_temp.nrows(12, 'pgtap_hc_a'), 1::bigint, 'W5d. only the valid call wrote');
select is(pg_temp.hc(12, 'pgtap_hc_a', 'received', '2026-11-09', repeat('n', 201), pg_temp.gen(12, pg_temp.ta()), (select max(id) from public.doc201_hard_copy_receipts where employee_id = pg_temp.eid(12)), null) ->> 'reason',
  'note_too_long', 'W5e. a 201-character note is invalid');
select is(pg_temp.hc(12, 'nope_key', 'received', '2026-11-05', null, pg_temp.gen(12, pg_temp.ta()), null, null) ->> 'reason', 'unknown_doc_key', 'W5f. an unknown document key is invalid');
select is(pg_temp.hc(12, 'security_license', 'received', '2026-11-05', null, pg_temp.gen(12, pg_temp.ta()), null, null) ->> 'status', 'invalid', 'W5g. security_license is not a ledger key');
select is(pg_temp.hc(12, 'pgtap_hc_a', 'received', '2026-11-05', null, null, null, null) ->> 'reason', 'missing_argument', 'W5h. a missing expected generation is invalid');
select is(public.doc201_record_hard_copy(pg_temp.eid(12), 'pgtap_hc_a', 'received', '2026-11-05', null, pg_temp.gen(12, pg_temp.ta()), null, null, gen_random_uuid(), '2026-11-09') ->> 'reason',
  'unknown_actor', 'W5i. an actor that is not a profile is invalid');
select is(pg_temp.hc(12, 'pgtap_hc_a', 'received', null, null, pg_temp.gen(12, pg_temp.ta()), null, null) ->> 'status', 'invalid', 'W5j. received without a date is invalid');
select is(pg_temp.hc(12, 'pgtap_hc_a', 'frobnicate', '2026-11-05', null, pg_temp.gen(12, pg_temp.ta()), null, null) ->> 'status', 'invalid', 'W5k. an unknown action is invalid');
-- no_document
select is(pg_temp.st(pg_temp.rcv(13, 'pgtap_hc_a', '2026-11-05', gen_random_uuid())), 'no_document', 'W6a. no record of that key is no_document');
select is(pg_temp.st(public.doc201_record_hard_copy(gen_random_uuid(), 'pgtap_hc_a', 'received', '2026-11-05', null, gen_random_uuid(), null, null, pg_temp.u_admin(), '2026-11-09')), 'no_document',
  'W6b. an unknown employee is no_document');
select pg_temp.mk(14, pg_temp.tb(), null, null);
insert into public.doc201_renewal_submissions (employee_id, document_type_id, status, proposed_expiry, file_path, submitted_by)
  values (pg_temp.eid(14), pg_temp.tb(), 'pending', '2027-01-01', 'pgtap-hc/e14', pg_temp.u_admin());
select is(pg_temp.st(pg_temp.rcv(14, 'pgtap_hc_b', '2026-11-05', pg_temp.gen(14, pg_temp.tb()))), 'no_document', 'W6c. a pending stub (no expiry + a pending submission) is no_document');
select pg_temp.mk(15, pg_temp.tb(), null, null);
insert into public.doc201_renewal_submissions (employee_id, document_type_id, status, proposed_expiry, file_path, submitted_by)
  values (pg_temp.eid(15), pg_temp.tb(), 'pending', '2027-01-01', 'pgtap-hc/e15', pg_temp.u_admin());
update public.employee_document_records set pending_renewal_id = (select id from public.doc201_renewal_submissions where file_path = 'pgtap-hc/e15')
 where employee_id = pg_temp.eid(15);
select is(pg_temp.st(pg_temp.rcv(15, 'pgtap_hc_b', '2026-11-05', pg_temp.gen(15, pg_temp.tb()))), 'no_document', 'W6d. a pending stub carrying the marker is no_document');
select pg_temp.mk(15, pg_temp.tu(), null, null);
select is(pg_temp.st(pg_temp.rcv(15, 'pgtap_hc_u', '2026-11-05', pg_temp.gen(15, pg_temp.tu()))), 'ok', 'W6e. an undated type (no expiry, no pending) is a real document');
select is(pg_temp.st(pg_temp.rcv(13, 'lesc', '2026-11-05', gen_random_uuid())), 'no_document', 'W6f. lesc for an employee with no licence is no_document');
-- undo
insert into w select 'w7', pg_temp.hc(12, 'pgtap_hc_a', 'cleared', null, 'wrong paper', pg_temp.gen(12, pg_temp.ta()),
                                      (select max(id) from public.doc201_hard_copy_receipts where employee_id = pg_temp.eid(12) and action = 'received'),
                                      (select max(id) from public.doc201_hard_copy_receipts where employee_id = pg_temp.eid(12) and action = 'received'));
select is(pg_temp.st((select j from w where k = 'w7')), 'ok', 'W7a. the current receipt can be undone');
select is((select hard_receipt_id from public.doc201_copy_rows('2026-11-09', null, array[pg_temp.eid(12)]) where doc_key = 'pgtap_hc_a'), null::bigint, 'W7b. after the undo the document reads not received');
select is((select hard_stale from public.doc201_copy_rows('2026-11-09', null, array[pg_temp.eid(12)]) where doc_key = 'pgtap_hc_a'), false, 'W7c. ... and not hard_stale (an undo is not an old-generation receipt)');
select is((select (action, clears_id, note)::text from public.doc201_hard_copy_receipts where id = pg_temp.rid_of((select j from w where k = 'w7'))),
          ('cleared', (select max(id) from public.doc201_hard_copy_receipts where employee_id = pg_temp.eid(12) and action = 'received'), 'wrong paper')::text, 'W7d. the undo row names the receipt and keeps the note');
select is(pg_temp.hc(12, 'pgtap_hc_a', 'cleared', null, null, pg_temp.gen(12, pg_temp.ta()), null,
                     (select max(id) from public.doc201_hard_copy_receipts where employee_id = pg_temp.eid(12) and action = 'received')) ->> 'receipt_id',
          (select j ->> 'receipt_id' from w where k = 'w7'), 'W7e. a repeated undo is idempotent: the same undo row, no new row');
select is((select count(*) from public.doc201_hard_copy_receipts where employee_id = pg_temp.eid(12) and action = 'cleared'), 1::bigint, 'W7f. ... one cleared row only');
select is(pg_temp.hc(12, 'pgtap_hc_a', 'cleared', null, null, pg_temp.gen(12, pg_temp.ta()), null,
                     (select max(id) from public.doc201_hard_copy_receipts where employee_id = pg_temp.eid(12) and action = 'cleared')) ->> 'reason',
          'not_a_receipt_of_this_key', 'W7g. only a received row can be undone');
select is(pg_temp.hc(12, 'pgtap_hc_a', 'cleared', null, null, pg_temp.gen(12, pg_temp.ta()), null,
                     (select max(id) from public.doc201_hard_copy_receipts where employee_id = pg_temp.eid(11) and action = 'received')) ->> 'reason',
          'not_a_receipt_of_this_key', 'W7h. another employee''s receipt cannot be undone through this key');
-- latest cleared wins: r1 received, r2 received, clear r2 -> not received (r1 does not resurface)
insert into w select 'w8a', pg_temp.rcv(12, 'pgtap_hc_a', '2026-11-02', pg_temp.gen(12, pg_temp.ta()));
insert into w select 'w8b', pg_temp.rcv(12, 'pgtap_hc_a', '2026-11-03', pg_temp.gen(12, pg_temp.ta()), pg_temp.rid_of((select j from w where k = 'w8a')));
insert into w select 'w8c', pg_temp.hc(12, 'pgtap_hc_a', 'cleared', null, null, pg_temp.gen(12, pg_temp.ta()), pg_temp.rid_of((select j from w where k = 'w8b')), pg_temp.rid_of((select j from w where k = 'w8b')));
select is(pg_temp.st((select j from w where k = 'w8c')), 'ok', 'W8a. the second receipt is undone');
select is((select hard_receipt_id from public.doc201_copy_rows('2026-11-09', null, array[pg_temp.eid(12)]) where doc_key = 'pgtap_hc_a'), null::bigint,
  'W8b. the latest row is a clear: not received, the first receipt does not resurface');
select is(pg_temp.hc(12, 'pgtap_hc_a', 'cleared', null, null, pg_temp.gen(12, pg_temp.ta()), pg_temp.rid_of((select j from w where k = 'w8a')), pg_temp.rid_of((select j from w where k = 'w8a'))) ->> 'status',
          'stale', 'W8c. undoing a receipt that is no longer the effective one is stale');
select is(pg_temp.st(pg_temp.rcv(12, 'pgtap_hc_a', '2026-11-04', pg_temp.gen(12, pg_temp.ta()), null)), 'ok', 'W8d. after an undo a fresh receipt needs expected_receipt NULL');
-- W9. a renewal (generation move) makes the receipt stale
insert into w select 'w9', pg_temp.rcv(16, 'pgtap_hc_a', '2026-11-05', pg_temp.gen(16, pg_temp.ta()));
select is((select hard_receipt_id is not null and not hard_stale from public.doc201_copy_rows('2026-11-09', null, array[pg_temp.eid(16)]) where doc_key = 'pgtap_hc_a'), true, 'W9a. received before the renewal');
create temp table g16 as select pg_temp.gen(16, pg_temp.ta()) as g;
update public.employee_document_records set expiry_date = '2028-06-01' where id = pg_temp.rid(16, pg_temp.ta());
select isnt(pg_temp.gen(16, pg_temp.ta()), (select g from g16), 'W9b. the renewal moved the generation');
select is((select (hard_receipt_id is null, hard_stale)::text from public.doc201_copy_rows('2026-11-09', null, array[pg_temp.eid(16)]) where doc_key = 'pgtap_hc_a'), '(t,t)',
  'W9c. the old receipt reads hard_stale, not received');
select is(pg_temp.rcv(16, 'pgtap_hc_a', '2026-11-06', (select g from g16)) ->> 'status', 'stale', 'W9d. a receipt from the dialog opened before the renewal is stale (the other order)');
select is(pg_temp.rcv(16, 'pgtap_hc_a', '2026-11-06', (select g from g16)) ->> 'current_generation', pg_temp.gen(16, pg_temp.ta())::text, 'W9e. ... and returns the generation to reload');
select is(pg_temp.st(pg_temp.rcv(16, 'pgtap_hc_a', '2026-11-06', pg_temp.gen(16, pg_temp.ta()), null)), 'ok', 'W9f. a receipt for the new generation needs expected_receipt NULL (the old one is not effective)');
select is((select (hard_receipt_id is not null, hard_stale)::text from public.doc201_copy_rows('2026-11-09', null, array[pg_temp.eid(16)]) where doc_key = 'pgtap_hc_a'), '(t,f)', 'W9g. now received and not stale');
-- W10. delete + recreate never matches
insert into w select 'w10', pg_temp.rcv(17, 'pgtap_hc_a', '2026-11-05', pg_temp.gen(17, pg_temp.ta()));
create temp table g17 as select pg_temp.gen(17, pg_temp.ta()) as g;
delete from public.employee_document_records where id = pg_temp.rid(17, pg_temp.ta());
select is(pg_temp.st(pg_temp.rcv(17, 'pgtap_hc_a', '2026-11-06', (select g from g17))), 'no_document', 'W10a. after the record is deleted the key has no document');
select is((select count(*) from public.doc201_copy_rows('2026-11-09', null, array[pg_temp.eid(17)]) where doc_key = 'pgtap_hc_a'), 0::bigint, 'W10b. ... and no projection row');
select pg_temp.mk(17, pg_temp.ta(), '2026-06-01', '2027-06-01');
select is((select (hard_receipt_id is null, hard_stale)::text from public.doc201_copy_rows('2026-11-09', null, array[pg_temp.eid(17)]) where doc_key = 'pgtap_hc_a'), '(t,t)',
  'W10c. the same document recreated with the same dates is a NEW version: the old receipt is stale');
select is(pg_temp.rcv(17, 'pgtap_hc_a', '2026-11-06', (select g from g17)) ->> 'status', 'stale', 'W10d. ... and the old generation is refused');
-- W11. LESC follows license_generation, not the record
select pg_temp.mk(18, pg_temp.tl(), '2026-03-01', '2027-03-01');
update public.employees set license_expiry_date = '2027-03-01' where id = pg_temp.eid(18);
select is(pg_temp.rcv(18, 'lesc', '2026-02-28', pg_temp.lgen(18)) ->> 'reason', 'received_before_issue_date', 'W11a. LESC: the issue date comes from the security_license record');
insert into w select 'w11', pg_temp.rcv(18, 'lesc', '2026-11-05', pg_temp.lgen(18));
select is(pg_temp.st((select j from w where k = 'w11')), 'ok', 'W11b. a LESC receipt on the employee licence generation');
select is((select (document_type_id is null, for_record_id is null, for_generation = pg_temp.lgen(18))::text from public.doc201_hard_copy_receipts where id = pg_temp.rid_of((select j from w where k = 'w11'))),
          '(t,t,t)', 'W11c. LESC rows carry no type id and no record id, and bind to license_generation');
select is(pg_temp.st(pg_temp.rcv(18, 'lesc', '2026-11-05', pg_temp.gen(18, pg_temp.tl()))), 'stale', 'W11d. the security_license RECORD generation is not the LESC generation');
update public.employee_document_records set expiry_date = '2027-09-09' where id = pg_temp.rid(18, pg_temp.tl());
select is((select (hard_receipt_id is not null, hard_stale)::text from public.doc201_copy_rows('2026-11-09', null, array[pg_temp.eid(18)]) where doc_key = 'lesc'), '(t,f)',
  'W11e. editing the security_license record does not move the LESC receipt');
create temp table l18 as select pg_temp.lgen(18) as g;
update public.employees set license_expiry_date = '2028-03-01' where id = pg_temp.eid(18);
select isnt(pg_temp.lgen(18), (select g from l18), 'W11f. a licence change mints a new license_generation');
select is((select (hard_receipt_id is null, hard_stale)::text from public.doc201_copy_rows('2026-11-09', null, array[pg_temp.eid(18)]) where doc_key = 'lesc'), '(t,t)',
  'W11g. the LESC receipt is now hard_stale');
select is(pg_temp.rcv(18, 'lesc', '2026-11-06', (select g from l18)) ->> 'status', 'stale', 'W11h. the old licence generation is refused (the other order)');
delete from public.employee_document_records where id = pg_temp.rid(18, pg_temp.tl());
select is((select count(*) from public.doc201_copy_rows('2026-11-09', null, array[pg_temp.eid(18)]) where doc_key = 'lesc'), 1::bigint,
  'W11i. deleting the licence scan record leaves the employee licence row (and its receipts) intact');
select is(pg_temp.st(pg_temp.rcv(18, 'lesc', '2026-11-06', pg_temp.lgen(18))), 'ok', 'W11j. ... and a receipt still records');

-- ---- R. RLS under real roles -----------------------------------------------------------------------------------------
-- audience fixtures: receipts for employees 1, 2 and 3 (the writer, as superuser)
select pg_temp.rcv(1, 'pgtap_hc_a', '2026-11-05', pg_temp.gen(1, pg_temp.ta()));
select pg_temp.rcv(2, 'pgtap_hc_a', '2026-11-05', pg_temp.gen(2, pg_temp.ta()));
select pg_temp.rcv(3, 'pgtap_hc_a', '2026-11-05', pg_temp.gen(3, pg_temp.ta()));
select pg_temp.rcv(1, 'lesc', '2026-11-05', pg_temp.lgen(1));
select pg_temp.rcv(2, 'lesc', '2026-11-05', pg_temp.lgen(2));
select pg_temp.rcv(3, 'lesc', '2026-11-05', pg_temp.lgen(3));

set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"d0c22600-0000-4000-b000-000000000003","role":"authenticated"}', true);
select is((select count(*) from public.doc201_hard_copy_receipts
            where employee_id in ('d0c22600-0000-4000-9000-000000000001','d0c22600-0000-4000-9000-000000000002','d0c22600-0000-4000-9000-000000000003')), 2::bigint,
  'R1a. guard 1 reads only guard 1''s receipts (a TA and a LESC receipt)');
select is((select count(*) from public.doc201_hard_copy_receipts where employee_id = 'd0c22600-0000-4000-9000-000000000002'), 0::bigint, 'R1b. guard 1 cannot read guard 2''s receipts');
select is((select count(*) from public.doc201_copy_status('2026-11-09', null, array['d0c22600-0000-4000-9000-000000000001','d0c22600-0000-4000-9000-000000000002','d0c22600-0000-4000-9000-000000000003']::uuid[])), 2::bigint,
  'R1c. the projection shows guard 1 only their own rows (TA and LESC), not the other guards'' LESC rows');
select is((select count(*) from public.doc201_copy_status('2026-11-09', null, array['d0c22600-0000-4000-9000-000000000001','d0c22600-0000-4000-9000-000000000002']::uuid[])
            where hard_receipt_id is not null and hard_received_by_name = 'HC Admin'), 2::bigint,
  'R1d. the receipt "by" name is readable by the guard reader (profiles SELECT policy)');
select throws_ok($$ insert into public.doc201_hard_copy_receipts (employee_id, doc_key, for_generation, action, received_on, recorded_by)
                    values ('d0c22600-0000-4000-9000-000000000001', 'pgtap_hc_a', gen_random_uuid(), 'received', '2026-11-01', 'd0c22600-0000-4000-b000-000000000003') $$,
  '42501', null, 'R2a. a session cannot INSERT into the ledger');
select throws_ok($$ update public.doc201_hard_copy_receipts set note = 'x' $$, '42501', null, 'R2b. a session cannot UPDATE the ledger');
select throws_ok($$ delete from public.doc201_hard_copy_receipts $$, '42501', null, 'R2c. a session cannot DELETE from the ledger');
select throws_ok($$ select public.doc201_record_hard_copy('d0c22600-0000-4000-9000-000000000001', 'pgtap_hc_a', 'received', '2026-11-05', null, gen_random_uuid(), null, null,
                                                       'd0c22600-0000-4000-b000-000000000003', '2026-11-09') $$, '42501', null, 'R2d. a session cannot EXECUTE the writer');
select set_config('request.jwt.claims', '{"sub":"d0c22600-0000-4000-b000-000000000007","role":"authenticated"}', true);
select is((select count(*) from public.doc201_hard_copy_receipts where employee_id = 'd0c22600-0000-4000-9000-000000000001'), 2::bigint, 'R3a. the guard''s linked account reads the guard''s receipts');
select is((select count(*) from public.doc201_hard_copy_receipts where employee_id = 'd0c22600-0000-4000-9000-000000000002'), 0::bigint, 'R3b. ... and nobody else''s');
select set_config('request.jwt.claims', '{"sub":"d0c22600-0000-4000-b000-000000000004","role":"authenticated"}', true);
select is((select count(*) from public.doc201_hard_copy_receipts where employee_id = 'd0c22600-0000-4000-9000-000000000001'), 0::bigint, 'R4a. guard 2 cannot read guard 1''s receipts');
select is((select count(*) from public.doc201_hard_copy_receipts where employee_id = 'd0c22600-0000-4000-9000-000000000002'), 2::bigint, 'R4b. guard 2 reads their own');
select set_config('request.jwt.claims', '{"sub":"d0c22600-0000-4000-b000-000000000005","role":"authenticated"}', true);
select is((select count(*) from public.doc201_hard_copy_receipts), 0::bigint, 'R5a. a plain sa (neither admin tier, supervisor nor the guard) reads no receipts');
select is((select count(*) from public.doc201_copy_status('2026-11-09', null, array['d0c22600-0000-4000-9000-000000000001','d0c22600-0000-4000-9000-000000000002','d0c22600-0000-4000-9000-000000000003']::uuid[])),
  0::bigint, 'R5b. ... and the projection returns no rows (not "missing" rows)');
select set_config('request.jwt.claims', '{"sub":"d0c22600-0000-4000-b000-000000000002","role":"authenticated"}', true);
select is((select count(*) from public.doc201_hard_copy_receipts
            where employee_id in ('d0c22600-0000-4000-9000-000000000001','d0c22600-0000-4000-9000-000000000002','d0c22600-0000-4000-9000-000000000003')), 6::bigint,
  'R6a. a supervisor reads the receipts of the guards of the detachments they supervise (D1, D2)');
select is((select count(*) from public.doc201_copy_status('2026-11-09', null, array['d0c22600-0000-4000-9000-000000000001','d0c22600-0000-4000-9000-000000000002','d0c22600-0000-4000-9000-000000000003']::uuid[])),
  6::bigint, 'R6b. ... and the projection shows all six rows');
select set_config('request.jwt.claims', '{"sub":"d0c22600-0000-4000-b000-000000000001","role":"authenticated"}', true);
select is((select count(*) from public.doc201_hard_copy_receipts
            where employee_id in ('d0c22600-0000-4000-9000-000000000001','d0c22600-0000-4000-9000-000000000002','d0c22600-0000-4000-9000-000000000003')), 6::bigint, 'R7a. an admin reads all receipts');
select set_config('request.jwt.claims', '{"sub":"d0c22600-0000-4000-b000-000000000006","role":"authenticated"}', true);
select is((select count(*) from public.doc201_hard_copy_receipts
            where employee_id in ('d0c22600-0000-4000-9000-000000000001','d0c22600-0000-4000-9000-000000000002','d0c22600-0000-4000-9000-000000000003')), 6::bigint,
  'R8a. an admin-tier user without the literal admin role reads all receipts');
select is((select count(*) from public.doc201_copy_status('2026-11-09', null, array['d0c22600-0000-4000-9000-000000000001','d0c22600-0000-4000-9000-000000000002','d0c22600-0000-4000-9000-000000000003']::uuid[])),
  6::bigint, 'R8b. ... and the projection shows all six rows');
reset role;
set local role service_role;
select is((select count(*) from public.doc201_copy_status('2026-11-09', null, array['d0c22600-0000-4000-9000-000000000001','d0c22600-0000-4000-9000-000000000002','d0c22600-0000-4000-9000-000000000003']::uuid[])),
  6::bigint, 'R8c. the service role (RLS bypass) is not narrowed: all six rows, LESC included');
reset role;
set local role anon;
select throws_ok($$ select count(*) from public.doc201_hard_copy_receipts $$, '42501', null, 'R9a. anon cannot read the ledger');
select throws_ok($$ select * from public.doc201_copy_status('2026-11-09') $$, '42501', null, 'R9b. anon cannot call the projection');
reset role;

-- ---- P. projection ---------------------------------------------------------------------------------------------------
-- employee 21: TA current, TB unverified, TU none, NBI old, LESC current
select pg_temp.mk(21, pg_temp.ta(), '2026-06-01', '2027-01-01', 'pgtap-hc/21a');
update public.employee_document_records set file_generation = generation where id = pg_temp.rid(21, pg_temp.ta());
select pg_temp.mk(21, pg_temp.tb(), '2026-06-01', '2027-01-01', 'pgtap-hc/21b');
select pg_temp.mk(21, pg_temp.tu(), null, null);
select pg_temp.mk(21, pg_temp.tk('nbi_clearance'), '2026-06-01', '2027-01-01', 'pgtap-hc/21n');
update public.employee_document_records set file_generation = generation where id = pg_temp.rid(21, pg_temp.tk('nbi_clearance'));
update public.employee_document_records set expiry_date = '2027-02-02' where id = pg_temp.rid(21, pg_temp.tk('nbi_clearance'));
update public.employees set license_expiry_date = '2027-05-05' where id = pg_temp.eid(21);
select pg_temp.mk(21, pg_temp.tl(), '2026-05-05', '2027-05-05', 'pgtap-hc/21l');
update public.employee_document_records set file_license_generation = (select license_generation from public.employees where id = pg_temp.eid(21)) where id = pg_temp.rid(21, pg_temp.tl());
-- 22: licence, no security_license record -> lesc none
update public.employees set license_expiry_date = '2027-05-05' where id = pg_temp.eid(22);
select pg_temp.mk(22, pg_temp.ta(), '2026-06-01', '2027-01-01');
-- 23: licence + scan, no stamp -> lesc unverified
update public.employees set license_expiry_date = '2027-05-05' where id = pg_temp.eid(23);
select pg_temp.mk(23, pg_temp.tl(), '2026-05-05', '2027-05-05', 'pgtap-hc/23l');
-- 24: stamped, then the licence moves -> old
update public.employees set license_expiry_date = '2027-05-05' where id = pg_temp.eid(24);
select pg_temp.mk(24, pg_temp.tl(), '2026-05-05', '2027-05-05', 'pgtap-hc/24l');
update public.employee_document_records set file_license_generation = (select license_generation from public.employees where id = pg_temp.eid(24)) where id = pg_temp.rid(24, pg_temp.tl());
update public.employees set license_expiry_date = '2028-05-05' where id = pg_temp.eid(24);
-- 25: dismissed guard with a record and a licence -> excluded
select pg_temp.mk(25, pg_temp.ta(), '2026-06-01', '2027-01-01');
update public.employees set license_expiry_date = '2027-05-05' where id = pg_temp.eid(25);
-- 26: a security_license record but no licence on the employee -> no lesc row, no record row
select pg_temp.mk(26, pg_temp.tl(), '2026-05-05', '2027-05-05', 'pgtap-hc/26l');
-- 27: an expired document with a receipt: still a row, flagged expired
select pg_temp.mk(27, pg_temp.ta(), '2025-01-01', '2026-01-01');
select pg_temp.rcv(27, 'pgtap_hc_a', '2026-11-05', pg_temp.gen(27, pg_temp.ta()));
select pg_temp.rcv(21, 'pgtap_hc_a', '2026-11-05', pg_temp.gen(21, pg_temp.ta()));
select pg_temp.rcv(21, 'lesc', '2026-11-05', pg_temp.lgen(21));
select pg_temp.rcv(24, 'lesc', '2026-11-05', pg_temp.lgen(24));
update public.employees set license_expiry_date = '2029-05-05' where id = pg_temp.eid(24);

create function pg_temp.p(emp int) returns table (doc_key text, soft_state text, hard_received_on date, hard_stale boolean, is_expired boolean) language sql as
  $$ select doc_key, soft_state, hard_received_on, hard_stale, is_expired from public.doc201_copy_rows('2026-11-09', null, array[pg_temp.eid(emp)]) where lane = 'current' order by doc_key $$;  -- the current lane (the pending lane is proven in doc201_promises.test.sql)
select is((select string_agg(doc_key || '=' || soft_state, ',' order by doc_key) from pg_temp.p(21)),
          'lesc=current,nbi_clearance=old,pgtap_hc_a=current,pgtap_hc_b=unverified,pgtap_hc_u=none', 'P1a. soft states for records (current / old / unverified / none) and LESC current');
select is((select soft_state from pg_temp.p(22) where doc_key = 'lesc'), 'none', 'P1b. LESC with no scan record is none');
select is((select soft_state from pg_temp.p(23) where doc_key = 'lesc'), 'unverified', 'P1c. LESC with a scan but no stamp is unverified');
select is((select soft_state from pg_temp.p(24) where doc_key = 'lesc'), 'old', 'P1d. LESC whose licence moved after the scan is old');
select is((select count(*) from public.doc201_copy_rows('2026-11-09', null, null) where doc_key = 'security_license'), 0::bigint, 'P2a. no row has the security_license key');
select is((select count(*) from public.doc201_copy_rows('2026-11-09', null, array[pg_temp.eid(21)]) where doc_key = 'lesc'), 1::bigint, 'P2b. exactly one LESC row per licence (the record is not counted again)');
select is((select count(*) from pg_temp.p(26)), 0::bigint, 'P2c. a security_license record without an employee licence yields no row');
select is((select document_type_id from public.doc201_copy_rows('2026-11-09', null, array[pg_temp.eid(21)]) where doc_key = 'lesc'), null::uuid, 'P2d. the LESC row has no document_type_id');
select is((select record_id from public.doc201_copy_rows('2026-11-09', null, array[pg_temp.eid(21)]) where doc_key = 'lesc'), pg_temp.rid(21, pg_temp.tl()), 'P2e. ... and carries the scan record id');
select is((select count(*) from pg_temp.p(25)), 0::bigint, 'P3a. a dismissed guard has no rows');
select is((select count(*) from pg_temp.p(14)), 0::bigint, 'P3b. a pending stub is not a document');
select is((select count(*) from pg_temp.p(15) where doc_key = 'pgtap_hc_u'), 1::bigint, 'P3c. an undated record (NULL expiry, no pending) is a row');
select is((select (is_expired, hard_received_on)::text from pg_temp.p(27) where doc_key = 'pgtap_hc_a'), '(t,2026-11-05)', 'P3d. an expired document still has a row, flagged is_expired, with its receipt');
select is((select hard_stale from pg_temp.p(24) where doc_key = 'lesc'), true, 'P3e. a LESC receipt before a licence move is hard_stale');
select is((select string_agg(doc_key, ',' order by doc_key) from public.doc201_copy_rows('2026-11-09', pg_temp.did(2), null) where employee_id = pg_temp.eid(21) and doc_key like 'pgtap%'),
          'pgtap_hc_a,pgtap_hc_b,pgtap_hc_u', 'P3f. the detachment filter keeps the guard''s documents (sanity)');
select is((select count(*) from public.doc201_copy_rows('2026-11-09', pg_temp.did(1), array[pg_temp.eid(21)])), 0::bigint, 'P3g. detachment filter AND employee filter intersect');
-- filters
select is((select count(*) from public.doc201_copy_status('2026-11-09', pg_temp.did(2), null, 'hard_missing', null, 1000, 0)),
          (select count(*) from public.doc201_copy_rows('2026-11-09', pg_temp.did(2)) where hard_receipt_id is null), 'P4a. hard_missing = rows with no current receipt');
select is((select count(*) from public.doc201_copy_status('2026-11-09', pg_temp.did(2), null, 'soft_missing', null, 1000, 0)),
          (select count(*) from public.doc201_copy_rows('2026-11-09', pg_temp.did(2)) where soft_state <> 'current'), 'P4b. soft_missing = no current scan (none / old / unverified)');
select is((select count(*) from public.doc201_copy_status('2026-11-09', pg_temp.did(2), null, 'both_missing', null, 1000, 0)),
          (select count(*) from public.doc201_copy_rows('2026-11-09', pg_temp.did(2)) where soft_state <> 'current' and hard_receipt_id is null), 'P4c. both_missing = both');
select is((select string_agg(doc_key || '/' || employee_id::text, ',' order by doc_key) from public.doc201_copy_status('2026-11-09', pg_temp.did(2), array[pg_temp.eid(21)], 'both_missing', null, 1000, 0)),
          'nbi_clearance/' || pg_temp.eid(21) || ',pgtap_hc_b/' || pg_temp.eid(21) || ',pgtap_hc_u/' || pg_temp.eid(21), 'P4d. guard 21: nbi (old, no receipt), b (unverified), u (none) are both-missing; a (current + received) and lesc are not');
select throws_ok($$ select * from public.doc201_copy_status('2026-11-09', null, null, 'bogus') $$, '22023', null, 'P5a. an unknown filter is refused');
select throws_ok($$ select * from public.doc201_copy_status('2026-11-09', null, null, null, 'password') $$, '22023', null, 'P5b. an unknown sort is refused (allowlist)');
select throws_ok($$ select * from public.doc201_copy_status('2026-11-09', null, null, null, null, 1001, 0) $$, '22023', null, 'P5c. a page over 1000 rows is refused');
select throws_ok($$ select * from public.doc201_copy_status_count('2026-11-09', null, null, 'bogus') $$, '22023', null, 'P5d. the count RPC refuses an unknown filter too');
select lives_ok($$ select * from public.doc201_copy_status('2026-11-09', null, null, null, 'hard_received_on_desc', 5, 0) $$, 'P5e. a sort with the _desc suffix is accepted');
-- ties: 40 employees x 2 records with identical names / expiries; pages of 7 must tile the full ordering
insert into public.employee_document_records (employee_id, document_type_id, issue_date, expiry_date)
select pg_temp.eid(n), t, '2026-06-01', '2027-07-07' from generate_series(31, 70) n cross join (values (pg_temp.ta()), (pg_temp.tb())) v(t);
select is((select count(*) from public.doc201_copy_status('2026-11-09', pg_temp.did(4), null, null, 'expiry_date', 1000, 0)), 80::bigint, 'P6a. the tie fixture has 80 rows');
select is((select count(distinct (employee_id, doc_key)) from public.doc201_copy_status('2026-11-09', pg_temp.did(4), null, null, 'expiry_date', 1000, 0)), 80::bigint, 'P6b. rows are unique by (employee_id, doc_key)');
select is((select array_agg(x.employee_id::text || x.doc_key order by g.off, x.n)
             from generate_series(0, 80, 7) g(off)
             cross join lateral (select s.employee_id, s.doc_key, row_number() over () n
                                   from public.doc201_copy_status('2026-11-09', pg_temp.did(4), null, null, 'expiry_date_desc', 7, g.off) s) x),
          (select array_agg(s.employee_id::text || s.doc_key order by s.n) from
             (select employee_id, doc_key, row_number() over () n from public.doc201_copy_status('2026-11-09', pg_temp.did(4), null, null, 'expiry_date_desc', 1000, 0)) s),
          'P6c. pages of 7 over a fully tied sort concatenate to the full ordering (no gaps, no repeats)');
select is((select array_agg(employee_id::text || doc_key) from public.doc201_copy_status('2026-11-09', pg_temp.did(4), null, null, 'guard_name', 1000, 0)),
          (select array_agg(employee_id::text || doc_key order by employee_id, doc_key) from public.doc201_copy_rows('2026-11-09', pg_temp.did(4))),
          'P6d. a tied sort falls back to (employee_id, doc_key)');
select is((select array_agg(doc_label) from (select doc_label from public.doc201_copy_status('2026-11-09', null, array[pg_temp.eid(21)], null, 'doc_label', 100, 0)) s),
          (select array_agg(doc_label order by doc_label) from public.doc201_copy_rows('2026-11-09', null, array[pg_temp.eid(21)])), 'P6e. sort by doc_label ascending');
select is((select array_agg(soft_state) from public.doc201_copy_status('2026-11-09', null, array[pg_temp.eid(21)], null, 'soft_state', 100, 0)),
          array['none', 'unverified', 'old', 'current', 'current'], 'P6f. soft_state sorts none < unverified < old < current');
select is((select array_agg(soft_state) from public.doc201_copy_status('2026-11-09', null, array[pg_temp.eid(21)], null, 'soft_state_desc', 100, 0)),
          array['current', 'current', 'old', 'unverified', 'none'], 'P6g. ... and descending');
-- more than 1,000 rows: 130 guards x (9 catalog types + licence) = 1,300 rows in D3
insert into public.employee_document_records (employee_id, document_type_id, issue_date, expiry_date)
select pg_temp.eid(n), dt.id, '2026-01-01', '2027-01-01'
  from generate_series(101, 230) n cross join public.document_types dt where dt.key <> 'security_license' and dt.key not like 'pgtap%' and dt.key <> 'resignation_letter' and not dt.hr_only;  -- the existing types, not the HR-only catalog
update public.employees set license_expiry_date = '2027-06-06' where id between pg_temp.eid(101) and pg_temp.eid(230);
select is((select count(*) from public.doc201_copy_rows('2026-11-09', pg_temp.did(3))), 1300::bigint, 'P7a. the bulk fixture projects 1,300 rows');
select is(public.doc201_copy_status_count('2026-11-09', pg_temp.did(3)), 1300::bigint, 'P7c. the count RPC equals the row count above 1,000');
select is((select count(*) from public.doc201_copy_status('2026-11-09', pg_temp.did(3), null, null, 'guard_name', 1000, 0)), 1000::bigint, 'P7d. page 1 is 1,000 rows');
select is((select count(*) from public.doc201_copy_status('2026-11-09', pg_temp.did(3), null, null, 'guard_name', 1000, 1000)), 300::bigint, 'P7e. page 2 is the remaining 300');
select is((select count(distinct (employee_id, doc_key)) from (
             select employee_id, doc_key from public.doc201_copy_status('2026-11-09', pg_temp.did(3), null, null, 'guard_name', 1000, 0)
             union all
             select employee_id, doc_key from public.doc201_copy_status('2026-11-09', pg_temp.did(3), null, null, 'guard_name', 1000, 1000)) s), 1300::bigint,
  'P7f. the two pages together are all 1,300 distinct rows');
select is(public.doc201_copy_status_count('2026-11-09', pg_temp.did(3), null, 'hard_missing'), 1300::bigint, 'P7g. filtered count: all 1,300 lack a receipt');
select is(public.doc201_copy_status_count('2026-11-09', pg_temp.did(3), null, 'soft_missing'), 1300::bigint, 'P7h. ... and lack a current scan');
select is(public.doc201_copy_status_count('2026-11-09', pg_temp.did(2), null, 'hard_missing'),
          (select count(*) from public.doc201_copy_status('2026-11-09', pg_temp.did(2), null, 'hard_missing', null, 1000, 0)), 'P7i. count = rows for a filter on D2');
-- counts by detachment = the projection per detachment x key (current = not expired)
create temp table cnt_a as select detachment_id, doc_key, missing_count from public.doc201_hard_copy_missing_by_detachment('2026-11-09')
  where detachment_id in (select pg_temp.did(g) from generate_series(1, 4) g);
create temp table cnt_b as select detachment_id, doc_key, count(*)::bigint as missing_count from public.doc201_copy_rows('2026-11-09')
  where lane = 'current' and not is_expired and hard_receipt_id is null and detachment_id in (select pg_temp.did(g) from generate_series(1, 4) g) group by 1, 2;
select cmp_ok((select count(*) from cnt_a), '>', 15::bigint, 'P8a0. the counts RPC returns many detachment x key rows for the fixtures');
select is((select count(*) from ((select * from cnt_a except select * from cnt_b) union all (select * from cnt_b except select * from cnt_a)) s), 0::bigint,
  'P8a. counts-by-detachment equals the projection per detachment x key, both directions');
select is((select missing_count from public.doc201_hard_copy_missing_by_detachment('2026-11-09') where detachment_id = pg_temp.did(2) and doc_key = 'pgtap_hc_a'),
          (select count(*) from public.doc201_copy_status('2026-11-09', pg_temp.did(2), null, 'hard_missing', null, 1000, 0) where doc_key = 'pgtap_hc_a' and not is_expired),
          'P8b. D2 / pgtap_hc_a: the count RPC equals the filtered list (expired and received rows excluded)');
select is((select missing_count from public.doc201_hard_copy_missing_by_detachment('2026-11-09') where detachment_id = pg_temp.did(3) and doc_key = 'lesc'), 130::bigint, 'P8c. D3 lesc: 130 licences with no receipt');
select is((select count(*) from public.doc201_hard_copy_missing_by_detachment('2026-11-09') where doc_key = 'security_license'), 0::bigint, 'P8d. the counts never carry the security_license key');
select is((select missing_count from public.doc201_hard_copy_missing_by_detachment('2026-11-09') where detachment_id = pg_temp.did(2) and doc_key = 'pgtap_hc_u'), 1::bigint,
  'P8e. an undated document with no receipt counts as current and missing');
select is((select count(*) from public.doc201_hard_copy_missing_by_detachment('2026-11-09') where detachment_id = pg_temp.did(2) and doc_key = 'nbi_clearance'), 1::bigint, 'P8f. D2 / nbi_clearance appears (guard 21)');
-- as the supervisor, the counts equal the admin's (same audience); as the plain sa, nothing
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"d0c22600-0000-4000-b000-000000000002","role":"authenticated"}', true);
select is((select sum(missing_count)::bigint from public.doc201_hard_copy_missing_by_detachment('2026-11-09') where detachment_id = 'd0c22600-0000-4000-8000-000000000003'), 1300::bigint,
  'P9a. a supervisor of the bulk detachment sees its counts (130 x 10)');
select set_config('request.jwt.claims', '{"sub":"d0c22600-0000-4000-b000-000000000005","role":"authenticated"}', true);
select is((select count(*) from public.doc201_hard_copy_missing_by_detachment('2026-11-09') where detachment_id = 'd0c22600-0000-4000-8000-000000000003'), 0::bigint,
  'P9b. a plain sa gets no rows from the counts RPC (a scope it cannot read is empty, not "missing")');
select is(public.doc201_copy_status_count('2026-11-09', 'd0c22600-0000-4000-8000-000000000003'), 0::bigint, 'P9c. ... and a zero count');
reset role;

-- ---- T13. the resignation letter (#2607): paper tracking takes the catalog key, also for a guard who has since resigned -------------
-- Catches: the ledger refusing the new key (unknown_doc_key / no_document) or refusing a late original after the guard's exit.
alter table public.document_types disable trigger document_types_resignation_guard;
update public.document_types set is_active = true where key = 'resignation_letter';
alter table public.document_types enable trigger document_types_resignation_guard;
select is(pg_temp.st(pg_temp.rcv(12, 'resignation_letter', '2026-11-05', gen_random_uuid())), 'no_document', 'T13a. no letter record yet: a receipt is refused (no_document, not unknown_doc_key)');
insert into public.employee_document_records (employee_id, document_type_id, expiry_date) values (pg_temp.eid(12), pg_temp.tk('resignation_letter'), '2027-02-01');
select is((select count(*) from public.doc201_copy_rows('2026-11-09', null, array[pg_temp.eid(12)]) where doc_key = 'resignation_letter' and hard_receipt_id is null), 1::bigint,
  'T13b. the letter shows as paper-missing before the receipt');
select is(pg_temp.st(pg_temp.rcv(12, 'resignation_letter', '2026-11-05', pg_temp.gen(12, pg_temp.tk('resignation_letter')))), 'ok', 'T13c. the receipt for resignation_letter is recorded');
select is((select count(*) from public.doc201_copy_rows('2026-11-09', null, array[pg_temp.eid(12)]) where doc_key = 'resignation_letter' and hard_receipt_id is not null), 1::bigint,
  'T13d. ... and the letter is no longer paper-missing');
update public.employees set status = 'resigned' where id = pg_temp.eid(12);
select is(pg_temp.nrows(12, 'resignation_letter'), 1::bigint, 'T13e. fixture: one receipt before the exit');
select is(pg_temp.st(pg_temp.hc(12, 'resignation_letter', 'received', '2026-11-08', 'late original', pg_temp.gen(12, pg_temp.tk('resignation_letter')), (select max(id) from public.doc201_hard_copy_receipts where employee_id = pg_temp.eid(12) and doc_key = 'resignation_letter'), null)),
  'ok', 'T13f. a receipt after the guard resigned is still recorded');

-- ---- T14. doc201_hard_copy_latest_many (#2768): one call for a page of guards, the receipt rule stays in the single function --------------
-- Catches: a second copy of the receipt rule drifting from doc201_hard_copy_latest, a fan-out of one call per guard, and a batch that skips receipts RLS.
insert into public.employees (id, employee_type, status, detachment_id, first_name, last_name)
select pg_temp.eid(n), 'guard', 'on_duty', pg_temp.did(1), 'pgtap', 'hc-' || n from generate_series(28, 30) n;
select pg_temp.mk(28, pg_temp.ta(), '2026-01-01', '2027-06-01');
select pg_temp.mk(29, pg_temp.ta(), '2026-01-01', '2027-06-01');
select pg_temp.rcv(28, 'pgtap_hc_a', '2026-11-05', pg_temp.gen(28, pg_temp.ta()));
select pg_temp.rcv(29, 'pgtap_hc_a', '2026-11-05', pg_temp.gen(29, pg_temp.ta()));
select pg_temp.hc(29, 'pgtap_hc_a', 'cleared', null, null, pg_temp.gen(29, pg_temp.ta()),
  (select max(id) from public.doc201_hard_copy_receipts where employee_id = pg_temp.eid(29) and action = 'received'),
  (select max(id) from public.doc201_hard_copy_receipts where employee_id = pg_temp.eid(29) and action = 'received'));
select is((select count(*) from public.doc201_hard_copy_latest_many(array[pg_temp.eid(28), pg_temp.eid(29), pg_temp.eid(30)], 'pgtap_hc_a')), 2::bigint,
  'T14a. three guards (received / received then cleared / none): exactly two rows come back');
select is((select action from public.doc201_hard_copy_latest_many(array[pg_temp.eid(28), pg_temp.eid(29), pg_temp.eid(30)], 'pgtap_hc_a') where employee_id = pg_temp.eid(28)),
  'received', 'T14b. the received guard shows the received row');
select is((select action from public.doc201_hard_copy_latest_many(array[pg_temp.eid(28), pg_temp.eid(29), pg_temp.eid(30)], 'pgtap_hc_a') where employee_id = pg_temp.eid(29)),
  'cleared', 'T14c. the guard whose receipt was undone shows the cleared row (it, not the old receipt, is the latest state)');
select is((select count(*) from public.doc201_hard_copy_latest_many(array[pg_temp.eid(28), pg_temp.eid(29), pg_temp.eid(30)], 'pgtap_hc_a') where employee_id = pg_temp.eid(30)),
  0::bigint, 'T14d. the guard with no receipt has no row');
select is((select array_agg((employee_id, id, action, for_generation)::text order by employee_id) from public.doc201_hard_copy_latest_many(array[pg_temp.eid(28), pg_temp.eid(29), pg_temp.eid(30)], 'pgtap_hc_a')),
  (select array_agg((e, l.id, l.action, l.for_generation)::text order by e) from unnest(array[pg_temp.eid(28), pg_temp.eid(29), pg_temp.eid(30)]) e cross join lateral public.doc201_hard_copy_latest(e, 'pgtap_hc_a') l),
  'T14e. every row equals what the single-guard function returns (one rule, not two)');
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"d0c22600-0000-4000-b000-000000000003","role":"authenticated"}', true);
select is((select count(*) from public.doc201_hard_copy_latest_many(array[pg_temp.eid(1), pg_temp.eid(2)], 'pgtap_hc_a')), 1::bigint,
  'T14f. DENY: a guard''s own account gets only their own receipt through the batch (receipts RLS applies, INVOKER)');
select set_config('request.jwt.claims', '{"sub":"d0c22600-0000-4000-b000-000000000001","role":"authenticated"}', true);
select is((select count(*) from public.doc201_hard_copy_latest_many(array[pg_temp.eid(1), pg_temp.eid(2)], 'pgtap_hc_a')), 2::bigint,
  'T14g. ALLOW: an admin reads both guards'' receipts through the batch');
reset role;
set local role service_role;
select is((select count(*) from public.doc201_hard_copy_latest_many(array[pg_temp.eid(28), pg_temp.eid(29), pg_temp.eid(30)], 'pgtap_hc_a')), 2::bigint,
  'T14h. ALLOW: the service role can call the batch');
reset role;
set local role anon;
select throws_ok($$ select * from public.doc201_hard_copy_latest_many(array[gen_random_uuid()], 'pgtap_hc_a') $$, '42501', null, 'T14i. DENY: anon cannot call the batch');
reset role;

-- ---- D. employee delete -------------------------------------------------------------------------------------------------
select pg_temp.rcv(19, 'pgtap_hc_a', '2026-11-05', pg_temp.gen(19, pg_temp.ta()));
select pg_temp.rcv(19, 'pgtap_hc_u', '2026-11-05', pg_temp.gen(19, pg_temp.tu()));
select pg_temp.prom('{"employee_id":"d0c22600-0000-4000-9000-000000000013","promise_id":"d0c22600-0000-4000-8000-00000000c0d1"}');
create temp table n19 as select count(*) as n from public.doc201_hard_copy_receipts where employee_id = pg_temp.eid(19);
select cmp_ok((select n from n19), '>=', 3::bigint, 'D1. the employee holds receipts and a promise before the delete');
select lives_ok($$ delete from public.employees where id = 'd0c22600-0000-4000-9000-000000000013' $$, 'D2. deleting an employee that holds ledger rows succeeds');
select is((select count(*) from public.doc201_hard_copy_receipts where employee_id = 'd0c22600-0000-4000-9000-000000000013'), (select n from n19), 'D3. the ledger rows survive the delete (no FK, no cascade)');
select is((select count(*) from public.doc201_copy_rows('2026-11-09', null, array['d0c22600-0000-4000-9000-000000000013']::uuid[])), 0::bigint, 'D4. the projection has no rows for the deleted guard');

-- ---- N. originals of new types are not chased (20270306102000) --------------------------------------------------------------------------
-- Catches: every new 201 paper HR files turning into a "hard copy missing" line, or HR no longer being able to set a due date on one.
reset role;
insert into public.document_types (id, key, label, requires_expiry) values ('d0c22600-0000-4000-8000-00000000a0f1', 'pgtap_hc_new', 'pgTAP HC new', false);
insert into public.document_types (id, key, label, requires_expiry, chase_hard_copy) values ('d0c22600-0000-4000-8000-00000000a0f2', 'pgtap_hc_old', 'pgTAP HC old', false, true);
insert into public.employees (id, employee_type, status, detachment_id, first_name, last_name)
values ('d0c22600-0000-4000-9000-0000000f0001', 'guard', 'on_duty', 'd0c22600-0000-4000-8000-000000000004', 'pgtap', 'hc-new');
insert into public.employee_document_records (employee_id, document_type_id, issue_date)
select 'd0c22600-0000-4000-9000-0000000f0001', id, '2026-01-01' from public.document_types where key in ('pgtap_hc_new', 'pgtap_hc_old');
create function pg_temp.nkeys(p_whole boolean) returns text language sql as
  $$ select string_agg(doc_key, ',' order by doc_key) from public.doc201_copy_status(
       (now() at time zone 'Asia/Manila')::date, null, array['d0c22600-0000-4000-9000-0000000f0001']::uuid[], null, null, 100, 0, p_whole) $$;
create function pg_temp.ncount() returns bigint language sql as
  $$ select public.doc201_copy_status_count((now() at time zone 'Asia/Manila')::date, null, array['d0c22600-0000-4000-9000-0000000f0001']::uuid[], 'hard_missing') $$;
select is(pg_temp.nkeys(false), 'pgtap_hc_old', 'N1. a new type with no due date is left out; an existing type is listed');
select is(pg_temp.ncount(), 1::bigint, 'N2. and is not counted as missing');
select is(pg_temp.nkeys(true), 'pgtap_hc_new,pgtap_hc_old', 'N3. the whole-file read (profile panel) lists both');
select is((select public.doc201_record_hard_copy_promise('d0c22600-0000-4000-9000-0000000f0001', 'pgtap_hc_new', 'will_submit',
              (now() at time zone 'Asia/Manila')::date + 3, 'guard', 'd0c22600-0000-4000-9000-0000000f0001', null, r.generation, null,
              (select id from public.profiles limit 1), (now() at time zone 'Asia/Manila')::date) ->> 'status'
            from public.employee_document_records r
           where r.employee_id = 'd0c22600-0000-4000-9000-0000000f0001' and r.document_type_id = 'd0c22600-0000-4000-8000-00000000a0f1'), 'ok', 'N4. HR sets a due date');
select is(pg_temp.nkeys(false), 'pgtap_hc_new,pgtap_hc_old', 'N5. with a due date the new type is chased');
select is(pg_temp.ncount(), 2::bigint, 'N6. and counted');
select * from finish();
rollback;
