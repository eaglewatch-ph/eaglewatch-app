-- Proof for migration 20261207100000 (issue #2064): public.doc201_hard_copy_overview_json(p_today) returns the Overview Hard copies card AND the headline
-- past-due tile from ONE doc201_copy_rows run: {"counts": [...], "past_due_total": n}.
-- Run by `supabase test db`; everything rolls back, synthetic fixtures only (.invalid addresses, fixed UUIDs).
-- The stack may hold other data, so comparisons with the older functions run over the whole stack and the fixture's own values are checked
-- through the fixture's detachments / employees.
--
--   J  shape and grants: jsonb, STABLE SQL SECURITY INVOKER, the sibling's SET options, authenticated + service_role only.
--   C  counts parity: the "counts" array = doc201_hard_copy_counts_by_detachment_json (same elements, same order).
--   T  total parity: past_due_total = doc201_copy_status_count(today, NULL, NULL, 'promise_overdue') - NOT the sum of the counts' overdue column.
--   F  fixtures that make a naive SUM wrong: an overdue promise on a guard with NO detachment and on an EXPIRED document is in the total and
--      not in the counts; a pending-lane overdue promise is in both; a cancelled-lane promise and a promise still ahead are in neither.
--   R  RLS parity UNDER EACH CALLER'S IDENTITY (no new restriction is added): admin, supervisor, a guard, the same guard through a linked
--      account, another guard, a plain sa with nothing to see, and service_role each get from the new function exactly what the two older
--      functions return for them.
begin;
create extension if not exists pgtap with schema extensions;
select plan(34);

create function pg_temp.uid(n int) returns uuid language sql immutable as $$ select ('d0c22b00-0000-4000-b000-' || lpad(to_hex(n), 12, '0'))::uuid $$;
create function pg_temp.eid(n int) returns uuid language sql immutable as $$ select ('d0c22b00-0000-4000-9000-' || lpad(to_hex(n), 12, '0'))::uuid $$;
create function pg_temp.did(n int) returns uuid language sql immutable as $$ select ('d0c22b00-0000-4000-8000-' || lpad(to_hex(n), 12, '0'))::uuid $$;
create function pg_temp.sid(n int) returns uuid language sql immutable as $$ select ('d0c22b00-0000-4000-a000-' || lpad(to_hex(n), 12, '0'))::uuid $$;
create function pg_temp.today() returns date language sql stable as $$ select (now() at time zone 'Asia/Manila')::date $$;
create function pg_temp.asked() returns date language sql stable as $$ select pg_temp.today() + 4 $$;   -- "overdue" is reached by asking at today + 4

-- users: 1 HR admin, 2 supervisor, 3 guard of e1, 4 the same guard through a linked account, 5 guard of e2, 6 plain sa
insert into auth.users (id, email, aud, role)
select pg_temp.uid(n), 'pgtap-ov-' || n || '@pgtap.invalid', 'authenticated', 'authenticated' from generate_series(1, 6) n;
update public.profiles set roles = array['admin'], status = 'active', full_name = 'OV Admin' where id = pg_temp.uid(1);
update public.profiles set roles = array['supervisor'], status = 'active', full_name = 'OV Sup' where id = pg_temp.uid(2);
update public.profiles set roles = array['guard'], status = 'active', full_name = 'OV G1' where id = pg_temp.uid(3);
update public.profiles set roles = array['guard'], status = 'active', full_name = 'OV G1 Alt' where id = pg_temp.uid(4);
update public.profiles set roles = array['guard'], status = 'active', full_name = 'OV G2' where id = pg_temp.uid(5);
update public.profiles set roles = array['sa'], status = 'active', full_name = 'OV SA' where id = pg_temp.uid(6);

insert into public.clients (id, name) values ('d0c22b00-0000-4000-8000-0000000000d1', 'pgTAP OV Client');
insert into public.detachments (id, name, area, city, client_id, start_date)
select pg_temp.did(n), 'pgTAP OV D' || n, 'NCR', 'Pgtap City', 'd0c22b00-0000-4000-8000-0000000000d1', '2025-01-01' from generate_series(1, 2) n;
insert into public.document_types (id, key, label, requires_expiry) values
  ('d0c22b00-0000-4000-8000-00000000a001', 'pgtap_ov_a', 'pgTAP OV A (dated)', true),
  ('d0c22b00-0000-4000-8000-00000000a002', 'pgtap_ov_u', 'pgTAP OV U (never expires)', false);
update public.document_types set chase_hard_copy = true, hr_only = false where key like 'pgtap%';  -- these stand for existing types: chased, open to supervisors
create function pg_temp.ta() returns uuid language sql immutable as $$ select 'd0c22b00-0000-4000-8000-00000000a001'::uuid $$;
create function pg_temp.tu() returns uuid language sql immutable as $$ select 'd0c22b00-0000-4000-8000-00000000a002'::uuid $$;

-- guards: e1 g1 (D1, accounts u3 + linked u4)  e2 (D1, account u5)  e3 NO detachment  e4 (D1) expired by the asked day  e5 (D2) pending renewal
--         e6 (D2) rejected renewal  e7 (D2) promise ahead  e8 (D2) undated, no promise
insert into public.employees (id, employee_type, status, detachment_id, first_name, last_name, user_id)
select pg_temp.eid(n), 'guard', 'on_duty', case when n in (1, 2, 4) then pg_temp.did(1) when n = 3 then null else pg_temp.did(2) end, 'pgtap', 'ov-' || n,
       case n when 1 then pg_temp.uid(3) when 2 then pg_temp.uid(5) end
  from generate_series(1, 8) n;
update public.employees set linked_user_ids = array[pg_temp.uid(4)] where id = pg_temp.eid(1);

create function pg_temp.mk(emp int, typ uuid, expiry date) returns uuid language sql as
  $$ insert into public.employee_document_records (employee_id, document_type_id, issue_date, expiry_date)
     values (pg_temp.eid(emp), typ, '2025-01-01', expiry) returning id $$;
create function pg_temp.gen(emp int, typ uuid) returns uuid language sql as
  $$ select generation from public.employee_document_records where employee_id = pg_temp.eid(emp) and document_type_id = typ $$;
create function pg_temp.sub(n int, emp int, typ uuid, det int) returns uuid language sql as
  $$ insert into public.doc201_renewal_submissions (id, employee_id, document_type_id, detachment_id, status, proposed_expiry, file_path, submitted_by)
     values (pg_temp.sid(n), pg_temp.eid(emp), typ, pg_temp.did(det), 'pending', '2031-01-01', 'renewals/pgtap-ov-' || n, pg_temp.uid(1)) returning id $$;
-- the writer, as HR; plus = days after today
create function pg_temp.pp(emp int, k text, kind text, plus int, role text, pemp uuid, puser uuid, eg uuid, sb uuid) returns void language plpgsql as $$
  declare j jsonb;
  begin
    j := public.doc201_record_hard_copy_promise(pg_temp.eid(emp), k, kind, pg_temp.today() + plus, role, pemp, puser, eg, sb, pg_temp.uid(1), pg_temp.today(), null);
    if j ->> 'status' is distinct from 'ok' then raise exception 'fixture write failed: %', j; end if;
  end $$;

select pg_temp.mk(1, pg_temp.ta(), '2030-01-01');                 -- e1 dated, promise overdue on the asked day
select pg_temp.mk(2, pg_temp.ta(), '2030-01-01');                 -- e2 dated, hard copy missing, no promise
select pg_temp.mk(3, pg_temp.ta(), '2030-01-01');                 -- e3 no detachment, promise overdue on the asked day
select pg_temp.mk(4, pg_temp.ta(), pg_temp.today() + 3);          -- e4 expires the day before the asked day, promise overdue on it
select pg_temp.mk(5, pg_temp.ta(), '2030-01-01');                 -- e5 pending renewal with an overdue promise on the submission
select pg_temp.mk(6, pg_temp.ta(), '2030-01-01');                 -- e6 renewal with a promise that is then rejected (cancelled lane)
select pg_temp.mk(7, pg_temp.ta(), '2030-01-01');                 -- e7 promise still ahead on the asked day
select pg_temp.mk(8, pg_temp.tu(), null);                         -- e8 undated, no promise
select pg_temp.sub(1, 5, pg_temp.ta(), 2);
select pg_temp.sub(2, 6, pg_temp.ta(), 2);
select pg_temp.pp(1, 'pgtap_ov_a', 'will_submit', 2, 'guard', pg_temp.eid(1), null, pg_temp.gen(1, pg_temp.ta()), null);
select pg_temp.pp(3, 'pgtap_ov_a', 'will_submit', 2, 'guard', pg_temp.eid(3), null, pg_temp.gen(3, pg_temp.ta()), null);
select pg_temp.pp(4, 'pgtap_ov_a', 'will_submit', 2, 'guard', pg_temp.eid(4), null, pg_temp.gen(4, pg_temp.ta()), null);
select pg_temp.pp(5, 'pgtap_ov_a', 'will_submit', 2, 'guard', pg_temp.eid(5), null, null, pg_temp.sid(1));
select pg_temp.pp(6, 'pgtap_ov_a', 'will_submit', 2, 'guard', pg_temp.eid(6), null, null, pg_temp.sid(2));
update public.doc201_renewal_submissions set status = 'rejected' where id = pg_temp.sid(2);
select pg_temp.pp(7, 'pgtap_ov_a', 'will_submit', 6, 'guard', pg_temp.eid(7), null, pg_temp.gen(7, pg_temp.ta()), null);

-- one caller's view of both, as text 'counts_equal|total_equal|total|number_of_count_rows|total_minus_sum_of_overdue' kept in a setting (a session role cannot
-- write temp tables). A plain SQL function called from a top-level statement, NOT plpgsql: a plpgsql body keeps its plans for the session, and one first run
-- by the privileged connection would answer the later authenticated callers from that plan.
create function pg_temp.probe_text() returns text language sql stable as $$
  select concat_ws('|',
    (x.j -> 'counts' = public.doc201_hard_copy_counts_by_detachment_json(pg_temp.asked()))::text,
    ((x.j ->> 'past_due_total')::bigint = public.doc201_copy_status_count(pg_temp.asked(), null, null, 'promise_overdue'))::text,
    x.j ->> 'past_due_total',
    jsonb_array_length(x.j -> 'counts')::text,
    ((x.j ->> 'past_due_total')::bigint - coalesce((select sum((e ->> 'overdue')::bigint) from jsonb_array_elements(x.j -> 'counts') e), 0))::text)
    from (select public.doc201_hard_copy_overview_json(pg_temp.asked()) as j) x $$;
create function pg_temp.pr(p_label text, p_idx int) returns text language sql stable as $$ select split_part(current_setting('pgtap.' || p_label), '|', p_idx) $$;

-- ---- J. shape and grants -------------------------------------------------------------------------------------------------------
select is(pg_get_function_result('public.doc201_hard_copy_overview_json(date)'::regprocedure), 'jsonb', 'J1. the function returns jsonb');
select ok((select p.provolatile = 's' and not p.prosecdef and p.prolang = (select oid from pg_language where lanname = 'sql')
             from pg_proc p where p.oid = 'public.doc201_hard_copy_overview_json(date)'::regprocedure),
          'J2. it is a STABLE SQL SECURITY INVOKER function (RLS applies to the caller)');
select is((select proconfig from pg_proc where oid = 'public.doc201_hard_copy_overview_json(date)'::regprocedure),
          (select proconfig from pg_proc where oid = 'public.doc201_hard_copy_counts_by_detachment_json(date)'::regprocedure),
          'J3. it carries the same SET options as its sibling (h33)');
select ok(has_function_privilege('authenticated', 'public.doc201_hard_copy_overview_json(date)', 'EXECUTE')
          and has_function_privilege('service_role', 'public.doc201_hard_copy_overview_json(date)', 'EXECUTE')
          and not has_function_privilege('anon', 'public.doc201_hard_copy_overview_json(date)', 'EXECUTE')
          and not exists (select 1 from pg_proc p, aclexplode(p.proacl) a where p.oid = 'public.doc201_hard_copy_overview_json(date)'::regprocedure and a.grantee = 0),
          'J4. execute: authenticated and service_role yes, anon and PUBLIC no (same as the sibling)');
select is((select jsonb_typeof(public.doc201_hard_copy_overview_json(pg_temp.asked()))), 'object', 'J5. the answer is one json object');
select is((select array_agg(k order by k) from jsonb_object_keys(public.doc201_hard_copy_overview_json(pg_temp.asked())) k), array['counts', 'past_due_total'], 'J6. ... with exactly the keys counts and past_due_total');
select is((select jsonb_typeof(public.doc201_hard_copy_overview_json(pg_temp.asked()) -> 'counts')), 'array', 'J7. counts is an array');
select is((select jsonb_typeof(public.doc201_hard_copy_overview_json(pg_temp.asked()) -> 'past_due_total')), 'number', 'J8. past_due_total is a number');
select is((select array_agg(k order by k) from jsonb_object_keys((public.doc201_hard_copy_overview_json(pg_temp.asked()) -> 'counts') -> 0) k),
          array['detachment_id', 'doc_key', 'hard_missing', 'lane', 'overdue', 'promised', 'with_supervisor'],
          'J9. each counts element has the seven named keys of the sibling (the aggregate columns are aliased, not collapsed into "count")');

-- ---- C / T / F. the privileged connection (every row visible) ----------------------------------------------------------------------------
select set_config('pgtap.owner', pg_temp.probe_text(), true);
select is(pg_temp.pr('owner', 1), 'true', 'C1. counts = doc201_hard_copy_counts_by_detachment_json (same elements, same order)');
select is((select count(*) from (
             (select e from jsonb_array_elements(public.doc201_hard_copy_overview_json(pg_temp.asked()) -> 'counts') e
              except select e from jsonb_array_elements(public.doc201_hard_copy_counts_by_detachment_json(pg_temp.asked())) e)
             union all
             (select e from jsonb_array_elements(public.doc201_hard_copy_counts_by_detachment_json(pg_temp.asked())) e
              except select e from jsonb_array_elements(public.doc201_hard_copy_overview_json(pg_temp.asked()) -> 'counts') e)) x),
          0::bigint, 'C2. ... EXCEPT both ways is empty');
select cmp_ok(pg_temp.pr('owner', 4)::int, '>=', 4, 'C3. non-vacuous: the fixture alone contributes at least 4 groups');
select is(pg_temp.pr('owner', 2), 'true', 'T1. past_due_total = doc201_copy_status_count(today, NULL, NULL, ''promise_overdue'')');
select is((select count(*) from public.doc201_copy_rows(pg_temp.asked()) r
            where r.employee_id = any (array[pg_temp.eid(1), pg_temp.eid(3), pg_temp.eid(4), pg_temp.eid(5)])
              and public.doc201_copy_filter_match('promise_overdue', r.lane, r.soft_state, r.hard_receipt_id, r.possession, r.deadline)), 4::bigint,
          'F1. fixture check: e1, e3, e4 and e5 each carry one overdue promise on the asked day');
select is((select count(*) from public.doc201_copy_rows(pg_temp.asked()) r
            where r.employee_id = any (array[pg_temp.eid(2), pg_temp.eid(6), pg_temp.eid(7), pg_temp.eid(8)])
              and public.doc201_copy_filter_match('promise_overdue', r.lane, r.soft_state, r.hard_receipt_id, r.possession, r.deadline)), 0::bigint,
          'F2. ... and e2 (no promise), e6 (rejected = cancelled lane), e7 (promise still ahead) and e8 (none) carry none');
select cmp_ok(pg_temp.pr('owner', 3)::bigint, '>=', 4::bigint, 'F3. the total counts all four overdue fixture promises');
select cmp_ok(pg_temp.pr('owner', 5)::bigint, '>=', 2::bigint,
          'F4. total is NOT the sum of the counts'' overdue column: the no-detachment guard (e3) and the expired document (e4) are in the total only');
select is((select coalesce(sum((e ->> 'overdue')::bigint), 0)::bigint from jsonb_array_elements(public.doc201_hard_copy_overview_json(pg_temp.asked()) -> 'counts') e
            where e ->> 'detachment_id' = pg_temp.did(1)::text), 1::bigint, 'F5. D1 overdue in the counts = 1 (e1; the expired e4 is excluded)');
select is((select coalesce(sum((e ->> 'overdue')::bigint), 0)::bigint from jsonb_array_elements(public.doc201_hard_copy_overview_json(pg_temp.asked()) -> 'counts') e
            where e ->> 'detachment_id' = pg_temp.did(2)::text), 1::bigint, 'F6. D2 overdue in the counts = 1 (the pending-lane promise of e5; not e6 cancelled, not e7 ahead)');
select is((select coalesce(sum((e ->> 'overdue')::bigint), 0)::bigint from jsonb_array_elements(public.doc201_hard_copy_overview_json(pg_temp.asked()) -> 'counts') e
            where e ->> 'detachment_id' = pg_temp.did(2)::text and e ->> 'lane' = 'pending'), 1::bigint, 'F7. ... and it is in the pending lane');
select is((select count(*) from jsonb_array_elements(public.doc201_hard_copy_overview_json(pg_temp.asked()) -> 'counts') e where e ->> 'detachment_id' is null), 0::bigint,
          'F8. no counts element has a NULL detachment');

-- ---- R. RLS parity under each caller's identity ------------------------------------------------------------------------------------------
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"d0c22b00-0000-4000-b000-000000000001","role":"authenticated"}', true);
select set_config('pgtap.admin', pg_temp.probe_text(), true);
select set_config('request.jwt.claims', '{"sub":"d0c22b00-0000-4000-b000-000000000002","role":"authenticated"}', true);
select set_config('pgtap.sup', pg_temp.probe_text(), true);
select set_config('request.jwt.claims', '{"sub":"d0c22b00-0000-4000-b000-000000000003","role":"authenticated"}', true);
select set_config('pgtap.g1', pg_temp.probe_text(), true);
select set_config('request.jwt.claims', '{"sub":"d0c22b00-0000-4000-b000-000000000004","role":"authenticated"}', true);
select set_config('pgtap.g1alt', pg_temp.probe_text(), true);
select set_config('request.jwt.claims', '{"sub":"d0c22b00-0000-4000-b000-000000000005","role":"authenticated"}', true);
select set_config('pgtap.g2', pg_temp.probe_text(), true);
select set_config('request.jwt.claims', '{"sub":"d0c22b00-0000-4000-b000-000000000006","role":"authenticated"}', true);
select set_config('pgtap.sa', pg_temp.probe_text(), true);
select set_config('pgtap.sa_json', public.doc201_hard_copy_overview_json(pg_temp.asked())::text, true);
reset role;
set local role service_role;
select set_config('pgtap.svc', pg_temp.probe_text(), true);
reset role;

select is(pg_temp.pr('admin', 1) || '/' || pg_temp.pr('admin', 2), 'true/true', 'R1. an admin-tier user: counts and total equal the two older functions');
select is(pg_temp.pr('admin', 3), pg_temp.pr('owner', 3), 'R2. ... and sees every overdue promise, as the privileged connection does');
select is(pg_temp.pr('sup', 1) || '/' || pg_temp.pr('sup', 2), 'true/true', 'R3. a supervisor: parity under their own RLS');
select is(pg_temp.pr('g1', 1) || '/' || pg_temp.pr('g1', 2), 'true/true', 'R4. a guard with an own overdue promise: parity under their own RLS');
select is(pg_temp.pr('g1alt', 1) || '/' || pg_temp.pr('g1alt', 2), 'true/true', 'R5. the same guard through a linked account: parity');
select is(pg_temp.pr('g1alt', 3) || '/' || pg_temp.pr('g1alt', 4), pg_temp.pr('g1', 3) || '/' || pg_temp.pr('g1', 4), 'R6. ... and the linked account sees exactly what the guard''s own account sees');
select is(pg_temp.pr('g2', 1) || '/' || pg_temp.pr('g2', 2), 'true/true', 'R7. another guard: parity under their own RLS');
select is(pg_temp.pr('g2', 3), '0', 'R8. ... and e1''s / e3''s / e4''s / e5''s overdue promises stay out of that guard''s total');
select is(pg_temp.pr('sa', 1) || '/' || pg_temp.pr('sa', 2), 'true/true', 'R9. a plain sa with nothing to see: parity');
select is(current_setting('pgtap.sa_json')::jsonb, '{"counts": [], "past_due_total": 0}'::jsonb, 'R10. ... and the answer is the empty shape, never an error or a null');
select is(pg_temp.pr('svc', 1) || '/' || pg_temp.pr('svc', 2), 'true/true', 'R11. service_role: parity');
select is(pg_temp.pr('svc', 3) || '/' || pg_temp.pr('svc', 4), pg_temp.pr('owner', 3) || '/' || pg_temp.pr('owner', 4), 'R12. ... and sees exactly what the privileged connection sees');
set local role anon;
select throws_ok($$ select public.doc201_hard_copy_overview_json(current_date) $$, '42501', null, 'R13. anon cannot execute it');
reset role;

select * from finish();
rollback;
