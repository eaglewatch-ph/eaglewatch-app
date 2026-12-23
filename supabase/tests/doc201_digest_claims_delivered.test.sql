-- Proof for migration 20261120100000 (delivered marker + stale-claim reclaim on doc201_digest_claims, issues #1904 / #1905).
-- Run by `supabase test db`; everything rolls back, synthetic fixtures only (.invalid address, fixed UUIDs).
--
-- CONCURRENCY. pgTAP runs in one session, so two simultaneous reclaimers cannot be raced here; this proves the single-statement shape
-- sequentially (a reclaim hands out a NEW token and the old token is dead). now() is constant inside the transaction, so "stale" is made by
-- back-dating claimed_at as the privileged connection.
--
-- Under test:
--   S  structure: the column and its default, SECURITY DEFINER with a pinned search_path, EXECUTE for service_role only, the table comment.
--   T  take / delivered / release lifecycle for a window key of any kind: claimed -> in_progress -> delivered -> already_sent; the
--      token fences; release never deletes a delivered row; a stale undelivered claim is reclaimed with a new token.
--   L  the legacy overdue claim still inserts a delivered row; the figures RPC returns the same numbers as the legacy claim without claiming.
--   V  argument validation (22023), closed to sessions.
begin;
create extension if not exists pgtap with schema extensions;
select plan(56);

create function pg_temp.eid(n int) returns uuid language sql immutable as $$ select ('d0c22711-0000-4000-9000-' || lpad(to_hex(n), 12, '0'))::uuid $$;
create function pg_temp.t(plus int default 0) returns date language sql immutable as $$ select date '2026-11-09' + plus $$;

-- ---- S. structure -----------------------------------------------------------------------------------------------------
select is((select is_nullable from information_schema.columns where table_schema = 'public' and table_name = 'doc201_digest_claims' and column_name = 'delivered_at'),
          'YES', 'S1. delivered_at is nullable');
select ok((select column_default from information_schema.columns where table_schema = 'public' and table_name = 'doc201_digest_claims' and column_name = 'delivered_at') like 'now()%',
          'S2. ... and defaults to now() (old code paths count as delivered)');
select is((select count(*) from pg_proc p where p.pronamespace = 'public'::regnamespace
            and p.proname in ('doc201_digest_claim_take', 'doc201_digest_claim_delivered', 'doc201_digest_claim_release', 'doc201_overdue_digest_figures', 'doc201_overdue_digest_claim')
            and p.prosecdef and exists (select 1 from unnest(p.proconfig) c where c like 'search_path=%')), 5::bigint, 'S3. all five RPCs are SECURITY DEFINER with a pinned search_path');
select is((select count(*) from information_schema.routine_privileges where routine_schema = 'public'
            and routine_name in ('doc201_digest_claim_take', 'doc201_digest_claim_delivered', 'doc201_digest_claim_release', 'doc201_overdue_digest_figures', 'doc201_overdue_digest_claim')
            and grantee in ('anon', 'authenticated', 'PUBLIC')), 0::bigint, 'S4. no session role may execute them');
select is((select count(*) from information_schema.routine_privileges where routine_schema = 'public'
            and routine_name in ('doc201_digest_claim_take', 'doc201_digest_claim_delivered', 'doc201_digest_claim_release', 'doc201_overdue_digest_figures', 'doc201_overdue_digest_claim')
            and grantee = 'service_role'), 5::bigint, 'S5. service_role may');
select is((select count(*) from pg_proc p where p.pronamespace = 'public'::regnamespace
            and p.proname in ('doc201_digest_claim_take', 'doc201_digest_claim_delivered', 'doc201_digest_claim_release', 'doc201_overdue_digest_figures')
            and obj_description(p.oid, 'pg_proc') is not null), 4::bigint, 'S6. each new RPC carries a comment');
select ok(obj_description('public.doc201_digest_claims'::regclass, 'pg_class') like '%delivered_at%'
          and obj_description('public.doc201_digest_claims'::regclass, 'pg_class') like '%direct SELECT/INSERT/DELETE%',
          'S7. the table comment names the delivered marker and the direct service_role writer (#1905)');
select is((select string_agg(privilege_type, ',' order by privilege_type) from information_schema.role_table_grants
            where table_schema = 'public' and table_name = 'doc201_digest_claims' and grantee = 'service_role'), 'DELETE,INSERT,SELECT', 'S8. the table grants are unchanged');

-- ---- T. lifecycle -----------------------------------------------------------------------------------------------------
create temp table tk on commit drop as select 1 as n, public.doc201_digest_claim_take('license_offscreen_digest', '2026-W46', 900) as j;
select is((select j ->> 'status' from tk where n = 1), 'claimed', 'T1. the first take claims');
select ok((select (j ->> 'claim_token') is not null from tk where n = 1), 'T2. ... and returns a claim token');
select is((select delivered_at is null from public.doc201_digest_claims where kind = 'license_offscreen_digest' and window_key = '2026-W46'), true, 'T3. the new row is undelivered');
select is(public.doc201_digest_claim_take('license_offscreen_digest', '2026-W46', 900) ->> 'status', 'in_progress', 'T4. a second take inside the stale window: in_progress (another run is mid-send)');
select is(public.doc201_digest_claim_take('overdue_digest', '2026-W51', 900) ->> 'status', 'claimed', 'T5. another kind in the same week is independent');
select is(public.doc201_digest_claim_take('license_offscreen_digest', '2026-W47', 900) ->> 'status', 'claimed', 'T6. another week of the same kind is independent');

select is(public.doc201_digest_claim_delivered('license_offscreen_digest', '2026-W46', gen_random_uuid()), false, 'T7. a wrong token cannot mark delivered');
select is(public.doc201_digest_claim_delivered('license_offscreen_digest', '2026-W45', (select (j ->> 'claim_token')::uuid from tk where n = 1)), false, 'T8. ... nor for another window');
select is(public.doc201_digest_claim_release('license_offscreen_digest', '2026-W46', gen_random_uuid()), false, 'T9. a wrong token cannot release');
select is((select count(*) from public.doc201_digest_claims where kind = 'license_offscreen_digest' and window_key = '2026-W46'), 1::bigint, 'T10. ... the row stays');

select is(public.doc201_digest_claim_delivered('license_offscreen_digest', '2026-W46', (select (j ->> 'claim_token')::uuid from tk where n = 1)), true, 'T11. the holder marks it delivered');
select is((select delivered_at is not null from public.doc201_digest_claims where kind = 'license_offscreen_digest' and window_key = '2026-W46'), true, 'T12. ... delivered_at is set');
select is(public.doc201_digest_claim_delivered('license_offscreen_digest', '2026-W46', (select (j ->> 'claim_token')::uuid from tk where n = 1)), false, 'T13. marking twice is a no-op');
select is(public.doc201_digest_claim_take('license_offscreen_digest', '2026-W46', 900) ->> 'status', 'already_sent', 'T14. a later take: already_sent');
select is(public.doc201_digest_claim_release('license_offscreen_digest', '2026-W46', (select (j ->> 'claim_token')::uuid from tk where n = 1)), false, 'T15. releasing a DELIVERED claim releases nothing, even with the right token');
select is((select count(*) from public.doc201_digest_claims where kind = 'license_offscreen_digest' and window_key = '2026-W46'), 1::bigint, 'T16. ... the delivered row stays');
-- a delivered row is not reclaimed however old it is
update public.doc201_digest_claims set claimed_at = now() - interval '3 days' where kind = 'license_offscreen_digest' and window_key = '2026-W46';
select is(public.doc201_digest_claim_take('license_offscreen_digest', '2026-W46', 900) ->> 'status', 'already_sent', 'T17. an old DELIVERED claim is never reclaimed');

-- release of an undelivered claim, then a fresh take
create temp table tk2 on commit drop as select public.doc201_digest_claim_take('license_offscreen_digest', '2026-W48', 900) as j;
select is(public.doc201_digest_claim_release('license_offscreen_digest', '2026-W48', (select (j ->> 'claim_token')::uuid from tk2)), true, 'T18. the holder releases an undelivered claim');
select is(public.doc201_digest_claim_take('license_offscreen_digest', '2026-W48', 900) ->> 'status', 'claimed', 'T19. ... and the window can be claimed again');

-- stale undelivered claim: reclaimed with a NEW token; the abandoned token is dead
create temp table tk3 on commit drop as select public.doc201_digest_claim_take('overdue_digest', '2026-W49', 900) as j;
update public.doc201_digest_claims set claimed_at = now() - interval '899 seconds' where kind = 'overdue_digest' and window_key = '2026-W49';
select is(public.doc201_digest_claim_take('overdue_digest', '2026-W49', 900) ->> 'status', 'in_progress', 'T20. 899 s old, window 900 s: still in_progress');
update public.doc201_digest_claims set claimed_at = now() - interval '901 seconds' where kind = 'overdue_digest' and window_key = '2026-W49';
create temp table tk4 on commit drop as select public.doc201_digest_claim_take('overdue_digest', '2026-W49', 900) as j;
select is((select j ->> 'status' from tk4), 'claimed', 'T21. 901 s old: the abandoned claim is reclaimed');
select isnt((select j ->> 'claim_token' from tk4), (select j ->> 'claim_token' from tk3), 'T22. ... with a NEW token');
select is((select claimed_at >= now() from public.doc201_digest_claims where kind = 'overdue_digest' and window_key = '2026-W49'), true, 'T23. ... and a fresh claimed_at (the reclaimer now has the full window)');
select is(public.doc201_digest_claim_take('overdue_digest', '2026-W49', 900) ->> 'status', 'in_progress', 'T24. a third run right after the reclaim: in_progress');
select is(public.doc201_digest_claim_delivered('overdue_digest', '2026-W49', (select (j ->> 'claim_token')::uuid from tk3)), false, 'T25. the abandoned run cannot mark delivered any more');
select is(public.doc201_digest_claim_release('overdue_digest', '2026-W49', (select (j ->> 'claim_token')::uuid from tk3)), false, 'T26. ... nor release');
select is(public.doc201_digest_claim_delivered('overdue_digest', '2026-W49', (select (j ->> 'claim_token')::uuid from tk4)), true, 'T27. the reclaimer can');

-- ---- L. legacy claim + figures ----------------------------------------------------------------------------------------
insert into public.clients (id, name) values ('d0c22711-0000-4000-8000-0000000000d1', 'pgTAP DC Client');
insert into public.detachments (id, name, area, city, client_id, start_date)
values ('d0c22711-0000-4000-8000-000000000001', 'pgTAP DC D1', 'NCR', 'Pgtap City', 'd0c22711-0000-4000-8000-0000000000d1', '2025-01-01');
insert into public.document_types (id, key, label, requires_expiry) values ('d0c22711-0000-4000-8000-00000000a001', 'pgtap_dc_a', 'pgTAP DC A', true);
update public.document_types set chase_hard_copy = true, hr_only = false where key like 'pgtap%';  -- these stand for existing types: chased, open to supervisors
insert into auth.users (id, email, aud, role) values ('d0c22711-0000-4000-b000-000000000001', 'pgtap-dc-1@pgtap.invalid', 'authenticated', 'authenticated');
update public.profiles set roles = array['admin'], status = 'active', full_name = 'DC HR', admin_classifications = array['hr'] where id = 'd0c22711-0000-4000-b000-000000000001';
insert into public.employees (id, employee_type, status, detachment_id, first_name, last_name)
values (pg_temp.eid(1), 'guard', 'on_duty', 'd0c22711-0000-4000-8000-000000000001', 'pgtap', 'dc-1');
insert into public.employee_document_records (employee_id, document_type_id, issue_date, expiry_date)
values (pg_temp.eid(1), 'd0c22711-0000-4000-8000-00000000a001', '2025-01-01', '2030-01-01');
-- one guard-held promise, 10 days overdue on Monday 2026-11-09 (made five days before the promised day, noon PHT)
insert into public.doc201_hard_copy_receipts (employee_id, document_type_id, doc_key, for_generation, action, promise_id, promise_kind, promised_by,
    made_at, promiser_role, promiser_employee_id, recorded_by)
select pg_temp.eid(1), dt.id, dt.key, r.generation, 'promised', gen_random_uuid(), 'will_submit', pg_temp.t(-10),
       ((pg_temp.t(-15))::timestamp + interval '12 hours') at time zone 'Asia/Manila', 'guard', pg_temp.eid(1), 'd0c22711-0000-4000-b000-000000000001'
  from public.document_types dt
  join public.employee_document_records r on r.document_type_id = dt.id and r.employee_id = pg_temp.eid(1)
 where dt.key = 'pgtap_dc_a';

select is(public.doc201_overdue_digest_figures(pg_temp.t(1)) ->> 'status', 'not_monday', 'L1. figures: a Tuesday is not_monday');
select is(public.doc201_overdue_digest_figures(date '2026-10-05') ->> 'status', 'nothing', 'L2. figures: nothing overdue that Monday');
create temp table fg on commit drop as select public.doc201_overdue_digest_figures(pg_temp.t()) as j;
select is((select j ->> 'status' from fg), 'figures', 'L3. figures: the Monday with an overdue promise');
select is((select j ->> 'week' from fg), '2026-W46', 'L4. ... the ISO week');
select is((select (j -> 'totals' ->> 'overdue')::int from fg), 1, 'L5. ... one overdue');
select is((select count(*) from public.doc201_digest_claims where kind = 'overdue_digest' and window_key = '2026-W46'), 0::bigint, 'L6. figures claim nothing');
create temp table lg on commit drop as select public.doc201_overdue_digest_claim(pg_temp.t()) as j;
select is((select j ->> 'status' from lg), 'claimed', 'L7. the legacy claim still claims');
select is((select j -> 'totals' from lg), (select j -> 'totals' from fg), 'L8. ... with the same totals as the figures');
select is((select j -> 'top' from lg), (select j -> 'top' from fg), 'L9. ... and the same top detachments');
select is((select delivered_at is not null from public.doc201_digest_claims where kind = 'overdue_digest' and window_key = '2026-W46'), true, 'L10. a legacy claim counts as delivered (the default)');
select is(public.doc201_overdue_digest_claim(pg_temp.t()) ->> 'status', 'already_sent', 'L11. the legacy claim: a second run is already_sent');
select is(public.doc201_digest_claim_take('overdue_digest', '2026-W46', 900) ->> 'status', 'already_sent', 'L12. ... and the new take agrees');

-- ---- V. validation, closed to sessions --------------------------------------------------------------------------------
select throws_ok($$ select public.doc201_digest_claim_take('Bad Kind', '2026-W46', 900) $$, '22023', null, 'V1. take: a malformed kind is refused');
select throws_ok($$ select public.doc201_digest_claim_take('overdue_digest', '2026-46', 900) $$, '22023', null, 'V2. take: a malformed window is refused');
select throws_ok($$ select public.doc201_digest_claim_take('overdue_digest', '2026-W46', 59) $$, '22023', null, 'V3. take: a stale window under 60 s is refused');
select throws_ok($$ select public.doc201_digest_claim_take('overdue_digest', '2026-W46', 86401) $$, '22023', null, 'V4. take: a stale window over a day is refused');
select throws_ok($$ select public.doc201_digest_claim_delivered('overdue_digest', 'x', gen_random_uuid()) $$, '22023', null, 'V5. delivered: a malformed window is refused');
select throws_ok($$ select public.doc201_digest_claim_release('overdue_digest', '2026-W46', null) $$, '22023', null, 'V6. release: a null token is refused');
set local role authenticated;
select throws_ok($$ select public.doc201_digest_claim_take('overdue_digest', '2026-W50', 900) $$, '42501', null, 'V7. a session cannot take a claim');
reset role;
set local role anon;
select throws_ok($$ select public.doc201_overdue_digest_figures(date '2026-11-09') $$, '42501', null, 'V8. anon cannot read the figures');
reset role;
set local role service_role;
select is(public.doc201_digest_claim_take('overdue_digest', '2026-W50', 900) ->> 'status', 'claimed', 'V9. the service role can');
reset role;

select * from finish();
rollback;
