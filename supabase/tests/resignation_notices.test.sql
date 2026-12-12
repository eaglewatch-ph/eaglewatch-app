-- Proof for migration 20270112100300_resignation_notices.sql (#2607 PR 2): the in-app resignation reminders. Run by `supabase test db`; everything rolls
-- back, synthetic fixtures only. The run is called as the service role would call it (no session). The two-session proof of overlapping runs is the
-- advisory lock at the top of the function; this file proves a same-transaction double call sends once.
begin;
create extension if not exists pgtap with schema extensions;
select plan(34);

insert into auth.users (id, email, aud, role) values
  ('e6a00000-0000-4000-b000-000000000001', 'pgtap-rn-hr@pgtap.invalid', 'authenticated', 'authenticated'),
  ('e6a00000-0000-4000-b000-000000000002', 'pgtap-rn-sa@pgtap.invalid', 'authenticated', 'authenticated'),
  ('e6a00000-0000-4000-b000-000000000003', 'pgtap-rn-sa2@pgtap.invalid', 'authenticated', 'authenticated'),
  ('e6a00000-0000-4000-b000-000000000004', 'pgtap-rn-super@pgtap.invalid', 'authenticated', 'authenticated'),
  ('e6a00000-0000-4000-b000-000000000005', 'pgtap-rn-guard@pgtap.invalid', 'authenticated', 'authenticated'),
  ('e6a00000-0000-4000-b000-000000000006', 'pgtap-rn-other@pgtap.invalid', 'authenticated', 'authenticated');
update public.profiles set roles = array['admin'], admin_classifications = array['hr'], status = 'active', full_name = 'RN HR' where id = 'e6a00000-0000-4000-b000-000000000001';
update public.profiles set roles = array['sa'], status = 'active', full_name = 'RN SA' where id = 'e6a00000-0000-4000-b000-000000000002';
update public.profiles set roles = array['sa'], status = 'active', full_name = 'RN SA2' where id = 'e6a00000-0000-4000-b000-000000000003';
update public.profiles set roles = array['admin', 'super_admin'], status = 'active', full_name = 'RN SUPER' where id = 'e6a00000-0000-4000-b000-000000000004';
update public.profiles set roles = array['guard'], status = 'active', full_name = 'RN GUARD' where id = 'e6a00000-0000-4000-b000-000000000005';
update public.profiles set roles = array['admin'], admin_classifications = array['deployment'], status = 'active', full_name = 'RN OTHER ADMIN' where id = 'e6a00000-0000-4000-b000-000000000006';

insert into public.clients (id, name) values ('e6a00000-0000-4000-8000-0000000000d1', 'pgTAP RN Client');
insert into public.detachments (id, name, area, city, client_id, start_date) values
  ('e6a00000-0000-4000-8000-000000000001', 'pgTAP RN D1', 'NCR', 'Pgtap City', 'e6a00000-0000-4000-8000-0000000000d1', '2025-01-01'),
  ('e6a00000-0000-4000-8000-000000000002', 'pgTAP RN D2', 'NCR', 'Pgtap City', 'e6a00000-0000-4000-8000-0000000000d1', '2025-01-01');

create function pg_temp.uid(n int) returns uuid language sql immutable as $$ select ('e6a00000-0000-4000-b000-' || lpad(n::text, 12, '0'))::uuid $$;
create function pg_temp.eid(n int) returns uuid language sql immutable as $$ select ('e6a00000-0000-4000-9000-' || lpad(n::text, 12, '0'))::uuid $$;
create function pg_temp.lt() returns uuid language sql stable as $$ select id from public.document_types where key = 'resignation_letter' $$;
create function pg_temp.today() returns date language sql as $$ select (now() at time zone 'Asia/Manila')::date $$;

-- guards 1..6 at D1 (6 = the SA's own account? no: employee 7 is the SA at D1 and 8 the SA of D2); guard 1 has its own login (uid 5)
insert into public.employees (id, employee_type, status, detachment_id, first_name, last_name, user_id)
select pg_temp.eid(n), 'guard', 'on_duty', case when n = 8 then 'e6a00000-0000-4000-8000-000000000002'::uuid else 'e6a00000-0000-4000-8000-000000000001'::uuid end, 'pgtap', 'rn-' || n,
       case n when 1 then pg_temp.uid(5) when 7 then pg_temp.uid(2) when 8 then pg_temp.uid(3) end
  from generate_series(1, 10) n;
insert into public.detachment_supervisors (detachment_id, employee_id) values
  ('e6a00000-0000-4000-8000-000000000001', pg_temp.eid(7)), ('e6a00000-0000-4000-8000-000000000002', pg_temp.eid(8));

-- letters straight into the register with the catalog guard paused (the filing trigger is the real one)
create function pg_temp.activate() returns void language plpgsql as $$
begin
  alter table public.document_types disable trigger document_types_resignation_guard;
  update public.document_types set is_active = true where key = 'resignation_letter';
  alter table public.document_types enable trigger document_types_resignation_guard;
end $$;
create function pg_temp.letter(emp int, day date) returns void language sql as $$
  insert into public.employee_document_records (employee_id, document_type_id, expiry_date) values (pg_temp.eid(emp), pg_temp.lt(), day) $$;
create function pg_temp.sent(emp int) returns bigint language sql as $$
  select count(*) from public.notifications where related_guard_id = pg_temp.eid(emp) and kind in ('resignation_last_day_sa', 'resignation_last_day_hr') $$;
create function pg_temp.tier_rows(emp int) returns text language sql as $$
  select coalesce(string_agg((payload->>'tier') || ':' || right(kind, 2), ',' order by (payload->>'tier')::int desc, kind), '') from public.notifications
   where related_guard_id = pg_temp.eid(emp) and kind in ('resignation_last_day_sa', 'resignation_last_day_hr') $$;

-- ---- gate and grants ------------------------------------------------------------------------------------------------------------
select lives_ok($$ do $d$ begin update public.document_types set is_active = false where key = 'resignation_letter'; update public.document_types set is_active = true where key = 'resignation_letter'; end $d$ $$,
  'N0a. activation is allowed: both runs exist after migration D');
select ok(not has_function_privilege('anon', 'public.resignation_notice_run(date)', 'EXECUTE') and not has_function_privilege('authenticated', 'public.resignation_notice_run(date)', 'EXECUTE')
      and not has_function_privilege('anon', 'public.resignation_hr_users()', 'EXECUTE') and not has_function_privilege('authenticated', 'public.resignation_hr_users()', 'EXECUTE')
      and has_function_privilege('service_role', 'public.resignation_notice_run(date)', 'EXECUTE') and has_function_privilege('service_role', 'public.resignation_hr_users()', 'EXECUTE'),
  'N7a. the run and the HR resolver: service_role only (DENY anon / authenticated, ALLOW service_role)');
select ok(not has_function_privilege('anon', 'public.resignation_overdue_movement_run(date)', 'EXECUTE') and not has_function_privilege('authenticated', 'public.resignation_overdue_movement_run(date)', 'EXECUTE')
      and has_function_privilege('service_role', 'public.resignation_overdue_movement_run(date)', 'EXECUTE'),
  'N7c. migration D''s public filing run: service_role only (DENY anon / authenticated, ALLOW service_role)');
select ok(not has_table_privilege('anon', 'public.resignation_notice_log', 'SELECT') and not has_table_privilege('authenticated', 'public.resignation_notice_log', 'SELECT')
      and not has_table_privilege('service_role', 'public.resignation_notice_log', 'SELECT'), 'N7b. the log is readable by nobody (only the DEFINER run touches it)');
select ok(exists (select 1 from public.resignation_hr_users() h where h.user_id = pg_temp.uid(1)) and not exists (select 1 from public.resignation_hr_users() h where h.user_id in (pg_temp.uid(4), pg_temp.uid(6))),
  'N3a. the HR audience holds the HR admin and neither the super admin nor an admin of another classification');

-- R1-B1: a classification outlives a demotion; the admin-tier role is what makes it HR (manager branch too)
update public.profiles set roles = array['guard'], manager_classifications = array['hr'] where id = pg_temp.uid(6);
select ok(not exists (select 1 from public.resignation_hr_users() h where h.user_id = pg_temp.uid(6)), 'N3d. an account demoted to guard that keeps HR in its manager classifications is not an HR recipient');
update public.profiles set roles = array['admin'], manager_classifications = '{}' where id = pg_temp.uid(6);

-- ---- N6: a type that is off sends nothing ----------------------------------------------------------------------------------------
-- migration D has switched the type on; switch it off again for this block
update public.document_types set is_active = false where key = 'resignation_letter';
select is(public.resignation_notice_run(pg_temp.today()), '{"sent":0,"skipped":0,"failed":0,"no_hr":0,"disabled":0}'::jsonb, 'N6a. the type is inactive: the run does nothing');
select pg_temp.activate();

-- ---- N1 / N2: tiers and once-only ------------------------------------------------------------------------------------------------
select pg_temp.letter(2, pg_temp.today() + 10);      -- filed at d = 10: only the 14 tier
select pg_temp.letter(3, pg_temp.today() - 40);      -- filed at d = -40: only the overdue alert
select pg_temp.letter(4, pg_temp.today() + 31);      -- d = 31: nothing yet
select pg_temp.letter(5, pg_temp.today() + 7);       -- d = 7 boundary
select pg_temp.letter(1, pg_temp.today() + 20);      -- the guard with his own login: never notified himself
select public.resignation_notice_run(pg_temp.today());
select is(pg_temp.tier_rows(2), '14:hr,14:sa', 'N2a. filed at d=10: only tier 14, to the site SA and to HR');
select is(pg_temp.tier_rows(3), '-1:hr,-1:sa', 'N2b. filed at d=-40: only the overdue alert');
select is(pg_temp.sent(4), 0::bigint, 'N1a. d=31 sends nothing');
select is(pg_temp.tier_rows(5), '7:hr,7:sa', 'N1b. d=7 sends tier 7 (not 14)');
select is((public.resignation_notice_run(pg_temp.today())->>'sent')::int, 0, 'N2c. the same day again sends nothing (also a same-transaction double call: one row per recipient and tier)');
select is((select count(*) from public.resignation_notice_log where filing_id = (select filing_id from public.employee_document_records where employee_id = pg_temp.eid(2))), 2::bigint, 'N5a. exactly one log row per recipient');
select is((public.resignation_notice_run(pg_temp.today() + 5)->>'sent')::int, 4, 'N1c. five days later: guard 2 crosses tier 7 and guard 4 (d=26) crosses 30, each to two recipients');
update public.employee_document_records set expiry_date = pg_temp.today() - 30 where employee_id = pg_temp.eid(3);
select public.resignation_notice_run(pg_temp.today());
select is(pg_temp.sent(3), 2::bigint, 'N2d. a past -> other-past correction never repeats the overdue alert');
update public.employee_document_records set expiry_date = pg_temp.today() + 3 where employee_id = pg_temp.eid(3);
select public.resignation_notice_run(pg_temp.today());
select is(pg_temp.sent(3), 4::bigint, 'N2e. overdue, then corrected to a future day inside the cadence: the new generation sends tier 7 to both');
select public.resignation_notice_run(pg_temp.today() + 10);
select is(pg_temp.sent(3), 6::bigint, 'N2f. that corrected day passes unmarked: exactly one more overdue alert (ruling e), to both');
select public.resignation_notice_run(pg_temp.today() + 11);
select is(pg_temp.sent(3), 6::bigint, 'N2g. ... and never daily repeats');

-- ---- N3 / N4: audience ------------------------------------------------------------------------------------------------------------
select is((select count(*) from public.notifications where kind like 'resignation_last_day_%' and recipient_id in (pg_temp.uid(3), pg_temp.uid(4), pg_temp.uid(5), pg_temp.uid(6))), 0::bigint,
  'N3b. another site''s SA, a super admin without HR class, the resigning guard''s own account and an unrelated admin get nothing');
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"' || pg_temp.uid(6) || '","role":"authenticated"}', true);
select is((select count(*) from public.notifications where kind like 'resignation_last_day_%'), 0::bigint, 'N3c. an unrelated admin reading notifications as authenticated sees 0 resignation rows (recipient-only RLS)');
reset role;
delete from public.detachment_supervisors where employee_id = pg_temp.eid(7);
update public.profiles set admin_classifications = '{}' where id = pg_temp.uid(1);
select pg_temp.letter(6, pg_temp.today() + 20);
select public.resignation_notice_run(pg_temp.today());
select is(pg_temp.sent(6), 0::bigint, 'N4a. SA removed and HR classification removed before the run: nobody left, nobody notified (no stale routing)');
update public.profiles set admin_classifications = array['hr'] where id = pg_temp.uid(1);
select public.resignation_notice_run(pg_temp.today());
select is(pg_temp.tier_rows(6), '30:hr', 'N4b. no SA at the site: HR only');
select is((select payload->>'no_sa' from public.notifications where related_guard_id = pg_temp.eid(6) and kind = 'resignation_last_day_hr'), 'true', 'N4c. ... and the notice says there is no SA');

-- ---- the paper line in the payload: promise / collected come from the hard-copy projection -------------------------------------------------------
insert into public.detachment_supervisors (detachment_id, employee_id) values ('e6a00000-0000-4000-8000-000000000001', pg_temp.eid(7));
select pg_temp.letter(9, pg_temp.today() + 20);
select pg_temp.letter(10, pg_temp.today() + 20);
select public.doc201_record_hard_copy_promise(pg_temp.eid(9), 'resignation_letter', 'will_submit', pg_temp.today() + 3, 'supervisor', null, pg_temp.uid(2),
  (select generation from public.employee_document_records where employee_id = pg_temp.eid(9)), null, pg_temp.uid(1), pg_temp.today());
select public.doc201_record_hard_copy_promise(pg_temp.eid(10), 'resignation_letter', 'collected', pg_temp.today() + 3, 'supervisor', null, pg_temp.uid(2),
  (select generation from public.employee_document_records where employee_id = pg_temp.eid(10)), null, pg_temp.uid(1), pg_temp.today());
select public.resignation_notice_run(pg_temp.today());
select is((select payload->>'paper' from public.notifications where related_guard_id = pg_temp.eid(6) and kind = 'resignation_last_day_hr'), 'not_with_hr', 'P1. no receipt, no promise: the paper is not with HR');
select is((select payload->>'paper' from public.notifications where related_guard_id = pg_temp.eid(9) and kind = 'resignation_last_day_hr'), 'to_bring', 'P2. the guard promised to bring the original: "guard to bring"');
select is((select payload->>'paper' || '/' || coalesce(payload->>'paper_by', '') from public.notifications where related_guard_id = pg_temp.eid(10) and kind = 'resignation_last_day_hr'), 'collected/RN SA',
  'P3. a supervisor collected the original: "collected by <supervisor>"');

-- ---- N8 (20270114100500): the overdue alert names the waiting Resignation movement; tier -1 only ----------------------------------------------------
insert into public.employees (id, employee_type, status, detachment_id, first_name, last_name)
select pg_temp.eid(n), 'guard', 'on_duty', 'e6a00000-0000-4000-8000-000000000001', 'pgtap', 'rn-' || n from generate_series(11, 17) n;
create function pg_temp.sys() returns uuid language sql immutable as $$ select '00000000-0000-0000-0000-0000000005a5'::uuid $$;
-- a Resignation movement for guard emp in status st; run = true: the nightly run's row (logged for the letter's CURRENT key), else a person's
create function pg_temp.mv(emp int, st text, run boolean) returns uuid language plpgsql as $$
declare v_id uuid; r public.employee_document_records;
begin
  insert into public.guard_movement_reports (guard_id, detachment_id, movement_type, effective_date, review_status, applied_to_status, submitted_by)
  values (pg_temp.eid(emp), 'e6a00000-0000-4000-8000-000000000001', 'resigned', pg_temp.today() - 1, st, st = 'acknowledged', case when run then pg_temp.sys() else pg_temp.uid(1) end)
  returning id into v_id;
  if run then
    select * into r from public.employee_document_records where employee_id = pg_temp.eid(emp) and document_type_id = pg_temp.lt();
    insert into public.resignation_overdue_movement_log (filing_id, overdue_cycle, last_day, document_record_id, employee_id, outcome, movement_id)
    values (r.filing_id, r.overdue_cycle, r.expiry_date, r.id, pg_temp.eid(emp), 'filed', v_id);
  end if;
  return v_id;
end $$;
create temp table t_n8 (k text primary key, id uuid);
select pg_temp.letter(n, pg_temp.today() - 3) from unnest(array[11, 12, 13, 14, 15, 16]) n;
select pg_temp.letter(17, pg_temp.today() + 3);
insert into t_n8 values ('run_open', pg_temp.mv(11, 'pending', true));
insert into t_n8 values ('run_old', pg_temp.mv(12, 'pending', true));
update public.employee_document_records set expiry_date = pg_temp.today() - 5 where employee_id = pg_temp.eid(12);   -- a correction between the two runs
insert into t_n8 values ('person_one', pg_temp.mv(13, 'pending', false));
insert into t_n8 values ('person_a', pg_temp.mv(14, 'pending', false));
insert into t_n8 values ('person_b', pg_temp.mv(14, 'needs_review', false));
select pg_temp.mv(15, 'acknowledged', true);
select pg_temp.mv(16, 'cancelled', true);
select pg_temp.mv(17, 'pending', false);
select public.resignation_notice_run(pg_temp.today());
create function pg_temp.mvkey(emp int, kind text) returns text language sql as $$
  select payload->>'movement_id' from public.notifications where related_guard_id = pg_temp.eid(emp) and notifications.kind = mvkey.kind $$;
select is(pg_temp.mvkey(11, 'resignation_last_day_hr'), (select id::text from t_n8 where k = 'run_open'), 'N8a. overdue alert, an open run row logged for THIS key: HR''s notice names it');
select is(pg_temp.mvkey(11, 'resignation_last_day_sa'), (select id::text from t_n8 where k = 'run_open'), 'N8b. ... and the supervisor''s notice too');
select ok(pg_temp.sent(12) = 2 and pg_temp.mvkey(12, 'resignation_last_day_hr') is null,
  'N8c. a correction between the runs (the open row was filed for the OLD last day, the letter says another day): the alert does not name the old row (a link to a movement for another date)');
select is(pg_temp.mvkey(13, 'resignation_last_day_hr'), (select id::text from t_n8 where k = 'person_one'), 'N8d. no run row and exactly one waiting Resignation filed by a person: named');
select ok(pg_temp.sent(14) = 2 and pg_temp.mvkey(14, 'resignation_last_day_hr') is null, 'N8e. two waiting Resignations of people (pending + needs_review): no key (no single row to name)');
select ok(pg_temp.sent(15) = 2 and pg_temp.mvkey(15, 'resignation_last_day_hr') is null and pg_temp.sent(16) = 2 and pg_temp.mvkey(16, 'resignation_last_day_hr') is null,
  'N8f. an acknowledged and a cancelled run row: nothing is waiting, no key');
select ok(pg_temp.sent(17) = 2 and pg_temp.mvkey(17, 'resignation_last_day_hr') is null and pg_temp.mvkey(17, 'resignation_last_day_sa') is null,
  'N8g. a tier-7 notice never carries the key, even with a person''s Resignation waiting');

-- ---- N6 b: a disabled kind is skipped and counted, the other kind still goes ----------------------------------------------------------
update public.notification_registry set enabled = false where source = 'personal' and key = 'resignation_last_day_hr';
update public.employee_document_records set expiry_date = pg_temp.today() + 6 where employee_id = pg_temp.eid(4);
select is((public.resignation_notice_run(pg_temp.today())->>'disabled')::int, 1, 'N6b. a kind switched off in the registry is skipped and counted (the other kind is still sent)');

select * from finish();
rollback;
