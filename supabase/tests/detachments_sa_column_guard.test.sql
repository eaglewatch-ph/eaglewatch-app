-- Proof for the SA column guard on public.detachments (store-shift follow-ups 3, spec section 4), executed as the real
-- session roles (`set local role` + request.jwt.claims), never as the privileged connection. Run by `supabase test db`.
--
-- Under test (supabase/migrations/20261010090000_detachments_sa_column_guard.sql): trg_detachments_guard_sa_columns, a
-- SECURITY INVOKER BEFORE UPDATE trigger. A direct (PostgREST-shaped) write by a signed-in non-admin may change ONLY
-- duty_ds_start / duty_ds_end / duty_ns_start / duty_ns_end; anything else is 42501. SECURITY DEFINER RPCs, service_role
-- and active admins pass. The policy "detachments: sa_update" itself is unchanged (it still decides WHICH rows).
--
-- Two assertion groups, on purpose (the mutation check comments out the RAISE: the NEW-GUARD group, its read-backs and the
-- definer-path store_group read-back go red; every SIBLING assertion must stay green):
--   NEW-GUARD assertions : refused ONLY because of the new guard.
--   SIBLING protections  : refused/limited by something that already existed (termination guard, client-id guard,
--                          RLS, the RPC's own is_active_user check) - regression context, must stay green.
--
-- Synthetic fixtures only (.invalid addresses, fixed UUIDs); everything rolls back.
begin;
create extension if not exists pgtap with schema extensions;
select plan(64);

-- ---- fixtures, created as the privileged connection ------------------------------------------------------------------
-- handle_new_user() creates each profile; the roles / status below are set by hand.
insert into auth.users (id, email, aud, role) values
  ('a0a0a0a0-0000-4000-8000-0000000000a1', 'pgtap-admin@pgtap.invalid',          'authenticated', 'authenticated'),
  ('a0a0a0a0-0000-4000-8000-0000000000b1', 'pgtap-sa@pgtap.invalid',             'authenticated', 'authenticated'),
  ('a0a0a0a0-0000-4000-8000-0000000000c1', 'pgtap-sa-linked@pgtap.invalid',      'authenticated', 'authenticated'),
  ('a0a0a0a0-0000-4000-8000-0000000000d1', 'pgtap-sa-head@pgtap.invalid',        'authenticated', 'authenticated'),
  ('a0a0a0a0-0000-4000-8000-0000000000e1', 'pgtap-admin-inactive@pgtap.invalid', 'authenticated', 'authenticated'),
  ('a0a0a0a0-0000-4000-8000-0000000000f1', 'pgtap-sa-inactive@pgtap.invalid',    'authenticated', 'authenticated');
update public.profiles set roles = array['admin'], status = 'active'   where id = 'a0a0a0a0-0000-4000-8000-0000000000a1';
update public.profiles set roles = array['sa'],    status = 'active'   where id in ('a0a0a0a0-0000-4000-8000-0000000000b1',
                                                                                    'a0a0a0a0-0000-4000-8000-0000000000c1',
                                                                                    'a0a0a0a0-0000-4000-8000-0000000000d1');
update public.profiles set roles = array['admin'], status = 'inactive' where id = 'a0a0a0a0-0000-4000-8000-0000000000e1';
update public.profiles set roles = array['sa'],    status = 'inactive' where id = 'a0a0a0a0-0000-4000-8000-0000000000f1';

-- C1: supervised by the SA, the linked-login SA and the inactive SA.  C2: headed by the SA-head only (no SA supervises it).
insert into public.clients (id, name) values
  ('c1c1c1c1-0000-4000-8000-000000000001', 'pgTAP Client 1'),
  ('c1c1c1c1-0000-4000-8000-000000000002', 'pgTAP Client 2');

-- D1: windows blank, store_group 1.  D2: the store-group RPC target.  D3: client C2.  D4: terminated (admin reactivation).
-- D5: the inactive SA's own store (a detachment may have at most one Security Assistant).
insert into public.detachments (id, name, area, city, uniform_type, sa_name_raw, store_group, client_id, start_date)
values ('d0d0d0d0-0000-4000-8000-000000000001', 'pgTAP D1', 'NCR', 'Pgtap City', 'type-a', 'SA RAW', 1, 'c1c1c1c1-0000-4000-8000-000000000001', '2025-01-01'),
       ('d0d0d0d0-0000-4000-8000-000000000002', 'pgTAP D2', 'NCR', 'Pgtap City', 'type-a', 'SA RAW', 1, 'c1c1c1c1-0000-4000-8000-000000000001', '2025-01-01'),
       ('d0d0d0d0-0000-4000-8000-000000000003', 'pgTAP D3', 'NCR', 'Pgtap City', 'type-a', 'SA RAW', null, 'c1c1c1c1-0000-4000-8000-000000000002', '2025-01-01');
insert into public.detachments (id, name, area, city, client_id, start_date, status, end_date)
values ('d0d0d0d0-0000-4000-8000-000000000004', 'pgTAP D4 terminated', 'NCR', 'Pgtap City', 'c1c1c1c1-0000-4000-8000-000000000001',
        '2025-01-01', 'terminated', '2026-01-01');
insert into public.detachments (id, name, area, city, client_id, start_date)
values ('d0d0d0d0-0000-4000-8000-000000000005', 'pgTAP D5', 'NCR', 'Pgtap City', 'c1c1c1c1-0000-4000-8000-000000000001', '2025-01-01');

-- Employees: the SA (user_id), the linked-login SA (linked_user_ids), the SA-head, the inactive SA.
insert into public.employees (id, employee_type, user_id, linked_user_ids) values
  ('e1e1e1e1-0000-4000-8000-000000000001', 'sa', 'a0a0a0a0-0000-4000-8000-0000000000b1', '{}'),
  ('e1e1e1e1-0000-4000-8000-000000000002', 'sa', null, array['a0a0a0a0-0000-4000-8000-0000000000c1']::uuid[]),
  ('e1e1e1e1-0000-4000-8000-000000000003', 'sa', 'a0a0a0a0-0000-4000-8000-0000000000d1', '{}'),
  ('e1e1e1e1-0000-4000-8000-000000000004', 'sa', 'a0a0a0a0-0000-4000-8000-0000000000f1', '{}');
insert into public.detachment_supervisors (detachment_id, employee_id, position) values
  ('d0d0d0d0-0000-4000-8000-000000000001', 'e1e1e1e1-0000-4000-8000-000000000001', 'Security Assistant'),
  ('d0d0d0d0-0000-4000-8000-000000000002', 'e1e1e1e1-0000-4000-8000-000000000002', 'Security Assistant'),
  ('d0d0d0d0-0000-4000-8000-000000000005', 'e1e1e1e1-0000-4000-8000-000000000004', 'Security Assistant');
insert into public.sa_client_heads (employee_id, client_id)
values ('e1e1e1e1-0000-4000-8000-000000000003', 'c1c1c1c1-0000-4000-8000-000000000002');

-- ===== as the SA ==========================================================================================================
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"a0a0a0a0-0000-4000-8000-0000000000b1","role":"authenticated"}', true);

-- Allowed: window columns, read back.
select results_eq(
  $$ with u as (update public.detachments set duty_ds_start = '10:00', duty_ds_end = '22:00'
                 where id = 'd0d0d0d0-0000-4000-8000-000000000001' returning 1) select count(*)::int from u $$,
  $$ values (1) $$, 'SA raw-updates window columns (1 row)');
select is((select duty_ds_start::text from public.detachments where id = 'd0d0d0d0-0000-4000-8000-000000000001'),
          '10:00:00', 'the window really changed');

-- NEW-GUARD assertions (the RAISE mutation turns these red; so does the store_group read-back after the definer RPC below,
-- because an unrefused store_group PATCH earlier would corrupt its starting state) --------------------------------------------------------
select throws_ok($$ update public.detachments set name = 'Renamed by SA' where id = 'd0d0d0d0-0000-4000-8000-000000000001' $$,
                 '42501', 'An SA may only change a store''s duty windows.', 'SA cannot change name (message too)');
select throws_ok($$ update public.detachments set store_group = 9 where id = 'd0d0d0d0-0000-4000-8000-000000000001' $$,
                 '42501', null, 'SA cannot change store_group by PATCH');
select throws_ok($$ update public.detachments set sa_name_raw = 'Someone Else' where id = 'd0d0d0d0-0000-4000-8000-000000000001' $$,
                 '42501', null, 'SA cannot change sa_name_raw by PATCH');
select throws_ok($$ update public.detachments set duty_hrs_override = 8 where id = 'd0d0d0d0-0000-4000-8000-000000000001' $$,
                 '42501', null, 'SA cannot change duty_hrs_override');
select throws_ok($$ update public.detachments set city = 'Elsewhere' where id = 'd0d0d0d0-0000-4000-8000-000000000001' $$,
                 '42501', 'An SA may only change a store''s duty windows.', 'SA cannot change city (canonicaliser column)');
select throws_ok($$ update public.detachments set uniform_type = 'type-b' where id = 'd0d0d0d0-0000-4000-8000-000000000001' $$,
                 '42501', 'An SA may only change a store''s duty windows.', 'SA cannot change uniform_type (canonicaliser column)');
-- Main/sub-detachment columns (20261012120000): admin-only like every other non-window column. D2 is the second
-- same-client store (client C1), so the refusal is the column guard's, not the pool integrity trigger's.
select throws_ok(
  $$ update public.detachments set parent_detachment_id = 'd0d0d0d0-0000-4000-8000-000000000002' where id = 'd0d0d0d0-0000-4000-8000-000000000001' $$,
  '42501', 'An SA may only change a store''s duty windows.',
  'SA cannot link a store under a main detachment (parent_detachment_id is admin-only)');
select throws_ok(
  $$ update public.detachments set is_main_office = true where id = 'd0d0d0d0-0000-4000-8000-000000000001' $$,
  '42501', 'An SA may only change a store''s duty windows.',
  'SA cannot set the Eaglewatch main office flag (is_main_office is admin-only)');
select throws_ok($$ update public.detachments set duty_ns_start = '22:00', name = 'Renamed by SA'
                     where id = 'd0d0d0d0-0000-4000-8000-000000000001' $$,
                 '42501', null, 'a mixed update (window + name) is refused');
select is((select duty_ns_start from public.detachments where id = 'd0d0d0d0-0000-4000-8000-000000000001'),
          null, 'the mixed update left the window half unapplied');
select is((select name from public.detachments where id = 'd0d0d0d0-0000-4000-8000-000000000001'),
          'pgTAP D1', 'the refused writes left the name unchanged');
-- An invoker RPC reached by an SA token: save_detachment_lifecycle also writes start_date (found by the Task 4 inventory).
select throws_ok($$ select * from public.save_detachment_lifecycle('d0d0d0d0-0000-4000-8000-000000000001', 'operational',
                      '2025-02-01'::date, null, null, null, 'operational', '2025-01-01'::date, null) $$,
                 '42501', null, 'SA cannot change start_date through the invoker lifecycle RPC');
select is((select start_date from public.detachments where id = 'd0d0d0d0-0000-4000-8000-000000000001'),
          '2025-01-01'::date, 'start_date unchanged after the refused lifecycle RPC');

-- Definer paths still work under the SA JWT, and really write detachments --------------------------------------------------
select lives_ok($$ select public.sa_save_duty_shift('d0d0d0d0-0000-4000-8000-000000000001', 'ns', '22:00', '06:00') $$,
                'SA RPC sa_save_duty_shift still writes windows');
select is((select duty_ns_start::text from public.detachments where id = 'd0d0d0d0-0000-4000-8000-000000000001'),
          '22:00:00', 'the sa_save_duty_shift write landed');
select lives_ok($$ select public.move_store_group_branch('d0d0d0d0-0000-4000-8000-000000000002', 'new') $$,
                'SA store-group RPC still moves a branch');
select is((select store_group from public.detachments where id = 'd0d0d0d0-0000-4000-8000-000000000002'),
          2, 'detachments.store_group really changed (1 -> 2) through the definer RPC');

-- SIBLING protections (regression context; NOT expected to flip in the mutation check) -------------------------------------
select throws_ok($$ update public.detachments set status = 'terminated', end_date = current_date
                     where id = 'd0d0d0d0-0000-4000-8000-000000000001' $$,
                 '42501', null, 'status: refused (termination guard)');
select throws_ok($$ update public.detachments set client_id = 'c1c1c1c1-0000-4000-8000-000000000002'
                     where id = 'd0d0d0d0-0000-4000-8000-000000000001' $$,
                 '42501', null, 'client_id: refused (client-id guard / RLS check, whichever fires first)');
select results_eq(
  $$ with u as (update public.detachments set duty_ds_start = '09:00' where id = 'd0d0d0d0-0000-4000-8000-000000000003' returning 1)
     select count(*)::int from u $$,
  $$ values (0) $$, 'unsupervised client: 0 rows (policy unchanged)');

-- ===== as the linked-login SA (employees.linked_user_ids) ================================================================
select set_config('request.jwt.claims', '{"sub":"a0a0a0a0-0000-4000-8000-0000000000c1","role":"authenticated"}', true);
select results_eq(
  $$ with u as (update public.detachments set duty_ds_end = '21:00' where id = 'd0d0d0d0-0000-4000-8000-000000000001' returning 1)
     select count(*)::int from u $$,
  $$ values (1) $$, 'linked-login SA raw-updates a window (1 row)');
select is((select duty_ds_end::text from public.detachments where id = 'd0d0d0d0-0000-4000-8000-000000000001'),
          '21:00:00', 'linked-login SA: the window really changed');
-- NEW-GUARD
select throws_ok($$ update public.detachments set name = 'Renamed by linked SA' where id = 'd0d0d0d0-0000-4000-8000-000000000001' $$,
                 '42501', null, 'linked-login SA cannot change name');

-- ===== as the SA-head (sa_client_heads; head of C2, supervises nothing) ==================================================
select set_config('request.jwt.claims', '{"sub":"a0a0a0a0-0000-4000-8000-0000000000d1","role":"authenticated"}', true);
select results_eq(
  $$ with u as (update public.detachments set duty_ns_start = '21:00', duty_ns_end = '05:00' where id = 'd0d0d0d0-0000-4000-8000-000000000003' returning 1)
     select count(*)::int from u $$,
  $$ values (1) $$, 'SA-head raw-updates a window of a headed client (1 row)');
select results_eq($$ select duty_ns_start::text, duty_ns_end::text from public.detachments where id = 'd0d0d0d0-0000-4000-8000-000000000003' $$,
                  $$ values ('21:00:00'::text, '05:00:00'::text) $$, 'SA-head: both night-window columns really changed');
-- NEW-GUARD
select throws_ok($$ update public.detachments set name = 'Renamed by head' where id = 'd0d0d0d0-0000-4000-8000-000000000003' $$,
                 '42501', null, 'SA-head cannot change name');
select is((select name from public.detachments where id = 'd0d0d0d0-0000-4000-8000-000000000003'),
          'pgTAP D3', 'SA-head: the refused write left the name unchanged');

-- #3086 deny: the SA-head of C2 is out of scope for a C1 store, so the changed-flag RPC still refuses (no write, no true/false answer).
select throws_ok($$ select public.sa_save_duty_shift('d0d0d0d0-0000-4000-8000-000000000002', 'ds', '07:00', '19:00') $$,
                 'P0001', 'Forbidden: this detachment is not in your scope.', 'sa_save_duty_shift: an out-of-scope SA is still refused');
select results_eq($$ select duty_ds_start::text, duty_ds_end::text from public.detachments where id = 'd0d0d0d0-0000-4000-8000-000000000002' $$,
                  $$ values (null::text, null::text) $$, 'sa_save_duty_shift: the refused out-of-scope call wrote nothing');

-- ===== as the active admin ===============================================================================================
select set_config('request.jwt.claims', '{"sub":"a0a0a0a0-0000-4000-8000-0000000000a1","role":"authenticated"}', true);
select results_eq(
  $$ with u as (update public.detachments set name = 'Renamed by admin' where id = 'd0d0d0d0-0000-4000-8000-000000000001' returning 1)
     select count(*)::int from u $$,
  $$ values (1) $$, 'admin raw-updates name (1 row)');
select is((select name from public.detachments where id = 'd0d0d0d0-0000-4000-8000-000000000001'),
          'Renamed by admin', 'admin: the name really changed');
-- Reactivation still works with the guard installed: the termination guard rewrites NEW.end_date to NULL, and an active
-- admin passes before the comparison, so the rewrite is never mistaken for a forbidden column change.
select lives_ok($$ select * from public.set_detachment_status(array['d0d0d0d0-0000-4000-8000-000000000004']::uuid[],
                      'operational', null, 'mistake', null, 'terminated') $$,
                'admin reactivates a dated-terminated store through the RPC');
select results_eq($$ select status, end_date from public.detachments where id = 'd0d0d0d0-0000-4000-8000-000000000004' $$,
                  $$ values ('operational'::text, null::date) $$, 'admin reactivation: status operational, end_date cleared');

-- ===== 12-hour cap on a duty window (owner rule 2026-12-04) ==============================================================
-- Failure caught: SAs saved 06:00 -> 06:00 (start = end, read as 24 h) on McDo stores and nothing rejected it, so the Shift Count
-- page showed "24 Hrs" rows. Each window (ds, ns) may be at most 12 h wrapped past midnight; start = end is rejected; null/null stays
-- allowed. Run on D2 (never touched by the sections above), through BOTH write paths: the SA RPC and a direct admin UPDATE.
-- As the SA, through the RPC and as a raw PATCH: both are refused by the table constraint (SQLSTATE 23514).
select set_config('request.jwt.claims', '{"sub":"a0a0a0a0-0000-4000-8000-0000000000b1","role":"authenticated"}', true);
select lives_ok($$ select public.sa_save_duty_shift('d0d0d0d0-0000-4000-8000-000000000002', 'ds', '06:00', '18:00') $$,
                '12 h cap: RPC accepts a 12 h day window (06:00 -> 18:00)');
select throws_ok($$ select public.sa_save_duty_shift('d0d0d0d0-0000-4000-8000-000000000002', 'ds', '06:00', '06:00') $$,
                 '23514', null, '12 h cap: RPC rejects a day window 06:00 -> 06:00 (24 h)');
select throws_ok($$ select public.sa_save_duty_shift('d0d0d0d0-0000-4000-8000-000000000002', 'ns', '06:00', '06:00') $$,
                 '23514', null, '12 h cap: RPC rejects a night window 06:00 -> 06:00 (24 h)');
select throws_ok($$ select public.sa_save_duty_shift('d0d0d0d0-0000-4000-8000-000000000002', 'ds', '18:00', '07:00') $$,
                 '23514', null, '12 h cap: RPC rejects an overnight 18:00 -> 07:00 (13 h)');
select results_eq($$ select duty_ds_start::text, duty_ds_end::text from public.detachments where id = 'd0d0d0d0-0000-4000-8000-000000000002' $$,
                  $$ values ('06:00:00'::text, '18:00:00'::text) $$, '12 h cap: the refused saves left the saved day window as it was');
select throws_ok($$ update public.detachments set duty_ds_start = '06:00', duty_ds_end = '06:00' where id = 'd0d0d0d0-0000-4000-8000-000000000002' $$,
                 '23514', null, '12 h cap: an SA raw PATCH of 06:00 -> 06:00 is refused by the table');
select lives_ok($$ select public.sa_save_duty_shift('d0d0d0d0-0000-4000-8000-000000000002', 'ns', '18:00', '06:00') $$,
                '12 h cap: RPC accepts an overnight 18:00 -> 06:00 (exactly 12 h)');
select lives_ok($$ select public.sa_save_duty_shift('d0d0d0d0-0000-4000-8000-000000000002', 'ds', '20:00', '06:00') $$,
                '12 h cap: RPC accepts an overnight 20:00 -> 06:00 (10 h)');
select lives_ok($$ select public.sa_save_duty_shift('d0d0d0d0-0000-4000-8000-000000000002', 'ds', null, null) $$,
                '12 h cap: RPC still clears a window (null/null)');
-- #3086: the RPC reports whether the window really changed. Failure caught: two overlapping identical saves both reported a change,
-- so the app sent two shift-change notices; the second one must now answer false and write nothing.
select is(public.sa_save_duty_shift('d0d0d0d0-0000-4000-8000-000000000002', 'ds', '07:00', '19:00'), true,
          'changed flag: a different day window returns true');
select is(public.sa_save_duty_shift('d0d0d0d0-0000-4000-8000-000000000002', 'ds', '07:00', '19:00'), false,
          'changed flag: the identical day window again returns false');
select results_eq($$ select duty_ds_start::text, duty_ds_end::text from public.detachments where id = 'd0d0d0d0-0000-4000-8000-000000000002' $$,
                  $$ values ('07:00:00'::text, '19:00:00'::text) $$, 'changed flag: the saved day window is as requested');
select is(public.sa_save_duty_shift('d0d0d0d0-0000-4000-8000-000000000002', 'ns', '18:00', '06:00'), false,
          'changed flag: re-saving the night window already stored (18:00 -> 06:00) returns false');
select is(public.sa_save_duty_shift('d0d0d0d0-0000-4000-8000-000000000002', 'ds', null, null), true,
          'changed flag: clearing a stored window returns true (and leaves D2 day window blank for the admin checks below)');
-- As the active admin, direct UPDATE on detachments.
select set_config('request.jwt.claims', '{"sub":"a0a0a0a0-0000-4000-8000-0000000000a1","role":"authenticated"}', true);
select throws_ok($$ update public.detachments set duty_ds_start = '06:00', duty_ds_end = '06:00' where id = 'd0d0d0d0-0000-4000-8000-000000000002' $$,
                 '23514', null, '12 h cap: admin UPDATE of a day window 06:00 -> 06:00 is refused');
select throws_ok($$ update public.detachments set duty_ns_start = '06:00', duty_ns_end = '06:00' where id = 'd0d0d0d0-0000-4000-8000-000000000002' $$,
                 '23514', null, '12 h cap: admin UPDATE of a night window 06:00 -> 06:00 is refused');
select throws_ok($$ update public.detachments set duty_ns_start = '18:00', duty_ns_end = '07:00' where id = 'd0d0d0d0-0000-4000-8000-000000000002' $$,
                 '23514', null, '12 h cap: admin UPDATE of 18:00 -> 07:00 (13 h) is refused');
select throws_ok($$ update public.detachments set duty_ds_start = '24:00', duty_ds_end = '00:00' where id = 'd0d0d0d0-0000-4000-8000-000000000002' $$,
                 '23514', null, '12 h cap: admin UPDATE of 24:00 -> 00:00 (zero-length wrap) is refused');
select lives_ok($$ update public.detachments set duty_ds_start = '06:00', duty_ds_end = '18:00' where id = 'd0d0d0d0-0000-4000-8000-000000000002' $$,
                '12 h cap: admin UPDATE accepts 06:00 -> 18:00');
select throws_ok($$ update public.detachments set duty_ds_end = '19:00' where id = 'd0d0d0d0-0000-4000-8000-000000000002' $$,
                 '23514', null, '12 h cap: stretching a saved window by editing only its end (06:00 -> 19:00) is refused');
select lives_ok($$ update public.detachments set duty_ns_start = '18:00', duty_ns_end = '06:00' where id = 'd0d0d0d0-0000-4000-8000-000000000002' $$,
                '12 h cap: admin UPDATE accepts an overnight 18:00 -> 06:00');
select lives_ok($$ update public.detachments set duty_ds_start = null, duty_ds_end = null, duty_ns_start = null, duty_ns_end = null
                     where id = 'd0d0d0d0-0000-4000-8000-000000000002' $$,
                '12 h cap: admin UPDATE still clears both windows (null/null)');

-- ===== as the inactive admin (sibling: RLS) ==============================================================================
-- Measured on the replayed catalog: both "detachments: admin_update" clauses are wrapped in is_active_user(), so an
-- inactive admin is filtered out by RLS (0 rows, no error) before the trigger can run, so the outcome is 0 rows, not 42501.
select set_config('request.jwt.claims', '{"sub":"a0a0a0a0-0000-4000-8000-0000000000e1","role":"authenticated"}', true);
select results_eq(
  $$ with u as (update public.detachments set name = 'Inactive admin' where id = 'd0d0d0d0-0000-4000-8000-000000000001' returning 1)
     select count(*)::int from u $$,
  $$ values (0) $$, 'inactive admin updates nothing (RLS: 0 rows)');
reset role;
select is((select name from public.detachments where id = 'd0d0d0d0-0000-4000-8000-000000000001'),
          'Renamed by admin', 'inactive admin: the name is still what the active admin set (checked before service_role overwrites it)');
set local role authenticated;

-- ===== as the inactive SA (sibling: the RPC's own is_active_user check) ==================================================
select set_config('request.jwt.claims', '{"sub":"a0a0a0a0-0000-4000-8000-0000000000f1","role":"authenticated"}', true);
select throws_ok($$ select public.sa_save_duty_shift('d0d0d0d0-0000-4000-8000-000000000001', 'ds', '10:00', '22:00') $$,
                 '42501', null, 'inactive SA refused by the RPC''s own is_active_user check');
select results_eq(
  $$ with u as (update public.detachments set duty_ds_start = '11:00' where id = 'd0d0d0d0-0000-4000-8000-000000000001' returning 1)
     select count(*)::int from u $$,
  $$ values (0) $$, 'inactive SA raw update: 0 rows (RLS)');

-- ===== as service_role ===================================================================================================
reset role;
set local role service_role;
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
select results_eq(
  $$ with u as (update public.detachments set name = 'svc', city = 'Svc City' where id = 'd0d0d0d0-0000-4000-8000-000000000001' returning 1)
     select count(*)::int from u $$,
  $$ values (1) $$, 'service_role updates any column (1 row)');

-- ===== state afterwards, as the privileged connection =====================================================================
reset role;
-- NEW-GUARD (state): these two read back what the refused writes would have changed, so they turn red with the RAISE removed.
select results_eq(
  $$ select name, store_group, sa_name_raw, duty_hrs_override from public.detachments where id = 'd0d0d0d0-0000-4000-8000-000000000001' $$,
  $$ values ('svc'::text, 1, 'SA RAW'::text, null::numeric) $$,
  'D1 afterwards: only the admin and service_role writes landed (name = svc); store_group / sa_name_raw / duty_hrs_override untouched');
select results_eq(
  $$ select name, store_group from public.detachments where id = 'd0d0d0d0-0000-4000-8000-000000000003' $$,
  $$ values ('pgTAP D3'::text, null::int) $$,
  'D3 afterwards: the SA-head only ever changed a window');

select * from finish();
rollback;
