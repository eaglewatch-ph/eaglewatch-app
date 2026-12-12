-- EW #2651 (R1-B1): pgTAP for supabase/migrations/20270111100400_dtr_entries_session_hours_bound_and_own_end_rpc_cap.sql, section 1: a SESSION write of
-- dtr_entries.hours_rendered / hours_worked outside 0-48 is refused (23514); derived writes (the owner role inside the SECURITY DEFINER derive paths) and the service role pass;
-- an UPDATE that leaves a legacy out-of-range hours_worked alone stays possible. Each case names the failure it catches. Synthetic data only; everything rolls back.
begin;
create extension if not exists pgtap with schema extensions;
select plan(13);

insert into auth.users (id, email, aud, role) values
  ('26540000-0000-4000-8000-0000000000a1', 'pgtap-dtrb-admin@pgtap.invalid', 'authenticated', 'authenticated');
alter table public.profiles drop constraint if exists profiles_elevated_implies_admin;
update public.profiles set roles = array['super_admin'], status = 'active' where id = '26540000-0000-4000-8000-0000000000a1';
insert into public.employees (id, employee_type, full_name, guard_code) values
  ('26540000-0000-4000-8000-0000000e0001', 'guard', 'DTRB Guard', 'DTRB-1');
insert into public.detachments (id, name, area, city, start_date) values
  ('26540000-0000-4000-8000-0000000d0001', 'pgTAP DTRB A', 'NCR', 'Pgtap City', '2025-01-01');
-- fixtures written as the owner role (a derived write): a normal row, and a legacy row whose derived hours_worked is far above 48 (319 such rows exist on production)
insert into public.dtr_entries (id, guard_id, detachment_id, work_date, status, shift, hours_rendered, hours_worked) values
  ('26540000-0000-4000-8000-0000000f0001', '26540000-0000-4000-8000-0000000e0001', '26540000-0000-4000-8000-0000000d0001', '2026-05-01', 'present', 'DS', 8, 8),
  ('26540000-0000-4000-8000-0000000f0002', '26540000-0000-4000-8000-0000000e0001', '26540000-0000-4000-8000-0000000d0001', '2026-05-02', 'present', 'DS', null, 935.88),
  ('26540000-0000-4000-8000-0000000f0003', '26540000-0000-4000-8000-0000000e0001', '26540000-0000-4000-8000-0000000d0001', '2026-05-04', 'day_off', 'DS', null, 935.88),
  ('26540000-0000-4000-8000-0000000f0004', '26540000-0000-4000-8000-0000000e0001', '26540000-0000-4000-8000-0000000d0001', '2026-05-05', 'day_off', 'DS', 60, 8);

select lives_ok($$update public.dtr_entries set hours_worked = 935.88, hours_rendered = null where id = '26540000-0000-4000-8000-0000000f0002'$$,
  'allow: the owner role (every SECURITY DEFINER derive path) may store a derived value above 48');

set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"26540000-0000-4000-8000-0000000000a1","role":"authenticated"}', true);

select throws_ok($$update public.dtr_entries set hours_rendered = 49 where id = '26540000-0000-4000-8000-0000000f0001'$$,
  '23514', 'dtr_entries hours out of range', 'deny: a session cannot write hours_rendered 49 through PostgREST (the app check is bypassable)');
select throws_ok($$update public.dtr_entries set hours_worked = 500 where id = '26540000-0000-4000-8000-0000000f0001'$$,
  '23514', 'dtr_entries hours out of range', 'deny: a session cannot write hours_worked 500 (a 500 h bill)');
select throws_ok($$insert into public.dtr_entries (guard_id, detachment_id, work_date, status, shift, hours_rendered, hours_worked)
  values ('26540000-0000-4000-8000-0000000e0001', '26540000-0000-4000-8000-0000000d0001', '2026-05-03', 'present', 'DS', 100, 100)$$,
  '23514', 'dtr_entries hours out of range', 'deny: a session cannot INSERT a cell with 100 hours');
select lives_ok($$update public.dtr_entries set hours_rendered = 48, hours_worked = 48 where id = '26540000-0000-4000-8000-0000000f0001'$$,
  'allow: a session may write 48 (the top of the correction range)');
select lives_ok($$update public.dtr_entries set confirmed_by = '26540000-0000-4000-8000-0000000000a1', confirmed_at = now() where id = '26540000-0000-4000-8000-0000000f0002'$$,
  'allow: confirming a legacy cell whose hours_worked is 935.88 is not blocked (hours columns untouched)');
select lives_ok($$update public.dtr_entries set hours_rendered = 8, hours_worked = hours_worked where id = '26540000-0000-4000-8000-0000000f0002'$$,
  'allow: correcting hours_rendered on a legacy cell passes while its unchanged 935.88 hours_worked is left alone');
-- R2-B2: dtrEntryHours reads hours_worked when hours_rendered is NULL, so clearing hours_rendered would make the legacy 935.88 count again
select throws_ok($$update public.dtr_entries set hours_rendered = null where id = '26540000-0000-4000-8000-0000000f0002'$$,
  '23514', 'dtr_entries hours out of range', 'deny: a session cannot clear hours_rendered on a cell whose hours_worked is 935.88 (it would count as 935.88 h again)');
select lives_ok($$update public.dtr_entries set hours_rendered = null, hours_worked = 0 where id = '26540000-0000-4000-8000-0000000f0002'$$,
  'allow: editDtrEntry''s non-working path (hours_rendered null with hours_worked 0 in the same update) passes');
-- R3-B1: a day_off cell counts 0 h; a status-only flip to present would make its legacy 935.88 hours_worked count
select throws_ok($$update public.dtr_entries set status = 'present' where id = '26540000-0000-4000-8000-0000000f0003'$$,
  '23514', 'dtr_entries hours out of range', 'deny: a session cannot flip a day_off cell holding hours_worked 935.88 to present with hours_rendered still NULL');
select lives_ok($$update public.dtr_entries set status = 'present', hours_rendered = 8 where id = '26540000-0000-4000-8000-0000000f0003'$$,
  'allow: the same flip passes when an in-range hours_rendered is set in the same update (editDtrEntry''s present path)');
-- R4-B1: dtrEntryHours prefers hours_rendered when set, so a day_off cell the service role left with hours_rendered 60 would count 60 h after a status-only flip
select throws_ok($$update public.dtr_entries set status = 'present' where id = '26540000-0000-4000-8000-0000000f0004'$$,
  '23514', 'dtr_entries hours out of range', 'deny: a session cannot flip a day_off cell holding hours_rendered 60 (hours_worked 8) to present with the hours columns untouched');

reset role;
set local role service_role;
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
select lives_ok($$update public.dtr_entries set hours_worked = 100 where id = '26540000-0000-4000-8000-0000000f0001'$$,
  'allow: the service role is exempt by design (it validates in the app / RPC)');

reset role;
select set_config('request.jwt.claims', '', true);
select * from finish();
rollback;
