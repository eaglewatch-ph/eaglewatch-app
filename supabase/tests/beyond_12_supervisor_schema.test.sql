-- Proof for the schema half of the Beyond-12 supervisor form (plan docs/superpowers/plans/2026-11-15-beyond-12-supervisor-form.md,
-- Task 1 + Revisions 1-3). Executed as the real session roles (`set local role` + request.jwt.claims). Synthetic fixtures only;
-- everything rolls back. Run by `supabase test db`.
--
-- Under test (supabase/migrations/20261205100000_beyond_12_supervisor_columns.sql):
--   * the new columns, defaults, CHECKs, FKs and indexes on public.beyond_12_hours;
--   * the direct INSERT and UPDATE policies are gone and no session role holds INSERT/UPDATE/DELETE any more
--     (every write goes through the SECURITY DEFINER RPCs, proved in beyond_12_supervisor_rpcs.test.sql);
--   * SELECT is row-scoped (#2300, 20270120140000): own rows, the admin tier, rows of the caller's detachments / stores (incl. a head SA's client
--     stores) and a live coverage window on the row's incident_date; an sa/supervisor outside that scope reads nothing; anon has nothing;
--   * the three notification_registry rows exist with the Post Deployment + Manhour audience.
begin;
create extension if not exists pgtap with schema extensions;
select plan(29);

-- ---- fixtures (privileged connection) --------------------------------------------------------------------------------------
insert into auth.users (id, email, aud, role) values
  ('b1200000-0000-4000-8000-000000000001', 'pgtap-b12s-admin@pgtap.invalid',  'authenticated', 'authenticated'),
  ('b1200000-0000-4000-8000-000000000002', 'pgtap-b12s-sup@pgtap.invalid',    'authenticated', 'authenticated'),
  ('b1200000-0000-4000-8000-000000000003', 'pgtap-b12s-guard@pgtap.invalid',  'authenticated', 'authenticated'),
  ('b1200000-0000-4000-8000-000000000004', 'pgtap-b12s-guard2@pgtap.invalid', 'authenticated', 'authenticated'),
  ('b1200000-0000-4000-8000-000000000005', 'pgtap-b12s-head@pgtap.invalid',    'authenticated', 'authenticated'),
  ('b1200000-0000-4000-8000-000000000006', 'pgtap-b12s-cover@pgtap.invalid',   'authenticated', 'authenticated'),
  ('b1200000-0000-4000-8000-000000000007', 'pgtap-b12s-nolink@pgtap.invalid',  'authenticated', 'authenticated');
update public.profiles set roles = array['admin'],      status = 'active' where id = 'b1200000-0000-4000-8000-000000000001';
update public.profiles set roles = array['supervisor'], status = 'active' where id in ('b1200000-0000-4000-8000-000000000002', 'b1200000-0000-4000-8000-000000000006', 'b1200000-0000-4000-8000-000000000007');
update public.profiles set roles = array['sa'],         status = 'active' where id = 'b1200000-0000-4000-8000-000000000005';
update public.profiles set roles = array['guard'],      status = 'active' where id in ('b1200000-0000-4000-8000-000000000003', 'b1200000-0000-4000-8000-000000000004');

insert into public.employees (id, employee_type, status, full_name, user_id) values
  ('e1200000-0000-4000-8000-000000000001', 'guard', 'on_duty', 'Pgtap Guard One', 'b1200000-0000-4000-8000-000000000003'),
  ('e1200000-0000-4000-8000-000000000002', 'guard', 'on_duty', 'Pgtap Guard Two', 'b1200000-0000-4000-8000-000000000004');

-- Row-scope fixtures (#2300): D1 is the supervisor's detachment, D2 another one; the head SA heads client CH, whose store SH has no detachment.
insert into public.clients (id, name) values
  ('c1200000-0000-4000-8000-000000000001', 'pgTAP B12S client'),
  ('c1200000-0000-4000-8000-000000000002', 'pgTAP B12S head client');
insert into public.detachments (id, name, area, city, client_id, start_date) values
  ('d1200000-0000-4000-8000-000000000001', 'pgTAP B12S D1', 'NCR', 'Pgtap City', 'c1200000-0000-4000-8000-000000000001', '2025-01-01'),
  ('d1200000-0000-4000-8000-000000000002', 'pgTAP B12S D2', 'NCR', 'Pgtap City', 'c1200000-0000-4000-8000-000000000001', '2025-01-01');
insert into public.stores (id, name, area, client_id) values
  ('51200000-0000-4000-8000-000000000001', 'pgTAP B12S SH', 'NCR', 'c1200000-0000-4000-8000-000000000002');
insert into public.employees (id, employee_type, status, full_name, user_id) values
  ('e1200000-0000-4000-8000-000000000012', 'supervisor', 'on_duty', 'Pgtap B12S Sup',   'b1200000-0000-4000-8000-000000000002'),
  ('e1200000-0000-4000-8000-000000000015', 'sa',         'on_duty', 'Pgtap B12S Head',  'b1200000-0000-4000-8000-000000000005'),
  ('e1200000-0000-4000-8000-000000000016', 'supervisor', 'on_duty', 'Pgtap B12S Cover', 'b1200000-0000-4000-8000-000000000006'),
  ('e1200000-0000-4000-8000-000000000017', 'supervisor', 'on_duty', 'Pgtap B12S NoLink','b1200000-0000-4000-8000-000000000007');
insert into public.detachment_supervisors (detachment_id, employee_id) values ('d1200000-0000-4000-8000-000000000001', 'e1200000-0000-4000-8000-000000000012');
insert into public.sa_client_heads (employee_id, client_id) values ('e1200000-0000-4000-8000-000000000015', 'c1200000-0000-4000-8000-000000000002');
insert into public.dar_supervisor_coverage (detachment_id, covering_employee_id, covering_from, covering_until) values
  ('d1200000-0000-4000-8000-000000000002', 'e1200000-0000-4000-8000-000000000016', '2026-11-01', '2026-11-05');

-- a6: supervisor-filed, no detachment, guard's HOME store SH (the store arm is gated on filed_via = 'guard', so the head SA must not read it).
-- a1: D1, a2: D2 (inside the cover window), a3: legacy guard-filed (no detachment) on the head client's store, a4: D2 (after the cover window) whose guard's HOME store is the head client's SH (the store arm must stay closed for a row that has a detachment).
insert into public.beyond_12_hours (id, guard_id, submitted_by, report_type, incident_date, reason, detachment_id, store_id) values
  ('b1200000-0000-4000-8000-0000000000a1', 'e1200000-0000-4000-8000-000000000001', 'b1200000-0000-4000-8000-000000000003', 'beyond_12_hours', '2026-11-01', 'synthetic one',   'd1200000-0000-4000-8000-000000000001', null),
  ('b1200000-0000-4000-8000-0000000000a2', 'e1200000-0000-4000-8000-000000000002', 'b1200000-0000-4000-8000-000000000004', 'unmanned_post',   '2026-11-02', 'synthetic two',   'd1200000-0000-4000-8000-000000000002', null),
  ('b1200000-0000-4000-8000-0000000000a3', 'e1200000-0000-4000-8000-000000000002', 'b1200000-0000-4000-8000-000000000004', 'beyond_12_hours', '2026-11-03', 'synthetic three', null, '51200000-0000-4000-8000-000000000001'),
  ('b1200000-0000-4000-8000-0000000000a4', 'e1200000-0000-4000-8000-000000000002', 'b1200000-0000-4000-8000-000000000004', 'beyond_12_hours', '2026-12-01', 'synthetic four',  'd1200000-0000-4000-8000-000000000002', '51200000-0000-4000-8000-000000000001');
insert into public.beyond_12_hours (id, guard_id, submitted_by, report_type, incident_date, reason, detachment_id, store_id, filed_via) values
  ('b1200000-0000-4000-8000-0000000000a6', 'e1200000-0000-4000-8000-000000000002', 'b1200000-0000-4000-8000-000000000001', 'beyond_12_hours', '2026-11-04', 'synthetic six', null, '51200000-0000-4000-8000-000000000001', 'supervisor');

-- ===== columns, defaults, constraints, indexes ============================================================================
select is(
  (select string_agg(c, ',' order by c) from unnest(array[
     'stage','filed_via','detachment_id','shift','post_assigned','regular_end_at','time_out_at','recalled_guard_id','recalled_at',
     'recalled_time_in_at','recalled_duty_end_at','unmanned_from_at','hazard_pay','reported_by_name','finalized_at','finalized_by',
     'deployment_ack_at','deployment_ack_by','manhour_ack_at','manhour_ack_by','updated_at','duplicate_override','applied_op_ids']) c
   where not exists (select 1 from information_schema.columns k where k.table_schema = 'public' and k.table_name = 'beyond_12_hours' and k.column_name = c)),
  null, 'all 23 new columns exist');

select is(
  (select string_agg(column_name, ',' order by column_name) from information_schema.columns
    where table_schema = 'public' and table_name = 'beyond_12_hours' and column_name in ('stage','filed_via','updated_at','duplicate_override','applied_op_ids') and is_nullable = 'NO'),
  'applied_op_ids,duplicate_override,filed_via,stage,updated_at', 'stage, filed_via, updated_at, duplicate_override and applied_op_ids are NOT NULL');

select is(
  (select stage || '/' || filed_via || '/' || duplicate_override::text || '/' || cardinality(applied_op_ids)::text from public.beyond_12_hours where id = 'b1200000-0000-4000-8000-0000000000a1'),
  'initial/guard/false/0', 'the column defaults (a row written without them is an initial, guard-filed, no-override, no-receipts row)');

select throws_ok($$ update public.beyond_12_hours set stage = 'draft' where id = 'b1200000-0000-4000-8000-0000000000a1' $$, '23514', null, 'the stage CHECK rejects an unknown stage');
select throws_ok($$ update public.beyond_12_hours set filed_via = 'robot' where id = 'b1200000-0000-4000-8000-0000000000a1' $$, '23514', null, 'the filed_via CHECK rejects an unknown source');
select throws_ok($$ update public.beyond_12_hours set shift = 'dusk' where id = 'b1200000-0000-4000-8000-0000000000a1' $$, '23514', null, 'the shift CHECK rejects an unknown shift');

select is(
  (select confdeltype::text from pg_constraint where conrelid = 'public.beyond_12_hours'::regclass and contype = 'f'
     and conkey = array[(select attnum from pg_attribute where attrelid = 'public.beyond_12_hours'::regclass and attname = 'recalled_guard_id')]),
  'n', 'recalled_guard_id references employees ON DELETE SET NULL');

select is(
  (select string_agg(i, ',' order by i) from unnest(array[
     'idx_beyond_12_hours_detachment_incident','idx_beyond_12_hours_guard_incident_type','idx_beyond_12_hours_recalled_guard_id',
     'idx_beyond_12_hours_finalized_by','idx_beyond_12_hours_deployment_ack_by','idx_beyond_12_hours_manhour_ack_by']) i
   where not exists (select 1 from pg_indexes x where x.schemaname = 'public' and x.tablename = 'beyond_12_hours' and x.indexname = i)),
  null, 'the lookup and foreign-key indexes exist');

-- ===== policies and grants: reads unchanged, no direct writes ===========================================================
select is(
  (select string_agg(policyname || ':' || cmd, ',' order by policyname) from pg_policies where schemaname = 'public' and tablename = 'beyond_12_hours'),
  'beyond_12: read own or higher:SELECT', 'only the SELECT policy remains on beyond_12_hours');

select is(
  (select string_agg(p, ',' order by p) from unnest(array['INSERT','UPDATE','DELETE','TRUNCATE','REFERENCES','TRIGGER']) p
    where has_table_privilege('authenticated', 'public.beyond_12_hours', p)),
  null, 'authenticated holds no write privilege on beyond_12_hours');
select ok(has_table_privilege('authenticated', 'public.beyond_12_hours', 'SELECT'), 'authenticated keeps SELECT');
select is(
  (select string_agg(p, ',' order by p) from unnest(array['SELECT','INSERT','UPDATE','DELETE']) p where has_table_privilege('anon', 'public.beyond_12_hours', p)),
  null, 'anon has no privilege on beyond_12_hours');

-- ===== behaviour as the real session roles ===============================================================================
set local role authenticated;

select set_config('request.jwt.claims', '{"sub":"b1200000-0000-4000-8000-000000000003","role":"authenticated"}', true);
select throws_ok($$ insert into public.beyond_12_hours (guard_id, submitted_by, report_type, incident_date)
                    values ('e1200000-0000-4000-8000-000000000001', 'b1200000-0000-4000-8000-000000000003', 'beyond_12_hours', '2026-11-03') $$,
                 '42501', null, 'a guard can no longer insert directly (the self-filing path is closed)');
select is((select count(*)::int from public.beyond_12_hours), 1, 'a guard still reads only their own row');

select set_config('request.jwt.claims', '{"sub":"b1200000-0000-4000-8000-000000000004","role":"authenticated"}', true);
select is((select string_agg(right(id::text, 2), ',' order by id) from public.beyond_12_hours), 'a2,a3,a4', 'the filer reads their own rows, whatever the detachment');

select set_config('request.jwt.claims', '{"sub":"b1200000-0000-4000-8000-000000000002","role":"authenticated"}', true);
select throws_ok($$ update public.beyond_12_hours set deployment_ack_at = now() $$, '42501', null, 'a supervisor cannot set an acknowledgement by direct UPDATE');
select throws_ok($$ delete from public.beyond_12_hours $$, '42501', null, 'a supervisor cannot DELETE');
select is((select string_agg(right(id::text, 2), ',' order by id) from public.beyond_12_hours), 'a1', 'a supervisor linked to D1 reads the D1 report (allow)');
select is((select count(*)::int from public.beyond_12_hours where id in ('b1200000-0000-4000-8000-0000000000a2', 'b1200000-0000-4000-8000-0000000000a3', 'b1200000-0000-4000-8000-0000000000a4')),
  0, 'the same supervisor cannot read a report of another detachment or store (deny: was org-wide before #2300)');

select set_config('request.jwt.claims', '{"sub":"b1200000-0000-4000-8000-000000000005","role":"authenticated"}', true);
select is((select string_agg(right(id::text, 2), ',' order by id) from public.beyond_12_hours), 'a3', 'a head SA reads a legacy report on a store of their head client and nothing else');
select is((select count(*)::int from public.beyond_12_hours where id = 'b1200000-0000-4000-8000-0000000000a6'), 0,
  'a head SA cannot read a supervisor-filed report with no detachment through the store arm (deny: the arm needs filed_via = guard)');

select set_config('request.jwt.claims', '{"sub":"b1200000-0000-4000-8000-000000000006","role":"authenticated"}', true);
select is((select string_agg(right(id::text, 2), ',' order by id) from public.beyond_12_hours), 'a2', 'a covering supervisor reads the report whose incident_date is inside the coverage window, not the one after it');

select set_config('request.jwt.claims', '{"sub":"b1200000-0000-4000-8000-000000000007","role":"authenticated"}', true);
select is((select count(*)::int from public.beyond_12_hours), 0, 'an sa/supervisor with no link reads no report');

select set_config('request.jwt.claims', '{"sub":"b1200000-0000-4000-8000-000000000001","role":"authenticated"}', true);
select is((select count(*)::int from public.beyond_12_hours), 5, 'an admin still reads every row');
select throws_ok($$ update public.beyond_12_hours set stage = 'final' $$, '42501', null, 'an admin cannot change the stage by direct UPDATE either');

reset role;

-- ===== merge_detachment keeps a supervisor-filed report reachable (R1-B1) ================================================
-- a5 was filed at D3 for a guard whose home store is SH (head SA's client); D3 is merged into D4, which the supervisor handles.
insert into public.detachments (id, name, area, city, client_id, start_date) values
  ('d1200000-0000-4000-8000-000000000003', 'pgTAP B12S D3', 'NCR', 'Pgtap City', 'c1200000-0000-4000-8000-000000000001', '2025-01-01'),
  ('d1200000-0000-4000-8000-000000000004', 'pgTAP B12S D4', 'NCR', 'Pgtap City', 'c1200000-0000-4000-8000-000000000001', '2025-01-01');
insert into public.detachment_supervisors (detachment_id, employee_id) values ('d1200000-0000-4000-8000-000000000004', 'e1200000-0000-4000-8000-000000000012');
insert into public.beyond_12_hours (id, guard_id, submitted_by, report_type, incident_date, reason, detachment_id, store_id, filed_via) values
  ('b1200000-0000-4000-8000-0000000000a5', 'e1200000-0000-4000-8000-000000000002', 'b1200000-0000-4000-8000-000000000001', 'beyond_12_hours', '2026-11-10', 'synthetic five', 'd1200000-0000-4000-8000-000000000003', '51200000-0000-4000-8000-000000000001', 'supervisor');
select public.merge_detachment('d1200000-0000-4000-8000-000000000003', 'd1200000-0000-4000-8000-000000000004');
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"b1200000-0000-4000-8000-000000000002","role":"authenticated"}', true);
select is((select count(*)::int from public.beyond_12_hours where id = 'b1200000-0000-4000-8000-0000000000a5'), 1,
  'after the merge the destination supervisor reads the moved report (allow)');
select set_config('request.jwt.claims', '{"sub":"b1200000-0000-4000-8000-000000000005","role":"authenticated"}', true);
select is((select count(*)::int from public.beyond_12_hours where id = 'b1200000-0000-4000-8000-0000000000a5'), 0,
  'after the merge the home-store head SA does not read the supervisor-filed report (deny: it must not fall into the store arm)');
reset role;

-- ===== registry rows ===================================================================================================
select is(
  (select string_agg(key || ':' || source || ':' || severity || ':' || action_required::text || ':' || route_via_registry::text || ':' || channels::text, ',' order by key)
     from public.notification_registry where key in ('beyond_12_filed', 'beyond_12_finalized', 'beyond_12_updated')),
  'beyond_12_filed:admin:medium:true:true:{in_app},beyond_12_finalized:admin:medium:true:true:{in_app},beyond_12_updated:admin:medium:false:true:{in_app}',
  'the three beyond_12 registry rows exist (in_app, routed through the registry)');
select is(
  (select count(*)::int from public.notification_registry
    where key in ('beyond_12_filed', 'beyond_12_finalized', 'beyond_12_updated')
      and audience = '[{"t":"class_admin","c":"deployment"},{"t":"class_admin","c":"manhour"},{"t":"class_manager","c":"deployment"},{"t":"class_manager","c":"manhour"}]'::jsonb),
  3, 'each registry row notifies Post Deployment and Manhour (admins and class managers)');

select * from finish();
rollback;
