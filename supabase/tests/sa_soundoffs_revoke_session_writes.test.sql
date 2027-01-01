-- Proof for SA sound-off guards migration D-b (20261020100101_sa_soundoffs_revoke_session_writes), executed as the real session roles
-- against the fully replayed schema. Run by `supabase test db`.
--
-- Under test: public.sa_soundoffs
--   * authenticated and anon hold no UPDATE / DELETE; authenticated keeps SELECT + INSERT; service_role keeps all four
--   * the UPDATE / DELETE policies are kept (inert without the privilege)
--   * an authenticated session UPDATE / DELETE (the SA's own row, another SA's login, an admin) is refused with 42501, nothing changes
--   * an authenticated INSERT into the SA's own record and a SELECT of it still work
--   * #3224 (20270124110100): an authenticated own INSERT takes the server's time (now() +/- 60 s, inclusive; NULL refused), admins included; service role keeps explicit times
--   * 20270420100000: an own End that names its Start (header x-ew-expected-start) lands only when that Start is still the latest live one; no header = as before
-- The locked service-role functions (edit / retag / own-Trash) are proved by the sql-arms specs 20261020100001-*.mjs.
--
-- Synthetic fixtures only (.invalid addresses, fixed UUIDs); everything rolls back.
begin;
create extension if not exists pgtap with schema extensions;
select plan(33);

insert into auth.users (id, email, aud, role) values
  ('d0b00000-0000-4000-8000-0000000000a1', 'pgtap-d0b-sa@pgtap.invalid',    'authenticated', 'authenticated'),
  ('d0b00000-0000-4000-8000-0000000000a2', 'pgtap-d0b-other@pgtap.invalid', 'authenticated', 'authenticated'),
  ('d0b00000-0000-4000-8000-0000000000a3', 'pgtap-d0b-admin@pgtap.invalid', 'authenticated', 'authenticated');
update public.profiles set roles = array['sa'], status = 'active'
 where id in ('d0b00000-0000-4000-8000-0000000000a1', 'd0b00000-0000-4000-8000-0000000000a2');
update public.profiles set roles = array['super_admin', 'admin'], status = 'active' where id = 'd0b00000-0000-4000-8000-0000000000a3';

insert into public.employees (id, employee_type, user_id, linked_user_ids) values
  ('d0b0e000-0000-4000-8000-0000000000e1', 'sa', 'd0b00000-0000-4000-8000-0000000000a1', '{}'),
  ('d0b0e000-0000-4000-8000-0000000000e2', 'sa', 'd0b00000-0000-4000-8000-0000000000a2', '{}'),
  ('d0b0e000-0000-4000-8000-0000000000e3', 'sa', 'd0b00000-0000-4000-8000-0000000000a3', '{}');

-- Two unsettled Starts, created as the privileged connection (no JWT: the insert trigger treats it as a trusted session).
insert into public.sa_soundoffs (id, sa_id, submitted_by, status, shift, type, submitted_at) values
  ('d0b05000-0000-4000-8000-000000000001', 'd0b0e000-0000-4000-8000-0000000000e1', 'd0b00000-0000-4000-8000-0000000000a1', 'on_duty', 'DS', 'start', timestamptz '2026-05-20 00:00:00+00'),
  ('d0b05000-0000-4000-8000-000000000002', 'd0b0e000-0000-4000-8000-0000000000e2', 'd0b00000-0000-4000-8000-0000000000a2', 'on_duty', 'DS', 'start', timestamptz '2026-05-20 00:00:00+00');

-- ===== catalog =============================================================================================================
select ok(not has_table_privilege('authenticated', 'public.sa_soundoffs', 'UPDATE'), 'authenticated holds no UPDATE on sa_soundoffs');
select ok(not has_table_privilege('authenticated', 'public.sa_soundoffs', 'DELETE'), 'authenticated holds no DELETE on sa_soundoffs');
select ok(has_table_privilege('authenticated', 'public.sa_soundoffs', 'SELECT') and has_table_privilege('authenticated', 'public.sa_soundoffs', 'INSERT'),
          'authenticated keeps SELECT + INSERT on sa_soundoffs');
select ok(not has_table_privilege('anon', 'public.sa_soundoffs', 'UPDATE') and not has_table_privilege('anon', 'public.sa_soundoffs', 'DELETE'),
          'anon holds no UPDATE / DELETE on sa_soundoffs');
select ok(has_table_privilege('service_role', 'public.sa_soundoffs', 'UPDATE') and has_table_privilege('service_role', 'public.sa_soundoffs', 'DELETE')
          and has_table_privilege('service_role', 'public.sa_soundoffs', 'SELECT') and has_table_privilege('service_role', 'public.sa_soundoffs', 'INSERT'),
          'service_role keeps its grants on sa_soundoffs');
select is((select count(*)::int from pg_policies where schemaname = 'public' and tablename = 'sa_soundoffs' and cmd in ('UPDATE', 'DELETE')), 2,
          'the UPDATE and DELETE policies are kept (inert without the privilege: a rollback is the GRANT alone)');

-- ===== as the SA (a1): own row ==============================================================================================
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"d0b00000-0000-4000-8000-0000000000a1","role":"authenticated"}', true);

select throws_ok($$update public.sa_soundoffs set cities = array['Makati'] where id = 'd0b05000-0000-4000-8000-000000000001'$$,
                 '42501', 'permission denied for table sa_soundoffs', 'the SA cannot UPDATE its own sound-off from a session');
select throws_ok($$delete from public.sa_soundoffs where id = 'd0b05000-0000-4000-8000-000000000001'$$,
                 '42501', 'permission denied for table sa_soundoffs', 'the SA cannot DELETE its own sound-off from a session');
select throws_ok($$update public.sa_soundoffs set deleted_at = now() where id = 'd0b05000-0000-4000-8000-000000000001'$$,
                 '42501', 'permission denied for table sa_soundoffs', 'the SA cannot soft-delete (UPDATE deleted_at) from a session');
select is((select count(*)::int from public.sa_soundoffs where sa_id = 'd0b0e000-0000-4000-8000-0000000000e1'), 1, 'SELECT still returns the SA''s own rows');
select is((select count(*)::int from public.sa_soundoffs where sa_id = 'd0b0e000-0000-4000-8000-0000000000e2'), 0, 'SELECT still hides another SA''s rows');
-- An End closing the open Start: the INSERT path (RLS policy + the D-a insert trigger) still admits the SA.
select lives_ok($$insert into public.sa_soundoffs (sa_id, submitted_by, status, shift, type, submitted_at)
                  values ('d0b0e000-0000-4000-8000-0000000000e1', 'd0b00000-0000-4000-8000-0000000000a1', 'on_duty', 'DS', 'end', now())$$,
                'the SA can still INSERT into its own record (the End carries the server''s time, #3224)');
-- #3224. FAILS IF a signed-in SA can file their own Start / End with any time through the API (pads SA payroll). The fixture is otherwise valid (own record, a Start that is not open).
select throws_ok($$insert into public.sa_soundoffs (sa_id, submitted_by, status, shift, type, submitted_at)
                   values ('d0b0e000-0000-4000-8000-0000000000e1', 'd0b00000-0000-4000-8000-0000000000a1', 'on_duty', 'DS', 'start', now() - interval '3 hours')$$,
                 '42501', 'A sound-off''s time is set when it is filed; only a payroll correction can change it.', 'deny: SA own Start 3 h early is refused');
select throws_ok($$insert into public.sa_soundoffs (sa_id, submitted_by, status, shift, type, submitted_at)
                   values ('d0b0e000-0000-4000-8000-0000000000e1', 'd0b00000-0000-4000-8000-0000000000a1', 'on_duty', 'DS', 'start', null)$$,
                 '42501', 'A sound-off''s time is set when it is filed; only a payroll correction can change it.', 'deny: an explicit NULL time is refused by the rule (NOT the column''s 23502)');
select lives_ok($$insert into public.sa_soundoffs (sa_id, submitted_by, status, shift, type)
                  values ('d0b0e000-0000-4000-8000-0000000000e1', 'd0b00000-0000-4000-8000-0000000000a1', 'on_duty', 'DS', 'start')$$,
                'allow: SA own Start with the default time');

-- ===== another SA's login (a2) =============================================================================================
select set_config('request.jwt.claims', '{"sub":"d0b00000-0000-4000-8000-0000000000a2","role":"authenticated"}', true);
select throws_ok($$update public.sa_soundoffs set cities = array['Makati'] where id = 'd0b05000-0000-4000-8000-000000000001'$$,
                 '42501', 'permission denied for table sa_soundoffs', 'another SA cannot UPDATE (the privilege, not a silent RLS zero rows)');
select throws_ok($$delete from public.sa_soundoffs where id = 'd0b05000-0000-4000-8000-000000000001'$$,
                 '42501', 'permission denied for table sa_soundoffs', 'another SA cannot DELETE');

-- ===== an admin-tier login (a3): the old policies admitted any row =========================================================
select set_config('request.jwt.claims', '{"sub":"d0b00000-0000-4000-8000-0000000000a3","role":"authenticated"}', true);
select throws_ok($$update public.sa_soundoffs set cities = array['Makati'] where id = 'd0b05000-0000-4000-8000-000000000002'$$,
                 '42501', 'permission denied for table sa_soundoffs', 'an admin-tier session cannot UPDATE an SA sound-off');
select throws_ok($$delete from public.sa_soundoffs where id = 'd0b05000-0000-4000-8000-000000000002'$$,
                 '42501', 'permission denied for table sa_soundoffs', 'an admin-tier session cannot DELETE an SA sound-off');

-- the window edges, both inclusive (now() is the transaction start): FAILS IF the bound is exclusive (a stamp a full minute old is refused) or off by a second. The admin's own record has no open Start.
select throws_ok($$insert into public.sa_soundoffs (sa_id, submitted_by, status, shift, type, submitted_at)
                   values ('d0b0e000-0000-4000-8000-0000000000e3', 'd0b00000-0000-4000-8000-0000000000a3', 'on_duty', 'DS', 'start', now() - interval '61 seconds')$$,
                 '42501', 'A sound-off''s time is set when it is filed; only a payroll correction can change it.', 'deny: edge now() - 61 s');
select throws_ok($$insert into public.sa_soundoffs (sa_id, submitted_by, status, shift, type, submitted_at)
                   values ('d0b0e000-0000-4000-8000-0000000000e3', 'd0b00000-0000-4000-8000-0000000000a3', 'on_duty', 'DS', 'start', now() + interval '61 seconds')$$,
                 '42501', 'A sound-off''s time is set when it is filed; only a payroll correction can change it.', 'deny: edge now() + 61 s');
select lives_ok($$insert into public.sa_soundoffs (id, sa_id, submitted_by, status, shift, type, submitted_at)
                  values ('d0b05000-0000-4000-8000-000000000011', 'd0b0e000-0000-4000-8000-0000000000e3', 'd0b00000-0000-4000-8000-0000000000a3', 'on_duty', 'DS', 'start', now() - interval '60 seconds')$$,
                'allow: edge now() - 60 s');
select lives_ok($$insert into public.sa_soundoffs (id, sa_id, submitted_by, status, shift, type, submitted_at)
                  values ('d0b05000-0000-4000-8000-000000000012', 'd0b0e000-0000-4000-8000-0000000000e3', 'd0b00000-0000-4000-8000-0000000000a3', 'on_duty', 'DS', 'end', now() + interval '60 seconds')$$,
                'allow: edge now() + 60 s');
-- #3224 S7: no admin exemption on the SA table: an admin's own SA sound-off takes the server's time too; the correction-id refusal still answers first
select throws_ok($$insert into public.sa_soundoffs (sa_id, submitted_by, status, shift, type, submitted_at)
                   values ('d0b0e000-0000-4000-8000-0000000000e3', 'd0b00000-0000-4000-8000-0000000000a3', 'on_duty', 'DS', 'start', now() - interval '3 hours')$$,
                 '42501', 'A sound-off''s time is set when it is filed; only a payroll correction can change it.', 'deny: an admin-tier SA''s own sound-off with a past time is refused (no admin exemption)');
select throws_ok($$insert into public.sa_soundoffs (sa_id, submitted_by, status, shift, type, submitted_at, created_by_correction_id)
                   values ('d0b0e000-0000-4000-8000-0000000000e3', 'd0b00000-0000-4000-8000-0000000000a3', 'on_duty', 'DS', 'start', now() - interval '3 hours', 'd0b0c000-0000-4000-8000-000000000001')$$,
                 '42501', 'created_by_correction_id is set by payroll corrections only.', 'deny: the correction-id refusal still answers first (before the time window)');

-- ===== nothing changed, read as the privileged connection ==================================================================
reset role;
select set_config('request.jwt.claims', '', true);
select is((select submitted_at from public.sa_soundoffs where id = 'd0b05000-0000-4000-8000-000000000011'), now() - interval '60 seconds', 'the -60 s edge is stored as sent');
select is((select submitted_at from public.sa_soundoffs where id = 'd0b05000-0000-4000-8000-000000000012'), now() + interval '60 seconds', 'the +60 s edge is stored as sent');
-- the service role (payroll correction RPCs, imports) keeps explicit times
set local role service_role;
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
select lives_ok($$insert into public.sa_soundoffs (id, sa_id, submitted_by, status, shift, type, submitted_at)
                  values ('d0b05000-0000-4000-8000-000000000013', 'd0b0e000-0000-4000-8000-0000000000e1', 'd0b00000-0000-4000-8000-0000000000a1', 'on_duty', 'DS', 'start', timestamptz '2026-05-21 00:00:00+00')$$,
                'allow: the service role files an old time');
reset role;
select set_config('request.jwt.claims', '', true);
select is((select count(*)::int from public.sa_soundoffs
            where id in ('d0b05000-0000-4000-8000-000000000001', 'd0b05000-0000-4000-8000-000000000002') and deleted_at is null and cities = '{}'::text[]), 2,
          'both seeded rows are untouched after every refused write');

-- ===== an End that names its Start (20270420100000) =========================================================================
-- a2's first duty is closed and a second Start replaces it: an End confirmed for the first one must not take the second.
insert into public.sa_soundoffs (id, sa_id, submitted_by, status, shift, type, submitted_at) values
  ('d0b05000-0000-4000-8000-000000000021', 'd0b0e000-0000-4000-8000-0000000000e2', 'd0b00000-0000-4000-8000-0000000000a2', 'on_duty', 'DS', 'end',   timestamptz '2026-05-20 09:00:00+00'),
  ('d0b05000-0000-4000-8000-000000000022', 'd0b0e000-0000-4000-8000-0000000000e2', 'd0b00000-0000-4000-8000-0000000000a2', 'on_duty', 'DS', 'start', timestamptz '2026-05-21 00:00:00+00');
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"d0b00000-0000-4000-8000-0000000000a2","role":"authenticated"}', true);
-- FAILS IF an End checked against one Start can close the Start that replaced it (the wrong duty's hours change)
select set_config('request.headers', json_build_object('x-ew-expected-start', 'd0b05000-0000-4000-8000-000000000002')::text, true);
select throws_ok($$insert into public.sa_soundoffs (sa_id, submitted_by, status, shift, type, submitted_at)
                   values ('d0b0e000-0000-4000-8000-0000000000e2', 'd0b00000-0000-4000-8000-0000000000a2', 'on_duty', 'DS', 'end', now() - interval '40 seconds')$$,
                 'P0001', 'sa_end_start_changed', 'deny: an End naming a Start that is no longer the open one');
select is((select count(*)::int from public.sa_soundoffs where sa_id = 'd0b0e000-0000-4000-8000-0000000000e2' and type = 'end' and submitted_at > timestamptz '2026-05-21 00:00:00+00'), 0,
          'the refused End wrote nothing');
select set_config('request.headers', json_build_object('x-ew-expected-start', 'D0B05000-0000-4000-8000-000000000022')::text, true);
select lives_ok($$insert into public.sa_soundoffs (sa_id, submitted_by, status, shift, type, submitted_at)
                  values ('d0b0e000-0000-4000-8000-0000000000e2', 'd0b00000-0000-4000-8000-0000000000a2', 'on_duty', 'DS', 'end', now() - interval '30 seconds')$$,
                'allow: an End naming the open Start, whatever the letter case');
-- an app from before the header: as before
select set_config('request.headers', '', true);
insert into public.sa_soundoffs (sa_id, submitted_by, status, shift, type, submitted_at)
values ('d0b0e000-0000-4000-8000-0000000000e2', 'd0b00000-0000-4000-8000-0000000000a2', 'on_duty', 'DS', 'start', now() - interval '20 seconds');
select lives_ok($$insert into public.sa_soundoffs (sa_id, submitted_by, status, shift, type, submitted_at)
                  values ('d0b0e000-0000-4000-8000-0000000000e2', 'd0b00000-0000-4000-8000-0000000000a2', 'on_duty', 'DS', 'end', now() - interval '10 seconds')$$,
                'allow: an End with no header');
reset role;
select set_config('request.jwt.claims', '', true);

select * from finish();
rollback;
