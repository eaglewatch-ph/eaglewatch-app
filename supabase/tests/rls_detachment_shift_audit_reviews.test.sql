-- RLS proof for public.detachment_shift_audit_reviews (the "someone looked at this shift-time change" ledger), executed as
-- the real session roles (`set local role` + request.jwt.claims). Run by `supabase test db` (scripts/verify.mjs `db` step).
--   select : active admin tier only  ((SELECT public.is_active_user()) AND (SELECT public.is_admin_tier()))
--   writes : none for sessions (no policy AND no INSERT/UPDATE/DELETE grant) - the app writes with the service role after its gates
--   anon   : holds no grant at all
-- Synthetic fixtures only; everything rolls back.
begin;
create extension if not exists pgtap with schema extensions;
select plan(18);

insert into auth.users (id, email, aud, role) values
  ('a1a1a1a1-0000-4000-8000-0000000000a1', 'pgtap-rev-admin@pgtap.invalid', 'authenticated', 'authenticated'),
  ('a1a1a1a1-0000-4000-8000-0000000000b1', 'pgtap-rev-sa@pgtap.invalid',    'authenticated', 'authenticated'),
  ('a1a1a1a1-0000-4000-8000-0000000000c1', 'pgtap-rev-sup@pgtap.invalid',   'authenticated', 'authenticated'),
  ('a1a1a1a1-0000-4000-8000-0000000000d1', 'pgtap-rev-guard@pgtap.invalid', 'authenticated', 'authenticated'),
  ('a1a1a1a1-0000-4000-8000-0000000000e1', 'pgtap-rev-dm@pgtap.invalid',    'authenticated', 'authenticated'),
  ('a1a1a1a1-0000-4000-8000-0000000000f1', 'pgtap-rev-admin-inactive@pgtap.invalid', 'authenticated', 'authenticated'),
  ('a1a1a1a1-0000-4000-8000-0000000000f2', 'pgtap-rev-dm-inactive@pgtap.invalid',    'authenticated', 'authenticated');
update public.profiles set roles = array['admin'],              status = 'active' where id = 'a1a1a1a1-0000-4000-8000-0000000000a1';
update public.profiles set roles = array['guard', 'sa'],        status = 'active' where id = 'a1a1a1a1-0000-4000-8000-0000000000b1';
update public.profiles set roles = array['supervisor'],         status = 'active' where id = 'a1a1a1a1-0000-4000-8000-0000000000c1';
update public.profiles set roles = array['guard'],              status = 'active' where id = 'a1a1a1a1-0000-4000-8000-0000000000d1';
-- profiles_elevated_implies_admin (20261012200100) refuses an elevated role without the literal 'admin', which would make the
-- department manager below indistinguishable from the literal admin. Drop it for this transaction only (rolled back at the end;
-- harmless if the retirement project has already removed it) so the fixture really lacks 'admin'.
alter table public.profiles drop constraint if exists profiles_elevated_implies_admin;
-- constraint absent from here on
update public.profiles set roles = array['department_manager'], status = 'active' where id = 'a1a1a1a1-0000-4000-8000-0000000000e1';
update public.profiles set roles = array['admin'],              status = 'inactive' where id = 'a1a1a1a1-0000-4000-8000-0000000000f1';
update public.profiles set roles = array['department_manager'], status = 'inactive' where id = 'a1a1a1a1-0000-4000-8000-0000000000f2';

insert into public.detachments (id, name, area, city)
values ('d1d1d1d1-0000-4000-8000-000000000001', 'pgTAP review detachment', 'NCR', 'Pgtap City');
-- The snapshot trigger writes one detachment_shift_audit row for this change.
update public.detachments set duty_ds_start = '07:00' where id = 'd1d1d1d1-0000-4000-8000-000000000001';
insert into public.detachment_shift_audit_reviews (audit_id, reviewed_by)
select id, 'a1a1a1a1-0000-4000-8000-0000000000a1' from public.detachment_shift_audit
where detachment_id = 'd1d1d1d1-0000-4000-8000-000000000001';

select is((select relrowsecurity from pg_class where oid = 'public.detachment_shift_audit_reviews'::regclass),
  true, 'row level security is enabled on detachment_shift_audit_reviews');
select is((select count(*)::int from pg_policies where schemaname = 'public' and tablename = 'detachment_shift_audit_reviews'
             and qual like '%is_admin_tier%'), 1, 'the one policy gates on the admin tier helper, not the literal');
select is((select count(*)::int from pg_policies where schemaname = 'public' and tablename = 'detachment_shift_audit_reviews'),
  1, 'the table has exactly one policy in total (no write policy)');
select is((select 'admin' = any(roles) from public.profiles where id = 'a1a1a1a1-0000-4000-8000-0000000000e1'),
  false, 'the department manager fixture lacks the literal admin role');
select ok(has_table_privilege('service_role', 'public.detachment_shift_audit_reviews', 'INSERT'),
  'service_role holds INSERT (the mark server action writes through it)');
select ok(has_table_privilege('service_role', 'public.detachment_shift_audit_reviews', 'DELETE'),
  'service_role holds DELETE (the undo server action writes through it)');

-- ALLOWED: admin tier
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"a1a1a1a1-0000-4000-8000-0000000000a1","role":"authenticated"}', true);
select results_eq(
  $$ select count(*)::int from public.detachment_shift_audit_reviews $$,
  $$ values (1) $$, 'the admin reads the review rows');
select throws_ok(
  $$ insert into public.detachment_shift_audit_reviews (audit_id) select id from public.detachment_shift_audit limit 1 $$,
  '42501', null, 'even an admin cannot insert from a session (writes go through the service role)');
select throws_ok(
  $$ update public.detachment_shift_audit_reviews set reviewed_at = now() $$,
  '42501', null, 'even an admin cannot update from a session');
select throws_ok(
  $$ delete from public.detachment_shift_audit_reviews $$,
  '42501', null, 'even an admin cannot delete from a session');

-- ALLOWED: a non-literal admin-tier role
select set_config('request.jwt.claims', '{"sub":"a1a1a1a1-0000-4000-8000-0000000000e1","role":"authenticated"}', true);
select results_eq(
  $$ select count(*)::int from public.detachment_shift_audit_reviews $$,
  $$ values (1) $$, 'a department manager (admin tier, not the literal) reads the review rows');

-- DENIED: inactive admin-tier accounts (owner decision 8: is_active_user() gate; a live token must not outlive deactivation)
select set_config('request.jwt.claims', '{"sub":"a1a1a1a1-0000-4000-8000-0000000000f1","role":"authenticated"}', true);
select is_empty($$ select 1 from public.detachment_shift_audit_reviews $$, 'an inactive literal admin reads no review rows');
select set_config('request.jwt.claims', '{"sub":"a1a1a1a1-0000-4000-8000-0000000000f2","role":"authenticated"}', true);
select is_empty($$ select 1 from public.detachment_shift_audit_reviews $$, 'an inactive department manager (admin tier) reads no review rows');
select set_config('request.jwt.claims', '{"sub":"a1a1a1a1-0000-4000-8000-0000000000a1","role":"authenticated"}', true);
select results_eq(
  $$ select count(*)::int from public.detachment_shift_audit_reviews $$,
  $$ values (1) $$, 'the active admin still reads the review rows');

-- DENIED: SA, supervisor, guard read nothing (the grant exists, the policy filters every row)
select set_config('request.jwt.claims', '{"sub":"a1a1a1a1-0000-4000-8000-0000000000b1","role":"authenticated"}', true);
select is_empty($$ select 1 from public.detachment_shift_audit_reviews $$, 'an SA reads no review rows');
select set_config('request.jwt.claims', '{"sub":"a1a1a1a1-0000-4000-8000-0000000000c1","role":"authenticated"}', true);
select is_empty($$ select 1 from public.detachment_shift_audit_reviews $$, 'a supervisor reads no review rows');
select set_config('request.jwt.claims', '{"sub":"a1a1a1a1-0000-4000-8000-0000000000d1","role":"authenticated"}', true);
select is_empty($$ select 1 from public.detachment_shift_audit_reviews $$, 'a guard reads no review rows');

-- DENIED: anonymous
reset role;
set local role anon;
select set_config('request.jwt.claims', '{"role":"anon"}', true);
select throws_ok($$ select 1 from public.detachment_shift_audit_reviews $$, '42501', null, 'anon cannot read the table (no grant)');

select * from finish();
rollback;
