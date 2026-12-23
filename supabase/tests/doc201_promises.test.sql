-- Proof for migrations 20261109150000 / 20261109150100 section 4 (hard-copy promises and supervisor "original collected" marks): the
-- submission-lane promise columns on doc201_renewal_submissions, the writers doc201_record_hard_copy_promise / doc201_clear_hard_copy_row /
-- doc201_set_submission_promise, the lane-aware projection (doc201_copy_rows / doc201_copy_status / _count) and
-- doc201_hard_copy_counts_by_detachment.
-- Run by `supabase test db`; everything rolls back, synthetic fixtures only (.invalid addresses, fixed UUIDs).
--
-- Dates are computed from the database clock (PHT today), never hard-coded: the writers validate the promise window against the real PHT
-- day as well as the action's p_today, so a fixed date would rot. The overdue states are reached by calling the projection with a LATER
-- p_today (the projection takes the day as an argument), exactly how the app asks "what is overdue today".
--
-- Under test:
--   S  structure and privileges (writers service-role only, pinned search_path, projections open to authenticated, never anon).
--   K  CHECK constraints on the submission promise columns (all-or-none, window relative to made_at incl. the PHT midnight, collected_on
--      iff collected, collected needs a supervisor, promiser column matches the role, promise id unique) and the ledger twin of the
--      collected rule.
--   P  promiser validation: guard for another guard, supervisor of another detachment, coverage start day / end day / the day after /
--      before the start / revoked, a permanently-out supervisor, HR must be the actor, collected needs a supervisor.
--   W  current-lane writer: window bounds, CAS stale after a renewal, no_document, LESC, idempotent retry, one lane exactly.
--   L  pending-lane writer and the submission-row promise: pending required, set / replace / clear, R6-8 transitions.
--   U  undo: promise, collected (back to the guard promise), never a receipt, idempotent, stale, not_pending.
--   V  projection values: possession x deadline, the active-promise rules, filters, paging with the lane tiebreak, cancelled lanes.
--   C  counts by detachment x doc key x lane equal the list, per lane.
--   R  RLS under REAL roles: a guard (and the linked account) sees only their own lanes, the writers are closed to sessions.
begin;
create extension if not exists pgtap with schema extensions;
select plan(239);

-- ---- fixtures, created as the privileged connection ------------------------------------------------------------------
create function pg_temp.uid(n int) returns uuid language sql immutable as $$ select ('d0c22700-0000-4000-b000-' || lpad(to_hex(n), 12, '0'))::uuid $$;
create function pg_temp.eid(n int) returns uuid language sql immutable as $$ select ('d0c22700-0000-4000-9000-' || lpad(to_hex(n), 12, '0'))::uuid $$;
create function pg_temp.did(n int) returns uuid language sql immutable as $$ select ('d0c22700-0000-4000-8000-' || lpad(to_hex(n), 12, '0'))::uuid $$;
create function pg_temp.sid(n int) returns uuid language sql immutable as $$ select ('d0c22700-0000-4000-a000-' || lpad(to_hex(n), 12, '0'))::uuid $$;
create function pg_temp.today() returns date language sql stable as $$ select (now() at time zone 'Asia/Manila')::date $$;

-- users: 1 admin (HR), 2 supervisor of D1, 3 supervisor of D2, 4..8 coverage variants on D1 (start day, end day, ended yesterday, revoked,
-- starts tomorrow), 9 permanently-out supervisor of D1, 10 guard g1, 11 guard g2, 12 guard g1's linked account
insert into auth.users (id, email, aud, role)
select pg_temp.uid(n), 'pgtap-pm-' || n || '@pgtap.invalid', 'authenticated', 'authenticated' from generate_series(1, 12) n;
update public.profiles set roles = array['admin'], status = 'active', full_name = 'PM Admin' where id = pg_temp.uid(1);
update public.profiles set roles = array['supervisor'], status = 'active', full_name = 'PM Sup D1' where id = pg_temp.uid(2);
update public.profiles set roles = array['supervisor'], status = 'active', full_name = 'PM Sup D2' where id = pg_temp.uid(3);
update public.profiles set roles = array['supervisor'], status = 'active', full_name = 'PM Cov Start' where id = pg_temp.uid(4);
update public.profiles set roles = array['supervisor'], status = 'active', full_name = 'PM Cov End' where id = pg_temp.uid(5);
update public.profiles set roles = array['supervisor'], status = 'active', full_name = 'PM Cov After' where id = pg_temp.uid(6);
update public.profiles set roles = array['supervisor'], status = 'active', full_name = 'PM Cov Revoked' where id = pg_temp.uid(7);
update public.profiles set roles = array['supervisor'], status = 'active', full_name = 'PM Cov Before' where id = pg_temp.uid(8);
update public.profiles set roles = array['supervisor'], status = 'active', full_name = 'PM Sup Out' where id = pg_temp.uid(9);
update public.profiles set roles = array['guard'], status = 'active', full_name = 'PM G1' where id = pg_temp.uid(10);
update public.profiles set roles = array['guard'], status = 'active', full_name = 'PM G2' where id = pg_temp.uid(11);
update public.profiles set roles = array['guard'], status = 'active', full_name = 'PM G1 Alt' where id = pg_temp.uid(12);

insert into public.clients (id, name) values ('d0c22700-0000-4000-8000-0000000000d1', 'pgTAP PM Client');
insert into public.detachments (id, name, area, city, client_id, start_date)
select pg_temp.did(n), 'pgTAP PM D' || n, 'NCR', 'Pgtap City', 'd0c22700-0000-4000-8000-0000000000d1', '2025-01-01' from generate_series(1, 3) n;
-- these stand for existing types, open to the in-scope supervisor: a new type is HR-only unless said otherwise
insert into public.document_types (id, key, label, requires_expiry, hr_only) values
  ('d0c22700-0000-4000-8000-00000000a001', 'pgtap_pm_a', 'pgTAP PM A', true, false),
  ('d0c22700-0000-4000-8000-00000000a002', 'pgtap_pm_b', 'pgTAP PM B', true, false);
update public.document_types set chase_hard_copy = true, hr_only = false where key like 'pgtap%';  -- these stand for existing types: chased, open to supervisors
create function pg_temp.ta() returns uuid language sql immutable as $$ select 'd0c22700-0000-4000-8000-00000000a001'::uuid $$;
create function pg_temp.tb() returns uuid language sql immutable as $$ select 'd0c22700-0000-4000-8000-00000000a002'::uuid $$;
create function pg_temp.tl() returns uuid language sql stable as $$ select id from public.document_types where key = 'security_license' $$;

-- guards g1..g12 on D1 (g3 on D2, g12 on D3), supervisors e101..e109
insert into public.employees (id, employee_type, status, detachment_id, first_name, last_name, user_id)
select pg_temp.eid(n), 'guard', 'on_duty', case n when 3 then pg_temp.did(2) when 12 then pg_temp.did(3) else pg_temp.did(1) end,
       'pgtap', 'pm-' || n, case n when 1 then pg_temp.uid(10) when 2 then pg_temp.uid(11) end
  from generate_series(1, 12) n;
update public.employees set linked_user_ids = array[pg_temp.uid(12)] where id = pg_temp.eid(1);
insert into public.employees (id, employee_type, status, detachment_id, first_name, last_name, user_id)
select pg_temp.eid(100 + n), 'guard', case when n = 8 then 'dismissed' else 'on_duty' end, pg_temp.did(1), 'pgtap', 'sup-' || n, pg_temp.uid(n + 1)
  from generate_series(1, 8) n;   -- e101 = user 2 ... e108 = user 9
insert into public.detachment_supervisors (detachment_id, employee_id) values
  (pg_temp.did(1), pg_temp.eid(101)), (pg_temp.did(2), pg_temp.eid(102)), (pg_temp.did(1), pg_temp.eid(108));
insert into public.dar_supervisor_coverage (detachment_id, covering_employee_id, covering_from, covering_until, revoked_at) values
  (pg_temp.did(1), pg_temp.eid(103), pg_temp.today(),     pg_temp.today() + 5, null),                 -- user 4: starts today
  (pg_temp.did(1), pg_temp.eid(104), pg_temp.today() - 5, pg_temp.today(),     null),                 -- user 5: ends today
  (pg_temp.did(1), pg_temp.eid(105), pg_temp.today() - 5, pg_temp.today() - 1, null),                 -- user 6: ended yesterday
  (pg_temp.did(1), pg_temp.eid(106), pg_temp.today() - 5, pg_temp.today() + 5, now()),               -- user 7: revoked
  (pg_temp.did(1), pg_temp.eid(107), pg_temp.today() + 1, pg_temp.today() + 5, null);                 -- user 8: starts tomorrow

-- records / submissions
create function pg_temp.mk(emp int, typ uuid, expiry date, file text default null) returns uuid language sql as
  $$ insert into public.employee_document_records (employee_id, document_type_id, issue_date, expiry_date, file_path)
     values (pg_temp.eid(emp), typ, '2025-01-01', expiry, file) returning id $$;
create function pg_temp.gen(emp int, typ uuid) returns uuid language sql as
  $$ select generation from public.employee_document_records where employee_id = pg_temp.eid(emp) and document_type_id = typ $$;
create function pg_temp.sub(n int, emp int, typ uuid, status text default 'pending') returns uuid language sql as
  $$ insert into public.doc201_renewal_submissions (id, employee_id, document_type_id, detachment_id, status, proposed_expiry, file_path, submitted_by)
     values (pg_temp.sid(n), pg_temp.eid(emp), typ, pg_temp.did(1), status, '2031-01-01', 'renewals/pgtap-pm-' || n, pg_temp.uid(1)) returning id $$;
select pg_temp.mk(n, pg_temp.ta(), '2030-01-01') from generate_series(1, 10) n;

-- the writers, called as the admin profile unless told otherwise. plus = days after today
create function pg_temp.pp(emp int, k text, kind text, plus int, role text, pemp uuid, puser uuid, eg uuid, sb uuid,
                           actor uuid default null, td date default null, pid uuid default null) returns jsonb language sql as
  $$ select public.doc201_record_hard_copy_promise(pg_temp.eid(emp), k, kind, coalesce(td, pg_temp.today()) + plus, role, pemp, puser, eg, sb,
                                                   coalesce(actor, pg_temp.uid(1)), coalesce(td, pg_temp.today()), pid) $$;
-- HR promising on the record's behalf, current lane: the guard promises
create function pg_temp.guard_promise(emp int, k text, plus int, eg uuid) returns jsonb language sql as
  $$ select pg_temp.pp(emp, k, 'will_submit', plus, 'guard', pg_temp.eid(emp), null, eg, null) $$;
-- a supervisor's collected mark on the current lane
create function pg_temp.collect(emp int, k text, plus int, sup_user int, eg uuid) returns jsonb language sql as
  $$ select pg_temp.pp(emp, k, 'collected', plus, 'supervisor', null, pg_temp.uid(sup_user), eg, null) $$;
create function pg_temp.st(j jsonb) returns text language sql immutable as $$ select j ->> 'status' $$;
create function pg_temp.q(j jsonb) returns void language plpgsql as $$ begin if j ->> 'status' is distinct from 'ok' then raise exception 'fixture write failed: %', j; end if; end $$;
create function pg_temp.lid(j jsonb) returns bigint language sql immutable as $$ select (j ->> 'ledger_id')::bigint $$;
create function pg_temp.pid(j jsonb) returns uuid language sql immutable as $$ select (j ->> 'promise_id')::uuid $$;
-- one projection row as json: employee, key, lane, +days on p_today, include cancelled
create function pg_temp.pr(emp int, k text, ln text, td int default 0, canc boolean default false) returns jsonb language sql as
  $$ select to_jsonb(r) from public.doc201_copy_rows(pg_temp.today() + td, null, array[pg_temp.eid(emp)], canc) r where r.doc_key = k and r.lane = ln limit 1 $$;
create function pg_temp.nled(emp int, k text, act text) returns bigint language sql as
  $$ select count(*) from public.doc201_hard_copy_receipts where employee_id = pg_temp.eid(emp) and doc_key = k and action = act $$;
-- a receipt through the T2 writer, current lane
create function pg_temp.rcv(emp int, k text, eg uuid) returns jsonb language sql as
  $$ select public.doc201_record_hard_copy(pg_temp.eid(emp), k, 'received', pg_temp.today(), null, eg, null, null, pg_temp.uid(1), pg_temp.today()) $$;

-- ---- S. structure and privileges -------------------------------------------------------------------------------------
select ok(not has_function_privilege('anon', 'public.doc201_record_hard_copy_promise(uuid,text,text,date,text,uuid,uuid,uuid,uuid,uuid,date,uuid)', 'EXECUTE')
          and not has_function_privilege('authenticated', 'public.doc201_record_hard_copy_promise(uuid,text,text,date,text,uuid,uuid,uuid,uuid,uuid,date,uuid)', 'EXECUTE')
          and has_function_privilege('service_role', 'public.doc201_record_hard_copy_promise(uuid,text,text,date,text,uuid,uuid,uuid,uuid,uuid,date,uuid)', 'EXECUTE'),
  'S1. the promise writer is service-role only');
select ok(not has_function_privilege('anon', 'public.doc201_clear_hard_copy_row(bigint,uuid)', 'EXECUTE')
          and not has_function_privilege('authenticated', 'public.doc201_clear_hard_copy_row(bigint,uuid)', 'EXECUTE')
          and has_function_privilege('service_role', 'public.doc201_clear_hard_copy_row(bigint,uuid)', 'EXECUTE')
          and not has_function_privilege('anon', 'public.doc201_set_submission_promise(uuid,text,date,text,uuid,uuid,uuid,date,uuid)', 'EXECUTE')
          and not has_function_privilege('authenticated', 'public.doc201_set_submission_promise(uuid,text,date,text,uuid,uuid,uuid,date,uuid)', 'EXECUTE')
          and has_function_privilege('service_role', 'public.doc201_set_submission_promise(uuid,text,date,text,uuid,uuid,uuid,date,uuid)', 'EXECUTE'),
  'S2. the clear writer and the submission-promise writer are service-role only');
select ok(not has_function_privilege('authenticated', 'public.doc201_hard_copy_check_promise(uuid,uuid,text,date,text,uuid,uuid,uuid,date)', 'EXECUTE')
          and not has_function_privilege('authenticated', 'public.doc201_hard_copy_supervisor_ok(uuid,uuid,date)', 'EXECUTE')
          and not has_function_privilege('authenticated', 'public.doc201_hard_copy_current(uuid,text)', 'EXECUTE')
          and has_function_privilege('service_role', 'public.doc201_hard_copy_supervisor_ok(uuid,uuid,date)', 'EXECUTE'),
  'S3. the helpers are service-role only');
select ok((select bool_and(prosecdef and proconfig @> array['search_path=public']) from pg_proc
            where oid in ('public.doc201_record_hard_copy_promise(uuid,text,text,date,text,uuid,uuid,uuid,uuid,uuid,date,uuid)'::regprocedure,
                          'public.doc201_clear_hard_copy_row(bigint,uuid)'::regprocedure,
                          'public.doc201_set_submission_promise(uuid,text,date,text,uuid,uuid,uuid,date,uuid)'::regprocedure)),
  'S4. the three writers are SECURITY DEFINER with a pinned search_path');
select ok(has_function_privilege('authenticated', 'public.doc201_hard_copy_counts_by_detachment(date)', 'EXECUTE')
          and not has_function_privilege('anon', 'public.doc201_hard_copy_counts_by_detachment(date)', 'EXECUTE')
          and (select not prosecdef from pg_proc where oid = 'public.doc201_hard_copy_counts_by_detachment(date)'::regprocedure)
          and not has_function_privilege('anon', 'public.doc201_copy_audience_all()', 'EXECUTE'),
  'S5. the counts RPC is an INVOKER function open to sessions, never to anon');
select is((select count(*)::int from information_schema.columns where table_schema = 'public' and table_name = 'doc201_renewal_submissions'
            and column_name like 'hard\_copy\_%'), 9, 'S6. the submission carries the nine promise columns');
select is((select string_agg(policyname || ':' || permissive, ',' order by policyname) from pg_policies where schemaname = 'public' and tablename = 'doc201_renewal_submissions'),
  'doc201_renewal_submissions_hr_only_types:RESTRICTIVE,doc201_renewal_submissions_read:PERMISSIVE',
  'S7. the submissions table has its read policy and the restrictive HR-only narrowing, nothing that widens it');

-- ---- K. constraints ----------------------------------------------------------------------------------------------------
select pg_temp.sub(90, 11, pg_temp.ta());   -- a scratch pending submission for the CHECK tests (pending: uq_drs_pending is per guard x type)
create function pg_temp.setsub(over jsonb) returns void language plpgsql as $$
declare r jsonb := jsonb_build_object('id', gen_random_uuid(), 'k', 'will_submit', 'by', '2026-12-01', 'at', '2026-11-09T04:00:00+00', 'col', null,
                                      'role', 'hr', 'pe', null, 'pu', pg_temp.uid(1), 'rb', pg_temp.uid(1)) || over;
begin
  update public.doc201_renewal_submissions s set
    hard_copy_promise_id = (r ->> 'id')::uuid, hard_copy_promised_by = (r ->> 'by')::date, hard_copy_promise_made_at = (r ->> 'at')::timestamptz,
    hard_copy_promise_kind = r ->> 'k', hard_copy_collected_on = (r ->> 'col')::date, hard_copy_promiser_role = r ->> 'role',
    hard_copy_promiser_employee_id = (r ->> 'pe')::uuid, hard_copy_promiser_user_id = (r ->> 'pu')::uuid,
    hard_copy_promise_recorded_by = (r ->> 'rb')::uuid
   where s.id = pg_temp.sid(90);
end $$;
select lives_ok($$ select pg_temp.setsub('{}') $$, 'K1. a complete will_submit promise is valid');
select throws_ok($$ update public.doc201_renewal_submissions set hard_copy_promise_id = null where id = pg_temp.sid(90) $$, '23514', null,
  'K2. promise columns are all-or-none: the id cleared but the rest set is refused');
select throws_ok($$ update public.doc201_renewal_submissions set hard_copy_promise_id = null, hard_copy_promised_by = null,
    hard_copy_promise_made_at = null, hard_copy_promise_kind = null, hard_copy_collected_on = null, hard_copy_promiser_role = null,
    hard_copy_promiser_employee_id = null, hard_copy_promiser_user_id = null, hard_copy_promise_recorded_by = pg_temp.uid(1)
    where id = pg_temp.sid(90) $$, '23514', null, 'K3. ... and a stray recorded_by with no promise is refused');
select lives_ok($$ update public.doc201_renewal_submissions set hard_copy_promise_id = null, hard_copy_promised_by = null,
    hard_copy_promise_made_at = null, hard_copy_promise_kind = null, hard_copy_collected_on = null, hard_copy_promiser_role = null,
    hard_copy_promiser_employee_id = null, hard_copy_promiser_user_id = null, hard_copy_promise_recorded_by = null
    where id = pg_temp.sid(90) $$, 'K4. all NULL is valid (no promise)');
-- the window, relative to made_at, around the PHT midnight: 2026-11-09T15:59Z = 23:59 PHT on the 9th, 16:01Z = 00:01 PHT on the 10th
select lives_ok($$ select pg_temp.setsub('{"at":"2026-11-09T15:59:00+00","by":"2026-12-09"}') $$, 'K5. made 23:59 PHT: 30 days ahead of the 9th is valid');
select throws_ok($$ select pg_temp.setsub('{"at":"2026-11-09T15:59:00+00","by":"2026-12-10"}') $$, '23514', null, 'K6. ... 31 days is refused');
select lives_ok($$ select pg_temp.setsub('{"at":"2026-11-09T15:59:00+00","by":"2026-11-09"}') $$, 'K7. ... today (the 9th) is valid');
select throws_ok($$ select pg_temp.setsub('{"at":"2026-11-09T15:59:00+00","by":"2026-11-08"}') $$, '23514', null, 'K8. ... yesterday is refused');
select throws_ok($$ select pg_temp.setsub('{"at":"2026-11-09T16:01:00+00","by":"2026-11-09"}') $$, '23514', null,
  'K9. made 00:01 PHT on the 10th: the 9th is already in the past, refused');
select lives_ok($$ select pg_temp.setsub('{"at":"2026-11-09T16:01:00+00","by":"2026-11-10"}') $$, 'K10. ... the 10th is valid');
select lives_ok($$ select pg_temp.setsub('{"at":"2026-11-09T16:01:00+00","by":"2026-12-10"}') $$, 'K11. ... 30 days ahead of the 10th is valid');
select throws_ok($$ select pg_temp.setsub('{"at":"2026-11-09T16:01:00+00","by":"2026-12-11"}') $$, '23514', null, 'K12. ... 31 days is refused');
select throws_ok($$ select pg_temp.setsub('{"col":"2026-11-09"}') $$, '23514', null, 'K13. collected_on on a will_submit promise is refused');
select throws_ok($$ select pg_temp.setsub('{"k":"collected","role":"supervisor"}') $$, '23514', null, 'K14. a collected promise needs collected_on');
select lives_ok($$ select pg_temp.setsub('{"k":"collected","role":"supervisor","col":"2026-11-09"}') $$, 'K15. a supervisor''s collected mark with collected_on is valid');
select throws_ok($$ select pg_temp.setsub('{"k":"collected","role":"hr","col":"2026-11-09"}') $$, '23514', null, 'K16. collected by HR is refused (supervisor only, R7-2)');
select throws_ok($$ select pg_temp.setsub(jsonb_build_object('role','guard','pe',pg_temp.eid(11),'pu',pg_temp.uid(1))) $$, '23514', null,
  'K17. role guard with a user id as well is refused (exactly the matching promiser column)');
select throws_ok($$ select pg_temp.setsub(jsonb_build_object('role','supervisor','pe',pg_temp.eid(11),'pu',pg_temp.uid(2))) $$, '23514', null,
  'K18. role supervisor with an employee id as well is refused');
select lives_ok($$ select pg_temp.setsub(jsonb_build_object('role','guard','pe',pg_temp.eid(11),'pu',null)) $$, 'K19. role guard with the employee id only is valid');
select throws_ok($$ select pg_temp.setsub(jsonb_build_object('role','guard','pe',null,'pu',null)) $$, '23514', null, 'K20. role guard with no promiser is refused');
select pg_temp.sub(91, 10, pg_temp.ta());
select throws_ok($$ update public.doc201_renewal_submissions set hard_copy_promise_id = (select hard_copy_promise_id from public.doc201_renewal_submissions where id = pg_temp.sid(90)),
    hard_copy_promised_by = '2026-12-01', hard_copy_promise_made_at = '2026-11-09T04:00:00+00', hard_copy_promise_kind = 'will_submit',
    hard_copy_promiser_role = 'hr', hard_copy_promiser_user_id = pg_temp.uid(1), hard_copy_promise_recorded_by = pg_temp.uid(1)
    where id = pg_temp.sid(91) $$, '23505', null, 'K21. a promise id another submission already holds is refused (unique)');
-- the ledger twin of the collected rule (rows inserted as the superuser)
select throws_ok($$ insert into public.doc201_hard_copy_receipts (employee_id, document_type_id, doc_key, for_generation, action, promise_id, promise_kind,
      promised_by, made_at, collected_on, promiser_role, promiser_user_id, recorded_by)
    values (pg_temp.eid(10), pg_temp.ta(), 'pgtap_pm_a', gen_random_uuid(), 'promised', gen_random_uuid(), 'collected', pg_temp.today() + 3, now(),
            pg_temp.today(), 'hr', pg_temp.uid(1), pg_temp.uid(1)) $$, '23514', 'new row for relation "doc201_hard_copy_receipts" violates check constraint "doc201_hcr_collected_supervisor_chk"',
  'K22. the ledger refuses a collected mark whose promiser is not a supervisor');
select lives_ok($$ insert into public.doc201_hard_copy_receipts (employee_id, document_type_id, doc_key, for_generation, action, promise_id, promise_kind,
      promised_by, made_at, collected_on, promiser_role, promiser_user_id, recorded_by)
    values (pg_temp.eid(10), pg_temp.ta(), 'pgtap_pm_a', gen_random_uuid(), 'promised', gen_random_uuid(), 'collected', pg_temp.today() + 3, now(),
            pg_temp.today(), 'supervisor', pg_temp.uid(2), pg_temp.uid(1)) $$, 'K23. ... and accepts it with a supervisor promiser');
-- the ledger is append-only (20261111150000): test cleanup disables its guard explicitly, as owner maintenance must
alter table public.doc201_hard_copy_receipts disable trigger trg_hcr_append_only_row;
delete from public.doc201_hard_copy_receipts where employee_id = pg_temp.eid(10);
alter table public.doc201_hard_copy_receipts enable trigger trg_hcr_append_only_row;
delete from public.doc201_renewal_submissions where id in (pg_temp.sid(90), pg_temp.sid(91));

-- ---- P. who may promise -----------------------------------------------------------------------------------------------------
select is(pg_temp.st(pg_temp.guard_promise(1, 'pgtap_pm_a', 7, pg_temp.gen(1, pg_temp.ta()))), 'ok', 'P1. a guard promising their own paper is accepted');
select is((select (promiser_role, promiser_employee_id, promiser_user_id, recorded_by, promise_kind, collected_on)::text
             from public.doc201_hard_copy_receipts where employee_id = pg_temp.eid(1) and action = 'promised'),
          '(guard,' || pg_temp.eid(1) || ',,' || pg_temp.uid(1) || ',will_submit,)', 'P2. the row names the guard as promiser and the acting profile as recorded_by');
select is(pg_temp.pp(1, 'pgtap_pm_a', 'will_submit', 7, 'guard', pg_temp.eid(2), null, pg_temp.gen(1, pg_temp.ta()), null) ->> 'status', 'forbidden_promiser',
  'P3. a guard for another guard (promiser employee is not the record guard) is refused');
select is(pg_temp.pp(1, 'pgtap_pm_a', 'will_submit', 7, 'guard', pg_temp.eid(1), pg_temp.uid(2), pg_temp.gen(1, pg_temp.ta()), null) ->> 'status', 'forbidden_promiser',
  'P4. ... and a guard promiser that also carries a user id');
select is(pg_temp.st(pg_temp.pp(1, 'pgtap_pm_a', 'will_submit', 7, 'supervisor', null, pg_temp.uid(2), pg_temp.gen(1, pg_temp.ta()), null)), 'ok',
  'P5. the detachment''s assigned supervisor is accepted');
select is(pg_temp.pp(1, 'pgtap_pm_a', 'will_submit', 7, 'supervisor', null, pg_temp.uid(3), pg_temp.gen(1, pg_temp.ta()), null) ->> 'reason', 'not_a_supervisor_of_the_detachment',
  'P6. another detachment''s supervisor is refused');
select is(pg_temp.st(pg_temp.pp(1, 'pgtap_pm_a', 'will_submit', 7, 'supervisor', null, pg_temp.uid(4), pg_temp.gen(1, pg_temp.ta()), null)), 'ok',
  'P7. coverage that starts today is accepted (start day)');
select is(pg_temp.st(pg_temp.pp(1, 'pgtap_pm_a', 'will_submit', 7, 'supervisor', null, pg_temp.uid(5), pg_temp.gen(1, pg_temp.ta()), null)), 'ok',
  'P8. coverage that ends today is accepted (end day)');
select is(pg_temp.pp(1, 'pgtap_pm_a', 'will_submit', 7, 'supervisor', null, pg_temp.uid(6), pg_temp.gen(1, pg_temp.ta()), null) ->> 'status', 'forbidden_promiser',
  'P9. coverage that ended yesterday is refused (the day after)');
select is(pg_temp.pp(1, 'pgtap_pm_a', 'will_submit', 7, 'supervisor', null, pg_temp.uid(7), pg_temp.gen(1, pg_temp.ta()), null) ->> 'status', 'forbidden_promiser',
  'P10. revoked coverage is refused');
select is(pg_temp.pp(1, 'pgtap_pm_a', 'will_submit', 7, 'supervisor', null, pg_temp.uid(8), pg_temp.gen(1, pg_temp.ta()), null) ->> 'status', 'forbidden_promiser',
  'P11. coverage that starts tomorrow is refused (before the start)');
select is(pg_temp.pp(1, 'pgtap_pm_a', 'will_submit', 7, 'supervisor', null, pg_temp.uid(9), pg_temp.gen(1, pg_temp.ta()), null) ->> 'status', 'forbidden_promiser',
  'P12. a permanently-out (dismissed) assigned supervisor is refused');
select ok(public.doc201_hard_copy_supervisor_ok(pg_temp.uid(4), pg_temp.did(1), pg_temp.today())
          and not public.doc201_hard_copy_supervisor_ok(pg_temp.uid(4), pg_temp.did(1), pg_temp.today() - 1)
          and public.doc201_hard_copy_supervisor_ok(pg_temp.uid(5), pg_temp.did(1), pg_temp.today())
          and not public.doc201_hard_copy_supervisor_ok(pg_temp.uid(5), pg_temp.did(1), pg_temp.today() + 1),
  'P13. the coverage bounds are inclusive on both ends and exclusive outside (day before the start, day after the end)');
select is(pg_temp.st(pg_temp.pp(1, 'pgtap_pm_a', 'will_submit', 7, 'hr', null, pg_temp.uid(1), pg_temp.gen(1, pg_temp.ta()), null)), 'ok',
  'P14. HR as the promiser, being the acting profile, is accepted');
select is(pg_temp.pp(1, 'pgtap_pm_a', 'will_submit', 7, 'hr', null, pg_temp.uid(2), pg_temp.gen(1, pg_temp.ta()), null) ->> 'reason', 'hr_must_be_the_actor',
  'P15. an HR promiser that is not the actor is refused');
select is(pg_temp.pp(1, 'pgtap_pm_a', 'collected', 7, 'hr', null, pg_temp.uid(1), pg_temp.gen(1, pg_temp.ta()), null) ->> 'reason', 'collected_needs_a_supervisor',
  'P16. "original collected" by HR is refused');
select is(pg_temp.pp(1, 'pgtap_pm_a', 'collected', 7, 'guard', pg_temp.eid(1), null, pg_temp.gen(1, pg_temp.ta()), null) ->> 'reason', 'collected_needs_a_supervisor',
  'P17. ... and by the guard');
select is(pg_temp.pp(1, 'pgtap_pm_a', 'collected', 7, 'supervisor', null, pg_temp.uid(3), pg_temp.gen(1, pg_temp.ta()), null) ->> 'status', 'forbidden_promiser',
  'P18. ... and by a supervisor of another detachment');
select is(pg_temp.pp(1, 'pgtap_pm_a', 'will_submit', 7, 'janitor', null, pg_temp.uid(1), pg_temp.gen(1, pg_temp.ta()), null) ->> 'status', 'invalid',
  'P19. an unknown role is invalid');
select is(pg_temp.pp(1, 'pgtap_pm_a', 'maybe', 7, 'hr', null, pg_temp.uid(1), pg_temp.gen(1, pg_temp.ta()), null) ->> 'status', 'invalid',
  'P20. an unknown kind is invalid');
select is(public.doc201_record_hard_copy_promise(pg_temp.eid(1), 'pgtap_pm_a', 'will_submit', pg_temp.today() + 3, 'hr', null, pg_temp.uid(1),
            pg_temp.gen(1, pg_temp.ta()), null, '00000000-0000-4000-8000-00000000dead', pg_temp.today()) ->> 'reason', 'unknown_actor',
  'P21. an actor that is no profile is invalid');
select is(pg_temp.nled(1, 'pgtap_pm_a', 'promised'), 5::bigint, 'P22. only the five accepted promises were written (guard, assigned supervisor, coverage start day, coverage end day, HR)');

-- ---- W. current-lane writer --------------------------------------------------------------------------------------------------
-- (the P tests above wrote: guard, supervisor D1, cov start, cov end, hr = 5 rows for g1; P22 counts rows recorded so far)
select is(pg_temp.pp(2, 'pgtap_pm_a', 'will_submit', 0, 'guard', pg_temp.eid(2), null, pg_temp.gen(2, pg_temp.ta()), null) ->> 'status', 'ok',
  'W1. promising for TODAY is allowed (handing it in today)');
select is(pg_temp.pp(2, 'pgtap_pm_a', 'will_submit', 30, 'guard', pg_temp.eid(2), null, pg_temp.gen(2, pg_temp.ta()), null) ->> 'status', 'ok',
  'W2. ... and 30 days ahead');
select is(pg_temp.pp(2, 'pgtap_pm_a', 'will_submit', 31, 'guard', pg_temp.eid(2), null, pg_temp.gen(2, pg_temp.ta()), null) ->> 'reason', 'promise_window',
  'W3. 31 days ahead is refused');
select is(pg_temp.pp(2, 'pgtap_pm_a', 'will_submit', -1, 'guard', pg_temp.eid(2), null, pg_temp.gen(2, pg_temp.ta()), null) ->> 'reason', 'promise_window',
  'W4. yesterday is refused');
select is(pg_temp.pp(2, 'pgtap_pm_a', 'will_submit', 5, 'guard', pg_temp.eid(2), null, pg_temp.gen(2, pg_temp.ta()), null, null, pg_temp.today() + 40) ->> 'reason', 'promise_window',
  'W5. an action date that is not the database''s PHT day cannot be used to slip a promise past the window');
select is(pg_temp.nled(2, 'pgtap_pm_a', 'promised'), 2::bigint, 'W6. ... and none of the refused calls wrote a row');
select is((select (made_at at time zone 'Asia/Manila')::date from public.doc201_hard_copy_receipts where employee_id = pg_temp.eid(2) and promised_by = pg_temp.today() and action = 'promised'),
          pg_temp.today(), 'W7. made_at is the database clock (PHT day = today)');
-- CAS: a renewal moves the generation
select is(pg_temp.st(pg_temp.guard_promise(7, 'pgtap_pm_a', 5, pg_temp.gen(7, pg_temp.ta()))), 'ok', 'W8. g7 promises on the current generation');
create temp table g7_old as select pg_temp.gen(7, pg_temp.ta()) as g;
update public.employee_document_records set expiry_date = '2031-06-01' where employee_id = pg_temp.eid(7) and document_type_id = pg_temp.ta();
select is(pg_temp.guard_promise(7, 'pgtap_pm_a', 5, (select g from g7_old)) ->> 'status', 'stale', 'W9. a promise on the generation a renewal replaced is stale ...');
select is((pg_temp.guard_promise(7, 'pgtap_pm_a', 5, (select g from g7_old)) ->> 'current_generation')::uuid, pg_temp.gen(7, pg_temp.ta()),
  'W10. ... and returns the generation the dialog should reload');
select is(pg_temp.pr(7, 'pgtap_pm_a', 'current') ->> 'deadline', 'none', 'W11. the old promise is hidden once the version moved (stale)');
select is(pg_temp.nled(7, 'pgtap_pm_a', 'promised'), 1::bigint, 'W12. ... but its ledger row is kept');
select is(pg_temp.st(pg_temp.guard_promise(7, 'pgtap_pm_a', 6, pg_temp.gen(7, pg_temp.ta()))), 'ok', 'W13. a promise on the new generation is accepted');
select is(pg_temp.pr(7, 'pgtap_pm_a', 'current') ->> 'promised_by', (pg_temp.today() + 6)::text, 'W14. ... and is the active one');
-- no_document / lanes
select is(pg_temp.guard_promise(8, 'pgtap_pm_b', 5, gen_random_uuid()) ->> 'status', 'no_document', 'W15. a document the guard does not have is no_document');
select is(pg_temp.pp(8, 'pgtap_pm_a', 'will_submit', 5, 'guard', pg_temp.eid(8), null, null, null) ->> 'reason', 'exactly_one_lane', 'W16. neither a generation nor a submission is invalid');
select is(pg_temp.pp(8, 'pgtap_pm_a', 'will_submit', 5, 'guard', pg_temp.eid(8), null, pg_temp.gen(8, pg_temp.ta()), pg_temp.sid(1)) ->> 'reason', 'exactly_one_lane',
  'W17. both a generation and a submission is invalid');
select is(public.doc201_record_hard_copy_promise(pg_temp.eid(8), 'security_license', 'will_submit', pg_temp.today(), 'guard', pg_temp.eid(8), null, gen_random_uuid(), null,
            pg_temp.uid(1), pg_temp.today()) ->> 'reason', 'bad_doc_key', 'W18. the Security License is only ever the key lesc');
select is(pg_temp.guard_promise(8, 'pgtap_pm_zzz', 5, gen_random_uuid()) ->> 'reason', 'unknown_doc_key', 'W19. an unknown catalog key is invalid');
select is(public.doc201_record_hard_copy_promise('00000000-0000-4000-8000-00000000beef', 'pgtap_pm_a', 'will_submit', pg_temp.today(), 'hr', null, pg_temp.uid(1),
            gen_random_uuid(), null, pg_temp.uid(1), pg_temp.today()) ->> 'status', 'no_document', 'W20. an unknown employee is no_document');
-- idempotent retry with a client-minted promise id
select is(pg_temp.st(pg_temp.pp(8, 'pgtap_pm_a', 'will_submit', 4, 'guard', pg_temp.eid(8), null, pg_temp.gen(8, pg_temp.ta()), null, null, null, 'd0c22700-0000-4000-c000-000000000001')),
          'ok', 'W21. a promise with a client-minted id is written');
select is((pg_temp.pp(8, 'pgtap_pm_a', 'will_submit', 4, 'guard', pg_temp.eid(8), null, pg_temp.gen(8, pg_temp.ta()), null, null, null, 'd0c22700-0000-4000-c000-000000000001')) ->> 'already',
          'true', 'W22. the same call again is ok/already ...');
select is(pg_temp.nled(8, 'pgtap_pm_a', 'promised'), 1::bigint, 'W23. ... and writes nothing');
-- LESC
update public.employees set license_expiry_date = '2030-03-03' where id = pg_temp.eid(9);
select is(pg_temp.st(pg_temp.guard_promise(9, 'lesc', 9, (select license_generation from public.employees where id = pg_temp.eid(9)))), 'ok', 'W24. a Security License (lesc) promise binds to license_generation');
select is(pg_temp.pr(9, 'lesc', 'current') ->> 'deadline', 'due', 'W25. ... and the lesc row shows it');
select is(pg_temp.guard_promise(9, 'lesc', 9, gen_random_uuid()) ->> 'status', 'stale', 'W26. a wrong licence generation is stale');
select is((select document_type_id from public.doc201_hard_copy_receipts where employee_id = pg_temp.eid(9) and action = 'promised'), null::uuid, 'W27. the lesc ledger row has no document_type_id');

-- ---- L. pending lane and the submission-row promise ------------------------------------------------------------------------
-- g4: record A current AND a pending submission for A (two lanes); g5: a pending submission for B and no record (pending lane only)
select pg_temp.sub(1, 4, pg_temp.ta());
select pg_temp.sub(2, 5, pg_temp.tb());
select is((select string_agg(lane, ',' order by lane) from public.doc201_copy_rows(pg_temp.today(), null, array[pg_temp.eid(4)]) where doc_key = 'pgtap_pm_a'), 'current,pending',
  'L1. a guard with a document and a pending renewal has TWO lanes');
select is((select string_agg(lane, ',') from public.doc201_copy_rows(pg_temp.today(), null, array[pg_temp.eid(5)]) where doc_key = 'pgtap_pm_b'), 'pending',
  'L2. a guard with only a pending renewal (no current document) has the pending lane only');
select is(pg_temp.pr(4, 'pgtap_pm_a', 'pending') ->> 'soft_state', 'pending', 'L3. the pending lane''s scan reads soft_state pending (awaiting approval)');
select is(pg_temp.pr(4, 'pgtap_pm_a', 'pending') ->> 'submission_id', pg_temp.sid(1)::text, 'L4. ... and names the submission');
-- ledger promise on the pending lane
select is(pg_temp.st(pg_temp.pp(4, 'pgtap_pm_a', 'will_submit', 8, 'guard', pg_temp.eid(4), null, null, pg_temp.sid(1))), 'ok', 'L5. a promise on a pending renewal is accepted');
select is((select (for_generation is null, for_submission_id = pg_temp.sid(1))::text from public.doc201_hard_copy_receipts where employee_id = pg_temp.eid(4) and action = 'promised'),
          '(t,t)', 'L6. ... bound to the submission, not to a generation');
select is(pg_temp.pr(4, 'pgtap_pm_a', 'pending') ->> 'promised_by', (pg_temp.today() + 8)::text, 'L7. the pending lane shows it');
select is(pg_temp.pr(4, 'pgtap_pm_a', 'current') ->> 'deadline', 'none', 'L8. ... and the current lane is untouched');
select is(pg_temp.pp(4, 'pgtap_pm_a', 'will_submit', 8, 'guard', pg_temp.eid(4), null, null, pg_temp.sid(2)) ->> 'status', 'not_pending',
  'L9. a submission of another guard is not_pending for this one');
select is(pg_temp.pp(5, 'pgtap_pm_a', 'will_submit', 8, 'guard', pg_temp.eid(5), null, null, pg_temp.sid(2)) ->> 'status', 'not_pending',
  'L10. a submission of another document is not_pending');
select is(pg_temp.pp(4, 'pgtap_pm_a', 'will_submit', 8, 'guard', pg_temp.eid(4), null, null, pg_temp.sid(77)) ->> 'status', 'not_pending', 'L11. an unknown submission is not_pending');
select pg_temp.sub(3, 6, pg_temp.ta(), 'approved');
select is(pg_temp.pp(6, 'pgtap_pm_a', 'will_submit', 8, 'guard', pg_temp.eid(6), null, null, pg_temp.sid(3)) ->> 'status', 'not_pending', 'L12. an approved submission is not_pending');
select is(pg_temp.nled(6, 'pgtap_pm_a', 'promised'), 0::bigint, 'L13. ... and nothing was written');
-- the promise ON the submission row
select is(pg_temp.st(public.doc201_set_submission_promise(pg_temp.sid(2), 'will_submit', pg_temp.today() + 6, 'guard', pg_temp.eid(5), null, pg_temp.uid(1), pg_temp.today())),
          'ok', 'L14. set the promise on a pending submission row');
create temp table sp1 as select hard_copy_promise_id as pid from public.doc201_renewal_submissions where id = pg_temp.sid(2);
select is(pg_temp.pr(5, 'pgtap_pm_b', 'pending') ->> 'promise_source', 'submission', 'L15. the pending lane reads the submission-row promise');
select is(pg_temp.pr(5, 'pgtap_pm_b', 'pending') ->> 'promise_id', (select pid::text from sp1), 'L16. ... with the promise id on the row');
select is(pg_temp.pr(5, 'pgtap_pm_b', 'pending') ->> 'deadline', 'due', 'L17. ... tracked while the renewal awaits approval (due)');
select is(pg_temp.pr(5, 'pgtap_pm_b', 'pending', 10) ->> 'deadline', 'overdue', 'L18. ... and overdue when the day passes before the approval');
select is(public.doc201_set_submission_promise(pg_temp.sid(2), 'will_submit', pg_temp.today() + 9, 'supervisor', null, pg_temp.uid(2), pg_temp.uid(1), pg_temp.today()) ->> 'status',
          'ok', 'L19. a replacement is accepted ...');
select isnt((select hard_copy_promise_id from public.doc201_renewal_submissions where id = pg_temp.sid(2)), (select pid from sp1), 'L20. ... and mints a NEW promise id');
select is(pg_temp.pr(5, 'pgtap_pm_b', 'pending') ->> 'promiser_role', 'supervisor', 'L21. ... which the projection shows (newer replaces older)');
select is(pg_temp.pr(5, 'pgtap_pm_b', 'pending') ->> 'promiser_name', 'PM Sup D1', 'L22. the promiser''s name is shown');
select is(pg_temp.pr(5, 'pgtap_pm_b', 'pending') ->> 'promise_recorded_by_name', 'PM Admin', 'L23. ... and who recorded it');
create temp table sp2 as select hard_copy_promise_id as pid from public.doc201_renewal_submissions where id = pg_temp.sid(2);
select is(public.doc201_set_submission_promise(pg_temp.sid(2), 'will_submit', pg_temp.today() + 9, 'supervisor', null, pg_temp.uid(2), pg_temp.uid(1), pg_temp.today(), (select pid from sp2)) ->> 'already',
          'true', 'L24. a retry with the same promise id is ok/already');
select is(public.doc201_set_submission_promise(pg_temp.sid(2), 'will_submit', pg_temp.today() + 9, 'supervisor', null, pg_temp.uid(3), pg_temp.uid(1), pg_temp.today()) ->> 'status',
          'forbidden_promiser', 'L25. the same promiser rules apply on the submission row (another detachment''s supervisor)');
select is(public.doc201_set_submission_promise(pg_temp.sid(2), 'will_submit', pg_temp.today() + 99, 'hr', null, pg_temp.uid(1), pg_temp.uid(1), pg_temp.today()) ->> 'reason',
          'promise_window', 'L26. ... and the window');
select is((select hard_copy_promise_id from public.doc201_renewal_submissions where id = pg_temp.sid(2)), (select pid from sp2), 'L27. refused calls leave the promise as it was');
-- the Renewals tab view (20261109150000 section 6) carries the submission-row promise
select is((select hard_copy_promised_by from public.v_doc201_renewal_submissions where id = pg_temp.sid(2)), pg_temp.today() + 9, 'L27a. v_doc201_renewal_submissions shows the promised-by date of the row');
select is((select hard_copy_promise_id from public.v_doc201_renewal_submissions where id = pg_temp.sid(2)), (select pid from sp2), 'L27b. ... the promise id');
select is((select hard_copy_promiser_role || '/' || hard_copy_promise_kind from public.v_doc201_renewal_submissions where id = pg_temp.sid(2)), 'supervisor/will_submit', 'L27c. ... the promiser role and kind');
select is((select (array_agg(column_name::text order by ordinal_position))[25] from information_schema.columns where table_schema = 'public' and table_name = 'v_doc201_renewal_submissions'),
          'issue_date', 'L27d. the existing columns keep their order (issue_date is still 25th, the promise columns follow)');
select ok((select coalesce(reloptions, '{}') @> array['security_invoker=true'] from pg_class where oid = 'public.v_doc201_renewal_submissions'::regclass), 'L27e. the view is still security_invoker');
-- 20270202100000 + 20270227100200: the three trailing columns (the History expiry sort key, the stale-claim marker, the row revision)
select is((select recorded_expiry from public.v_doc201_renewal_submissions where id = pg_temp.sid(2)),
          (select coalesce(approved_expiry, proposed_expiry) from public.doc201_renewal_submissions where id = pg_temp.sid(2)), 'L27e2. recorded_expiry is approved_expiry, else proposed_expiry');
select is((select array_agg(column_name::text order by ordinal_position) from information_schema.columns where table_schema = 'public' and table_name = 'v_doc201_renewal_submissions' and ordinal_position > 31),
          array['recorded_expiry', 'claim_id', 'rev'], 'L27e3. recorded_expiry, claim_id and rev are appended after the promise columns');
-- accountable = promiser: a DATE change by someone else names the promiser already on the row and keeps them (role, ids, so the reminders keep routing)
select is(public.doc201_set_submission_promise(pg_temp.sid(2), 'will_submit', pg_temp.today() + 5, 'hr', null, pg_temp.uid(1), pg_temp.uid(1), pg_temp.today()) ->> 'status',
          'ok', 'L27f. HR (user 1) promises on the submission row');
select is(public.doc201_set_submission_promise(pg_temp.sid(2), 'will_submit', pg_temp.today() + 11, 'hr', null, pg_temp.uid(1), pg_temp.uid(2), pg_temp.today()) ->> 'status',
          'ok', 'L27g. another user changes only the DATE, naming the stored HR promiser: accepted (hr-must-be-the-actor does not apply to a kept promiser)');
select is((select hard_copy_promiser_role || '/' || hard_copy_promiser_user_id || '/' || hard_copy_promise_recorded_by || '/' || hard_copy_promised_by
             from public.doc201_renewal_submissions where id = pg_temp.sid(2)),
          'hr/' || pg_temp.uid(1) || '/' || pg_temp.uid(2) || '/' || (pg_temp.today() + 11), 'L27h. ... the promiser stays user 1, the new date is stored, the editor is only the recorder');
select is(public.doc201_set_submission_promise(pg_temp.sid(2), 'will_submit', pg_temp.today() + 11, 'hr', null, pg_temp.uid(2), pg_temp.uid(1), pg_temp.today()) ->> 'reason',
          'hr_must_be_the_actor', 'L27i. naming a DIFFERENT HR as the promiser is not a kept promiser: the full rules still apply');
select is(public.doc201_set_submission_promise(pg_temp.sid(2), 'will_submit', pg_temp.today() + 99, 'hr', null, pg_temp.uid(1), pg_temp.uid(2), pg_temp.today()) ->> 'reason',
          'promise_window', 'L27j. a kept promiser still gets the date window');
select is(public.doc201_set_submission_promise(pg_temp.sid(2), 'collected', pg_temp.today() + 4, 'hr', null, pg_temp.uid(1), pg_temp.uid(2), pg_temp.today()) ->> 'reason',
          'collected_needs_a_supervisor', 'L27k. ... and collected still needs a supervisor');
select is(public.doc201_set_submission_promise(pg_temp.sid(2), 'will_submit', pg_temp.today() + 9, 'supervisor', null, pg_temp.uid(2), pg_temp.uid(1), pg_temp.today()) ->> 'status',
          'ok', 'L27l. a supervisor promise (user 2) on the row');
update public.doc201_renewal_submissions set hard_copy_promiser_user_id = pg_temp.uid(9) where id = pg_temp.sid(2);   -- the promiser has since left the site (user 9 is permanently out)
select is(public.doc201_set_submission_promise(pg_temp.sid(2), 'will_submit', pg_temp.today() + 12, 'supervisor', null, pg_temp.uid(9), pg_temp.uid(1), pg_temp.today()) ->> 'status',
          'ok', 'L27m. HR changes the date of a supervisor promise whose promiser left the site: the promise stays theirs (no forbidden_promiser)');
select is(pg_temp.pr(5, 'pgtap_pm_b', 'pending') ->> 'promiser_name', 'PM Sup Out', 'L27n. ... the projection (and so the reminder routing, which reads the same columns) still names that supervisor');
select is(public.doc201_set_submission_promise(pg_temp.sid(2), 'will_submit', pg_temp.today() + 9, 'supervisor', null, pg_temp.uid(2), pg_temp.uid(1), pg_temp.today()) ->> 'status',
          'ok', 'L27o. naming a different, valid supervisor replaces the promiser (the normal rules)');
select is(public.doc201_set_submission_promise(pg_temp.sid(2), 'will_submit', pg_temp.today() + 9, 'supervisor', null, pg_temp.uid(9), pg_temp.uid(1), pg_temp.today()) ->> 'status',
          'forbidden_promiser', 'L27p. ... and a NEW promiser who is not a supervisor of the site is still refused');
select pg_temp.q(public.doc201_set_submission_promise(pg_temp.sid(2), 'will_submit', pg_temp.today() + 6, 'guard', pg_temp.eid(5), null, pg_temp.uid(1), pg_temp.today()));
select is(public.doc201_set_submission_promise(pg_temp.sid(2), 'will_submit', pg_temp.today() + 8, 'guard', pg_temp.eid(5), null, pg_temp.uid(2), pg_temp.today()) ->> 'status',
          'ok', 'L27q. a guard promise: a date change keeps the guard');
select is((select hard_copy_promiser_role || '/' || hard_copy_promiser_employee_id from public.doc201_renewal_submissions where id = pg_temp.sid(2)),
          'guard/' || pg_temp.eid(5), 'L27r. ... the promiser is still the guard');
select pg_temp.q(public.doc201_set_submission_promise(pg_temp.sid(2), 'will_submit', pg_temp.today() + 9, 'supervisor', null, pg_temp.uid(2), pg_temp.uid(1), pg_temp.today()));   -- back to the state L28 expects
select is(public.doc201_set_submission_promise(pg_temp.sid(2), 'collected', pg_temp.today() + 4, 'supervisor', null, pg_temp.uid(2), pg_temp.uid(2), pg_temp.today()) ->> 'status',
          'ok', 'L28. a supervisor can put an original-collected mark on the submission row (the submit dialog''s third choice)');
select is(pg_temp.pr(5, 'pgtap_pm_b', 'pending') ->> 'possession', 'with_supervisor', 'L29. ... possession with_supervisor');
select is(pg_temp.pr(5, 'pgtap_pm_b', 'pending') ->> 'collected_by_name', 'PM Sup D1', 'L30. ... with the supervisor''s name');
select is(pg_temp.pr(5, 'pgtap_pm_b', 'pending') ->> 'collected_on', pg_temp.today()::text, 'L31. ... and the day it was collected');
-- R1-B3: HR changes only the handover date of a collected mark (same promiser, kind collected): custody and the collection day stay
update public.doc201_renewal_submissions set hard_copy_collected_on = pg_temp.today() - 3 where id = pg_temp.sid(2);
select is(public.doc201_set_submission_promise(pg_temp.sid(2), 'collected', pg_temp.today() + 8, 'supervisor', null, pg_temp.uid(2), pg_temp.uid(1), pg_temp.today()) ->> 'status',
          'ok', 'L31a. a date-only change of a collected mark by the same supervisor is accepted');
select is((select hard_copy_promise_kind from public.doc201_renewal_submissions where id = pg_temp.sid(2)), 'collected', 'L31b. ... the mark stays collected (custody unchanged)');
select is((select hard_copy_collected_on from public.doc201_renewal_submissions where id = pg_temp.sid(2)), pg_temp.today() - 3, 'L31c. ... the day it was collected is NOT re-stamped');
select is((select hard_copy_promised_by from public.doc201_renewal_submissions where id = pg_temp.sid(2)), pg_temp.today() + 8, 'L31d. ... and the new handover date is stored');
select is(public.doc201_set_submission_promise(pg_temp.sid(2), null, null, null, null, null, pg_temp.uid(1), pg_temp.today()) ->> 'cleared', 'true', 'L32. the promise on the row can be cleared');
select is(pg_temp.pr(5, 'pgtap_pm_b', 'pending') ->> 'deadline', 'none', 'L33. ... and the lane has no deadline then');
select is((select hard_copy_promise_id from public.doc201_renewal_submissions where id = pg_temp.sid(2)), null::uuid, 'L34. ... the columns are NULL again');
-- a guarded UPDATE: rejected / missing submissions
update public.doc201_renewal_submissions set status = 'rejected' where id = pg_temp.sid(2);
select is(public.doc201_set_submission_promise(pg_temp.sid(2), 'will_submit', pg_temp.today() + 6, 'guard', pg_temp.eid(5), null, pg_temp.uid(1), pg_temp.today()) ->> 'status',
          'not_pending', 'L35. a rejected submission cannot take a promise (guarded UPDATE, zero rows)');
select is(public.doc201_set_submission_promise(pg_temp.sid(2), null, null, null, null, null, pg_temp.uid(1), pg_temp.today()) ->> 'status', 'not_pending',
  'L36. ... nor be cleared');
select is(public.doc201_set_submission_promise(pg_temp.sid(88), 'will_submit', pg_temp.today() + 6, 'hr', null, pg_temp.uid(1), pg_temp.uid(1), pg_temp.today()) ->> 'status',
          'not_pending', 'L37. an unknown submission is not_pending');
update public.doc201_renewal_submissions set status = 'pending' where id = pg_temp.sid(2);

-- ---- U. undo -----------------------------------------------------------------------------------------------------------------
-- g10: guard promise, then a supervisor collected mark (current lane), then a receipt, in the R6-8 order
create temp table g10 as select pg_temp.gen(10, pg_temp.ta()) as g;
create temp table u1 as select pg_temp.guard_promise(10, 'pgtap_pm_a', 5, (select g from g10)) as j;
select is(pg_temp.pr(10, 'pgtap_pm_a', 'current') ->> 'possession', 'with_guard', 'U1. a guard promise: possession with_guard');
create temp table u2 as select pg_temp.collect(10, 'pgtap_pm_a', 3, 2, (select g from g10)) as j;
select is(pg_temp.st((select j from u2)), 'ok', 'U2. a supervisor marks the original collected');
select is(pg_temp.pr(10, 'pgtap_pm_a', 'current') ->> 'possession', 'with_supervisor', 'U3. possession moves to with_supervisor');
select is(pg_temp.pr(10, 'pgtap_pm_a', 'current') ->> 'promise_kind', 'collected', 'U4. the collected mark fulfils the guard promise: it is the active one');
select is(pg_temp.pr(10, 'pgtap_pm_a', 'current') ->> 'due_date', (pg_temp.today() + 3)::text, 'U5. the supervisor''s hand-over date is the deadline');
select is(pg_temp.pr(10, 'pgtap_pm_a', 'current', 4) ->> 'deadline', 'overdue', 'U6. a missed hand-over is overdue (the supervisor is accountable)');
select is(pg_temp.pr(10, 'pgtap_pm_a', 'current', 4) ->> 'collected_by_name', 'PM Sup D1', 'U7. ... and the badge names the supervisor');
select is(pg_temp.pr(10, 'pgtap_pm_a', 'current') ->> 'collected_on', pg_temp.today()::text, 'U8. ... and since when');
-- a receipt wins over both
create temp table u3 as select pg_temp.rcv(10, 'pgtap_pm_a', (select g from g10)) as j;
select is(pg_temp.st((select j from u3)), 'ok', 'U9. HR records the receipt');
select is((pg_temp.pr(10, 'pgtap_pm_a', 'current') ->> 'possession') || '/' || (pg_temp.pr(10, 'pgtap_pm_a', 'current') ->> 'deadline'), 'with_hr/none',
  'U10. a receipt always wins: with_hr, no deadline');
select is(pg_temp.pr(10, 'pgtap_pm_a', 'current') -> 'promise_id', 'null'::jsonb, 'U11. ... and no active promise');
select is(pg_temp.st(public.doc201_clear_hard_copy_row((select (j ->> 'receipt_id')::bigint from u3), pg_temp.uid(1))), 'invalid',
  'U12. the promise-undo writer refuses to clear a receipt');
select is(public.doc201_clear_hard_copy_row((select (j ->> 'receipt_id')::bigint from u3), pg_temp.uid(1)) ->> 'reason', 'not_a_promise', 'U13. ... naming the reason');
select is(pg_temp.pr(10, 'pgtap_pm_a', 'current') ->> 'possession', 'with_hr', 'U14. ... and the receipt still stands');
-- undoing the collected mark while a receipt is effective must not disturb the receipt
select is(pg_temp.st(public.doc201_clear_hard_copy_row(pg_temp.lid((select j from u2)), pg_temp.uid(2))), 'ok', 'U15. the collected mark is undone (while the receipt is effective)');
select is(pg_temp.pr(10, 'pgtap_pm_a', 'current') ->> 'possession', 'with_hr', 'U16. ... the receipt is still effective (an undo of a promise never reads as an undo of the receipt)');
-- receipt undone -> the promise reads again
select is(pg_temp.st(public.doc201_record_hard_copy(pg_temp.eid(10), 'pgtap_pm_a', 'cleared', null, null, (select g from g10), (select (j ->> 'receipt_id')::bigint from u3),
          (select (j ->> 'receipt_id')::bigint from u3), pg_temp.uid(1), pg_temp.today())), 'ok', 'U17. HR undoes the receipt through the receipt writer');
select is(pg_temp.pr(10, 'pgtap_pm_a', 'current') ->> 'promise_id', (select j ->> 'promise_id' from u1), 'U18. the guard''s own promise is active again (receipt undone, collected mark undone)');
select is(pg_temp.pr(10, 'pgtap_pm_a', 'current') ->> 'possession', 'with_guard', 'U19. ... possession is back with the guard');
-- collected again, then undo -> back to the guard promise
create temp table u4 as select pg_temp.collect(10, 'pgtap_pm_a', 2, 5, (select g from g10)) as j;
select is(pg_temp.pr(10, 'pgtap_pm_a', 'current') ->> 'possession', 'with_supervisor', 'U20. a covering supervisor marks it collected');
select is(pg_temp.st(public.doc201_clear_hard_copy_row(pg_temp.lid((select j from u4)), pg_temp.uid(1))), 'ok', 'U21. HR undoes the collected mark');
select is(pg_temp.pr(10, 'pgtap_pm_a', 'current') ->> 'promise_id', (select j ->> 'promise_id' from u1), 'U22. back to the guard promise (same promise id)');
select is(public.doc201_clear_hard_copy_row(pg_temp.lid((select j from u4)), pg_temp.uid(1)) ->> 'already', 'true', 'U23. a repeated undo is ok/already');
select is(pg_temp.nled(10, 'pgtap_pm_a', 'cleared'), 3::bigint, 'U24. ... and wrote no second cleared row (three in all: two undone marks and the receipt undo)');
select is(public.doc201_clear_hard_copy_row(999999999, pg_temp.uid(1)) ->> 'reason', 'unknown_row', 'U25. an unknown row is invalid');
select is(public.doc201_clear_hard_copy_row(pg_temp.lid((select j from u1)), '00000000-0000-4000-8000-00000000dead') ->> 'reason', 'unknown_actor', 'U26. an unknown actor is invalid');
-- a newer promise replaces an older one, both kept; undoing the newer one reveals the older
create temp table g1g as select pg_temp.gen(1, pg_temp.ta()) as g;
select is(pg_temp.pr(1, 'pgtap_pm_a', 'current') ->> 'promiser_role', 'hr', 'U27. g1 has five promises; the newest (HR) is the active one');
create temp table u5 as select pg_temp.guard_promise(1, 'pgtap_pm_a', 20, (select g from g1g)) as j;
select is(pg_temp.pr(1, 'pgtap_pm_a', 'current') ->> 'promised_by', (pg_temp.today() + 20)::text, 'U28. a newer promise replaces the older ones');
select is(pg_temp.nled(1, 'pgtap_pm_a', 'promised'), 6::bigint, 'U29. ... and every earlier promise stays in the ledger');
select is(pg_temp.st(public.doc201_clear_hard_copy_row(pg_temp.lid((select j from u5)), pg_temp.uid(1))), 'ok', 'U30. undoing the newest ...');
select is(pg_temp.pr(1, 'pgtap_pm_a', 'current') ->> 'promiser_role', 'hr', 'U31. ... reveals the previous one');
-- stale / not pending
update public.employee_document_records set expiry_date = '2032-01-01' where employee_id = pg_temp.eid(7) and document_type_id = pg_temp.ta();
select is(public.doc201_clear_hard_copy_row((select min(id) from public.doc201_hard_copy_receipts where employee_id = pg_temp.eid(7) and action = 'promised'), pg_temp.uid(1)) ->> 'status',
          'stale', 'U32. undoing a promise bound to a generation a renewal replaced is stale');
select is(pg_temp.st(public.doc201_clear_hard_copy_row(pg_temp.lid(pg_temp.pp(4, 'pgtap_pm_a', 'will_submit', 8, 'guard', pg_temp.eid(4), null, null, pg_temp.sid(1))), pg_temp.uid(1))), 'ok',
  'U33. a pending-lane promise can be undone while the submission is pending');
update public.doc201_renewal_submissions set status = 'withdrawn' where id = pg_temp.sid(1);
select is(public.doc201_clear_hard_copy_row((select max(id) from public.doc201_hard_copy_receipts where employee_id = pg_temp.eid(4) and action = 'promised'), pg_temp.uid(1)) ->> 'status',
          'ok', 'U34. ... (the one above was already undone: the repeat is idempotent even after the submission left pending)');
update public.doc201_renewal_submissions set status = 'pending' where id = pg_temp.sid(1);

-- ---- V. projection values ----------------------------------------------------------------------------------------------------
-- g6: possession x deadline on a fresh current lane
create temp table g6 as select pg_temp.gen(6, pg_temp.ta()) as g;
select is((pg_temp.pr(6, 'pgtap_pm_a', 'current') ->> 'possession') || '/' || (pg_temp.pr(6, 'pgtap_pm_a', 'current') ->> 'deadline'), 'with_guard/none', 'V1. no promise: with_guard, no deadline');
select pg_temp.guard_promise(6, 'pgtap_pm_a', 5, (select g from g6));
select is((pg_temp.pr(6, 'pgtap_pm_a', 'current') ->> 'possession') || '/' || (pg_temp.pr(6, 'pgtap_pm_a', 'current') ->> 'deadline'), 'with_guard/due', 'V2. a promise in the future: with_guard, due');
select is(pg_temp.pr(6, 'pgtap_pm_a', 'current') ->> 'due_date', (pg_temp.today() + 5)::text, 'V3. ... with its due date');
select is((pg_temp.pr(6, 'pgtap_pm_a', 'current', 5) ->> 'deadline') || '/' || coalesce(pg_temp.pr(6, 'pgtap_pm_a', 'current', 5) ->> 'overdue_days', 'null'), 'due/null',
  'V4. on the promised day itself it is still due (not overdue)');
select is((pg_temp.pr(6, 'pgtap_pm_a', 'current', 6) ->> 'deadline') || '/' || (pg_temp.pr(6, 'pgtap_pm_a', 'current', 6) ->> 'overdue_days'), 'overdue/1', 'V5. the day after: overdue 1 day');
select is(pg_temp.pr(6, 'pgtap_pm_a', 'current', 12) ->> 'overdue_days', '7', 'V6. ... overdue_days counts from the promised date');
select is(pg_temp.pr(6, 'pgtap_pm_a', 'current') ->> 'promise_source', 'ledger', 'V7. a current-lane promise comes from the ledger');
select is(pg_temp.pr(6, 'pgtap_pm_a', 'current') ->> 'promiser_name', 'pm-6, pgtap', 'V8. a guard promiser is named from the employee');
select is((select count(*) from public.doc201_copy_rows(pg_temp.today(), null, array[pg_temp.eid(6)]) where lane = 'current' and doc_key = 'pgtap_pm_a' and promise_ledger_id is not null), 1::bigint,
  'V9. the row carries the ledger id an undo targets');
-- R6-8: version moves -> stale
-- (W8-W14 above) ; made on submission -> pending lane (L14-L17); HR on the 201 -> current (U1)
-- rejected / withdrawn -> cancelled; reopen -> restored with the same promise_id and date
select pg_temp.sub(4, 2, pg_temp.tb());       -- g2: submission for type B, no current B record: pending lane only
select pg_temp.q(public.doc201_set_submission_promise(pg_temp.sid(4), 'will_submit', pg_temp.today() + 3, 'guard', pg_temp.eid(2), null, pg_temp.uid(1), pg_temp.today()));
select pg_temp.q(pg_temp.pp(2, 'pgtap_pm_b', 'will_submit', 5, 'guard', pg_temp.eid(2), null, null, pg_temp.sid(4)));   -- a newer ledger promise bound to it
create temp table v_sub4 as select hard_copy_promise_id as pid, hard_copy_promised_by as d from public.doc201_renewal_submissions where id = pg_temp.sid(4);
select is(pg_temp.pr(2, 'pgtap_pm_b', 'pending') ->> 'promise_source', 'ledger', 'V10. on the pending lane the NEWER of (submission-row promise, ledger promise) is active');
update public.doc201_renewal_submissions set status = 'rejected' where id = pg_temp.sid(4);
select is((select count(*) from public.doc201_copy_rows(pg_temp.today(), null, array[pg_temp.eid(2)]) where doc_key = 'pgtap_pm_b'), 0::bigint,
  'V11. a rejected submission has no lane in the projection ...');
select is(pg_temp.pr(2, 'pgtap_pm_b', 'pending', 0, true) ->> 'lane_state', 'cancelled', 'V12. ... it reads cancelled when asked for (derived from the status)');
select is(pg_temp.pr(2, 'pgtap_pm_b', 'pending', 0, true) ->> 'deadline', 'none', 'V13. ... with no deadline and no reminders');
select is(pg_temp.nled(2, 'pgtap_pm_b', 'promised'), 1::bigint, 'V14. ... the ledger row is untouched');
select is((select hard_copy_promise_id from public.doc201_renewal_submissions where id = pg_temp.sid(4)), (select pid from v_sub4), 'V15. ... and so is the submission-row promise');
update public.doc201_renewal_submissions set status = 'pending' where id = pg_temp.sid(4);
select is(pg_temp.pr(2, 'pgtap_pm_b', 'pending') ->> 'lane_state', 'active', 'V16. reopened: the lane is back');
select is(pg_temp.pr(2, 'pgtap_pm_b', 'pending') ->> 'promised_by', (pg_temp.today() + 5)::text, 'V17. ... with the same promise date');
select is(pg_temp.pr(2, 'pgtap_pm_b', 'pending', 9) ->> 'deadline', 'overdue', 'V18. ... and overdue at once when the date has passed meanwhile');
update public.doc201_renewal_submissions set status = 'withdrawn' where id = pg_temp.sid(4);
select is(pg_temp.pr(2, 'pgtap_pm_b', 'pending', 0, true) ->> 'lane_state', 'cancelled', 'V19. withdrawn reads cancelled too');
update public.doc201_renewal_submissions set status = 'approved' where id = pg_temp.sid(4);
select is((select count(*) from public.doc201_copy_rows(pg_temp.today(), null, array[pg_temp.eid(2)], true) where doc_key = 'pgtap_pm_b'), 0::bigint,
  'V20. an approved submission is neither pending nor cancelled (the carry is T4b''s)');
update public.doc201_renewal_submissions set status = 'pending' where id = pg_temp.sid(4);
-- a receipt bound to a pending submission is a receipt of the pending lane (raw ledger insert: the pending-lane receipt writer is not part of this task)
insert into public.doc201_hard_copy_receipts (employee_id, document_type_id, doc_key, for_submission_id, action, received_on, recorded_by)
values (pg_temp.eid(2), pg_temp.tb(), 'pgtap_pm_b', pg_temp.sid(4), 'received', pg_temp.today(), pg_temp.uid(1));
select is((pg_temp.pr(2, 'pgtap_pm_b', 'pending') ->> 'possession') || '/' || (pg_temp.pr(2, 'pgtap_pm_b', 'pending') ->> 'deadline'), 'with_hr/none',
  'V21. a receipt bound to the pending renewal wins on the pending lane');
select is(pg_temp.pr(2, 'pgtap_pm_a', 'current') ->> 'possession', 'with_guard', 'V22. ... and does not satisfy anything on the current lane');
-- a receipt of the CURRENT version does not satisfy the pending renewal (R8-1)
select is(pg_temp.st(pg_temp.rcv(4, 'pgtap_pm_a', pg_temp.gen(4, pg_temp.ta()))), 'ok', 'V23. g4: a receipt for the current document');
select is((pg_temp.pr(4, 'pgtap_pm_a', 'current') ->> 'possession') || '/' || (pg_temp.pr(4, 'pgtap_pm_a', 'pending') ->> 'possession'), 'with_hr/with_guard',
  'V24. ... a receipt on version A never satisfies the pending renewal B');
-- cancelled lane with a rejected submission that holds only a ledger receipt (the T4b paper list reads this)
select pg_temp.sub(5, 3, pg_temp.ta(), 'rejected');
insert into public.doc201_hard_copy_receipts (employee_id, document_type_id, doc_key, for_submission_id, action, received_on, recorded_by)
values (pg_temp.eid(3), pg_temp.ta(), 'pgtap_pm_a', pg_temp.sid(5), 'received', pg_temp.today(), pg_temp.uid(1));
select is((pg_temp.pr(3, 'pgtap_pm_a', 'pending', 0, true) ->> 'lane_state') || '/' || (pg_temp.pr(3, 'pgtap_pm_a', 'pending', 0, true) ->> 'possession'), 'cancelled/with_hr',
  'V25. paper received for a rejected renewal reads cancelled / with_hr (the list HR returns to the guard)');
select pg_temp.sub(6, 3, pg_temp.tb(), 'rejected');
select is((select count(*) from public.doc201_copy_rows(pg_temp.today(), null, array[pg_temp.eid(3)], true) where doc_key = 'pgtap_pm_b'), 0::bigint,
  'V26. a rejected submission that holds no commitment is not listed even when cancelled rows are requested');

-- filters, status RPC, count RPC, paging
create temp table flt_emps as select pg_temp.eid(n) as id from generate_series(1, 12) n;
select is((select count(*) from public.doc201_copy_status(pg_temp.today() + 6, null, (select array_agg(id) from flt_emps), 'promise_overdue', null, 1000, 0) where employee_id = pg_temp.eid(6)),
          1::bigint, 'V27. filter promise_overdue lists the overdue promise');
select is((select count(*) from public.doc201_copy_status(pg_temp.today(), null, (select array_agg(id) from flt_emps), 'promise_overdue', null, 1000, 0) where employee_id = pg_temp.eid(6)),
          0::bigint, 'V28. ... and not before it is overdue');
select ok((select bool_and(deadline = 'overdue') from public.doc201_copy_status(pg_temp.today() + 6, null, (select array_agg(id) from flt_emps), 'promise_overdue', null, 1000, 0)),
  'V29. every row of promise_overdue is overdue');
select pg_temp.q(pg_temp.collect(9, 'pgtap_pm_a', 2, 2, pg_temp.gen(9, pg_temp.ta())));   -- g9: a supervisor holds the original
select ok((select count(*) from public.doc201_copy_status(pg_temp.today(), null, (select array_agg(id) from flt_emps), 'with_supervisor', null, 1000, 0)) = 1
          and (select bool_and(possession = 'with_supervisor') from public.doc201_copy_status(pg_temp.today(), null, (select array_agg(id) from flt_emps), 'with_supervisor', null, 1000, 0)),
  'V30. filter with_supervisor lists exactly the collected row');
select ok((select bool_and(deadline <> 'none') from public.doc201_copy_status(pg_temp.today(), null, (select array_agg(id) from flt_emps), 'promised', null, 1000, 0)),
  'V31. every row of filter promised has an active promise');
select throws_ok($$ select * from public.doc201_copy_status(current_date, null, null, 'nonsense') $$, '22023', null, 'V32. an unknown filter is refused');
select lives_ok($$ select * from public.doc201_copy_status(current_date, null, null, null, 'due_date_desc', 5, 0) $$, 'V33. the due_date sort is accepted');
select lives_ok($$ select * from public.doc201_copy_status(current_date, null, null, null, 'overdue_days', 5, 0) $$, 'V34. the overdue_days sort is accepted');
-- soft filters apply to the current lane only
select ok(not exists (select 1 from public.doc201_copy_status(pg_temp.today(), null, (select array_agg(id) from flt_emps), 'soft_missing', null, 1000, 0) where lane = 'pending'),
  'V35. soft_missing never lists a pending-lane row (the pending scan is not a soft-copy gap)');
select ok(exists (select 1 from public.doc201_copy_status(pg_temp.today(), null, (select array_agg(id) from flt_emps), 'hard_missing', null, 1000, 0) where lane = 'pending'),
  'V36. hard_missing does list pending-lane rows without a receipt');
-- count RPC = rows, for every filter
select is((select count(*) from public.doc201_copy_status(pg_temp.today() + 6, null, (select array_agg(id) from flt_emps), null, null, 1000, 0)),
          public.doc201_copy_status_count(pg_temp.today() + 6, null, (select array_agg(id) from flt_emps), null), 'V37. count = rows (no filter)');
select is((select count(*) from public.doc201_copy_status(pg_temp.today() + 6, null, (select array_agg(id) from flt_emps), 'promised', null, 1000, 0)),
          public.doc201_copy_status_count(pg_temp.today() + 6, null, (select array_agg(id) from flt_emps), 'promised'), 'V38. count = rows (promised)');
select is((select count(*) from public.doc201_copy_status(pg_temp.today() + 6, null, (select array_agg(id) from flt_emps), 'promise_overdue', null, 1000, 0)),
          public.doc201_copy_status_count(pg_temp.today() + 6, null, (select array_agg(id) from flt_emps), 'promise_overdue'), 'V39. count = rows (promise_overdue)');
select is((select count(*) from public.doc201_copy_status(pg_temp.today() + 6, null, (select array_agg(id) from flt_emps), 'with_supervisor', null, 1000, 0)),
          public.doc201_copy_status_count(pg_temp.today() + 6, null, (select array_agg(id) from flt_emps), 'with_supervisor'), 'V40. count = rows (with_supervisor)');
-- paging: one row per page across both lanes, no duplicate, no gap (tiebreak employee_id, doc_key, lane, submission_id)
create temp table pg_all as select employee_id, doc_key, lane from public.doc201_copy_status(pg_temp.today(), null, (select array_agg(id) from flt_emps), null, 'guard_name', 1000, 0);
create temp table pg_paged as
  select p.* from generate_series(0, (select count(*) from pg_all)::int - 1) o,
  lateral public.doc201_copy_status(pg_temp.today(), null, (select array_agg(id) from flt_emps), null, 'guard_name', 1, o) p;
select is((select count(*) from pg_paged), (select count(*) from pg_all), 'V41. paging one row at a time returns every row once (count)');
select is((select count(*) from (select employee_id, doc_key, lane from pg_paged group by 1, 2, 3 having count(*) > 1) d), 0::bigint, 'V42. ... with no duplicate (employee, key, lane)');
select is((select count(*) from ((select employee_id, doc_key, lane from pg_all except select employee_id, doc_key, lane from pg_paged)
                                  union all (select employee_id, doc_key, lane from pg_paged except select employee_id, doc_key, lane from pg_all)) s), 0::bigint,
  'V43. ... and no gap, both directions');
select ok((select count(*) from pg_all where lane = 'pending') >= 3 and (select count(*) from pg_all where lane = 'current') >= 10, 'V44. the fixtures exercise both lanes');

select pg_temp.q(pg_temp.pp(4, 'pgtap_pm_a', 'will_submit', 5, 'guard', pg_temp.eid(4), null, null, pg_temp.sid(1)));   -- g4: an overdue-able promise on the pending renewal
-- ---- C. counts by detachment x doc key x lane = the list ---------------------------------------------------------------------
create temp table cnt_a as
  select detachment_id, doc_key, lane, hard_missing, promised, overdue, with_supervisor
    from public.doc201_hard_copy_counts_by_detachment(pg_temp.today() + 6) where detachment_id in (select pg_temp.did(g) from generate_series(1, 3) g);
create temp table cnt_b as
  select detachment_id, doc_key, lane,
         count(*) filter (where hard_receipt_id is null) as hard_missing,
         count(*) filter (where deadline <> 'none') as promised,
         count(*) filter (where deadline = 'overdue') as overdue,
         count(*) filter (where possession = 'with_supervisor') as with_supervisor
    from public.doc201_copy_status(pg_temp.today() + 6, null, null, null, null, 1000, 0)
   where detachment_id in (select pg_temp.did(g) from generate_series(1, 3) g) and not is_expired
   group by 1, 2, 3 having count(*) filter (where hard_receipt_id is null) > 0;
select cmp_ok((select count(*) from cnt_a), '>=', 5::bigint, 'C1. the counts RPC returns rows for several detachment x key x lane groups');
select is((select count(*) from ((select * from cnt_a except select * from cnt_b) union all (select * from cnt_b except select * from cnt_a)) s), 0::bigint,
  'C2. counts per detachment x key x lane equal the list (hard_missing, promised, overdue, with_supervisor), both directions');
select ok((select sum(overdue) from cnt_a where lane = 'current') >= 1 and (select sum(overdue) from cnt_a where lane = 'pending') >= 1,
  'C3. overdue promises are counted on both lanes');
select ok((select sum(with_supervisor) from cnt_a) >= 1, 'C4. collected marks are counted');
select is((select count(*) from cnt_a where hard_missing = 0), 0::bigint, 'C5. groups with nothing missing are omitted');
select is((select sum(missing_count) from public.doc201_hard_copy_missing_by_detachment(pg_temp.today() + 6) where detachment_id in (select pg_temp.did(g) from generate_series(1, 3) g)),
          (select sum(hard_missing) from cnt_a where lane = 'current'), 'C6. the older missing-by-detachment RPC is the current lane of the new one');
select is((select count(*) from public.doc201_hard_copy_counts_by_detachment(pg_temp.today()) where lane not in ('current', 'pending')), 0::bigint, 'C7. only the two lanes exist');

-- ---- R. RLS under real roles -------------------------------------------------------------------------------------------------
-- a pending submission of ANOTHER guard (g3, D2) with a promise: the submissions table is readable by every session, the projection must not be
insert into public.doc201_renewal_submissions (id, employee_id, document_type_id, detachment_id, status, proposed_expiry, file_path, submitted_by)
values (pg_temp.sid(7), pg_temp.eid(3), pg_temp.tb(), pg_temp.did(2), 'pending', '2031-01-01', 'renewals/pgtap-pm-7', pg_temp.uid(1));
select public.doc201_set_submission_promise(pg_temp.sid(7), 'will_submit', pg_temp.today() + 3, 'hr', null, pg_temp.uid(1), pg_temp.uid(1), pg_temp.today());
select pg_temp.sub(8, 1, pg_temp.tb());
select public.doc201_set_submission_promise(pg_temp.sid(8), 'will_submit', pg_temp.today() + 3, 'guard', pg_temp.eid(1), null, pg_temp.uid(1), pg_temp.today());

set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"d0c22700-0000-4000-b000-00000000000a","role":"authenticated"}', true);   -- g1's own account (user 10)
select is((select count(*) from public.doc201_copy_status(current_date, null, null, null, null, 1000, 0) where employee_id <> 'd0c22700-0000-4000-9000-000000000001'),
          0::bigint, 'R1. a guard''s projection holds only their own lanes (current and pending)');
select is((select string_agg(lane, ',' order by lane) from public.doc201_copy_status(current_date, null, null, null, null, 1000, 0) where doc_key = 'pgtap_pm_b'),
          'pending', 'R2. ... including their own pending renewal');
select is((select count(*) from public.doc201_copy_status(current_date, null, array['d0c22700-0000-4000-9000-000000000003']::uuid[], null, null, 1000, 0)),
          0::bigint, 'R3. asking for another guard''s id returns nothing, not "missing"');
select is((select count(*) from public.doc201_copy_status(current_date, null, null, 'promised', null, 1000, 0) where employee_id <> 'd0c22700-0000-4000-9000-000000000001'),
          0::bigint, 'R4. ... and no other guard''s promise through a filter');
select is((select coalesce(sum(promised), 0) from public.doc201_hard_copy_counts_by_detachment(current_date) where detachment_id = 'd0c22700-0000-4000-8000-000000000002'), 0::numeric,
  'R5. the counts RPC shows a guard nothing of another detachment');
select throws_ok($$ select public.doc201_record_hard_copy_promise('d0c22700-0000-4000-9000-000000000001', 'pgtap_pm_a', 'will_submit', current_date, 'guard',
    'd0c22700-0000-4000-9000-000000000001', null, gen_random_uuid(), null, 'd0c22700-0000-4000-b000-00000000000a', current_date) $$, '42501', null,
  'R6. a signed-in guard cannot call the promise writer (no EXECUTE)');
select throws_ok($$ select public.doc201_set_submission_promise('d0c22700-0000-4000-a000-000000000008', null, null, null, null, null, 'd0c22700-0000-4000-b000-00000000000a', current_date) $$,
  '42501', null, 'R7. ... nor the submission-promise writer');
select throws_ok($$ select public.doc201_clear_hard_copy_row(1, 'd0c22700-0000-4000-b000-00000000000a') $$, '42501', null, 'R8. ... nor the undo writer');
select set_config('request.jwt.claims', '{"sub":"d0c22700-0000-4000-b000-00000000000c","role":"authenticated"}', true);   -- g1's linked account (user 12)
select ok((select count(*) from public.doc201_copy_status(current_date, null, null, null, null, 1000, 0) where employee_id = 'd0c22700-0000-4000-9000-000000000001') >= 2
          and (select count(*) from public.doc201_copy_status(current_date, null, null, null, null, 1000, 0) where employee_id <> 'd0c22700-0000-4000-9000-000000000001') = 0,
  'R9. the guard''s linked alternate account sees the same lanes, and only those');
select set_config('request.jwt.claims', '{"sub":"d0c22700-0000-4000-b000-000000000002","role":"authenticated"}', true);   -- a supervisor
-- #2697: the D1 supervisor (user 2) reads only D1's guards; g3 (D2) and g12 (D3) are not theirs
select ok((select count(*) from public.doc201_copy_status(current_date, null, null, null, null, 1000, 0) where lane = 'pending') >= 3
          and (select count(*) from public.doc201_copy_status(current_date, null, null, null, null, 1000, 0) where employee_id in ('d0c22700-0000-4000-9000-000000000003', 'd0c22700-0000-4000-9000-00000000000c')) = 0,
  'R10. a supervisor sees the pending lanes of the guards of their detachment (D1), and none of another detachment''s');
select set_config('request.jwt.claims', '{"sub":"d0c22700-0000-4000-b000-000000000001","role":"authenticated"}', true);   -- admin tier
select ok((select count(*) from public.doc201_copy_status(current_date, null, null, 'promised', null, 1000, 0)) >= 8, 'R11. HR (admin tier) sees every active promise');
-- #2697: the LESC row comes from employees (open to every active user) and the pending lane from the renewal submissions, so the projection must carry
-- the per-guard read rule itself. Give the two out-of-scope guards (g3 on D2, g12 on D3) a licence date and g3 a pending renewal, then ask as a
-- supervisor of D1 (deny: no lane of theirs, not even as "hard copy missing") and as a Security Assistant of D1 (allow: the client's guards).
reset role;
insert into auth.users (id, email, aud, role) values (pg_temp.uid(13), 'pgtap-pm-13@pgtap.invalid', 'authenticated', 'authenticated');
update public.profiles set roles = array['sa'], status = 'active', full_name = 'PM SA D1' where id = pg_temp.uid(13);
insert into public.employees (id, employee_type, status, detachment_id, first_name, last_name, user_id)
  values (pg_temp.eid(201), 'sa', 'on_duty', pg_temp.did(1), 'pgtap', 'sa-1', pg_temp.uid(13));
insert into public.detachment_supervisors (detachment_id, employee_id, position) values (pg_temp.did(1), pg_temp.eid(201), 'Security Assistant');
update public.employees set license_expiry_date = '2031-05-05' where id in (pg_temp.eid(3), pg_temp.eid(12));
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"d0c22700-0000-4000-b000-000000000002","role":"authenticated"}', true);   -- supervisor of D1
select is((select count(*) from public.doc201_copy_status(current_date, null, null, null, null, 1000, 0)
            where employee_id in (pg_temp.eid(3), pg_temp.eid(12))), 0::bigint,
  'R13. a supervisor of D1 gets no LESC or pending lane of a guard of D2 / D3, licence date or not');
select set_config('request.jwt.claims', '{"sub":"d0c22700-0000-4000-b000-00000000000d","role":"authenticated"}', true);   -- SA assigned to D1
select ok((select count(*) from public.doc201_copy_status(current_date, null, null, null, null, 1000, 0) where employee_id = pg_temp.eid(3) and lane = 'current' and doc_key = 'lesc') = 1
          and (select count(*) from public.doc201_copy_status(current_date, null, null, null, null, 1000, 0) where employee_id = pg_temp.eid(3) and lane = 'pending') = 1,
  'R14. a Security Assistant of D1 gets the LESC row and the pending lane of a guard of D2 (same client)');
reset role;
set local role anon;
select throws_ok($$ select * from public.doc201_copy_status(current_date) $$, '42501', null, 'R12. anon cannot call the projection');
reset role;

select * from finish();
rollback;
