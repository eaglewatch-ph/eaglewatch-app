-- Proof for #1855 (migration 20261113110000_sa_accessibility_reports_read_only): public.sa_accessibility_reports is READ-ONLY for every
-- session role, executed as the real roles (`set local role` + request.jwt.claims) against the fully replayed schema. Run by `supabase test db`.
--   * catalog: the only policy left is the SELECT policy; authenticated holds exactly SELECT; anon and PUBLIC hold nothing; service_role keeps ALL
--   * SELECT still works through "accessibility: read own or higher": the filer, a linked login, a supervisor and the admin tier read; an unrelated
--     SA and an inactive login read nothing; anon is refused at the grant
--   * INSERT / UPDATE / DELETE are refused at the GRANT ("permission denied for table", not an RLS violation) for an SA, a linked login, a
--     supervisor and the admin tier; the admin (who used to hold the UPDATE policy) is refused too; service_role still writes
-- Read-backs run as the privileged connection, so a row counts only if it really landed / survived.
-- Synthetic fixtures only (.invalid addresses, fixed UUIDs); everything rolls back.
begin;
create extension if not exists pgtap with schema extensions;
select plan(36);

-- ---- fixtures, created as the privileged connection ------------------------------------------------------------------
insert into auth.users (id, email, aud, role) values
  ('f1550000-0000-4000-8000-0000000000a1', 'pgtap-1855-sa@pgtap.invalid',       'authenticated', 'authenticated'),
  ('f1550000-0000-4000-8000-0000000000a2', 'pgtap-1855-linked@pgtap.invalid',   'authenticated', 'authenticated'),
  ('f1550000-0000-4000-8000-0000000000a3', 'pgtap-1855-other@pgtap.invalid',    'authenticated', 'authenticated'),
  ('f1550000-0000-4000-8000-0000000000a4', 'pgtap-1855-admin@pgtap.invalid',    'authenticated', 'authenticated'),
  ('f1550000-0000-4000-8000-0000000000a5', 'pgtap-1855-sup@pgtap.invalid',      'authenticated', 'authenticated'),
  ('f1550000-0000-4000-8000-0000000000a6', 'pgtap-1855-inactive@pgtap.invalid', 'authenticated', 'authenticated');
update public.profiles set roles = array['sa'], status = 'active'
 where id in ('f1550000-0000-4000-8000-0000000000a1', 'f1550000-0000-4000-8000-0000000000a2', 'f1550000-0000-4000-8000-0000000000a3');
update public.profiles set roles = array['sa'], status = 'inactive' where id = 'f1550000-0000-4000-8000-0000000000a6';
update public.profiles set roles = array['supervisor'], status = 'active' where id = 'f1550000-0000-4000-8000-0000000000a5';
-- profiles_elevated_implies_admin: super_admin must carry admin
update public.profiles set roles = array['super_admin', 'admin'], status = 'active' where id = 'f1550000-0000-4000-8000-0000000000a4';

-- E1: SA with a primary login (a1).  E2: SA reachable only through a linked login (a2).  E3: another SA (a3).
insert into public.employees (id, employee_type, user_id, linked_user_ids) values
  ('f1550000-0000-4000-8000-0000000000e1', 'sa', 'f1550000-0000-4000-8000-0000000000a1', '{}'),
  ('f1550000-0000-4000-8000-0000000000e2', 'sa', null, array['f1550000-0000-4000-8000-0000000000a2']::uuid[]),
  ('f1550000-0000-4000-8000-0000000000e3', 'sa', 'f1550000-0000-4000-8000-0000000000a3', '{}');

-- R1: filed by a1 for E1.  R2: filed by the admin for E2 (so a2 reads it only through the linked arm).  R3: filed by a3 for E3.
insert into public.sa_accessibility_reports (id, report_type, sa_id, submitted_by) values
  ('f1550000-0000-4000-8000-00000000d001', 'single_post', 'f1550000-0000-4000-8000-0000000000e1', 'f1550000-0000-4000-8000-0000000000a1'),
  ('f1550000-0000-4000-8000-00000000d002', 'single_post', 'f1550000-0000-4000-8000-0000000000e2', 'f1550000-0000-4000-8000-0000000000a4'),
  ('f1550000-0000-4000-8000-00000000d003', 'single_post', 'f1550000-0000-4000-8000-0000000000e3', 'f1550000-0000-4000-8000-0000000000a3');

-- ===== catalog =============================================================================================================
select is((select array_agg(polname::text order by polname) from pg_policy where polrelid = 'public.sa_accessibility_reports'::regclass),
          array['accessibility: read own or higher'], 'the SELECT policy is the only policy left (insert and admin-update policies are gone)');
select is((select polcmd::text from pg_policy where polrelid = 'public.sa_accessibility_reports'::regclass and polname = 'accessibility: read own or higher'),
          'r', 'the remaining policy is a SELECT policy');
select ok((select relrowsecurity from pg_class where oid = 'public.sa_accessibility_reports'::regclass), 'row level security is still enabled');
select ok(has_table_privilege('authenticated', 'public.sa_accessibility_reports', 'SELECT'), 'authenticated keeps SELECT');
select ok(not has_table_privilege('authenticated', 'public.sa_accessibility_reports', 'INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER'),
          'authenticated holds no INSERT / UPDATE / DELETE / TRUNCATE / REFERENCES / TRIGGER');
select ok(not exists (select 1 from pg_attribute where attrelid = 'public.sa_accessibility_reports'::regclass and attnum > 0 and not attisdropped
                        and (has_column_privilege('authenticated', attrelid, attnum, 'INSERT') or has_column_privilege('authenticated', attrelid, attnum, 'UPDATE'))),
          'no column of the table is insertable or updatable by authenticated');
select ok(not has_table_privilege('anon', 'public.sa_accessibility_reports', 'SELECT, INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER'),
          'anon holds nothing on the table');
select is((select count(*)::int from pg_class c, lateral aclexplode(c.relacl) a where c.oid = 'public.sa_accessibility_reports'::regclass and a.grantee = 0),
          0, 'PUBLIC holds nothing on the table');
-- each privilege on its own: a comma list passes when ANY one is held
select ok((select bool_and(has_table_privilege('service_role', 'public.sa_accessibility_reports', p)) from unnest(array['SELECT', 'INSERT', 'UPDATE', 'DELETE']) as p),
          'service_role keeps SELECT, INSERT, UPDATE and DELETE (each checked individually)');

-- ===== as the primary-login SA (a1, record E1; filed R1) ===================================================================
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"f1550000-0000-4000-8000-0000000000a1","role":"authenticated"}', true);

select is((select count(*)::int from public.sa_accessibility_reports where id::text like 'f1550000-0000-4000-8000-00000000d00%'),
          1, 'the filer reads exactly its own report (R1)');
select throws_ok($$ update public.sa_accessibility_reports set observations = 'edit' where id = 'f1550000-0000-4000-8000-00000000d001' $$,
                 '42501', 'permission denied for table sa_accessibility_reports', 'the filer cannot UPDATE its own report');
select throws_ok($$ delete from public.sa_accessibility_reports where id = 'f1550000-0000-4000-8000-00000000d001' $$,
                 '42501', 'permission denied for table sa_accessibility_reports', 'the filer cannot DELETE its own report');
select throws_ok($$ insert into public.sa_accessibility_reports (report_type, sa_id, submitted_by)
                    values ('single_post', 'f1550000-0000-4000-8000-0000000000e1', 'f1550000-0000-4000-8000-0000000000a1') $$,
                 '42501', 'permission denied for table sa_accessibility_reports', 'the filer cannot INSERT');
select throws_ok($$ insert into public.sa_accessibility_reports (report_type, sa_id, submitted_by, store_id)
                    values ('single_post', 'f1550000-0000-4000-8000-0000000000e1', 'f1550000-0000-4000-8000-0000000000a1', gen_random_uuid()) $$,
                 '42501', 'permission denied for table sa_accessibility_reports', 'the filer cannot INSERT a report naming an arbitrary store_id (the #1855 exposure)');

-- ===== as the linked login (a2 reaches E2 only through linked_user_ids) =================================================
reset role;
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"f1550000-0000-4000-8000-0000000000a2","role":"authenticated"}', true);

select is((select count(*)::int from public.sa_accessibility_reports where id::text like 'f1550000-0000-4000-8000-00000000d00%'),
          1, 'the linked login reads its SA''s report through the linked arm (R2, filed by someone else)');
select throws_ok($$ update public.sa_accessibility_reports set observations = 'edit' where id = 'f1550000-0000-4000-8000-00000000d002' $$,
                 '42501', 'permission denied for table sa_accessibility_reports', 'the linked login cannot UPDATE');
select throws_ok($$ delete from public.sa_accessibility_reports where id = 'f1550000-0000-4000-8000-00000000d002' $$,
                 '42501', 'permission denied for table sa_accessibility_reports', 'the linked login cannot DELETE');

-- ===== as an unrelated SA (a3 filed R3 for E3) ============================================================================
reset role;
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"f1550000-0000-4000-8000-0000000000a3","role":"authenticated"}', true);

select is((select count(*)::int from public.sa_accessibility_reports where id in ('f1550000-0000-4000-8000-00000000d001', 'f1550000-0000-4000-8000-00000000d002')),
          0, 'an unrelated SA reads neither R1 nor R2');
select is((select count(*)::int from public.sa_accessibility_reports where id = 'f1550000-0000-4000-8000-00000000d003'),
          1, 'an unrelated SA reads its own R3');

-- ===== as a supervisor (a5) ================================================================================================
reset role;
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"f1550000-0000-4000-8000-0000000000a5","role":"authenticated"}', true);

select is((select count(*)::int from public.sa_accessibility_reports where id::text like 'f1550000-0000-4000-8000-00000000d00%'),
          3, 'a supervisor reads all three reports (the supervisor arm is kept)');
select throws_ok($$ update public.sa_accessibility_reports set review_status = 'approved' where id = 'f1550000-0000-4000-8000-00000000d001' $$,
                 '42501', 'permission denied for table sa_accessibility_reports', 'a supervisor cannot UPDATE');
select throws_ok($$ insert into public.sa_accessibility_reports (report_type, sa_id, submitted_by)
                    values ('single_post', 'f1550000-0000-4000-8000-0000000000e1', 'f1550000-0000-4000-8000-0000000000a5') $$,
                 '42501', 'permission denied for table sa_accessibility_reports', 'a supervisor cannot INSERT');

-- ===== as the admin tier (a4: super_admin + admin; held the literal-admin UPDATE policy until this migration) =========
reset role;
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"f1550000-0000-4000-8000-0000000000a4","role":"authenticated"}', true);

select is((select count(*)::int from public.sa_accessibility_reports where id::text like 'f1550000-0000-4000-8000-00000000d00%'),
          3, 'the admin tier reads all three reports (the admin archive keeps working)');
select throws_ok($$ update public.sa_accessibility_reports set review_status = 'approved' where id = 'f1550000-0000-4000-8000-00000000d001' $$,
                 '42501', 'permission denied for table sa_accessibility_reports', 'the admin tier can no longer UPDATE (admin-update policy and grant gone)');
select throws_ok($$ delete from public.sa_accessibility_reports where id = 'f1550000-0000-4000-8000-00000000d001' $$,
                 '42501', 'permission denied for table sa_accessibility_reports', 'the admin tier cannot DELETE');
select throws_ok($$ insert into public.sa_accessibility_reports (report_type, sa_id, submitted_by)
                    values ('single_post', 'f1550000-0000-4000-8000-0000000000e1', 'f1550000-0000-4000-8000-0000000000a4') $$,
                 '42501', 'permission denied for table sa_accessibility_reports', 'the admin tier cannot INSERT');

-- ===== as an inactive login (a6) ===========================================================================================
reset role;
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"f1550000-0000-4000-8000-0000000000a6","role":"authenticated"}', true);

select is((select count(*)::int from public.sa_accessibility_reports where id::text like 'f1550000-0000-4000-8000-00000000d00%'),
          0, 'an inactive login reads nothing (is_active_user stays the outer gate)');

-- ===== anon ================================================================================================================
reset role;
set local role anon;
select set_config('request.jwt.claims', '{"role":"anon"}', true);

select throws_ok($$ select 1 from public.sa_accessibility_reports $$,
                 '42501', 'permission denied for table sa_accessibility_reports', 'anon cannot SELECT');
select throws_ok($$ insert into public.sa_accessibility_reports (report_type, sa_id, submitted_by)
                    values ('single_post', 'f1550000-0000-4000-8000-0000000000e1', 'f1550000-0000-4000-8000-0000000000a1') $$,
                 '42501', 'permission denied for table sa_accessibility_reports', 'anon cannot INSERT');

-- ===== service_role is untouched ===========================================================================================
reset role;
set local role service_role;
select set_config('request.jwt.claims', '{"role":"service_role"}', true);

select lives_ok($$ update public.sa_accessibility_reports set reviewer_notes = 'service edit' where id = 'f1550000-0000-4000-8000-00000000d003' $$,
                'service_role can still UPDATE');
select lives_ok($$ insert into public.sa_accessibility_reports (id, report_type, sa_id, submitted_by)
                   values ('f1550000-0000-4000-8000-00000000d004', 'single_post', 'f1550000-0000-4000-8000-0000000000e3', 'f1550000-0000-4000-8000-0000000000a3') $$,
                'service_role can still INSERT');
select lives_ok($$ delete from public.sa_accessibility_reports where id = 'f1550000-0000-4000-8000-00000000d004' $$,
                'service_role can still DELETE');

-- ===== state afterwards, as the privileged connection ======================================================================
reset role;
select is((select count(*)::int from public.sa_accessibility_reports where id::text like 'f1550000-0000-4000-8000-00000000d00%'),
          3, 'exactly the three seeded reports remain: every refused write left nothing behind');
select is((select observations from public.sa_accessibility_reports where id = 'f1550000-0000-4000-8000-00000000d001'),
          null, 'R1 was not edited by any session role');
select is((select review_status from public.sa_accessibility_reports where id = 'f1550000-0000-4000-8000-00000000d001'),
          'pending', 'R1 review_status is untouched (the admin update was refused)');
select is((select reviewer_notes from public.sa_accessibility_reports where id = 'f1550000-0000-4000-8000-00000000d003'),
          'service edit', 'the service_role edit landed');

select * from finish();
rollback;
