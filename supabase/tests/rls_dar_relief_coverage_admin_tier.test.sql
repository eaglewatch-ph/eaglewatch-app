-- RLS proof for public.dar_relief_coverage after migration E of PR 4b (20261118120400_bulk_undo_lock_order_relief_rls.sql), executed as the REAL
-- session roles (`set local role` + request.jwt.claims). Run by `supabase test db`.
--   dar_relief_coverage_write_admin   (FOR ALL):  (SELECT is_active_user()) AND (SELECT is_admin_tier())  (was: the legacy literal profiles.roles @> ARRAY['admin'])
--   dar_relief_coverage_select_scoped (SELECT):   the same gate OR the supervisor-of-the-detachment OR the covering-supervisor branch (unchanged)
--   insert / update supervisor-or-coverage policies: untouched; there is no supervisor DELETE policy
--
-- Matrix (read, insert, update, delete), synthetic DAR entry + coverage row:
--   ALLOW all four  : ['admin'], ['super_admin'] only, ['department_manager'] only, ['super_admin','admin']
--   ALLOW r/i/u, no delete: the supervisor of the entry's detachment, an active covering supervisor (their own branches)
--   DENY (0 rows read, 42501 on insert, 0 rows updated / deleted): an inactive admin, department_manager, super_admin, supervisor of the
--        entry detachment and covering supervisor (the active-user gate wraps every branch of every policy), a supervisor with no link, a
--        guard;  anon: no grant at all (42501 on everything)
-- profiles_elevated_implies_admin (20261012200100) refuses an elevated role without the literal admin: dropped for this transaction only
-- (rolled back at the end) so the tier-without-literal fixtures can exist.
-- Synthetic fixtures only; everything rolls back.
begin;
create extension if not exists pgtap with schema extensions;
select plan(68);

insert into auth.users (id, email, aud, role) values
  ('a8a8a8a8-0000-4000-8000-0000000000a1', 'pgtap-drc-admin@pgtap.invalid', 'authenticated', 'authenticated'),
  ('a8a8a8a8-0000-4000-8000-0000000000a2', 'pgtap-drc-super@pgtap.invalid', 'authenticated', 'authenticated'),
  ('a8a8a8a8-0000-4000-8000-0000000000a3', 'pgtap-drc-dm@pgtap.invalid', 'authenticated', 'authenticated'),
  ('a8a8a8a8-0000-4000-8000-0000000000a4', 'pgtap-drc-both@pgtap.invalid', 'authenticated', 'authenticated'),
  ('a8a8a8a8-0000-4000-8000-0000000000c2', 'pgtap-drc-supdet@pgtap.invalid', 'authenticated', 'authenticated'),
  ('a8a8a8a8-0000-4000-8000-0000000000c3', 'pgtap-drc-cover@pgtap.invalid', 'authenticated', 'authenticated'),
  ('a8a8a8a8-0000-4000-8000-0000000000f1', 'pgtap-drc-inadm@pgtap.invalid', 'authenticated', 'authenticated'),
  ('a8a8a8a8-0000-4000-8000-0000000000f2', 'pgtap-drc-indm@pgtap.invalid', 'authenticated', 'authenticated'),
  ('a8a8a8a8-0000-4000-8000-0000000000f3', 'pgtap-drc-insup@pgtap.invalid', 'authenticated', 'authenticated'),
  ('a8a8a8a8-0000-4000-8000-0000000000f4', 'pgtap-drc-insupdet@pgtap.invalid', 'authenticated', 'authenticated'),
  ('a8a8a8a8-0000-4000-8000-0000000000f5', 'pgtap-drc-incover@pgtap.invalid', 'authenticated', 'authenticated'),
  ('a8a8a8a8-0000-4000-8000-0000000000c1', 'pgtap-drc-supno@pgtap.invalid', 'authenticated', 'authenticated'),
  ('a8a8a8a8-0000-4000-8000-0000000000d1', 'pgtap-drc-guard@pgtap.invalid', 'authenticated', 'authenticated');
alter table public.profiles drop constraint if exists profiles_elevated_implies_admin;
update public.profiles set roles = array['admin'], status = 'active' where id = 'a8a8a8a8-0000-4000-8000-0000000000a1';
update public.profiles set roles = array['super_admin'], status = 'active' where id = 'a8a8a8a8-0000-4000-8000-0000000000a2';
update public.profiles set roles = array['department_manager'], status = 'active' where id = 'a8a8a8a8-0000-4000-8000-0000000000a3';
update public.profiles set roles = array['super_admin', 'admin'], status = 'active' where id = 'a8a8a8a8-0000-4000-8000-0000000000a4';
update public.profiles set roles = array['supervisor'], status = 'active' where id = 'a8a8a8a8-0000-4000-8000-0000000000c2';
update public.profiles set roles = array['supervisor'], status = 'active' where id = 'a8a8a8a8-0000-4000-8000-0000000000c3';
update public.profiles set roles = array['admin'], status = 'inactive' where id = 'a8a8a8a8-0000-4000-8000-0000000000f1';
update public.profiles set roles = array['department_manager'], status = 'inactive' where id = 'a8a8a8a8-0000-4000-8000-0000000000f2';
update public.profiles set roles = array['super_admin'], status = 'inactive' where id = 'a8a8a8a8-0000-4000-8000-0000000000f3';
update public.profiles set roles = array['supervisor'], status = 'inactive' where id = 'a8a8a8a8-0000-4000-8000-0000000000f4';
update public.profiles set roles = array['supervisor'], status = 'inactive' where id = 'a8a8a8a8-0000-4000-8000-0000000000f5';
update public.profiles set roles = array['supervisor'], status = 'active' where id = 'a8a8a8a8-0000-4000-8000-0000000000c1';
update public.profiles set roles = array['guard'], status = 'active' where id = 'a8a8a8a8-0000-4000-8000-0000000000d1';

insert into public.clients (id, name) values ('c8c8c8c8-0000-4000-8000-000000000001', 'pgTAP DRC Client');
insert into public.detachments (id, name, area, city, client_id, start_date) values
  ('d8d8d8d8-0000-4000-8000-000000000001', 'pgTAP DRC D1', 'NCR', 'Pgtap City', 'c8c8c8c8-0000-4000-8000-000000000001', '2025-01-01'),
  ('d8d8d8d8-0000-4000-8000-000000000002', 'pgTAP DRC D2', 'NCR', 'Pgtap City', 'c8c8c8c8-0000-4000-8000-000000000001', '2025-01-01');
insert into public.detachment_posts (id, detachment_id, post_code, post_name) values
  ('b8b8b8b8-0000-4000-8000-000000000001', 'd8d8d8d8-0000-4000-8000-000000000001', 'P1', 'Post 1');
-- the DAR entry sits at D1; the relief guard is lent from D2; one supervisor employee per linked account
insert into public.employees (id, employee_type, status, detachment_id, user_id) values
  ('e8e8e8e8-0000-4000-8000-000000000001', 'guard',      'on_duty', 'd8d8d8d8-0000-4000-8000-000000000002', null),
  ('e8e8e8e8-0000-4000-8000-0000000000c2', 'supervisor', 'on_duty', 'd8d8d8d8-0000-4000-8000-000000000001', 'a8a8a8a8-0000-4000-8000-0000000000c2'),
  ('e8e8e8e8-0000-4000-8000-0000000000c3', 'supervisor', 'on_duty', 'd8d8d8d8-0000-4000-8000-000000000001', 'a8a8a8a8-0000-4000-8000-0000000000c3'),
  ('e8e8e8e8-0000-4000-8000-0000000000f4', 'supervisor', 'on_duty', 'd8d8d8d8-0000-4000-8000-000000000001', 'a8a8a8a8-0000-4000-8000-0000000000f4'),
  ('e8e8e8e8-0000-4000-8000-0000000000f5', 'supervisor', 'on_duty', 'd8d8d8d8-0000-4000-8000-000000000001', 'a8a8a8a8-0000-4000-8000-0000000000f5');
insert into public.detachment_supervisors (detachment_id, employee_id) values
  ('d8d8d8d8-0000-4000-8000-000000000001', 'e8e8e8e8-0000-4000-8000-0000000000c2'),
  ('d8d8d8d8-0000-4000-8000-000000000001', 'e8e8e8e8-0000-4000-8000-0000000000f4');
-- window capped at 60 days (dar_supervisor_coverage_max_60_days, 20270120100300); it still holds the entry's work_date
insert into public.dar_supervisor_coverage (detachment_id, covering_employee_id, covering_from, covering_until)
  values ('d8d8d8d8-0000-4000-8000-000000000001', 'e8e8e8e8-0000-4000-8000-0000000000c3', '2026-10-01', '2026-11-29'),
         ('d8d8d8d8-0000-4000-8000-000000000001', 'e8e8e8e8-0000-4000-8000-0000000000f5', '2026-10-01', '2026-11-29');
insert into public.dar_entries (id, detachment_id, post_id, work_date, shift, status_code, draft_or_submitted)
  values ('d9d9d9d9-0000-4000-8000-000000000001', 'd8d8d8d8-0000-4000-8000-000000000001', 'b8b8b8b8-0000-4000-8000-000000000001', '2026-11-01', 'DS', 'present', 'draft');
-- the coverage row every actor tries to read, update and delete
insert into public.dar_relief_coverage (id, dar_entry_id, relief_guard_id, source_detachment_id, relief_arrived_at, notes)
  values ('c9c9c9c9-0000-4000-8000-000000000001', 'd9d9d9d9-0000-4000-8000-000000000001', 'e8e8e8e8-0000-4000-8000-000000000001',
          'd8d8d8d8-0000-4000-8000-000000000002', '2026-11-01T08:00:00+08', 'seed');

select is((select relrowsecurity from pg_class where oid = 'public.dar_relief_coverage'::regclass), true, 'row level security is enabled on dar_relief_coverage');
select is((select count(*)::int from pg_policies where schemaname = 'public' and tablename = 'dar_relief_coverage'), 4, 'dar_relief_coverage has exactly the four policies');
select is((select count(*)::int from pg_policies where schemaname = 'public' and tablename = 'dar_relief_coverage' and policyname = 'dar_relief_coverage_write_admin'
            and cmd = 'ALL' and roles = array['authenticated']::name[]
            and qual like '%is_active_user%' and qual like '%is_admin_tier%' and with_check like '%is_active_user%' and with_check like '%is_admin_tier%'), 1,
  'the write policy is FOR ALL TO authenticated and gates both USING and WITH CHECK on the active admin tier helpers');
select is((select count(*)::int from pg_policies where schemaname = 'public' and tablename = 'dar_relief_coverage' and policyname = 'dar_relief_coverage_select_scoped'
            and cmd = 'SELECT' and qual like '%is_active_user%' and qual like '%is_admin_tier%'), 1,
  'the select policy gates on the active admin tier helpers');
select is((select count(*)::int from pg_policies where schemaname = 'public' and tablename = 'dar_relief_coverage' and policyname = 'dar_relief_coverage_select_scoped'
            and qual like '%detachment_supervisors%' and qual like '%dar_supervisor_coverage%' and qual like '%revoked_at IS NULL%' and qual like '%covering_until%'), 1,
  'the select policy keeps the supervisor and covering-supervisor branches');
select is((select count(*)::int from pg_policies where schemaname = 'public' and tablename = 'dar_relief_coverage'
            and (coalesce(qual, '') like '%ARRAY[''admin''%' or coalesce(with_check, '') like '%ARRAY[''admin''%')), 0,
  'no dar_relief_coverage policy text contains ARRAY[''admin'' any more (qual and with_check)');
select is((select count(*)::int from pg_policies where schemaname = 'public' and tablename = 'dar_relief_coverage' and policyname like '%supervisor_or_coverage'), 2,
  'the insert and update supervisor-or-coverage policies are still there');
select is((select 'admin' = any(roles) from public.profiles where id = 'a8a8a8a8-0000-4000-8000-0000000000a2'), false, 'fixture: the super_admin account lacks the literal admin role');
select is((select 'admin' = any(roles) from public.profiles where id = 'a8a8a8a8-0000-4000-8000-0000000000a3'), false, 'fixture: the department_manager account lacks the literal admin role');
select ok(has_table_privilege('authenticated', 'public.dar_relief_coverage', 'SELECT, INSERT, UPDATE, DELETE') and not has_table_privilege('anon', 'public.dar_relief_coverage', 'SELECT'),
  'authenticated keeps its four table privileges, anon holds none (the matrix below tests the policies, not the grants)');

-- an active literal admin (admin, active)
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"a8a8a8a8-0000-4000-8000-0000000000a1","role":"authenticated"}', true);
select results_eq($$ select (select count(*) from public.dar_relief_coverage where id = 'c9c9c9c9-0000-4000-8000-000000000001')::int $$, $$ values (1) $$, 'an active literal admin: reads the coverage row');
select lives_ok($$ insert into public.dar_relief_coverage (dar_entry_id, relief_guard_id, source_detachment_id, relief_arrived_at, notes) values ('d9d9d9d9-0000-4000-8000-000000000001', 'e8e8e8e8-0000-4000-8000-000000000001', 'd8d8d8d8-0000-4000-8000-000000000002', '2026-11-01T11:00:00+08', 'ins-admin') $$, 'an active literal admin: inserts a coverage row');
select results_eq($$ with u as (update public.dar_relief_coverage set notes = 'upd-admin' where id = 'c9c9c9c9-0000-4000-8000-000000000001' returning 1) select count(*)::int from u $$, $$ values (1) $$, 'an active literal admin: updates the coverage row');
select results_eq($$ with d as (delete from public.dar_relief_coverage where notes = 'ins-admin' returning 1) select count(*)::int from d $$, $$ values (1) $$, 'an active literal admin: deletes the row it inserted');
reset role;

-- a super_admin WITHOUT the literal admin (super, active)
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"a8a8a8a8-0000-4000-8000-0000000000a2","role":"authenticated"}', true);
select results_eq($$ select (select count(*) from public.dar_relief_coverage where id = 'c9c9c9c9-0000-4000-8000-000000000001')::int $$, $$ values (1) $$, 'a super_admin WITHOUT the literal admin: reads the coverage row');
select lives_ok($$ insert into public.dar_relief_coverage (dar_entry_id, relief_guard_id, source_detachment_id, relief_arrived_at, notes) values ('d9d9d9d9-0000-4000-8000-000000000001', 'e8e8e8e8-0000-4000-8000-000000000001', 'd8d8d8d8-0000-4000-8000-000000000002', '2026-11-01T12:00:00+08', 'ins-super') $$, 'a super_admin WITHOUT the literal admin: inserts a coverage row');
select results_eq($$ with u as (update public.dar_relief_coverage set notes = 'upd-super' where id = 'c9c9c9c9-0000-4000-8000-000000000001' returning 1) select count(*)::int from u $$, $$ values (1) $$, 'a super_admin WITHOUT the literal admin: updates the coverage row');
select results_eq($$ with d as (delete from public.dar_relief_coverage where notes = 'ins-super' returning 1) select count(*)::int from d $$, $$ values (1) $$, 'a super_admin WITHOUT the literal admin: deletes the row it inserted');
reset role;

-- a department_manager WITHOUT the literal admin (dm, active)
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"a8a8a8a8-0000-4000-8000-0000000000a3","role":"authenticated"}', true);
select results_eq($$ select (select count(*) from public.dar_relief_coverage where id = 'c9c9c9c9-0000-4000-8000-000000000001')::int $$, $$ values (1) $$, 'a department_manager WITHOUT the literal admin: reads the coverage row');
select lives_ok($$ insert into public.dar_relief_coverage (dar_entry_id, relief_guard_id, source_detachment_id, relief_arrived_at, notes) values ('d9d9d9d9-0000-4000-8000-000000000001', 'e8e8e8e8-0000-4000-8000-000000000001', 'd8d8d8d8-0000-4000-8000-000000000002', '2026-11-01T13:00:00+08', 'ins-dm') $$, 'a department_manager WITHOUT the literal admin: inserts a coverage row');
select results_eq($$ with u as (update public.dar_relief_coverage set notes = 'upd-dm' where id = 'c9c9c9c9-0000-4000-8000-000000000001' returning 1) select count(*)::int from u $$, $$ values (1) $$, 'a department_manager WITHOUT the literal admin: updates the coverage row');
select results_eq($$ with d as (delete from public.dar_relief_coverage where notes = 'ins-dm' returning 1) select count(*)::int from d $$, $$ values (1) $$, 'a department_manager WITHOUT the literal admin: deletes the row it inserted');
reset role;

-- a super_admin with the literal admin (both, active)
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"a8a8a8a8-0000-4000-8000-0000000000a4","role":"authenticated"}', true);
select results_eq($$ select (select count(*) from public.dar_relief_coverage where id = 'c9c9c9c9-0000-4000-8000-000000000001')::int $$, $$ values (1) $$, 'a super_admin with the literal admin: reads the coverage row');
select lives_ok($$ insert into public.dar_relief_coverage (dar_entry_id, relief_guard_id, source_detachment_id, relief_arrived_at, notes) values ('d9d9d9d9-0000-4000-8000-000000000001', 'e8e8e8e8-0000-4000-8000-000000000001', 'd8d8d8d8-0000-4000-8000-000000000002', '2026-11-01T14:00:00+08', 'ins-both') $$, 'a super_admin with the literal admin: inserts a coverage row');
select results_eq($$ with u as (update public.dar_relief_coverage set notes = 'upd-both' where id = 'c9c9c9c9-0000-4000-8000-000000000001' returning 1) select count(*)::int from u $$, $$ values (1) $$, 'a super_admin with the literal admin: updates the coverage row');
select results_eq($$ with d as (delete from public.dar_relief_coverage where notes = 'ins-both' returning 1) select count(*)::int from d $$, $$ values (1) $$, 'a super_admin with the literal admin: deletes the row it inserted');
reset role;

-- the supervisor of the entry detachment (supdet, active)
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"a8a8a8a8-0000-4000-8000-0000000000c2","role":"authenticated"}', true);
select results_eq($$ select (select count(*) from public.dar_relief_coverage where id = 'c9c9c9c9-0000-4000-8000-000000000001')::int $$, $$ values (1) $$, 'the supervisor of the entry detachment: reads the coverage row');
select lives_ok($$ insert into public.dar_relief_coverage (dar_entry_id, relief_guard_id, source_detachment_id, relief_arrived_at, notes) values ('d9d9d9d9-0000-4000-8000-000000000001', 'e8e8e8e8-0000-4000-8000-000000000001', 'd8d8d8d8-0000-4000-8000-000000000002', '2026-11-01T15:00:00+08', 'ins-supdet') $$, 'the supervisor of the entry detachment: inserts a coverage row');
select results_eq($$ with u as (update public.dar_relief_coverage set notes = 'upd-supdet' where id = 'c9c9c9c9-0000-4000-8000-000000000001' returning 1) select count(*)::int from u $$, $$ values (1) $$, 'the supervisor of the entry detachment: updates the coverage row');
select results_eq($$ with d as (delete from public.dar_relief_coverage where id = 'c9c9c9c9-0000-4000-8000-000000000001' returning 1) select count(*)::int from d $$, $$ values (0) $$, 'the supervisor of the entry detachment: cannot delete (no supervisor DELETE policy): 0 rows');
reset role;

-- an active covering supervisor (cover, active)
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"a8a8a8a8-0000-4000-8000-0000000000c3","role":"authenticated"}', true);
select results_eq($$ select (select count(*) from public.dar_relief_coverage where id = 'c9c9c9c9-0000-4000-8000-000000000001')::int $$, $$ values (1) $$, 'an active covering supervisor: reads the coverage row');
select lives_ok($$ insert into public.dar_relief_coverage (dar_entry_id, relief_guard_id, source_detachment_id, relief_arrived_at, notes) values ('d9d9d9d9-0000-4000-8000-000000000001', 'e8e8e8e8-0000-4000-8000-000000000001', 'd8d8d8d8-0000-4000-8000-000000000002', '2026-11-01T16:00:00+08', 'ins-cover') $$, 'an active covering supervisor: inserts a coverage row');
select results_eq($$ with u as (update public.dar_relief_coverage set notes = 'upd-cover' where id = 'c9c9c9c9-0000-4000-8000-000000000001' returning 1) select count(*)::int from u $$, $$ values (1) $$, 'an active covering supervisor: updates the coverage row');
select results_eq($$ with d as (delete from public.dar_relief_coverage where id = 'c9c9c9c9-0000-4000-8000-000000000001' returning 1) select count(*)::int from d $$, $$ values (0) $$, 'an active covering supervisor: cannot delete (no supervisor DELETE policy): 0 rows');
reset role;

-- an inactive literal admin (inadm, inactive)
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"a8a8a8a8-0000-4000-8000-0000000000f1","role":"authenticated"}', true);
select results_eq($$ select (select count(*) from public.dar_relief_coverage where id = 'c9c9c9c9-0000-4000-8000-000000000001')::int $$, $$ values (0) $$, 'an inactive literal admin: reads nothing');
select throws_ok($$ insert into public.dar_relief_coverage (dar_entry_id, relief_guard_id, source_detachment_id, relief_arrived_at, notes) values ('d9d9d9d9-0000-4000-8000-000000000001', 'e8e8e8e8-0000-4000-8000-000000000001', 'd8d8d8d8-0000-4000-8000-000000000002', '2026-11-01T17:00:00+08', 'ins-inadm') $$, '42501', null, 'an inactive literal admin: insert refused (42501)');
select results_eq($$ with u as (update public.dar_relief_coverage set notes = 'upd-inadm' where id = 'c9c9c9c9-0000-4000-8000-000000000001' returning 1) select count(*)::int from u $$, $$ values (0) $$, 'an inactive literal admin: updates 0 rows');
select results_eq($$ with d as (delete from public.dar_relief_coverage where id = 'c9c9c9c9-0000-4000-8000-000000000001' returning 1) select count(*)::int from d $$, $$ values (0) $$, 'an inactive literal admin: deletes 0 rows');
reset role;

-- an inactive department_manager (indm, inactive)
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"a8a8a8a8-0000-4000-8000-0000000000f2","role":"authenticated"}', true);
select results_eq($$ select (select count(*) from public.dar_relief_coverage where id = 'c9c9c9c9-0000-4000-8000-000000000001')::int $$, $$ values (0) $$, 'an inactive department_manager: reads nothing');
select throws_ok($$ insert into public.dar_relief_coverage (dar_entry_id, relief_guard_id, source_detachment_id, relief_arrived_at, notes) values ('d9d9d9d9-0000-4000-8000-000000000001', 'e8e8e8e8-0000-4000-8000-000000000001', 'd8d8d8d8-0000-4000-8000-000000000002', '2026-11-01T18:00:00+08', 'ins-indm') $$, '42501', null, 'an inactive department_manager: insert refused (42501)');
select results_eq($$ with u as (update public.dar_relief_coverage set notes = 'upd-indm' where id = 'c9c9c9c9-0000-4000-8000-000000000001' returning 1) select count(*)::int from u $$, $$ values (0) $$, 'an inactive department_manager: updates 0 rows');
select results_eq($$ with d as (delete from public.dar_relief_coverage where id = 'c9c9c9c9-0000-4000-8000-000000000001' returning 1) select count(*)::int from d $$, $$ values (0) $$, 'an inactive department_manager: deletes 0 rows');
reset role;

-- an inactive super_admin (insup, inactive)
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"a8a8a8a8-0000-4000-8000-0000000000f3","role":"authenticated"}', true);
select results_eq($$ select (select count(*) from public.dar_relief_coverage where id = 'c9c9c9c9-0000-4000-8000-000000000001')::int $$, $$ values (0) $$, 'an inactive super_admin: reads nothing');
select throws_ok($$ insert into public.dar_relief_coverage (dar_entry_id, relief_guard_id, source_detachment_id, relief_arrived_at, notes) values ('d9d9d9d9-0000-4000-8000-000000000001', 'e8e8e8e8-0000-4000-8000-000000000001', 'd8d8d8d8-0000-4000-8000-000000000002', '2026-11-01T19:00:00+08', 'ins-insup') $$, '42501', null, 'an inactive super_admin: insert refused (42501)');
select results_eq($$ with u as (update public.dar_relief_coverage set notes = 'upd-insup' where id = 'c9c9c9c9-0000-4000-8000-000000000001' returning 1) select count(*)::int from u $$, $$ values (0) $$, 'an inactive super_admin: updates 0 rows');
select results_eq($$ with d as (delete from public.dar_relief_coverage where id = 'c9c9c9c9-0000-4000-8000-000000000001' returning 1) select count(*)::int from d $$, $$ values (0) $$, 'an inactive super_admin: deletes 0 rows');
reset role;

-- an inactive supervisor of the entry detachment (insupdet, inactive)
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"a8a8a8a8-0000-4000-8000-0000000000f4","role":"authenticated"}', true);
select results_eq($$ select (select count(*) from public.dar_relief_coverage where id = 'c9c9c9c9-0000-4000-8000-000000000001')::int $$, $$ values (0) $$, 'an inactive supervisor of the entry detachment: reads nothing');
select throws_ok($$ insert into public.dar_relief_coverage (dar_entry_id, relief_guard_id, source_detachment_id, relief_arrived_at, notes) values ('d9d9d9d9-0000-4000-8000-000000000001', 'e8e8e8e8-0000-4000-8000-000000000001', 'd8d8d8d8-0000-4000-8000-000000000002', '2026-11-01T10:00:00+08', 'ins-insupdet') $$, '42501', null, 'an inactive supervisor of the entry detachment: insert refused (42501)');
select results_eq($$ with u as (update public.dar_relief_coverage set notes = 'upd-insupdet' where id = 'c9c9c9c9-0000-4000-8000-000000000001' returning 1) select count(*)::int from u $$, $$ values (0) $$, 'an inactive supervisor of the entry detachment: updates 0 rows');
select results_eq($$ with d as (delete from public.dar_relief_coverage where id = 'c9c9c9c9-0000-4000-8000-000000000001' returning 1) select count(*)::int from d $$, $$ values (0) $$, 'an inactive supervisor of the entry detachment: deletes 0 rows');
reset role;

-- an inactive covering supervisor (incover, inactive)
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"a8a8a8a8-0000-4000-8000-0000000000f5","role":"authenticated"}', true);
select results_eq($$ select (select count(*) from public.dar_relief_coverage where id = 'c9c9c9c9-0000-4000-8000-000000000001')::int $$, $$ values (0) $$, 'an inactive covering supervisor: reads nothing');
select throws_ok($$ insert into public.dar_relief_coverage (dar_entry_id, relief_guard_id, source_detachment_id, relief_arrived_at, notes) values ('d9d9d9d9-0000-4000-8000-000000000001', 'e8e8e8e8-0000-4000-8000-000000000001', 'd8d8d8d8-0000-4000-8000-000000000002', '2026-11-01T11:00:00+08', 'ins-incover') $$, '42501', null, 'an inactive covering supervisor: insert refused (42501)');
select results_eq($$ with u as (update public.dar_relief_coverage set notes = 'upd-incover' where id = 'c9c9c9c9-0000-4000-8000-000000000001' returning 1) select count(*)::int from u $$, $$ values (0) $$, 'an inactive covering supervisor: updates 0 rows');
select results_eq($$ with d as (delete from public.dar_relief_coverage where id = 'c9c9c9c9-0000-4000-8000-000000000001' returning 1) select count(*)::int from d $$, $$ values (0) $$, 'an inactive covering supervisor: deletes 0 rows');
reset role;

-- a supervisor with no link to the entry detachment (supno, active)
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"a8a8a8a8-0000-4000-8000-0000000000c1","role":"authenticated"}', true);
select results_eq($$ select (select count(*) from public.dar_relief_coverage where id = 'c9c9c9c9-0000-4000-8000-000000000001')::int $$, $$ values (0) $$, 'a supervisor with no link to the entry detachment: reads nothing');
select throws_ok($$ insert into public.dar_relief_coverage (dar_entry_id, relief_guard_id, source_detachment_id, relief_arrived_at, notes) values ('d9d9d9d9-0000-4000-8000-000000000001', 'e8e8e8e8-0000-4000-8000-000000000001', 'd8d8d8d8-0000-4000-8000-000000000002', '2026-11-01T12:00:00+08', 'ins-supno') $$, '42501', null, 'a supervisor with no link to the entry detachment: insert refused (42501)');
select results_eq($$ with u as (update public.dar_relief_coverage set notes = 'upd-supno' where id = 'c9c9c9c9-0000-4000-8000-000000000001' returning 1) select count(*)::int from u $$, $$ values (0) $$, 'a supervisor with no link to the entry detachment: updates 0 rows');
select results_eq($$ with d as (delete from public.dar_relief_coverage where id = 'c9c9c9c9-0000-4000-8000-000000000001' returning 1) select count(*)::int from d $$, $$ values (0) $$, 'a supervisor with no link to the entry detachment: deletes 0 rows');
reset role;

-- a guard (guard, active)
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"a8a8a8a8-0000-4000-8000-0000000000d1","role":"authenticated"}', true);
select results_eq($$ select (select count(*) from public.dar_relief_coverage where id = 'c9c9c9c9-0000-4000-8000-000000000001')::int $$, $$ values (0) $$, 'a guard: reads nothing');
select throws_ok($$ insert into public.dar_relief_coverage (dar_entry_id, relief_guard_id, source_detachment_id, relief_arrived_at, notes) values ('d9d9d9d9-0000-4000-8000-000000000001', 'e8e8e8e8-0000-4000-8000-000000000001', 'd8d8d8d8-0000-4000-8000-000000000002', '2026-11-01T13:00:00+08', 'ins-guard') $$, '42501', null, 'a guard: insert refused (42501)');
select results_eq($$ with u as (update public.dar_relief_coverage set notes = 'upd-guard' where id = 'c9c9c9c9-0000-4000-8000-000000000001' returning 1) select count(*)::int from u $$, $$ values (0) $$, 'a guard: updates 0 rows');
select results_eq($$ with d as (delete from public.dar_relief_coverage where id = 'c9c9c9c9-0000-4000-8000-000000000001' returning 1) select count(*)::int from d $$, $$ values (0) $$, 'a guard: deletes 0 rows');
reset role;

-- anon: no grant at all
set local role anon;
select set_config('request.jwt.claims', '', true);
select throws_ok($$ select count(*) from public.dar_relief_coverage $$, '42501', null, 'anon: cannot read (42501)');
select throws_ok($$ insert into public.dar_relief_coverage (dar_entry_id, relief_guard_id, source_detachment_id, relief_arrived_at) values ('d9d9d9d9-0000-4000-8000-000000000001', 'e8e8e8e8-0000-4000-8000-000000000001', 'd8d8d8d8-0000-4000-8000-000000000002', now()) $$, '42501', null, 'anon: cannot insert (42501)');
select throws_ok($$ update public.dar_relief_coverage set notes = 'anon' $$, '42501', null, 'anon: cannot update (42501)');
select throws_ok($$ delete from public.dar_relief_coverage $$, '42501', null, 'anon: cannot delete (42501)');
reset role;
-- the seed row survived every denied attempt and carries the last allowed update

select is((select count(*)::int from public.dar_relief_coverage where id = 'c9c9c9c9-0000-4000-8000-000000000001'), 1, 'the seed row is still there after the whole matrix');
select is((select count(*)::int from public.dar_relief_coverage where notes like 'ins-%'), 2, 'only the two supervisor inserts remain (the four tier actors deleted their own); no denied actor inserted anything');

select * from finish();
rollback;
