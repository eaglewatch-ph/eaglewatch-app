-- Proof for the one-open-back-to-duty-request-per-guard rule (#2609 PR 3a), migration 20270115100300_gm_one_open_rbtd_per_guard.sql:
-- the partial unique index gmr_one_open_rbtd_per_guard on guard_movement_reports (guard_id) for movement_type request_back_to_duty and
-- review_status pending / needs_review / flagged / approved_back_to_duty. Run by `supabase test db`.
--
-- Each arm names the production failure it catches. The two-sessions-at-once proof is scripts/sql-arms/20270115100300-gm-one-open-rbtd-race.mjs
-- (one session cannot show a race); the TypeScript wording of the refusal is lib/movements/*.test.ts.
--
-- #2900 PR 8 conversion: no session role can write guard_movement_reports directly any more, so every session filing / edit / delete below goes through its DEFINER entry point (gm_submit_movement,
-- gm_edit_movement, gm_delete_movement, gm_file_movement). The table triggers that judge a session (rbtd_link_guard, rbtd_order_guard) are driven by the named service session of the editor, whose
-- user they still judge; the unique index and the owner-run core arms are unchanged.
-- Synthetic fixtures only (.invalid addresses, fixed UUIDs); everything rolls back.
begin;
-- #2900 PR 3 file B made the movement core owner-only: this test drives the core's own behaviour through an owner-run shim (a pg_temp function owned by the test runner), the way the DEFINER entry points reach it.
create function pg_temp.core_ct(p jsonb) returns jsonb language sql security definer as $shim$ select public.gm_commit_transition(p) $shim$;
create function pg_temp.core_cr(p jsonb) returns jsonb language sql security definer as $shim$ select public.gm_commit_revert_checked(p) $shim$;
create function pg_temp.core_au(a uuid, b text, c jsonb) returns integer language sql security definer as $shim$ select public.gm_apply_update(a, b, c) $shim$;
create function pg_temp.sm(g text, d text, t text, e text, x jsonb default '{}') returns jsonb language sql as $f$
  select jsonb_build_object('guard_id', g, 'detachment_id', d, 'movement_type', t, 'effective_date', e)
         || case when t = 'request_back_to_duty' then '{"rbtd_recommendation":"back_to_duty"}'::jsonb else '{}'::jsonb end
         || case when t in ('on_sick_leave', 'on_duty_borrowed') then jsonb_build_object('expected_return', (e::date + 10)::text) else '{}'::jsonb end || x $f$;   -- a filing payload for gm_submit_movement
create extension if not exists pgtap with schema extensions;
select plan(144);

-- ---- fixtures, created as the privileged connection ------------------------------------------------------------------
insert into auth.users (id, email, aud, role) values
  ('a5a5a5a5-0000-4000-8000-0000000000a1', 'pgtap-orb-admin@pgtap.invalid', 'authenticated', 'authenticated'),
  ('a5a5a5a5-0000-4000-8000-0000000000c1', 'pgtap-orb-super@pgtap.invalid', 'authenticated', 'authenticated'),
  ('a5a5a5a5-0000-4000-8000-0000000000c2', 'pgtap-orb-super-d1@pgtap.invalid', 'authenticated', 'authenticated'),
  ('a5a5a5a5-0000-4000-8000-0000000000c3', 'pgtap-orb-super-d2@pgtap.invalid', 'authenticated', 'authenticated'),
  ('a5a5a5a5-0000-4000-8000-0000000000c4', 'pgtap-orb-login-primary-alias@pgtap.invalid', 'authenticated', 'authenticated'),
  ('a5a5a5a5-0000-4000-8000-0000000000c5', 'pgtap-orb-login-two-aliases@pgtap.invalid', 'authenticated', 'authenticated'),
  ('a5a5a5a5-0000-4000-8000-0000000000a2', 'pgtap-orb-admin-write-restricted@pgtap.invalid', 'authenticated', 'authenticated'),
  ('a5a5a5a5-0000-4000-8000-0000000000a3', 'pgtap-orb-admin-all-restricted@pgtap.invalid', 'authenticated', 'authenticated'),
  ('a5a5a5a5-0000-4000-8000-0000000000a4', 'pgtap-orb-admin-unclassified@pgtap.invalid', 'authenticated', 'authenticated'),
  ('a5a5a5a5-0000-4000-8000-0000000000a5', 'pgtap-orb-admin-one-allowing-class@pgtap.invalid', 'authenticated', 'authenticated'),
  ('a5a5a5a5-0000-4000-8000-0000000000a6', 'pgtap-orb-super-admin@pgtap.invalid', 'authenticated', 'authenticated'),
  ('a5a5a5a5-0000-4000-8000-0000000000a7', 'pgtap-orb-dept-manager@pgtap.invalid', 'authenticated', 'authenticated');
-- Admin filers are judged like requireSectionEdit('deployment'): a classification with no 'all'/'write' restriction on deployment, or a bypass role.
-- a1: deployment (allowed); a2: accounting, restricted 'write'; a3: materials, restricted 'all'; a4: no classification; a5: accounting (restricted) +
-- operations (not): one allowing classification wins; a6: super_admin; a7: department_manager.
insert into public.admin_section_restrictions (classification, section_key, restricted_action) values
  ('accounting', 'deployment', 'write'), ('materials', 'deployment', 'all') on conflict do nothing;
update public.profiles set roles = array['admin'], status = 'active', admin_classifications = array['deployment']             where id = 'a5a5a5a5-0000-4000-8000-0000000000a1';
update public.profiles set roles = array['admin'], status = 'active', admin_classifications = array['accounting']             where id = 'a5a5a5a5-0000-4000-8000-0000000000a2';
update public.profiles set roles = array['admin'], status = 'active', admin_classifications = array['materials']              where id = 'a5a5a5a5-0000-4000-8000-0000000000a3';
update public.profiles set roles = array['admin'], status = 'active'                                                          where id = 'a5a5a5a5-0000-4000-8000-0000000000a4';
update public.profiles set roles = array['admin'], status = 'active', admin_classifications = array['accounting', 'operations'] where id = 'a5a5a5a5-0000-4000-8000-0000000000a5';
update public.profiles set roles = array['admin', 'super_admin'], status = 'active'                                           where id = 'a5a5a5a5-0000-4000-8000-0000000000a6';
update public.profiles set roles = array['admin', 'department_manager'], status = 'active'                                    where id = 'a5a5a5a5-0000-4000-8000-0000000000a7';
update public.profiles set roles = array['supervisor'], status = 'active' where id in
  ('a5a5a5a5-0000-4000-8000-0000000000c1', 'a5a5a5a5-0000-4000-8000-0000000000c2', 'a5a5a5a5-0000-4000-8000-0000000000c3',
   'a5a5a5a5-0000-4000-8000-0000000000c4', 'a5a5a5a5-0000-4000-8000-0000000000c5');

insert into public.clients (id, name) values ('c5c5c5c5-0000-4000-8000-000000000001', 'pgTAP ORB Client');
insert into public.detachments (id, name, area, city, client_id, start_date) values
  ('d5d5d5d5-0000-4000-8000-000000000001', 'pgTAP ORB D1', 'NCR', 'Pgtap City', 'c5c5c5c5-0000-4000-8000-000000000001', '2025-01-01'),
  ('d5d5d5d5-0000-4000-8000-000000000002', 'pgTAP ORB D2', 'NCR', 'Pgtap City', 'c5c5c5c5-0000-4000-8000-000000000001', '2025-01-01');

-- Guards 01-30 (the table-driven section uses 101-116 below). Supervisors: c1 is NOT linked to any detachment (no detachment_supervisors
-- row: the read policy hides every row they did not file themselves, and the back-to-duty insert policy refuses them every guard);
-- c2 supervises D1 only; c3 supervises D2 only.
insert into public.employees (id, employee_type, status, detachment_id)
select ('e5e5e5e5-0000-4000-8000-0000000000' || lpad(i::text, 2, '0'))::uuid, 'guard', 'on_duty', 'd5d5d5d5-0000-4000-8000-000000000001'
  from generate_series(1, 30) i;
insert into public.employees (id, employee_type, status, detachment_id)
select ('e5e5e5e5-0000-4000-8000-000000000' || lpad(i::text, 3, '0'))::uuid, 'guard', 'on_duty', 'd5d5d5d5-0000-4000-8000-000000000001'
  from generate_series(101, 116) i;
-- Borrowed-out guards: now at D2 (the borrowing site), home D1 on an OPEN loan (f1: status 'borrowed', a genuine loan) or on a RETURNED loan (f2). The home is on the loan row only.
insert into public.employees (id, employee_type, status, detachment_id) values
  ('e5e5e5e5-0000-4000-8000-0000000000f1', 'guard', 'borrowed', 'd5d5d5d5-0000-4000-8000-000000000002'),
  ('e5e5e5e5-0000-4000-8000-0000000000f2', 'guard', 'on_duty', 'd5d5d5d5-0000-4000-8000-000000000002'),
  ('e5e5e5e5-0000-4000-8000-0000000000f3', 'guard', 'on_duty', 'd5d5d5d5-0000-4000-8000-000000000002');
insert into public.guard_movement_reports (submitted_by, guard_id, detachment_id, movement_type, effective_date, review_status, returned_at, prior_detachment_id) values
  ('a5a5a5a5-0000-4000-8000-0000000000a1', 'e5e5e5e5-0000-4000-8000-0000000000f1', 'd5d5d5d5-0000-4000-8000-000000000002', 'on_duty_borrowed', '2026-10-01', 'borrowed', null, 'd5d5d5d5-0000-4000-8000-000000000001'),
  ('a5a5a5a5-0000-4000-8000-0000000000a1', 'e5e5e5e5-0000-4000-8000-0000000000f2', 'd5d5d5d5-0000-4000-8000-000000000002', 'on_duty_borrowed', '2026-10-01', 'borrowed', '2026-10-10T00:00:00Z', 'd5d5d5d5-0000-4000-8000-000000000001');
-- Supervisor accounts: an employees row holding user_id, assigned through detachment_supervisors (what the roster and "gmv: read scoped" read).
insert into public.employees (id, employee_type, status, full_name, user_id) values
  ('e5e5e5e5-0000-4000-8000-0000000000d2', 'supervisor', 'on_duty', 'Pgtap ORB Sup D1', 'a5a5a5a5-0000-4000-8000-0000000000c2'),
  ('e5e5e5e5-0000-4000-8000-0000000000d3', 'supervisor', 'on_duty', 'Pgtap ORB Sup D2', 'a5a5a5a5-0000-4000-8000-0000000000c3');
-- c4 is the PRIMARY login of d4 (supervises D1) AND an alias (linked_user_ids) on d5 (supervises D2); c5 is an alias on BOTH d6 (D1) and d7 (D2)
-- with no primary row. The portal resolves c4 to d4 only and c5 to nobody (pickPrimaryOrLoneAlias).
-- The rows put one login on two employees, which trg_employees_one_holder_per_account refuses: off for this seed statement only, back on before anything under test.
alter table public.employees disable trigger trg_employees_one_holder_per_account;
insert into public.employees (id, employee_type, status, full_name, user_id, linked_user_ids) values
  ('e5e5e5e5-0000-4000-8000-0000000000d4', 'supervisor', 'on_duty', 'Pgtap ORB Primary D1', 'a5a5a5a5-0000-4000-8000-0000000000c4', '{}'::uuid[]),
  ('e5e5e5e5-0000-4000-8000-0000000000d5', 'supervisor', 'on_duty', 'Pgtap ORB Alias D2', null, array['a5a5a5a5-0000-4000-8000-0000000000c4']::uuid[]),
  ('e5e5e5e5-0000-4000-8000-0000000000d6', 'supervisor', 'on_duty', 'Pgtap ORB Alias One D1', null, array['a5a5a5a5-0000-4000-8000-0000000000c5']::uuid[]),
  ('e5e5e5e5-0000-4000-8000-0000000000d7', 'supervisor', 'on_duty', 'Pgtap ORB Alias Two D2', null, array['a5a5a5a5-0000-4000-8000-0000000000c5']::uuid[]);
alter table public.employees enable trigger trg_employees_one_holder_per_account;
insert into public.employees (id, employee_type, status, detachment_id) values
  ('e5e5e5e5-0000-4000-8000-000000000201', 'guard', 'on_duty', 'd5d5d5d5-0000-4000-8000-000000000001'),
  ('e5e5e5e5-0000-4000-8000-000000000202', 'guard', 'on_duty', 'd5d5d5d5-0000-4000-8000-000000000002'),
  ('e5e5e5e5-0000-4000-8000-000000000203', 'guard', 'on_duty', 'd5d5d5d5-0000-4000-8000-000000000001'),
  ('e5e5e5e5-0000-4000-8000-000000000204', 'guard', 'on_duty', 'd5d5d5d5-0000-4000-8000-000000000002'),
  ('e5e5e5e5-0000-4000-8000-000000000205', 'guard', 'on_duty', 'd5d5d5d5-0000-4000-8000-000000000001'),
  ('e5e5e5e5-0000-4000-8000-000000000206', 'guard', 'on_duty', 'd5d5d5d5-0000-4000-8000-000000000001'),
  ('e5e5e5e5-0000-4000-8000-000000000207', 'guard', 'on_duty', 'd5d5d5d5-0000-4000-8000-000000000001');
insert into public.detachment_supervisors (detachment_id, employee_id) values
  ('d5d5d5d5-0000-4000-8000-000000000001', 'e5e5e5e5-0000-4000-8000-0000000000d2'),
  ('d5d5d5d5-0000-4000-8000-000000000002', 'e5e5e5e5-0000-4000-8000-0000000000d3'),
  ('d5d5d5d5-0000-4000-8000-000000000001', 'e5e5e5e5-0000-4000-8000-0000000000d4'),
  ('d5d5d5d5-0000-4000-8000-000000000002', 'e5e5e5e5-0000-4000-8000-0000000000d5'),
  ('d5d5d5d5-0000-4000-8000-000000000001', 'e5e5e5e5-0000-4000-8000-0000000000d6'),
  ('d5d5d5d5-0000-4000-8000-000000000002', 'e5e5e5e5-0000-4000-8000-0000000000d7');

-- ===== ALLOW: the rule must not refuse what is legitimate ==============================================================
-- catches: a rule that is not per-guard-and-open (e.g. a plain unique on guard_id) blocking a guard's first request
select lives_ok($$ insert into public.guard_movement_reports (submitted_by, guard_id, detachment_id, movement_type, effective_date, review_status)
  values ('a5a5a5a5-0000-4000-8000-0000000000a1', 'e5e5e5e5-0000-4000-8000-000000000001', 'd5d5d5d5-0000-4000-8000-000000000001',
          'request_back_to_duty', '2026-11-01', 'pending') $$, 'allow: one open request for a guard');

-- catches: a predicate that counts closed requests (back_to_duty / cancelled / withdrawn), refusing a new request while history exists
select lives_ok($$ insert into public.guard_movement_reports (submitted_by, guard_id, detachment_id, movement_type, effective_date, review_status) values
  ('a5a5a5a5-0000-4000-8000-0000000000a1', 'e5e5e5e5-0000-4000-8000-000000000002', 'd5d5d5d5-0000-4000-8000-000000000001', 'request_back_to_duty', '2026-10-01', 'back_to_duty'),
  ('a5a5a5a5-0000-4000-8000-0000000000a1', 'e5e5e5e5-0000-4000-8000-000000000002', 'd5d5d5d5-0000-4000-8000-000000000001', 'request_back_to_duty', '2026-10-02', 'back_to_duty'),
  ('a5a5a5a5-0000-4000-8000-0000000000a1', 'e5e5e5e5-0000-4000-8000-000000000002', 'd5d5d5d5-0000-4000-8000-000000000001', 'request_back_to_duty', '2026-10-03', 'cancelled'),
  ('a5a5a5a5-0000-4000-8000-0000000000a1', 'e5e5e5e5-0000-4000-8000-000000000002', 'd5d5d5d5-0000-4000-8000-000000000001', 'request_back_to_duty', '2026-10-04', 'cancelled'),
  ('a5a5a5a5-0000-4000-8000-0000000000a1', 'e5e5e5e5-0000-4000-8000-000000000002', 'd5d5d5d5-0000-4000-8000-000000000001', 'request_back_to_duty', '2026-10-05', 'withdrawn'),
  ('a5a5a5a5-0000-4000-8000-0000000000a1', 'e5e5e5e5-0000-4000-8000-000000000002', 'd5d5d5d5-0000-4000-8000-000000000001', 'request_back_to_duty', '2026-10-06', 'withdrawn'),
  ('a5a5a5a5-0000-4000-8000-0000000000a1', 'e5e5e5e5-0000-4000-8000-000000000002', 'd5d5d5d5-0000-4000-8000-000000000001', 'request_back_to_duty', '2026-11-02', 'flagged') $$,
  'allow: one open request beside any number of closed ones (back_to_duty / cancelled / withdrawn) for the same guard');

-- catches: the rule being global instead of per guard
select lives_ok($$ insert into public.guard_movement_reports (submitted_by, guard_id, detachment_id, movement_type, effective_date, review_status) values
  ('a5a5a5a5-0000-4000-8000-0000000000a1', 'e5e5e5e5-0000-4000-8000-000000000003', 'd5d5d5d5-0000-4000-8000-000000000001', 'request_back_to_duty', '2026-11-03', 'pending'),
  ('a5a5a5a5-0000-4000-8000-0000000000a1', 'e5e5e5e5-0000-4000-8000-000000000004', 'd5d5d5d5-0000-4000-8000-000000000001', 'request_back_to_duty', '2026-11-03', 'pending') $$,
  'allow: two guards each with one open request');

-- catches: a cancelled request still blocking a fresh one (a closed row must free the guard)
insert into public.guard_movement_reports (id, submitted_by, guard_id, detachment_id, movement_type, effective_date, review_status)
values ('f5f5f5f5-0000-4000-8000-000000000005', 'a5a5a5a5-0000-4000-8000-0000000000a1', 'e5e5e5e5-0000-4000-8000-000000000005',
        'd5d5d5d5-0000-4000-8000-000000000001', 'request_back_to_duty', '2026-11-04', 'pending');
update public.guard_movement_reports set review_status = 'cancelled' where id = 'f5f5f5f5-0000-4000-8000-000000000005';
select lives_ok($$ insert into public.guard_movement_reports (submitted_by, guard_id, detachment_id, movement_type, effective_date, review_status)
  values ('a5a5a5a5-0000-4000-8000-0000000000a1', 'e5e5e5e5-0000-4000-8000-000000000005', 'd5d5d5d5-0000-4000-8000-000000000002',
          'request_back_to_duty', '2026-11-05', 'pending') $$, 'allow: open, then cancelled, then a new open request for the same guard');

-- catches: a predicate missing the movement type (the rule would refuse two ordinary open leave rows of one guard)
select lives_ok($$ insert into public.guard_movement_reports (submitted_by, guard_id, detachment_id, movement_type, effective_date, review_status) values
  ('a5a5a5a5-0000-4000-8000-0000000000a1', 'e5e5e5e5-0000-4000-8000-000000000006', 'd5d5d5d5-0000-4000-8000-000000000001', 'on_sick_leave', '2026-11-06', 'pending'),
  ('a5a5a5a5-0000-4000-8000-0000000000a1', 'e5e5e5e5-0000-4000-8000-000000000006', 'd5d5d5d5-0000-4000-8000-000000000001', 'on_vacation_leave', '2026-11-07', 'pending'),
  ('a5a5a5a5-0000-4000-8000-0000000000a1', 'e5e5e5e5-0000-4000-8000-000000000006', 'd5d5d5d5-0000-4000-8000-000000000001', 'on_sick_leave', '2026-11-08', 'flagged') $$,
  'not affected: several open rows of OTHER types for one guard still insert');

-- ===== DENY: a second open request for the same guard (23505 naming the index) ==========================================
-- Table-driven: every open status already present x every open status being filed (16 pairs, guards 101-116). Dates differ per pair and the
-- detachment alternates, so the refusal is per guard only (catches an index that also keyed on date or detachment, or that left out one
-- of the four statuses, needs_review being the owner's 11-29 addition).
insert into public.guard_movement_reports (submitted_by, guard_id, detachment_id, movement_type, effective_date, review_status)
select 'a5a5a5a5-0000-4000-8000-0000000000a1', ('e5e5e5e5-0000-4000-8000-000000000' || lpad((100 + (a - 1) * 4 + b)::text, 3, '0'))::uuid,
       case when b % 2 = 0 then 'd5d5d5d5-0000-4000-8000-000000000001'::uuid else 'd5d5d5d5-0000-4000-8000-000000000002'::uuid end,
       'request_back_to_duty', date '2026-11-01' + a,
       (array['pending', 'needs_review', 'flagged', 'approved_back_to_duty'])[a]
  from generate_series(1, 4) a, generate_series(1, 4) b;
select throws_ok(
  format($q$ insert into public.guard_movement_reports (submitted_by, guard_id, detachment_id, movement_type, effective_date, review_status)
            values ('a5a5a5a5-0000-4000-8000-0000000000a1', %L, %L, 'request_back_to_duty', %L, %L) $q$,
         ('e5e5e5e5-0000-4000-8000-000000000' || lpad((100 + (a - 1) * 4 + b)::text, 3, '0'))::uuid,
         case when b % 2 = 0 then 'd5d5d5d5-0000-4000-8000-000000000002'::uuid else 'd5d5d5d5-0000-4000-8000-000000000001'::uuid end,
         date '2026-12-01' + b,
         (array['pending', 'needs_review', 'flagged', 'approved_back_to_duty'])[b]),
  '23505', 'duplicate key value violates unique constraint "gmr_one_open_rbtd_per_guard"',
  format('deny: open %s already there, a second request filed as %s is refused',
         (array['pending', 'needs_review', 'flagged', 'approved_back_to_duty'])[a], (array['pending', 'needs_review', 'flagged', 'approved_back_to_duty'])[b]))
  from generate_series(1, 4) a, generate_series(1, 4) b
 order by a, b;

-- catches: the Assignment Order cancel walk-back (a closed request reopened to approved_back_to_duty) slipping past the rule while another
-- request of the guard is open
insert into public.guard_movement_reports (id, submitted_by, guard_id, detachment_id, movement_type, effective_date, review_status) values
  ('f5f5f5f5-0000-4000-8000-000000000011', 'a5a5a5a5-0000-4000-8000-0000000000a1', 'e5e5e5e5-0000-4000-8000-000000000011', 'd5d5d5d5-0000-4000-8000-000000000001', 'request_back_to_duty', '2026-10-01', 'back_to_duty'),
  ('f5f5f5f5-0000-4000-8000-000000000012', 'a5a5a5a5-0000-4000-8000-0000000000a1', 'e5e5e5e5-0000-4000-8000-000000000011', 'd5d5d5d5-0000-4000-8000-000000000001', 'request_back_to_duty', '2026-11-10', 'pending');
select throws_ok(
  $$ update public.guard_movement_reports set review_status = 'approved_back_to_duty' where id = 'f5f5f5f5-0000-4000-8000-000000000011' $$,
  '23505', 'duplicate key value violates unique constraint "gmr_one_open_rbtd_per_guard"',
  'deny: walking a back_to_duty request back to approved_back_to_duty while another is open is refused');

-- catches: the generic editor retyping an open leave row into a back-to-duty request beside an open request
insert into public.guard_movement_reports (id, submitted_by, guard_id, detachment_id, movement_type, effective_date, review_status) values
  ('f5f5f5f5-0000-4000-8000-000000000021', 'a5a5a5a5-0000-4000-8000-0000000000a1', 'e5e5e5e5-0000-4000-8000-000000000012', 'd5d5d5d5-0000-4000-8000-000000000001', 'request_back_to_duty', '2026-11-10', 'flagged'),
  ('f5f5f5f5-0000-4000-8000-000000000022', 'a5a5a5a5-0000-4000-8000-0000000000a1', 'e5e5e5e5-0000-4000-8000-000000000012', 'd5d5d5d5-0000-4000-8000-000000000002', 'on_sick_leave', '2026-11-11', 'pending');
select throws_ok(
  $$ update public.guard_movement_reports set movement_type = 'request_back_to_duty' where id = 'f5f5f5f5-0000-4000-8000-000000000022' $$,
  '23505', 'duplicate key value violates unique constraint "gmr_one_open_rbtd_per_guard"',
  'deny: retyping an open non-RBTD row into a back-to-duty request while another is open is refused');

-- ===== DENY as a supervisor who cannot SELECT the admin-filed open row ==================================================
-- catches: a refusal that depends on what the filer can see (the app's own pre-check misses exactly this row); the unique index is not
-- subject to RLS, so the insert must still get 23505. Positive arm first: the same on-roster supervisor (c2, D1) CAN file when the guard has
-- none open. The admin-filed row is at D2, which c2 does not supervise.
insert into public.guard_movement_reports (id, submitted_by, guard_id, detachment_id, movement_type, effective_date, review_status)
values ('f5f5f5f5-0000-4000-8000-000000000031', 'a5a5a5a5-0000-4000-8000-0000000000a1', 'e5e5e5e5-0000-4000-8000-000000000014',
        'd5d5d5d5-0000-4000-8000-000000000002', 'request_back_to_duty', '2026-11-12', 'pending');
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"a5a5a5a5-0000-4000-8000-0000000000c2","role":"authenticated"}', true);
select lives_ok($$ select public.gm_submit_movement(pg_temp.sm('e5e5e5e5-0000-4000-8000-000000000013', 'd5d5d5d5-0000-4000-8000-000000000001', 'request_back_to_duty', '2026-11-13')) $$,
  'allow (supervisor of the guard''s detachment): files a back-to-duty request for a guard with none open, through gm_submit_movement');
select is((select count(*)::int from public.guard_movement_reports where id = 'f5f5f5f5-0000-4000-8000-000000000031'), 0,
          'premise: the supervisor cannot see the admin-filed open request (so an app-side pre-check would read none)');
select throws_ok($$ select public.gm_submit_movement(pg_temp.sm('e5e5e5e5-0000-4000-8000-000000000014', 'd5d5d5d5-0000-4000-8000-000000000001', 'request_back_to_duty', '2026-11-14')) $$,
  '23505', 'duplicate key value violates unique constraint "gmr_one_open_rbtd_per_guard"', 'deny (supervisor): filing beside an open request the supervisor cannot see is refused by the database (the entry point does not catch the 23505)');

-- ===== ROSTER SCOPE AT THE WRITE BOUNDARY (the roster gate of gm_submit_movement; before #2900 PR 8 the policy "gmv: rbtd insert on roster", R1-B1) ===================================
-- catches: a session filing a back-to-duty request for a guard it does not supervise, which both leaks "this guard has an open request" (23505 vs success) and lets a bogus row take the guard's only slot.
-- Same denial (42501) whether or not one is open. Since PR 8 the table itself refuses every session INSERT, so the roster rule is proven where a session can reach it: the DEFINER entry point.
select set_config('request.jwt.claims', '{"sub":"a5a5a5a5-0000-4000-8000-0000000000c1","role":"authenticated"}', true);
select throws_ok($$ select public.gm_submit_movement(pg_temp.sm('e5e5e5e5-0000-4000-8000-000000000015', 'd5d5d5d5-0000-4000-8000-000000000001', 'request_back_to_duty', '2026-11-13')) $$,
  '42501', 'Not allowed to file for this guard and detachment', 'deny (no-detachment supervisor): a back-to-duty request for a guard with none open');
select throws_ok($$ select public.gm_submit_movement(pg_temp.sm('e5e5e5e5-0000-4000-8000-000000000014', 'd5d5d5d5-0000-4000-8000-000000000001', 'request_back_to_duty', '2026-11-14')) $$,
  '42501', 'Not allowed to file for this guard and detachment', 'deny (no-detachment supervisor): the same denial for a guard that has an open request (no 23505 signal)');
-- catches: a supervisor of ANOTHER detachment (c3, D2) filing for a D1 guard
select set_config('request.jwt.claims', '{"sub":"a5a5a5a5-0000-4000-8000-0000000000c3","role":"authenticated"}', true);
select throws_ok($$ select public.gm_submit_movement(pg_temp.sm('e5e5e5e5-0000-4000-8000-000000000016', 'd5d5d5d5-0000-4000-8000-000000000002', 'request_back_to_duty', '2026-11-13')) $$,
  '42501', 'Not allowed to file for this guard and detachment', 'deny (off-roster supervisor): a guard at a detachment the supervisor does not supervise');
-- catches: the home supervisor of a borrowed-out guard being locked out (the guard now sits at D2; the home D1 is only on the open loan)
select set_config('request.jwt.claims', '{"sub":"a5a5a5a5-0000-4000-8000-0000000000c2","role":"authenticated"}', true);
select lives_ok($$ select public.gm_submit_movement(pg_temp.sm('e5e5e5e5-0000-4000-8000-0000000000f1', 'd5d5d5d5-0000-4000-8000-000000000001', 'request_back_to_duty', '2026-11-13')) $$,
  'allow (home supervisor): a borrowed-out guard whose open loan has the supervisor''s detachment as home');
-- catches: a RETURNED loan still granting the old home supervisor the guard
select throws_ok($$ select public.gm_submit_movement(pg_temp.sm('e5e5e5e5-0000-4000-8000-0000000000f2', 'd5d5d5d5-0000-4000-8000-000000000001', 'request_back_to_duty', '2026-11-13')) $$,
  '42501', 'Not allowed to file for this guard and detachment', 'deny (former home supervisor): the loan was returned');
-- catches: the admin tier (Deployment form / admin RPC path) being blocked by the roster leg
select set_config('request.jwt.claims', '{"sub":"a5a5a5a5-0000-4000-8000-0000000000a1","role":"authenticated"}', true);
select lives_ok($$ select public.gm_submit_movement(pg_temp.sm('e5e5e5e5-0000-4000-8000-000000000017', 'd5d5d5d5-0000-4000-8000-000000000001', 'request_back_to_duty', '2026-11-13')) $$,
  'allow (admin tier): files a back-to-duty request for any guard');
-- ===== ONE EMPLOYEE PER LOGIN (R2-B2) ===================================================================================
-- catches: both roster legs accepting EVERY employee a login matches (primary or alias). c4 is the primary login of the D1 supervisor and an
-- alias on the D2 supervisor: the portal gives it D1 only.
select set_config('request.jwt.claims', '{"sub":"a5a5a5a5-0000-4000-8000-0000000000c4","role":"authenticated"}', true);
select lives_ok($$ select public.gm_submit_movement(pg_temp.sm('e5e5e5e5-0000-4000-8000-000000000201', 'd5d5d5d5-0000-4000-8000-000000000001', 'request_back_to_duty', '2026-11-15')) $$,
  'allow (primary wins): a login that is primary on the D1 supervisor files for a D1 guard');
select throws_ok($$ select public.gm_submit_movement(pg_temp.sm('e5e5e5e5-0000-4000-8000-000000000202', 'd5d5d5d5-0000-4000-8000-000000000002', 'request_back_to_duty', '2026-11-15')) $$,
  '42501', 'Not allowed to file for this guard and detachment', 'deny (alias ignored): the same login cannot file for a D2 guard through its alias row');
-- catches: two alias matches and no primary being treated as a roster (the portal resolves that login to nobody)
select set_config('request.jwt.claims', '{"sub":"a5a5a5a5-0000-4000-8000-0000000000c5","role":"authenticated"}', true);
select throws_ok($$ select public.gm_submit_movement(pg_temp.sm('e5e5e5e5-0000-4000-8000-000000000203', 'd5d5d5d5-0000-4000-8000-000000000001', 'request_back_to_duty', '2026-11-15')) $$,
  '42501', 'Not allowed to file for this guard and detachment', 'deny (ambiguous aliases): a login that is an alias on two supervisors cannot file for the first one''s guard');
select throws_ok($$ select public.gm_submit_movement(pg_temp.sm('e5e5e5e5-0000-4000-8000-000000000204', 'd5d5d5d5-0000-4000-8000-000000000002', 'request_back_to_duty', '2026-11-15')) $$,
  '42501', 'Not allowed to file for this guard and detachment', 'deny (ambiguous aliases): ... nor for the second one''s guard');

-- ===== ADMIN FILER NEEDS THE DEPLOYMENT EDIT RIGHT (R2-B3) ================================================================
-- catches: the admin leg passing on is_admin_tier() alone, so a Deployment-write-restricted admin could file though submitMovement (requireSectionEdit('deployment')) refuses them.
-- gm_submit_movement asks _gm_require('deployment_edit'). a1 (deployment class) is allowed in the arm above.
select set_config('request.jwt.claims', '{"sub":"a5a5a5a5-0000-4000-8000-0000000000a2","role":"authenticated"}', true);
select throws_ok($$ select public.gm_submit_movement(pg_temp.sm('e5e5e5e5-0000-4000-8000-000000000205', 'd5d5d5d5-0000-4000-8000-000000000001', 'request_back_to_duty', '2026-11-15')) $$,
  '42501', 'Deployment edit access required', 'deny (admin, classification restricted write on deployment)');
select set_config('request.jwt.claims', '{"sub":"a5a5a5a5-0000-4000-8000-0000000000a3","role":"authenticated"}', true);
select throws_ok($$ select public.gm_submit_movement(pg_temp.sm('e5e5e5e5-0000-4000-8000-000000000205', 'd5d5d5d5-0000-4000-8000-000000000001', 'request_back_to_duty', '2026-11-15')) $$,
  '42501', 'Deployment edit access required', 'deny (admin, classification restricted all on deployment)');
-- catches: an unclassified admin passing (canEditSection loops over zero classifications = false)
select set_config('request.jwt.claims', '{"sub":"a5a5a5a5-0000-4000-8000-0000000000a4","role":"authenticated"}', true);
select throws_ok($$ select public.gm_submit_movement(pg_temp.sm('e5e5e5e5-0000-4000-8000-000000000205', 'd5d5d5d5-0000-4000-8000-000000000001', 'request_back_to_duty', '2026-11-15')) $$,
  '42501', 'Deployment edit access required', 'deny (admin with no classification)');
-- catches: a combine rule stricter than "one allowing classification wins" (a5 holds a restricted and an unrestricted classification)
select set_config('request.jwt.claims', '{"sub":"a5a5a5a5-0000-4000-8000-0000000000a5","role":"authenticated"}', true);
select lives_ok($$ select public.gm_submit_movement(pg_temp.sm('e5e5e5e5-0000-4000-8000-000000000205', 'd5d5d5d5-0000-4000-8000-000000000001', 'request_back_to_duty', '2026-11-15')) $$,
  'allow (admin with one unrestricted classification among a restricted one)');
-- catches: the bypass roles being refused (they have no classification at all)
select set_config('request.jwt.claims', '{"sub":"a5a5a5a5-0000-4000-8000-0000000000a6","role":"authenticated"}', true);
select lives_ok($$ select public.gm_submit_movement(pg_temp.sm('e5e5e5e5-0000-4000-8000-000000000206', 'd5d5d5d5-0000-4000-8000-000000000001', 'request_back_to_duty', '2026-11-15')) $$,
  'allow (super_admin)');
select set_config('request.jwt.claims', '{"sub":"a5a5a5a5-0000-4000-8000-0000000000a7","role":"authenticated"}', true);
select lives_ok($$ select public.gm_submit_movement(pg_temp.sm('e5e5e5e5-0000-4000-8000-000000000207', 'd5d5d5d5-0000-4000-8000-000000000001', 'request_back_to_duty', '2026-11-15')) $$,
  'allow (department_manager)');
-- catches (#2838): a supervisor with no detachment of their own filing any other movement type. Before PR 8 "gmv: supervisor insert on roster" closed this at the table; the entry point's roster gate does now.
select set_config('request.jwt.claims', '{"sub":"a5a5a5a5-0000-4000-8000-0000000000c1","role":"authenticated"}', true);
select throws_ok($$ select public.gm_submit_movement(pg_temp.sm('e5e5e5e5-0000-4000-8000-000000000018', 'd5d5d5d5-0000-4000-8000-000000000001', 'on_sick_leave', '2026-11-13')) $$,
  '42501', 'Not allowed to file for this guard and detachment', 'deny (no-detachment supervisor): a non-back-to-duty movement is refused too');

-- ===== BORN STATE OF A SESSION FILING (before PR 8 the trigger trg_guard_movement_reports_guard_state, R2-B1 / R2-B4; now gm_submit_movement derives the state and refuses a supplied one) =======================
-- catches: a supervisor of D1 forging an open loan (on_duty_borrowed born 'borrowed', home = D1) for a guard at D2 to become that guard's home supervisor
select set_config('request.jwt.claims', '{"sub":"a5a5a5a5-0000-4000-8000-0000000000c2","role":"authenticated"}', true);
select throws_ok($$ select public.gm_submit_movement(pg_temp.sm('e5e5e5e5-0000-4000-8000-0000000000f3', 'd5d5d5d5-0000-4000-8000-000000000002', 'on_duty_borrowed', '2026-11-13', '{"borrowed_to_detachment_id":"d5d5d5d5-0000-4000-8000-000000000002","expected_return":"2026-12-13","review_status":"borrowed"}'::jsonb)) $$,
  '42501', 'Not allowed to file for this guard and detachment', 'deny (supervisor): a loan born borrowed for a guard off the supervisor''s roster is refused');
select throws_ok($$ select public.gm_submit_movement(pg_temp.sm('e5e5e5e5-0000-4000-8000-000000000019', 'd5d5d5d5-0000-4000-8000-000000000001', 'on_sick_leave', '2026-11-13', '{"review_status":"borrowed"}'::jsonb)) $$,
  '22023', 'gm_submit_movement: an applied review status may not be supplied', 'deny (supervisor): a loan or leave born in an applied review status on the supervisor''s own roster is refused (22023)');
-- catches: the forged loan above still making the guard fileable (the loan leg reading it)
select throws_ok($$ select public.gm_submit_movement(pg_temp.sm('e5e5e5e5-0000-4000-8000-0000000000f3', 'd5d5d5d5-0000-4000-8000-000000000001', 'request_back_to_duty', '2026-11-13')) $$,
  '42501', 'Not allowed to file for this guard and detachment', 'deny (supervisor): after the refused forged loan the guard at another detachment is still not fileable');
-- catches: an on-roster supervisor filing a request already approved (the Assignment Order path would consume it without Deployment)
select throws_ok($$ select public.gm_submit_movement(pg_temp.sm('e5e5e5e5-0000-4000-8000-000000000019', 'd5d5d5d5-0000-4000-8000-000000000001', 'request_back_to_duty', '2026-11-13', '{"review_status":"approved_back_to_duty"}'::jsonb)) $$,
  '22023', 'gm_submit_movement: an applied review status may not be supplied', 'deny (on-roster supervisor): a back-to-duty request born approved_back_to_duty');
-- catches: the gate refusing what submitMovement really files (needs_review for a duplicate or a licence hold): the entry point decides it, here a same-day twin parks in needs_review
select lives_ok($$ select public.gm_submit_movement(pg_temp.sm('e5e5e5e5-0000-4000-8000-000000000020', 'd5d5d5d5-0000-4000-8000-000000000001', 'on_sick_leave', '2026-11-13')) $$,
  'allow (supervisor): an ordinary movement is filed pending');
select is((public.gm_submit_movement(pg_temp.sm('e5e5e5e5-0000-4000-8000-000000000020', 'd5d5d5d5-0000-4000-8000-000000000001', 'on_sick_leave', '2026-11-13')))->>'review_status', 'needs_review',
          'allow (supervisor): the same movement filed twice is born needs_review, never an applied state');
-- catches: the admin-tier filing path (gm_file_movement files reviewed rows as the admin's own session, through its own entry point)
select set_config('request.jwt.claims', '{"sub":"a5a5a5a5-0000-4000-8000-0000000000a1","role":"authenticated"}', true);
select lives_ok($$ select public.gm_file_movement('{"row":{"guard_id":"e5e5e5e5-0000-4000-8000-000000000021","movement_type":"on_sick_leave","detachment_id":"d5d5d5d5-0000-4000-8000-000000000001","effective_date":"2026-11-13"},"expected_status":"on_duty"}'::jsonb) $$,
  'allow (admin tier): a movement born acknowledged, through gm_file_movement');
select is((select review_status || applied_to_status::text || prior_status from public.guard_movement_reports where guard_id = 'e5e5e5e5-0000-4000-8000-000000000021' and movement_type = 'on_sick_leave'), 'acknowledgedtrueon_duty',
  'allow (admin tier): ... and it is applied with the guard''s own prior state');
-- a session still cannot write the table directly: the deny that replaces every raw INSERT above (any role, any shape)
select throws_ok($$ insert into public.guard_movement_reports (submitted_by, guard_id, detachment_id, movement_type, effective_date, review_status)
  values ('a5a5a5a5-0000-4000-8000-0000000000a1', 'e5e5e5e5-0000-4000-8000-000000000017', 'd5d5d5d5-0000-4000-8000-000000000001', 'request_back_to_duty', '2026-11-13', 'pending') $$,
  '42501', 'permission denied for table guard_movement_reports', 'deny (admin tier): a raw INSERT is refused 42501 (no table privilege since PR 8), whatever the policies say');
reset role;

-- ===== ROUND 3 ===========================================================================================================
-- R3-B2. catches: two PRIMARY employee rows for one login (the portal's pick is unordered) authorizing the lower-id row's roster. c8 is the
-- primary login of d8 (D1) and d9 (D2): ambiguous, so no roster at all. Seeded with the one-holder trigger off for the seed statement only.
insert into auth.users (id, email, aud, role) values ('a5a5a5a5-0000-4000-8000-0000000000c8', 'pgtap-orb-two-primaries@pgtap.invalid', 'authenticated', 'authenticated');
update public.profiles set roles = array['supervisor'], status = 'active' where id = 'a5a5a5a5-0000-4000-8000-0000000000c8';
alter table public.employees disable trigger trg_employees_one_holder_per_account;
insert into public.employees (id, employee_type, status, full_name, user_id, linked_user_ids) values
  ('e5e5e5e5-0000-4000-8000-0000000000d8', 'supervisor', 'on_duty', 'Pgtap ORB Primary One D1', 'a5a5a5a5-0000-4000-8000-0000000000c8', '{}'),
  ('e5e5e5e5-0000-4000-8000-0000000000d9', 'supervisor', 'on_duty', 'Pgtap ORB Primary Two D2', 'a5a5a5a5-0000-4000-8000-0000000000c8', '{}');
alter table public.employees enable trigger trg_employees_one_holder_per_account;
insert into public.detachment_supervisors (detachment_id, employee_id) values
  ('d5d5d5d5-0000-4000-8000-000000000001', 'e5e5e5e5-0000-4000-8000-0000000000d8'),
  ('d5d5d5d5-0000-4000-8000-000000000002', 'e5e5e5e5-0000-4000-8000-0000000000d9');
insert into public.employees (id, employee_type, status, detachment_id) values
  ('e5e5e5e5-0000-4000-8000-000000000211', 'guard', 'on_duty', 'd5d5d5d5-0000-4000-8000-000000000001'),
  ('e5e5e5e5-0000-4000-8000-000000000212', 'guard', 'on_duty', 'd5d5d5d5-0000-4000-8000-000000000002'),
  ('e5e5e5e5-0000-4000-8000-000000000208', 'guard', 'on_duty', 'd5d5d5d5-0000-4000-8000-000000000001'),
  ('e5e5e5e5-0000-4000-8000-000000000209', 'guard', 'on_duty', 'd5d5d5d5-0000-4000-8000-000000000001'),
  ('e5e5e5e5-0000-4000-8000-000000000210', 'guard', 'on_duty', 'd5d5d5d5-0000-4000-8000-000000000001');
-- The edits of a session now go through gm_edit_movement (#2900 PR 8: no session UPDATE on the table): 1 = the call returned, a refusal raises.
create function pg_temp.orb_touch(p_id uuid, p_notes text) returns int language plpgsql as $f$
begin
  perform public.gm_edit_movement(p_id, jsonb_build_object('reviewer_notes', p_notes));
  return 1;
end $f$;
create function pg_temp.orb_retype(p_id uuid) returns int language plpgsql as $f$
begin
  perform public.gm_edit_movement(p_id, jsonb_build_object('movement_type', 'request_back_to_duty'));
  return 1;
end $f$;
-- rows for the R3-B1 arms (privileged): f0301 an open request, f0302 / f0303 ordinary pending leaves
insert into public.guard_movement_reports (id, submitted_by, guard_id, detachment_id, movement_type, effective_date, review_status) values
  ('f5f5f5f5-0000-4000-8000-000000000301', 'a5a5a5a5-0000-4000-8000-0000000000a1', 'e5e5e5e5-0000-4000-8000-000000000208', 'd5d5d5d5-0000-4000-8000-000000000001', 'request_back_to_duty', '2026-11-16', 'pending'),
  ('f5f5f5f5-0000-4000-8000-000000000302', 'a5a5a5a5-0000-4000-8000-0000000000a1', 'e5e5e5e5-0000-4000-8000-000000000209', 'd5d5d5d5-0000-4000-8000-000000000001', 'on_sick_leave', '2026-11-16', 'pending'),
  ('f5f5f5f5-0000-4000-8000-000000000303', 'a5a5a5a5-0000-4000-8000-0000000000a1', 'e5e5e5e5-0000-4000-8000-000000000210', 'd5d5d5d5-0000-4000-8000-000000000001', 'on_sick_leave', '2026-11-16', 'pending');
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"a5a5a5a5-0000-4000-8000-0000000000c8","role":"authenticated"}', true);
select throws_ok($$ select public.gm_submit_movement(pg_temp.sm('e5e5e5e5-0000-4000-8000-000000000211', 'd5d5d5d5-0000-4000-8000-000000000001', 'request_back_to_duty', '2026-11-16')) $$,
  '42501', 'Not allowed to file for this guard and detachment', 'deny (two primary rows): a login that is the primary of two supervisors cannot file for the first one''s guard');
select throws_ok($$ select public.gm_submit_movement(pg_temp.sm('e5e5e5e5-0000-4000-8000-000000000212', 'd5d5d5d5-0000-4000-8000-000000000002', 'request_back_to_duty', '2026-11-16')) $$,
  '42501', 'Not allowed to file for this guard and detachment', 'deny (two primary rows): ... nor for the second one''s guard');

-- R3-B3. catches: a supervisor's pending filing marked applied_to_status = true taking an applied_seq after the guard's real movement (and
-- blocking Deployment's revert of it). The allow side is the admin 'born acknowledged' arm above (applied_to_status = true).
select set_config('request.jwt.claims', '{"sub":"a5a5a5a5-0000-4000-8000-0000000000c2","role":"authenticated"}', true);
select throws_ok($$ select public.gm_submit_movement(pg_temp.sm('e5e5e5e5-0000-4000-8000-000000000201', 'd5d5d5d5-0000-4000-8000-000000000001', 'on_sick_leave', '2026-11-16', '{"applied_to_status":true}'::jsonb)) $$,
  '22023', 'gm_submit_movement: an applied state may not be supplied', 'deny (on-roster supervisor): a pending report born applied_to_status = true is refused by the entry point');

-- #2900 PR 2b R1-B3. catches: a supervisor's filing carrying a backdated created_at and becoming "the original" of the duplicate rule (the oldest twin by created_at, id), pushing every real report behind it.
-- R2-B1: the stamp is clock_timestamp(), not now() (the transaction START: a transaction that began before a twin committed would be stamped older than it); the sleep makes the two differ.
-- Since PR 8 gm_submit_movement owns the column: a supplied created_at is refused (deny) and a filing without one is stamped with the real filing time (allow).
select pg_sleep(0.05);
select throws_ok($$ select public.gm_submit_movement(pg_temp.sm('e5e5e5e5-0000-4000-8000-000000000201', 'd5d5d5d5-0000-4000-8000-000000000001', 'on_sick_leave', '2026-11-17', '{"created_at":"2020-01-01T00:00:00Z"}'::jsonb)) $$,
  '22023', 'gm_submit_movement: column "created_at" is set by the function and may not be supplied', 'deny (on-roster supervisor): a backdated created_at is refused, not stored');
select lives_ok($$ select public.gm_submit_movement(pg_temp.sm('e5e5e5e5-0000-4000-8000-000000000201', 'd5d5d5d5-0000-4000-8000-000000000001', 'on_sick_leave', '2026-11-17')) $$,
  'allow (on-roster supervisor): a pending report without a created_at is filed');
reset role;
select is((select created_at > now() from public.guard_movement_reports
            where submitted_by = 'a5a5a5a5-0000-4000-8000-0000000000c2' and guard_id = 'e5e5e5e5-0000-4000-8000-000000000201' and effective_date = '2026-11-17'),
          true, 'deny (on-roster supervisor): the filing time is the real clock time, later than the transaction start');
set local role authenticated;

-- R3-B1. catches: an admin whose classification is read-only on Deployment changing a back-to-duty row (before PR 8 through "gmv: admin update", now through gm_edit_movement, which needs Deployment edit).
select set_config('request.jwt.claims', '{"sub":"a5a5a5a5-0000-4000-8000-0000000000a2","role":"authenticated"}', true);
select throws_ok($$ select pg_temp.orb_touch('f5f5f5f5-0000-4000-8000-000000000301', 'x') $$, '42501', 'Deployment edit access required', 'deny (read-only Deployment admin): editing an open back-to-duty request is refused');
select throws_ok($$ select pg_temp.orb_retype('f5f5f5f5-0000-4000-8000-000000000302') $$, '42501', 'Deployment edit access required', 'deny (read-only Deployment admin): retyping a pending leave into a back-to-duty request is refused');
-- #2900 PR 0: this was an allow (editing a non-back-to-duty row) and is refused on purpose now; the Deployment editor's allow is the a1 retype below.
select throws_ok($$ select pg_temp.orb_touch('f5f5f5f5-0000-4000-8000-000000000303', 'x') $$, '42501', 'Deployment edit access required', 'deny (read-only Deployment admin, #2900 PR 0): editing a non-back-to-duty row is refused');
reset role;
select is((select count(*)::int from public.guard_movement_reports where id in ('f5f5f5f5-0000-4000-8000-000000000301', 'f5f5f5f5-0000-4000-8000-000000000303') and reviewer_notes is not null)
          + (select count(*)::int from public.guard_movement_reports where id = 'f5f5f5f5-0000-4000-8000-000000000302' and movement_type <> 'on_sick_leave'), 0,
          'deny (read-only Deployment admin): none of the refused edits changed a row');
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"a5a5a5a5-0000-4000-8000-0000000000a1","role":"authenticated"}', true);
select is(pg_temp.orb_touch('f5f5f5f5-0000-4000-8000-000000000301', 'y'), 1, 'allow (admin with Deployment edit): editing an open back-to-duty request');
select lives_ok($$ select pg_temp.orb_retype('f5f5f5f5-0000-4000-8000-000000000302') $$,
  'allow (admin with Deployment edit): retyping a pending leave into a back-to-duty request');
reset role;

-- ===== the real RPC: an Assignment Order cancel against another open request ===========================================
-- catches: gm_commit_transition's linked walk-back (back_to_duty -> approved_back_to_duty, step 3) slipping past the rule through the RPC.
-- A raising call rolls back whole (the RPC has no EXCEPTION block), so nothing needs asserting after it; the app skips the walk-back instead
-- (lib/movements/status-transitions.ts) and the same payload without `linked` is what its retry sends.
insert into public.employees (id, employee_type, status, detachment_id)
values ('e5e5e5e5-0000-4000-8000-0000000000e1', 'guard', 'on_duty', 'd5d5d5d5-0000-4000-8000-000000000001');
insert into public.guard_movement_reports
  (id, submitted_by, guard_id, detachment_id, movement_type, effective_date, review_status, applied_to_status, prior_status, prior_detachment_id)
values ('f5f5f5f5-0000-4000-8000-0000000000e1', 'a5a5a5a5-0000-4000-8000-0000000000a1', 'e5e5e5e5-0000-4000-8000-0000000000e1',
        'd5d5d5d5-0000-4000-8000-000000000001', 'assignment_order', '2026-10-20', 'acknowledged', true, 'on_sick_leave', 'd5d5d5d5-0000-4000-8000-000000000002');
insert into public.guard_movement_reports
  (id, submitted_by, guard_id, detachment_id, movement_type, effective_date, review_status, resulting_movement_id) values
  ('f5f5f5f5-0000-4000-8000-0000000000e2', 'a5a5a5a5-0000-4000-8000-0000000000a1', 'e5e5e5e5-0000-4000-8000-0000000000e1',
   'd5d5d5d5-0000-4000-8000-000000000001', 'request_back_to_duty', '2026-10-15', 'back_to_duty', 'f5f5f5f5-0000-4000-8000-0000000000e1');
insert into public.guard_movement_reports (id, submitted_by, guard_id, detachment_id, movement_type, effective_date, review_status)
values ('f5f5f5f5-0000-4000-8000-0000000000e3', 'a5a5a5a5-0000-4000-8000-0000000000a1', 'e5e5e5e5-0000-4000-8000-0000000000e1',
        'd5d5d5d5-0000-4000-8000-000000000002', 'request_back_to_duty', '2026-11-20', 'pending');
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"a5a5a5a5-0000-4000-8000-0000000000a1","role":"authenticated"}', true);
select throws_ok(
  $$ select pg_temp.core_ct('{"id":"f5f5f5f5-0000-4000-8000-0000000000e1","from":"acknowledged",
     "update":{"review_status":"cancelled","cancelled_at":"2026-11-21T01:00:00Z","cancelled_by":"a5a5a5a5-0000-4000-8000-0000000000a1","cancel_reason":null},
     "employee":{"id":"e5e5e5e5-0000-4000-8000-0000000000e1","status":"on_sick_leave","detachment_id":"d5d5d5d5-0000-4000-8000-000000000002"},
     "linked":{"id":"f5f5f5f5-0000-4000-8000-0000000000e2",
       "update":{"review_status":"approved_back_to_duty","reviewer_id":"a5a5a5a5-0000-4000-8000-0000000000a1","reviewed_at":"2026-11-21T01:00:00Z","prior_status":"on_sick_leave","resulting_movement_id":null},
       "audit":{"from_status":"back_to_duty","to_status":"approved_back_to_duty","actor_id":"a5a5a5a5-0000-4000-8000-0000000000a1","actor_role":"admin","reason":null}},
     "audit":{"from_status":"acknowledged","to_status":"cancelled","actor_id":"a5a5a5a5-0000-4000-8000-0000000000a1","actor_role":"admin","reason":null}}'::jsonb) $$,
  '23505', 'duplicate key value violates unique constraint "gmr_one_open_rbtd_per_guard"',
  'deny (RPC): an AO cancel walking a request back while the guard has another open one raises 23505 naming the index');
reset role;

-- ===== R4-B1: who may DELETE a back-to-duty request =====================================================================
-- catches: "gmv: admin delete" admitting an admin who is read-only on Deployment, who could delete a pending back-to-duty request (the
-- submission and the row holding the guard's open-request slot). Guards 22-25 are the ordinary on_duty guards from the first fixture block.
insert into public.guard_movement_reports (id, submitted_by, guard_id, detachment_id, movement_type, effective_date, review_status) values
  ('f5f5f5f5-0000-4000-8000-000000000401', 'a5a5a5a5-0000-4000-8000-0000000000a1', 'e5e5e5e5-0000-4000-8000-000000000022', 'd5d5d5d5-0000-4000-8000-000000000001', 'request_back_to_duty', '2026-11-22', 'pending'),
  ('f5f5f5f5-0000-4000-8000-000000000402', 'a5a5a5a5-0000-4000-8000-0000000000a1', 'e5e5e5e5-0000-4000-8000-000000000023', 'd5d5d5d5-0000-4000-8000-000000000001', 'request_back_to_duty', '2026-11-22', 'pending');
create function pg_temp.orb_delete(p_id uuid) returns int language plpgsql as $f$
begin
  perform public.gm_delete_movement(p_id);
  return 1;
end $f$;
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"a5a5a5a5-0000-4000-8000-0000000000a2","role":"authenticated"}', true);
-- #2900 PR 8: no session DELETE on the table; gm_delete_movement is super-admin only, so the read-only admin AND the Deployment editor are refused, and the super admin's delete is the allow.
select throws_ok($$ select pg_temp.orb_delete('f5f5f5f5-0000-4000-8000-000000000401') $$, '42501', 'Super admin access required', 'deny (read-only Deployment admin): deleting a pending back-to-duty request is refused (gm_delete_movement)');
select set_config('request.jwt.claims', '{"sub":"a5a5a5a5-0000-4000-8000-0000000000a1","role":"authenticated"}', true);
select throws_ok($$ select pg_temp.orb_delete('f5f5f5f5-0000-4000-8000-000000000402') $$, '42501', 'Super admin access required', 'deny (admin with Deployment edit, not super admin): deleting a pending back-to-duty request is refused too (gm_delete_movement)');
select set_config('request.jwt.claims', '{"sub":"a5a5a5a5-0000-4000-8000-0000000000a6","role":"authenticated"}', true);
select is(pg_temp.orb_delete('f5f5f5f5-0000-4000-8000-000000000402'), 1, 'allow (super admin): deleting a pending back-to-duty request');
reset role;
select is((select count(*)::int from public.guard_movement_reports where id in ('f5f5f5f5-0000-4000-8000-000000000401', 'f5f5f5f5-0000-4000-8000-000000000402')), 1,
          'the refused deletes removed nothing, the super admin''s removed its row');

-- ===== R4-B2: an Assignment Order cancel with a linked back-to-duty request, by a caller who cannot write that request ==========
-- catches: the linked walk-back updating 0 rows under "gmv: rbtd update needs deployment edit", being reported as linked = 'not_found', and the call
-- returning 'committed' with the order cancelled while the request still points at it.
insert into public.guard_movement_reports
  (id, submitted_by, guard_id, detachment_id, movement_type, effective_date, review_status, applied_to_status, prior_status, prior_detachment_id)
values ('f5f5f5f5-0000-4000-8000-000000000411', 'a5a5a5a5-0000-4000-8000-0000000000a1', 'e5e5e5e5-0000-4000-8000-000000000024', 'd5d5d5d5-0000-4000-8000-000000000001', 'assignment_order', '2026-10-20', 'acknowledged', true, 'on_sick_leave', 'd5d5d5d5-0000-4000-8000-000000000002');
insert into public.guard_movement_reports
  (id, submitted_by, guard_id, detachment_id, movement_type, effective_date, review_status, resulting_movement_id) values
  ('f5f5f5f5-0000-4000-8000-000000000412', 'a5a5a5a5-0000-4000-8000-0000000000a1', 'e5e5e5e5-0000-4000-8000-000000000024', 'd5d5d5d5-0000-4000-8000-000000000001', 'request_back_to_duty', '2026-10-15', 'back_to_duty', 'f5f5f5f5-0000-4000-8000-000000000411');
insert into public.guard_movement_reports
  (id, submitted_by, guard_id, detachment_id, movement_type, effective_date, review_status, applied_to_status, prior_status, prior_detachment_id)
values ('f5f5f5f5-0000-4000-8000-000000000421', 'a5a5a5a5-0000-4000-8000-0000000000a1', 'e5e5e5e5-0000-4000-8000-000000000025', 'd5d5d5d5-0000-4000-8000-000000000001', 'assignment_order', '2026-10-20', 'acknowledged', true, 'on_sick_leave', 'd5d5d5d5-0000-4000-8000-000000000002');
insert into public.guard_movement_reports
  (id, submitted_by, guard_id, detachment_id, movement_type, effective_date, review_status, resulting_movement_id) values
  ('f5f5f5f5-0000-4000-8000-000000000422', 'a5a5a5a5-0000-4000-8000-0000000000a1', 'e5e5e5e5-0000-4000-8000-000000000025', 'd5d5d5d5-0000-4000-8000-000000000001', 'request_back_to_duty', '2026-10-15', 'back_to_duty', 'f5f5f5f5-0000-4000-8000-000000000421');
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"a5a5a5a5-0000-4000-8000-0000000000a2","role":"authenticated"}', true);
select throws_ok(
  $$ select pg_temp.core_ct('{"id":"f5f5f5f5-0000-4000-8000-000000000411","from":"acknowledged",
     "update":{"review_status":"cancelled","cancelled_at":"2026-11-21T01:00:00Z","cancelled_by":"a5a5a5a5-0000-4000-8000-0000000000a2","cancel_reason":null},
     "employee":{"id":"e5e5e5e5-0000-4000-8000-000000000024","status":"on_sick_leave","detachment_id":"d5d5d5d5-0000-4000-8000-000000000002"},
     "linked":{"id":"f5f5f5f5-0000-4000-8000-000000000412",
       "update":{"review_status":"approved_back_to_duty","reviewer_id":"a5a5a5a5-0000-4000-8000-0000000000a2","reviewed_at":"2026-11-21T01:00:00Z","prior_status":"on_sick_leave","resulting_movement_id":null},
       "audit":{"from_status":"back_to_duty","to_status":"approved_back_to_duty","actor_id":"a5a5a5a5-0000-4000-8000-0000000000a2","actor_role":"admin","reason":null}},
     "audit":{"from_status":"acknowledged","to_status":"cancelled","actor_id":"a5a5a5a5-0000-4000-8000-0000000000a2","actor_role":"admin","reason":null}}'::jsonb) $$,
  '42501', 'gm_commit_transition: changing a back-to-duty request needs Deployment edit access',
  'deny (RPC, read-only Deployment admin): cancelling an order with a linked back-to-duty request raises 42501');
select is((select o.review_status || '/' || l.review_status
    from public.guard_movement_reports o, public.guard_movement_reports l where o.id = 'f5f5f5f5-0000-4000-8000-000000000411' and l.id = 'f5f5f5f5-0000-4000-8000-000000000412'), 'acknowledged/back_to_duty', 'deny (RPC, read-only Deployment admin): neither the order nor the request changed');
select set_config('request.jwt.claims', '{"sub":"a5a5a5a5-0000-4000-8000-0000000000a1","role":"authenticated"}', true);
select lives_ok(
  $$ select pg_temp.core_ct('{"id":"f5f5f5f5-0000-4000-8000-000000000421","from":"acknowledged",
     "update":{"review_status":"cancelled","cancelled_at":"2026-11-21T01:00:00Z","cancelled_by":"a5a5a5a5-0000-4000-8000-0000000000a1","cancel_reason":null},
     "employee":{"id":"e5e5e5e5-0000-4000-8000-000000000025","status":"on_sick_leave","detachment_id":"d5d5d5d5-0000-4000-8000-000000000002"},
     "linked":{"id":"f5f5f5f5-0000-4000-8000-000000000422",
       "update":{"review_status":"approved_back_to_duty","reviewer_id":"a5a5a5a5-0000-4000-8000-0000000000a1","reviewed_at":"2026-11-21T01:00:00Z","prior_status":"on_sick_leave","resulting_movement_id":null},
       "audit":{"from_status":"back_to_duty","to_status":"approved_back_to_duty","actor_id":"a5a5a5a5-0000-4000-8000-0000000000a1","actor_role":"admin","reason":null}},
     "audit":{"from_status":"acknowledged","to_status":"cancelled","actor_id":"a5a5a5a5-0000-4000-8000-0000000000a1","actor_role":"admin","reason":null}}'::jsonb) $$,
  'allow (RPC, admin with Deployment edit): the same cancel commits');
select is((select o.review_status || '/' || l.review_status
    from public.guard_movement_reports o, public.guard_movement_reports l where o.id = 'f5f5f5f5-0000-4000-8000-000000000421' and l.id = 'f5f5f5f5-0000-4000-8000-000000000422'), 'cancelled/approved_back_to_duty', 'allow (RPC, admin with Deployment edit): the order is cancelled and the request walked back');

-- ===== R10-B1: the same cancel when the linked request is NOT in 'back_to_duty' at the pre-check (an editor completing it, not yet committed) ====
-- catches: the pre-check above reads the linked row unlocked and by state; a read-only Deployment admin whose pre-check saw an earlier state passes it, "gmv: rbtd update
-- needs deployment edit" then filters the request out of step 3 (0 rows, whatever its state), step 3 reads that as 'not_found', and the call returns 'committed' with
-- the order cancelled and the request still pointing at it. A pending request stands in for the earlier state (deterministic: one session cannot show the race).
reset role;   -- the two applied orders below are fixtures (a prior state that is not the guard's row now is not a shape a session writes: the snapshot guard, 20270117100800)
insert into public.guard_movement_reports
  (id, submitted_by, guard_id, detachment_id, movement_type, effective_date, review_status, applied_to_status, prior_status, prior_detachment_id)
values ('f5f5f5f5-0000-4000-8000-000000000431', 'a5a5a5a5-0000-4000-8000-0000000000a1', 'e5e5e5e5-0000-4000-8000-000000000026', 'd5d5d5d5-0000-4000-8000-000000000001', 'assignment_order', '2026-10-20', 'acknowledged', true, 'on_sick_leave', 'd5d5d5d5-0000-4000-8000-000000000002'),
       ('f5f5f5f5-0000-4000-8000-000000000441', 'a5a5a5a5-0000-4000-8000-0000000000a1', 'e5e5e5e5-0000-4000-8000-000000000027', 'd5d5d5d5-0000-4000-8000-000000000001', 'assignment_order', '2026-10-20', 'acknowledged', true, 'on_sick_leave', 'd5d5d5d5-0000-4000-8000-000000000002');
insert into public.guard_movement_reports
  (id, submitted_by, guard_id, detachment_id, movement_type, effective_date, review_status) values
  ('f5f5f5f5-0000-4000-8000-000000000432', 'a5a5a5a5-0000-4000-8000-0000000000a1', 'e5e5e5e5-0000-4000-8000-000000000026', 'd5d5d5d5-0000-4000-8000-000000000001', 'request_back_to_duty', '2026-10-15', 'pending'),
  ('f5f5f5f5-0000-4000-8000-000000000442', 'a5a5a5a5-0000-4000-8000-0000000000a1', 'e5e5e5e5-0000-4000-8000-000000000027', 'd5d5d5d5-0000-4000-8000-000000000001', 'request_back_to_duty', '2026-10-15', 'pending');
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"a5a5a5a5-0000-4000-8000-0000000000a2","role":"authenticated"}', true);
-- #2900 PR 3: the owner-run core no longer meets the policy; the same read-only admin and payload are refused at gm_revert_movement's gate (treatment (b)), nothing written.
select throws_ok(
  $$ select public.gm_revert_movement('{"id":"f5f5f5f5-0000-4000-8000-000000000431","from":"acknowledged","to_status":"cancelled",
     "update":{"review_status":"cancelled","cancelled_at":"2026-11-21T01:00:00Z","cancelled_by":"a5a5a5a5-0000-4000-8000-0000000000a2","cancel_reason":null},
     "employee":{"id":"e5e5e5e5-0000-4000-8000-000000000026","status":"on_sick_leave","detachment_id":"d5d5d5d5-0000-4000-8000-000000000002"},
     "linked":{"id":"f5f5f5f5-0000-4000-8000-000000000432",
       "update":{"review_status":"approved_back_to_duty","reviewer_id":"a5a5a5a5-0000-4000-8000-0000000000a2","reviewed_at":"2026-11-21T01:00:00Z","prior_status":"on_sick_leave","resulting_movement_id":null},
       "audit":{"from_status":"back_to_duty","to_status":"approved_back_to_duty","actor_id":"a5a5a5a5-0000-4000-8000-0000000000a2","actor_role":"admin","reason":null}},
     "audit":{"from_status":"acknowledged","to_status":"cancelled","actor_id":"a5a5a5a5-0000-4000-8000-0000000000a2","actor_role":"admin","reason":null}}'::jsonb) $$,
  '42501', null,
  'deny (RPC, read-only Deployment admin, linked request not yet back_to_duty): refused 42501 at the revert entry point gate (it was the filtered order write answering conflict under RLS)');
select is((select o.review_status || '/' || l.review_status || '/' || coalesce(l.resulting_movement_id::text, '-')
    from public.guard_movement_reports o, public.guard_movement_reports l where o.id = 'f5f5f5f5-0000-4000-8000-000000000431' and l.id = 'f5f5f5f5-0000-4000-8000-000000000432'), 'acknowledged/pending/-', 'deny (RPC, read-only Deployment admin, linked request not yet back_to_duty): neither the order nor the request changed');
select set_config('request.jwt.claims', '{"sub":"a5a5a5a5-0000-4000-8000-0000000000a1","role":"authenticated"}', true);
select is((select pg_temp.core_ct('{"id":"f5f5f5f5-0000-4000-8000-000000000441","from":"acknowledged",
     "update":{"review_status":"cancelled","cancelled_at":"2026-11-21T01:00:00Z","cancelled_by":"a5a5a5a5-0000-4000-8000-0000000000a1","cancel_reason":null},
     "employee":{"id":"e5e5e5e5-0000-4000-8000-000000000027","status":"on_sick_leave","detachment_id":"d5d5d5d5-0000-4000-8000-000000000002"},
     "linked":{"id":"f5f5f5f5-0000-4000-8000-000000000442",
       "update":{"review_status":"approved_back_to_duty","reviewer_id":"a5a5a5a5-0000-4000-8000-0000000000a1","reviewed_at":"2026-11-21T01:00:00Z","prior_status":"on_sick_leave","resulting_movement_id":null},
       "audit":{"from_status":"back_to_duty","to_status":"approved_back_to_duty","actor_id":"a5a5a5a5-0000-4000-8000-0000000000a1","actor_role":"admin","reason":null}},
     "audit":{"from_status":"acknowledged","to_status":"cancelled","actor_id":"a5a5a5a5-0000-4000-8000-0000000000a1","actor_role":"admin","reason":null}}'::jsonb)) ->> 'linked', 'not_found',
  'allow (RPC, admin with Deployment edit, linked request not back_to_duty): the cancel still commits, the link answers not_found as before');
select is((select review_status from public.guard_movement_reports where id = 'f5f5f5f5-0000-4000-8000-000000000441'), 'cancelled', 'allow (RPC, admin with Deployment edit, linked request not back_to_duty): the order is cancelled');
reset role;

-- ===== R11-B1: the same cancel when the caller passes NO linked request, but a request in the database points at the order ==========
-- catches: the app looks the link up before calling and the editor links the request to the order only after filing it (lib/movements/submit.ts), so the app can send
-- linked = null while a request already points at the order (resulting_movement_id); both checks above run only for a caller-supplied link, so a read-only Deployment
-- admin then cancels the order and reverts the employee with the request still pointing at it. The database must resolve the link itself.
insert into public.guard_movement_reports
  (id, submitted_by, guard_id, detachment_id, movement_type, effective_date, review_status, applied_to_status, prior_status, prior_detachment_id)
values ('f5f5f5f5-0000-4000-8000-000000000451', 'a5a5a5a5-0000-4000-8000-0000000000a1', 'e5e5e5e5-0000-4000-8000-000000000028', 'd5d5d5d5-0000-4000-8000-000000000001', 'assignment_order', '2026-10-20', 'acknowledged', true, 'on_sick_leave', 'd5d5d5d5-0000-4000-8000-000000000002'),
       ('f5f5f5f5-0000-4000-8000-000000000461', 'a5a5a5a5-0000-4000-8000-0000000000a1', 'e5e5e5e5-0000-4000-8000-000000000029', 'd5d5d5d5-0000-4000-8000-000000000001', 'assignment_order', '2026-10-20', 'acknowledged', true, 'on_sick_leave', 'd5d5d5d5-0000-4000-8000-000000000002');
insert into public.guard_movement_reports
  (id, submitted_by, guard_id, detachment_id, movement_type, effective_date, review_status, resulting_movement_id) values
  ('f5f5f5f5-0000-4000-8000-000000000452', 'a5a5a5a5-0000-4000-8000-0000000000a1', 'e5e5e5e5-0000-4000-8000-000000000028', 'd5d5d5d5-0000-4000-8000-000000000001', 'request_back_to_duty', '2026-10-15', 'back_to_duty', 'f5f5f5f5-0000-4000-8000-000000000451'),
  ('f5f5f5f5-0000-4000-8000-000000000462', 'a5a5a5a5-0000-4000-8000-0000000000a1', 'e5e5e5e5-0000-4000-8000-000000000029', 'd5d5d5d5-0000-4000-8000-000000000001', 'request_back_to_duty', '2026-10-15', 'back_to_duty', 'f5f5f5f5-0000-4000-8000-000000000461');
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"a5a5a5a5-0000-4000-8000-0000000000a2","role":"authenticated"}', true);
select throws_ok(
  $$ select pg_temp.core_ct('{"id":"f5f5f5f5-0000-4000-8000-000000000451","from":"acknowledged",
     "update":{"review_status":"cancelled","cancelled_at":"2026-11-21T01:00:00Z","cancelled_by":"a5a5a5a5-0000-4000-8000-0000000000a2","cancel_reason":null},
     "employee":{"id":"e5e5e5e5-0000-4000-8000-000000000028","status":"on_sick_leave","detachment_id":"d5d5d5d5-0000-4000-8000-000000000002"},
     "audit":{"from_status":"acknowledged","to_status":"cancelled","actor_id":"a5a5a5a5-0000-4000-8000-0000000000a2","actor_role":"admin","reason":null}}'::jsonb) $$,
  '42501', 'gm_commit_transition: changing a back-to-duty request needs Deployment edit access',
  'deny (RPC, read-only Deployment admin, no linked request passed): a request in the database pointing at the order still raises 42501');
select is((select o.review_status || '/' || l.review_status
    from public.guard_movement_reports o, public.guard_movement_reports l where o.id = 'f5f5f5f5-0000-4000-8000-000000000451' and l.id = 'f5f5f5f5-0000-4000-8000-000000000452'), 'acknowledged/back_to_duty', 'deny (RPC, read-only Deployment admin, no linked request passed): neither the order nor the request changed');
select set_config('request.jwt.claims', '{"sub":"a5a5a5a5-0000-4000-8000-0000000000a1","role":"authenticated"}', true);
select lives_ok(
  $$ select pg_temp.core_ct('{"id":"f5f5f5f5-0000-4000-8000-000000000461","from":"acknowledged",
     "update":{"review_status":"cancelled","cancelled_at":"2026-11-21T01:00:00Z","cancelled_by":"a5a5a5a5-0000-4000-8000-0000000000a1","cancel_reason":null},
     "employee":{"id":"e5e5e5e5-0000-4000-8000-000000000029","status":"on_sick_leave","detachment_id":"d5d5d5d5-0000-4000-8000-000000000002"},
     "audit":{"from_status":"acknowledged","to_status":"cancelled","actor_id":"a5a5a5a5-0000-4000-8000-0000000000a1","actor_role":"admin","reason":null}}'::jsonb) $$,
  'allow (RPC, admin with Deployment edit, no linked request passed): the cancel commits as before');
select is((select review_status from public.guard_movement_reports where id = 'f5f5f5f5-0000-4000-8000-000000000461'), 'cancelled', 'allow (RPC, admin with Deployment edit, no linked request passed): the order is cancelled');
reset role;

-- ===== R11-B1 (class): the read-only Deployment admin refusal must not depend on the caller-supplied link at all ==========
-- catches: (a) a caller passing a WRONG linked id (not the request pointing at the order) steering the check to another row: the order is cancelled and the employee
-- reverted while the real request still points at it; (b) another transition that undoes the order (acknowledged -> pending) with no link passed.
insert into public.employees (id, employee_type, status, detachment_id) values
  ('e5e5e5e5-0000-4000-8000-00000000cc01', 'guard', 'on_duty', 'd5d5d5d5-0000-4000-8000-000000000001'),
  ('e5e5e5e5-0000-4000-8000-00000000cc02', 'guard', 'on_duty', 'd5d5d5d5-0000-4000-8000-000000000001'),
  ('e5e5e5e5-0000-4000-8000-00000000cc03', 'guard', 'on_duty', 'd5d5d5d5-0000-4000-8000-000000000001'),
  ('e5e5e5e5-0000-4000-8000-00000000cc04', 'guard', 'on_duty', 'd5d5d5d5-0000-4000-8000-000000000001');
insert into public.guard_movement_reports
  (id, submitted_by, guard_id, detachment_id, movement_type, effective_date, review_status, applied_to_status, prior_status, prior_detachment_id) values
  ('f5f5f5f5-0000-4000-8000-000000000471', 'a5a5a5a5-0000-4000-8000-0000000000a1', 'e5e5e5e5-0000-4000-8000-00000000cc01', 'd5d5d5d5-0000-4000-8000-000000000001', 'assignment_order', '2026-10-20', 'acknowledged', true, 'on_sick_leave', 'd5d5d5d5-0000-4000-8000-000000000002'),
  ('f5f5f5f5-0000-4000-8000-000000000481', 'a5a5a5a5-0000-4000-8000-0000000000a1', 'e5e5e5e5-0000-4000-8000-00000000cc02', 'd5d5d5d5-0000-4000-8000-000000000001', 'assignment_order', '2026-10-20', 'acknowledged', true, 'on_sick_leave', 'd5d5d5d5-0000-4000-8000-000000000002'),
  ('f5f5f5f5-0000-4000-8000-000000000491', 'a5a5a5a5-0000-4000-8000-0000000000a1', 'e5e5e5e5-0000-4000-8000-00000000cc03', 'd5d5d5d5-0000-4000-8000-000000000001', 'assignment_order', '2026-10-20', 'acknowledged', true, 'on_sick_leave', 'd5d5d5d5-0000-4000-8000-000000000002'),
  ('f5f5f5f5-0000-4000-8000-0000000004a1', 'a5a5a5a5-0000-4000-8000-0000000000a1', 'e5e5e5e5-0000-4000-8000-00000000cc04', 'd5d5d5d5-0000-4000-8000-000000000001', 'assignment_order', '2026-10-20', 'acknowledged', true, 'on_sick_leave', 'd5d5d5d5-0000-4000-8000-000000000002');
insert into public.guard_movement_reports
  (id, submitted_by, guard_id, detachment_id, movement_type, effective_date, review_status, resulting_movement_id) values
  ('f5f5f5f5-0000-4000-8000-000000000472', 'a5a5a5a5-0000-4000-8000-0000000000a1', 'e5e5e5e5-0000-4000-8000-00000000cc01', 'd5d5d5d5-0000-4000-8000-000000000001', 'request_back_to_duty', '2026-10-15', 'back_to_duty', 'f5f5f5f5-0000-4000-8000-000000000471'),
  ('f5f5f5f5-0000-4000-8000-000000000482', 'a5a5a5a5-0000-4000-8000-0000000000a1', 'e5e5e5e5-0000-4000-8000-00000000cc02', 'd5d5d5d5-0000-4000-8000-000000000001', 'request_back_to_duty', '2026-10-15', 'back_to_duty', 'f5f5f5f5-0000-4000-8000-000000000481'),
  ('f5f5f5f5-0000-4000-8000-000000000492', 'a5a5a5a5-0000-4000-8000-0000000000a1', 'e5e5e5e5-0000-4000-8000-00000000cc03', 'd5d5d5d5-0000-4000-8000-000000000001', 'request_back_to_duty', '2026-10-15', 'back_to_duty', 'f5f5f5f5-0000-4000-8000-000000000491'),
  ('f5f5f5f5-0000-4000-8000-0000000004a2', 'a5a5a5a5-0000-4000-8000-0000000000a1', 'e5e5e5e5-0000-4000-8000-00000000cc04', 'd5d5d5d5-0000-4000-8000-000000000001', 'request_back_to_duty', '2026-10-15', 'back_to_duty', 'f5f5f5f5-0000-4000-8000-0000000004a1');
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"a5a5a5a5-0000-4000-8000-0000000000a2","role":"authenticated"}', true);
select throws_ok($$ select pg_temp.core_ct('{"id":"f5f5f5f5-0000-4000-8000-000000000471","from":"acknowledged","update":{"review_status":"cancelled","cancelled_at":"2026-11-21T01:00:00Z","cancelled_by":"a5a5a5a5-0000-4000-8000-0000000000a2","cancel_reason":null},"employee":{"id":"e5e5e5e5-0000-4000-8000-00000000cc01","status":"on_sick_leave","detachment_id":"d5d5d5d5-0000-4000-8000-000000000002"},"linked":{"id":"f5f5f5f5-0000-4000-8000-0000000004ff","update":{"review_status":"approved_back_to_duty","reviewer_id":"a5a5a5a5-0000-4000-8000-0000000000a2","reviewed_at":"2026-11-21T01:00:00Z","prior_status":"on_sick_leave","resulting_movement_id":null},"audit":{"from_status":"back_to_duty","to_status":"approved_back_to_duty","actor_id":"a5a5a5a5-0000-4000-8000-0000000000a2","actor_role":"admin","reason":null}},"audit":{"from_status":"acknowledged","to_status":"cancelled","actor_id":"a5a5a5a5-0000-4000-8000-0000000000a2","actor_role":"admin","reason":null}}'::jsonb) $$,
  '42501', 'gm_commit_transition: changing a back-to-duty request needs Deployment edit access',
  'deny (RPC, read-only Deployment admin, WRONG linked id): the cancel raises 42501 though the passed id is not the request pointing at the order');
select is((select o.review_status || '/' || l.review_status from public.guard_movement_reports o, public.guard_movement_reports l where o.id = 'f5f5f5f5-0000-4000-8000-000000000471' and l.id = 'f5f5f5f5-0000-4000-8000-000000000472'), 'acknowledged/back_to_duty', 'deny (RPC, read-only Deployment admin, WRONG linked id): neither the order nor the request changed');
select throws_ok($$ select pg_temp.core_ct('{"id":"f5f5f5f5-0000-4000-8000-000000000491","from":"acknowledged","update":{"review_status":"pending","reviewer_id":null,"reviewed_at":null,"applied_to_status":false,"prior_status":null,"prior_detachment_id":null},"employee":{"id":"e5e5e5e5-0000-4000-8000-00000000cc03","status":"on_sick_leave","detachment_id":"d5d5d5d5-0000-4000-8000-000000000002"},"audit":{"from_status":"acknowledged","to_status":"pending","actor_id":"a5a5a5a5-0000-4000-8000-0000000000a2","actor_role":"admin","reason":null}}'::jsonb) $$,
  '42501', 'gm_commit_transition: changing a back-to-duty request needs Deployment edit access',
  'deny (RPC, read-only Deployment admin, no link passed): sending the order back to pending raises 42501 while a request points at it');
select is((select o.review_status || '/' || l.review_status from public.guard_movement_reports o, public.guard_movement_reports l where o.id = 'f5f5f5f5-0000-4000-8000-000000000491' and l.id = 'f5f5f5f5-0000-4000-8000-000000000492'), 'acknowledged/back_to_duty', 'deny (RPC, read-only Deployment admin, no link passed): the order stays acknowledged');
select set_config('request.jwt.claims', '{"sub":"a5a5a5a5-0000-4000-8000-0000000000a1","role":"authenticated"}', true);
select lives_ok($$ select pg_temp.core_ct('{"id":"f5f5f5f5-0000-4000-8000-000000000481","from":"acknowledged","update":{"review_status":"cancelled","cancelled_at":"2026-11-21T01:00:00Z","cancelled_by":"a5a5a5a5-0000-4000-8000-0000000000a1","cancel_reason":null},"employee":{"id":"e5e5e5e5-0000-4000-8000-00000000cc02","status":"on_sick_leave","detachment_id":"d5d5d5d5-0000-4000-8000-000000000002"},"linked":{"id":"f5f5f5f5-0000-4000-8000-0000000004ff","update":{"review_status":"approved_back_to_duty","reviewer_id":"a5a5a5a5-0000-4000-8000-0000000000a1","reviewed_at":"2026-11-21T01:00:00Z","prior_status":"on_sick_leave","resulting_movement_id":null},"audit":{"from_status":"back_to_duty","to_status":"approved_back_to_duty","actor_id":"a5a5a5a5-0000-4000-8000-0000000000a1","actor_role":"admin","reason":null}},"audit":{"from_status":"acknowledged","to_status":"cancelled","actor_id":"a5a5a5a5-0000-4000-8000-0000000000a1","actor_role":"admin","reason":null}}'::jsonb) $$,
  'allow (RPC, admin with Deployment edit, a linked id that is not the pointing request): the cancel commits as before');
select is((select review_status from public.guard_movement_reports where id = 'f5f5f5f5-0000-4000-8000-000000000481'), 'cancelled', 'allow (RPC, admin with Deployment edit, a linked id that is not the pointing request): the order is cancelled');
select lives_ok($$ select pg_temp.core_ct('{"id":"f5f5f5f5-0000-4000-8000-0000000004a1","from":"acknowledged","update":{"review_status":"pending","reviewer_id":null,"reviewed_at":null,"applied_to_status":false,"prior_status":null,"prior_detachment_id":null},"employee":{"id":"e5e5e5e5-0000-4000-8000-00000000cc04","status":"on_sick_leave","detachment_id":"d5d5d5d5-0000-4000-8000-000000000002"},"audit":{"from_status":"acknowledged","to_status":"pending","actor_id":"a5a5a5a5-0000-4000-8000-0000000000a1","actor_role":"admin","reason":null}}'::jsonb) $$,
  'allow (RPC, admin with Deployment edit, no link passed): sending the order back to pending commits');
select is((select review_status from public.guard_movement_reports where id = 'f5f5f5f5-0000-4000-8000-0000000004a1'), 'pending', 'allow (RPC, admin with Deployment edit, no link passed): the order is pending');
reset role;

-- ===== #2971 / #2972: a table-level guard on the order a completed back-to-duty request points at (migration 20270121150000) =============
-- Two INVOKER triggers on guard_movement_reports. T2 guard_movement_reports_rbtd_order_guard (BEFORE UPDATE OR DELETE): a non-system, non-Deployment-editor session may
-- not change or delete an assignment order a completed request (back_to_duty, resulting_movement_id = the order) points at, nor change or delete that completed linked request
-- itself. T1 guard_movement_reports_rbtd_link_guard (BEFORE INSERT OR UPDATE OF review_status, resulting_movement_id, movement_type, guard_id): completing a request against an
-- order needs Deployment edit, and the order must be a live assignment order of the SAME guard (22023 otherwise).
-- The system is postgres / supabase_admin, or service_role with no user sub and claims absent / role service_role. A named service session (service_role + sub) is that user:
-- RLS is bypassed there, so those arms test the triggers themselves. a1 is a Deployment editor, a2 an admin read-only on Deployment, c1 a non-admin login.
-- Fixtures (privileged connection, so the system test skips them): P1 = linked pair for the deny arms, P2 = pair the allow arms touch, P3 = pair for the RPC arm,
-- U1 = an order no request points at, T1 guards b505..b508 for the link arms. Existing arms above keep the editor walk-back green (a1 cancels with `linked`).
reset role;
select set_config('request.jwt.claims', '', true);
insert into public.employees (id, employee_type, status, detachment_id)
select ('e5e5e5e5-0000-4000-8000-00000000b5' || lpad(i::text, 2, '0'))::uuid, 'guard', 'on_duty', 'd5d5d5d5-0000-4000-8000-000000000001' from generate_series(1, 8) i;
insert into public.guard_movement_reports
  (id, submitted_by, guard_id, detachment_id, movement_type, effective_date, review_status, applied_to_status, prior_status, prior_detachment_id) values
  ('f5f5f5f5-0000-4000-8000-00000000b511', 'a5a5a5a5-0000-4000-8000-0000000000a1', 'e5e5e5e5-0000-4000-8000-00000000b501', 'd5d5d5d5-0000-4000-8000-000000000001', 'assignment_order', '2026-10-20', 'acknowledged', true, 'on_sick_leave', 'd5d5d5d5-0000-4000-8000-000000000002'),
  ('f5f5f5f5-0000-4000-8000-00000000b521', 'a5a5a5a5-0000-4000-8000-0000000000a1', 'e5e5e5e5-0000-4000-8000-00000000b502', 'd5d5d5d5-0000-4000-8000-000000000001', 'assignment_order', '2026-10-20', 'acknowledged', true, 'on_sick_leave', 'd5d5d5d5-0000-4000-8000-000000000002'),
  ('f5f5f5f5-0000-4000-8000-00000000b531', 'a5a5a5a5-0000-4000-8000-0000000000a1', 'e5e5e5e5-0000-4000-8000-00000000b503', 'd5d5d5d5-0000-4000-8000-000000000001', 'assignment_order', '2026-10-20', 'acknowledged', true, 'on_sick_leave', 'd5d5d5d5-0000-4000-8000-000000000002'),
  ('f5f5f5f5-0000-4000-8000-00000000b541', 'a5a5a5a5-0000-4000-8000-0000000000a1', 'e5e5e5e5-0000-4000-8000-00000000b504', 'd5d5d5d5-0000-4000-8000-000000000001', 'assignment_order', '2026-10-20', 'acknowledged', true, 'on_sick_leave', 'd5d5d5d5-0000-4000-8000-000000000002'),
  ('f5f5f5f5-0000-4000-8000-00000000b551', 'a5a5a5a5-0000-4000-8000-0000000000a1', 'e5e5e5e5-0000-4000-8000-00000000b505', 'd5d5d5d5-0000-4000-8000-000000000001', 'assignment_order', '2026-10-20', 'acknowledged', true, 'on_sick_leave', 'd5d5d5d5-0000-4000-8000-000000000002'),
  ('f5f5f5f5-0000-4000-8000-00000000b581', 'a5a5a5a5-0000-4000-8000-0000000000a1', 'e5e5e5e5-0000-4000-8000-00000000b508', 'd5d5d5d5-0000-4000-8000-000000000001', 'assignment_order', '2026-10-20', 'acknowledged', true, 'on_sick_leave', 'd5d5d5d5-0000-4000-8000-000000000002');
insert into public.guard_movement_reports (id, submitted_by, guard_id, detachment_id, movement_type, effective_date, review_status, cancelled_at, cancelled_by)
values ('f5f5f5f5-0000-4000-8000-00000000b561', 'a5a5a5a5-0000-4000-8000-0000000000a1', 'e5e5e5e5-0000-4000-8000-00000000b506', 'd5d5d5d5-0000-4000-8000-000000000001', 'assignment_order', '2026-10-20', 'cancelled', '2026-11-21T01:00:00Z', 'a5a5a5a5-0000-4000-8000-0000000000a1');
insert into public.guard_movement_reports (id, submitted_by, guard_id, detachment_id, movement_type, effective_date, review_status, resulting_movement_id) values
  ('f5f5f5f5-0000-4000-8000-00000000b512', 'a5a5a5a5-0000-4000-8000-0000000000a1', 'e5e5e5e5-0000-4000-8000-00000000b501', 'd5d5d5d5-0000-4000-8000-000000000001', 'request_back_to_duty', '2026-10-15', 'back_to_duty', 'f5f5f5f5-0000-4000-8000-00000000b511'),
  ('f5f5f5f5-0000-4000-8000-00000000b522', 'a5a5a5a5-0000-4000-8000-0000000000a1', 'e5e5e5e5-0000-4000-8000-00000000b502', 'd5d5d5d5-0000-4000-8000-000000000001', 'request_back_to_duty', '2026-10-15', 'back_to_duty', 'f5f5f5f5-0000-4000-8000-00000000b521'),
  ('f5f5f5f5-0000-4000-8000-00000000b532', 'a5a5a5a5-0000-4000-8000-0000000000a1', 'e5e5e5e5-0000-4000-8000-00000000b503', 'd5d5d5d5-0000-4000-8000-000000000001', 'request_back_to_duty', '2026-10-15', 'back_to_duty', 'f5f5f5f5-0000-4000-8000-00000000b531');
-- requests an editor / a non-editor completes (the app's step: approved_back_to_duty -> back_to_duty with the new order's id)
insert into public.guard_movement_reports (id, submitted_by, guard_id, detachment_id, movement_type, effective_date, review_status) values
  ('f5f5f5f5-0000-4000-8000-00000000b552', 'a5a5a5a5-0000-4000-8000-0000000000a1', 'e5e5e5e5-0000-4000-8000-00000000b505', 'd5d5d5d5-0000-4000-8000-000000000001', 'request_back_to_duty', '2026-10-15', 'approved_back_to_duty'),
  ('f5f5f5f5-0000-4000-8000-00000000b562', 'a5a5a5a5-0000-4000-8000-0000000000a1', 'e5e5e5e5-0000-4000-8000-00000000b506', 'd5d5d5d5-0000-4000-8000-000000000001', 'request_back_to_duty', '2026-10-15', 'approved_back_to_duty'),
  ('f5f5f5f5-0000-4000-8000-00000000b572', 'a5a5a5a5-0000-4000-8000-0000000000a1', 'e5e5e5e5-0000-4000-8000-00000000b507', 'd5d5d5d5-0000-4000-8000-000000000001', 'request_back_to_duty', '2026-10-15', 'approved_back_to_duty'),
  ('f5f5f5f5-0000-4000-8000-00000000b582', 'a5a5a5a5-0000-4000-8000-0000000000a1', 'e5e5e5e5-0000-4000-8000-00000000b508', 'd5d5d5d5-0000-4000-8000-000000000001', 'request_back_to_duty', '2026-10-15', 'approved_back_to_duty');
-- R1-B2 fixtures: guard 09 has an order that is acknowledged but no longer applied (undone / un-applied in the gap) and the request waiting to complete against it
insert into public.employees (id, employee_type, status, detachment_id)
values ('e5e5e5e5-0000-4000-8000-00000000b509', 'guard', 'on_duty', 'd5d5d5d5-0000-4000-8000-000000000001');
insert into public.guard_movement_reports
  (id, submitted_by, guard_id, detachment_id, movement_type, effective_date, review_status, applied_to_status) values
  ('f5f5f5f5-0000-4000-8000-00000000b591', 'a5a5a5a5-0000-4000-8000-0000000000a1', 'e5e5e5e5-0000-4000-8000-00000000b509', 'd5d5d5d5-0000-4000-8000-000000000001', 'assignment_order', '2026-10-20', 'acknowledged', false);
insert into public.guard_movement_reports (id, submitted_by, guard_id, detachment_id, movement_type, effective_date, review_status) values
  ('f5f5f5f5-0000-4000-8000-00000000b592', 'a5a5a5a5-0000-4000-8000-0000000000a1', 'e5e5e5e5-0000-4000-8000-00000000b509', 'd5d5d5d5-0000-4000-8000-000000000001', 'request_back_to_duty', '2026-10-15', 'approved_back_to_duty');
-- run one statement as the current session and report 'rows:N' or 'err:<sqlstate>' (a session that is refused must not be mistaken for one that updated nothing)
create function pg_temp.orb_try(p_sql text) returns text language plpgsql as $f$
declare n int;
begin
  execute p_sql;
  get diagnostics n = row_count;
  return 'rows:' || n;
exception when others then
  return 'err:' || sqlstate;
end $f$;

-- ---- DENY, named service session (service_role + sub a2; RLS bypassed, so the trigger itself decides) -----------------------------------
set local role service_role;
select set_config('request.jwt.claims', '{"sub":"a5a5a5a5-0000-4000-8000-0000000000a2","role":"service_role"}', true);
-- D1. catches (#2972 shape): the applied flag of the linked order cleared with no status change getting through a session that is not a Deployment editor
select throws_ok($$ update public.guard_movement_reports set applied_to_status = false where id = 'f5f5f5f5-0000-4000-8000-00000000b511' $$,
  '42501', null, 'deny (named service session, read-only Deployment admin): clearing applied_to_status on an order a completed request points at');
-- D2. catches (#2971 shape): a cancel that carries no linked id, by a non-editor, on an order a completed request points at
select throws_ok($$ update public.guard_movement_reports set review_status = 'cancelled' where id = 'f5f5f5f5-0000-4000-8000-00000000b511' $$,
  '42501', null, 'deny (named service session, read-only Deployment admin): cancelling an order a completed request points at');
-- D3. catches: the FK ON DELETE SET NULL silently dropping the link when a non-editor deletes the order
select throws_ok($$ delete from public.guard_movement_reports where id = 'f5f5f5f5-0000-4000-8000-00000000b511' $$,
  '42501', null, 'deny (named service session, read-only Deployment admin): deleting an order a completed request points at');
-- F1. catches: the two-step route, detaching the request first (link cleared) so the order guard's EXISTS finds nothing, then changing the order
select throws_ok($$ update public.guard_movement_reports set resulting_movement_id = null where id = 'f5f5f5f5-0000-4000-8000-00000000b512' $$,
  '42501', null, 'deny (named service session, read-only Deployment admin): clearing the link on a completed request');
-- T1 editor test. catches: a non-editor completing a request against a live same-guard order (the link write has no other gate for a session that skips RLS)
select throws_ok($$ update public.guard_movement_reports set review_status = 'back_to_duty', resulting_movement_id = 'f5f5f5f5-0000-4000-8000-00000000b581' where id = 'f5f5f5f5-0000-4000-8000-00000000b582' $$,
  '42501', null, 'deny (named service session, read-only Deployment admin): completing a request against a live order of its guard');
-- D6. catches (the PR A trap): service_role + a user sub treated as the system. c1 is a non-admin login.
select set_config('request.jwt.claims', '{"sub":"a5a5a5a5-0000-4000-8000-0000000000c1","role":"service_role"}', true);
select throws_ok($$ update public.guard_movement_reports set review_status = 'cancelled' where id = 'f5f5f5f5-0000-4000-8000-00000000b511' $$,
  '42501', null, 'deny (named service session, non-admin login): cancelling an order a completed request points at');

reset role;
-- D5 helpers, made by the test owner: the audit count before D5 (read without RLS, so a row the RPC wrote cannot hide from the check), and an RPC
-- runner that reports 'ret:<status>' or 'err:<sqlstate>' (a refusal by RLS answers 'conflict', a refusal by the table guard raises 42501).
create temp table orb_d5_audit_before on commit drop as
  select count(*) as n from public.guard_movement_transition_audit where movement_id = 'f5f5f5f5-0000-4000-8000-00000000b531';
create function pg_temp.orb_rpc(p jsonb) returns text language plpgsql as $f$
begin
  return 'ret:' || coalesce(pg_temp.core_ct(p)->>'status', '-');
exception when others then
  return 'err:' || sqlstate;
end $f$;
-- #2900 PR 3: the owner-run core no longer meets the policies; the same payload from the same admin goes to the revert entry point, whose gate refuses a caller without Deployment edit
create function pg_temp.orb_rv(p jsonb) returns text language plpgsql as $f$
begin
  return 'ret:' || coalesce(public.gm_revert_movement(p || '{"to_status":"acknowledged"}'::jsonb)->>'status', '-');
exception when others then
  return 'err:' || sqlstate;
end $f$;

-- ---- DENY, real authenticated sessions ----------------------------------------------------------------------------------------------------
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"a5a5a5a5-0000-4000-8000-0000000000a2","role":"authenticated"}', true);
-- D4. catches: a hole in either layer for a plain table-API write: the trigger refuses (42501) or, once the table-wide Deployment-edit policy exists, the row is filtered (0 rows)
select ok(pg_temp.orb_try($$ update public.guard_movement_reports set reviewer_notes = 'x' where id = 'f5f5f5f5-0000-4000-8000-00000000b511' $$) in ('err:42501', 'rows:0'),
  'deny (authenticated, read-only Deployment admin): a direct UPDATE of the linked order is refused (42501) or touches no row');
select ok(pg_temp.orb_try($$ delete from public.guard_movement_reports where id = 'f5f5f5f5-0000-4000-8000-00000000b511' $$) in ('err:42501', 'rows:0'),
  'deny (authenticated, read-only Deployment admin): a direct DELETE of the linked order is refused (42501) or removes no row');
-- D7. catches: claims alone making the system. The session is authenticated (not service_role) and names a2; only the role claim says service_role.
select set_config('request.jwt.claims', '{"sub":"a5a5a5a5-0000-4000-8000-0000000000a2","role":"service_role"}', true);
select ok(pg_temp.orb_try($$ update public.guard_movement_reports set review_status = 'cancelled' where id = 'f5f5f5f5-0000-4000-8000-00000000b511' $$) in ('err:42501', 'rows:0'),
  'deny (authenticated session with a service_role claim and a2''s sub): the claim does not make it the system');
-- D5. catches: the RPC route (#2972 payload: no linked, no update.review_status, the flag cleared, a restoring employee patch) reaching the order row without the table guard.
-- Either refusal counts: the table guard raises 42501, or (#3151's restrictive "gmv: admin update needs deployment edit" policy) RLS filters the step-1 UPDATE to 0 rows and the RPC
-- answers 'conflict' before the employee patch and the audit row are written. The state checks below (order flag, guard, audit count) prove nothing was written either way.
-- 1c and the snapshot guard keep their own tests as an editor.
select set_config('request.jwt.claims', '{"sub":"a5a5a5a5-0000-4000-8000-0000000000a2","role":"authenticated"}', true);
select ok(pg_temp.orb_rv('{"id":"f5f5f5f5-0000-4000-8000-00000000b531","from":"acknowledged","update":{"applied_to_status":false},
     "employee":{"id":"e5e5e5e5-0000-4000-8000-00000000b503","status":"on_sick_leave","detachment_id":"d5d5d5d5-0000-4000-8000-000000000001"},
     "audit":{"from_status":"acknowledged","to_status":"acknowledged","actor_id":"a5a5a5a5-0000-4000-8000-0000000000a2","actor_role":"admin","reason":null}}'::jsonb) in ('err:42501', 'ret:conflict'),
  'deny (RPC, read-only Deployment admin): the #2972 payload (flag cleared, no status change, employee patch) is refused (42501) at the revert entry point (or answers conflict)');
reset role;
select set_config('request.jwt.claims', '', true);
-- every deny above also left the rows alone
select is((select count(*) from public.guard_movement_transition_audit where movement_id = 'f5f5f5f5-0000-4000-8000-00000000b531'), (select n from orb_d5_audit_before),
  'deny (RPC, read-only Deployment admin): the refused #2972 payload wrote no transition audit row');
select is((select o.review_status || '/' || o.applied_to_status::text || '/' || coalesce(o.reviewer_notes, '-') || '/' || r.review_status || '/' || coalesce(r.resulting_movement_id::text, '-') || '/' || e.status
             from public.guard_movement_reports o, public.guard_movement_reports r, public.employees e
            where o.id = 'f5f5f5f5-0000-4000-8000-00000000b511' and r.id = 'f5f5f5f5-0000-4000-8000-00000000b512' and e.id = 'e5e5e5e5-0000-4000-8000-00000000b501'),
  'acknowledged/true/-/back_to_duty/f5f5f5f5-0000-4000-8000-00000000b511/on_duty', 'deny arms: the linked order, its request and the guard are unchanged');
select is((select o.review_status || '/' || o.applied_to_status::text || '/' || e.status || '/' || q.review_status
             from public.guard_movement_reports o, public.employees e, public.guard_movement_reports q
            where o.id = 'f5f5f5f5-0000-4000-8000-00000000b531' and e.id = 'e5e5e5e5-0000-4000-8000-00000000b503' and q.id = 'f5f5f5f5-0000-4000-8000-00000000b582'),
  'acknowledged/true/on_duty/approved_back_to_duty', 'deny arms (RPC payload, non-editor link completion): the order flag, the guard and the uncompleted request are unchanged');

-- ---- T1 as a Deployment editor: the link must point at a live assignment order of the same guard -------------------------------------------
-- #2900 PR 8: an authenticated Deployment editor has no table privilege, so the direct-write arms of the editor run as the named service session of that editor (service_role + the editor's sub:
-- the trigger judges it as that user and RLS is bypassed, so the trigger itself decides, exactly the reach a DEFINER writer or a service-key caller has). One authenticated arm pins the new refusal.
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"a5a5a5a5-0000-4000-8000-0000000000a1","role":"authenticated"}', true);
select throws_ok($$ update public.guard_movement_reports set review_status = 'back_to_duty', resulting_movement_id = 'f5f5f5f5-0000-4000-8000-00000000b551' where id = 'f5f5f5f5-0000-4000-8000-00000000b552' $$,
  '42501', 'permission denied for table guard_movement_reports', 'deny (authenticated Deployment editor): a direct completion UPDATE is refused 42501, with no table privilege since PR 8');
reset role;
set local role service_role;
select set_config('request.jwt.claims', '{"sub":"a5a5a5a5-0000-4000-8000-0000000000a1","role":"service_role"}', true);
-- D8. catches: a request completed against an order that is already cancelled (#2971: the cancel lands first and the completion must not link to it)
select throws_ok($$ update public.guard_movement_reports set review_status = 'back_to_duty', resulting_movement_id = 'f5f5f5f5-0000-4000-8000-00000000b561' where id = 'f5f5f5f5-0000-4000-8000-00000000b562' $$,
  '22023', null, 'deny (named service session, Deployment editor): completing a request against a cancelled order');
-- D8. catches: a request completed against another guard's order
select throws_ok($$ update public.guard_movement_reports set review_status = 'back_to_duty', resulting_movement_id = 'f5f5f5f5-0000-4000-8000-00000000b551' where id = 'f5f5f5f5-0000-4000-8000-00000000b572' $$,
  '22023', null, 'deny (named service session, Deployment editor): completing a request against another guard''s order');
-- R1-B2. catches: a request completed against an order that was undone / un-applied between filing and linking (applied_to_status false): the guard's restore left it live-looking
select throws_ok($$ update public.guard_movement_reports set review_status = 'back_to_duty', resulting_movement_id = 'f5f5f5f5-0000-4000-8000-00000000b591' where id = 'f5f5f5f5-0000-4000-8000-00000000b592' $$,
  '22023', null, 'deny (named service session, Deployment editor): completing a request against an order that is no longer applied');
-- R1-B4. catches: an order retyped into a completed request that names ITSELF as its order (the lookup reads the old row, an assignment_order, so the type test passes)
select throws_ok($$ update public.guard_movement_reports set movement_type = 'request_back_to_duty', review_status = 'back_to_duty', resulting_movement_id = id where id = 'f5f5f5f5-0000-4000-8000-00000000b541' $$,
  '22023', null, 'deny (named service session, Deployment editor): retyping an order into a completed request whose resulting_movement_id is its own id');
-- R1-B5. catches: an editor retyping the linked order, which would drop the order guard (it keys on the order type) so a read-only admin could then change or delete it and the FK would clear the link
select throws_ok($$ update public.guard_movement_reports set movement_type = 'on_sick_leave' where id = 'f5f5f5f5-0000-4000-8000-00000000b521' $$,
  '22023', null, 'deny (named service session, Deployment editor): retyping an assignment order a completed request points at');
select is((select o.movement_type || '/' || r.resulting_movement_id::text from public.guard_movement_reports o, public.guard_movement_reports r
            where o.id = 'f5f5f5f5-0000-4000-8000-00000000b521' and r.id = 'f5f5f5f5-0000-4000-8000-00000000b522'),
  'assignment_order/f5f5f5f5-0000-4000-8000-00000000b521', 'deny arms (retype): the linked order is still an assignment order and its request still points at it');
-- A2. catches: T1 refusing the normal link (submit.ts completes approved_back_to_duty -> back_to_duty against the order it just filed)
select is(pg_temp.orb_try($$ update public.guard_movement_reports set review_status = 'back_to_duty', resulting_movement_id = 'f5f5f5f5-0000-4000-8000-00000000b551' where id = 'f5f5f5f5-0000-4000-8000-00000000b552' $$),
  'rows:1', 'allow (named service session, Deployment editor): completing a request against a live order of its own guard');

-- ---- ALLOW: editors, the system, and an unlinked order ------------------------------------------------------------------------------------
-- A1. catches: the guard over-blocking the editors (admin with Deployment edit, super admin, department manager) on a linked order
select is(pg_temp.orb_try($$ update public.guard_movement_reports set reviewer_notes = 'a1' where id = 'f5f5f5f5-0000-4000-8000-00000000b521' $$), 'rows:1', 'allow (named service session, admin with Deployment edit): a direct UPDATE of the linked order');
select set_config('request.jwt.claims', '{"sub":"a5a5a5a5-0000-4000-8000-0000000000a6","role":"service_role"}', true);
select is(pg_temp.orb_try($$ update public.guard_movement_reports set reviewer_notes = 'a6' where id = 'f5f5f5f5-0000-4000-8000-00000000b521' $$), 'rows:1', 'allow (named service session, super admin): a direct UPDATE of the linked order');
select set_config('request.jwt.claims', '{"sub":"a5a5a5a5-0000-4000-8000-0000000000a7","role":"service_role"}', true);
select is(pg_temp.orb_try($$ update public.guard_movement_reports set reviewer_notes = 'a7' where id = 'f5f5f5f5-0000-4000-8000-00000000b521' $$), 'rows:1', 'allow (named service session, department manager): a direct UPDATE of the linked order');
reset role;
-- A3. catches: the cron / merge / sweep paths (the system) refused: the privileged connection and service_role with no user sub
select set_config('request.jwt.claims', '', true);
select is(pg_temp.orb_try($$ update public.guard_movement_reports set reviewer_notes = 'sys' where id = 'f5f5f5f5-0000-4000-8000-00000000b521' $$), 'rows:1', 'allow (system, privileged connection): UPDATE of the linked order');
set local role service_role;
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
select is(pg_temp.orb_try($$ update public.guard_movement_reports set reviewer_notes = 'svc' where id = 'f5f5f5f5-0000-4000-8000-00000000b521' $$), 'rows:1', 'allow (system, service_role with no user sub): UPDATE of the linked order');
-- A4. catches: the guard reaching past its scope (an order no completed request points at stays the table-wide policy's business)
select set_config('request.jwt.claims', '{"sub":"a5a5a5a5-0000-4000-8000-0000000000a2","role":"service_role"}', true);
select is(pg_temp.orb_try($$ update public.guard_movement_reports set reviewer_notes = 'u1' where id = 'f5f5f5f5-0000-4000-8000-00000000b541' $$), 'rows:1', 'allow (named service session, read-only Deployment admin): an order no request points at');
reset role;
select set_config('request.jwt.claims', '', true);

-- R1-B3. The system (service_role, no user sub) is exempt from the EDITOR test only: it still gets the lock and the order check, so a system completion cannot link to a dead order.
set local role service_role;
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
select throws_ok($$ update public.guard_movement_reports set review_status = 'back_to_duty', resulting_movement_id = 'f5f5f5f5-0000-4000-8000-00000000b561' where id = 'f5f5f5f5-0000-4000-8000-00000000b562' $$,
  '22023', null, 'deny (system, service_role with no user sub): completing a request against a cancelled order');
select is(pg_temp.orb_try($$ update public.guard_movement_reports set review_status = 'back_to_duty', resulting_movement_id = 'f5f5f5f5-0000-4000-8000-00000000b581' where id = 'f5f5f5f5-0000-4000-8000-00000000b582' $$),
  'rows:1', 'allow (system, service_role with no user sub): completing a request against a live order of its guard');
reset role;
select set_config('request.jwt.claims', '', true);

-- ---- the triggers as built ---------------------------------------------------------------------------------------------------------------
-- catches: a trigger created disabled, as a SECURITY DEFINER function (current_user would then be the owner and every session the system), or missing
select is((select count(*)::int from pg_trigger t join pg_proc p on p.oid = t.tgfoid
            where t.tgrelid = 'public.guard_movement_reports'::regclass and not t.tgisinternal and t.tgenabled = 'O' and not p.prosecdef
              and ((t.tgname = 'guard_movement_reports_rbtd_link_guard' and t.tgtype = 23) or (t.tgname = 'guard_movement_reports_rbtd_order_guard' and t.tgtype = 27))), 2,
  'shape: both guards are enabled SECURITY INVOKER row triggers (link guard BEFORE INSERT OR UPDATE, order guard BEFORE UPDATE OR DELETE)');
-- catches: a trigger function a session could call directly (trigger-only: no EXECUTE for anybody)
select ok(not (has_function_privilege('anon', 'public.guard_movement_reports_rbtd_link_guard()', 'EXECUTE') or has_function_privilege('authenticated', 'public.guard_movement_reports_rbtd_link_guard()', 'EXECUTE')
               or has_function_privilege('service_role', 'public.guard_movement_reports_rbtd_link_guard()', 'EXECUTE') or has_function_privilege('public', 'public.guard_movement_reports_rbtd_link_guard()', 'EXECUTE')
               or has_function_privilege('anon', 'public.guard_movement_reports_rbtd_order_guard()', 'EXECUTE') or has_function_privilege('authenticated', 'public.guard_movement_reports_rbtd_order_guard()', 'EXECUTE')
               or has_function_privilege('service_role', 'public.guard_movement_reports_rbtd_order_guard()', 'EXECUTE') or has_function_privilege('public', 'public.guard_movement_reports_rbtd_order_guard()', 'EXECUTE')),
  'acl: neither guard function is executable by anon, authenticated, service_role or PUBLIC');

-- ===== #2838: a supervisor files a movement only for a guard on their roster, into a detachment they supervise =======================
-- Policy "gmv: supervisor insert on roster" (migration 20270118140100) covers EVERY movement type; the back-to-duty arms above stay on their own
-- policy. Fixtures: c9 an active login with no supervisor role (a guard account), c10 an INACTIVE supervisor of D1. Existing ones: c1 supervises
-- nothing, c2 supervises D1 (home of the open loan on f1), c3 supervises D2 (f1's borrowing site), c4 is primary on a D1 supervisor and an alias
-- on a D2 one, c5 an alias on both, c8 primary on both, a2 an admin classified read-only on Deployment. Guards 201/203/205/206/207 sit at D1;
-- 202/204/212 at D2; f1 is at D2 on a genuine OPEN loan from D1 (status 'borrowed'); f2 is at D2 on a RETURNED loan from D1.
-- New here: f5 is at D2 on an open loan from D1 whose employee status has moved off 'borrowed' (a STALE loan); 221 is an office employee at D1;
-- 222 a guard at D1; cb supervises BOTH D1 and D2.
insert into auth.users (id, email, aud, role) values
  ('a5a5a5a5-0000-4000-8000-0000000000c9', 'pgtap-orb-guard-login@pgtap.invalid', 'authenticated', 'authenticated'),
  ('a5a5a5a5-0000-4000-8000-0000000000ca', 'pgtap-orb-super-inactive@pgtap.invalid', 'authenticated', 'authenticated');
update public.profiles set roles = array['guard'], status = 'active' where id = 'a5a5a5a5-0000-4000-8000-0000000000c9';
update public.profiles set roles = array['supervisor'], status = 'inactive' where id = 'a5a5a5a5-0000-4000-8000-0000000000ca';
insert into public.employees (id, employee_type, status, full_name, user_id) values
  ('e5e5e5e5-0000-4000-8000-0000000000da', 'supervisor', 'on_duty', 'Pgtap ORB Inactive Sup D1', 'a5a5a5a5-0000-4000-8000-0000000000ca');
insert into public.detachment_supervisors (detachment_id, employee_id) values
  ('d5d5d5d5-0000-4000-8000-000000000001', 'e5e5e5e5-0000-4000-8000-0000000000da');
insert into auth.users (id, email, aud, role) values
  ('a5a5a5a5-0000-4000-8000-0000000000cb', 'pgtap-orb-super-d1-d2@pgtap.invalid', 'authenticated', 'authenticated');
update public.profiles set roles = array['supervisor'], status = 'active' where id = 'a5a5a5a5-0000-4000-8000-0000000000cb';
insert into public.employees (id, employee_type, status, full_name, user_id) values
  ('e5e5e5e5-0000-4000-8000-0000000000dc', 'supervisor', 'on_duty', 'Pgtap ORB Sup D1 and D2', 'a5a5a5a5-0000-4000-8000-0000000000cb');
insert into public.detachment_supervisors (detachment_id, employee_id) values
  ('d5d5d5d5-0000-4000-8000-000000000001', 'e5e5e5e5-0000-4000-8000-0000000000dc'),
  ('d5d5d5d5-0000-4000-8000-000000000002', 'e5e5e5e5-0000-4000-8000-0000000000dc');
insert into public.employees (id, employee_type, status, detachment_id) values
  ('e5e5e5e5-0000-4000-8000-0000000000f5', 'guard', 'on_duty', 'd5d5d5d5-0000-4000-8000-000000000002'),
  ('e5e5e5e5-0000-4000-8000-000000000221', 'office', 'office_staff', 'd5d5d5d5-0000-4000-8000-000000000001'),
  ('e5e5e5e5-0000-4000-8000-000000000222', 'guard', 'on_duty', 'd5d5d5d5-0000-4000-8000-000000000001');
insert into public.guard_movement_reports (submitted_by, guard_id, detachment_id, movement_type, effective_date, review_status, returned_at, prior_detachment_id) values
  ('a5a5a5a5-0000-4000-8000-0000000000a1', 'e5e5e5e5-0000-4000-8000-0000000000f5', 'd5d5d5d5-0000-4000-8000-000000000002', 'on_duty_borrowed', '2026-10-01', 'borrowed', null, 'd5d5d5d5-0000-4000-8000-000000000001');

-- shape of what the policy relies on (read as the privileged connection)
-- catches: the policy created permissive (it would then widen "gmv: insert own" instead of narrowing it), for the wrong command or role
select is((select polpermissive::text || '/' || polcmd::text || '/' || (select string_agg(r.rolname::text, ',') from pg_roles r where r.oid = any (p.polroles))
             from pg_policy p where p.polrelid = 'public.guard_movement_reports'::regclass and p.polname = 'gmv: supervisor insert on roster'),
          'false/a/authenticated', 'shape: "gmv: supervisor insert on roster" is a restrictive INSERT policy for authenticated');
-- catches: the helper reachable by anon / PUBLIC (a definer function that reads employees and detachment_supervisors for the caller)
select ok(has_function_privilege('authenticated', 'public.can_file_movement_for_guard(uuid, uuid)', 'EXECUTE'), 'acl: authenticated may EXECUTE can_file_movement_for_guard (the policy runs it as the caller)');
select ok(not has_function_privilege('anon', 'public.can_file_movement_for_guard(uuid, uuid)', 'EXECUTE'), 'acl: anon may not EXECUTE can_file_movement_for_guard');
select ok(not has_function_privilege('public', 'public.can_file_movement_for_guard(uuid, uuid)', 'EXECUTE'), 'acl: PUBLIC may not EXECUTE can_file_movement_for_guard');

set local role authenticated;
-- ---- DENY ------------------------------------------------------------------------------------------------------------------------
-- catches (#2838): a supervisor of D1 filing a leave for a guard of ANOTHER detachment by naming their own detachment in the row
select set_config('request.jwt.claims', '{"sub":"a5a5a5a5-0000-4000-8000-0000000000c2","role":"authenticated"}', true);
select throws_ok($$ select public.gm_submit_movement(pg_temp.sm('e5e5e5e5-0000-4000-8000-000000000202', 'd5d5d5d5-0000-4000-8000-000000000001', 'on_sick_leave', '2026-12-01')) $$,
  '42501', 'Not allowed to file for this guard and detachment',
  'deny (off-roster guard): a D1 supervisor files on_sick_leave for a D2 guard into D1');
-- catches: the same gap for a type that changes the guard's standing (awol_confirmed), not only leaves
select throws_ok($$ select public.gm_submit_movement(pg_temp.sm('e5e5e5e5-0000-4000-8000-000000000204', 'd5d5d5d5-0000-4000-8000-000000000001', 'awol_confirmed', '2026-12-01')) $$,
  '42501', 'Not allowed to file for this guard and detachment',
  'deny (off-roster guard): a D1 supervisor files awol_confirmed for a D2 guard into D1');
-- catches: a row for the supervisor's own guard put into ANOTHER site's queue (the detachment leg)
select throws_ok($$ select public.gm_submit_movement(pg_temp.sm('e5e5e5e5-0000-4000-8000-000000000203', 'd5d5d5d5-0000-4000-8000-000000000002', 'on_sick_leave', '2026-12-01')) $$,
  '42501', 'Not allowed to file for this guard and detachment',
  'deny (unsupervised detachment): a D1 supervisor files for their own D1 guard but names D2');
-- catches: the home supervisor of a borrowed-out guard writing into the BORROWING site's queue
select throws_ok($$ select public.gm_submit_movement(pg_temp.sm('e5e5e5e5-0000-4000-8000-0000000000f1', 'd5d5d5d5-0000-4000-8000-000000000002', 'on_sick_leave', '2026-12-01')) $$,
  '42501', 'Not allowed to file for this guard and detachment',
  'deny (home supervisor): the guard is on their roster through the loan but the row names the borrowing detachment D2');
-- catches: a RETURNED loan still giving the old home supervisor the guard, for non-back-to-duty types
select throws_ok($$ select public.gm_submit_movement(pg_temp.sm('e5e5e5e5-0000-4000-8000-0000000000f2', 'd5d5d5d5-0000-4000-8000-000000000001', 'on_sick_leave', '2026-12-01')) $$,
  '42501', 'Not allowed to file for this guard and detachment',
  'deny (former home supervisor): the loan was returned');
-- catches: an active account with no supervisor role (a guard login) filing for a guard
select set_config('request.jwt.claims', '{"sub":"a5a5a5a5-0000-4000-8000-0000000000c9","role":"authenticated"}', true);
select throws_ok($$ select public.gm_submit_movement(pg_temp.sm('e5e5e5e5-0000-4000-8000-000000000201', 'd5d5d5d5-0000-4000-8000-000000000001', 'on_sick_leave', '2026-12-01')) $$,
  '42501', 'Not allowed to file for this guard and detachment',
  'deny (no supervisor role): an active guard login files for a D1 guard');
-- catches: an inactive supervisor keeping the right to file because their roster rows still exist. The refusal carries no policy name:
-- Postgres reports the permissive "gmv: insert own" (is_active_user) first, and this policy refuses the same row for the same reason.
select set_config('request.jwt.claims', '{"sub":"a5a5a5a5-0000-4000-8000-0000000000ca","role":"authenticated"}', true);
select throws_ok($$ select public.gm_submit_movement(pg_temp.sm('e5e5e5e5-0000-4000-8000-000000000201', 'd5d5d5d5-0000-4000-8000-000000000001', 'on_sick_leave', '2026-12-01')) $$,
  '42501', 'gm_submit_movement: not authorized',
  'deny (inactive supervisor): their D1 roster no longer lets them file');
-- catches: a login that is an alias on two supervisors (resolves to nobody in the portal) filing for the first one's guard
select set_config('request.jwt.claims', '{"sub":"a5a5a5a5-0000-4000-8000-0000000000c5","role":"authenticated"}', true);
select throws_ok($$ select public.gm_submit_movement(pg_temp.sm('e5e5e5e5-0000-4000-8000-000000000205', 'd5d5d5d5-0000-4000-8000-000000000001', 'on_sick_leave', '2026-12-01')) $$,
  '42501', 'Not allowed to file for this guard and detachment',
  'deny (ambiguous aliases): a non-back-to-duty filing for a D1 guard');
-- catches: c4's alias row (a D2 supervisor) granting D2 beside its primary row (D1)
select set_config('request.jwt.claims', '{"sub":"a5a5a5a5-0000-4000-8000-0000000000c4","role":"authenticated"}', true);
select throws_ok($$ select public.gm_submit_movement(pg_temp.sm('e5e5e5e5-0000-4000-8000-000000000212', 'd5d5d5d5-0000-4000-8000-000000000002', 'on_sick_leave', '2026-12-01')) $$,
  '42501', 'Not allowed to file for this guard and detachment',
  'deny (alias ignored): the primary-D1 login files for a D2 guard into D2 through its alias row');
-- catches: a login that is the primary of two supervisors (ambiguous, the portal's pick is unordered) filing for the first one's guard
select set_config('request.jwt.claims', '{"sub":"a5a5a5a5-0000-4000-8000-0000000000c8","role":"authenticated"}', true);
select throws_ok($$ select public.gm_submit_movement(pg_temp.sm('e5e5e5e5-0000-4000-8000-000000000211', 'd5d5d5d5-0000-4000-8000-000000000001', 'on_sick_leave', '2026-12-01')) $$,
  '42501', 'Not allowed to file for this guard and detachment',
  'deny (two primary rows): a non-back-to-duty filing for a D1 guard');
-- catches (R1-B1): a STALE loan (open loan row, but the guard's status moved off 'borrowed': the roster no longer shows them) still giving the
-- former home supervisor the right to file. f5 is exactly that.
select set_config('request.jwt.claims', '{"sub":"a5a5a5a5-0000-4000-8000-0000000000c2","role":"authenticated"}', true);
select throws_ok($$ select public.gm_submit_movement(pg_temp.sm('e5e5e5e5-0000-4000-8000-0000000000f5', 'd5d5d5d5-0000-4000-8000-000000000001', 'on_sick_leave', '2026-12-01')) $$,
  '42501', 'Not allowed to file for this guard and detachment',
  'deny (stale loan): the open loan row is there but the guard status is no longer borrowed');
-- catches (R1-B2): a supervisor of D1 AND D2 sending a D1 guard's row into D2's queue (each leg passes alone; the guard has no loan or
-- assignment to D2)
select set_config('request.jwt.claims', '{"sub":"a5a5a5a5-0000-4000-8000-0000000000cb","role":"authenticated"}', true);
select throws_ok($$ select public.gm_submit_movement(pg_temp.sm('e5e5e5e5-0000-4000-8000-000000000222', 'd5d5d5d5-0000-4000-8000-000000000002', 'on_sick_leave', '2026-12-01')) $$,
  '42501', 'Not allowed to file for this guard and detachment',
  'deny (cross-detachment): a D1+D2 supervisor files a D1 guard into D2');
-- catches (R1-B3): an office employee at a supervised site passing as roster (the roster lists guard / supervisor / sa only)
select set_config('request.jwt.claims', '{"sub":"a5a5a5a5-0000-4000-8000-0000000000c2","role":"authenticated"}', true);
select throws_ok($$ select public.gm_submit_movement(pg_temp.sm('e5e5e5e5-0000-4000-8000-000000000221', 'd5d5d5d5-0000-4000-8000-000000000001', 'on_sick_leave', '2026-12-01')) $$,
  '42501', 'Not allowed to file for this guard and detachment',
  'deny (office employee): an office employee at the supervisor''s D1');

-- ---- ALLOW -----------------------------------------------------------------------------------------------------------------------
-- catches: the policy refusing the ordinary filing (a supervisor of D1, their own D1 guard, their own D1)
select set_config('request.jwt.claims', '{"sub":"a5a5a5a5-0000-4000-8000-0000000000c2","role":"authenticated"}', true);
select lives_ok($$ select public.gm_submit_movement(pg_temp.sm('e5e5e5e5-0000-4000-8000-000000000201', 'd5d5d5d5-0000-4000-8000-000000000001', 'on_sick_leave', '2026-12-01')) $$,
  'allow (on-roster supervisor): on_sick_leave for their own D1 guard into D1');
-- catches: the home supervisor of a borrowed-out guard being locked out of every non-back-to-duty filing (open loan leg; f4 is a genuine loan:
-- open row AND status 'borrowed'; f5 above is the stale counterpart)
select lives_ok($$ select public.gm_submit_movement(pg_temp.sm('e5e5e5e5-0000-4000-8000-0000000000f1', 'd5d5d5d5-0000-4000-8000-000000000001', 'on_sick_leave', '2026-12-01')) $$,
  'allow (home supervisor): the guard on a genuine open loan from D1, row in D1');
-- catches: the same-detachment rule refusing a D1+D2 supervisor's ordinary filing (the control for the cross-detachment deny above)
select set_config('request.jwt.claims', '{"sub":"a5a5a5a5-0000-4000-8000-0000000000cb","role":"authenticated"}', true);
select lives_ok($$ select public.gm_submit_movement(pg_temp.sm('e5e5e5e5-0000-4000-8000-000000000222', 'd5d5d5d5-0000-4000-8000-000000000001', 'on_sick_leave', '2026-12-01')) $$,
  'allow (two-site supervisor): the D1 guard into D1');
select set_config('request.jwt.claims', '{"sub":"a5a5a5a5-0000-4000-8000-0000000000c2","role":"authenticated"}', true);
-- catches: on_duty_borrowed's borrowed_to_detachment_id being pinned to a supervised site (it is the other site, unsupervised by design)
-- (no prior_detachment_id: a pending row carries no applied snapshot; #2953's trg_guard_movement_reports_snapshot_guard refuses a session
-- insert that sets one, and the insert policy judges guard_id / detachment_id only)
select lives_ok($$ select public.gm_submit_movement(pg_temp.sm('e5e5e5e5-0000-4000-8000-000000000207', 'd5d5d5d5-0000-4000-8000-000000000001', 'on_duty_borrowed', '2026-12-01', '{"borrowed_to_detachment_id":"d5d5d5d5-0000-4000-8000-000000000002"}'::jsonb)) $$,
  'allow (lender supervisor): on_duty_borrowed for a D1 guard borrowed to D2, a site they do not supervise');
-- catches: the BORROWING site's supervisor being locked out of filing for the guard now sitting on their roster
select set_config('request.jwt.claims', '{"sub":"a5a5a5a5-0000-4000-8000-0000000000c3","role":"authenticated"}', true);
select lives_ok($$ select public.gm_submit_movement(pg_temp.sm('e5e5e5e5-0000-4000-8000-0000000000f1', 'd5d5d5d5-0000-4000-8000-000000000002', 'on_sick_leave', '2026-12-01')) $$,
  'allow (borrowing-site supervisor): the borrowed guard now at D2, row in D2');
-- catches: the policy breaking the admin tier on a non-back-to-duty type (DAR relief / manhour files on_duty_borrowed as an admin classified
-- read-only on Deployment: only the app's requireSectionEdit judges that, so the database must let it through)
select set_config('request.jwt.claims', '{"sub":"a5a5a5a5-0000-4000-8000-0000000000a2","role":"authenticated"}', true);
select throws_ok($$ select public.gm_submit_movement(pg_temp.sm('e5e5e5e5-0000-4000-8000-000000000206', 'd5d5d5d5-0000-4000-8000-000000000001', 'on_duty_borrowed', '2026-12-01', '{"borrowed_to_detachment_id":"d5d5d5d5-0000-4000-8000-000000000002"}'::jsonb)) $$,
  '42501', 'Deployment edit access required', 'deny (admin tier, Deployment read-only classification): on_duty_borrowed is refused since gm_submit_movement asks Deployment edit of every admin (#2900 PR 6; the table only had the app to judge it)');
reset role;
select is((select count(*)::int from public.guard_movement_reports where guard_id = 'e5e5e5e5-0000-4000-8000-000000000206' and movement_type = 'on_duty_borrowed'), 0, 'deny (admin tier, Deployment read-only classification): the refused filing wrote nothing');
set local role authenticated;
reset role;

select * from finish();
rollback;
