-- Proof for migrations 20270114100200 / 20270114100300 (#2607 PR 3b): who may act on, and who hears about, a Resignation movement the nightly run
-- files (block P), then the nightly run itself (block O, added with that migration). Run by `supabase test db`; everything rolls back, synthetic
-- fixtures only. The run is called as the service role would call it (no session).
begin;
create extension if not exists pgtap with schema extensions;
select plan(85);

-- ---- block P: the case table the TS helper canActOnAutoFiledResignation runs too (lib/admin-rbac/__tests__/discipline-editor.test.ts) -----------
insert into auth.users (id, email, aud, role)
select ('e7a00000-0000-4000-b000-' || lpad(n::text, 12, '0'))::uuid, 'pgtap-rm-' || n || '@pgtap.invalid', 'authenticated', 'authenticated'
  from generate_series(1, 11) n;
create function pg_temp.uid(n int) returns uuid language sql immutable as $$ select ('e7a00000-0000-4000-b000-' || lpad(n::text, 12, '0'))::uuid $$;
create function pg_temp.person(n int, r text[], c text[], s text default 'active') returns void language sql as $$
  update public.profiles set roles = r, admin_classifications = c, manager_classifications = '{}', status = s, full_name = 'RM ' || n where id = pg_temp.uid(n) $$;

select pg_temp.person(1, array['admin', 'super_admin'], '{}');
select pg_temp.person(2, array['admin', 'department_manager'], '{}');
select pg_temp.person(3, array['admin'], array['discipline']);
select pg_temp.person(4, array['admin'], array['deployment']);
select pg_temp.person(5, array['admin'], array['hr', 'deployment']);
select pg_temp.person(6, array['admin'], array['hr']);
select pg_temp.person(7, array['admin'], array['medical']);
select pg_temp.person(8, array['admin'], '{}');
select pg_temp.person(9, array['admin'], array['deployment'], 'inactive');
select pg_temp.person(10, array['admin'], array['deployment']);   -- restricted on Deployment below
select pg_temp.person(11, array['admin'], array['discipline']);   -- restricted on Deployment below (decision 11)
-- the restriction rows below are keyed by classification: the `deployment` class is write-restricted on Deployment for a moment (persons 4 and 10
-- hold only that class), then the `discipline` class (person 11); each is lifted again right after.
create function pg_temp.ok(n int) returns boolean language sql as $$ select public.resignation_sweep_actor_ok(pg_temp.uid(n)) $$;

select ok(pg_temp.ok(1), 'P1 ALLOW: a super admin (a super admin who cannot act would strand the row)');
select ok(pg_temp.ok(2), 'P2 ALLOW: a department manager');
select ok(pg_temp.ok(3), 'P3 ALLOW: an admin with the discipline classification');
select ok(pg_temp.ok(4), 'P4 ALLOW: an admin with the deployment classification');
select ok(pg_temp.ok(5), 'P5 ALLOW: an admin with hr AND deployment (the deployment class is enough)');
select ok(not pg_temp.ok(6), 'P6 DENY: an HR-only admin (HR acknowledging an auto-filed Resignation)');
select ok(not pg_temp.ok(7), 'P7 DENY: a medical-only admin');
select ok(not pg_temp.ok(8), 'P8 DENY: an admin with no classification');
select ok(not pg_temp.ok(9), 'P9 DENY: an inactive admin with the deployment classification');
select ok(not public.resignation_sweep_actor_ok(null) and not public.resignation_sweep_actor_ok('e7a00000-0000-4000-b000-0000000000ff'),
  'P9b DENY: a NULL uid and an unknown uid');

insert into public.admin_section_restrictions (classification, section_key, restricted_action) values ('deployment', 'deployment', 'write');
select ok(not pg_temp.ok(10), 'P10 DENY: a deployment admin whose only classification is write-restricted on Deployment (the DB, the TS rule and the action gate agree)');
select ok(pg_temp.ok(5), 'P10b ALLOW: hr + deployment stays allowed while deployment is restricted (the hr class is not, so any allowing classification wins)');
delete from public.admin_section_restrictions where classification = 'deployment' and section_key = 'deployment' and restricted_action = 'write';
insert into public.admin_section_restrictions (classification, section_key, restricted_action) values ('discipline', 'deployment', 'write');
select ok(not pg_temp.ok(11), 'P11 DENY: a discipline admin restricted from editing Deployment (decision 11: they cannot open Guard Movement either)');
select ok(public.resignation_section_edit_ok(array['discipline', 'deployment'], 'deployment') and not public.resignation_section_edit_ok(array['discipline'], 'deployment')
      and not public.resignation_section_edit_ok('{}', 'deployment'),
  'P11b the section rule: any allowing classification wins; a restricted lone classification and no classification do not');

-- ---- audience ------------------------------------------------------------------------------------------------------------------------------
select ok((select count(*) from public.resignation_movement_staff_users() u where u.user_id in (pg_temp.uid(4), pg_temp.uid(5))) = 2
      and not exists (select 1 from public.resignation_movement_staff_users() u where u.user_id = pg_temp.uid(11)),
  'A1 the audience holds deployment staff (also hr + deployment) and not the discipline admin who cannot open Guard Movement');
delete from public.admin_section_restrictions where classification = 'discipline' and section_key = 'deployment' and restricted_action = 'write';
select ok(exists (select 1 from public.resignation_movement_staff_users() u where u.user_id = pg_temp.uid(3)),
  'A2 the audience holds a discipline admin (once nothing restricts them)');
-- R1-B4: write stays on, READ is switched off for the deployment class: the Deployment layout would bounce the notice link
insert into public.admin_section_restrictions (classification, section_key, restricted_action) values ('deployment', 'deployment', 'read');
select ok(not exists (select 1 from public.resignation_movement_staff_users() u where u.user_id in (pg_temp.uid(4), pg_temp.uid(10)))
      and pg_temp.ok(4),
  'A2b DENY: a deployment admin who may edit but is read-restricted on Deployment is not told (the link would redirect), though they may still act');
select ok((select count(*) from public.resignation_movement_staff_users() u where u.user_id in (pg_temp.uid(3), pg_temp.uid(5))) = 2,
  'A2c ALLOW: the discipline admin and the hr + deployment admin (an unrestricted class can open the page) are still told');
delete from public.admin_section_restrictions where classification = 'deployment' and section_key = 'deployment' and restricted_action = 'read';
select ok(not exists (select 1 from public.resignation_movement_staff_users() u
                       where u.user_id in (pg_temp.uid(1), pg_temp.uid(2), pg_temp.uid(6), pg_temp.uid(7), pg_temp.uid(8), pg_temp.uid(9))),
  'A3 the audience excludes the super admin, a department manager without those classes, HR-only, medical, unclassified and inactive accounts');

-- ---- grants: DENY anon / authenticated, ALLOW service_role -------------------------------------------------------------------------------------
select ok(not has_function_privilege('anon', 'public.resignation_sweep_actor_ok(uuid)', 'EXECUTE') and not has_function_privilege('authenticated', 'public.resignation_sweep_actor_ok(uuid)', 'EXECUTE')
      and has_function_privilege('service_role', 'public.resignation_sweep_actor_ok(uuid)', 'EXECUTE'),
  'G1 the actor rule is service_role only (a client could otherwise probe who holds which class)');
select ok(not has_function_privilege('anon', 'public.resignation_section_edit_ok(text[], text)', 'EXECUTE') and not has_function_privilege('authenticated', 'public.resignation_section_edit_ok(text[], text)', 'EXECUTE')
      and has_function_privilege('service_role', 'public.resignation_section_edit_ok(text[], text)', 'EXECUTE'),
  'G2 the section rule is service_role only');
select ok(not has_function_privilege('anon', 'public.resignation_movement_staff_users()', 'EXECUTE') and not has_function_privilege('authenticated', 'public.resignation_movement_staff_users()', 'EXECUTE')
      and has_function_privilege('service_role', 'public.resignation_movement_staff_users()', 'EXECUTE'),
  'G3 the audience resolver is service_role only');
select ok((select p.prosecdef from pg_proc p where p.oid = 'public.resignation_sweep_actor_ok(uuid)'::regprocedure)
      and (select p.proconfig @> array['search_path=public'] from pg_proc p where p.oid = 'public.resignation_sweep_actor_ok(uuid)'::regprocedure),
  'G4 the actor rule is a definer with a pinned search_path');

-- ======================================================================================================================================
-- block O: the nightly run (20270114100300). Called as the owner would (the public wrapper that unlocks activation is a later file).
-- Each scenario resets the fixture guards first, so one run's counters belong to that scenario only.
-- ======================================================================================================================================
insert into auth.users (id, email, aud, role)
select ('e7a00000-0000-4000-b000-' || lpad(n::text, 12, '0'))::uuid, 'pgtap-rm-' || n || '@pgtap.invalid', 'authenticated', 'authenticated'
  from generate_series(21, 25) n;
select pg_temp.person(21, array['admin'], array['discipline']);        -- discipline staff
select pg_temp.person(22, array['admin'], array['deployment']);        -- deployment staff
select pg_temp.person(23, array['admin'], array['hr']);                -- HR: never told, never acts
select pg_temp.person(24, array['admin', 'super_admin'], '{}');        -- super admin: may act, not told
select pg_temp.person(25, array['admin'], array['deployment']);        -- deployment staff who is also guard 1's own account

insert into public.clients (id, name) values ('e7a00000-0000-4000-8000-0000000000d1', 'pgTAP RM Client');
insert into public.detachments (id, name, area, city, client_id, start_date) values
  ('e7a00000-0000-4000-8000-000000000001', 'pgTAP RM D1', 'NCR', 'Pgtap City', 'e7a00000-0000-4000-8000-0000000000d1', '2025-01-01'),
  ('e7a00000-0000-4000-8000-000000000002', 'pgTAP RM D2', 'NCR', 'Pgtap City', 'e7a00000-0000-4000-8000-0000000000d1', '2025-01-01');
create function pg_temp.eid(n int) returns uuid language sql immutable as $$ select ('e7a00000-0000-4000-9000-' || lpad(n::text, 12, '0'))::uuid $$;
create function pg_temp.sys() returns uuid language sql immutable as $$ select '00000000-0000-0000-0000-0000000005a5'::uuid $$;
create function pg_temp.d1() returns uuid language sql immutable as $$ select 'e7a00000-0000-4000-8000-000000000001'::uuid $$;
create function pg_temp.lt() returns uuid language sql stable as $$ select id from public.document_types where key = 'resignation_letter' $$;
create function pg_temp.today() returns date language sql as $$ select (now() at time zone 'Asia/Manila')::date $$;

-- guards 1..20 at D1 (11 and 12 have no site); guard 1 is the account of uid 25
insert into public.employees (id, employee_type, status, detachment_id, first_name, last_name, user_id)
select pg_temp.eid(n), 'guard', 'on_duty', case when n in (11, 12) then null else pg_temp.d1() end, 'pgtap', 'rm-' || n, case n when 1 then pg_temp.uid(25) end
  from generate_series(1, 20) n;

create function pg_temp.activate() returns void language plpgsql as $$
begin
  alter table public.document_types disable trigger document_types_resignation_guard;
  update public.document_types set is_active = true where key = 'resignation_letter';
  alter table public.document_types enable trigger document_types_resignation_guard;
end $$;
create function pg_temp.deactivate() returns void language plpgsql as $$
begin
  alter table public.document_types disable trigger document_types_resignation_guard;
  update public.document_types set is_active = false where key = 'resignation_letter';
  alter table public.document_types enable trigger document_types_resignation_guard;
end $$;
create function pg_temp.letter(emp int, day date) returns void language sql as $$
  insert into public.employee_document_records (employee_id, document_type_id, expiry_date) values (pg_temp.eid(emp), pg_temp.lt(), day) $$;
create function pg_temp.correct(emp int, day date) returns void language sql as $$
  update public.employee_document_records set expiry_date = day where employee_id = pg_temp.eid(emp) and document_type_id = pg_temp.lt() $$;
create function pg_temp.reset() returns void language plpgsql as $$
begin
  delete from public.notifications where kind = 'resignation_movement_filed';
  delete from public.resignation_movement_notice_log;
  delete from public.resignation_overdue_movement_log;
  delete from public.guard_movement_reports where guard_id in (select pg_temp.eid(n) from generate_series(1, 20) n);
  delete from public.employee_document_records where document_type_id = pg_temp.lt() and employee_id in (select pg_temp.eid(n) from generate_series(1, 20) n);
end $$;
create function pg_temp.run(plus int default 0) returns jsonb language sql as $$ select public._resignation_overdue_movement_impl(pg_temp.today() + plus) $$;
create function pg_temp.zeros() returns jsonb language sql as $$
  select '{"filed":0,"withdrawn":0,"cancelled":0,"skipped":0,"failed":0,"no_site":0,"open_exit":0,"notices_skipped":0,"notice_failed":0}'::jsonb $$;
-- the run's rows for a guard (any status), the newest first
create function pg_temp.runrows(emp int) returns setof public.guard_movement_reports language sql as $$
  select * from public.guard_movement_reports where guard_id = pg_temp.eid(emp) and submitted_by = pg_temp.sys() order by created_at desc, id $$;
create function pg_temp.staff_n(emp int) returns bigint language sql as $$
  select count(*) from public.resignation_movement_staff_users() s where s.user_id <> all (public.doc201_licence_accounts(pg_temp.eid(emp))) $$;
create function pg_temp.notices(emp int, st text) returns bigint language sql as $$
  select count(*) from public.notifications where related_guard_id = pg_temp.eid(emp) and kind = 'resignation_movement_filed' and payload->>'state' = st $$;
create function pg_temp.person_row(emp int, typ text, st text, applied boolean) returns uuid language sql as $$
  insert into public.guard_movement_reports (guard_id, detachment_id, movement_type, effective_date, review_status, applied_to_status, submitted_by)
  values (pg_temp.eid(emp), pg_temp.d1(), typ, pg_temp.today() - 1, st, applied, pg_temp.uid(21)) returning id $$;

create temp table t_ids (k text primary key, id uuid);
select pg_temp.activate();

-- O14 grants: the impl and the dedupe are internal (nobody), the person-waiting predicate is service_role only; the logs are unreachable
select ok(not has_function_privilege('anon', 'public._resignation_overdue_movement_impl(date)', 'EXECUTE') and not has_function_privilege('authenticated', 'public._resignation_overdue_movement_impl(date)', 'EXECUTE')
      and not has_function_privilege('service_role', 'public._resignation_overdue_movement_impl(date)', 'EXECUTE')
      and not has_function_privilege('anon', 'public.resignation_person_waiting(uuid)', 'EXECUTE') and not has_function_privilege('authenticated', 'public.resignation_person_waiting(uuid)', 'EXECUTE')
      and has_function_privilege('service_role', 'public.resignation_person_waiting(uuid)', 'EXECUTE'),
  'O14a DENY anon / authenticated / service_role on the impl, DENY anon / authenticated and ALLOW service_role on the predicate (an exposed definer)');
select ok((select bool_and(c.relrowsecurity) from pg_class c where c.oid in ('public.resignation_overdue_movement_log'::regclass, 'public.resignation_movement_notice_log'::regclass))
      and not has_table_privilege('anon', 'public.resignation_overdue_movement_log', 'SELECT') and not has_table_privilege('authenticated', 'public.resignation_overdue_movement_log', 'SELECT')
      and not has_table_privilege('service_role', 'public.resignation_overdue_movement_log', 'SELECT')
      and not has_table_privilege('authenticated', 'public.resignation_movement_notice_log', 'SELECT') and not has_table_privilege('service_role', 'public.resignation_movement_notice_log', 'SELECT'),
  'O14b both logs: RLS on, no grants to any API role');

-- O0 the predicate: a pending admin-filed resigned row => true; an acknowledged one, a flagged one and a run row => false
select pg_temp.reset();
select is(public.resignation_person_waiting(pg_temp.eid(3)), false, 'O0a no row at all: not waiting');
select pg_temp.person_row(3, 'resigned', 'acknowledged', true);
select pg_temp.person_row(3, 'resigned', 'flagged', true);
select is(public.resignation_person_waiting(pg_temp.eid(3)), false, 'O0b an acknowledged and a flagged Resignation from an earlier employment are not "waiting" (the new row must not be withdrawn nightly)');
select pg_temp.person_row(3, 'resigned', 'pending', false);
select is(public.resignation_person_waiting(pg_temp.eid(3)), true, 'O0c a pending admin-filed Resignation is waiting');
select pg_temp.reset();
select pg_temp.letter(3, pg_temp.today() - 1);
select pg_temp.run();
select is(public.resignation_person_waiting(pg_temp.eid(3)), false, 'O0d the run''s own pending row is not a person''s (a run row counted as a person''s Resignation)');

-- O1 a live letter, last day yesterday: ONE pending Resignation, nothing applied, the right audience
select pg_temp.reset();
select pg_temp.letter(1, pg_temp.today() - 1);
select is(pg_temp.run(), pg_temp.zeros() || jsonb_build_object('filed', 1), 'O1a the run files exactly one (no filing / more than one)');
select ok((select count(*) = 1 and bool_and(movement_type = 'resigned' and review_status = 'pending' and applied_to_status = false and submitted_by = pg_temp.sys()
          and effective_date = pg_temp.today() - 1 and detachment_id = pg_temp.d1() and desirable is null and exit_sub_reason is null and notes like 'Auto-filed: last working day passed (%'
          and withdrawn_at is null and cancelled_at is null) from pg_temp.runrows(1)),
  'O1b the row is pending, unapplied, filed by the system on the last day at the guard''s site, desirable and sub-reason left to staff, with the notes prefix');
select is((select status from public.employees where id = pg_temp.eid(1)), 'on_duty', 'O1c the guard''s status is untouched (never auto-applied)');
select is((select count(*) from public.resignation_overdue_movement_log where employee_id = pg_temp.eid(1) and outcome = 'filed'), 1::bigint, 'O1d one log row "filed"');
select ok(pg_temp.notices(1, 'filed') = pg_temp.staff_n(1)
      and exists (select 1 from public.notifications where recipient_id = pg_temp.uid(21) and related_guard_id = pg_temp.eid(1) and (payload->>'movement_id')::uuid = (select id from pg_temp.runrows(1)))
      and exists (select 1 from public.notifications where recipient_id = pg_temp.uid(22) and related_guard_id = pg_temp.eid(1))
      and not exists (select 1 from public.notifications where kind = 'resignation_movement_filed' and recipient_id in (pg_temp.uid(23), pg_temp.uid(24), pg_temp.uid(25))),
  'O1e Discipline and Deployment staff are told once each, naming the movement; HR, the super admin and the guard''s own account are not');

-- O2 on or before the last day: nothing
select pg_temp.reset();
select pg_temp.letter(1, pg_temp.today());
select is(pg_temp.run(), pg_temp.zeros(), 'O2a last day = today: nothing is filed (filing on the last day itself)');
select pg_temp.correct(1, pg_temp.today() + 3);
select is(pg_temp.run(), pg_temp.zeros(), 'O2b last day in the future: nothing');

-- O3 nightly duplicates
select pg_temp.reset();
select pg_temp.letter(1, pg_temp.today() - 1);
select pg_temp.run();
select is(pg_temp.run(), pg_temp.zeros(), 'O3a the same night again: nothing new, nothing counted');
select pg_temp.run(1);
select ok((select count(*) from pg_temp.runrows(1)) = 1 and pg_temp.notices(1, 'filed') = pg_temp.staff_n(1), 'O3b the next night too: still one row and one set of notices (nightly duplicates)');

-- O4 an open person's Resignation blocks; history does not
select pg_temp.reset();
select pg_temp.letter(4, pg_temp.today() - 1);
select pg_temp.person_row(4, 'resigned', 'pending', false);
select is(pg_temp.run(), pg_temp.zeros() || jsonb_build_object('open_exit', 1), 'O4a an open person''s Resignation: nothing filed, open_exit 1 (two waiting rows)');
select pg_temp.reset();
-- guard 5: left once (acknowledged Resignation), was rehired, and now has a new overdue letter
select pg_temp.person_row(5, 'resigned', 'acknowledged', true);
update public.employees set status = 'resigned' where id = pg_temp.eid(5);
update public.employees set status = 'on_duty' where id = pg_temp.eid(5);
update public.employees set detachment_id = pg_temp.d1() where id = pg_temp.eid(5);   -- the exit cleared the site; the rehire assigns one
select pg_temp.letter(5, pg_temp.today() - 1);
select is(pg_temp.run(), pg_temp.zeros() || jsonb_build_object('filed', 1), 'O4b an acknowledged Resignation from an earlier employment does not block the new one');
select pg_temp.run(1); select pg_temp.run(2);
select ok((select count(*) from pg_temp.runrows(5) where review_status = 'pending') = 1 and (select count(*) from pg_temp.runrows(5)) = 1 and pg_temp.notices(5, 'filed') = pg_temp.staff_n(5),
  'O4c the next two nights: still one movement, one notice set, nothing withdrawn (no withdraw-and-refile loop on history)');

-- O5 an open dismissal waits in the same queue; cancelling it lets the next run file
select pg_temp.reset();
select pg_temp.letter(6, pg_temp.today() - 1);
insert into t_ids select 'dismissal', pg_temp.person_row(6, 'dismissed', 'pending', false);
select is(pg_temp.run(), pg_temp.zeros() || jsonb_build_object('open_exit', 1), 'O5a an open dismissal: not filed, open_exit 1 (two exits waiting)');
update public.guard_movement_reports set review_status = 'cancelled', cancelled_at = now(), cancelled_by = pg_temp.uid(21) where id = (select id from t_ids where k = 'dismissal');
select is(pg_temp.run(), pg_temp.zeros() || jsonb_build_object('filed', 1), 'O5b the dismissal cancelled: the next run files (stuck forever)');

-- O6 a person's cancel stands; a real correction is a new key
select pg_temp.reset();
select pg_temp.letter(7, pg_temp.today() - 1);
select pg_temp.run();
update public.guard_movement_reports set review_status = 'cancelled', cancelled_at = now(), cancelled_by = pg_temp.uid(21), cancel_reason = 'guard is staying'
 where guard_id = pg_temp.eid(7) and submitted_by = pg_temp.sys();
select is(pg_temp.run(), pg_temp.zeros(), 'O6a a person cancelled the row (the guard is staying): the next run files nothing for that key (cancel undone nightly)');
-- R1-B3: a cancel that names nobody (direct write; the guard now refuses it for sessions) still blocks the key
update public.guard_movement_reports set cancelled_by = null where guard_id = pg_temp.eid(7) and submitted_by = pg_temp.sys();
select is(pg_temp.run(1), pg_temp.zeros(), 'O6a2 a cancelled row with NO cancelled_by still blocks its key (NULL compared to the system actor filed it again every night)');
update public.guard_movement_reports set cancelled_by = pg_temp.uid(21) where guard_id = pg_temp.eid(7) and submitted_by = pg_temp.sys();
select pg_temp.correct(7, pg_temp.today() - 5);
select is(pg_temp.run(), pg_temp.zeros() || jsonb_build_object('filed', 1), 'O6b a correction to another past day is a new key: one new row (a real correction ignored)');
select ok((select count(*) from pg_temp.runrows(7)) = 2, 'O6c two rows in all: the cancelled one and the new one');

-- O6b A -> B -> A
select pg_temp.reset();
select pg_temp.letter(8, pg_temp.today() - 1);
select pg_temp.run();
select pg_temp.correct(8, pg_temp.today() - 2);
select is(pg_temp.run(), pg_temp.zeros() || jsonb_build_object('filed', 1, 'withdrawn', 1), 'O6d A -> B: A''s row withdrawn (last day changed), B filed');
select pg_temp.correct(8, pg_temp.today() - 1);
select is(pg_temp.run(), pg_temp.zeros() || jsonb_build_object('filed', 1, 'withdrawn', 1), 'O6e B -> A: B''s row withdrawn, A filed AGAIN (a permanent dedupe blocking a real date)');
select ok((select count(*) from pg_temp.runrows(8)) = 3 and (select count(*) from pg_temp.runrows(8) where review_status = 'pending') = 1
      and (select count(*) from pg_temp.runrows(8) where review_status = 'withdrawn' and withdrawn_by = pg_temp.sys()) = 2, 'O6f three rows: two withdrawn by the system, one pending');

-- O7 a correction to a future day withdraws; once that day passes a new cycle files
select pg_temp.reset();
select pg_temp.letter(9, pg_temp.today() - 1);
select pg_temp.run();
select pg_temp.correct(9, pg_temp.today() + 5);
select is(pg_temp.run(), pg_temp.zeros() || jsonb_build_object('withdrawn', 1), 'O7a the last day moved to the future: the waiting row is withdrawn, nothing new');
select ok((select review_status = 'withdrawn' and withdrawn_by = pg_temp.sys() and withdrawn_reason like 'Withdrawn automatically: the last working day%' and withdrawn_at is not null from pg_temp.runrows(9))
      and (select count(*) from public.guard_movement_transition_audit a join pg_temp.runrows(9) r on r.id = a.movement_id
            where a.from_status = 'pending' and a.to_status = 'withdrawn' and a.actor_role = 'system' and a.actor_id = pg_temp.sys()) = 1,
  'O7b withdrawn by the system with reason B and one pending -> withdrawn transition-audit row (a stale waiting Resignation)');
select is(pg_temp.run(6), pg_temp.zeros() || jsonb_build_object('filed', 1), 'O7c once the new day has passed (cycle + 1) one new row is filed');

-- O8 the letter is gone / the guard left another way: withdrawn (reason A); applied rows and a person's rows are never touched
select pg_temp.reset();
select pg_temp.letter(10, pg_temp.today() - 1);
select pg_temp.letter(13, pg_temp.today() - 1);
select pg_temp.letter(14, pg_temp.today() - 1);
select pg_temp.run();
delete from public.employee_document_records where employee_id = pg_temp.eid(10) and document_type_id = pg_temp.lt();
update public.employees set status = 'dismissed' where id = pg_temp.eid(13);
-- guard 14's row was acknowledged and applied by staff; its letter goes too
update public.guard_movement_reports set review_status = 'acknowledged', applied_to_status = true where guard_id = pg_temp.eid(14) and submitted_by = pg_temp.sys();
delete from public.employee_document_records where employee_id = pg_temp.eid(14) and document_type_id = pg_temp.lt();
select pg_temp.letter(15, pg_temp.today() - 1);
insert into t_ids select 'persons', pg_temp.person_row(15, 'resigned', 'pending', false);
delete from public.employee_document_records where employee_id = pg_temp.eid(15) and document_type_id = pg_temp.lt();
select is(pg_temp.run(), pg_temp.zeros() || jsonb_build_object('withdrawn', 2), 'O8a two rows withdrawn: the letter deleted (10) and the guard dismissed another way (13)');
select ok((select withdrawn_reason like 'Withdrawn automatically: the resignation letter was removed%' from pg_temp.runrows(10))
      and (select withdrawn_reason like 'Withdrawn automatically: the resignation letter was removed%' from pg_temp.runrows(13)),
  'O8b both carry reason A');
select ok((select review_status = 'acknowledged' and applied_to_status from pg_temp.runrows(14))
      and (select review_status = 'pending' and withdrawn_at is null from public.guard_movement_reports where id = (select id from t_ids where k = 'persons')),
  'O8c an applied run row and a person''s waiting row are never touched (touching people''s rows)');

-- O9 a stranded duplicate is cancelled; a person's later Resignation wins
select pg_temp.reset();
select pg_temp.letter(16, pg_temp.today() - 1);
select pg_temp.run();
update public.guard_movement_reports set review_status = 'needs_review' where guard_id = pg_temp.eid(16) and submitted_by = pg_temp.sys();
update public.employees set status = 'resigned' where id = pg_temp.eid(16);   -- a person's duplicate was acknowledged first
select is(pg_temp.run(), pg_temp.zeros() || jsonb_build_object('cancelled', 1), 'O9a the run''s own needs_review row is CANCELLED (withdrawn is not legal from needs_review)');
select ok((select review_status = 'cancelled' and cancelled_by = pg_temp.sys() and cancel_reason like 'Cancelled automatically:%' from pg_temp.runrows(16))
      and (select count(*) from public.guard_movement_transition_audit a join pg_temp.runrows(16) r on r.id = a.movement_id where a.from_status = 'needs_review' and a.to_status = 'cancelled' and a.actor_role = 'system') = 1,
  'O9b cancelled by the system with one needs_review -> cancelled audit row (a stranded duplicate)');
select pg_temp.reset();
select pg_temp.letter(17, pg_temp.today() - 1);
select pg_temp.run();
insert into t_ids select 'persons2', pg_temp.person_row(17, 'resigned', 'pending', false);
select is(pg_temp.run(), pg_temp.zeros() || jsonb_build_object('withdrawn', 1, 'open_exit', 1), 'O9c a person files a Resignation (another date) after the run''s row: the run withdraws its own (reason C), the person''s waits');
select ok((select withdrawn_reason like 'Withdrawn automatically: a Resignation filed by a person%' from pg_temp.runrows(17))
      and (select review_status = 'pending' from public.guard_movement_reports where id = (select id from t_ids where k = 'persons2')), 'O9d reason C on the run''s row; the person''s row untouched');

-- O10 the recovery switch
select pg_temp.reset();
select pg_temp.letter(1, pg_temp.today() - 1);
select pg_temp.deactivate();
select is(pg_temp.run(), pg_temp.zeros(), 'O10a the letter type is off: the run does nothing (recovery switch)');
select is((select count(*) from pg_temp.runrows(1)), 0::bigint, 'O10b ... and files nothing');
select pg_temp.activate();

-- O11 sites
select pg_temp.reset();
-- guard 11: no current site, but the letter was filed while at D1
update public.employees set detachment_id = pg_temp.d1() where id = pg_temp.eid(11);
select pg_temp.letter(11, pg_temp.today() - 1);
update public.employees set detachment_id = null where id = pg_temp.eid(11);
select is(pg_temp.run(), pg_temp.zeros() || jsonb_build_object('filed', 1), 'O11a no current site: filed at the letter''s filing site');
select is((select detachment_id from pg_temp.runrows(11)), pg_temp.d1(), 'O11b ... at that site (an FK failure / wrong site)');
-- guard 12: no site anywhere
select pg_temp.letter(12, pg_temp.today() - 1);
select is(pg_temp.run(), pg_temp.zeros() || jsonb_build_object('no_site', 1), 'O11c no site at all: counted no_site, nothing filed');
select ok((select count(*) from public.resignation_overdue_movement_log where employee_id = pg_temp.eid(12) and outcome = 'no_site') = 1
      and pg_temp.notices(12, 'no_site') = pg_temp.staff_n(12) and (select count(*) from pg_temp.runrows(12)) = 0,
  'O11d one no_site log row and one notice per staff user (state no_site, "file it by hand")');
select is(pg_temp.run(1), pg_temp.zeros() || jsonb_build_object('no_site', 1), 'O11e the next night: no_site counted again');
select ok((select count(*) from public.resignation_overdue_movement_log where employee_id = pg_temp.eid(12)) = 1 and pg_temp.notices(12, 'no_site') = pg_temp.staff_n(12),
  'O11f ... with no second log row and no second notice (nightly nagging)');
-- R1-B7: the guard gets a site while an exit waits (the run skips the guard) and a recipient's first delivery is retried: no "no site" warning goes out
update public.employees set detachment_id = pg_temp.d1() where id = pg_temp.eid(12);
insert into t_ids select 'o11dis', pg_temp.person_row(12, 'dismissed', 'pending', false);
delete from public.resignation_movement_notice_log where log_id in (select id from public.resignation_overdue_movement_log where employee_id = pg_temp.eid(12));
select is(pg_temp.run(1), pg_temp.zeros() || jsonb_build_object('open_exit', 1), 'O11f2 a site assigned while an exit waits: the run skips the guard');
select is(pg_temp.notices(12, 'no_site'), pg_temp.staff_n(12), 'O11f3 ... and no second "no site on record" notice goes out (it told staff to file by hand)');
update public.guard_movement_reports set review_status = 'cancelled', cancelled_at = now(), cancelled_by = pg_temp.uid(21) where id = (select id from t_ids where k = 'o11dis');
select is(pg_temp.run(2), pg_temp.zeros() || jsonb_build_object('filed', 1), 'O11g a site assigned the day after: the next run files once (a warning that blocks filing for good)');
select ok(pg_temp.notices(12, 'filed') = pg_temp.staff_n(12) and pg_temp.notices(12, 'no_site') = pg_temp.staff_n(12), 'O11h ... and tells staff the row is filed');

-- R2-S2: the site clause alone cannot hold the retry back here (guard 12 has NO site now and none at filing), so only the "no exit waiting"
-- clause of the no-site notice retry keeps a late recipient from being told "file it by hand" while a dismissal is pending
select pg_temp.reset();
update public.employees set detachment_id = null where id = pg_temp.eid(12);
select pg_temp.letter(12, pg_temp.today() - 1);
select is(pg_temp.run(), pg_temp.zeros() || jsonb_build_object('no_site', 1), 'O11i no site now and none at filing: the first night counts no_site and tells every staff user');
delete from public.resignation_movement_notice_log where recipient_user_id = pg_temp.uid(21);   -- one recipient's delivery is missing (late account / lost row)
delete from public.notifications where recipient_id = pg_temp.uid(21) and related_guard_id = pg_temp.eid(12) and kind = 'resignation_movement_filed';
insert into t_ids select 'o11dis2', pg_temp.person_row(12, 'dismissed', 'pending', false);
select is(pg_temp.run(1), pg_temp.zeros() || jsonb_build_object('open_exit', 1), 'O11j a person''s dismissal now waits and the guard still has no site: the run skips the guard');
select is(pg_temp.notices(12, 'no_site'), pg_temp.staff_n(12) - 1, 'O11k ... and the missing recipient gets no "no site on record" notice while the exit waits (the retry''s waiting-exit clause)');

-- O12 one bad guard never blocks the others
select pg_temp.reset();
create function public.pgtap_rm_fail_guard() returns trigger language plpgsql as $$
begin
  if new.guard_id = 'e7a00000-0000-4000-9000-000000000018'::uuid then raise exception 'pgtap forced failure'; end if;
  return new;
end $$;
create trigger pgtap_rm_fail_guard before insert on public.guard_movement_reports for each row execute function public.pgtap_rm_fail_guard();
select pg_temp.letter(18, pg_temp.today() - 1);
select pg_temp.letter(19, pg_temp.today() - 1);
select is(pg_temp.run(), pg_temp.zeros() || jsonb_build_object('filed', 1, 'failed', 1), 'O12a one guard''s insert fails: the other is filed, failed 1 (one bad row blocking all)');
select ok((select count(*) from pg_temp.runrows(19)) = 1 and (select count(*) from pg_temp.runrows(18)) = 0, 'O12b ... the failed guard has no row, the other has one');
drop trigger pgtap_rm_fail_guard on public.guard_movement_reports;

-- O13 the registry switch
select pg_temp.reset();
update public.notification_registry set enabled = false where source = 'personal' and key = 'resignation_movement_filed';
select pg_temp.letter(1, pg_temp.today() - 1);
select is(pg_temp.run(), pg_temp.zeros() || jsonb_build_object('filed', 1, 'notices_skipped', pg_temp.staff_n(1)::int), 'O13a the kind is off: the row is filed, no notice, notices_skipped = the audience (registry switch ignored)');
select is((select count(*) from public.notifications where kind = 'resignation_movement_filed'), 0::bigint, 'O13b ... and no inbox row');
update public.notification_registry set enabled = true where source = 'personal' and key = 'resignation_movement_filed';
select pg_temp.run(1);
select is(pg_temp.notices(1, 'filed'), pg_temp.staff_n(1), 'O13c switched back on: the missed notices are delivered by the next run');

-- O15 a failed recipient never undoes the filing; only the missing notice is retried
select pg_temp.reset();
create function public.pgtap_rm_fail_notice() returns trigger language plpgsql as $$
begin
  if new.recipient_id = 'e7a00000-0000-4000-b000-000000000022'::uuid and new.kind = 'resignation_movement_filed' then raise exception 'pgtap forced failure'; end if;
  return new;
end $$;
create trigger pgtap_rm_fail_notice before insert on public.notifications for each row execute function public.pgtap_rm_fail_notice();
select pg_temp.letter(1, pg_temp.today() - 1);
select is(pg_temp.run(), pg_temp.zeros() || jsonb_build_object('filed', 1, 'notice_failed', 1), 'O15a one recipient fails beside the others: the movement is filed and stays, notice_failed 1');
select ok((select count(*) from pg_temp.runrows(1)) = 1 and pg_temp.notices(1, 'filed') = pg_temp.staff_n(1) - 1
      and exists (select 1 from public.notifications where recipient_id = pg_temp.uid(21) and related_guard_id = pg_temp.eid(1)),
  'O15b ... the others were notified (a notice failure undoing the filing)');
drop trigger pgtap_rm_fail_notice on public.notifications;
select is(pg_temp.run(1), pg_temp.zeros(), 'O15c the next night: only the missing notice is retried, nothing else counted');
select ok(pg_temp.notices(1, 'filed') = pg_temp.staff_n(1)
      and (select max(c) from (select count(*) c from public.notifications where related_guard_id = pg_temp.eid(1) and kind = 'resignation_movement_filed' group by recipient_id) x) = 1,
  'O15d ... every staff user now has exactly one notice (no duplicate for the one already told)');

-- O16 a flagged exit left over from an earlier employment never blocks
select pg_temp.reset();
select pg_temp.person_row(20, 'dismissed', 'flagged', true);
select pg_temp.letter(20, pg_temp.today() - 1);
select is(pg_temp.run(), pg_temp.zeros() || jsonb_build_object('filed', 1), 'O16 a FLAGGED dismissal from an earlier employment + an overdue letter: filed, open_exit 0 (a rehired guard never auto-filed, silently)');

select * from finish();
rollback;
