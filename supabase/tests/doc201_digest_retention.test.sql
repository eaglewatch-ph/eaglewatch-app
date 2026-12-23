-- Proof for migration 20261109150000 section 7 (digest + retention): the weekly HR digest of overdue hard-copy promises and the
-- past-retention scan list. Run by `supabase test db`; everything rolls back, synthetic fixtures only (.invalid addresses, fixed UUIDs).
--
-- The digest claim reads the projection (doc201_copy_rows) for a day it is GIVEN, so every date here is a fixed calendar date, never the
-- clock: T = Monday 2026-11-09 (ISO week 2026-W46); promises are inserted straight into the insert-only ledger as the privileged connection.
--
-- CONCURRENCY. pgTAP runs in one session, so two simultaneous claims cannot be raced here. In-session this proves that the second claim of a
-- week finds the first one's row (already_sent) and that a released claim can be taken again. The cross-session half (session 2 blocks on the
-- unique key until session 1 commits, then gets already_sent; a rolled-back session 1 lets session 2 take the claim; different ISO weeks do
-- not block each other) is raced with two real psql sessions by scripts/test_doc201_digest_race.sh (committed fixtures, local stack only).
--
-- Under test:
--   S  structure: RLS on, no session grant, registry seed (admin source, optional-kinds list untouched), SECURITY DEFINER with a pinned
--      search_path, EXECUTE service_role only.
--   D  digest claim: Monday only, nothing overdue -> no claim, the numbers equal the projection (guard-held + with-supervisor overdue, both
--      lanes; receipt / not-yet-due / expired / no-detachment excluded), top detachments order, claim once per ISO week, ISO year edge,
--      token-fenced release, closed to sessions.
--   R  retention: the N-year boundary on the PHT calendar day, purged / pending-purge / live path / pending-submission path excluded,
--      oldest first with total_count, limit / offset, argument validation, closed to sessions.
begin;
create extension if not exists pgtap with schema extensions;
select plan(71);

create function pg_temp.uid(n int) returns uuid language sql immutable as $$ select ('d0c22710-0000-4000-b000-' || lpad(to_hex(n), 12, '0'))::uuid $$;
create function pg_temp.eid(n int) returns uuid language sql immutable as $$ select ('d0c22710-0000-4000-9000-' || lpad(to_hex(n), 12, '0'))::uuid $$;
create function pg_temp.did(n int) returns uuid language sql immutable as $$ select ('d0c22710-0000-4000-8000-' || lpad(to_hex(n), 12, '0'))::uuid $$;
create function pg_temp.sid(n int) returns uuid language sql immutable as $$ select ('d0c22710-0000-4000-a000-' || lpad(to_hex(n), 12, '0'))::uuid $$;
create function pg_temp.t(plus int default 0) returns date language sql immutable as $$ select date '2026-11-09' + plus $$;

insert into auth.users (id, email, aud, role) select pg_temp.uid(n), 'pgtap-dr-' || n || '@pgtap.invalid', 'authenticated', 'authenticated' from generate_series(1, 3) n;
update public.profiles set roles = array['admin'], status = 'active', full_name = 'DR HR', admin_classifications = array['hr'] where id = pg_temp.uid(1);
update public.profiles set roles = array['supervisor'], status = 'active', full_name = 'DR Sup' where id = pg_temp.uid(2);
update public.profiles set roles = array['guard'], status = 'active', full_name = 'DR Guard' where id = pg_temp.uid(3);

insert into public.clients (id, name) values ('d0c22710-0000-4000-8000-0000000000d1', 'pgTAP DR Client');
insert into public.detachments (id, name, area, city, client_id, start_date)
select pg_temp.did(n), 'pgTAP DR D' || n, 'NCR', 'Pgtap City', 'd0c22710-0000-4000-8000-0000000000d1', '2025-01-01' from generate_series(1, 2) n;
insert into public.document_types (id, key, label, requires_expiry) values
  ('d0c22710-0000-4000-8000-00000000a001', 'pgtap_dr_a', 'pgTAP DR A', true),
  ('d0c22710-0000-4000-8000-00000000a002', 'pgtap_dr_b', 'pgTAP DR B', true);
update public.document_types set chase_hard_copy = true, hr_only = false where key like 'pgtap%';  -- these stand for existing types: chased, open to supervisors

-- guards: 1..3 on D1, 4..5 on D2, 6 expired document on D1, 7 no detachment, 8 receipt on D1, 9 not yet due on D1, 10 pending lane on D2
insert into public.employees (id, employee_type, status, detachment_id, first_name, last_name)
select pg_temp.eid(n), 'guard', 'on_duty', case when n in (4, 5, 10) then pg_temp.did(2) when n = 7 then null else pg_temp.did(1) end, 'pgtap', 'dr-' || n
  from generate_series(1, 10) n;

-- made_at: five days before the promised day (the ledger needs 0..30 days between them), noon PHT
create function pg_temp.made(plus int) returns timestamptz language sql immutable as $$ select (pg_temp.t(plus - 5)::timestamp + interval '12 hours') at time zone 'Asia/Manila' $$;
create function pg_temp.mk(emp int, typ text, expiry date) returns uuid language sql as
  $$ insert into public.employee_document_records (employee_id, document_type_id, issue_date, expiry_date)
     values (pg_temp.eid(emp), (select id from public.document_types where key = typ), '2025-01-01', expiry) returning id $$;
select pg_temp.mk(n, 'pgtap_dr_a', case when n = 6 then date '2026-06-01' else date '2030-01-01' end) from generate_series(1, 10) n;

-- a promise straight into the ledger: promised_by = T + plus; collected = a supervisor holds the original
create function pg_temp.prom(emp int, plus int, kind text default 'will_submit') returns uuid language plpgsql as $$
declare v_pid uuid := gen_random_uuid();
begin
  insert into public.doc201_hard_copy_receipts (employee_id, document_type_id, doc_key, for_generation, action, promise_id, promise_kind, promised_by,
      made_at, collected_on, promiser_role, promiser_employee_id, promiser_user_id, recorded_by)
  select pg_temp.eid(emp), dt.id, dt.key, r.generation, 'promised', v_pid, kind, pg_temp.t(plus), pg_temp.made(plus), case when kind = 'collected' then pg_temp.t(-30) end,
         case when kind = 'collected' then 'supervisor' else 'guard' end, case when kind = 'collected' then null else pg_temp.eid(emp) end,
         case when kind = 'collected' then pg_temp.uid(2) end, pg_temp.uid(1)
    from public.document_types dt
    join public.employee_document_records r on r.document_type_id = dt.id and r.employee_id = pg_temp.eid(emp)
   where dt.key = 'pgtap_dr_a';
  return v_pid;
end $$;

select pg_temp.prom(1, -10);               -- D1 guard-held, 10 days overdue
select pg_temp.prom(2, -3);                -- D1 guard-held, 3 days overdue
select pg_temp.prom(3, -20, 'collected');  -- D1 with a supervisor, 20 days overdue
select pg_temp.prom(4, -1);                -- D2 1 day overdue
select pg_temp.prom(5, 2);                 -- D2 due in two days: not overdue
select pg_temp.prom(6, -15);               -- D1, document EXPIRED: not counted (the counts RPC's rule)
select pg_temp.prom(7, -15);               -- no detachment: not counted
select pg_temp.prom(8, -15);               -- receipt below: wins
insert into public.doc201_hard_copy_receipts (employee_id, document_type_id, doc_key, for_generation, action, received_on, recorded_by)
select pg_temp.eid(8), dt.id, dt.key, r.generation, 'received', pg_temp.t(-1), pg_temp.uid(1)
  from public.document_types dt join public.employee_document_records r on r.document_type_id = dt.id and r.employee_id = pg_temp.eid(8)
 where dt.key = 'pgtap_dr_a';
select pg_temp.prom(9, 0);                 -- due today: not overdue
-- pending lane (D2): a renewal submission with the guard's promise on it, 5 days overdue
insert into public.doc201_renewal_submissions (id, employee_id, document_type_id, detachment_id, status, proposed_expiry, file_path, submitted_by,
    hard_copy_promise_id, hard_copy_promised_by, hard_copy_promise_made_at, hard_copy_promise_kind, hard_copy_promiser_role,
    hard_copy_promiser_employee_id, hard_copy_promise_recorded_by)
select pg_temp.sid(1), pg_temp.eid(10), dt.id, pg_temp.did(2), 'pending', '2031-01-01', 'renewals/pgtap-dr-1', pg_temp.uid(1),
       gen_random_uuid(), pg_temp.t(-5), pg_temp.made(-5), 'will_submit', 'guard', pg_temp.eid(10), pg_temp.uid(1)
  from public.document_types dt where dt.key = 'pgtap_dr_a';

-- ---- S. structure -----------------------------------------------------------------------------------------------------
select is((select relrowsecurity from pg_class where oid = 'public.doc201_digest_claims'::regclass), true, 'S1. the claims table has RLS on');
select is((select count(*) from pg_policies where schemaname = 'public' and tablename = 'doc201_digest_claims'), 0::bigint, 'S2. ... and no policy');
select is((select count(*) from information_schema.role_table_grants where table_schema = 'public' and table_name = 'doc201_digest_claims'
            and grantee in ('anon', 'authenticated', 'PUBLIC')), 0::bigint, 'S3. no session role holds a table grant');
select is((select string_agg(privilege_type, ',' order by privilege_type) from information_schema.role_table_grants
            where table_schema = 'public' and table_name = 'doc201_digest_claims' and grantee = 'service_role'), 'DELETE,INSERT,SELECT', 'S4. service_role may read, insert and delete claims only');
select is((select count(*) from pg_proc p where p.pronamespace = 'public'::regnamespace
            and p.proname in ('doc201_overdue_digest_claim', 'doc201_overdue_digest_release', 'doc201_scan_retention_candidates')
            and p.prosecdef and exists (select 1 from unnest(p.proconfig) c where c like 'search_path=%')), 3::bigint, 'S5. all three RPCs are SECURITY DEFINER with a pinned search_path');
select is((select count(*) from information_schema.routine_privileges where routine_schema = 'public'
            and routine_name in ('doc201_overdue_digest_claim', 'doc201_overdue_digest_release', 'doc201_scan_retention_candidates')
            and grantee in ('anon', 'authenticated', 'PUBLIC')), 0::bigint, 'S6. no session role may execute them');
select is((select count(*) from information_schema.routine_privileges where routine_schema = 'public'
            and routine_name in ('doc201_overdue_digest_claim', 'doc201_overdue_digest_release', 'doc201_scan_retention_candidates')
            and grantee = 'service_role'), 3::bigint, 'S7. service_role may');
select is((select row(source, enabled, mandatory, route_via_registry, channels, severity, topic)::text from public.notification_registry
            where key = 'doc201.overdue_promises_digest'),
          '(admin,t,f,t,"{in_app,email}",medium,Deployment)', 'S8. the registry row: admin source, enabled, optional, routed, in-app + email');
select ok((select audience @> '[{"t":"owner"}]'::jsonb and audience @> '[{"t":"class_admin","c":"hr"}]'::jsonb and audience @> '[{"t":"class_admin","c":"deployment"}]'::jsonb
            from public.notification_registry where key = 'doc201.overdue_promises_digest'), 'S9. the audience covers owner, HR and Deployment admins');
select ok(not ('doc201.overdue_promises_digest' = any (public.optional_notification_kinds())), 'S10. an admin kind: not in the personal optional-kinds list');

-- ---- D. digest claim --------------------------------------------------------------------------------------------------
select is(public.doc201_overdue_digest_claim(pg_temp.t(1)) ->> 'status', 'not_monday', 'D1. a Tuesday: not_monday');
select is(public.doc201_overdue_digest_claim(pg_temp.t(-1)) ->> 'status', 'not_monday', 'D2. a Sunday: not_monday');
select throws_ok($$ select public.doc201_overdue_digest_claim(null) $$, '22023', null, 'D3. a null day is refused');
select is((select count(*) from public.doc201_digest_claims), 0::bigint, 'D4. no claim was taken by those');
select is(public.doc201_overdue_digest_claim(date '2026-10-05') ->> 'status', 'nothing', 'D5. a Monday when nothing is overdue: nothing');
select is((select count(*) from public.doc201_digest_claims), 0::bigint, 'D6. ... and nothing is claimed (a later run that week may still send)');

create temp table dr_first on commit drop as select public.doc201_overdue_digest_claim(pg_temp.t()) as j;
select is((select j ->> 'status' from dr_first), 'claimed', 'D7. the Monday run claims');
select is((select j ->> 'week' from dr_first), '2026-W46', 'D8. ... the ISO week');
select is((select j -> 'totals' from dr_first),
          '{"overdue": 5, "guards": 5, "pending_lane": 1, "current_lane": 4, "detachments": 2, "worst_overdue_days": 20, "with_supervisor_overdue": 1}'::jsonb,
          'D9. the totals equal the projection (receipt, not-yet-due, due-today, expired, no-detachment excluded; both lanes; with-supervisor counted)');
select is((select jsonb_array_length(j -> 'top') from dr_first), 2, 'D10. two detachments carry something');
select is((select j -> 'top' -> 0 from dr_first),
          jsonb_build_object('detachment_id', pg_temp.did(1), 'name', 'pgTAP DR D1', 'overdue', 3, 'with_supervisor_overdue', 1, 'worst_overdue_days', 20),
          'D11. the top detachment first: D1 with 3 overdue, 1 with a supervisor, worst 20 days');
select is((select j -> 'top' -> 1 from dr_first),
          jsonb_build_object('detachment_id', pg_temp.did(2), 'name', 'pgTAP DR D2', 'overdue', 2, 'with_supervisor_overdue', 0, 'worst_overdue_days', 5),
          'D12. ... then D2: its pending-lane promise counts, worst 5 days');
select is((select count(*) from public.doc201_digest_claims where kind = 'overdue_digest' and window_key = '2026-W46'), 1::bigint, 'D13. one claim row');
select is((select claim_token from public.doc201_digest_claims where window_key = '2026-W46'), (select (j ->> 'claim_token')::uuid from dr_first), 'D14. ... holding the token the run got');
select is((select jsonb_typeof(j -> 'top' -> 0 -> 'name') from dr_first), 'string', 'D15. only detachment names travel: no guard name or employee id anywhere in the result');
select ok((select j::text !~ 'pgtap|dr-|employee' from dr_first) , 'D16. ... checked on the serialised result');

select is(public.doc201_overdue_digest_claim(pg_temp.t()) ->> 'status', 'already_sent', 'D17. a second run in the same week: already_sent');
select is(public.doc201_overdue_digest_claim(pg_temp.t()) -> 'claim_token', null, 'D18. ... and it gets no token and no numbers');
select is((select count(*) from public.doc201_digest_claims), 1::bigint, 'D19. still one claim');

select is(public.doc201_overdue_digest_release('2026-W46', gen_random_uuid()), false, 'D20. a release with the wrong token releases nothing');
select is(public.doc201_overdue_digest_release('2026-W45', (select (j ->> 'claim_token')::uuid from dr_first)), false, 'D21. ... nor for another week');
select is((select count(*) from public.doc201_digest_claims), 1::bigint, 'D22. the claim is still held');
select is(public.doc201_overdue_digest_release('2026-W46', (select (j ->> 'claim_token')::uuid from dr_first)), true, 'D23. the holder releases it');
select is(public.doc201_overdue_digest_claim(pg_temp.t()) ->> 'status', 'claimed', 'D24. after a release the week can be claimed again');
select isnt((select claim_token from public.doc201_digest_claims where window_key = '2026-W46'), (select (j ->> 'claim_token')::uuid from dr_first), 'D25. ... with a fresh token');

select is(public.doc201_overdue_digest_claim(date '2026-12-28') ->> 'week', '2026-W53', 'D26. the ISO week of 2026-12-28 is 2026-W53');
select is(public.doc201_overdue_digest_claim(date '2027-01-04') ->> 'week', '2027-W01', 'D27. 2027-01-04 is 2027-W01 (ISO year, not the calendar year)');
select is((select count(*) from public.doc201_digest_claims), 3::bigint, 'D28. three different weeks, three claims');

set local role authenticated;
select set_config('request.jwt.claims', json_build_object('sub', pg_temp.uid(1), 'role', 'authenticated')::text, true);
select throws_ok($$ select public.doc201_overdue_digest_claim(date '2026-11-09') $$, '42501', null, 'D29. even an HR admin session cannot claim');
select throws_ok($$ select public.doc201_overdue_digest_release('2026-W46', gen_random_uuid()) $$, '42501', null, 'D30. ... nor release');
select throws_ok($$ select count(*) from public.doc201_digest_claims $$, '42501', null, 'D31. ... nor read the claims');
select throws_ok($$ delete from public.doc201_digest_claims $$, '42501', null, 'D32. ... nor delete one');
reset role;
set local role anon;
select throws_ok($$ select public.doc201_overdue_digest_claim(date '2026-11-09') $$, '42501', null, 'D33. anon cannot claim');
reset role;
set local role service_role;
select is(public.doc201_overdue_digest_claim(date '2026-11-09') ->> 'status', 'already_sent', 'D34. the service role can');
reset role;

-- ---- R. retention -----------------------------------------------------------------------------------------------------
-- h rows: a = id by label. Today for the policy is T = 2026-11-09, N = 5, so the cut-off day is 2021-11-09 (PHT calendar day).
create function pg_temp.h(lbl text, sup timestamptz, emp int default 1, typ text default 'pgtap_dr_a', purge text default null) returns bigint language plpgsql as $$
declare v_id bigint;
begin
  insert into public.doc201_scan_history (employee_id, document_type_id, doc_key, for_expiry, file_path, file_name, file_size, superseded_at, reason,
      purge_state, purge_reason, purge_requested_at, purged_at)
  select pg_temp.eid(emp), dt.id, dt.key, date '2020-12-31', 'pgtap-dr/' || lbl, 'f.pdf', 2048, sup, 'replaced',
         purge, case when purge is not null then 'manual' end, case when purge is not null then now() end, case when purge = 'purged' then now() end
    from public.document_types dt where dt.key = typ
  returning id into v_id;
  return v_id;
end $$;

select pg_temp.h('old-a', timestamptz '2021-11-08 12:00+08');            -- 5y + 1d in PHT: past
select pg_temp.h('exact', timestamptz '2021-11-09 00:00+08');            -- exactly 5y in PHT: NOT yet past
select pg_temp.h('pht-edge-in', timestamptz '2021-11-08 16:30+00');      -- 2021-11-09 00:30 PHT (UTC date is Nov 8): NOT past
select pg_temp.h('pht-edge-out', timestamptz '2021-11-07 16:30+00');     -- 2021-11-08 00:30 PHT (UTC date is Nov 7): past
select pg_temp.h('recent', timestamptz '2025-01-01 00:00+08');
select pg_temp.h('purged', timestamptz '2019-01-01 00:00+08', 2, 'pgtap_dr_a', 'purged');
select pg_temp.h('pending-purge', timestamptz '2019-01-02 00:00+08', 2, 'pgtap_dr_a', 'pending');
select pg_temp.h('live', timestamptz '2019-01-03 00:00+08', 2);
select pg_temp.h('sub-live', timestamptz '2019-01-04 00:00+08', 2);
select pg_temp.h('sub-rejected', timestamptz '2019-01-05 00:00+08', 2);
select pg_temp.h('very-old', timestamptz '2015-06-30 10:00+08', 3);
select pg_temp.h('orphan', timestamptz '2016-01-01 00:00+08', 3);
-- a history row of a deleted employee (no FK): still listed, with no name
insert into public.doc201_scan_history (employee_id, document_type_id, doc_key, file_path, superseded_at, reason)
select '00000000-0000-4000-8000-0000000d0d0d', dt.id, dt.key, 'pgtap-dr/gone-employee', timestamptz '2014-01-01 00:00+08', 'record_deleted'
  from public.document_types dt where dt.key = 'pgtap_dr_a';
-- a live path: a record's current file; a pending renewal's file; a rejected submission's file is NOT live
update public.employee_document_records set file_path = 'pgtap-dr/live' where employee_id = pg_temp.eid(2) and document_type_id = (select id from public.document_types where key = 'pgtap_dr_a');
insert into public.doc201_renewal_submissions (id, employee_id, document_type_id, detachment_id, status, proposed_expiry, file_path, submitted_by)
select pg_temp.sid(n), pg_temp.eid(2), dt.id, pg_temp.did(1), st, '2031-01-01', fp, pg_temp.uid(1)
  from public.document_types dt, (values (2, 'pending', 'pgtap-dr/sub-live'), (3, 'rejected', 'pgtap-dr/sub-rejected')) v(n, st, fp)
 where dt.key = 'pgtap_dr_b';

create function pg_temp.cand(p_years int default 5, p_limit int default 200, p_off int default 0) returns table (label text, total bigint) language sql as
  $$ select regexp_replace(h.file_path, '^pgtap-dr/', ''), c.total_count
       from public.doc201_scan_retention_candidates(pg_temp.t(), p_years, p_limit, p_off) c join public.doc201_scan_history h on h.id = c.history_id
      where h.file_path like 'pgtap-dr/%' order by c.superseded_at, c.history_id $$;

select is((select array_agg(label) from pg_temp.cand()), array['gone-employee', 'very-old', 'orphan', 'sub-rejected', 'pht-edge-out', 'old-a'],
          'R1. past retention: the old ones, oldest first');
select is((select count(*) from pg_temp.cand() where label = 'exact'), 0::bigint, 'R2. replaced exactly N years ago (PHT day) is not yet past');
select is((select count(*) from pg_temp.cand() where label = 'pht-edge-in'), 0::bigint, 'R3. 00:30 PHT on the boundary day (UTC says the day before) is not past: PHT arithmetic');
select is((select count(*) from pg_temp.cand() where label = 'pht-edge-out'), 1::bigint, 'R4. 00:30 PHT the day before the boundary is past');
select is((select count(*) from pg_temp.cand() where label in ('purged', 'pending-purge')), 0::bigint, 'R5. purged and mid-purge rows are never listed');
select is((select count(*) from pg_temp.cand() where label in ('live', 'sub-live')), 0::bigint, 'R6. a path a record or a pending renewal still uses is never listed');
select is((select count(*) from pg_temp.cand() where label = 'sub-rejected'), 1::bigint, 'R7. a rejected submission''s path is not live');
select is((select count(*) from pg_temp.cand() where label = 'recent'), 0::bigint, 'R8. a recent scan is never listed');
select is((select max(total) from pg_temp.cand()), (select count(*) from public.doc201_scan_retention_candidates(pg_temp.t(), 5, 1000, 0)), 'R9. total_count is the full count');
select is((select array_agg(label) from pg_temp.cand(5, 2, 0)), array['gone-employee', 'very-old'], 'R10. limit');
select is((select array_agg(label) from pg_temp.cand(5, 2, 2)), array['orphan', 'sub-rejected'], 'R11. offset');
select is((select array_agg(label) from pg_temp.cand(8)), array['gone-employee', 'very-old', 'orphan'], 'R12. a longer policy lists fewer');
select cmp_ok((select count(*) from pg_temp.cand(1)), '>', (select count(*) from pg_temp.cand(5)), 'R13. a shorter policy lists more');
select is((select guard_name from public.doc201_scan_retention_candidates(pg_temp.t(), 5) c join public.doc201_scan_history h on h.id = c.history_id where h.file_path = 'pgtap-dr/old-a'),
          'dr-1, pgtap', 'R14. the guard name');
select is((select doc_label from public.doc201_scan_retention_candidates(pg_temp.t(), 5) c join public.doc201_scan_history h on h.id = c.history_id where h.file_path = 'pgtap-dr/old-a'),
          'pgTAP DR A', 'R15. the document label');
select is((select guard_name from public.doc201_scan_retention_candidates(pg_temp.t(), 5) c join public.doc201_scan_history h on h.id = c.history_id where h.file_path = 'pgtap-dr/gone-employee'),
          null, 'R16. a deleted employee''s row is listed with no name');
select throws_ok($$ select * from public.doc201_scan_retention_candidates(date '2026-11-09', 0) $$, '22023', null, 'R17. zero years is refused');
select throws_ok($$ select * from public.doc201_scan_retention_candidates(null, 5) $$, '22023', null, 'R18. a null day is refused');
select throws_ok($$ select * from public.doc201_scan_retention_candidates(date '2026-11-09', 5, 0) $$, '22023', null, 'R19. limit 0 is refused');
select throws_ok($$ select * from public.doc201_scan_retention_candidates(date '2026-11-09', 5, 10, -1) $$, '22023', null, 'R20. a negative offset is refused');
-- the list is read-only: nothing changed
select is((select count(*) from public.doc201_scan_history where purge_state is null and file_path like 'pgtap-dr/%'), 11::bigint, 'R21. listing purged nothing');

-- after a purge the row leaves the list
select is(public.doc201_scan_history_purge_begin((select id from public.doc201_scan_history where file_path = 'pgtap-dr/old-a'), pg_temp.uid(1), 'retention') ->> 'status', 'pending', 'R22. purge_begin accepts reason retention');
select is((select count(*) from pg_temp.cand() where label = 'old-a'), 0::bigint, 'R23. a mid-purge row leaves the list');
select is((select purge_reason from public.doc201_scan_history where file_path = 'pgtap-dr/old-a'), 'retention', 'R24. ... recorded with the retention reason');

set local role authenticated;
select set_config('request.jwt.claims', json_build_object('sub', pg_temp.uid(1), 'role', 'authenticated')::text, true);
select throws_ok($$ select * from public.doc201_scan_retention_candidates(date '2026-11-09', 5) $$, '42501', null, 'R25. an HR admin session cannot call the loader');
reset role;
set local role anon;
select throws_ok($$ select * from public.doc201_scan_retention_candidates(date '2026-11-09', 5) $$, '42501', null, 'R26. anon cannot');
reset role;
set local role service_role;
select lives_ok($$ select * from public.doc201_scan_retention_candidates(date '2026-11-09', 5) $$, 'R27. the service role can');
reset role;

select * from finish();
rollback;
