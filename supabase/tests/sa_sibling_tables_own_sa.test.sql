-- Proof for SA payroll follow-up FU-10 (migration 20261019120000_sa_sibling_tables_own_sa), executed as the real session roles
-- (`set local role authenticated` + request.jwt.claims) against the fully replayed schema. Run by `supabase test db`.
--
-- NOTE (#1855, migration 20261113110000): sa_accessibility_reports is RETIRED and READ-ONLY for every session role. Its INSERT policy
-- ("accessibility: sa insert", the FU-10 tie below) and UPDATE policy are dropped and the table-level INSERT / UPDATE / DELETE grants are
-- revoked, so every accessibility INSERT below is now refused at the GRANT ("permission denied for table", SQLSTATE 42501, not an RLS
-- violation) and no accessibility row may land. The read side and the UPDATE / DELETE refusals are proved in
-- sa_accessibility_reports_read_only.test.sql. The FU-10 tie still applies to the other five tables.
--
-- Under test, for the five WRITABLE sibling SA report tables (sa_critical_incidents, sa_inspections_det,
-- sa_inspections_sp, sa_inspections_planet_sports_det, sa_inspections_planet_sports_sp) -- and, for sa_accessibility_reports, that the
-- same inserts are now refused outright:
--   * the INSERT policy ties sa_id to the caller's OWN employee record (employees.user_id, or a uuid in linked_user_ids): a
--     primary login and a linked login file into their own record, anybody filing into ANOTHER SA's record gets 42501
--   * inspections only: a non-admin sa_id NULL filing on the two _sp tables is refused (the column-guard trigger admitted it); the
--     admin tier (super_admin, which always carries admin in this DB) files NULL on _sp and for any SA on all four
--   * inspections only: the "owner update" WITH CHECK keeps the row on the filer's own record (and rejects a filer whose
--     employee link was removed), the admin tier is exempt
--   * sa_critical_incidents only: trg_ci_guard_sa_id freezes sa_id for a non-admin session (filer AND assignee); an admin reassigns
--   * sa_critical_incidents only (20270319100100): the filer must hold 'sa' or be in the admin tier; a guard and a supervisor-only
--     account are refused even into their OWN record
-- Read-backs run as the privileged connection (the INSERTs run without RETURNING), so a row counts only if it really landed.
--
-- Synthetic fixtures only (.invalid addresses, fixed UUIDs); everything rolls back.
begin;
create extension if not exists pgtap with schema extensions;
select plan(88);

-- ---- fixtures, created as the privileged connection ------------------------------------------------------------------
-- handle_new_user() creates each profile; the roles / status below are set by hand.
insert into auth.users (id, email, aud, role) values
  ('f10a0000-0000-4000-8000-0000000000a1', 'pgtap-fu10-sa@pgtap.invalid',     'authenticated', 'authenticated'),
  ('f10a0000-0000-4000-8000-0000000000a2', 'pgtap-fu10-linked@pgtap.invalid', 'authenticated', 'authenticated'),
  ('f10a0000-0000-4000-8000-0000000000a3', 'pgtap-fu10-other@pgtap.invalid',  'authenticated', 'authenticated'),
  ('f10a0000-0000-4000-8000-0000000000a4', 'pgtap-fu10-admin@pgtap.invalid',  'authenticated', 'authenticated'),
  ('f10a0000-0000-4000-8000-0000000000a5', 'pgtap-fu10-guard@pgtap.invalid',  'authenticated', 'authenticated'),
  ('f10a0000-0000-4000-8000-0000000000a6', 'pgtap-fu10-super@pgtap.invalid',  'authenticated', 'authenticated');
update public.profiles set roles = array['sa'], status = 'active'
 where id in ('f10a0000-0000-4000-8000-0000000000a1', 'f10a0000-0000-4000-8000-0000000000a2', 'f10a0000-0000-4000-8000-0000000000a3');
-- profiles_elevated_implies_admin: super_admin must carry admin
update public.profiles set roles = array['super_admin', 'admin'], status = 'active' where id = 'f10a0000-0000-4000-8000-0000000000a4';
update public.profiles set roles = array['guard'], status = 'active' where id = 'f10a0000-0000-4000-8000-0000000000a5';
update public.profiles set roles = array['supervisor'], status = 'active' where id = 'f10a0000-0000-4000-8000-0000000000a6';

-- E1: SA with a primary login (a1).  E2: SA reachable only through a linked login (a2).  E3: another SA (a3).
insert into public.employees (id, employee_type, user_id, linked_user_ids) values
  ('f10e0000-0000-4000-8000-0000000000e1', 'sa', 'f10a0000-0000-4000-8000-0000000000a1', '{}'),
  ('f10e0000-0000-4000-8000-0000000000e2', 'sa', null, array['f10a0000-0000-4000-8000-0000000000a2']::uuid[]),
  ('f10e0000-0000-4000-8000-0000000000e3', 'sa', 'f10a0000-0000-4000-8000-0000000000a3', '{}'),
  -- the admin's, the guard's and the supervisor's own records, for the critical-incident role condition
  ('f10e0000-0000-4000-8000-0000000000e4', 'sa', 'f10a0000-0000-4000-8000-0000000000a4', '{}'),
  ('f10e0000-0000-4000-8000-0000000000e5', 'guard', 'f10a0000-0000-4000-8000-0000000000a5', '{}'),
  ('f10e0000-0000-4000-8000-0000000000e6', 'supervisor', 'f10a0000-0000-4000-8000-0000000000a6', '{}');

-- Seeded rows for the UPDATE arms. Inserted with no JWT, so the owner / ownership triggers treat it as a trusted session.
-- Inspections (group 90): one per table, filed by a1 for E1.  Critical incidents: C1 filed by a1; C2 filed by a1 and assigned to a3
-- (the assignee); C3 filed by a1 (the admin reassigns it).
insert into public.sa_inspections_det (id, submitted_by, sa_id) values
  ('f10b0000-0000-4000-8000-000000009001', 'f10a0000-0000-4000-8000-0000000000a1', 'f10e0000-0000-4000-8000-0000000000e1');
insert into public.sa_inspections_sp (id, submitted_by, sa_id) values
  ('f10b0000-0000-4000-8000-000000009002', 'f10a0000-0000-4000-8000-0000000000a1', 'f10e0000-0000-4000-8000-0000000000e1');
insert into public.sa_inspections_planet_sports_det (id, submitted_by, sa_id) values
  ('f10b0000-0000-4000-8000-000000009003', 'f10a0000-0000-4000-8000-0000000000a1', 'f10e0000-0000-4000-8000-0000000000e1');
insert into public.sa_inspections_planet_sports_sp (id, submitted_by, sa_id) values
  ('f10b0000-0000-4000-8000-000000009004', 'f10a0000-0000-4000-8000-0000000000a1', 'f10e0000-0000-4000-8000-0000000000e1');
insert into public.sa_critical_incidents (id, submitted_by, assigned_to, sa_id, incident_date, risk_category) values
  ('f10c0000-0000-4000-8000-000000000001', 'f10a0000-0000-4000-8000-0000000000a1', 'f10a0000-0000-4000-8000-0000000000a1',
   'f10e0000-0000-4000-8000-0000000000e1', now(), 'blue'),
  ('f10c0000-0000-4000-8000-000000000002', 'f10a0000-0000-4000-8000-0000000000a1', 'f10a0000-0000-4000-8000-0000000000a3',
   'f10e0000-0000-4000-8000-0000000000e1', now(), 'blue'),
  ('f10c0000-0000-4000-8000-000000000003', 'f10a0000-0000-4000-8000-0000000000a1', 'f10a0000-0000-4000-8000-0000000000a1',
   'f10e0000-0000-4000-8000-0000000000e1', now(), 'blue');

-- Row count by id, read as the privileged connection (call it only after `reset role`).
create function pg_temp.cnt(p_tbl text, p_id uuid) returns int language plpgsql as $f$
declare n int;
begin
  execute format('select count(*)::int from public.%I where id = %L', p_tbl, p_id) into n;
  return n;
end $f$;

-- ===== catalog: the guards exist and fire for ordinary sessions =========================================================
select is((select tgenabled::text from pg_trigger where tgrelid = 'public.sa_critical_incidents'::regclass and tgname = 'trg_ci_guard_sa_id'),
          'O', 'trg_ci_guard_sa_id exists and is enabled');
select is((select tgenabled::text from pg_trigger where tgrelid = 'public.sa_inspections_det'::regclass and tgname = 'trg_sa_inspections_det_owner_column_guard'),
          'O', 'sa_inspections_det enforce trigger exists and is enabled');
select is((select tgenabled::text from pg_trigger where tgrelid = 'public.sa_inspections_sp'::regclass and tgname = 'trg_sa_inspections_sp_owner_column_guard'),
          'O', 'sa_inspections_sp enforce trigger exists and is enabled');
select is((select tgenabled::text from pg_trigger where tgrelid = 'public.sa_inspections_planet_sports_det'::regclass and tgname = 'trg_sa_inspections_planet_sports_det_owner_column_guard'),
          'O', 'sa_inspections_planet_sports_det enforce trigger exists and is enabled');
select is((select tgenabled::text from pg_trigger where tgrelid = 'public.sa_inspections_planet_sports_sp'::regclass and tgname = 'trg_sa_inspections_planet_sports_sp_owner_column_guard'),
          'O', 'sa_inspections_planet_sports_sp enforce trigger exists and is enabled');

-- ===== as the primary-login SA (a1, record E1) ============================================================================
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"f10a0000-0000-4000-8000-0000000000a1","role":"authenticated"}', true);

select throws_ok($$ insert into public.sa_accessibility_reports (id, report_type, sa_id, submitted_by)
                    values ('f10d0000-0000-4000-8000-000000000001', 'single_post', 'f10e0000-0000-4000-8000-0000000000e1', 'f10a0000-0000-4000-8000-0000000000a1') $$,
                 '42501', 'permission denied for table sa_accessibility_reports', 'primary login can no longer file an accessibility report, not even into its own record (table is read-only)');
select lives_ok($$ insert into public.sa_critical_incidents (id, submitted_by, sa_id, incident_date, risk_category)
                   values ('f10c0000-0000-4000-8000-000000000011', 'f10a0000-0000-4000-8000-0000000000a1', 'f10e0000-0000-4000-8000-0000000000e1', now(), 'blue') $$,
                'primary login files a critical incident into its own record');
select throws_ok($$ insert into public.sa_accessibility_reports (id, report_type, sa_id, submitted_by)
                    values ('f10d0000-0000-4000-8000-000000000003', 'single_post', 'f10e0000-0000-4000-8000-0000000000e3', 'f10a0000-0000-4000-8000-0000000000a1') $$,
                 '42501', 'permission denied for table sa_accessibility_reports', 'primary login cannot file an accessibility report into another SA''s record');
select throws_ok($$ insert into public.sa_critical_incidents (id, submitted_by, sa_id, incident_date, risk_category)
                    values ('f10c0000-0000-4000-8000-000000000013', 'f10a0000-0000-4000-8000-0000000000a1', 'f10e0000-0000-4000-8000-0000000000e3', now(), 'blue') $$,
                 '42501', null, 'primary login cannot file a critical incident into another SA''s record');

-- inspections: own record (group 01), another SA's record (group 03), NULL on the _sp tables (group 04)
select lives_ok(format($q$ insert into public.%I (id, submitted_by, sa_id) values (%L, 'f10a0000-0000-4000-8000-0000000000a1', 'f10e0000-0000-4000-8000-0000000000e1') $q$, v.tbl, v.id),
                'primary login files ' || v.tbl || ' into its own record')
  from (values ('sa_inspections_det', 'f10b0000-0000-4000-8000-000000000101'::uuid),
               ('sa_inspections_sp', 'f10b0000-0000-4000-8000-000000000102'::uuid),
               ('sa_inspections_planet_sports_det', 'f10b0000-0000-4000-8000-000000000103'::uuid),
               ('sa_inspections_planet_sports_sp', 'f10b0000-0000-4000-8000-000000000104'::uuid)) v(tbl, id);
select throws_ok(format($q$ insert into public.%I (id, submitted_by, sa_id) values (%L, 'f10a0000-0000-4000-8000-0000000000a1', 'f10e0000-0000-4000-8000-0000000000e3') $q$, v.tbl, v.id),
                 '42501', null, 'primary login cannot file ' || v.tbl || ' into another SA''s record')
  from (values ('sa_inspections_det', 'f10b0000-0000-4000-8000-000000000301'::uuid),
               ('sa_inspections_sp', 'f10b0000-0000-4000-8000-000000000302'::uuid),
               ('sa_inspections_planet_sports_det', 'f10b0000-0000-4000-8000-000000000303'::uuid),
               ('sa_inspections_planet_sports_sp', 'f10b0000-0000-4000-8000-000000000304'::uuid)) v(tbl, id);
select throws_ok(format($q$ insert into public.%I (id, submitted_by, sa_id) values (%L, 'f10a0000-0000-4000-8000-0000000000a1', null) $q$, v.tbl, v.id),
                 '42501', null, 'a non-admin cannot file ' || v.tbl || ' with sa_id NULL')
  from (values ('sa_inspections_sp', 'f10b0000-0000-4000-8000-000000000402'::uuid),
               ('sa_inspections_planet_sports_sp', 'f10b0000-0000-4000-8000-000000000404'::uuid)) v(tbl, id);

-- inspection owner update (seeded rows, group 90)
select throws_ok(format($q$ update public.%I set sa_id = 'f10e0000-0000-4000-8000-0000000000e3' where id = %L $q$, v.tbl, v.id),
                 '42501', null, 'the filer cannot re-point ' || v.tbl || '.sa_id to another SA')
  from (values ('sa_inspections_det', 'f10b0000-0000-4000-8000-000000009001'::uuid),
               ('sa_inspections_sp', 'f10b0000-0000-4000-8000-000000009002'::uuid),
               ('sa_inspections_planet_sports_det', 'f10b0000-0000-4000-8000-000000009003'::uuid),
               ('sa_inspections_planet_sports_sp', 'f10b0000-0000-4000-8000-000000009004'::uuid)) v(tbl, id);
select results_eq(format($q$ with u as (update public.%I set %I = 'filer edit' where id = %L returning 1) select count(*)::int from u $q$, v.tbl, v.col, v.id),
                  $$ values (1) $$, 'the filer edits a plain column of its own ' || v.tbl || ' row (1 row)')
  from (values ('sa_inspections_det', 'remarks', 'f10b0000-0000-4000-8000-000000009001'::uuid),
               ('sa_inspections_sp', 'rm_mic_concerns', 'f10b0000-0000-4000-8000-000000009002'::uuid),
               ('sa_inspections_planet_sports_det', 'remarks', 'f10b0000-0000-4000-8000-000000009003'::uuid),
               ('sa_inspections_planet_sports_sp', 'rm_mic_concerns', 'f10b0000-0000-4000-8000-000000009004'::uuid)) v(tbl, col, id);

-- critical incident sa_id freeze (filer)
select throws_ok($$ update public.sa_critical_incidents set sa_id = 'f10e0000-0000-4000-8000-0000000000e3' where id = 'f10c0000-0000-4000-8000-000000000001' $$,
                 '42501', 'Only an admin can move a critical incident to another SA.', 'the filer cannot re-point a critical incident to another SA');
select results_eq($$ with u as (update public.sa_critical_incidents set what_text = 'filer narrative' where id = 'f10c0000-0000-4000-8000-000000000001' returning 1)
                     select count(*)::int from u $$,
                  $$ values (1) $$, 'the filer edits a narrative column of its own critical incident (1 row)');

-- ===== as the linked-login SA (a2, reaches record E2 only through linked_user_ids) =========================================
reset role;
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"f10a0000-0000-4000-8000-0000000000a2","role":"authenticated"}', true);

select throws_ok($$ insert into public.sa_accessibility_reports (id, report_type, sa_id, submitted_by)
                    values ('f10d0000-0000-4000-8000-000000000002', 'single_post', 'f10e0000-0000-4000-8000-0000000000e2', 'f10a0000-0000-4000-8000-0000000000a2') $$,
                 '42501', 'permission denied for table sa_accessibility_reports', 'linked login can no longer file an accessibility report into the linked record (table is read-only)');
select lives_ok($$ insert into public.sa_critical_incidents (id, submitted_by, sa_id, incident_date, risk_category)
                   values ('f10c0000-0000-4000-8000-000000000012', 'f10a0000-0000-4000-8000-0000000000a2', 'f10e0000-0000-4000-8000-0000000000e2', now(), 'blue') $$,
                'linked login files a critical incident into the linked record');
select throws_ok($$ insert into public.sa_accessibility_reports (id, report_type, sa_id, submitted_by)
                    values ('f10d0000-0000-4000-8000-000000000004', 'single_post', 'f10e0000-0000-4000-8000-0000000000e1', 'f10a0000-0000-4000-8000-0000000000a2') $$,
                 '42501', 'permission denied for table sa_accessibility_reports', 'linked login cannot file an accessibility report into another SA''s record');
select throws_ok($$ insert into public.sa_critical_incidents (id, submitted_by, sa_id, incident_date, risk_category)
                    values ('f10c0000-0000-4000-8000-000000000014', 'f10a0000-0000-4000-8000-0000000000a2', 'f10e0000-0000-4000-8000-0000000000e1', now(), 'blue') $$,
                 '42501', null, 'linked login cannot file a critical incident into another SA''s record');

select lives_ok(format($q$ insert into public.%I (id, submitted_by, sa_id) values (%L, 'f10a0000-0000-4000-8000-0000000000a2', 'f10e0000-0000-4000-8000-0000000000e2') $q$, v.tbl, v.id),
                'linked login files ' || v.tbl || ' into the linked record')
  from (values ('sa_inspections_det', 'f10b0000-0000-4000-8000-000000000201'::uuid),
               ('sa_inspections_sp', 'f10b0000-0000-4000-8000-000000000202'::uuid),
               ('sa_inspections_planet_sports_det', 'f10b0000-0000-4000-8000-000000000203'::uuid),
               ('sa_inspections_planet_sports_sp', 'f10b0000-0000-4000-8000-000000000204'::uuid)) v(tbl, id);
select throws_ok(format($q$ insert into public.%I (id, submitted_by, sa_id) values (%L, 'f10a0000-0000-4000-8000-0000000000a2', 'f10e0000-0000-4000-8000-0000000000e1') $q$, v.tbl, v.id),
                 '42501', null, 'linked login cannot file ' || v.tbl || ' into another SA''s record')
  from (values ('sa_inspections_det', 'f10b0000-0000-4000-8000-000000000701'::uuid),
               ('sa_inspections_sp', 'f10b0000-0000-4000-8000-000000000702'::uuid),
               ('sa_inspections_planet_sports_det', 'f10b0000-0000-4000-8000-000000000703'::uuid),
               ('sa_inspections_planet_sports_sp', 'f10b0000-0000-4000-8000-000000000704'::uuid)) v(tbl, id);

-- ===== as the other SA (a3), the assignee of C2 ============================================================================
reset role;
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"f10a0000-0000-4000-8000-0000000000a3","role":"authenticated"}', true);

select results_eq($$ with u as (update public.sa_critical_incidents set what_text = 'assignee narrative' where id = 'f10c0000-0000-4000-8000-000000000002' returning 1)
                     select count(*)::int from u $$,
                  $$ values (1) $$, 'a non-admin assignee edits a narrative column of the case (1 row)');
select throws_ok($$ update public.sa_critical_incidents set sa_id = 'f10e0000-0000-4000-8000-0000000000e3' where id = 'f10c0000-0000-4000-8000-000000000002' $$,
                 '42501', 'Only an admin can move a critical incident to another SA.', 'a non-admin assignee cannot re-point the case to another SA');

-- ===== as the admin tier (a4: super_admin + admin) =========================================================================
reset role;
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"f10a0000-0000-4000-8000-0000000000a4","role":"authenticated"}', true);

select lives_ok(format($q$ insert into public.%I (id, submitted_by, sa_id) values (%L, 'f10a0000-0000-4000-8000-0000000000a4', null) $q$, v.tbl, v.id),
                'an admin-tier login files ' || v.tbl || ' with sa_id NULL')
  from (values ('sa_inspections_sp', 'f10b0000-0000-4000-8000-000000000502'::uuid),
               ('sa_inspections_planet_sports_sp', 'f10b0000-0000-4000-8000-000000000504'::uuid)) v(tbl, id);
select lives_ok(format($q$ insert into public.%I (id, submitted_by, sa_id) values (%L, 'f10a0000-0000-4000-8000-0000000000a4', 'f10e0000-0000-4000-8000-0000000000e1') $q$, v.tbl, v.id),
                'an admin-tier login files ' || v.tbl || ' for another SA')
  from (values ('sa_inspections_det', 'f10b0000-0000-4000-8000-000000000601'::uuid),
               ('sa_inspections_sp', 'f10b0000-0000-4000-8000-000000000602'::uuid),
               ('sa_inspections_planet_sports_det', 'f10b0000-0000-4000-8000-000000000603'::uuid),
               ('sa_inspections_planet_sports_sp', 'f10b0000-0000-4000-8000-000000000604'::uuid)) v(tbl, id);
select results_eq($$ with u as (update public.sa_critical_incidents set sa_id = 'f10e0000-0000-4000-8000-0000000000e3' where id = 'f10c0000-0000-4000-8000-000000000003' returning 1)
                     select count(*)::int from u $$,
                  $$ values (1) $$, 'an admin-tier login reassigns a critical incident to another SA (1 row)');
select results_eq(format($q$ with u as (update public.%I set sa_id = 'f10e0000-0000-4000-8000-0000000000e3' where id = %L returning 1) select count(*)::int from u $q$, v.tbl, v.id),
                  $$ values (1) $$, 'an admin-tier login re-points ' || v.tbl || '.sa_id (1 row)')
  from (values ('sa_inspections_det', 'f10b0000-0000-4000-8000-000000009001'::uuid),
               ('sa_inspections_sp', 'f10b0000-0000-4000-8000-000000009002'::uuid),
               ('sa_inspections_planet_sports_det', 'f10b0000-0000-4000-8000-000000009003'::uuid),
               ('sa_inspections_planet_sports_sp', 'f10b0000-0000-4000-8000-000000009004'::uuid)) v(tbl, id);

-- ===== critical incidents: who may file, each into its OWN record (the SA logins are the allow arms above) ================
select lives_ok($$ insert into public.sa_critical_incidents (id, submitted_by, sa_id, incident_date, risk_category)
                   values ('f10c0000-0000-4000-8000-000000000021', 'f10a0000-0000-4000-8000-0000000000a4', 'f10e0000-0000-4000-8000-0000000000e4', now(), 'blue') $$,
                'an admin-tier login files a critical incident into its own record');
reset role;
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"f10a0000-0000-4000-8000-0000000000a5","role":"authenticated"}', true);
select throws_ok($$ insert into public.sa_critical_incidents (id, submitted_by, sa_id, incident_date, risk_category)
                    values ('f10c0000-0000-4000-8000-000000000022', 'f10a0000-0000-4000-8000-0000000000a5', 'f10e0000-0000-4000-8000-0000000000e5', now(), 'blue') $$,
                 '42501', 'new row violates row-level security policy for table "sa_critical_incidents"',
                 'an active guard cannot file a critical incident, not even into its own record');
reset role;
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"f10a0000-0000-4000-8000-0000000000a6","role":"authenticated"}', true);
select throws_ok($$ insert into public.sa_critical_incidents (id, submitted_by, sa_id, incident_date, risk_category)
                    values ('f10c0000-0000-4000-8000-000000000023', 'f10a0000-0000-4000-8000-0000000000a6', 'f10e0000-0000-4000-8000-0000000000e6', now(), 'blue') $$,
                 '42501', 'new row violates row-level security policy for table "sa_critical_incidents"',
                 'a supervisor-only account cannot file a critical incident, not even into its own record');

-- ===== state afterwards, as the privileged connection =======================================================================
reset role;
select is(pg_temp.cnt('sa_critical_incidents', 'f10c0000-0000-4000-8000-000000000021'), 1, 'the admin-tier filing landed');
select is((select count(*)::int from public.sa_critical_incidents where id in ('f10c0000-0000-4000-8000-000000000022', 'f10c0000-0000-4000-8000-000000000023')),
          0, 'no guard or supervisor-only critical incident landed');
-- every admitted insert really landed (the inserts ran without RETURNING)
select is(pg_temp.cnt('sa_critical_incidents', v.id), 1, 'critical incident ' || v.id || ' landed')
  from (values ('f10c0000-0000-4000-8000-000000000011'::uuid), ('f10c0000-0000-4000-8000-000000000012'::uuid)) v(id);
select is(pg_temp.cnt(v.tbl, v.id), 1, v.tbl || ' row ' || v.id || ' landed')
  from (values ('sa_inspections_det', 'f10b0000-0000-4000-8000-000000000101'::uuid), ('sa_inspections_sp', 'f10b0000-0000-4000-8000-000000000102'::uuid),
               ('sa_inspections_planet_sports_det', 'f10b0000-0000-4000-8000-000000000103'::uuid), ('sa_inspections_planet_sports_sp', 'f10b0000-0000-4000-8000-000000000104'::uuid),
               ('sa_inspections_det', 'f10b0000-0000-4000-8000-000000000201'::uuid), ('sa_inspections_sp', 'f10b0000-0000-4000-8000-000000000202'::uuid),
               ('sa_inspections_planet_sports_det', 'f10b0000-0000-4000-8000-000000000203'::uuid), ('sa_inspections_planet_sports_sp', 'f10b0000-0000-4000-8000-000000000204'::uuid),
               ('sa_inspections_sp', 'f10b0000-0000-4000-8000-000000000502'::uuid), ('sa_inspections_planet_sports_sp', 'f10b0000-0000-4000-8000-000000000504'::uuid),
               ('sa_inspections_det', 'f10b0000-0000-4000-8000-000000000601'::uuid), ('sa_inspections_sp', 'f10b0000-0000-4000-8000-000000000602'::uuid),
               ('sa_inspections_planet_sports_det', 'f10b0000-0000-4000-8000-000000000603'::uuid), ('sa_inspections_planet_sports_sp', 'f10b0000-0000-4000-8000-000000000604'::uuid)) v(tbl, id);
-- every refused insert left nothing behind
select is((select count(*)::int from public.sa_accessibility_reports where id::text like 'f10d0000-0000-4000-8000-00000000000%'),
          0, 'no accessibility report landed at all (the table is read-only: own, linked and cross-SA inserts were all refused)');
select is((select count(*)::int from public.sa_critical_incidents where id in ('f10c0000-0000-4000-8000-000000000013', 'f10c0000-0000-4000-8000-000000000014')),
          0, 'no cross-SA critical incident landed');
select is((select count(*)::int from public.sa_inspections_det where id::text like 'f10b0000-0000-4000-8000-0000000003%' or id::text like 'f10b0000-0000-4000-8000-0000000007%')
        + (select count(*)::int from public.sa_inspections_sp where id::text like 'f10b0000-0000-4000-8000-0000000003%' or id::text like 'f10b0000-0000-4000-8000-0000000004%' or id::text like 'f10b0000-0000-4000-8000-0000000007%')
        + (select count(*)::int from public.sa_inspections_planet_sports_det where id::text like 'f10b0000-0000-4000-8000-0000000003%' or id::text like 'f10b0000-0000-4000-8000-0000000007%')
        + (select count(*)::int from public.sa_inspections_planet_sports_sp where id::text like 'f10b0000-0000-4000-8000-0000000003%' or id::text like 'f10b0000-0000-4000-8000-0000000004%' or id::text like 'f10b0000-0000-4000-8000-0000000007%'),
          0, 'no cross-SA or NULL-sa_id non-admin inspection landed on any of the four tables');
-- the refused / admitted critical-incident re-points
select is((select sa_id from public.sa_critical_incidents where id = 'f10c0000-0000-4000-8000-000000000001'),
          'f10e0000-0000-4000-8000-0000000000e1'::uuid, 'the filer''s refused re-point left C1.sa_id on E1');
select is((select sa_id from public.sa_critical_incidents where id = 'f10c0000-0000-4000-8000-000000000002'),
          'f10e0000-0000-4000-8000-0000000000e1'::uuid, 'the assignee''s refused re-point left C2.sa_id on E1');
select is((select sa_id from public.sa_critical_incidents where id = 'f10c0000-0000-4000-8000-000000000003'),
          'f10e0000-0000-4000-8000-0000000000e3'::uuid, 'the admin''s reassignment of C3 landed (sa_id = E3)');
select is((select what_text from public.sa_critical_incidents where id = 'f10c0000-0000-4000-8000-000000000002'),
          'assignee narrative', 'the assignee''s narrative edit landed');
-- the filer's plain-column inspection edit landed; the refused re-point left sa_id alone (rows are re-pointed later by the admin: E3)
select is((select remarks from public.sa_inspections_det where id = 'f10b0000-0000-4000-8000-000000009001'),
          'filer edit', 'the filer''s plain-column edit landed (sa_inspections_det.remarks)');
select is((select sa_id from public.sa_inspections_sp where id = 'f10b0000-0000-4000-8000-000000009002'),
          'f10e0000-0000-4000-8000-0000000000e3'::uuid, 'the admin''s re-point of an inspection landed (sa_inspections_sp.sa_id = E3)');

-- ===== inspection owner update: a filer whose employee link was removed =====================================================
-- Only the policy's WITH CHECK can refuse this (the column-guard trigger sees no protected column change), so it proves the tie
-- in "<t>: owner update" on its own. Put the rows back on E1, unlink the primary login, edit as a1, then relink.
update public.sa_inspections_det set sa_id = 'f10e0000-0000-4000-8000-0000000000e1' where id = 'f10b0000-0000-4000-8000-000000009001';
update public.sa_inspections_sp set sa_id = 'f10e0000-0000-4000-8000-0000000000e1' where id = 'f10b0000-0000-4000-8000-000000009002';
update public.sa_inspections_planet_sports_det set sa_id = 'f10e0000-0000-4000-8000-0000000000e1' where id = 'f10b0000-0000-4000-8000-000000009003';
update public.sa_inspections_planet_sports_sp set sa_id = 'f10e0000-0000-4000-8000-0000000000e1' where id = 'f10b0000-0000-4000-8000-000000009004';
update public.employees set user_id = null where id = 'f10e0000-0000-4000-8000-0000000000e1';
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"f10a0000-0000-4000-8000-0000000000a1","role":"authenticated"}', true);
select throws_ok(format($q$ update public.%I set %I = 'after unlink' where id = %L $q$, v.tbl, v.col, v.id),
                 '42501', null, 'a filer whose employee link was removed cannot edit its own ' || v.tbl || ' row')
  from (values ('sa_inspections_det', 'remarks', 'f10b0000-0000-4000-8000-000000009001'::uuid),
               ('sa_inspections_sp', 'rm_mic_concerns', 'f10b0000-0000-4000-8000-000000009002'::uuid),
               ('sa_inspections_planet_sports_det', 'remarks', 'f10b0000-0000-4000-8000-000000009003'::uuid),
               ('sa_inspections_planet_sports_sp', 'rm_mic_concerns', 'f10b0000-0000-4000-8000-000000009004'::uuid)) v(tbl, col, id);
reset role;
update public.employees set user_id = 'f10a0000-0000-4000-8000-0000000000a1' where id = 'f10e0000-0000-4000-8000-0000000000e1';

select * from finish();
rollback;
