-- Allow + deny proof for public.db_txn_rollback_breakdown() (migration 20261224090000, issue #2410), executed as the REAL session roles
-- (`set local role` + request.jwt.claims). Run by `supabase test db`.
--   ALLOW : service_role (the cron), an active literal admin, an active super_admin WITHOUT the literal admin (the is_admin_tier leg)
--   DENY  : an ordinary authenticated user (guard) and an inactive admin (P0001, the function's own gate), anon (no EXECUTE: 42501),
--           and a claimless session (the COALESCE: NULL auth.role() must refuse, not answer)
-- Migration 20270111100100 adds xmax + walsenders (replication-session tally, #2410).
-- The answer must be well-formed whether or not pg_stat_statements is installed here (a local stack / CI database may not have it).
-- profiles_elevated_implies_admin (20261012200100) refuses an elevated role without the literal admin: dropped for this transaction only
-- (rolled back at the end). Synthetic fixtures only; everything rolls back.
begin;
create extension if not exists pgtap with schema extensions;
select plan(17);

insert into auth.users (id, email, aud, role) values
  ('24100000-0000-4000-8000-0000000000a1', 'pgtap-rbb-admin@pgtap.invalid', 'authenticated', 'authenticated'),
  ('24100000-0000-4000-8000-0000000000a2', 'pgtap-rbb-super@pgtap.invalid', 'authenticated', 'authenticated'),
  ('24100000-0000-4000-8000-0000000000d1', 'pgtap-rbb-guard@pgtap.invalid', 'authenticated', 'authenticated'),
  ('24100000-0000-4000-8000-0000000000f1', 'pgtap-rbb-inactive@pgtap.invalid', 'authenticated', 'authenticated');
alter table public.profiles drop constraint if exists profiles_elevated_implies_admin;
update public.profiles set roles = array['admin'], status = 'active' where id = '24100000-0000-4000-8000-0000000000a1';
update public.profiles set roles = array['super_admin'], status = 'active' where id = '24100000-0000-4000-8000-0000000000a2';
update public.profiles set roles = array['guard'], status = 'active' where id = '24100000-0000-4000-8000-0000000000d1';
update public.profiles set roles = array['admin'], status = 'inactive' where id = '24100000-0000-4000-8000-0000000000f1';

select ok(has_function_privilege('service_role', 'public.db_txn_rollback_breakdown()', 'EXECUTE')
          and has_function_privilege('authenticated', 'public.db_txn_rollback_breakdown()', 'EXECUTE')
          and not has_function_privilege('anon', 'public.db_txn_rollback_breakdown()', 'EXECUTE'),
  'EXECUTE: service_role and authenticated may, anon may not');

-- service_role (a cron through PostgREST with the service key)
set local role service_role;
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
select lives_ok($$ select public.db_txn_rollback_breakdown() $$, 'service_role: allowed');
select ok((select public.db_txn_rollback_breakdown()) ?& array['statements_available','statements_reset','statements_dealloc','by_role','sessions_abandoned','sessions_fatal','sessions_killed'],
  'service_role: the answer carries every documented key');
select ok(jsonb_typeof((select public.db_txn_rollback_breakdown()) -> 'by_role') = 'object'
          and jsonb_typeof((select public.db_txn_rollback_breakdown()) -> 'statements_available') = 'boolean'
          and jsonb_typeof((select public.db_txn_rollback_breakdown()) -> 'sessions_abandoned') = 'number',
  'service_role: by_role is an object (empty when pg_stat_statements is missing), the flag a boolean, the session counters numbers');
select ok((select (public.db_txn_rollback_breakdown() ->> 'xmax')::bigint > 0),
  'service_role: xmax is present and casts to a positive bigint (the xid counter, as text)');
select ok(jsonb_typeof((select public.db_txn_rollback_breakdown()) -> 'walsenders') = 'array',
  'service_role: walsenders is a jsonb array (empty when no walsender is connected)');
reset role;

-- R1-B1: the pg_stat_statements read is scoped to the current database (cluster-wide view). Source assertion: a second database cannot be provoked in a pgTAP transaction.
select ok((select prosrc like '%s.dbid = (SELECT d.oid FROM pg_catalog.pg_database d WHERE d.datname = current_database())%' from pg_proc where oid = 'public.db_txn_rollback_breakdown()'::regprocedure),
  'the statement counts are restricted to the current database (dbid)');

-- R2-B1: stats_reset/dealloc are read before AND after the scan and a change declines the sample. Source assertion: an eviction cannot be provoked in a pgTAP transaction.
select ok((select prosrc like '%v_dealloc IS DISTINCT FROM v_dealloc0%' and prosrc like '%v_reset IS DISTINCT FROM v_reset0%' from pg_proc where oid = 'public.db_txn_rollback_breakdown()'::regprocedure),
  'an eviction or reset during the scan (info read before and after differs) declines the sample');

-- an active literal admin
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"24100000-0000-4000-8000-0000000000a1","role":"authenticated"}', true);
select lives_ok($$ select public.db_txn_rollback_breakdown() $$, 'an active literal admin: allowed');
reset role;

-- a super_admin WITHOUT the literal admin: only the is_admin_tier leg lets this one through
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"24100000-0000-4000-8000-0000000000a2","role":"authenticated"}', true);
select is((select 'admin' = any(roles) from public.profiles where id = '24100000-0000-4000-8000-0000000000a2'), false, 'fixture: the super_admin account lacks the literal admin role');
select lives_ok($$ select public.db_txn_rollback_breakdown() $$, 'a super_admin WITHOUT the literal admin: allowed (admin tier)');
reset role;

-- an ordinary signed-in user
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"24100000-0000-4000-8000-0000000000d1","role":"authenticated"}', true);
select throws_ok($$ select public.db_txn_rollback_breakdown() $$, 'P0001', 'Forbidden: admin or service role required', 'a guard: refused');
reset role;

-- an inactive admin passes no gate
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"24100000-0000-4000-8000-0000000000f1","role":"authenticated"}', true);
select throws_ok($$ select public.db_txn_rollback_breakdown() $$, 'P0001', 'Forbidden: admin or service role required', 'an inactive admin: refused');
reset role;

-- authenticated but carrying NO claims: auth.role() is NULL; without the COALESCE the gate would fall open
set local role authenticated;
select set_config('request.jwt.claims', '', true);
select throws_ok($$ select public.db_txn_rollback_breakdown() $$, 'P0001', 'Forbidden: admin or service role required', 'a claimless session: refused (the COALESCE holds)');
reset role;

-- anon holds no EXECUTE at all
set local role anon;
select set_config('request.jwt.claims', '{"role":"anon"}', true);
select throws_ok($$ select public.db_txn_rollback_breakdown() $$, '42501', null, 'anon: no EXECUTE');
reset role;

-- the function is a SECURITY DEFINER with a pinned search_path (the lint also checks this)
select ok((select prosecdef and proconfig @> array['search_path=public, pg_catalog'] from pg_proc where oid = 'public.db_txn_rollback_breakdown()'::regprocedure),
  'SECURITY DEFINER with search_path pinned to public, pg_catalog');
select is((select count(*)::int from pg_proc where proname = 'db_txn_counters' and pronamespace = 'public'::regnamespace), 1, 'db_txn_counters is still there, untouched');

select * from finish();
rollback;
