-- RLS proof for the statistics tables public.deployment_stat_daily and public.deployment_stat_import_state, and the view
-- public.v_deployment_stat_coverage over the first (stats-correctness plan PR alpha, finding S4), executed as the real session roles
-- (`set local role` + request.jwt.claims). Run by `supabase test db` (scripts/verify.mjs `db` step).
--   select : active admin tier only  ((SELECT public.is_active_user()) AND (SELECT public.is_admin_tier()))
--   view   : security_invoker, so it inherits the base table's policy
--   writes : none for sessions (no policy AND no INSERT/UPDATE/DELETE grant) - the nightly compute and the manual entry action write as service_role
--   anon   : holds no grant at all
--   control: recreating the old USING (true) policy lets a supervisor read rows, which proves the deny assertions above can fail
-- The migration also ends with a postcondition DO block (policy shape, authenticated SELECT only, anon nothing) that raises on any drift; the replay
-- applying it is its proof, and the structure assertions below re-check the same facts under pgTAP.
-- Synthetic fixtures only; everything rolls back.
begin;
create extension if not exists pgtap with schema extensions;
select plan(33);

insert into auth.users (id, email, aud, role) values
  ('a2a2a2a2-0000-4000-8000-0000000000a1', 'pgtap-stat-admin@pgtap.invalid',    'authenticated', 'authenticated'),
  ('a2a2a2a2-0000-4000-8000-0000000000a2', 'pgtap-stat-super@pgtap.invalid',    'authenticated', 'authenticated'),
  ('a2a2a2a2-0000-4000-8000-0000000000b1', 'pgtap-stat-sa@pgtap.invalid',       'authenticated', 'authenticated'),
  ('a2a2a2a2-0000-4000-8000-0000000000c1', 'pgtap-stat-sup@pgtap.invalid',      'authenticated', 'authenticated'),
  ('a2a2a2a2-0000-4000-8000-0000000000c2', 'pgtap-stat-section@pgtap.invalid',  'authenticated', 'authenticated'),
  ('a2a2a2a2-0000-4000-8000-0000000000d1', 'pgtap-stat-guard@pgtap.invalid',    'authenticated', 'authenticated'),
  ('a2a2a2a2-0000-4000-8000-0000000000e1', 'pgtap-stat-dm@pgtap.invalid',       'authenticated', 'authenticated'),
  ('a2a2a2a2-0000-4000-8000-0000000000f1', 'pgtap-stat-admin-inactive@pgtap.invalid', 'authenticated', 'authenticated'),
  ('a2a2a2a2-0000-4000-8000-0000000000f2', 'pgtap-stat-dm-inactive@pgtap.invalid',    'authenticated', 'authenticated');
-- profiles_elevated_implies_admin (20261012200100) refuses an elevated role or a classification without the literal 'admin', which would make
-- the department manager and the section holder below indistinguishable from the literal admin. Drop it for this transaction only (rolled
-- back at the end; harmless if the retirement project has already removed it) so the fixtures really lack 'admin'.
alter table public.profiles drop constraint if exists profiles_elevated_implies_admin;
update public.profiles set roles = array['admin'],              status = 'active'   where id = 'a2a2a2a2-0000-4000-8000-0000000000a1';
update public.profiles set roles = array['super_admin'],        status = 'active'   where id = 'a2a2a2a2-0000-4000-8000-0000000000a2';
update public.profiles set roles = array['guard', 'sa'],        status = 'active'   where id = 'a2a2a2a2-0000-4000-8000-0000000000b1';
update public.profiles set roles = array['supervisor'],         status = 'active'   where id = 'a2a2a2a2-0000-4000-8000-0000000000c1';
-- A deployment-section holder without an admin-tier role: the section opens the statistics section grants, not the admin tier.
update public.profiles set roles = array['supervisor'], admin_classifications = array['deployment'], status = 'active'
  where id = 'a2a2a2a2-0000-4000-8000-0000000000c2';
update public.profiles set roles = array['guard'],              status = 'active'   where id = 'a2a2a2a2-0000-4000-8000-0000000000d1';
update public.profiles set roles = array['department_manager'], status = 'active'   where id = 'a2a2a2a2-0000-4000-8000-0000000000e1';
update public.profiles set roles = array['admin'],              status = 'inactive' where id = 'a2a2a2a2-0000-4000-8000-0000000000f1';
update public.profiles set roles = array['department_manager'], status = 'inactive' where id = 'a2a2a2a2-0000-4000-8000-0000000000f2';

-- One row per relation, in a far-future day so no real data can collide (the view groups by metric_key + source).
insert into public.deployment_stat_daily (day, metric_key, dim, value, source)
values ('2099-01-01', 'pgtap_stats_read', '', 7, 'manual');
insert into public.deployment_stat_import_state (day, awaiting) values ('2099-01-01', true);

-- Structure
select is((select relrowsecurity from pg_class where oid = 'public.deployment_stat_daily'::regclass),
  true, 'row level security is enabled on deployment_stat_daily');
select is((select relrowsecurity from pg_class where oid = 'public.deployment_stat_import_state'::regclass),
  true, 'row level security is enabled on deployment_stat_import_state');
select is((select count(*)::int from pg_policies where schemaname = 'public' and tablename = 'deployment_stat_daily'),
  1, 'deployment_stat_daily has exactly one policy in total (no write policy)');
select is((select count(*)::int from pg_policies where schemaname = 'public' and tablename = 'deployment_stat_import_state'),
  1, 'deployment_stat_import_state has exactly one policy in total (no write policy)');
select is((select count(*)::int from pg_policies where schemaname = 'public' and tablename = 'deployment_stat_daily'
             and cmd = 'SELECT' and qual like '%is_admin_tier%' and qual like '%is_active_user%'), 1,
  'the deployment_stat_daily policy gates on the active admin tier helpers, not the literal');
select is((select count(*)::int from pg_policies where schemaname = 'public' and tablename = 'deployment_stat_import_state'
             and cmd = 'SELECT' and qual like '%is_admin_tier%' and qual like '%is_active_user%'), 1,
  'the deployment_stat_import_state policy gates on the active admin tier helpers, not the literal');
select ok((select coalesce('security_invoker=true' = any(reloptions), false) from pg_class where oid = 'public.v_deployment_stat_coverage'::regclass),
  'v_deployment_stat_coverage is security_invoker, so it inherits the base policy');
select is((select 'admin' = any(roles) from public.profiles where id = 'a2a2a2a2-0000-4000-8000-0000000000e1'),
  false, 'the department manager fixture lacks the literal admin role');
select ok(not has_table_privilege('authenticated', 'public.deployment_stat_import_state', 'INSERT, UPDATE, DELETE'),
  'authenticated holds no write grant on deployment_stat_import_state');
select ok(has_table_privilege('authenticated', 'public.deployment_stat_daily', 'SELECT') and has_table_privilege('authenticated', 'public.deployment_stat_import_state', 'SELECT'),
  'authenticated keeps SELECT on both tables');
select ok(not (has_table_privilege('authenticated', 'public.deployment_stat_daily', 'INSERT') or has_table_privilege('authenticated', 'public.deployment_stat_daily', 'UPDATE')
               or has_table_privilege('authenticated', 'public.deployment_stat_daily', 'DELETE')),
  'authenticated holds no INSERT/UPDATE/DELETE on deployment_stat_daily (privilege level, not only RLS)');
select ok(not (has_table_privilege('authenticated', 'public.deployment_stat_import_state', 'INSERT') or has_table_privilege('authenticated', 'public.deployment_stat_import_state', 'UPDATE')
               or has_table_privilege('authenticated', 'public.deployment_stat_import_state', 'DELETE')),
  'authenticated holds no INSERT/UPDATE/DELETE on deployment_stat_import_state (privilege level, not only RLS)');
select ok(has_table_privilege('service_role', 'public.deployment_stat_daily', 'INSERT')
      and has_table_privilege('service_role', 'public.deployment_stat_import_state', 'INSERT'),
  'service_role holds INSERT on both tables (compute and manual entry write through it)');

-- ALLOWED: active admin tier. One row in each of the two tables and the view.
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"a2a2a2a2-0000-4000-8000-0000000000a1","role":"authenticated"}', true);
select results_eq(
  $$ select (select count(*) from public.deployment_stat_daily where metric_key = 'pgtap_stats_read')::int,
            (select count(*) from public.deployment_stat_import_state where day = '2099-01-01')::int,
            (select count(*) from public.v_deployment_stat_coverage where metric_key = 'pgtap_stats_read')::int $$,
  $$ values (1, 1, 1) $$, 'the admin reads both tables and the coverage view');
select throws_ok($$ insert into public.deployment_stat_daily (day, metric_key, dim, value, source) values ('2099-01-02', 'pgtap_stats_read', '', 1, 'manual') $$,
  '42501', null, 'even an admin cannot insert from a session (writes go through the service role)');
select throws_ok($$ update public.deployment_stat_daily set value = 0 $$, '42501', null, 'even an admin cannot update deployment_stat_daily from a session');
select throws_ok($$ delete from public.deployment_stat_daily $$, '42501', null, 'even an admin cannot delete from deployment_stat_daily from a session');
select throws_ok($$ delete from public.deployment_stat_import_state $$,
  '42501', null, 'even an admin cannot delete from a session');

select set_config('request.jwt.claims', '{"sub":"a2a2a2a2-0000-4000-8000-0000000000a2","role":"authenticated"}', true);
select results_eq(
  $$ select (select count(*) from public.deployment_stat_daily where metric_key = 'pgtap_stats_read')::int,
            (select count(*) from public.deployment_stat_import_state where day = '2099-01-01')::int,
            (select count(*) from public.v_deployment_stat_coverage where metric_key = 'pgtap_stats_read')::int $$,
  $$ values (1, 1, 1) $$, 'a super_admin reads both tables and the coverage view');

select set_config('request.jwt.claims', '{"sub":"a2a2a2a2-0000-4000-8000-0000000000e1","role":"authenticated"}', true);
select results_eq(
  $$ select (select count(*) from public.deployment_stat_daily where metric_key = 'pgtap_stats_read')::int,
            (select count(*) from public.deployment_stat_import_state where day = '2099-01-01')::int,
            (select count(*) from public.v_deployment_stat_coverage where metric_key = 'pgtap_stats_read')::int $$,
  $$ values (1, 1, 1) $$, 'a department manager (admin tier, not the literal) reads both tables and the coverage view');

-- DENIED: everyone else (the grant exists, the policy filters every row). Counts, not throws: a denied read is an empty result.
select set_config('request.jwt.claims', '{"sub":"a2a2a2a2-0000-4000-8000-0000000000b1","role":"authenticated"}', true);
select results_eq(
  $$ select (select count(*) from public.deployment_stat_daily)::int, (select count(*) from public.deployment_stat_import_state)::int,
            (select count(*) from public.v_deployment_stat_coverage)::int $$,
  $$ values (0, 0, 0) $$, 'an SA reads nothing from either table or the view');
select set_config('request.jwt.claims', '{"sub":"a2a2a2a2-0000-4000-8000-0000000000c1","role":"authenticated"}', true);
select results_eq(
  $$ select (select count(*) from public.deployment_stat_daily)::int, (select count(*) from public.deployment_stat_import_state)::int,
            (select count(*) from public.v_deployment_stat_coverage)::int $$,
  $$ values (0, 0, 0) $$, 'a supervisor reads nothing from either table or the view');
select set_config('request.jwt.claims', '{"sub":"a2a2a2a2-0000-4000-8000-0000000000c2","role":"authenticated"}', true);
select results_eq(
  $$ select (select count(*) from public.deployment_stat_daily)::int, (select count(*) from public.deployment_stat_import_state)::int,
            (select count(*) from public.v_deployment_stat_coverage)::int $$,
  $$ values (0, 0, 0) $$, 'a deployment-section holder without an admin-tier role reads nothing from either table or the view');
select set_config('request.jwt.claims', '{"sub":"a2a2a2a2-0000-4000-8000-0000000000d1","role":"authenticated"}', true);
select results_eq(
  $$ select (select count(*) from public.deployment_stat_daily)::int, (select count(*) from public.deployment_stat_import_state)::int,
            (select count(*) from public.v_deployment_stat_coverage)::int $$,
  $$ values (0, 0, 0) $$, 'a guard reads nothing from either table or the view');
-- Inactive admin-tier accounts (is_active_user() gate: a live token must not outlive deactivation)
select set_config('request.jwt.claims', '{"sub":"a2a2a2a2-0000-4000-8000-0000000000f1","role":"authenticated"}', true);
select results_eq(
  $$ select (select count(*) from public.deployment_stat_daily)::int, (select count(*) from public.deployment_stat_import_state)::int,
            (select count(*) from public.v_deployment_stat_coverage)::int $$,
  $$ values (0, 0, 0) $$, 'an inactive literal admin reads nothing from either table or the view');
select set_config('request.jwt.claims', '{"sub":"a2a2a2a2-0000-4000-8000-0000000000f2","role":"authenticated"}', true);
select results_eq(
  $$ select (select count(*) from public.deployment_stat_daily)::int, (select count(*) from public.deployment_stat_import_state)::int,
            (select count(*) from public.v_deployment_stat_coverage)::int $$,
  $$ values (0, 0, 0) $$, 'an inactive department manager (admin tier) reads nothing from either table or the view');

-- DENIED: anonymous
reset role;
set local role anon;
select set_config('request.jwt.claims', '{"role":"anon"}', true);
select throws_ok($$ select 1 from public.deployment_stat_daily $$, '42501', null, 'anon cannot read deployment_stat_daily (no grant)');
select throws_ok($$ select 1 from public.deployment_stat_import_state $$, '42501', null, 'anon cannot read deployment_stat_import_state (no grant)');
select throws_ok($$ select 1 from public.v_deployment_stat_coverage $$, '42501', null, 'anon cannot read v_deployment_stat_coverage (no grant)');

-- SERVICE ROLE: bypasses RLS; reads and writes both tables
reset role;
set local role service_role;
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
select results_eq(
  $$ select (select count(*) from public.deployment_stat_daily where metric_key = 'pgtap_stats_read' and value = 7)::int,
            (select count(*) from public.deployment_stat_import_state where day = '2099-01-01')::int $$,
  $$ values (1, 1) $$, 'service_role reads both tables, and the admin session update and delete changed nothing');
select lives_ok(
  $$ with i as (insert into public.deployment_stat_daily (day, metric_key, dim, value, source) values ('2099-01-02', 'pgtap_stats_read', '', 1, 'manual') returning 1),
          u as (update public.deployment_stat_import_state set awaiting = false where day = '2099-01-01' returning 1)
     select (select count(*) from i), (select count(*) from u) $$,
  'service_role inserts and updates (the compute and manual-entry write path)');

-- CONTROL: put back the old USING (true) policy as the table owner; the supervisor now reads rows, so the deny assertions above bite.
reset role;
drop policy deployment_stat_daily_read on public.deployment_stat_daily;
create policy deployment_stat_daily_read on public.deployment_stat_daily for select to authenticated using (true);
drop policy deployment_stat_import_state_read on public.deployment_stat_import_state;
create policy deployment_stat_import_state_read on public.deployment_stat_import_state for select to authenticated using (true);
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"a2a2a2a2-0000-4000-8000-0000000000c1","role":"authenticated"}', true);
select results_eq(
  $$ select (select count(*) from public.deployment_stat_daily where metric_key = 'pgtap_stats_read')::int,
            (select count(*) from public.deployment_stat_import_state where day = '2099-01-01')::int $$,
  $$ values (2, 1) $$, 'control: with USING (true) back, a supervisor reads both tables (the deny assertions can fail)');
select set_config('request.jwt.claims', '{"sub":"a2a2a2a2-0000-4000-8000-0000000000d1","role":"authenticated"}', true);
select results_eq(
  $$ select (select count(*) from public.v_deployment_stat_coverage where metric_key = 'pgtap_stats_read')::int $$,
  $$ values (1) $$, 'control: with USING (true) back, a guard reads the coverage view too (it inherits the base policy)');

select * from finish();
rollback;
