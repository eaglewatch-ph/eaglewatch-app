-- #2900 PR 7 (migrations 20270128100000_hr_create_employee_v2.sql, 20270128100100_hr_create_retire_old_path.sql and 20270128100400_hr_create_legacy_insert_cutoff.sql): hr_create_employee_v2 writes the employee AND its new_guard movement in ONE
-- transaction, and after file B the old hr_create_employee is not callable (the HR direct-insert shape of gm_admin_insert_allowed admits only an employee created before file B ran). Real session roles (`set local role` + request.jwt.claims).
-- Run by `supabase test db`. Each case names the production failure it catches. Synthetic fixtures only; everything rolls back.
begin;
create extension if not exists pgtap with schema extensions;
select no_plan();

-- ---- users: 1 Deployment editor (super admin, also unrestricted on HR), 2 HR-only editor, 3 admin read-only on HR, 4 ACTIVE supervisor with a leftover unrestricted classification (F1), 5 INACTIVE HR admin
insert into auth.users (id, email, aud, role) select ('b7b7b7b7-0000-4000-8000-0000000000a' || n)::uuid, 'pgtap-hrc2-' || n || '@pgtap.invalid', 'authenticated', 'authenticated' from generate_series(1, 5) n;
insert into public.admin_section_restrictions (classification, section_key, restricted_action) values
  ('hr', 'deployment', 'write'), ('hr', 'manhour', 'write'), ('accounting', 'human-resources', 'write'), ('accounting', 'deployment', 'write')
  on conflict do nothing;
update public.profiles set roles = array['admin', 'super_admin'], status = 'active' where id = 'b7b7b7b7-0000-4000-8000-0000000000a1';
update public.profiles set roles = array['admin'], admin_classifications = array['hr'], status = 'active' where id = 'b7b7b7b7-0000-4000-8000-0000000000a2';
update public.profiles set roles = array['admin'], admin_classifications = array['accounting'], status = 'active' where id = 'b7b7b7b7-0000-4000-8000-0000000000a3';
update public.profiles set roles = array['supervisor'], admin_classifications = array['hr'], status = 'active' where id = 'b7b7b7b7-0000-4000-8000-0000000000a4';
update public.profiles set roles = array['admin'], admin_classifications = array['hr'], status = 'inactive' where id = 'b7b7b7b7-0000-4000-8000-0000000000a5';

insert into public.clients (id, name) values ('c7c7c7c7-0000-4000-8000-000000000001', 'pgTAP HRC2 Client');
insert into public.detachments (id, name, area, city, client_id, start_date) values
  ('d7d7d7d7-0000-4000-8000-000000000001', 'pgTAP HRC2 D1', 'NCR', 'Pgtap City', 'c7c7c7c7-0000-4000-8000-000000000001', '2025-01-01');
insert into public.detachments (id, name, area, city, client_id, start_date, end_date, status) values
  ('d7d7d7d7-0000-4000-8000-000000000002', 'pgTAP HRC2 Closed', 'NCR', 'Pgtap City', 'c7c7c7c7-0000-4000-8000-000000000001', '2025-01-01', '2026-06-30', 'terminated');

create function pg_temp.uid(n int) returns uuid language sql immutable as $f$ select ('b7b7b7b7-0000-4000-8000-0000000000a' || n)::uuid $f$;
create function pg_temp.as_user(n int) returns void language sql as $f$ select set_config('request.jwt.claims', '{"sub":"b7b7b7b7-0000-4000-8000-0000000000a' || n || '","role":"authenticated"}', true) $f$;
create function pg_temp.pht_today() returns date language sql as $f$ select (now() at time zone 'Asia/Manila')::date $f$;
-- the create row the app sends (a trimmed parseEmployee object); extra keys merge in
create function pg_temp.row(p_code text, p_extra jsonb default '{}') returns jsonb language sql as $f$
  select jsonb_build_object('employee_type', 'guard', 'guard_code', p_code, 'first_name', 'Hrc', 'last_name', p_code, 'full_name', 'Hrc ' || p_code, 'position', 'Security Guard',
                            'status', 'new_guard', 'detachment_id', 'd7d7d7d7-0000-4000-8000-000000000001') || p_extra $f$;
-- the call as the current role: the reply, or {"sqlstate": ...} (the failed call's own writes roll back)
-- since #3383 the app (and so this file) creates through hr_create_employee_v3, which calls v2 (v2 itself is owner-only after 20270203150100); a call without a key gets a fresh one
create function pg_temp.cr(p_row jsonb, p_reason text default null, p_key uuid default gen_random_uuid(), p_ip text default null, p_ua text default null) returns jsonb language plpgsql as $f$
begin return public.hr_create_employee_v3(p_row, p_reason, p_key, p_ip, p_ua);
exception when others then return jsonb_build_object('sqlstate', sqlstate, 'msg', sqlerrm); end $f$;
-- the same call with the source application (R2-B2: the application is part of what the key claims)
create function pg_temp.cra(p_row jsonb, p_key uuid, p_app uuid) returns jsonb language plpgsql as $f$
begin return public.hr_create_employee_v3(p_row, null, p_key, null, null, p_app);
exception when others then return jsonb_build_object('sqlstate', sqlstate, 'msg', sqlerrm); end $f$;
create function pg_temp.try(p_sql text) returns text language plpgsql as $f$
declare n int;
begin execute p_sql; get diagnostics n = row_count; return 'ok:' || n;
exception when others then return sqlstate; end $f$;
-- what every create below could write: V2- employees, and the movements of the test users
create function pg_temp.world() returns text language sql as $f$
  select (select count(*) from public.employees where guard_code like 'V2-%')::text || '|' || (select count(*) from public.guard_movement_reports where submitted_by::text like 'b7b7b7b7%')::text $f$;
create temp table t_r(k text primary key, reply jsonb);
grant all on t_r to authenticated;
create temp table t_s(k text primary key, v text);
grant all on t_s to authenticated, anon;

-- ===== allow: HR-only editor, with and without a store ====================================================================
-- #3383 R2-B4: a create share-locks the licence mode row before v2 decides (pgrowlocks; checked on the file's FIRST create, because a later write to the row in this transaction carries an earlier lock over)
create extension if not exists pgrowlocks with schema extensions;
select is((select count(*)::int from extensions.pgrowlocks('public.licence_posting_settings') where 'For Share' = any (modes)), 0, '#3383 R2-B4 control: nothing holds a share lock on the licence mode row before the first create');
select pg_temp.as_user(2);
set local role authenticated;
insert into t_r values ('hr_store', pg_temp.cr(pg_temp.row('V2-0001')));
insert into t_r values ('hr_nostore', pg_temp.cr(pg_temp.row('V2-0002', '{"detachment_id": null}')));
reset role;
select is((select count(*)::int from extensions.pgrowlocks('public.licence_posting_settings') where 'For Share' = any (modes)), 1,
  '#3383 R2-B4: the create holds a share lock on the licence mode row (catches a concurrent mode switch committing between the licence decision and the audit decision)');
select is((select reply->>'status' from t_r where k = 'hr_store'), 'committed', 'allow: an HR-only editor creates a guard with a store');
select is((select count(*)::int from public.employees where guard_code = 'V2-0001'), 1, 'allow: exactly one employee row');
select is((select count(*)::int from public.guard_movement_reports m where m.guard_id = (select (reply->>'id')::uuid from t_r where k = 'hr_store')), 1,
  'allow: exactly one movement for the new guard (catches a create that leaves no history row, the half-written create the old banner existed for)');
select is((select m.movement_type || '|' || m.review_status || '|' || m.applied_to_status || '|' || m.detachment_id || '|' || m.effective_date
             from public.guard_movement_reports m where m.id = (select (reply->>'movement_id')::uuid from t_r where k = 'hr_store')),
  'new_guard|acknowledged|true|d7d7d7d7-0000-4000-8000-000000000001|' || pg_temp.pht_today(),
  'allow: the reply''s movement_id is the new_guard row: acknowledged, applied, the store, today in Manila (catches a misshapen history row)');
select is((select (m.submitted_by = pg_temp.uid(2) and m.reviewer_id = pg_temp.uid(2) and m.reviewed_at is not null and m.prior_status is null and m.prior_detachment_id is null)
             from public.guard_movement_reports m where m.id = (select (reply->>'movement_id')::uuid from t_r where k = 'hr_store')), true,
  'allow: submitted_by = reviewer_id = the caller (not the function owner), reviewed_at stamped, no prior state');
select is((select (reply->>'employee_status') || '|' || (reply->>'detachment_id') from t_r where k = 'hr_store'), 'new_guard|d7d7d7d7-0000-4000-8000-000000000001', 'allow: the reply keeps its old fields (status, detachment)');
select is((select reply->>'status' from t_r where k = 'hr_nostore'), 'committed', 'allow: a create with no store commits');
select is((select count(*)::int from public.guard_movement_reports m where m.guard_id = (select (reply->>'id')::uuid from t_r where k = 'hr_nostore')), 0, 'allow: no store -> no movement');
select is((select reply->'movement_id' from t_r where k = 'hr_nostore'), 'null'::jsonb, 'allow: no store -> movement_id is JSON null in the reply');

-- the row equals what the old direct insert produced (the old app wrote it as the caller through the INSERT policies): a Deployment editor writes both shapes as `authenticated`
select pg_temp.as_user(1);
set local role authenticated;
insert into t_r values ('dep_v2', pg_temp.cr(pg_temp.row('V2-0003')));
insert into t_s values ('dep_old_emp', pg_temp.try(format($q$insert into public.employees (id, employee_type, guard_code, first_name, last_name, full_name, position, status, detachment_id)
    values (%L, 'guard', 'V2-0004', 'Hrc', 'V2-0004', 'Hrc V2-0004', 'Security Guard', 'new_guard', 'd7d7d7d7-0000-4000-8000-000000000001')$q$, 'e7e7e7e7-0000-4000-8000-000000000004')));
insert into t_s values ('dep_old_mv', pg_temp.try(format($q$insert into public.guard_movement_reports (submitted_by, guard_id, detachment_id, movement_type, effective_date, review_status, reviewer_id, reviewed_at, applied_to_status)
    values (%L, %L, 'd7d7d7d7-0000-4000-8000-000000000001', 'new_guard', %L, 'acknowledged', %L, now(), true)$q$, pg_temp.uid(1), 'e7e7e7e7-0000-4000-8000-000000000004', pg_temp.pht_today(), pg_temp.uid(1))));
reset role;
select is((select v from t_s where k = 'dep_old_mv'), '42501', '#2900 PR 8: the old direct new_guard insert is now refused for a Deployment editor too (catches a session write path around hr_create_employee_v2)');
select is((select count(*)::int from public.guard_movement_reports where guard_id = 'e7e7e7e7-0000-4000-8000-000000000004'), 0, '#2900 PR 8: ... and the refused direct insert wrote no movement');
-- the old path's column-for-column reference row: no session can write it any more, so the same insert is made as the owner (the parity below compares v2's definer-written row with it)
insert into public.guard_movement_reports (submitted_by, guard_id, detachment_id, movement_type, effective_date, review_status, reviewer_id, reviewed_at, applied_to_status)
  values (pg_temp.uid(1), 'e7e7e7e7-0000-4000-8000-000000000004', 'd7d7d7d7-0000-4000-8000-000000000001', 'new_guard', pg_temp.pht_today(), 'acknowledged', pg_temp.uid(1), now(), true);
select is((select to_jsonb(m) - 'id' - 'guard_id' - 'reviewed_at' - 'applied_seq' from public.guard_movement_reports m where m.guard_id = (select (reply->>'id')::uuid from t_r where k = 'dep_v2')),
          (select to_jsonb(m) - 'id' - 'guard_id' - 'reviewed_at' - 'applied_seq' from public.guard_movement_reports m where m.guard_id = 'e7e7e7e7-0000-4000-8000-000000000004'),
  'parity: v2''s movement row equals the old direct insert column for column (prior_status / prior_detachment_id / created_at included, applied_seq is a global counter and the only column left out, checked next; catches a trigger that treats the definer owner differently)');
select is((select m.applied_seq is not null from public.guard_movement_reports m where m.guard_id = (select (reply->>'id')::uuid from t_r where k = 'dep_v2')), true, 'parity: v2''s applied movement is stamped with an applied_seq like the old path (catches the stamp trigger skipping the definer owner)');
select is((select m.created_at = now() from public.guard_movement_reports m where m.guard_id = (select (reply->>'id')::uuid from t_r where k = 'dep_v2')), true, 'parity: created_at is the transaction time');
select is((select e.created_at = now() from public.employees e where e.id = (select (reply->>'id')::uuid from t_r where k = 'dep_v2')), true, 'parity: the employee''s created_at is the database''s now() (the write-once trigger''s value)');

-- PHT date under other session time zones: two zones, so that some zone is on another calendar day than Manila at any hour
set local timezone to 'Pacific/Pago_Pago';
select pg_temp.as_user(2);
set local role authenticated;
insert into t_r values ('tz1', pg_temp.cr(pg_temp.row('V2-0005')));
reset role;
set local timezone to 'Pacific/Kiritimati';
set local role authenticated;
insert into t_r values ('tz2', pg_temp.cr(pg_temp.row('V2-0006')));
reset role;
reset timezone;
select is((select count(*)::int from public.guard_movement_reports m where m.id in (select (reply->>'movement_id')::uuid from t_r where k in ('tz1', 'tz2')) and m.effective_date = pg_temp.pht_today()), 2,
  'PHT: effective_date is the Manila date whatever the session time zone (catches current_date in the body)');

-- ===== deny: 42501, nothing written ========================================================================================
insert into t_s values ('w1', pg_temp.world());
select pg_temp.as_user(3);
set local role authenticated;
insert into t_r values ('d_ro', pg_temp.cr(pg_temp.row('V2-0101')));
select pg_temp.as_user(4);
insert into t_r values ('d_sup', pg_temp.cr(pg_temp.row('V2-0102')));
select pg_temp.as_user(5);
insert into t_r values ('d_inact', pg_temp.cr(pg_temp.row('V2-0103')));
select set_config('request.jwt.claims', '{"role":"authenticated"}', true);
insert into t_r values ('d_nouid', pg_temp.cr(pg_temp.row('V2-0104')));
reset role;
select is((select reply->>'sqlstate' from t_r where k = 'd_ro'), '42501', 'deny: an admin whose classification is read-only on human-resources gets 42501 (catches a gate that only checks the admin tier)');
select is((select reply->>'sqlstate' from t_r where k = 'd_sup'), '42501', 'deny F1: an ACTIVE supervisor carrying an unrestricted admin classification gets 42501 (catches a classification check with no tier check)');
select is((select reply->>'sqlstate' from t_r where k = 'd_inact'), '42501', 'deny: an inactive admin gets 42501');
select is((select reply->>'sqlstate' from t_r where k = 'd_nouid'), '42501', 'deny: no auth.uid() gets 42501 (catches a body that runs for a claim-less session as the definer owner)');
select is(pg_temp.world(), (select v from t_s where k = 'w1'), 'deny: nothing written by any refused call (no employee, no movement)');

-- ===== 22023: keys outside the allowlist ===================================================================================
select pg_temp.as_user(2);
set local role authenticated;
insert into t_r values ('k_id', pg_temp.cr(pg_temp.row('V2-0111', jsonb_build_object('id', 'e7e7e7e7-0000-4000-8000-000000000111'))));
insert into t_r values ('k_created', pg_temp.cr(pg_temp.row('V2-0112', '{"created_at": "2001-01-01"}')));
insert into t_r values ('k_col', pg_temp.cr(pg_temp.row('V2-0113', '{"links_version": 7}')));
insert into t_r values ('k_junk', pg_temp.cr(pg_temp.row('V2-0114', '{"no_such_column": 1}')));
insert into t_r values ('k_empty', pg_temp.cr('{}'));
reset role;
select is((select count(*)::int from t_r where k in ('k_id', 'k_created', 'k_col', 'k_junk', 'k_empty') and reply->>'sqlstate' = '22023'), 5,
  '22023: id, created_at, a real employees column that is not allowlisted (links_version), an unknown key and an empty object are all refused (catches the old "any live column" rule coming back under DEFINER)');
select is((select reply->>'msg' from t_r where k = 'k_col'), 'hr_create_employee_v2: "links_version" is not a writable column of employees', '22023: the message names the column');
select is(pg_temp.world(), (select v from t_s where k = 'w1'), '22023: nothing written');

-- ===== duplicate guard code: 23505, no second employee, no second movement ====================================================
insert into t_s values ('w2', pg_temp.world());
set local role authenticated;
insert into t_r values ('dup', pg_temp.cr(pg_temp.row('V2-0001')));
reset role;
select is((select reply->>'sqlstate' from t_r where k = 'dup'), '23505', 'duplicate guard code: still 23505 (friendlyEmployeeError keys on it)');
select is(pg_temp.world(), (select v from t_s where k = 'w2'), 'duplicate guard code: no employee and no movement was added');

-- ===== rollback: a failing movement insert leaves no employee ================================================================
create function pg_temp.boom() returns trigger language plpgsql as $f$ begin raise exception 'pgtap movement insert failed' using errcode = 'P0001'; end $f$;
create trigger pgtap_hrc2_boom before insert on public.guard_movement_reports for each row when (new.submitted_by = 'b7b7b7b7-0000-4000-8000-0000000000a2') execute function pg_temp.boom();
insert into t_s values ('w3', pg_temp.world());
set local role authenticated;
insert into t_r values ('boom', pg_temp.cr(pg_temp.row('V2-0121')));
reset role;
select is((select reply->>'sqlstate' from t_r where k = 'boom'), 'P0001', 'rollback: the movement failure reaches the caller');
select is((select count(*)::int from public.employees where guard_code = 'V2-0121'), 0, 'rollback: the employee is NOT left behind when the movement insert fails (catches an exception handler or a second request)');
select is(pg_temp.world(), (select v from t_s where k = 'w3'), 'rollback: nothing written');
drop trigger pgtap_hrc2_boom on public.guard_movement_reports;
set local role authenticated;
insert into t_r values ('boom_off', pg_temp.cr(pg_temp.row('V2-0121')));
reset role;
select is((select reply->>'status' from t_r where k = 'boom_off'), 'committed', 'rollback control: the same create commits once the failing trigger is gone (the failure above was the movement insert)');

-- ===== closed store: refused inside the transaction, nothing written ===========================================================
-- a direct RPC call (or a termination that commits after the form's unlocked pre-check) must not put a new guard on a terminated store
insert into t_s values ('w_closed', pg_temp.world());
select pg_temp.as_user(2);
set local role authenticated;
insert into t_r values ('closed', pg_temp.cr(pg_temp.row('V2-0161', '{"detachment_id": "d7d7d7d7-0000-4000-8000-000000000002"}')));
reset role;
select is((select reply->>'status' || '|' || (reply->>'reason') || '|' || (reply->>'detachment_id') from t_r where k = 'closed'), 'conflict|store_closed|d7d7d7d7-0000-4000-8000-000000000002',
  'closed store: a new_guard create at a terminated store returns conflict / store_closed (catches v2 writing the employee and an applied movement at a closed store)');
select is((select reply->>'end_date' from t_r where k = 'closed'), '2026-06-30', 'closed store: the reply carries the helper''s end_date like hr_apply_employee_posting');
select is((select count(*)::int from public.employees where guard_code = 'V2-0161'), 0, 'closed store: no employee row');
select is(pg_temp.world(), (select v from t_s where k = 'w_closed'), 'closed store: no employee and no movement was written');
set local role authenticated;
insert into t_r values ('closed_ok', pg_temp.cr(pg_temp.row('V2-0162')));
reset role;
select is((select reply->>'status' from t_r where k = 'closed_ok'), 'committed', 'closed store control: the same create at an open store commits');
select is((select count(*)::int from public.guard_movement_reports m where m.guard_id = (select (reply->>'id')::uuid from t_r where k = 'closed_ok')), 1, 'closed store control: ... with its new_guard movement');
-- R2-B1: a permanent-out status is a historical create: it keeps its (closed) store but records no new_guard posting there
set local role authenticated;
insert into t_r values ('closed_resigned', pg_temp.cr(pg_temp.row('V2-0163', '{"status": "resigned", "detachment_id": "d7d7d7d7-0000-4000-8000-000000000002"}')));
reset role;
select is((select reply->>'status' from t_r where k = 'closed_resigned'), 'committed', 'permanent-out: a resigned guard at a terminated store commits');
select is((select detachment_id::text from public.employees where guard_code = 'V2-0163'), 'd7d7d7d7-0000-4000-8000-000000000002', 'permanent-out: the employee row keeps its detachment');
select is((select count(*)::int from public.guard_movement_reports m where m.guard_id = (select (reply->>'id')::uuid from t_r where k = 'closed_resigned')), 0,
  'permanent-out: NO new_guard movement is recorded (catches an applied posting dated today at a terminated store for a resigned guard)');
select is((select reply->>'movement_id' from t_r where k = 'closed_resigned'), null, 'permanent-out: the reply keeps its shape with a null movement_id');

-- ===== employee_type must match the position ==========================================================================================
-- the licence verdict and the employees insert trigger treat 'office' as exempt: a guard post sent as 'office' must not get past the licence check
update public.licence_posting_settings set mode = 'enforce' where id;
insert into t_s values ('w_type', pg_temp.world());
select pg_temp.as_user(2);
set local role authenticated;
insert into t_r values ('type_bad', pg_temp.cr(pg_temp.row('V2-0171', '{"employee_type": "office", "status": "on_duty"}')));
insert into t_r values ('type_bad_nostore', pg_temp.cr(pg_temp.row('V2-0172', '{"employee_type": "office", "detachment_id": null}')));
insert into t_r values ('type_null', pg_temp.cr(pg_temp.row('V2-0173', '{"employee_type": null}')));
reset role;
select is((select reply->>'sqlstate' from t_r where k = 'type_bad'), '22023', 'type: Security Guard sent as office is 22023 (catches the licence-exempt guard post)');
select is((select reply->>'msg' from t_r where k = 'type_bad'), 'hr_create_employee_v2: employee_type does not match position', 'type: the message says why');
select is((select reply->>'sqlstate' from t_r where k = 'type_bad_nostore'), '22023', 'type: refused without a store too');
select is((select reply->>'sqlstate' from t_r where k = 'type_null'), '22023', 'type: a missing employee_type is refused (the app always sends the derived one)');
select is(pg_temp.world(), (select v from t_s where k = 'w_type'), 'type: nothing written (no employee, no movement)');
set local role authenticated;
insert into t_r values ('type_office', pg_temp.cr(pg_temp.row('V2-0174', '{"employee_type": "office", "position": "Administrator", "status": "on_duty", "detachment_id": null}')));
insert into t_r values ('type_unknown', pg_temp.cr(pg_temp.row('V2-0175', '{"position": "Some Unlisted Title", "detachment_id": null}')));
reset role;
select is((select reply->>'status' from t_r where k = 'type_office'), 'committed', 'type allow: an office position with employee_type office still creates (catches a mirror that refuses legitimate office staff)');
select is((select reply->>'status' from t_r where k = 'type_unknown'), 'committed', 'type allow: an unlisted position with employee_type guard creates (the app''s ?? guard fallback)');
update public.licence_posting_settings set mode = 'report' where id;

-- ===== licence duty block, unchanged ============================================================================================
update public.licence_posting_settings set mode = 'enforce' where id;
insert into t_s values ('w4', pg_temp.world());
select pg_temp.as_user(2);
set local role authenticated;
insert into t_r values ('lic_block', pg_temp.cr(pg_temp.row('V2-0131', '{"status": "on_duty"}')));
insert into t_r values ('lic_hr_reason', pg_temp.cr(pg_temp.row('V2-0132', '{"status": "on_duty"}'), 'an HR-only reason'));
reset role;
select is((select reply->>'status' from t_r where k = 'lic_block'), 'licence_blocked', 'licence: enforce + no licence date + no reason -> licence_blocked');
select is((select (reply->>'can_override')::boolean from t_r where k = 'lic_block'), false, 'licence: an HR-only editor cannot override (can_override false)');
select is((select reply->>'status' from t_r where k = 'lic_hr_reason'), 'licence_blocked', 'licence: a reason from an HR-only editor changes nothing');
select is(pg_temp.world(), (select v from t_s where k = 'w4'), 'licence: nothing written (no employee, no movement)');
select pg_temp.as_user(1);
set local role authenticated;
insert into t_r values ('lic_ok', pg_temp.cr(pg_temp.row('V2-0133', '{"status": "on_duty"}'), 'verified paper licence'));
reset role;
select is((select reply->>'status' from t_r where k = 'lic_ok'), 'committed', 'licence allow: a Deployment editor with a reason creates the dateless guard (catches the override losing the caller under DEFINER)');
select is((select count(*)::int from public.guard_movement_reports m where m.id = (select (reply->>'movement_id')::uuid from t_r where k = 'lic_ok') and m.movement_type = 'new_guard'), 1, 'licence allow: ... and its movement is written');
select is((select count(*)::int from public.licence_posting_events where employee_id = (select (reply->>'id')::uuid from t_r where k = 'lic_ok') and outcome = 'overridden' and path = 'hr_create_employee'), 1,
  'licence allow: one overridden event, path hr_create_employee (the label the app''s audit event carries)');
update public.licence_posting_settings set mode = 'report' where id;

-- ===== catalog =====================================================================================================================
select is((select p.prosecdef from pg_proc p where p.oid = 'public.hr_create_employee_v2(jsonb, text)'::regprocedure), true, 'catalog: SECURITY DEFINER');
select ok((select p.proconfig @> array['search_path=public, pg_temp', 'lock_timeout=5s'] from pg_proc p where p.oid = 'public.hr_create_employee_v2(jsonb, text)'::regprocedure), 'catalog: search_path and lock_timeout are pinned');
select is((select not has_function_privilege('authenticated', 'public.hr_create_employee_v2(jsonb, text)', 'EXECUTE')
                  and not has_function_privilege('anon', 'public.hr_create_employee_v2(jsonb, text)', 'EXECUTE')
                  and not has_function_privilege('public', 'public.hr_create_employee_v2(jsonb, text)', 'EXECUTE')
                  and not has_function_privilege('service_role', 'public.hr_create_employee_v2(jsonb, text)', 'EXECUTE')), true,
  '#3383 file B: v2 is owner-only (catches a stale old-app create reaching v2 and bypassing the submission key)');
select is((select has_function_privilege('authenticated', 'public.hr_create_employee_v3(jsonb, text, uuid, text, text, uuid)', 'EXECUTE')
                  and not has_function_privilege('anon', 'public.hr_create_employee_v3(jsonb, text, uuid, text, text, uuid)', 'EXECUTE')
                  and not has_function_privilege('public', 'public.hr_create_employee_v3(jsonb, text, uuid, text, text, uuid)', 'EXECUTE')
                  and not has_function_privilege('service_role', 'public.hr_create_employee_v3(jsonb, text, uuid, text, text, uuid)', 'EXECUTE')), true, 'catalog: v3 EXECUTE for authenticated only (not anon, PUBLIC or service_role)');
select ok((select p.prosecdef and p.proconfig @> array['search_path=public, pg_temp', 'lock_timeout=5s'] from pg_proc p where p.oid = 'public.hr_create_employee_v3(jsonb, text, uuid, text, text, uuid)'::regprocedure), 'catalog: v3 is SECURITY DEFINER with search_path and lock_timeout pinned');
create temp table t_allow as
  select (regexp_matches(substring(p.prosrc from 'v_allowed constant text\[\] := ARRAY\[([^\]]*)\]'), '''([a-z_0-9]+)''', 'g'))[1] as col
    from pg_proc p where p.oid = 'public.hr_create_employee_v2(jsonb, text)'::regprocedure;
select is((select count(*)::int from t_allow), 66, 'catalog: the allowlist has the 66 keys parseEmployee returns');
select is((select count(*)::int from t_allow where col in ('id', 'created_at', 'updated_at')), 0, 'catalog: id, created_at and updated_at are never allowlisted');
select is((select count(*)::int from t_allow a where not exists (select 1 from pg_attribute t where t.attrelid = 'public.employees'::regclass and t.attname = a.col and t.attnum > 0 and not t.attisdropped)), 0,
  'catalog: every allowlisted column exists on employees (catches a renamed column that makes every create fail 42703)');
select is((select count(*)::int from t_allow a where not has_column_privilege('authenticated', 'public.employees', a.col, 'INSERT')), 0,
  'catalog: every allowlisted column is INSERT-granted to authenticated today (catches DEFINER widening a write the old INVOKER path could not make)');

-- ===== files B + C: the old path is retired, the HR direct-insert shape is narrowed ==============================================================================================
select is(has_function_privilege('authenticated', 'public.hr_create_employee(jsonb, text)', 'EXECUTE'), false, 'file B: authenticated has no EXECUTE on the old hr_create_employee');
select pg_temp.as_user(1);
set local role authenticated;
insert into t_s values ('old_call', pg_temp.try($q$select public.hr_create_employee('{"employee_type":"guard","guard_code":"V2-0141","first_name":"Old","last_name":"Path"}'::jsonb, null)$q$));
reset role;
select is((select v from t_s where k = 'old_call'), '42501', 'file B: a Deployment editor calling the old function gets 42501 (catches the old INVOKER writer staying open)');
-- the HR direct-insert shape (new_guard, acknowledged, applied, null priors, own id, today) is admitted for an HR-only editor only for an employee created BEFORE file C ran (R2-B2): an old-app
-- create that got its employee through the old function before the revoke still writes its movement a moment later; an employee created after the revoke never qualifies
insert into public.employees (id, employee_type, status, detachment_id, guard_code) values
  ('e7e7e7e7-0000-4000-8000-000000000151', 'guard', 'new_guard', 'd7d7d7d7-0000-4000-8000-000000000001', 'V2-0151');
create function pg_temp.hr_shape(p_guard uuid, p_who int) returns text language sql as $f$
  select pg_temp.try(format($q$insert into public.guard_movement_reports (submitted_by, guard_id, detachment_id, movement_type, effective_date, review_status, reviewer_id, reviewed_at, applied_to_status)
    values (%L, %L, 'd7d7d7d7-0000-4000-8000-000000000001', 'new_guard', %L, 'acknowledged', %L, now(), true)$q$, pg_temp.uid(p_who), p_guard, pg_temp.pht_today(), pg_temp.uid(p_who))) $f$;
select pg_temp.as_user(2);
set local role authenticated;
insert into t_s values ('hr_direct', pg_temp.hr_shape('e7e7e7e7-0000-4000-8000-000000000151', 2));
reset role;
select is((select v from t_s where k = 'hr_direct'), '42501', 'file C deny: an HR-only editor''s direct new_guard insert for a guard created after the revoke is refused (catches the HR branch staying open for new employees: a bypass of v2''s checks)');
select is((select count(*)::int from pg_proc p where p.oid = 'public.gm_admin_insert_allowed(uuid, uuid, text, text, boolean, text, uuid, uuid, uuid, date, uuid)'::regprocedure
                  and p.prosrc !~ 'e\.created_at < ''[^'']+''::timestamptz' and p.prosrc !~* 'new_guard'), 1, '#2900 PR 8 (was: file C carries the revoke-time cutoff): the insert helper carries neither the HR new_guard branch nor its cutoff literal any more');
-- the in-flight case (an old-app create whose movement lands a moment later) cannot exist any more: the old function is closed (file B) and the branch is gone, so the same direct insert is refused
insert into public.employees (id, employee_type, status, detachment_id, guard_code)
  values ('e7e7e7e7-0000-4000-8000-000000000152', 'guard', 'new_guard', 'd7d7d7d7-0000-4000-8000-000000000001', 'V2-0152');
select pg_temp.as_user(2);
set local role authenticated;
insert into t_s values ('hr_inflight', pg_temp.hr_shape('e7e7e7e7-0000-4000-8000-000000000152', 2));
reset role;
select is((select v from t_s where k = 'hr_inflight'), '42501', '#2900 PR 8 (was: file C allow for a guard created before the cutoff): an HR-only editor''s direct new_guard insert is refused whatever the guard''s age (catches the HR branch or a table grant surviving the revoke)');

-- R3-B2 deny: v2 records no new_guard for a permanent-out create, so that employee has empty history; an HR-only editor's direct applied new_guard row for it is refused (catches a posting v2 deliberately
-- does not make slipping in past the permanent-out rule; since PR 8 every direct insert is a 42501)
select pg_temp.as_user(2);
set local role authenticated;
insert into t_r values ('pout_create', pg_temp.cr(pg_temp.row('V2-0164', '{"status": "resigned"}')));
reset role;
select is((select reply->>'status' from t_r where k = 'pout_create'), 'committed', 'file C setup: a resigned guard at an open store is created by v2 with no movement');
select is((select count(*)::int from public.guard_movement_reports m where m.guard_id = (select (reply->>'id')::uuid from t_r where k = 'pout_create')), 0, 'file C setup: ... its movement history is empty');
select pg_temp.as_user(2);
set local role authenticated;
insert into t_s values ('hr_pout', pg_temp.hr_shape((select (reply->>'id')::uuid from t_r where k = 'pout_create'), 2));
reset role;
select is((select v from t_s where k = 'hr_pout'), '42501', 'file C deny: an HR-only editor''s direct new_guard insert for a permanent-out employee is refused');

-- ===== #3383: the per-submission key (hr_create_employee_v3) =========================================================================================
-- the failure: a double click or a retry after a lost response sent the same form twice and each send committed its own employee + new_guard movement
select pg_temp.as_user(2);
set local role authenticated;
insert into t_r values ('key_1', pg_temp.cr(pg_temp.row('V2-0201'), null, 'a1a1a1a1-0000-4000-8000-000000000001'));
insert into t_r values ('key_2', pg_temp.cr(pg_temp.row('V2-0201'), null, 'a1a1a1a1-0000-4000-8000-000000000001'));   -- the SAME submission again
insert into t_r values ('key_3', pg_temp.cr(pg_temp.row('V2-0202'), null, 'a1a1a1a1-0000-4000-8000-000000000002'));   -- a different submission
reset role;
select is((select reply->>'status' || '|' || (reply->>'replayed') from t_r where k = 'key_1'), 'committed|false', '#3383: a first send commits and says replayed false');
select is((select reply->>'status' || '|' || (reply->>'replayed') from t_r where k = 'key_2'), 'committed|true', '#3383: the same key again answers committed, replayed true (catches a second send creating a second employee)');
select is((select reply->>'id' from t_r where k = 'key_2'), (select reply->>'id' from t_r where k = 'key_1'), '#3383: ... with the FIRST employee''s id');
select is((select reply->>'movement_id' from t_r where k = 'key_2'), (select reply->>'movement_id' from t_r where k = 'key_1'), '#3383: ... and the first movement''s id');
select is((select reply->>'employee_status' || '|' || (reply->>'detachment_id') from t_r where k = 'key_2'), 'new_guard|d7d7d7d7-0000-4000-8000-000000000001', '#3383: ... with the employee''s status and store');
select is((select count(*)::int from public.employees where guard_code = 'V2-0201'), 1, '#3383: exactly one employee for the twice-sent submission');
select is((select count(*)::int from public.guard_movement_reports where guard_id = (select (reply->>'id')::uuid from t_r where k = 'key_1')), 1, '#3383: exactly one new_guard movement for it');
select is((select count(*)::int from public.employee_create_submissions where submission_id = 'a1a1a1a1-0000-4000-8000-000000000001' and created_by = pg_temp.uid(2)), 1, '#3383: one submission row, owned by the caller');
select isnt((select reply->>'id' from t_r where k = 'key_3'), (select reply->>'id' from t_r where k = 'key_1'), '#3383: a different key creates a different employee (catches a key that is ignored or shared)');

-- the key is the caller's own: another signed-in HR editor presenting it is refused and nothing is written
select pg_temp.as_user(1);
set local role authenticated;
insert into t_r values ('key_other', pg_temp.cr(pg_temp.row('V2-0203'), null, 'a1a1a1a1-0000-4000-8000-000000000001'));
reset role;
select is((select reply->>'sqlstate' from t_r where k = 'key_other'), '42501', '#3383: the same key from a different editor is refused 42501 (catches one editor reading another''s create through its key)');
select is((select count(*)::int from public.employees where guard_code = 'V2-0203'), 0, '#3383: ... and creates nothing');

-- a NULL key is refused (a caller that cannot supply one is not protected silently)
select pg_temp.as_user(2);
set local role authenticated;
insert into t_s values ('key_null', pg_temp.try($q$select public.hr_create_employee_v3(pg_temp.row('V2-0204'), null, null)$q$));
reset role;
select is((select v from t_s where k = 'key_null'), '22023', '#3383: a NULL submission id is 22023');
select is((select count(*)::int from public.employees where guard_code = 'V2-0204'), 0, '#3383: ... and creates nothing');

-- a refused reply leaves no claim: the same key retried with a reason then creates (the licence_blocked retry the form offers)
update public.licence_posting_settings set mode = 'enforce' where id;
select pg_temp.as_user(1);
set local role authenticated;
insert into t_r values ('key_blk', pg_temp.cr(pg_temp.row('V2-0205', '{"status": "on_duty"}'), null, 'a1a1a1a1-0000-4000-8000-000000000005'));
reset role;
select is((select reply->>'status' from t_r where k = 'key_blk'), 'licence_blocked', '#3383 setup: a dateless on-duty create is licence_blocked');
select is((select count(*)::int from public.employee_create_submissions where submission_id = 'a1a1a1a1-0000-4000-8000-000000000005'), 0, '#3383: a licence_blocked reply leaves no submission row (catches a claim that makes the override retry replay a creation that never happened)');
select pg_temp.as_user(1);
set local role authenticated;
insert into t_r values ('key_blk2', pg_temp.cr(pg_temp.row('V2-0205', '{"status": "on_duty"}'), 'covering a gap, renewal filed', 'a1a1a1a1-0000-4000-8000-000000000005', '203.0.113.9', 'pgtap-agent'));
insert into t_r values ('key_blk4', pg_temp.cr(pg_temp.row('V2-0212', '{"status": "on_duty"}'), 'covering a gap, renewal filed', 'a1a1a1a1-0000-4000-8000-000000000012', 'not-an-ip', ''));
insert into t_r values ('key_blk5', pg_temp.cr(pg_temp.row('V2-0214', '{"status": "on_duty"}'), 'covering a gap, renewal filed', 'a1a1a1a1-0000-4000-8000-000000000014', '2001:db8::1', repeat('x', 600)));
reset role;
update public.licence_posting_settings set mode = 'report' where id;
select is((select reply->>'status' || '|' || (reply->>'replayed') from t_r where k = 'key_blk2'), 'committed|false', '#3383: the retry with the same key and a reason then commits');
-- report mode blocks nothing, so a reason there overrides nothing: no audit event (the app's old check was blocked AND enforce)
select pg_temp.as_user(1);
set local role authenticated;
insert into t_r values ('key_rep', pg_temp.cr(pg_temp.row('V2-0213', '{"status": "on_duty"}'), 'covering a gap, renewal filed', 'a1a1a1a1-0000-4000-8000-000000000013'));
reset role;
select is((select reply->>'status' from t_r where k = 'key_rep'), 'committed', '#3383 setup: a dateless on-duty create with a reason commits in report mode');
select is((select count(*)::int from public.audit_log where action = 'guard_movement.licence_override' and resource_id = (select reply->>'id' from t_r where k = 'key_rep')), 0, '#3383 R1-B3: a reason in report mode overrides nothing, so no licence_override row');
select is((select count(*)::int from public.employees where guard_code = 'V2-0205'), 1, '#3383: ... one employee');
-- the override audit event is written by the database in the create's own transaction (R1-B3): a reply lost after the commit used to lose it, and a replay skipped it
select is((select count(*)::int from public.audit_log where action = 'guard_movement.licence_override' and resource_type = 'employee' and resource_id = (select reply->>'id' from t_r where k = 'key_blk2')), 1,
  '#3383 R1-B3: an override create writes exactly one licence_override audit row in its transaction (catches an override committed with no audit event when the reply is lost)');
select is((select a.actor_id::text || '|' || a.actor_role || '|' || (a.metadata->>'path') from public.audit_log a where a.action = 'guard_movement.licence_override' and a.resource_id = (select reply->>'id' from t_r where k = 'key_blk2')),
  pg_temp.uid(1)::text || '|super_admin|hr_create_employee', '#3383 R1-B3: ... the actor is the caller, labelled like auditActorRole, with the same path the app wrote');
-- R2-B3: v3 is EXECUTE to authenticated, so the ip / user agent a caller passes are not evidence: the trusted columns stay NULL and the values are labelled client-asserted hints in metadata
select is((select a.ip is null and a.user_agent is null from public.audit_log a where a.action = 'guard_movement.licence_override' and a.resource_id = (select reply->>'id' from t_r where k = 'key_blk2')), true,
  '#3383 R2-B3: the trusted ip and user_agent columns are NULL whatever the caller passes (catches an authenticated caller forging the audit source address / agent)');
select is((select a.metadata->'client_asserted' from public.audit_log a where a.action = 'guard_movement.licence_override' and a.resource_id = (select reply->>'id' from t_r where k = 'key_blk2')),
  '{"ip": "203.0.113.9", "user_agent": "pgtap-agent"}'::jsonb, '#3383 R2-B3: ... the request''s values are kept only as client_asserted hints in metadata');
select is((select a.metadata->'client_asserted' from public.audit_log a where a.action = 'guard_movement.licence_override' and a.resource_id = (select reply->>'id' from t_r where k = 'key_blk4')),
  '{"ip": null, "user_agent": null}'::jsonb, '#3383 R2-B3: a malformed ip hint is recorded as null and never aborts the create; an empty user agent is null');
select is((select length(a.metadata->'client_asserted'->>'user_agent') from public.audit_log a where a.action = 'guard_movement.licence_override' and a.resource_id = (select reply->>'id' from t_r where k = 'key_blk5')), 512,
  '#3383 R2-B3: the user agent hint is capped at 512 characters (catches an unbounded caller string in the audit row)');
select pg_temp.as_user(1);
set local role authenticated;
insert into t_r values ('key_blk3', pg_temp.cr(pg_temp.row('V2-0205', '{"status": "on_duty"}'), 'covering a gap, renewal filed', 'a1a1a1a1-0000-4000-8000-000000000005'));   -- the reply was lost: the form sends the SAME key again
reset role;
select is((select reply->>'status' || '|' || (reply->>'replayed') from t_r where k = 'key_blk3'), 'committed|true', '#3383 R1-B3: the repeat of the override create is a replay');
select is((select count(*)::int from public.audit_log where action = 'guard_movement.licence_override' and resource_id = (select reply->>'id' from t_r where k = 'key_blk2')), 1, '#3383 R1-B3: ... and writes no second audit row');
select is((select count(*)::int from public.audit_log where action = 'guard_movement.licence_override' and resource_id = (select reply->>'id' from t_r where k = 'key_1')), 0, '#3383 R1-B3: a create that needed no override writes no licence_override row');

-- R2-B4: the override audit decision uses the mode v3 read under a share lock BEFORE v2 ran, never a later read: a mode switch committing between v2's licence decision and v3's own check
-- used to drop a required audit row (enforce -> report) or add one for a report-mode posting. (The lock itself is asserted at the top of this file, around the first create.)
-- the switch the lock prevents, simulated: the mode flips right after the licence trigger recorded its decision
create function pg_temp.flip_mode() returns trigger language plpgsql as $f$ begin update public.licence_posting_settings set mode = case when mode = 'enforce' then 'report' else 'enforce' end where id; return new; end $f$;
create trigger pgtap_hrc3_flip after insert on public.licence_posting_events for each row when (new.outcome = 'overridden' and new.path = 'hr_create_employee') execute function pg_temp.flip_mode();
update public.licence_posting_settings set mode = 'enforce' where id;
select pg_temp.as_user(1);
set local role authenticated;
insert into t_r values ('flip_e2r', pg_temp.cr(pg_temp.row('V2-0216', '{"status": "on_duty"}'), 'covering a gap, renewal filed', 'a1a1a1a1-0000-4000-8000-000000000016'));
reset role;
select is((select count(*)::int from public.audit_log where action = 'guard_movement.licence_override' and resource_id = (select reply->>'id' from t_r where k = 'flip_e2r')), 1,
  '#3383 R2-B4: an override that began in enforce mode keeps its audit row when the mode flips to report mid-create (catches the later mode read dropping the row)');
update public.licence_posting_settings set mode = 'report' where id;
select pg_temp.as_user(1);
set local role authenticated;
insert into t_r values ('flip_r2e', pg_temp.cr(pg_temp.row('V2-0217', '{"status": "on_duty"}'), 'covering a gap, renewal filed', 'a1a1a1a1-0000-4000-8000-000000000017'));
reset role;
select is((select count(*)::int from public.audit_log where action = 'guard_movement.licence_override' and resource_id = (select reply->>'id' from t_r where k = 'flip_r2e')), 0,
  '#3383 R2-B4: a report-mode posting gets no override row when the mode flips to enforce mid-create');
drop trigger pgtap_hrc3_flip on public.licence_posting_events;
update public.licence_posting_settings set mode = 'report' where id;

-- R2-B2: the source application is part of what the key claims; a retry naming another application is a changed request
select pg_temp.as_user(2);
set local role authenticated;
insert into t_r values ('app_1', pg_temp.cra(pg_temp.row('V2-0220'), 'a1a1a1a1-0000-4000-8000-000000000020', 'ab0ab0ab-0000-4000-8000-00000000000a'));
insert into t_r values ('app_same', pg_temp.cra(pg_temp.row('V2-0220'), 'a1a1a1a1-0000-4000-8000-000000000020', 'ab0ab0ab-0000-4000-8000-00000000000a'));
insert into t_r values ('app_other', pg_temp.cra(pg_temp.row('V2-0220'), 'a1a1a1a1-0000-4000-8000-000000000020', 'ab0ab0ab-0000-4000-8000-00000000000b'));
insert into t_r values ('app_none', pg_temp.cra(pg_temp.row('V2-0220'), 'a1a1a1a1-0000-4000-8000-000000000020', null));
reset role;
select is((select reply->>'status' || '|' || (reply->>'replayed') from t_r where k = 'app_1'), 'committed|false', '#3383 R2-B2 setup: a create from application A commits');
select is((select coalesce(reply->>'status', reply->>'sqlstate') || '|' || coalesce(reply->>'replayed', '') || '|' || coalesce(reply->>'id', '') from t_r where k = 'app_same'), 'committed|true|' || coalesce((select reply->>'id' from t_r where k = 'app_1'), ''), '#3383 R2-B2: the same key and the same application is the plain replay');
select is((select coalesce(reply->>'status', reply->>'sqlstate') || '|' || coalesce(reply->>'reason', '') || '|' || coalesce(reply->>'id', '') from t_r where k = 'app_other'), 'conflict|submission_changed|' || coalesce((select reply->>'id' from t_r where k = 'app_1'), ''),
  '#3383 R2-B2: the same key naming application B is a changed request (catches a retry marking a different application hired by the first employee)');
select is((select coalesce(reply->>'status', reply->>'sqlstate') || '|' || coalesce(reply->>'reason', '') from t_r where k = 'app_none'), 'conflict|submission_changed', '#3383 R2-B2: the same key with no application is a changed request too');
select is((select count(*)::int from public.employees where guard_code = 'V2-0220'), 1, '#3383 R2-B2: ... and nothing was written (one employee)');

-- R2-B1: the application's work-experience import is idempotent in the database, so a replayed create can run it again safely
select pg_temp.as_user(1);
set local role authenticated;
insert into t_s values ('wx_1', pg_temp.try($q$insert into public.employee_work_experience (employee_id, employer_name, imported_from_application) values ('e7e7e7e7-0000-4000-8000-000000000151', 'Imported from website application', 'ab0ab0ab-0000-4000-8000-00000000000a')$q$));
insert into t_s values ('wx_dup', pg_temp.try($q$insert into public.employee_work_experience (employee_id, employer_name, imported_from_application) values ('e7e7e7e7-0000-4000-8000-000000000151', 'Imported from website application', 'ab0ab0ab-0000-4000-8000-00000000000a')$q$));
insert into t_s values ('wx_app2', pg_temp.try($q$insert into public.employee_work_experience (employee_id, employer_name, imported_from_application) values ('e7e7e7e7-0000-4000-8000-000000000151', 'Imported from website application', 'ab0ab0ab-0000-4000-8000-00000000000b')$q$));
insert into t_s values ('wx_man1', pg_temp.try($q$insert into public.employee_work_experience (employee_id, employer_name) values ('e7e7e7e7-0000-4000-8000-000000000151', 'Hand-entered employer')$q$));
insert into t_s values ('wx_man2', pg_temp.try($q$insert into public.employee_work_experience (employee_id, employer_name) values ('e7e7e7e7-0000-4000-8000-000000000151', 'Hand-entered employer')$q$));
reset role;
select is((select v from t_s where k = 'wx_1'), 'ok:1', '#3383 R2-B1: an application import row inserts');
select is((select v from t_s where k = 'wx_dup'), '23505', '#3383 R2-B1: the same import for the same employee and application is 23505 (catches a replayed create inserting the work experience twice)');
select is((select count(*)::int from public.employee_work_experience where employee_id = 'e7e7e7e7-0000-4000-8000-000000000151' and imported_from_application = 'ab0ab0ab-0000-4000-8000-00000000000a'), 1, '#3383 R2-B1: ... one import row');
select is((select v from t_s where k = 'wx_app2') || '|' || (select v from t_s where k = 'wx_man1') || '|' || (select v from t_s where k = 'wx_man2'), 'ok:1|ok:1|ok:1',
  '#3383 R2-B1: another application, and hand-entered rows (no application), are not constrained');

select pg_temp.as_user(2);
set local role authenticated;
insert into t_r values ('key_cls', pg_temp.cr(pg_temp.row('V2-0206', '{"detachment_id": "d7d7d7d7-0000-4000-8000-000000000002"}'), null, 'a1a1a1a1-0000-4000-8000-000000000006'));
reset role;
select is((select reply->>'status' || '|' || (reply->>'reason') from t_r where k = 'key_cls'), 'conflict|store_closed', '#3383 setup: a create at a closed store is refused');
select is((select count(*)::int from public.employee_create_submissions where submission_id = 'a1a1a1a1-0000-4000-8000-000000000006'), 0, '#3383: a store_closed reply leaves no submission row');
select pg_temp.as_user(2);
set local role authenticated;
insert into t_r values ('key_cls2', pg_temp.cr(pg_temp.row('V2-0206'), null, 'a1a1a1a1-0000-4000-8000-000000000006'));
reset role;
select is((select reply->>'status' || '|' || (reply->>'replayed') from t_r where k = 'key_cls2'), 'committed|false', '#3383: the retry with the same key at an open store then commits');

-- R1-B5: a changed form reusing a committed key never gets success for the old data
select pg_temp.as_user(2);
set local role authenticated;
insert into t_r values ('chg_1', pg_temp.cr(pg_temp.row('V2-0210'), null, 'a1a1a1a1-0000-4000-8000-000000000010'));
insert into t_r values ('chg_2', pg_temp.cr(pg_temp.row('V2-0210', '{"first_name": "Edited"}'), null, 'a1a1a1a1-0000-4000-8000-000000000010'));   -- the editor changed a field after the first save's reply was lost
insert into t_r values ('chg_3', pg_temp.cr(pg_temp.row('V2-0210'), 'a reason that is not employee data', 'a1a1a1a1-0000-4000-8000-000000000010'));   -- the same form again
reset role;
select is((select reply->>'status' || '|' || (reply->>'reason') || '|' || (reply->>'id') from t_r where k = 'chg_2'), 'conflict|submission_changed|' || (select reply->>'id' from t_r where k = 'chg_1'),
  '#3383 R1-B5: a changed form on a committed key is a conflict naming the first employee (catches success returned for data that was never saved)');
select is((select count(*)::int from public.employees where guard_code = 'V2-0210'), 1, '#3383 R1-B5: ... and writes nothing (still one employee)');
select is((select first_name from public.employees where id = (select (reply->>'id')::uuid from t_r where k = 'chg_1')), 'Hrc', '#3383 R1-B5: ... and the stored employee keeps the first send''s data');
select is((select reply->>'status' || '|' || (reply->>'replayed') from t_r where k = 'chg_3'), 'committed|true', '#3383 R1-B5: the unchanged form (a different override reason only) is still the plain replay');

-- R1-B4: deleting the created employee does not free the key. The HR delete path is a plain session DELETE on employees (deleteEmployee in actions.ts).
select pg_temp.as_user(2);
set local role authenticated;
insert into t_r values ('del_1', pg_temp.cr(pg_temp.row('V2-0211', '{"detachment_id": null}'), null, 'a1a1a1a1-0000-4000-8000-000000000011'));
insert into t_s values ('del_do', pg_temp.try(format('delete from public.employees where id = %L', (select reply->>'id' from t_r where k = 'del_1'))));
insert into t_r values ('del_2', pg_temp.cr(pg_temp.row('V2-0211', '{"detachment_id": null}'), null, 'a1a1a1a1-0000-4000-8000-000000000011'));   -- a delayed retry of the first send
reset role;
select is((select v from t_s where k = 'del_do'), 'ok:1', '#3383 R1-B4: the HR delete path still deletes an employee that has a claim row (catches an FK that blocks the delete)');
select is((select count(*)::int from public.employees where guard_code = 'V2-0211'), 0, '#3383 R1-B4: ... the employee is gone');
select is((select count(*)::int from public.employee_create_submissions where submission_id = 'a1a1a1a1-0000-4000-8000-000000000011' and employee_id is null and created_by = pg_temp.uid(2)), 1,
  '#3383 R1-B4: ... and the claim row remains with a NULL employee');
select is((select reply->>'status' || '|' || (reply->>'reason') from t_r where k = 'del_2'), 'conflict|employee_deleted', '#3383 R1-B4: a delayed retry of the deleted employee''s key is a conflict (catches the key becoming reusable and the person created again)');
select is((select count(*)::int from public.employees where guard_code = 'V2-0211'), 0, '#3383 R1-B4: ... and writes nothing');

-- deny: the claim table and v3 are not reachable by session roles
select pg_temp.as_user(2);
set local role authenticated;
insert into t_s values ('sub_sel', pg_temp.try('select count(*) from public.employee_create_submissions'));
insert into t_s values ('sub_ins', pg_temp.try($q$insert into public.employee_create_submissions (submission_id, employee_id, request_hash, created_by) values (gen_random_uuid(), 'e7e7e7e7-0000-4000-8000-000000000151', 'x', null)$q$));
reset role;
select is((select v from t_s where k = 'sub_sel'), '42501', '#3383 deny: authenticated cannot SELECT employee_create_submissions');
select is((select v from t_s where k = 'sub_ins'), '42501', '#3383 deny: authenticated cannot INSERT into employee_create_submissions (catches a forged claim that blocks a real create)');
set local role anon;
insert into t_s values ('sub_anon', pg_temp.try('select count(*) from public.employee_create_submissions'));
insert into t_s values ('v3_anon', pg_temp.try($q$select public.hr_create_employee_v3('{"employee_type":"guard"}'::jsonb, null, gen_random_uuid())$q$));
reset role;
select is((select v from t_s where k = 'sub_anon'), '42501', '#3383 deny: anon cannot SELECT employee_create_submissions');
select is((select v from t_s where k = 'v3_anon'), '42501', '#3383 deny: anon cannot EXECUTE hr_create_employee_v3');
select pg_temp.as_user(2);
set local role authenticated;
insert into t_s values ('v2_auth', pg_temp.try($q$select public.hr_create_employee_v2('{"employee_type":"guard","guard_code":"V2-0207","first_name":"No","last_name":"V2"}'::jsonb, null)$q$));
reset role;
select is((select v from t_s where k = 'v2_auth'), '42501', '#3383 deny: authenticated can no longer EXECUTE hr_create_employee_v2 (catches a path around the key)');

-- ===== #3486: hr_employee_create_submission_claimed (the action's lookup before its duplicate pre-check) =====================================================
-- the failure: a create that committed with a lost reply was resent, found its own employee by email and got the duplicate warning instead of v3's replay; the claim table is unreadable, so the action asks this function
select pg_temp.as_user(2);
set local role authenticated;
insert into t_s values ('cl_own', (select public.hr_employee_create_submission_claimed('a1a1a1a1-0000-4000-8000-000000000001')::text));
insert into t_s values ('cl_unknown', (select public.hr_employee_create_submission_claimed('a1a1a1a1-0000-4000-8000-0000000000ff')::text));
insert into t_s values ('cl_null', (select public.hr_employee_create_submission_claimed(null)::text));
reset role;
select pg_temp.as_user(1);
set local role authenticated;
insert into t_s values ('cl_other', (select public.hr_employee_create_submission_claimed('a1a1a1a1-0000-4000-8000-000000000001')::text));   -- editor 2's claim, asked by editor 1
reset role;
select pg_temp.as_user(3);
set local role authenticated;
insert into t_s values ('cl_ro', pg_temp.try($q$select public.hr_employee_create_submission_claimed('a1a1a1a1-0000-4000-8000-000000000001')$q$));
reset role;
select pg_temp.as_user(4);
set local role authenticated;
insert into t_s values ('cl_sup', pg_temp.try($q$select public.hr_employee_create_submission_claimed('a1a1a1a1-0000-4000-8000-000000000001')$q$));
reset role;
set local role anon;
insert into t_s values ('cl_anon', pg_temp.try($q$select public.hr_employee_create_submission_claimed('a1a1a1a1-0000-4000-8000-000000000001')$q$));
reset role;
select is((select v from t_s where k = 'cl_own'), 'true', '#3486 allow: an HR editor asking for the key of their own committed create gets true (catches a resent form still meeting the duplicate warning)');
select is((select v from t_s where k = 'cl_unknown'), 'false', '#3486: an unknown key is false (catches a lookup that skips the pre-checks for a first send)');
select is((select v from t_s where k = 'cl_null'), 'false', '#3486: a NULL key is false');
select is((select v from t_s where k = 'cl_other'), 'false', '#3486 deny: another HR editor''s key is false (catches one editor learning another''s create through the claim table)');
select is((select v from t_s where k = 'cl_ro'), '42501', '#3486 deny: an admin read-only on human-resources gets 42501 (catches a gate that only checks the admin tier)');
select is((select v from t_s where k = 'cl_sup'), '42501', '#3486 deny: an active supervisor with a leftover HR classification gets 42501');
select is((select v from t_s where k = 'cl_anon'), '42501', '#3486 deny: anon cannot EXECUTE the lookup');
select ok(not has_function_privilege('service_role', 'public.hr_employee_create_submission_claimed(uuid)', 'EXECUTE') and not has_function_privilege('public', 'public.hr_employee_create_submission_claimed(uuid)', 'EXECUTE')
          and has_function_privilege('authenticated', 'public.hr_employee_create_submission_claimed(uuid)', 'EXECUTE'), '#3486 catalog: EXECUTE for authenticated only');
select ok((select p.prosecdef and p.provolatile = 's' and p.proconfig @> array['search_path=""'] from pg_proc p where p.oid = 'public.hr_employee_create_submission_claimed(uuid)'::regprocedure), '#3486 catalog: SECURITY DEFINER, STABLE, search_path pinned empty');

select * from finish();
rollback;
