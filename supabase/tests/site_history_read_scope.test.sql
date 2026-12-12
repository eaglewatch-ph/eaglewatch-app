-- Proof for 20270123110500 (#3061): who reads employees_detachment_audit (the guard profile's Site history tab). Run by `supabase test db`; rolls back, synthetic fixtures only.
-- The failures this catches: a reader outside the #2697 scope seeing a guard's site changes (a supervisor of another site, a plain account, another guard, an inactive
-- supervisor, anon), a session able to write or delete the audit trail, and the policy drifting away from edr_read (the two scopes must stay one rule).
--   allow: admin tier -> every guard; supervisor linked to the guard's CURRENT detachment -> that guard; SA of the client -> the client's guards; guard -> own rows
--   deny:  supervisor of another site; inactive supervisor; plain account; another guard; anon; any session INSERT / UPDATE / DELETE
-- site_history_header(guard) (the page's scope gate and header in one statement, R2-B1 / R3-B1) returns a row exactly when the table shows the same caller that
-- guard's rows: an out-of-scope supervisor gets no row (the page 404s) instead of a header over a false "no changes recorded"; a drift between the function and
-- the policy fails the per-caller comparison below. The header it returns carries the guard's own name / site.
begin;
create extension if not exists pgtap with schema extensions;
select plan(25);

-- which fixture guards' audit rows the caller sees: the last three digits of the employee id, 
create function pg_temp.seen() returns text language sql as
  $f$ select coalesce(string_agg(right(employee_id::text, 3), ',' order by employee_id), '') from public.employees_detachment_audit where employee_id::text like '51e40000-%' $f$;

-- the fixture guards with an audit row for which the function returns a header row (same shape as seen())
create function pg_temp.vis() returns text language sql as
  $f$ select coalesce(string_agg(right(g.id::text, 3), ',' order by g.id), '') from unnest(array['51e40000-0000-4000-9000-000000000005', '51e40000-0000-4000-9000-000000000006', '51e40000-0000-4000-9000-000000000007']::uuid[]) g(id)
      where exists (select 1 from public.site_history_header(g.id)) $f$;

insert into auth.users (id, email, aud, role)
select ('51e40000-0000-4000-b000-' || lpad(to_hex(n), 12, '0'))::uuid, 'pgtap-shr-' || n || '@pgtap.invalid', 'authenticated', 'authenticated' from generate_series(1, 8) n;
alter table public.profiles drop constraint if exists profiles_elevated_implies_admin;
update public.profiles set roles = array['admin'],      status = 'active',   full_name = 'SHR Admin'  where id = '51e40000-0000-4000-b000-000000000001';
update public.profiles set roles = array['supervisor'], status = 'active',   full_name = 'SHR SupA'   where id = '51e40000-0000-4000-b000-000000000002';
update public.profiles set roles = array['supervisor'], status = 'active',   full_name = 'SHR SupB'   where id = '51e40000-0000-4000-b000-000000000003';
update public.profiles set roles = array['sa'],         status = 'active',   full_name = 'SHR SA'     where id = '51e40000-0000-4000-b000-000000000004';
update public.profiles set roles = array['guard'],      status = 'active',   full_name = 'SHR GuardA' where id = '51e40000-0000-4000-b000-000000000005';
update public.profiles set roles = array['guard'],      status = 'active',   full_name = 'SHR GuardA2' where id = '51e40000-0000-4000-b000-000000000006';
update public.profiles set roles = array['guard'],      status = 'active',   full_name = 'SHR Plain'  where id = '51e40000-0000-4000-b000-000000000007';
update public.profiles set roles = array['supervisor'], status = 'inactive', full_name = 'SHR Inact'  where id = '51e40000-0000-4000-b000-000000000008';

insert into public.clients (id, name) values ('51e40000-0000-4000-8000-0000000000c1', 'pgTAP SHR client 1'), ('51e40000-0000-4000-8000-0000000000c2', 'pgTAP SHR client 2');
insert into public.detachments (id, name, area, city, client_id, start_date) values
  ('51e40000-0000-4000-8000-000000000001', 'pgTAP SHR A1', 'NCR', 'Pgtap City', '51e40000-0000-4000-8000-0000000000c1', '2025-01-01'),
  ('51e40000-0000-4000-8000-000000000002', 'pgTAP SHR A2', 'NCR', 'Pgtap City', '51e40000-0000-4000-8000-0000000000c1', '2025-01-01'),
  ('51e40000-0000-4000-8000-000000000003', 'pgTAP SHR B',  'NCR', 'Pgtap City', '51e40000-0000-4000-8000-0000000000c2', '2025-01-01');

-- 1 supervisor A, 2 supervisor B, 3 SA (assigned A1), 4 inactive supervisor (A1), 5 guard A (A1, own account), 6 guard A2 (own account), 7 guard B
insert into public.employees (id, employee_type, status, detachment_id, first_name, last_name, user_id) values
  ('51e40000-0000-4000-9000-000000000001', 'guard', 'on_duty', '51e40000-0000-4000-8000-000000000001', 'pgtap', 'shr-supa',  '51e40000-0000-4000-b000-000000000002'),
  ('51e40000-0000-4000-9000-000000000002', 'guard', 'on_duty', '51e40000-0000-4000-8000-000000000003', 'pgtap', 'shr-supb',  '51e40000-0000-4000-b000-000000000003'),
  ('51e40000-0000-4000-9000-000000000003', 'sa',    'on_duty', '51e40000-0000-4000-8000-000000000001', 'pgtap', 'shr-sa',    '51e40000-0000-4000-b000-000000000004'),
  ('51e40000-0000-4000-9000-000000000004', 'guard', 'on_duty', '51e40000-0000-4000-8000-000000000001', 'pgtap', 'shr-inact', '51e40000-0000-4000-b000-000000000008'),
  ('51e40000-0000-4000-9000-000000000005', 'guard', 'on_duty', '51e40000-0000-4000-8000-000000000001', 'pgtap', 'shr-ga',    '51e40000-0000-4000-b000-000000000005'),
  ('51e40000-0000-4000-9000-000000000006', 'guard', 'on_duty', '51e40000-0000-4000-8000-000000000002', 'pgtap', 'shr-ga2',   '51e40000-0000-4000-b000-000000000006'),
  ('51e40000-0000-4000-9000-000000000007', 'guard', 'on_duty', '51e40000-0000-4000-8000-000000000003', 'pgtap', 'shr-gb',    null);
insert into public.detachment_supervisors (detachment_id, employee_id, position) values
  ('51e40000-0000-4000-8000-000000000001', '51e40000-0000-4000-9000-000000000001', 'Supervisor'),
  ('51e40000-0000-4000-8000-000000000003', '51e40000-0000-4000-9000-000000000002', 'Supervisor'),
  ('51e40000-0000-4000-8000-000000000001', '51e40000-0000-4000-9000-000000000003', 'Security Assistant'),
  ('51e40000-0000-4000-8000-000000000001', '51e40000-0000-4000-9000-000000000004', 'Supervisor');

-- one change per guard (A moved A2 -> A1 by an app user; A2 and B by the system), written as the owner role like the trigger does
insert into public.employees_detachment_audit (employee_id, old_detachment_id, new_detachment_id, changed_by) values
  ('51e40000-0000-4000-9000-000000000005', '51e40000-0000-4000-8000-000000000002', '51e40000-0000-4000-8000-000000000001', '51e40000-0000-4000-b000-000000000001'),
  ('51e40000-0000-4000-9000-000000000006', '51e40000-0000-4000-8000-000000000001', '51e40000-0000-4000-8000-000000000002', null),
  ('51e40000-0000-4000-9000-000000000007', '51e40000-0000-4000-8000-000000000001', '51e40000-0000-4000-8000-000000000003', null);

-- ---- structure: one policy, the same predicate as edr_read (table and column names aside), and a SELECT-only session grant ------------------------------------
select is((select count(*) from pg_policies where schemaname = 'public' and tablename = 'employees_detachment_audit'), 1::bigint,
  'S1. one policy on employees_detachment_audit (no write policy, no second read policy)');
select is(
  (select regexp_replace(replace(qual, 'employees_detachment_audit', 'T'), 'employee_id', 'C', 'g') from pg_policies where schemaname = 'public' and tablename = 'employees_detachment_audit' and policyname = 'employees_detachment_audit_read' and cmd = 'SELECT'),
  (select regexp_replace(replace(qual, 'employee_document_records', 'T'), 'employee_id', 'C', 'g') from pg_policies where schemaname = 'public' and tablename = 'employee_document_records' and policyname = 'edr_read' and cmd = 'SELECT'),
  'S2. the site-history read scope is edr_read''s predicate: the two scopes cannot drift apart');
select ok(has_table_privilege('authenticated', 'public.employees_detachment_audit', 'SELECT')
          and not has_table_privilege('authenticated', 'public.employees_detachment_audit', 'INSERT')
          and not has_table_privilege('authenticated', 'public.employees_detachment_audit', 'UPDATE')
          and not has_table_privilege('authenticated', 'public.employees_detachment_audit', 'DELETE')
          and not has_table_privilege('anon', 'public.employees_detachment_audit', 'SELECT'),
  'S3. signed-in sessions hold SELECT only; anon holds nothing');

set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"51e40000-0000-4000-b000-000000000001","role":"authenticated"}', true);
select is(pg_temp.seen(), '005,006,007', 'admin tier: every guard''s rows');
select is(pg_temp.vis(), pg_temp.seen(), 'site_history_header returns a row exactly for the guards the table shows, for: admin tier: every guard''s rows');
select set_config('request.jwt.claims', '{"sub":"51e40000-0000-4000-b000-000000000002","role":"authenticated"}', true);
select is(pg_temp.seen(), '005', 'supervisor linked to A1: the A1 guard only (never the A2 guard, never B)');
select is(pg_temp.vis(), pg_temp.seen(), 'site_history_header returns a row exactly for the guards the table shows, for: supervisor linked to A1: the A1 guard only (never the A2 guard, never B)');
select set_config('request.jwt.claims', '{"sub":"51e40000-0000-4000-b000-000000000003","role":"authenticated"}', true);
select is(pg_temp.seen(), '007', 'supervisor of B: the B guard only (an unlinked supervisor is denied the A guards)');
select is(pg_temp.vis(), pg_temp.seen(), 'site_history_header returns a row exactly for the guards the table shows, for: supervisor of B: the B guard only (an unlinked supervisor is denied the A guards)');
select set_config('request.jwt.claims', '{"sub":"51e40000-0000-4000-b000-000000000004","role":"authenticated"}', true);
select is(pg_temp.seen(), '005,006', 'SA assigned to A1: the whole client (A1 and A2 guards), none of the other client');
select is(pg_temp.vis(), pg_temp.seen(), 'site_history_header returns a row exactly for the guards the table shows, for: SA assigned to A1: the whole client (A1 and A2 guards), none of the other client');
select set_config('request.jwt.claims', '{"sub":"51e40000-0000-4000-b000-000000000005","role":"authenticated"}', true);
select is(pg_temp.seen(), '005', 'guard A: own rows only (not the A2 guard sharing the client)');
select is(pg_temp.vis(), pg_temp.seen(), 'site_history_header returns a row exactly for the guards the table shows, for: guard A: own rows only (not the A2 guard sharing the client)');
select set_config('request.jwt.claims', '{"sub":"51e40000-0000-4000-b000-000000000006","role":"authenticated"}', true);
select is(pg_temp.seen(), '006', 'guard A2: own rows only (a guard never reads another guard)');
select is(pg_temp.vis(), pg_temp.seen(), 'site_history_header returns a row exactly for the guards the table shows, for: guard A2: own rows only (a guard never reads another guard)');
select set_config('request.jwt.claims', '{"sub":"51e40000-0000-4000-b000-000000000007","role":"authenticated"}', true);
select is(pg_temp.seen(), '', 'plain account (no employee row, no role): nothing');
select is(pg_temp.vis(), pg_temp.seen(), 'site_history_header returns a row exactly for the guards the table shows, for: plain account (no employee row, no role): nothing');
select set_config('request.jwt.claims', '{"sub":"51e40000-0000-4000-b000-000000000008","role":"authenticated"}', true);
select is(pg_temp.seen(), '', 'inactive supervisor linked to A1: nothing');
select is(pg_temp.vis(), pg_temp.seen(), 'site_history_header returns a row exactly for the guards the table shows, for: inactive supervisor linked to A1: nothing');

-- the function is for sessions: anon holds no EXECUTE, authenticated does
select ok(has_function_privilege('authenticated', 'public.site_history_header(uuid)', 'EXECUTE') and not has_function_privilege('anon', 'public.site_history_header(uuid)', 'EXECUTE'),
  'S4. site_history_header: EXECUTE for signed-in sessions, none for anon');

-- writes: not even the admin tier writes the audit trail from a session (trigger / service role only)
select set_config('request.jwt.claims', '{"sub":"51e40000-0000-4000-b000-000000000001","role":"authenticated"}', true);
select throws_ok($$insert into public.employees_detachment_audit (employee_id, old_detachment_id, new_detachment_id) values ('51e40000-0000-4000-9000-000000000005', null, null)$$,
  '42501', null, 'admin session cannot INSERT an audit row');
select throws_ok($$update public.employees_detachment_audit set changed_by = null where employee_id = '51e40000-0000-4000-9000-000000000005'$$,
  '42501', null, 'admin session cannot UPDATE an audit row (the author of a change cannot be rewritten)');
select throws_ok($$delete from public.employees_detachment_audit where employee_id = '51e40000-0000-4000-9000-000000000005'$$,
  '42501', null, 'admin session cannot DELETE an audit row');

reset role;
set local role anon;
select throws_ok($$select count(*) from public.employees_detachment_audit$$, '42501', null, 'anon cannot read the audit trail');
select throws_ok($$select * from public.site_history_header('51e40000-0000-4000-9000-000000000005')$$, '42501', null, 'anon cannot call site_history_header');

reset role;
select * from finish();
rollback;
