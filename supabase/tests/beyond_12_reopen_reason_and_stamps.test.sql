-- Proof for the Beyond 12 audit stamps, the stored reopen reason and the 24 h "still Initial" claim (plan
-- docs/superpowers/plans/2026-11-17-beyond-12-audit-reminder.md, section 1.6 and section 5). Executed as the real session roles
-- (`set local role` + request.jwt.claims). Synthetic fixtures only; everything rolls back. Run by `supabase test db`. The two-session races of
-- the claim are proved in scripts/sql-arms/20261217100000-beyond12-reminder-claim.mjs.
--
-- Under test (supabase/migrations/20261217100000_beyond_12_reopen_reason_and_stamps.sql):
--   beyond12_update  stamps updated_by + edited_at on an applied edit only (replayed / stale / locked / invalid write nothing)
--   beyond12_reopen  stores the trimmed reason + reopened_by + reopened_at (5..500 characters, 22023 otherwise); a second reopen overwrites
--   beyond12_claim_overdue_initials / beyond12_release_initial_reminder  (EXECUTE: service_role only)
--   the six columns, the reopen_reason CHECK, the column privileges, the three registry rows
--
-- Cast: S1 (supervisor, covers D1), S2 (a second supervisor, covers D1), DEP (admin, class deployment), MAN (admin, class manhour).
begin;
create extension if not exists pgtap with schema extensions;
select plan(83);

-- ---- fixtures (privileged connection) --------------------------------------------------------------------------------------
insert into auth.users (id, email, aud, role)
select ('b1220000-0000-4000-8000-0000000000' || n)::uuid, 'pgtap-b12a-' || n || '@pgtap.invalid', 'authenticated', 'authenticated'
from unnest(array['01','02','03','04']) n;
update public.profiles set roles = array['supervisor'], status = 'active' where id in ('b1220000-0000-4000-8000-000000000001', 'b1220000-0000-4000-8000-000000000002');
update public.profiles set roles = array['admin'], status = 'active', admin_classifications = array['deployment'] where id = 'b1220000-0000-4000-8000-000000000003';
update public.profiles set roles = array['admin'], status = 'active', admin_classifications = array['manhour']    where id = 'b1220000-0000-4000-8000-000000000004';

insert into public.clients (id, name) values ('c1220000-0000-4000-8000-000000000001', 'pgTAP B12A client');
insert into public.detachments (id, name, area, city, client_id, start_date) values
  ('d1220000-0000-4000-8000-000000000001', 'pgTAP B12A D1', 'NCR', 'Pgtap City', 'c1220000-0000-4000-8000-000000000001', '2025-01-01'),
  ('d1220000-0000-4000-8000-000000000002', 'pgTAP B12A D2', 'NCR', 'Pgtap City', 'c1220000-0000-4000-8000-000000000001', '2025-01-01');
-- The store of a report is NOT its detachment: S_D2 belongs to D2 while the claim fixtures below sit on D1.
insert into public.stores (id, name, area, client_id, detachment_id) values
  ('51220000-0000-4000-8000-000000000001', 'pgTAP B12A S1', 'NCR', 'c1220000-0000-4000-8000-000000000001', 'd1220000-0000-4000-8000-000000000001'),
  ('51220000-0000-4000-8000-000000000002', 'pgTAP B12A S2', 'NCR', 'c1220000-0000-4000-8000-000000000001', 'd1220000-0000-4000-8000-000000000002');

insert into public.employees (id, employee_type, status, full_name, user_id, linked_user_ids) values
  ('e1220000-0000-4000-8000-000000000001', 'supervisor', 'on_duty', 'Pgtap B12A Sup One', 'b1220000-0000-4000-8000-000000000001', '{}'),
  ('e1220000-0000-4000-8000-000000000002', 'supervisor', 'on_duty', 'Pgtap B12A Sup Two', 'b1220000-0000-4000-8000-000000000002', '{}');
insert into public.detachment_supervisors (detachment_id, employee_id) values
  ('d1220000-0000-4000-8000-000000000001', 'e1220000-0000-4000-8000-000000000001'),
  ('d1220000-0000-4000-8000-000000000001', 'e1220000-0000-4000-8000-000000000002');
insert into public.employees (id, employee_type, status, full_name, guard_code, detachment_id, store_id) values
  ('91220000-0000-4000-8000-000000000001', 'guard', 'on_duty', 'Pgtap B12A Guard One',   'PA9901', 'd1220000-0000-4000-8000-000000000001', '51220000-0000-4000-8000-000000000001'),
  ('91220000-0000-4000-8000-000000000002', 'guard', 'on_duty', 'Pgtap B12A Guard Two',   'PA9902', 'd1220000-0000-4000-8000-000000000001', '51220000-0000-4000-8000-000000000001'),
  ('91220000-0000-4000-8000-000000000003', 'guard', 'on_duty', 'Pgtap B12A Guard Three', 'PA9903', 'd1220000-0000-4000-8000-000000000002', null),
  ('91220000-0000-4000-8000-000000000004', 'guard', 'on_duty', 'Pgtap B12A Guard Four',  'PA9904', 'd1220000-0000-4000-8000-000000000001', '51220000-0000-4000-8000-000000000001');

select set_config('b12a.full', '{"report_type":"beyond_12_hours","guard_id":"91220000-0000-4000-8000-000000000001","incident_date":"2026-11-14","shift":"night","post_assigned":"Main Gate","reason":"Relief did not arrive","regular_end_at":"2026-11-14T23:00:00Z","time_out_at":"2026-11-14T23:34:00Z","recalled_guard_id":"91220000-0000-4000-8000-000000000003","recalled_at":"2026-11-14T22:50:00Z","recalled_time_in_at":"2026-11-14T23:34:00Z","recalled_duty_end_at":"2026-11-15T11:00:00Z","hazard_pay":true,"reported_by_name":"S One"}', true);
select set_config('b12a.init', '{"report_type":"beyond_12_hours","guard_id":"91220000-0000-4000-8000-000000000002","incident_date":"2026-11-14","reason":"Relief did not arrive"}', true);

-- ===== the columns, their privileges and the registry rows =======================================================================
select is(
  (select string_agg(c, ',' order by c) from unnest(array['updated_by','edited_at','reopened_by','reopened_at','reopen_reason','initial_reminder_at']) c
   where not exists (select 1 from information_schema.columns k where k.table_schema = 'public' and k.table_name = 'beyond_12_hours' and k.column_name = c)),
  null, 'the six new columns exist');
select is(
  (select string_agg(c, ',' order by c) from unnest(array['updated_by','edited_at','reopened_by','reopened_at','reopen_reason','initial_reminder_at']) c
   where (select is_nullable from information_schema.columns k where k.table_schema = 'public' and k.table_name = 'beyond_12_hours' and k.column_name = c) <> 'YES'
      or (select column_default from information_schema.columns k where k.table_schema = 'public' and k.table_name = 'beyond_12_hours' and k.column_name = c) is not null),
  null, 'all six are nullable with no default (no table rewrite)');
select is(
  (select string_agg(a.attname, ',' order by a.attname) from pg_constraint c join pg_attribute a on a.attrelid = c.conrelid and a.attnum = any (c.conkey)
    where c.conrelid = 'public.beyond_12_hours'::regclass and c.contype = 'f' and a.attname in ('updated_by', 'reopened_by')),
  'reopened_by,updated_by', 'updated_by and reopened_by reference auth.users');
select is(
  (select string_agg(distinct pg_get_constraintdef(c.oid), ' | ') from pg_constraint c where c.conrelid = 'public.beyond_12_hours'::regclass and c.conname = 'beyond_12_hours_reopen_reason_check'),
  'CHECK (((reopen_reason IS NULL) OR ((char_length(reopen_reason) >= 5) AND (char_length(reopen_reason) <= 500))))', 'reopen_reason is checked 5..500');
select is(
  (select count(*)::int from public.notification_registry
    where (source, key, enabled, route_via_registry) in (('admin','beyond_12_reopened',true,true), ('admin','beyond_12_initial_overdue',true,true), ('supervisor','beyond_12_initial_overdue_filer',true,true))),
  3, 'the three registry rows exist, enabled and routed');
select is((select audience::text from public.notification_registry where source = 'supervisor' and key = 'beyond_12_initial_overdue_filer'), '[{"t": "filer"}]', 'the filer reminder is addressed to the filer');
select is((select audience = (select audience from public.notification_registry where source = 'admin' and key = 'beyond_12_filed')
             from public.notification_registry where source = 'admin' and key = 'beyond_12_initial_overdue'),
          true, 'the department reminder reaches the same audience as beyond_12_filed (Deployment + Manhour)');
select is((select action_required::text || '/' || severity from public.notification_registry where source = 'admin' and key = 'beyond_12_reopened'), 'true/medium', 'beyond_12_reopened asks for action');
select is((select action_required::text from public.notification_registry where source = 'admin' and key = 'beyond_12_initial_overdue'), 'false', 'the department reminder is informational');
select is(
  (select string_agg(c, ',' order by c) from unnest(array['updated_by','edited_at','reopened_by','reopened_at','reopen_reason','initial_reminder_at']) c
   where has_column_privilege('authenticated', 'public.beyond_12_hours', c, 'UPDATE') or has_column_privilege('anon', 'public.beyond_12_hours', c, 'UPDATE')
      or has_column_privilege('anon', 'public.beyond_12_hours', c, 'SELECT')),
  null, 'no session role can UPDATE the new columns, and anon cannot read them');

-- ===== function grants ====================================================================================================
select is(
  (select string_agg(p.proname, ',' order by p.proname) from pg_proc p
    where p.pronamespace = 'public'::regnamespace and p.proname in ('beyond12_claim_overdue_initials', 'beyond12_release_initial_reminder')
      and has_function_privilege('service_role', p.oid, 'EXECUTE')),
  'beyond12_claim_overdue_initials,beyond12_release_initial_reminder', 'service_role can execute the claim and the release');
select is(
  (select string_agg(p.proname, ',' order by p.proname) from pg_proc p
    where p.pronamespace = 'public'::regnamespace and p.proname in ('beyond12_claim_overdue_initials', 'beyond12_release_initial_reminder')
      and (has_function_privilege('authenticated', p.oid, 'EXECUTE') or has_function_privilege('anon', p.oid, 'EXECUTE'))),
  null, 'authenticated and anon cannot execute either');
select is(
  (select string_agg(p.proname, ',' order by p.proname) from pg_proc p
    where p.pronamespace = 'public'::regnamespace and p.proname in ('beyond12_claim_overdue_initials', 'beyond12_release_initial_reminder', 'beyond12_update', 'beyond12_reopen')
      and (not p.prosecdef or not exists (select 1 from unnest(p.proconfig) c where c = 'search_path=public, pg_temp'))),
  null, 'all four are SECURITY DEFINER with the pinned search_path');
select is(
  (select string_agg(p.proname, ',' order by p.proname) from pg_proc p
    where p.pronamespace = 'public'::regnamespace and p.proname in ('beyond12_update', 'beyond12_reopen')
      and has_function_privilege('authenticated', p.oid, 'EXECUTE') and not has_function_privilege('anon', p.oid, 'EXECUTE') and not has_function_privilege('service_role', p.oid, 'EXECUTE')),
  'beyond12_reopen,beyond12_update', 'the replaced update / reopen keep their grants (authenticated only)');

-- ===== the claim: fixtures (inserted directly; the claim reads created_at) ============================================
-- A: supervisor-filed Initial, 25 h old, store S2 (D2) but detachment D1.  H: the same, 27 h old (the oldest).  B: 23 h old.  C: Final, 30 h old.
-- D: a retired guard-form row left at Initial, 30 h old.  F: Initial, 25 h old, already marked.  N: Initial, 25 h old, no detachment.
insert into public.beyond_12_hours (id, guard_id, submitted_by, store_id, report_type, incident_date, reason, stage, filed_via, detachment_id, created_at, initial_reminder_at) values
  ('a1220000-0000-4000-8000-0000000000a1', '91220000-0000-4000-8000-000000000001', 'b1220000-0000-4000-8000-000000000001', '51220000-0000-4000-8000-000000000002', 'unmanned_post',   '2026-10-01', 'claim A', 'initial', 'supervisor', 'd1220000-0000-4000-8000-000000000001', now() - interval '25 hours', null),
  ('a1220000-0000-4000-8000-0000000000a8', '91220000-0000-4000-8000-000000000002', 'b1220000-0000-4000-8000-000000000002', null,                                   'beyond_12_hours', '2026-10-02', 'claim H', 'initial', 'supervisor', 'd1220000-0000-4000-8000-000000000001', now() - interval '27 hours', null),
  ('a1220000-0000-4000-8000-0000000000b1', '91220000-0000-4000-8000-000000000003', 'b1220000-0000-4000-8000-000000000001', null,                                   'beyond_12_hours', '2026-10-03', 'claim B', 'initial', 'supervisor', 'd1220000-0000-4000-8000-000000000001', now() - interval '23 hours', null),
  ('a1220000-0000-4000-8000-0000000000c1', '91220000-0000-4000-8000-000000000003', 'b1220000-0000-4000-8000-000000000001', null,                                   'beyond_12_hours', '2026-10-04', 'claim C', 'final',   'supervisor', 'd1220000-0000-4000-8000-000000000001', now() - interval '30 hours', null),
  ('a1220000-0000-4000-8000-0000000000d1', '91220000-0000-4000-8000-000000000004', 'b1220000-0000-4000-8000-000000000001', null,                                   'beyond_12_hours', '2026-10-05', 'claim D', 'initial', 'guard',      null,                                   now() - interval '30 hours', null),
  ('a1220000-0000-4000-8000-0000000000f1', '91220000-0000-4000-8000-000000000004', 'b1220000-0000-4000-8000-000000000001', null,                                   'beyond_12_hours', '2026-10-06', 'claim F', 'initial', 'supervisor', 'd1220000-0000-4000-8000-000000000001', now() - interval '25 hours', now() - interval '1 hour'),
  ('a1220000-0000-4000-8000-0000000000e1', '91220000-0000-4000-8000-000000000004', 'b1220000-0000-4000-8000-000000000001', null,                                   'beyond_12_hours', '2026-10-07', 'claim N', 'initial', 'supervisor', null,                                   now() - interval '25 hours', null);
select set_config('b12a.claimed_before', (select count(*)::text from public.beyond_12_hours where initial_reminder_at is not null), true);

-- ===== the claim, as authenticated / anon: refused =======================================================================
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"b1220000-0000-4000-8000-000000000003","role":"authenticated"}', true);
select throws_ok($$ select * from public.beyond12_claim_overdue_initials() $$, '42501', null, 'authenticated (an admin) cannot call the claim');
select throws_ok($$ select public.beyond12_release_initial_reminder(array['a1220000-0000-4000-8000-0000000000a1']::uuid[]) $$, '42501', null, 'authenticated cannot call the release');
select throws_ok($$ update public.beyond_12_hours set initial_reminder_at = null $$, '42501', null, 'authenticated cannot UPDATE the new columns directly');
reset role;
set local role anon;
select throws_ok($$ select * from public.beyond12_claim_overdue_initials() $$, '42501', null, 'anon cannot call the claim');
select throws_ok($$ select public.beyond12_release_initial_reminder(array['a1220000-0000-4000-8000-0000000000a1']::uuid[]) $$, '42501', null, 'anon cannot call the release');
reset role;

-- ===== the claim, as service_role (a real call) ===========================================================================
set local role service_role;
select is((select count(*)::int from public.beyond12_claim_overdue_initials(1)), 1, 'p_limit 1 claims one report');
reset role;
select is((select initial_reminder_at is not null from public.beyond_12_hours where id = 'a1220000-0000-4000-8000-0000000000a8'), true, '... the OLDEST eligible one (27 h)');
select is((select initial_reminder_at is null from public.beyond_12_hours where id = 'a1220000-0000-4000-8000-0000000000a1'), true, '... and the newer one is left for the next call');

set local role service_role;
select is((select string_agg(report_id::text, ',' order by report_id) from public.beyond12_claim_overdue_initials(null)), 'a1220000-0000-4000-8000-0000000000a1,a1220000-0000-4000-8000-0000000000e1',
          'a NULL limit means the default; the next call claims A and N and nothing else (B is 23 h, C is Final, D is a guard-form row, F is already marked)');
reset role;
set local role service_role;
select is((select count(*)::int from public.beyond12_claim_overdue_initials(500)), 0, 'a further call returns nothing: one claim per report');
reset role;

select is((select string_agg(left(id::text, 36) || ':' || (initial_reminder_at is not null)::text, ',' order by id) from public.beyond_12_hours where id::text like 'a1220000-%'),
  'a1220000-0000-4000-8000-0000000000a1:true,a1220000-0000-4000-8000-0000000000a8:true,a1220000-0000-4000-8000-0000000000b1:false,a1220000-0000-4000-8000-0000000000c1:false,a1220000-0000-4000-8000-0000000000d1:false,a1220000-0000-4000-8000-0000000000e1:true,a1220000-0000-4000-8000-0000000000f1:true',
  'only A, H, N are newly marked (F already was); B, C, D are untouched');

-- returned columns: re-arm A and N, claim them as service_role, read the five output values
update public.beyond_12_hours set initial_reminder_at = null where id in ('a1220000-0000-4000-8000-0000000000a1', 'a1220000-0000-4000-8000-0000000000e1');
select set_config('b12a.a_updated_at', (select updated_at::text from public.beyond_12_hours where id = 'a1220000-0000-4000-8000-0000000000a1'), true);
set local role service_role;
create temp table b12a_claimed on commit drop as select * from public.beyond12_claim_overdue_initials(25);
reset role;
select is((select count(*)::int from b12a_claimed), 2, 'two reports come back after re-arming A and N');
select is((select filer_id from b12a_claimed where report_id = 'a1220000-0000-4000-8000-0000000000a1'), 'b1220000-0000-4000-8000-000000000001'::uuid, 'filer_id is submitted_by');
select is((select det_id from b12a_claimed where report_id = 'a1220000-0000-4000-8000-0000000000a1'), 'd1220000-0000-4000-8000-000000000001'::uuid,
          'det_id is the DETACHMENT (D1), not the store''s detachment (the report''s store sits on D2)');
select is((select kind from b12a_claimed where report_id = 'a1220000-0000-4000-8000-0000000000a1'), 'unmanned_post', 'kind is the report type');
select is((select filed_at = created_at from b12a_claimed c join public.beyond_12_hours b on b.id = c.report_id where c.report_id = 'a1220000-0000-4000-8000-0000000000a1'), true, 'filed_at is created_at');
select is((select det_id from b12a_claimed where report_id = 'a1220000-0000-4000-8000-0000000000e1'), null::uuid, 'a report with no detachment comes back with a NULL det_id');
select is((select updated_at::text from public.beyond_12_hours where id = 'a1220000-0000-4000-8000-0000000000a1'), current_setting('b12a.a_updated_at'),
          'the claim does not touch updated_at (an open edit form is never made stale)');

-- release gives the marker back (Initial rows only)
set local role service_role;
select is(public.beyond12_release_initial_reminder(array['a1220000-0000-4000-8000-0000000000a1', 'a1220000-0000-4000-8000-0000000000c1']::uuid[]), 1,
          'release returns 1: A (Initial) is released, C (Final) is not touched');
select is(public.beyond12_release_initial_reminder(null), 0, 'a NULL array releases nothing');
select is(public.beyond12_release_initial_reminder('{}'::uuid[]), 0, 'an empty array releases nothing');
select is((select report_id from public.beyond12_claim_overdue_initials(25)), 'a1220000-0000-4000-8000-0000000000a1'::uuid, 'a released report is claimed again by the next run');
reset role;

-- ===== stamps: update ===========================================================================================================
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"b1220000-0000-4000-8000-000000000001","role":"authenticated"}', true);
select is((select r->>'status' from (select public.beyond12_file('d1220000-0000-4000-8000-000000000001', current_setting('b12a.init')::jsonb, 'initial', 'c1220000-0000-4000-8000-000000000001') r) x), 'created', 'S1 files an Initial');
select is((select updated_by is null and edited_at is null and reopened_by is null and reopened_at is null and reopen_reason is null and initial_reminder_at is null
             from public.beyond_12_hours where client_submission_id = 'c1220000-0000-4000-8000-000000000001'), true, 'a freshly filed report has none of the six stamps');
select set_config('b12a.i1', (select id::text from public.beyond_12_hours where client_submission_id = 'c1220000-0000-4000-8000-000000000001'), true);
select set_config('b12a.i1ts', (select updated_at::text from public.beyond_12_hours where id = current_setting('b12a.i1')::uuid), true);

-- stale: nothing is written
select is((select r->>'status' from (select public.beyond12_update(current_setting('b12a.i1')::uuid, current_setting('b12a.i1ts')::timestamptz - interval '1 second', 'a1220000-0000-4000-8000-000000000101', '{"post_assigned":"Gate 2"}'::jsonb, false) r) x), 'stale', 'a stale edit is answered stale');
select is((select updated_by is null and edited_at is null from public.beyond_12_hours where id = current_setting('b12a.i1')::uuid), true, '... and stamps nothing');
-- invalid: nothing is written
select is((select r->>'status' from (select public.beyond12_update(current_setting('b12a.i1')::uuid, current_setting('b12a.i1ts')::timestamptz, 'a1220000-0000-4000-8000-000000000102', '{"guard_id":null}'::jsonb, false) r) x), 'invalid', 'an invalid edit is answered invalid');
select is((select updated_by is null and edited_at is null from public.beyond_12_hours where id = current_setting('b12a.i1')::uuid), true, '... and stamps nothing');
-- applied
select is((select r->>'status' from (select public.beyond12_update(current_setting('b12a.i1')::uuid, current_setting('b12a.i1ts')::timestamptz, 'a1220000-0000-4000-8000-000000000103', '{"post_assigned":"Gate 2"}'::jsonb, false) r) x), 'updated', 'S1''s edit is applied');
select is((select updated_by from public.beyond_12_hours where id = current_setting('b12a.i1')::uuid), 'b1220000-0000-4000-8000-000000000001'::uuid, 'updated_by is the editor');
select is((select edited_at is not null and edited_at >= (current_setting('b12a.i1ts')::timestamptz) from public.beyond_12_hours where id = current_setting('b12a.i1')::uuid), true, 'edited_at is set');
select set_config('b12a.i1_edited', (select edited_at::text from public.beyond_12_hours where id = current_setting('b12a.i1')::uuid), true);
select set_config('b12a.i1ts2', (select updated_at::text from public.beyond_12_hours where id = current_setting('b12a.i1')::uuid), true);
-- replay: the same op id again writes nothing
select is((select r->>'status' from (select public.beyond12_update(current_setting('b12a.i1')::uuid, current_setting('b12a.i1ts')::timestamptz, 'a1220000-0000-4000-8000-000000000103', '{"post_assigned":"Gate 2"}'::jsonb, false) r) x), 'replayed', 'the same op id is replayed');
select is((select edited_at::text from public.beyond_12_hours where id = current_setting('b12a.i1')::uuid), current_setting('b12a.i1_edited'), '... and edited_at is unchanged');
-- the claim of a different report does not disturb it; a reopen-free edit by S2 moves the stamps to S2
select set_config('request.jwt.claims', '{"sub":"b1220000-0000-4000-8000-000000000002","role":"authenticated"}', true);
select is((select r->>'status' from (select public.beyond12_update(current_setting('b12a.i1')::uuid, current_setting('b12a.i1ts2')::timestamptz, 'a1220000-0000-4000-8000-000000000104', '{"post_assigned":"Gate 3"}'::jsonb, false) r) x), 'updated', 'S2 edits the same report');
select is((select updated_by from public.beyond_12_hours where id = current_setting('b12a.i1')::uuid), 'b1220000-0000-4000-8000-000000000002'::uuid, 'updated_by moves to the latest editor');
select is((select edited_at > current_setting('b12a.i1_edited')::timestamptz from public.beyond_12_hours where id = current_setting('b12a.i1')::uuid), true, '... and edited_at moves forward');

-- ===== edit -> close -> reopen -> edit ==========================================================================================
select set_config('request.jwt.claims', '{"sub":"b1220000-0000-4000-8000-000000000001","role":"authenticated"}', true);
select is((select r->>'status' from (select public.beyond12_file('d1220000-0000-4000-8000-000000000001', current_setting('b12a.full')::jsonb, 'final', 'c1220000-0000-4000-8000-000000000002') r) x), 'created', 'S1 files a Final');
select set_config('b12a.x', (select id::text from public.beyond_12_hours where client_submission_id = 'c1220000-0000-4000-8000-000000000002'), true);
select is((select r->>'status' from (select public.beyond12_update(current_setting('b12a.x')::uuid, (select updated_at from public.beyond_12_hours where id = current_setting('b12a.x')::uuid), 'a1220000-0000-4000-8000-000000000201', '{"post_assigned":"Gate 7"}'::jsonb, false) r) x), 'updated', 'S1 edits the Final');
select set_config('b12a.x_edited', (select edited_at::text from public.beyond_12_hours where id = current_setting('b12a.x')::uuid), true);

select set_config('request.jwt.claims', '{"sub":"b1220000-0000-4000-8000-000000000003","role":"authenticated"}', true);
select is((select r->>'status' from (select public.beyond12_acknowledge(current_setting('b12a.x')::uuid, 'deployment', (select updated_at from public.beyond_12_hours where id = current_setting('b12a.x')::uuid)) r) x), 'acknowledged', 'Deployment acknowledges');
select set_config('request.jwt.claims', '{"sub":"b1220000-0000-4000-8000-000000000004","role":"authenticated"}', true);
select is((select (r->>'closed') from (select public.beyond12_acknowledge(current_setting('b12a.x')::uuid, 'manhour', (select updated_at from public.beyond_12_hours where id = current_setting('b12a.x')::uuid)) r) x), 'true', 'Manhour acknowledges: the report is closed');

-- a closed report is locked: an edit writes nothing
select set_config('request.jwt.claims', '{"sub":"b1220000-0000-4000-8000-000000000001","role":"authenticated"}', true);
select is((select r->>'status' from (select public.beyond12_update(current_setting('b12a.x')::uuid, (select updated_at from public.beyond_12_hours where id = current_setting('b12a.x')::uuid), 'a1220000-0000-4000-8000-000000000202', '{"post_assigned":"Gate 8"}'::jsonb, false) r) x), 'locked', 'a closed report is locked');
select is((select edited_at::text from public.beyond_12_hours where id = current_setting('b12a.x')::uuid), current_setting('b12a.x_edited'), '... and a locked edit stamps nothing');

-- reopen: the reason is validated BEFORE anything is written
select set_config('request.jwt.claims', '{"sub":"b1220000-0000-4000-8000-000000000003","role":"authenticated"}', true);
select throws_ok($$ select public.beyond12_reopen(current_setting('b12a.x')::uuid, 'abcd') $$, '22023', null, 'a 4-character reason is refused (22023)');
select throws_ok($$ select public.beyond12_reopen(current_setting('b12a.x')::uuid, '  ab   ') $$, '22023', null, 'a padded short reason is refused: only the trimmed text counts');
select throws_ok($$ select public.beyond12_reopen(current_setting('b12a.x')::uuid, repeat('r', 501)) $$, '22023', null, 'a 501-character reason is refused (22023)');
select throws_ok($$ select public.beyond12_reopen(current_setting('b12a.x')::uuid, null) $$, '22023', null, 'a NULL reason is refused');
select is((select reopened_at is null and reopened_by is null and reopen_reason is null and deployment_ack_at is not null from public.beyond_12_hours where id = current_setting('b12a.x')::uuid), true, '... and nothing was reopened or stored');
select is((select r->>'status' from (select public.beyond12_reopen(current_setting('b12a.i1')::uuid, 'not closed yet, so no') r) x), 'not_closed', 'an open report answers not_closed');
select is((select reopened_at is null and reopen_reason is null from public.beyond_12_hours where id = current_setting('b12a.i1')::uuid), true, '... and stores no reason');

select is((select r->>'status' from (select public.beyond12_reopen(current_setting('b12a.x')::uuid, '  Wrong shift recorded  ') r) x), 'reopened', 'Deployment reopens with a reason');
select is((select reopen_reason from public.beyond_12_hours where id = current_setting('b12a.x')::uuid), 'Wrong shift recorded', 'the trimmed reason is stored');
select is((select reopened_by from public.beyond_12_hours where id = current_setting('b12a.x')::uuid), 'b1220000-0000-4000-8000-000000000003'::uuid, 'reopened_by is the reopener');
select is((select reopened_at is not null from public.beyond_12_hours where id = current_setting('b12a.x')::uuid), true, 'reopened_at is set');
select is((select edited_at::text from public.beyond_12_hours where id = current_setting('b12a.x')::uuid), current_setting('b12a.x_edited'), 'a reopen does not move edited_at');
select is((select updated_by from public.beyond_12_hours where id = current_setting('b12a.x')::uuid), 'b1220000-0000-4000-8000-000000000001'::uuid, '... nor updated_by (S1 stays the last editor)');
select is((select deployment_ack_at is null and manhour_ack_at is null from public.beyond_12_hours where id = current_setting('b12a.x')::uuid), true, 'both acknowledgements are cleared');

-- the next edit is by S2: the edit stamps move, the reopen stamps stay
select set_config('request.jwt.claims', '{"sub":"b1220000-0000-4000-8000-000000000002","role":"authenticated"}', true);
select is((select r->>'status' from (select public.beyond12_update(current_setting('b12a.x')::uuid, (select updated_at from public.beyond_12_hours where id = current_setting('b12a.x')::uuid), 'a1220000-0000-4000-8000-000000000203', '{"post_assigned":"Gate 9"}'::jsonb, false) r) x), 'updated', 'S2 edits the reopened report');
select is((select updated_by from public.beyond_12_hours where id = current_setting('b12a.x')::uuid), 'b1220000-0000-4000-8000-000000000002'::uuid, 'updated_by = the second editor');
select is((select edited_at > current_setting('b12a.x_edited')::timestamptz from public.beyond_12_hours where id = current_setting('b12a.x')::uuid), true, 'edited_at moved past the first edit');
select is((select reopened_by::text || '/' || reopen_reason from public.beyond_12_hours where id = current_setting('b12a.x')::uuid), 'b1220000-0000-4000-8000-000000000003/Wrong shift recorded', 'reopened_* still names the reopener and the reason');
select set_config('b12a.x_reopened', (select reopened_at::text from public.beyond_12_hours where id = current_setting('b12a.x')::uuid), true);

-- close again, reopen by the other department with a 500-character reason: the last reopen overwrites
select set_config('request.jwt.claims', '{"sub":"b1220000-0000-4000-8000-000000000003","role":"authenticated"}', true);
select is((select r->>'status' from (select public.beyond12_acknowledge(current_setting('b12a.x')::uuid, 'deployment', (select updated_at from public.beyond_12_hours where id = current_setting('b12a.x')::uuid)) r) x), 'acknowledged', 'Deployment acknowledges again');
select set_config('request.jwt.claims', '{"sub":"b1220000-0000-4000-8000-000000000004","role":"authenticated"}', true);
select is((select (r->>'closed') from (select public.beyond12_acknowledge(current_setting('b12a.x')::uuid, 'manhour', (select updated_at from public.beyond_12_hours where id = current_setting('b12a.x')::uuid)) r) x), 'true', 'Manhour closes it again');
select is((select r->>'status' from (select public.beyond12_reopen(current_setting('b12a.x')::uuid, repeat('r', 500)) r) x), 'reopened', 'Manhour reopens with a 500-character reason (the limit is inclusive)');
select is((select char_length(reopen_reason) from public.beyond_12_hours where id = current_setting('b12a.x')::uuid), 500, 'all 500 characters are stored');
select is((select reopened_by from public.beyond_12_hours where id = current_setting('b12a.x')::uuid), 'b1220000-0000-4000-8000-000000000004'::uuid, 'a second reopen overwrites reopened_by');
select is((select reopened_at > current_setting('b12a.x_reopened')::timestamptz from public.beyond_12_hours where id = current_setting('b12a.x')::uuid), true, '... and reopened_at');
select is((select updated_by from public.beyond_12_hours where id = current_setting('b12a.x')::uuid), 'b1220000-0000-4000-8000-000000000002'::uuid, '... but the edit stamps still name the second editor');

-- the CHECK is the backstop behind the function
reset role;
select throws_ok($$ update public.beyond_12_hours set reopen_reason = 'abcd' where id = 'a1220000-0000-4000-8000-0000000000c1' $$, '23514', null, 'the CHECK refuses a 4-character reason written around the function (23514)');
select throws_ok($$ update public.beyond_12_hours set reopen_reason = repeat('r', 501) where id = 'a1220000-0000-4000-8000-0000000000c1' $$, '23514', null, 'the CHECK refuses a 501-character reason');

select * from finish();
rollback;
