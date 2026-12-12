-- Proof for 20261230100300_link_profile_via_guard_code_head_office.sql, run by `supabase test db`.
--
-- Under test: public.link_profile_via_guard_code(guard code, composed name) (the self-signup link; since PR #2657 R3-B1 NOT executable by
-- `authenticated`: the arms call it as service_role, as the definer wrappers do internally) and
-- public.handle_new_user() (the auth.users insert trigger's email auto-link). K (#2482): a head-office employee linked with a blank
-- position stays head-office. Also: `backout` and the other terminal statuses are never linked, an account another employee holds is
-- refused, and the slot is decided on the locked row. Defaults mirror resolveLinkDefaults({storedType}) (lib/employees/link-defaults.ts).
-- The lock ORDER itself is exercised by the cross-session arms (scripts/sql-arms/20261230100000-account-link-delete-race.mjs).
--
-- Synthetic fixtures only (.invalid addresses, fixed UUIDs); everything rolls back.
begin;
create extension if not exists pgtap with schema extensions;
select plan(256);

create function pg_temp.a(n int) returns uuid language sql immutable as $f$ select ('c7c7c7c7-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid $f$;
create function pg_temp.e(n int) returns uuid language sql immutable as $f$ select ('c8c8c8c8-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid $f$;
create function pg_temp.acct(n int) returns uuid language plpgsql as $f$
begin
  insert into auth.users (id, email, aud, role) values (pg_temp.a(n), 'pgtap-kk-' || n || '@pgtap.invalid', 'authenticated', 'authenticated');
  return pg_temp.a(n);
end $f$;
-- an employee whose name matches 'Juan Dela Cruz'; position / employment_type are blanked after the insert (the insert trigger fills defaults)
create function pg_temp.mk(n int, p_type text, p_status text default 'on_duty', p_pos text default null, p_emp_type text default null) returns uuid language plpgsql as $f$
begin
  insert into public.employees (id, employee_type, status, guard_code, first_name, last_name)
  values (pg_temp.e(n), p_type, p_status, 'KK-' || n, 'Juan', 'Dela Cruz');
  update public.employees set position = p_pos, employment_type = p_emp_type where id = pg_temp.e(n);
  return pg_temp.e(n);
end $f$;
-- the caller: service_role with the account as JWT subject (authenticated lost EXECUTE in PR #2657, R3-B1)
create function pg_temp.call(n int, p_code text) returns text language plpgsql as $f$
declare v_r jsonb;
begin
  perform set_config('request.jwt.claims', jsonb_build_object('sub', pg_temp.a(n), 'role', 'authenticated')::text, true);
  set local role service_role;
  v_r := public.link_profile_via_guard_code(p_code, 'Juan Dela Cruz');
  reset role;
  return v_r ->> 'outcome';
end $f$;
-- run a statement as the signed-in account (authenticated) and check it raises the given SQLSTATE; the role and claims revert with the failed statement
create function pg_temp.throws_authenticated(n int, p_sql text, p_state text, p_desc text) returns text language plpgsql as $f$
declare v_got text := 'no error';
begin
  perform set_config('request.jwt.claims', jsonb_build_object('sub', pg_temp.a(n), 'role', 'authenticated')::text, true);
  set local role authenticated;
  begin
    execute p_sql;
  exception when others then
    v_got := sqlstate;
  end;
  reset role;
  return is(v_got, p_state, p_desc);
end $f$;
create function pg_temp.emp(n int) returns text language sql as $f$
  select concat_ws('|', user_id, linked_user_ids, employee_type, coalesce(position, '~'), coalesce(employment_type, '~'), status) from public.employees where id = pg_temp.e(n)
$f$;
create function pg_temp.prof(n int) returns text language sql as $f$ select status || ':' || roles::text from public.profiles where id = pg_temp.a(n) $f$;

-- ===== K: head-office employee, blank position =================================================================================
select pg_temp.acct(1); select pg_temp.mk(1, 'office');
select is(pg_temp.call(1, 'KK-1'), 'linked', 'office employee, blank position: linked');
select is((select position from public.employees where id = pg_temp.e(1)), null, 'office employee: the position stays blank (not flipped to Security Guard)');
select is((select employee_type from public.employees where id = pg_temp.e(1)), 'office', 'office employee: employee_type stays office');
select is((select employment_type from public.employees where id = pg_temp.e(1)), 'office_employee', 'office employee: employment_type is office_employee');
select is(pg_temp.prof(1), 'active:{}', 'office employee: roles are empty (head office gets no operational role)');

-- ===== defaults, mirroring resolveLinkDefaults(storedType) ====================================================================
-- R1-B4 / R2-B2: an unclaimed SA / supervisor is held for an admin, whatever its position or roster title (no elevated roles on a self-typed
-- name)
select pg_temp.acct(2); select pg_temp.mk(2, 'sa');
create temp table t_na2 as select pg_temp.emp(2) as e, pg_temp.prof(2) as p;
select is(pg_temp.call(2, 'KK-2'), 'needs_admin_link', 'sa, blank position, no roster: needs_admin_link');
select is(pg_temp.emp(2) = (select e from t_na2) and pg_temp.prof(2) = (select p from t_na2) and pg_temp.prof(2) like 'pending:%', true, 'sa, blank position, no roster: nothing written, the profile stays pending');

select pg_temp.acct(3); select pg_temp.mk(3, 'supervisor');
create temp table t_na3 as select pg_temp.emp(3) as e, pg_temp.prof(3) as p;
select is(pg_temp.call(3, 'KK-3'), 'needs_admin_link', 'supervisor, blank position, no roster: needs_admin_link');
select is(pg_temp.emp(3) = (select e from t_na3) and pg_temp.prof(3) = (select p from t_na3) and pg_temp.prof(3) like 'pending:%', true, 'supervisor, blank position, no roster: nothing written, the profile stays pending');
select pg_temp.acct(4); select pg_temp.mk(4, 'supervisor');
insert into public.clients (id, name) values ('c9c9c9c9-0000-4000-8000-000000000001', 'pgTAP KK client');
insert into public.detachments (id, name, area, city, client_id, start_date) values
  ('ca000000-0000-4000-8000-000000000001', 'pgTAP KK D1', 'NCR', 'Pgtap City', 'c9c9c9c9-0000-4000-8000-000000000001', '2025-01-01'),
  ('ca000000-0000-4000-8000-000000000002', 'pgTAP KK D2', 'NCR', 'Pgtap City', 'c9c9c9c9-0000-4000-8000-000000000001', '2025-01-01');
alter table public.detachment_supervisors disable trigger user;
insert into public.detachment_supervisors (detachment_id, employee_id, position) values ('ca000000-0000-4000-8000-000000000001', pg_temp.e(4), 'Supervisor Reliever');
alter table public.detachment_supervisors enable trigger user;
create temp table t_na4 as select pg_temp.emp(4) as e, pg_temp.prof(4) as p;
select is(pg_temp.call(4, 'KK-4'), 'needs_admin_link', 'supervisor with roster Supervisor Reliever: needs_admin_link');
select is(pg_temp.emp(4) = (select e from t_na4) and pg_temp.prof(4) = (select p from t_na4) and pg_temp.prof(4) like 'pending:%', true, 'supervisor with a roster title: nothing written, the profile stays pending');
select pg_temp.acct(12); select pg_temp.mk(12, 'sa', 'on_duty', 'Security Assistant', 'field_employee');
create temp table t_na12 as select pg_temp.emp(12) as e, pg_temp.prof(12) as p;
select is(pg_temp.call(12, 'KK-12'), 'needs_admin_link', 'sa with a filled position: needs_admin_link');
select is(pg_temp.emp(12) = (select e from t_na12) and pg_temp.prof(12) = (select p from t_na12) and pg_temp.prof(12) like 'pending:%', true, 'sa with a filled position: nothing written, the profile stays pending');

select pg_temp.acct(5); select pg_temp.mk(5, 'guard');
alter table public.detachment_supervisors disable trigger user;
insert into public.detachment_supervisors (detachment_id, employee_id, position) values ('ca000000-0000-4000-8000-000000000001', pg_temp.e(5), 'CCTV');
alter table public.detachment_supervisors enable trigger user;
select pg_temp.call(5, 'KK-5');
select is((select position || '|' || employee_type from public.employees where id = pg_temp.e(5)), 'CCTV|guard', 'guard + roster CCTV: position CCTV kept (guard-class)');
select pg_temp.acct(6); select pg_temp.mk(6, 'guard');
alter table public.detachment_supervisors disable trigger user;
insert into public.detachment_supervisors (detachment_id, employee_id, position) values ('ca000000-0000-4000-8000-000000000001', pg_temp.e(6), 'Safety Marshal');
alter table public.detachment_supervisors enable trigger user;
select pg_temp.call(6, 'KK-6');
select is((select position from public.employees where id = pg_temp.e(6)), 'Safety Marshal', 'guard + roster Safety Marshal: kept (guard-class)');
select pg_temp.acct(7); select pg_temp.mk(7, 'guard');
alter table public.detachment_supervisors disable trigger user;
insert into public.detachment_supervisors (detachment_id, employee_id, position) values
  ('ca000000-0000-4000-8000-000000000001', pg_temp.e(7), 'Supervisor'), ('ca000000-0000-4000-8000-000000000002', pg_temp.e(7), 'CCTV');
alter table public.detachment_supervisors enable trigger user;
select pg_temp.call(7, 'KK-7');
select is((select position || '|' || employee_type from public.employees where id = pg_temp.e(7)), 'Security Guard|guard', 'guard + top-ranked roster Supervisor: ignored (wrong class), Security Guard (the single top-ranked title decides, as TS)');
select pg_temp.acct(8); select pg_temp.mk(8, 'guard');
alter table public.detachment_supervisors disable trigger user;
insert into public.detachment_supervisors (detachment_id, employee_id, position) values ('ca000000-0000-4000-8000-000000000001', pg_temp.e(8), 'Asst. Detachment Commander');
alter table public.detachment_supervisors enable trigger user;
select pg_temp.call(8, 'KK-8');
select is((select position from public.employees where id = pg_temp.e(8)), 'Security Guard', 'a legacy roster spelling is canonicalised first (Asst. Detachment Commander is supervisor-class, ignored for a guard)');
-- detachment_supervisors.position is free text (no CHECK or enum), so a title outside POSITION_TO_TYPE can be on a roster.
select pg_temp.acct(11); select pg_temp.mk(11, 'guard');
alter table public.detachment_supervisors disable trigger user;
insert into public.detachment_supervisors (detachment_id, employee_id, position) values ('ca000000-0000-4000-8000-000000000001', pg_temp.e(11), 'Gate Marshal');
alter table public.detachment_supervisors enable trigger user;
select pg_temp.call(11, 'KK-11');
select is((select position || '|' || employee_type from public.employees where id = pg_temp.e(11)), 'Gate Marshal|guard', 'unknown roster title: class falls back to the stored type, so it is kept (as TS)');
select pg_temp.acct(9); select pg_temp.mk(9, 'guard', 'on_duty', 'Reliever', 'field_employee'); select pg_temp.call(9, 'KK-9');
select is(pg_temp.emp(9), pg_temp.a(9) || '|{}|guard|Reliever|field_employee|on_duty', 'a non-blank position and employment_type are never overwritten');
select pg_temp.acct(10); select pg_temp.mk(10, 'guard', 'on_duty', 'Administrator'); select pg_temp.call(10, 'KK-10');
select is((select employment_type from public.employees where id = pg_temp.e(10)), 'office_employee', 'a blank employment_type follows the stored office title (Administrator -> office_employee)');

-- ===== P1-6: authenticated deny, state unchanged (each fails first today where marked) =========================================
select pg_temp.acct(20); select pg_temp.mk(20, 'guard', 'backout');
create temp table t_b as select pg_temp.emp(20) as e, pg_temp.prof(20) as p;
select is(pg_temp.call(20, 'KK-20'), 'no_match', 'employee in backout: no_match');
select is(pg_temp.emp(20) = (select e from t_b) and pg_temp.prof(20) = (select p from t_b) and (select p from t_b) like 'pending:%', true,
          'employee in backout: the profile stays pending and the employee row is identical');
create function pg_temp.terminal_outcomes() returns text language plpgsql as $f$
declare v_s text; v_n int := 30; v_out text[] := '{}';
begin
  foreach v_s in array array['dismissed', 'resigned', 'awol_permanent', 'deceased'] loop
    v_n := v_n + 1;
    perform pg_temp.acct(v_n); perform pg_temp.mk(v_n, 'guard', v_s);
    v_out := v_out || pg_temp.call(v_n, 'KK-' || v_n);
  end loop;
  return array_to_string(v_out, ',');
end $f$;
select is(pg_temp.terminal_outcomes(), 'no_match,no_match,no_match,no_match', 'dismissed, resigned, awol_permanent, deceased: no_match (regression guards)');
select pg_temp.acct(40); select pg_temp.acct(41);
select pg_temp.mk(40, 'guard'); select pg_temp.mk(41, 'guard');
update public.employees set linked_user_ids = array[pg_temp.a(40)] where id = pg_temp.e(41);
create temp table t_h as select pg_temp.emp(40) as e, pg_temp.prof(40) as p;
select is(pg_temp.call(40, 'KK-40'), 'already_linked_elsewhere', 'account already held by another employee: already_linked_elsewhere');
select is(pg_temp.emp(40) = (select e from t_h) and pg_temp.prof(40) = (select p from t_h), true, 'already_linked_elsewhere: the profile stays pending and the employee row is identical');
select pg_temp.acct(42); select pg_temp.acct(43); select pg_temp.mk(42, 'guard');
update public.employees set user_id = pg_temp.a(43) where id = pg_temp.e(42);
create temp table t_s as select pg_temp.emp(42) as e, pg_temp.prof(42) as p;
select is(pg_temp.call(42, 'KK-42'), 'name_mismatch', 'slot already taken by another account: name_mismatch (today''s outcome)');
select is(pg_temp.emp(42) = (select e from t_s) and pg_temp.prof(42) = (select p from t_s), true, 'slot taken: the profile stays pending and the employee row is identical');
select pg_temp.acct(44); select pg_temp.mk(44, 'guard');
select is(pg_temp.call(44, 'KK-44'), 'linked', 'a plain guard still links (the allow case next to the denies)');
select is(pg_temp.emp(44), pg_temp.a(44) || '|{}|guard|Security Guard|field_employee|on_duty', 'plain guard: Security Guard, field_employee, type guard');
select is(pg_temp.call(44, 'KK-44'), 'already_active', 'a second call for the now-active account: already_active');

-- Sign-ups below arrive CONFIRMED (Google / admin-created): since 20270116150000 an unconfirmed one links only on confirmation (#2534).
-- ===== handle_new_user (auth.users insert auto-link by email) =================================================================
-- the signup trigger creates the profile and may link: matched by email on a numeric guard code, slot chosen on the locked row
select pg_temp.mk(50, 'guard'); update public.employees set email = 'pgtap-kk-hn50@pgtap.invalid', guard_code = '90050' where id = pg_temp.e(50);
select pg_temp.acct(51); update public.profiles set status = 'active', roles = array['guard'] where id = pg_temp.a(51);
update public.employees set user_id = pg_temp.a(51) where id = pg_temp.e(50);
insert into auth.users (id, email, aud, role, email_confirmed_at) values (pg_temp.a(52), 'pgtap-kk-hn50@pgtap.invalid', 'authenticated', 'authenticated', now());
select is((select user_id || '|' || linked_user_ids::text from public.employees where id = pg_temp.e(50)), pg_temp.a(51) || '|{' || pg_temp.a(52) || '}',
          'handle_new_user, slot taken by account A: the new account B is appended as an alias, A stays primary');
select is(pg_temp.prof(52), 'active:{guard}', 'handle_new_user: B is active with the guard roles');
select is(pg_temp.prof(51), 'active:{guard}', 'handle_new_user: A stays active');
select pg_temp.mk(53, 'guard'); update public.employees set email = 'pgtap-kk-hn53@pgtap.invalid', guard_code = '90053' where id = pg_temp.e(53);
insert into auth.users (id, email, aud, role, email_confirmed_at) values (pg_temp.a(54), 'pgtap-kk-hn53@pgtap.invalid', 'authenticated', 'authenticated', now());
select is((select user_id::text from public.employees where id = pg_temp.e(53)), pg_temp.a(54)::text, 'handle_new_user, slot empty: B becomes primary');
select pg_temp.mk(55, 'office'); update public.employees set email = 'pgtap-kk-hn55@pgtap.invalid', guard_code = '90055' where id = pg_temp.e(55);
insert into auth.users (id, email, aud, role, email_confirmed_at) values (pg_temp.a(56), 'pgtap-kk-hn55@pgtap.invalid', 'authenticated', 'authenticated', now());
select is(pg_temp.prof(56), 'active:{}', 'handle_new_user: an office employee matched by email gets empty roles');
-- terminal statuses matched by email (numeric and non-numeric codes): no link, profile stays pending, employee unchanged
create function pg_temp.hn_terminal() returns text language plpgsql as $f$
declare v_s text; v_n int := 60; v_out text[] := '{}'; v_code text;
begin
  foreach v_s in array array['backout', 'dismissed', 'resigned', 'awol_permanent', 'deceased'] loop
    v_n := v_n + 1;
    perform pg_temp.mk(v_n, 'guard', v_s);
    v_code := case when v_n % 2 = 0 then 'NONNUM-' || v_n else (90000 + v_n)::text end;
    update public.employees set email = 'pgtap-kk-hn' || v_n || '@pgtap.invalid', guard_code = v_code where id = pg_temp.e(v_n);
    insert into auth.users (id, email, aud, role, email_confirmed_at) values (pg_temp.a(v_n), 'pgtap-kk-hn' || v_n || '@pgtap.invalid', 'authenticated', 'authenticated', now());
    v_out := v_out || ((select status from public.profiles where id = pg_temp.a(v_n)) || '/' || (select coalesce(user_id::text, '-') || (linked_user_ids)::text from public.employees where id = pg_temp.e(v_n)));
  end loop;
  return array_to_string(v_out, ',');
end $f$;
select is(pg_temp.hn_terminal(), 'pending/-{},pending/-{},pending/-{},pending/-{},pending/-{}',
          'handle_new_user: an employee in backout (and each other terminal status) matched by email: no link, profile stays pending, employee unchanged');

-- R1-B6: one address on two employee rows (a resigned higher-code row and an older on-duty row): ambiguous, so no auto-link
select pg_temp.mk(80, 'guard'); select pg_temp.mk(81, 'guard', 'resigned');
alter table public.employees disable trigger trg_check_employee_email_uniqueness;
update public.employees set email = 'pgtap-kk-hn80@pgtap.invalid', guard_code = '90080' where id = pg_temp.e(80);
update public.employees set email = 'pgtap-kk-hn80@pgtap.invalid', guard_code = '90081' where id = pg_temp.e(81);
alter table public.employees enable trigger trg_check_employee_email_uniqueness;
create temp table t_sh as select pg_temp.emp(80) as e80, pg_temp.emp(81) as e81;
insert into auth.users (id, email, aud, role, email_confirmed_at) values (pg_temp.a(82), 'pgtap-kk-hn80@pgtap.invalid', 'authenticated', 'authenticated', now());
select is((select status from public.profiles where id = pg_temp.a(82)), 'pending', 'handle_new_user: an address on two employee rows (one resigned with the higher code): the login stays pending');
select is(pg_temp.emp(80) = (select e80 from t_sh) and pg_temp.emp(81) = (select e81 from t_sh), true, 'shared address: neither employee row was written (the older on-duty row did not win)');
-- R2-B3: the same shared address, but the resigned row's alias copy is padded and upper-cased (the uniqueness trigger treats it as the
-- same address): still ambiguous, so the on-duty row is not auto-linked
select pg_temp.mk(87, 'guard'); select pg_temp.mk(88, 'guard', 'resigned');
alter table public.employees disable trigger trg_check_employee_email_uniqueness;
update public.employees set email = 'pgtap-kk-hn87@pgtap.invalid', guard_code = '90087' where id = pg_temp.e(87);
update public.employees set emails = array['  PGTAP-KK-HN87@pgtap.invalid '], guard_code = '90088' where id = pg_temp.e(88);
alter table public.employees enable trigger trg_check_employee_email_uniqueness;
create temp table t_pad as select pg_temp.emp(87) as e87, pg_temp.emp(88) as e88;
insert into auth.users (id, email, aud, role, email_confirmed_at) values (pg_temp.a(89), 'pgtap-kk-hn87@pgtap.invalid', 'authenticated', 'authenticated', now());
select is((select status from public.profiles where id = pg_temp.a(89)), 'pending', 'handle_new_user: a shared address whose second copy is padded / upper-cased: the login stays pending');
select is(pg_temp.emp(87) = (select e87 from t_pad) and pg_temp.emp(88) = (select e88 from t_pad), true, 'padded shared address: neither employee row was written');
-- R3-B2: a supervisor whose only stored address is space-padded is not auto-linked by a sign-up with the trimmed address (the
-- trimmed identity decides ambiguity only; the link matches exactly, as before this change)
select pg_temp.mk(90, 'supervisor', 'on_duty', 'Supervisor');
update public.employees set email = '  pgtap-kk-hn90@pgtap.invalid ', guard_code = '90090' where id = pg_temp.e(90);
create temp table t_p90 as select pg_temp.emp(90) as e90;
insert into auth.users (id, email, aud, role, email_confirmed_at) values (pg_temp.a(91), 'pgtap-kk-hn90@pgtap.invalid', 'authenticated', 'authenticated', now());
select is((select status from public.profiles where id = pg_temp.a(91)), 'pending', 'handle_new_user: a padded-only stored address does not auto-link a supervisor');
select is(pg_temp.emp(90) = (select e90 from t_p90), true, 'padded-only address: the supervisor row was not written');
-- R1-B7: an alias array holding a NULL element must not turn the membership test into NULL (zero rows written, profile activated anyway)
select pg_temp.mk(83, 'guard'); update public.employees set email = 'pgtap-kk-hn83@pgtap.invalid', guard_code = '90083' where id = pg_temp.e(83);
select pg_temp.acct(84); update public.profiles set status = 'active', roles = array['guard'] where id = pg_temp.a(84);
update public.employees set user_id = pg_temp.a(84), linked_user_ids = array[null]::uuid[] where id = pg_temp.e(83);
insert into auth.users (id, email, aud, role, email_confirmed_at) values (pg_temp.a(85), 'pgtap-kk-hn83@pgtap.invalid', 'authenticated', 'authenticated', now());
select is((select linked_user_ids @> array[pg_temp.a(85)] from public.employees where id = pg_temp.e(83)), true, 'handle_new_user: the new account is appended as an alias even when linked_user_ids holds a NULL element');
select is(pg_temp.prof(85), 'active:{guard}', 'handle_new_user: and the profile is active because the employee holds it');
-- R1-B5: an inactive login linked to its (reinstated) employee does not reactivate itself through self-signup
select pg_temp.acct(86); select pg_temp.mk(86, 'guard');
update public.employees set user_id = pg_temp.a(86) where id = pg_temp.e(86);
update public.profiles set status = 'inactive', roles = array[]::text[] where id = pg_temp.a(86);
create temp table t_in as select pg_temp.emp(86) as e, pg_temp.prof(86) as p;
select is(pg_temp.call(86, 'KK-86'), 'inactive', 'an inactive login calling the guard-code link: inactive, not linked');
-- R2-B4: the inactive caller is still counted by the rate limiter (it can submit the form any number of times)
select is((select sum(count)::int from public.rate_limit_buckets where bucket_key = 'profile_link:' || pg_temp.a(86)::text), 1, 'inactive login: the attempt was counted by the profile_link rate limiter');
select is(pg_temp.emp(86) = (select e from t_in) and pg_temp.prof(86) = (select p from t_in) and pg_temp.prof(86) = 'inactive:{}', true, 'inactive login: still inactive with no roles, employee row identical');

-- ===== grants and bindings (unchanged) ===========================================================================================
select is(has_function_privilege('authenticated', 'public.link_profile_via_guard_code(text,text)', 'EXECUTE'), false, 'authenticated may NOT call link_profile_via_guard_code (R3-B1: it trusts the claim it is given)');
select is(has_function_privilege('service_role', 'public.link_profile_via_guard_code(text,text)', 'EXECUTE'), true, 'service_role may call it');
select is(has_function_privilege('anon', 'public.link_profile_via_guard_code(text,text)', 'EXECUTE'), false, 'anon may not call it');
select is((select count(*)::int from pg_proc p, aclexplode(p.proacl) a where p.oid = 'public.link_profile_via_guard_code(text,text)'::regprocedure and a.grantee = 0), 0, 'no PUBLIC grant on it');
select is((select prosecdef from pg_proc where proname = 'link_profile_via_guard_code'), true, 'link_profile_via_guard_code is still SECURITY DEFINER');
select ok((select proconfig from pg_proc where proname = 'link_profile_via_guard_code') @> array['search_path=public'], 'its search_path pin is carried');
select is(has_function_privilege('authenticated', 'public.handle_new_user()', 'EXECUTE') or has_function_privilege('anon', 'public.handle_new_user()', 'EXECUTE'), false, 'handle_new_user stays closed to authenticated and anon');
select is(has_function_privilege('service_role', 'public.handle_new_user()', 'EXECUTE'), true, 'handle_new_user stays open to service_role');
select is((select prosecdef from pg_proc where proname = 'handle_new_user'), true, 'handle_new_user is still SECURITY DEFINER');
select ok((select proconfig from pg_proc where proname = 'handle_new_user') @> array['search_path=public'], 'its search_path pin is carried');
select is((select count(*)::int from pg_trigger t where t.tgrelid = 'auth.users'::regclass and t.tgfoid = 'public.handle_new_user()'::regprocedure and t.tgenabled = 'O'), 1, 'the auth.users trigger binding is unchanged and enabled');
select ok(position('already_linked_elsewhere' in (select prosrc from pg_proc where proname = 'link_profile_via_guard_code')) > 0, 'the live body carries the new marker (a grants-only check cannot tell old from new)');
-- since 20270116150000 the email link body (and its row lock) lives in auto_link_account_by_email, which handle_new_user calls
select ok(position('FOR UPDATE' in (select prosrc from pg_proc where proname = 'auto_link_account_by_email')) > 0
          and position('auto_link_account_by_email' in (select prosrc from pg_proc where proname = 'handle_new_user')) > 0, 'handle_new_user''s email link carries FOR UPDATE');

-- ===== PR #2657: the profile-setup link step is bound to the save it follows; submit_profile_setup writes only while pending ==========
-- link_profile_for_setup(stamp): the stamp submit_profile_setup returned; the code and name come from the SAVED profile. The training-invite
-- path is link_profile_via_training_invite(token); link_profile_via_guard_code is no longer executable by authenticated.
create function pg_temp.setup(n int, p_stamp timestamptz) returns text language plpgsql as $f$
declare v_r jsonb;
begin
  perform set_config('request.jwt.claims', jsonb_build_object('sub', pg_temp.a(n), 'role', 'authenticated')::text, true);
  set local role authenticated;
  v_r := public.link_profile_for_setup(p_stamp, '{}'::jsonb);
  reset role;
  return v_r ->> 'outcome';
end $f$;
create function pg_temp.stamp(n int) returns timestamptz language sql as $f$ select profile_form_submitted_at from public.profiles where id = pg_temp.a(n) $f$;
create function pg_temp.submit(n int, p_first text, p_contact text default '09000000001') returns timestamptz language plpgsql as $f$
declare v_s timestamptz;
begin
  perform set_config('request.jwt.claims', jsonb_build_object('sub', pg_temp.a(n), 'role', 'authenticated')::text, true);
  set local role authenticated;
  v_s := public.submit_profile_setup('KK-' || n, p_first, '', 'Dela Cruz', '', p_contact);
  reset role;
  return v_s;
end $f$;
-- the invite step, as the signed-in guard
create function pg_temp.invite(n int, p_token text) returns jsonb language plpgsql as $f$
declare v_r jsonb;
begin
  perform set_config('request.jwt.claims', jsonb_build_object('sub', pg_temp.a(n), 'role', 'authenticated')::text, true);
  set local role authenticated;
  v_r := public.link_profile_via_training_invite(p_token);
  reset role;
  return v_r;
end $f$;
create function pg_temp.tok(p_raw text) returns text language sql as $f$ select encode(sha256(convert_to(p_raw, 'UTF8')), 'hex') $f$;
select pg_temp.acct(901); select pg_temp.mk(901, 'guard');
select pg_temp.acct(902); select pg_temp.mk(902, 'guard');
select pg_temp.acct(906); select pg_temp.mk(906, 'guard');
select pg_temp.acct(907); select pg_temp.mk(907, 'guard');
update public.profiles set guard_code_input = 'KK-' || (right(id::text, 3)::int), first_name = 'Juan', last_name = 'Dela Cruz', contact_number = '09000000001', profile_form_submitted_at = now()
 where id in (pg_temp.a(901), pg_temp.a(902));
select is(pg_temp.setup(901, pg_temp.stamp(901)), 'linked', 'setup step with the stamp the save returned: links the saved claim');
select is((select user_id from public.employees where id = pg_temp.e(901)), pg_temp.a(901), 'and the employee now belongs to the caller');
select is(pg_temp.setup(902, pg_temp.stamp(902) - interval '1 second'), 'stale_details', 'setup step with a stale stamp (a later correction was saved): stale_details');
select is((select user_id from public.employees where id = pg_temp.e(902)) is null and (select status from public.profiles where id = pg_temp.a(902)) = 'pending', true, 'stale_details linked nothing: employee unclaimed, profile still pending');
select is(pg_temp.setup(907, null), 'stale_details', 'setup step with no saved submission (null stamp): stale_details, nothing linked');
select is((select user_id from public.employees where id = pg_temp.e(907)) is null, true, 'and the employee is still unclaimed');
-- R4-B4: a profile stamped before the stricter save check (no contact number, or a tab-only one) is not a complete submission
select pg_temp.acct(916); select pg_temp.mk(916, 'guard'); select pg_temp.acct(917); select pg_temp.mk(917, 'guard');
update public.profiles set guard_code_input = 'KK-916', first_name = 'Juan', last_name = 'Dela Cruz', contact_number = null, profile_form_submitted_at = now() where id = pg_temp.a(916);
update public.profiles set guard_code_input = 'KK-917', first_name = 'Juan', last_name = 'Dela Cruz', contact_number = E'\t', profile_form_submitted_at = now() where id = pg_temp.a(917);
select is(pg_temp.setup(916, pg_temp.stamp(916)), 'stale_details', 'setup step with a stamped profile that has no contact number: stale_details');
select is(pg_temp.setup(917, pg_temp.stamp(917)), 'stale_details', 'setup step with a stamped profile whose contact number is a tab: stale_details');
select is((select count(*)::int from public.employees where id in (pg_temp.e(916), pg_temp.e(917)) and user_id is not null), 0, 'and neither employee was linked');
-- R3-B2: the caller cannot name an employee other than the saved one
select pg_temp.acct(908); select pg_temp.mk(908, 'guard'); select pg_temp.mk(909, 'guard');
update public.profiles set guard_code_input = 'KK-908', first_name = 'Juan', last_name = 'Dela Cruz', contact_number = '09000000001', profile_form_submitted_at = now() where id = pg_temp.a(908);
select is(to_regprocedure('public.link_profile_for_setup(text,text,timestamptz)') is null, true, 'link_profile_for_setup takes no caller-supplied code or name');
select is(pg_temp.setup(908, pg_temp.stamp(908)), 'linked', 'setup step links the SAVED employee (KK-908) ...');
select is((select user_id from public.employees where id = pg_temp.e(909)) is null and (select user_id from public.employees where id = pg_temp.e(908)) = pg_temp.a(908), true, '... and not the other eligible employee (KK-909) with the same name');
select is(has_function_privilege('authenticated', 'public.link_profile_for_setup(timestamptz,jsonb)', 'EXECUTE'), true, 'authenticated may call link_profile_for_setup');
select is(has_function_privilege('anon', 'public.link_profile_for_setup(timestamptz,jsonb)', 'EXECUTE'), false, 'anon may not call link_profile_for_setup');
-- 20270116100000 creates the 2-argument function and drops the 1-argument one in the same migration, so no direct call can link without the audit row.
select is(to_regprocedure('public.link_profile_for_setup(timestamptz)') is null, true, '#2833: the 1-argument link_profile_for_setup is gone (a direct call could link with no audit row; no PGRST203 ambiguity)');
select is((select pronargdefaults from pg_proc where oid = to_regprocedure('public.link_profile_for_setup(timestamptz,jsonb)')), 0::smallint, '#2833: the 2-argument link_profile_for_setup has no default for p_audit (a default would make a 1-key PostgREST call ambiguous with any other overload)');
-- #2833: the self-link audit row is written IN the link transaction, by the function that made the link
create function pg_temp.setup_audit(n int, p_stamp timestamptz, p_audit jsonb) returns text language plpgsql as $f$
declare v_r jsonb;
begin
  perform set_config('request.jwt.claims', jsonb_build_object('sub', pg_temp.a(n), 'role', 'authenticated')::text, true);
  set local role authenticated;
  v_r := public.link_profile_for_setup(p_stamp, p_audit);
  reset role;
  return v_r ->> 'outcome';
end $f$;
create function pg_temp.selflinks(n int) returns int language sql as $f$
  select count(*)::int from public.audit_log where action = 'user.employee.link' and resource_id = pg_temp.a(n)::text
$f$;
create function pg_temp.prime(n int, p_type text) returns void language plpgsql as $f$
begin
  perform pg_temp.acct(n); perform pg_temp.mk(n, p_type);
  update public.profiles set guard_code_input = 'KK-' || n, first_name = 'Juan', last_name = 'Dela Cruz', contact_number = '09000000001', profile_form_submitted_at = now() where id = pg_temp.a(n);
end $f$;
select pg_temp.prime(930, 'guard'); select pg_temp.prime(931, 'guard'); select pg_temp.prime(932, 'guard'); select pg_temp.prime(933, 'guard'); select pg_temp.prime(934, 'office');
-- (a) a linked call: exactly one row, written by the transaction that linked, naming the caller and the stored code. Catches: a link with no trace
-- when the app's after-the-fact write is lost
select is(pg_temp.setup_audit(930, pg_temp.stamp(930), '{"ip":"203.0.113.9","user_agent":"pgtap-agent"}'), 'linked', '#2833 (a): the call with client hints links');
select is(pg_temp.selflinks(930), 1, '#2833 (a): exactly one user.employee.link row for the account');
select is((select concat_ws('|', actor_id, actor_email, actor_role, resource_type, coalesce(ip, '~'), coalesce(user_agent, '~')) from public.audit_log where action = 'user.employee.link' and resource_id = pg_temp.a(930)::text),
  concat_ws('|', pg_temp.a(930), 'pgtap-kk-930@pgtap.invalid', 'guard', 'profile', '~', '~'), '#2833 (a): the row names the caller (id, email, role as auditActorRole mirrors it) and the trusted ip / user_agent columns stay NULL (the caller picks p_audit)');
select is((select metadata from public.audit_log where action = 'user.employee.link' and resource_id = pg_temp.a(930)::text),
  jsonb_build_object('source', 'profile_setup', 'employee_id', pg_temp.e(930), 'guard_code', 'KK-930', 'client_hints', jsonb_build_object('ip', '203.0.113.9', 'user_agent', 'pgtap-agent')), '#2833 (a): metadata carries the source, the linked employee, the stored guard code and the caller-reported client_hints');
-- (b) an account an admin linked first answers already_active and gets no self-link row. Catches #2833: the admin's link shown twice
update public.profiles set status = 'active', roles = array['guard'] where id = pg_temp.a(931);
update public.employees set user_id = pg_temp.a(931) where id = pg_temp.e(931);
select is(pg_temp.setup_audit(931, pg_temp.stamp(931), '{"ip":"203.0.113.9"}'), 'already_active', '#2833 (b): an account an admin linked first: already_active');
select is(pg_temp.selflinks(931), 0, '#2833 (b): ... and no self-link row (the admin''s link is not ours to claim)');
-- (c) a non-link outcome writes nothing
select is(pg_temp.setup_audit(932, pg_temp.stamp(932) - interval '1 second', '{"ip":"203.0.113.9"}'), 'stale_details', '#2833 (c): a stale stamp: stale_details');
select is(pg_temp.selflinks(932), 0, '#2833 (c): ... and no audit row');
-- (d) the actor is never taken from p_audit (authenticated may call the RPC directly)
select is(pg_temp.setup_audit(933, pg_temp.stamp(933), jsonb_build_object('actor_id', pg_temp.a(930), 'actor_email', 'forged@pgtap.invalid', 'actor_role', 'super_admin', 'ip', '203.0.113.7')), 'linked', '#2833 (d): a call whose p_audit names another actor still links its own caller');
select is((select concat_ws('|', actor_id, actor_email, actor_role, coalesce(ip, '~'), coalesce(user_agent, '~')) from public.audit_log where action = 'user.employee.link' and resource_id = pg_temp.a(933)::text),
  concat_ws('|', pg_temp.a(933), 'pgtap-kk-933@pgtap.invalid', 'guard', '~', '~'), '#2833 (d): the row names the caller, not the forged actor, email or role, and the caller-chosen ip never reaches the ip column');
select is((select metadata -> 'client_hints' from public.audit_log where action = 'user.employee.link' and resource_id = pg_temp.a(933)::text), '{"ip":"203.0.113.7"}'::jsonb, '#2833 (d): only ip / user_agent are read from p_audit, and kept as caller-reported client_hints');
select is(pg_temp.selflinks(930), 1, '#2833 (d): the forged actor''s own history gained no row');
-- a head-office login has no operational role: auditActorRole([]) is 'anonymous', mirrored; an explicit null p_audit is accepted
select is(pg_temp.setup_audit(934, pg_temp.stamp(934), null), 'linked', '#2833: a call with a null p_audit links');
select is((select actor_role || '|' || coalesce(ip, '~') from public.audit_log where action = 'user.employee.link' and resource_id = pg_temp.a(934)::text), 'anonymous|~', '#2833: a login with no roles logs as anonymous, null client hints');
select is((select metadata ? 'client_hints' from public.audit_log where action = 'user.employee.link' and resource_id = pg_temp.a(934)::text), false, '#2833: no client hints sent, no client_hints key');
-- R3-B1: the legacy linker is closed to authenticated (grant checks above); a real call is refused
select pg_temp.acct(910); select pg_temp.mk(910, 'guard');
select pg_temp.throws_authenticated(910, $q$select public.link_profile_via_guard_code('KK-910', 'Juan Dela Cruz')$q$, '42501', 'a direct authenticated call to link_profile_via_guard_code is refused');
select is((select user_id from public.employees where id = pg_temp.e(910)) is null, true, 'and linked nothing');
-- the invite entry point
select is(has_function_privilege('authenticated', 'public.link_profile_via_training_invite(text)', 'EXECUTE'), true, 'authenticated may call link_profile_via_training_invite');
select is(has_function_privilege('anon', 'public.link_profile_via_training_invite(text)', 'EXECUTE'), false, 'anon may not call link_profile_via_training_invite');
select pg_temp.acct(911); select pg_temp.mk(911, 'guard');
select pg_temp.acct(912); select pg_temp.mk(912, 'guard');
select pg_temp.acct(913); select pg_temp.mk(913, 'guard');
select pg_temp.acct(914); select pg_temp.mk(914, 'guard');
-- sent_to is the invited login (R4-B1): 911's own address for its invite, 914's for the dead ones it probes
insert into public.training_invites (employee_id, token_hash, sent_to, expires_at, consumed_at) values
  (pg_temp.e(911), pg_temp.tok('raw-valid-911'), ' PGTAP-KK-911@pgtap.invalid ', now() + interval '1 day', null),
  (pg_temp.e(912), pg_temp.tok('raw-expired-912'), 'pgtap-kk-914@pgtap.invalid', now() - interval '1 day', null),
  (pg_temp.e(913), pg_temp.tok('raw-consumed-913'), 'pgtap-kk-914@pgtap.invalid', now() + interval '1 day', now() - interval '1 hour'),
  (pg_temp.e(913), pg_temp.tok('raw-consumed-expired-913'), 'pgtap-kk-914@pgtap.invalid', now() - interval '1 day', now() - interval '2 days');
-- R4-B1 deny: another login holding a valid token links nothing and leaves the invite unconsumed; an invite with no sent_to is refused for everyone
select is(pg_temp.invite(914, 'raw-valid-911')->>'outcome', 'invalid', 'invite step by a login other than the invited one: invalid');
select is((select user_id from public.employees where id = pg_temp.e(911)) is null and (select consumed_at from public.training_invites where token_hash = pg_temp.tok('raw-valid-911')) is null, true, 'and nothing linked, invite still unconsumed');
select pg_temp.acct(918); select pg_temp.mk(918, 'guard');
insert into public.training_invites (employee_id, token_hash, sent_to, expires_at) values (pg_temp.e(918), pg_temp.tok('raw-nosentto-918'), null, now() + interval '1 day');
select is(pg_temp.invite(918, 'raw-nosentto-918')->>'outcome', 'invalid', 'invite step on an invite with no sent_to: invalid even for the employee''s own login');
select is((select user_id from public.employees where id = pg_temp.e(918)) is null, true, 'and nothing linked');
select is(pg_temp.invite(914, 'raw-unknown')->>'outcome', 'invalid', 'invite step with an unknown token: invalid');
select is(pg_temp.invite(914, 'raw-expired-912')->>'outcome', 'invalid', 'invite step with an expired token: invalid');
select is(pg_temp.invite(914, 'raw-consumed-913')->>'outcome', 'already_consumed', 'invite step with a consumed token: already_consumed');
select is(pg_temp.invite(914, 'raw-consumed-expired-913')->>'outcome', 'already_consumed', 'invite step with a consumed AND expired token: already_consumed (consumed is checked first)');
select is((select count(*)::int from public.employees where user_id = pg_temp.a(914) or id in (pg_temp.e(912), pg_temp.e(913)) and user_id is not null), 0, 'and none of those linked anything');
-- a stamped pending profile whose STORED claim differs from the invited employee (a mistyped code) still links by the invite
update public.profiles set guard_code_input = 'TYPO-911', first_name = 'Juana', last_name = 'Cruz', profile_form_submitted_at = now() where id = pg_temp.a(911);
select is(pg_temp.invite(911, 'raw-valid-911')->>'outcome', 'linked', 'invite step with a valid token links the invited employee, whatever claim the profile stored');
select is((select user_id from public.employees where id = pg_temp.e(911)), pg_temp.a(911), 'the invite''s own employee now belongs to the caller');
select is((select consumed_at from public.training_invites where token_hash = pg_temp.tok('raw-valid-911')) is not null, true, 'R4-B2: the same transaction marked the invite consumed');
select is(pg_temp.invite(911, 'raw-valid-911')->>'outcome', 'already_consumed', 'R4-B2: a second redemption answers already_consumed');
-- R4-B2: an already-active login that HOLDS the invited employee, redeeming a valid invite, also consumes it
select pg_temp.acct(919); select pg_temp.mk(919, 'guard');
update public.profiles set status = 'active' where id = pg_temp.a(919);
update public.employees set user_id = pg_temp.a(919) where id = pg_temp.e(919);
insert into public.training_invites (employee_id, token_hash, sent_to, expires_at) values (pg_temp.e(919), pg_temp.tok('raw-active-919'), 'pgtap-kk-919@pgtap.invalid', now() + interval '1 day');
select is(pg_temp.invite(919, 'raw-active-919')->>'outcome', 'already_active', 'invite step by an already-active login: already_active');
select is((select consumed_at from public.training_invites where token_hash = pg_temp.tok('raw-active-919')) is not null, true, 'and that invite is consumed');
-- R5-B1: an active login that holds a DIFFERENT employee consumes nothing (the funnel reads consumed_at as linked) and links nothing; the invite
-- is expired instead, so its sign-in link dies and the employee is back in the re-invite list (unconsumed + expired)
select pg_temp.acct(923); select pg_temp.mk(923, 'guard'); select pg_temp.mk(924, 'guard');
update public.profiles set status = 'active' where id = pg_temp.a(923);
update public.employees set user_id = pg_temp.a(923) where id = pg_temp.e(923);
insert into public.training_invites (employee_id, token_hash, sent_to, expires_at) values (pg_temp.e(924), pg_temp.tok('raw-active-other-924'), 'pgtap-kk-923@pgtap.invalid', now() + interval '1 day');
select is(pg_temp.invite(923, 'raw-active-other-924')->>'outcome', 'already_active', 'R5-B1: invite for another employee redeemed by an active login: already_active');
select is((select consumed_at is null and expires_at <= clock_timestamp() from public.training_invites where token_hash = pg_temp.tok('raw-active-other-924')), true, 'and that invite is NOT consumed but expired');
select is((select user_id from public.employees where id = pg_temp.e(924)) is null, true, 'and the invited employee is not linked');
-- R1-B1: an active login that already HOLDS the invited employee (linked by email at createUser) consumes the invite even when the employee
-- has no guard code, so the sign-in link stops minting; nothing else about the employee changes
select pg_temp.acct(990); select pg_temp.mk(990, 'guard');
update public.profiles set status = 'active' where id = pg_temp.a(990);
update public.employees set user_id = pg_temp.a(990), guard_code = null where id = pg_temp.e(990);
create temp table pg_temp_emp_990 as select pg_temp.emp(990) as before;
insert into public.training_invites (employee_id, token_hash, sent_to, expires_at) values (pg_temp.e(990), pg_temp.tok('raw-active-blank-990'), 'pgtap-kk-990@pgtap.invalid', now() + interval '1 day');
select is(pg_temp.invite(990, 'raw-active-blank-990')->>'outcome', 'already_active', 'R1-B1: active holder of an employee with no guard code: already_active (not error)');
select is((select consumed_at from public.training_invites where token_hash = pg_temp.tok('raw-active-blank-990')) is not null, true, 'and that invite is consumed');
select is(pg_temp.emp(990), (select before from pg_temp_emp_990), 'and the employee row is unchanged');
-- R2-B1: an active login that holds a DIFFERENT employee, invited to an employee with NO guard code, is decided under the profile lock before the
-- code check: already_active, the invite expired (not consumed), nothing linked. Otherwise the blank code answered 'error' and left the invite live
select pg_temp.acct(975); select pg_temp.mk(975, 'guard'); select pg_temp.mk(976, 'guard');
update public.profiles set status = 'active' where id = pg_temp.a(975);
update public.employees set user_id = pg_temp.a(975) where id = pg_temp.e(975);
update public.employees set guard_code = null where id = pg_temp.e(976);
insert into public.training_invites (employee_id, token_hash, sent_to, expires_at) values (pg_temp.e(976), pg_temp.tok('raw-active-other-blank-976'), 'pgtap-kk-975@pgtap.invalid', now() + interval '1 day');
select is(pg_temp.invite(975, 'raw-active-other-blank-976')->>'outcome', 'already_active', 'R2-B1: active non-holder invited to an employee with no guard code: already_active (not error)');
select is((select consumed_at is null and expires_at <= clock_timestamp() from public.training_invites where token_hash = pg_temp.tok('raw-active-other-blank-976')), true, 'and that invite is NOT consumed but expired');
select is((select user_id from public.employees where id = pg_temp.e(976)) is null, true, 'and the invited employee is not linked');
-- #2740 (rewrite of the R4-B3 twin test): the invite names its employee by id, so an invited employee whose stored code has a trailing space no longer
-- depends on the code lookup: it links the INVITED row (920), never its twin 'KK-920' (921), consumes the invite and raises nothing
select pg_temp.acct(920);
insert into public.employees (id, employee_type, status, guard_code, first_name, last_name) values
  (pg_temp.e(920), 'guard', 'on_duty', 'KK-920 ', 'Juan', 'Dela Cruz'),
  (pg_temp.e(921), 'guard', 'on_duty', 'KK-920', 'Juan', 'Dela Cruz');
insert into public.training_invites (employee_id, token_hash, sent_to, expires_at) values (pg_temp.e(920), pg_temp.tok('raw-twin-920'), 'pgtap-kk-920@pgtap.invalid', now() + interval '1 day');
select is(pg_temp.invite(920, 'raw-twin-920')->>'outcome', 'linked', '#2740: invite for an employee whose stored code is padded (twin with the trimmed code exists): linked, no raise');
select is((select user_id from public.employees where id = pg_temp.e(920)), pg_temp.a(920), 'and the INVITED employee (920) belongs to the caller');
select is((select user_id from public.employees where id = pg_temp.e(921)) is null and (select consumed_at from public.training_invites where token_hash = pg_temp.tok('raw-twin-920')) is not null, true, 'and the twin (921) is untouched while the invite is consumed');

-- submit_profile_setup: pending-only write, stamp returned, incomplete refused
select pg_temp.acct(903); select pg_temp.acct(904); select pg_temp.acct(905); select pg_temp.acct(915);
update public.profiles set first_name = 'Old' where id in (pg_temp.a(903), pg_temp.a(904), pg_temp.a(905));
update public.profiles set status = 'inactive' where id = pg_temp.a(904);
update public.profiles set status = 'active' where id = pg_temp.a(905);
select isnt(pg_temp.submit(903, 'New'), null::timestamptz, 'submit_profile_setup: a pending profile is updated and the stamp returned');
select is(pg_temp.submit(904, 'New'), null::timestamptz, 'submit_profile_setup: a deactivated profile gets no stamp back');
select pg_temp.submit(905, 'New');
select is((select first_name from public.profiles where id = pg_temp.a(903)), 'New', 'submit_profile_setup: a pending profile is updated');
select is((select first_name from public.profiles where id = pg_temp.a(904)), 'Old', 'submit_profile_setup: a deactivated profile is not rewritten');
select is((select first_name from public.profiles where id = pg_temp.a(905)), 'Old', 'submit_profile_setup: an active profile is not rewritten');
select is((select profile_form_submitted_at from public.profiles where id = pg_temp.a(904)) is null, true, 'and the deactivated profile gets no submission stamp');
select pg_temp.throws_authenticated(915, $q$select public.submit_profile_setup('KK-915', 'Juan', '', 'Dela Cruz', '', '   ')$q$, 'P0001', 'submit_profile_setup with a blank contact number raises');
select pg_temp.throws_authenticated(915, format($q$select public.submit_profile_setup('KK-915', 'Juan', '', 'Dela Cruz', '', %L)$q$, E' \t\n'), 'P0001', 'R4-B5: submit_profile_setup with a tab/newline-only contact number raises (as the action''s trim() does)');
select is((select count(*)::int from public.profiles where id = pg_temp.a(915) and (profile_form_submitted_at is not null or contact_number is not null or guard_code_input is not null)), 0, 'and writes nothing: no stamp, no contact, no guard code');
-- R5-B2: "blank" is JavaScript trim() whitespace for every field the RPC checks, U+FEFF (which a regex \S matches) included
select pg_temp.throws_authenticated(915, format($q$select public.submit_profile_setup(%L, 'Juan', '', 'Dela Cruz', '', '09000000001')$q$, chr(65279)), 'P0001', 'R5-B2: submit_profile_setup with a U+FEFF-only guard code raises');
select pg_temp.throws_authenticated(915, format($q$select public.submit_profile_setup('KK-915', %L, '', 'Dela Cruz', '', '09000000001')$q$, chr(65279)), 'P0001', 'R5-B2: ... a U+FEFF-only first name raises');
select pg_temp.throws_authenticated(915, format($q$select public.submit_profile_setup('KK-915', 'Juan', '', %L, '', '09000000001')$q$, chr(160) || chr(8195)), 'P0001', 'R5-B2: ... a no-break/em-space-only last name raises');
select pg_temp.throws_authenticated(915, format($q$select public.submit_profile_setup('KK-915', 'Juan', '', 'Dela Cruz', '', %L)$q$, chr(65279)), 'P0001', 'R5-B2: ... a U+FEFF-only contact number raises');
-- R2-B1: submit_profile_setup compares the stamp the form was rendered with (p_expected_stamp, text) with the stored one under the profile row
-- lock and writes nothing on a difference. NULL / absent = not checked (the old 6-argument call), '' = expect no stamp yet, else a timestamp text.
create function pg_temp.submit2(n int, p_first text, p_expect text) returns timestamptz language plpgsql as $f$
declare v_s timestamptz;
begin
  perform set_config('request.jwt.claims', jsonb_build_object('sub', pg_temp.a(n), 'role', 'authenticated')::text, true);
  set local role authenticated;
  v_s := public.submit_profile_setup('KK-' || n, p_first, '', 'Dela Cruz', '', '09000000001', p_expect);
  reset role;
  return v_s;
end $f$;
create function pg_temp.submit2_err(n int, p_first text, p_expect text) returns text language plpgsql as $f$
declare v_got text := 'no error';
begin
  begin
    perform pg_temp.submit2(n, p_first, p_expect);
  exception when others then
    v_got := sqlstate || ':' || sqlerrm;
  end;
  reset role;
  return v_got;
end $f$;
select pg_temp.acct(940); select pg_temp.acct(941); select pg_temp.acct(942);
select isnt(pg_temp.submit2(940, 'A', ''), null::timestamptz, 'R2-B1: a first save expecting no stamp yet writes and returns the stamp');
select is((select profile_form_submitted_at is not null and first_name = 'A' from public.profiles where id = pg_temp.a(940)), true, 'and the profile holds that save');
select isnt(pg_temp.submit2(940, 'B', pg_temp.stamp(940)::text), null::timestamptz, 'R2-B1: a save carrying the stored stamp writes (allow)');
select is((select first_name from public.profiles where id = pg_temp.a(940)), 'B', 'and the profile holds the second save');
create temp table r2b1_stamp as select pg_temp.stamp(940) as s;
select is(pg_temp.submit2_err(940, 'C', (select (s - interval '1 second')::text from r2b1_stamp)), 'P0001:details_changed', 'R2-B1: a save carrying an older stamp is refused with details_changed (deny)');
select is((select first_name from public.profiles where id = pg_temp.a(940)) = 'B' and pg_temp.stamp(940) = (select s from r2b1_stamp), true, 'and writes nothing: name and stamp are those of the newer save');
select is(pg_temp.submit2_err(940, 'C', ''), 'P0001:details_changed', 'R2-B1: expecting no stamp when one is stored is refused');
select is(pg_temp.submit2_err(941, 'C', (select s::text from r2b1_stamp)), 'P0001:details_changed', 'R2-B1: expecting a stamp when none is stored is refused');
select is((select count(*)::int from public.profiles where id = pg_temp.a(941) and (first_name is not null or profile_form_submitted_at is not null)), 0, 'and writes nothing for the never-submitted profile');
update public.profiles set status = 'inactive' where id = pg_temp.a(942);
select is(pg_temp.submit2_err(942, 'C', (select s::text from r2b1_stamp)), 'no error', 'R2-B1: a deactivated login with any stamp gets no signal, as before (the mismatch signal is for a pending save only)');
select is((select profile_form_submitted_at is null and first_name is null from public.profiles where id = pg_temp.a(942)), true, 'and nothing was written for it');
select is(has_function_privilege('authenticated', 'public.submit_profile_setup(text,text,text,text,text,text,text,boolean)', 'EXECUTE'), true, 'authenticated may call submit_profile_setup');
select is(has_function_privilege('anon', 'public.submit_profile_setup(text,text,text,text,text,text,text,boolean)', 'EXECUTE'), false, 'anon may not call submit_profile_setup');
select is(to_regprocedure('public.submit_profile_setup(text,text,text,text,text,text)') is null, true, 'one submit_profile_setup remains: the old 6-argument call resolves to the defaulted 8-argument one (see the 903 tests above)');
-- R3-B3: a row lock cannot serialize two FIRST saves when no profile row exists yet (nothing to lock), so submit_profile_setup also takes a per-user
-- advisory transaction lock before it reads the stamp: the second caller waits, then sees the first save's stamp and raises details_changed.
-- One session cannot interleave two calls, so the test checks that the lock is held after a save (the conflict-path refusal is the 940 tests above).
select is(exists (select 1 from pg_locks where locktype = 'advisory' and pid = pg_backend_pid() and granted and objsubid = 1
  and ((classid::bigint << 32) | objid::bigint) = hashtext('submit_profile_setup:' || pg_temp.a(940)::text)::bigint), true, 'R3-B3: submit_profile_setup holds the per-user advisory transaction lock after a save');
-- R5-B2: a profile stamped before the stricter check, with one of the four fields blank in that sense, is stale_details at link time
select pg_temp.acct(925); select pg_temp.mk(925, 'guard'); select pg_temp.acct(926); select pg_temp.mk(926, 'guard');
select pg_temp.acct(927); select pg_temp.mk(927, 'guard'); select pg_temp.acct(928); select pg_temp.mk(928, 'guard');
update public.profiles set guard_code_input = chr(65279), first_name = 'Juan', last_name = 'Dela Cruz', contact_number = '09000000001', profile_form_submitted_at = now() where id = pg_temp.a(925);
update public.profiles set guard_code_input = 'KK-926', first_name = chr(65279), last_name = 'Dela Cruz', contact_number = '09000000001', profile_form_submitted_at = now() where id = pg_temp.a(926);
update public.profiles set guard_code_input = 'KK-927', first_name = 'Juan', last_name = chr(8232), contact_number = '09000000001', profile_form_submitted_at = now() where id = pg_temp.a(927);
update public.profiles set guard_code_input = 'KK-928', first_name = 'Juan', last_name = 'Dela Cruz', contact_number = chr(65279), profile_form_submitted_at = now() where id = pg_temp.a(928);
select is(pg_temp.setup(925, pg_temp.stamp(925)), 'stale_details', 'R5-B2: setup step with a U+FEFF-only guard code: stale_details');
select is(pg_temp.setup(926, pg_temp.stamp(926)), 'stale_details', 'R5-B2: ... a U+FEFF-only first name: stale_details');
select is(pg_temp.setup(927, pg_temp.stamp(927)), 'stale_details', 'R5-B2: ... a line-separator-only last name: stale_details');
select is(pg_temp.setup(928, pg_temp.stamp(928)), 'stale_details', 'R5-B2: ... a U+FEFF-only contact number: stale_details');
select is((select count(*)::int from public.employees where id in (pg_temp.e(925), pg_temp.e(926), pg_temp.e(927), pg_temp.e(928)) and user_id is not null), 0, 'and none of those employees was linked');

-- R5-S1: the limiter's refusal text. The profile-setup action (LINK_RATE_LIMITED in app/(auth)/profile-setup/actions.ts) recognises this exact raise
-- (P0001 plus the wording; only the minute count varies) to send no admin notice. A reworded raise breaks this case; change both together.
select pg_temp.acct(950);
select public.consume_rate_limit('profile_link:' || pg_temp.a(950)::text, 3600, 20) from generate_series(1, 25);
create function pg_temp.limiter_refusal(n int) returns text language plpgsql as $f$
declare v_got text := 'no error';
begin
  perform set_config('request.jwt.claims', jsonb_build_object('sub', pg_temp.a(n), 'role', 'authenticated')::text, true);
  set local role service_role; -- authenticated no longer has EXECUTE (PR #2657 R3-B1)
  begin
    perform public.link_profile_via_guard_code('KK-950', 'Juan Dela Cruz');
  exception when others then
    v_got := sqlstate || '|' || sqlerrm;
  end;
  reset role;
  return v_got;
end $f$;
select matches(pg_temp.limiter_refusal(950), '^P0001\|Too many account-link attempts\. Please wait about \d+ minute\(s\) and try again\.$', 'a caller past the profile_link limit gets P0001 with the exact refusal text the action matches');

-- R1-B2: now() is fixed at transaction start, so an invite that expires after the transaction began (e.g. while waiting on the invite lock) is
-- still unexpired by now(); the check reads the real clock. Here the invite expires 0.2 s after insert and the redemption happens 0.5 s later.
select pg_temp.acct(994); select pg_temp.mk(994, 'guard');
insert into public.training_invites (employee_id, token_hash, sent_to, expires_at) values (pg_temp.e(994), pg_temp.tok('raw-late-994'), 'pgtap-kk-994@pgtap.invalid', clock_timestamp() + interval '0.2 seconds');
select pg_sleep(0.5);
select is(pg_temp.invite(994, 'raw-late-994')->>'outcome', 'invalid', 'R1-B2: an invite that expired after the transaction began (now() still before it) is refused: invalid');
select is((select user_id from public.employees where id = pg_temp.e(994)) is null, true, 'and nothing was linked');
-- #2740 (rewrite of the R1-B3 test): the padded twin KK-991 held by another login no longer matters, the invite names employee 991: it links 991
-- (employee_id = invite_employee_id = 991) and the twin keeps its holder. One call, its result stored once (R2-f), then the replay.
select pg_temp.acct(991); select pg_temp.acct(993);
insert into public.employees (id, employee_type, status, guard_code, first_name, last_name, user_id) values
  (pg_temp.e(991), 'guard', 'on_duty', 'KK-991 ', 'Juan', 'Dela Cruz', null),
  (pg_temp.e(992), 'guard', 'on_duty', 'KK-991', 'Juan', 'Dela Cruz', pg_temp.a(993));
insert into public.training_invites (employee_id, token_hash, sent_to, expires_at) values (pg_temp.e(991), pg_temp.tok('raw-twin-991'), 'pgtap-kk-991@pgtap.invalid', now() + interval '1 day');
create temp table t_twin991 as select pg_temp.invite(991, 'raw-twin-991') as r;
select is((select r->>'outcome' from t_twin991), 'linked', '#2740: padded twin held by another login no longer blocks the invited employee: linked');
select is((select r->>'employee_id' from t_twin991), pg_temp.e(991)::text, 'employee_id is the invited employee');
select is((select r->>'invite_employee_id' from t_twin991), pg_temp.e(991)::text, 'invite_employee_id is the invited employee');
select is((select user_id from public.employees where id = pg_temp.e(992)), pg_temp.a(993), 'and the twin keeps its own holder');
select is(pg_temp.invite(991, 'raw-twin-991')->>'outcome', 'already_consumed', 'R2-f: the replay answers already_consumed');

-- ===== #2740: training invites link by the invite's employee_id (employees with no guard code) =======================================
-- Fixtures 1001+. mkinv(emp, acct, raw): an invite for employee <emp> addressed to account <acct>'s login. nocode(n): blank the guard code.
create function pg_temp.mkinv(p_emp int, p_acct int, p_raw text) returns void language sql as $f$
  insert into public.training_invites (employee_id, token_hash, sent_to, expires_at)
  values (pg_temp.e(p_emp), pg_temp.tok(p_raw), 'pgtap-kk-' || p_acct || '@pgtap.invalid', now() + interval '1 day')
$f$;
create function pg_temp.nocode(p_n int) returns void language sql as $f$ update public.employees set guard_code = null where id = pg_temp.e(p_n) $f$;
-- true while the invite is neither consumed nor expired
create function pg_temp.live(p_raw text) returns boolean language sql as $f$
  select consumed_at is null and expires_at > clock_timestamp() from public.training_invites where token_hash = pg_temp.tok(p_raw)
$f$;
create function pg_temp.profrow(n int) returns jsonb language sql as $f$ select to_jsonb(p) from public.profiles p where id = pg_temp.a(n) $f$;
create function pg_temp.call_named(n int, p_code text, p_name text) returns jsonb language plpgsql as $f$
declare v_r jsonb;
begin
  perform set_config('request.jwt.claims', jsonb_build_object('sub', pg_temp.a(n), 'role', 'authenticated')::text, true);
  set local role service_role;
  v_r := public.link_profile_via_guard_code(p_code, p_name);
  reset role;
  return v_r;
end $f$;

-- A1: a code-less office employee links through the invite sent to their address; the wrapper is called as authenticated, the helper runs inside it
select pg_temp.acct(1001); select pg_temp.mk(1001, 'office'); select pg_temp.nocode(1001); select pg_temp.mkinv(1001, 1001, 'raw-1001');
select is(pg_temp.invite(1001, 'raw-1001')->>'outcome', 'linked', 'A1 #2740: code-less office employee redeems its invite: linked (authenticated may use the wrapper although the helper is closed to it)');
select is(pg_temp.emp(1001), pg_temp.a(1001) || '|{}|office|~|office_employee|on_duty', 'A1: the employee belongs to the caller, office_employee, position left blank');
select is(pg_temp.prof(1001), 'active:{}', 'A1: the profile is active with no roles (head office)');
select is((select consumed_at is not null from public.training_invites where token_hash = pg_temp.tok('raw-1001')), true, 'A1: the invite is consumed');
-- A2: a code-less guard-type employee
select pg_temp.acct(1002); select pg_temp.mk(1002, 'guard'); select pg_temp.nocode(1002); select pg_temp.mkinv(1002, 1002, 'raw-1002');
select is(pg_temp.invite(1002, 'raw-1002')->>'outcome', 'linked', 'A2: code-less guard-type employee: linked');
select is(pg_temp.emp(1002), pg_temp.a(1002) || '|{}|guard|Security Guard|field_employee|on_duty', 'A2: Security Guard, field_employee');
select is(pg_temp.prof(1002), 'active:{guard}', 'A2: the profile is active with the guard role');
-- A3: the profile's own name does not matter (the invited address is the proof, no name check)
select pg_temp.acct(1003); select pg_temp.mk(1003, 'guard');
update public.profiles set first_name = 'Zzyzx', last_name = 'Qwfpgj' where id = pg_temp.a(1003);
select pg_temp.mkinv(1003, 1003, 'raw-1003');
select is(pg_temp.invite(1003, 'raw-1003')->>'outcome', 'linked', 'A3: a coded employee whose name is unlike the login''s profile name: linked');

-- R2-a / R3-c: first use through handle_new_user. A code-less supervisor whose primary is held by another account, invite first, THEN the
-- auth user with the invited address: the email auto-link (unchanged) appends an alias and activates; the RPC then only consumes.
select pg_temp.acct(1005);
select pg_temp.mk(1004, 'supervisor'); select pg_temp.nocode(1004);
update public.employees set email = 'pgtap-kk-1004@pgtap.invalid', user_id = pg_temp.a(1005) where id = pg_temp.e(1004);
select pg_temp.mkinv(1004, 1004, 'raw-1004');
-- arrives CONFIRMED, as the invite's createUser (email_confirm) login does once Auth confirms it: an unconfirmed one links only on confirmation (#2534)
insert into auth.users (id, email, aud, role, email_confirmed_at) values (pg_temp.a(1004), 'pgtap-kk-1004@pgtap.invalid', 'authenticated', 'authenticated', now());
select is((select user_id || '|' || linked_user_ids::text from public.employees where id = pg_temp.e(1004)), pg_temp.a(1005) || '|{' || pg_temp.a(1004) || '}',
          'R2-a: handle_new_user at account creation appended the alias and left the primary (existing email path, unchanged)');
select is(pg_temp.prof(1004), 'active:{guard,supervisor}', 'R2-a: and activated the account with the supervisor roles (the hold binds the RPC step only)');
select is(pg_temp.invite(1004, 'raw-1004')->>'outcome', 'already_active', 'R2-a: the RPC then answers already_active');
select is((select consumed_at is not null from public.training_invites where token_hash = pg_temp.tok('raw-1004')), true, 'R2-a: and consumes the invite (the alias holds the invited employee)');

-- R2-g: an exhausted profile_link budget does not block an eligible invite, and the invite path leaves the budget untouched
select pg_temp.acct(1006); select pg_temp.mk(1006, 'guard'); select pg_temp.mkinv(1006, 1006, 'raw-1006');
select public.consume_rate_limit('profile_link:' || pg_temp.a(1006)::text, 3600, 20) from generate_series(1, 25);
create temp table t_b1006 as select sum(count)::int as n from public.rate_limit_buckets where bucket_key = 'profile_link:' || pg_temp.a(1006)::text;
select is(pg_temp.invite(1006, 'raw-1006')->>'outcome', 'linked', 'R2-g: a caller past the profile_link limit still redeems an eligible invite');
select is((select sum(count)::int from public.rate_limit_buckets where bucket_key = 'profile_link:' || pg_temp.a(1006)::text), (select n from t_b1006), 'R2-g: and the budget is unchanged');

-- R2-e: the guard-code linker still refuses a valid code with a dissimilar name (the rules moved to the helper, the name check stayed here)
select pg_temp.acct(1007); select pg_temp.mk(1007, 'guard');
create temp table t_e1007 as select pg_temp.emp(1007) as e, pg_temp.prof(1007) as p;
create temp table t_r1007 as select pg_temp.call_named(1007, 'KK-1007', 'Zzyzx Qwfpgj') as r;
select is((select r->>'outcome' from t_r1007), 'name_mismatch', 'R2-e: valid code, dissimilar name: name_mismatch');
select is((select r->>'employee_id' from t_r1007), pg_temp.e(1007)::text, 'R2-e: ... carrying that employee''s id');
select is(pg_temp.emp(1007) = (select e from t_e1007) and pg_temp.prof(1007) = (select p from t_e1007), true, 'R2-e: ... and nothing was written');

-- D1: a code-less SA / supervisor is held for an admin: employee and profile unchanged, invite neither consumed nor expired
select pg_temp.acct(1008); select pg_temp.mk(1008, 'sa'); select pg_temp.nocode(1008); select pg_temp.mkinv(1008, 1008, 'raw-1008');
select pg_temp.acct(1009); select pg_temp.mk(1009, 'supervisor'); select pg_temp.nocode(1009); select pg_temp.mkinv(1009, 1009, 'raw-1009');
create temp table t_d1 as select pg_temp.emp(1008) as e8, pg_temp.prof(1008) as p8, pg_temp.emp(1009) as e9, pg_temp.prof(1009) as p9;
select is(pg_temp.invite(1008, 'raw-1008')->>'outcome', 'needs_admin_link', 'D1: code-less SA: needs_admin_link');
select is(pg_temp.invite(1009, 'raw-1009')->>'outcome', 'needs_admin_link', 'D1: code-less supervisor: needs_admin_link');
select is(pg_temp.emp(1008) = (select e8 from t_d1) and pg_temp.prof(1008) = (select p8 from t_d1) and pg_temp.emp(1009) = (select e9 from t_d1) and pg_temp.prof(1009) = (select p9 from t_d1), true, 'D1: employees and pending profiles unchanged');
select is(pg_temp.live('raw-1008') and pg_temp.live('raw-1009'), true, 'D1: both invites stay live (neither consumed nor expired)');
-- D2: terminal statuses
select pg_temp.acct(1010); select pg_temp.mk(1010, 'office', 'resigned'); select pg_temp.nocode(1010); select pg_temp.mkinv(1010, 1010, 'raw-1010');
select pg_temp.acct(1011); select pg_temp.mk(1011, 'guard', 'backout'); select pg_temp.nocode(1011); select pg_temp.mkinv(1011, 1011, 'raw-1011');
create temp table t_d2 as select pg_temp.emp(1010) as e0, pg_temp.prof(1010) as p0, pg_temp.emp(1011) as e1, pg_temp.prof(1011) as p1;
select is(pg_temp.invite(1010, 'raw-1010')->>'outcome' || ',' || (pg_temp.invite(1011, 'raw-1011')->>'outcome'), 'no_match,no_match', 'D2: resigned and backout employees: no_match');
select is(pg_temp.emp(1010) = (select e0 from t_d2) and pg_temp.prof(1010) = (select p0 from t_d2) and pg_temp.emp(1011) = (select e1 from t_d2) and pg_temp.prof(1011) = (select p1 from t_d2), true, 'D2: employees and profiles unchanged');
select is(pg_temp.live('raw-1010') and pg_temp.live('raw-1011'), true, 'D2: both invites stay live');
-- D3: a pending login that already holds another employee
select pg_temp.acct(1012); select pg_temp.mk(1013, 'guard'); update public.employees set user_id = pg_temp.a(1012) where id = pg_temp.e(1013);
select pg_temp.mk(1014, 'office'); select pg_temp.nocode(1014); select pg_temp.mkinv(1014, 1012, 'raw-1014');
create temp table t_d3 as select pg_temp.emp(1014) as e, pg_temp.prof(1012) as p;
select is(pg_temp.invite(1012, 'raw-1014')->>'outcome', 'already_linked_elsewhere', 'D3: a pending login holding another employee: already_linked_elsewhere');
select is(pg_temp.emp(1014) = (select e from t_d3) and pg_temp.prof(1012) = (select p from t_d3) and pg_temp.live('raw-1014'), true, 'D3: nothing written, invite live');
-- D4: the invited employee's primary slot is held by another login
select pg_temp.acct(1015); select pg_temp.acct(1016); select pg_temp.mk(1015, 'office'); select pg_temp.nocode(1015);
update public.employees set user_id = pg_temp.a(1016) where id = pg_temp.e(1015);
select pg_temp.mkinv(1015, 1015, 'raw-1015');
create temp table t_d4 as select pg_temp.emp(1015) as e, pg_temp.prof(1015) as p;
select is(pg_temp.invite(1015, 'raw-1015')->>'outcome', 'name_mismatch', 'D4: the invited employee''s user_id is held by another login: name_mismatch');
select is(pg_temp.emp(1015) = (select e from t_d4) and pg_temp.prof(1015) = (select p from t_d4) and pg_temp.live('raw-1015'), true, 'D4: nothing written, invite live');
-- D5: an inactive login is refused and not counted by the limiter
select pg_temp.acct(1017); select pg_temp.mk(1017, 'office'); select pg_temp.nocode(1017); select pg_temp.mkinv(1017, 1017, 'raw-1017');
update public.profiles set status = 'inactive', roles = array[]::text[] where id = pg_temp.a(1017);
create temp table t_d5 as select pg_temp.emp(1017) as e, pg_temp.prof(1017) as p;
select is(pg_temp.invite(1017, 'raw-1017')->>'outcome', 'inactive', 'D5: an inactive login: inactive');
select is(pg_temp.emp(1017) = (select e from t_d5) and pg_temp.prof(1017) = (select p from t_d5) and pg_temp.live('raw-1017'), true, 'D5: nothing written, invite live');
select is((select count(*)::int from public.rate_limit_buckets where bucket_key = 'profile_link:' || pg_temp.a(1017)::text), 0, 'D5: the profile_link limiter bucket is untouched');
-- D6: the helper is closed to every API role; the wrapper that calls it is a definer, the helper is an invoker with a pinned search_path
select pg_temp.acct(1027); select pg_temp.mk(1027, 'guard');
select pg_temp.throws_authenticated(1027, format($q$select public._link_profile_to_employee(%L, %L)$q$, pg_temp.a(1027), pg_temp.e(1027)), '42501', 'D6: authenticated calling the helper directly is refused');
select is(has_function_privilege('authenticated', 'public._link_profile_to_employee(uuid,uuid)', 'EXECUTE') or has_function_privilege('anon', 'public._link_profile_to_employee(uuid,uuid)', 'EXECUTE') or has_function_privilege('service_role', 'public._link_profile_to_employee(uuid,uuid)', 'EXECUTE'), false, 'D6: no API role has EXECUTE on the helper');
select is((select count(*)::int from pg_proc p, aclexplode(p.proacl) a where p.oid = 'public._link_profile_to_employee(uuid,uuid)'::regprocedure and a.grantee <> p.proowner), 0, 'D6: the helper''s ACL holds only its owner (no PUBLIC grant)');
select is((select prosecdef from pg_proc where proname = '_link_profile_to_employee'), false, 'D6: the helper is SECURITY INVOKER');
select ok((select proconfig from pg_proc where proname = '_link_profile_to_employee') @> array['search_path=public'], 'D6: the helper pins search_path');
select is((select prosecdef from pg_proc where proname = 'link_profile_via_training_invite'), true, 'D6: the invite RPC is SECURITY DEFINER');
select ok((select proconfig from pg_proc where proname = 'link_profile_via_training_invite') @> array['search_path=public'], 'D6: the invite RPC pins search_path');
select is(has_function_privilege('authenticated', 'public.link_profile_via_guard_code(text,text)', 'EXECUTE'), false, 'D6: the guard-code linker is still closed to authenticated after the replacement (R2-b)');
-- D7 (R4-f): the helper refuses a profile that is not pending (run as the test superuser)
select pg_temp.acct(1018); select pg_temp.mk(1018, 'guard'); update public.profiles set status = 'active' where id = pg_temp.a(1018);
select throws_ok(format($q$select public._link_profile_to_employee(%L, %L)$q$, pg_temp.a(1018), pg_temp.e(1018)), 'P0001', 'link_precondition', 'D7: the helper on an active profile raises link_precondition');
-- D8 (R4-b): a placeholder employee is never linked by an invite
select pg_temp.acct(1019); select pg_temp.mk(1019, 'office'); select pg_temp.nocode(1019); update public.employees set is_placeholder = true where id = pg_temp.e(1019);
select pg_temp.mkinv(1019, 1019, 'raw-1019');
create temp table t_d8 as select pg_temp.emp(1019) as e, pg_temp.prof(1019) as p;
select is(pg_temp.invite(1019, 'raw-1019')->>'outcome', 'no_match', 'D8: an invite for a placeholder employee: no_match');
select is(pg_temp.emp(1019) = (select e from t_d8) and pg_temp.prof(1019) = (select p from t_d8) and pg_temp.live('raw-1019'), true, 'D8: placeholder and profile unchanged, invite live');

-- M1..M4: a caller with NO profiles row (a documented production failure): the invite RPC creates it provisionally and keeps it only on success
select pg_temp.acct(1020); select pg_temp.mk(1020, 'guard'); select pg_temp.mkinv(1020, 1020, 'raw-1020');
select pg_temp.acct(1021); select pg_temp.mk(1021, 'guard');
delete from public.profiles where id in (pg_temp.a(1020), pg_temp.a(1021));
select is(pg_temp.invite(1020, 'raw-1020')->>'outcome', 'linked', 'M1: no profile row + an eligible coded employee: linked');
select is(pg_temp.prof(1020), 'active:{guard}', 'M1: the profile row now exists, active');
select is((select email from public.profiles where id = pg_temp.a(1020)), 'pgtap-kk-1020@pgtap.invalid', 'M1 (R4-g): the created profile carries the auth user''s email');
select is(pg_temp.emp(1020), pg_temp.a(1020) || '|{}|guard|Security Guard|field_employee|on_duty', 'M1: the employee is linked');
select is((select consumed_at is not null from public.training_invites where token_hash = pg_temp.tok('raw-1020')), true, 'M1: the invite is consumed');
select is(pg_temp.call(1021, 'KK-1021'), 'linked', 'M1: (reference) the guard-code linker creates a missing profile too');
select is(pg_temp.profrow(1020) - array['id', 'email', 'created_at', 'updated_at'], pg_temp.profrow(1021) - array['id', 'email', 'created_at', 'updated_at'], 'M1 (R4-g): the invite-created profile has the same defaults as the linker''s upsert');
select pg_temp.acct(1022); select pg_temp.mk(1022, 'office'); select pg_temp.nocode(1022); select pg_temp.mkinv(1022, 1022, 'raw-1022');
delete from public.profiles where id = pg_temp.a(1022);
select is(pg_temp.invite(1022, 'raw-1022')->>'outcome', 'linked', 'M2: no profile row + a code-less employee: linked');
select is(pg_temp.prof(1022) = 'active:{}' and (select consumed_at is not null from public.training_invites where token_hash = pg_temp.tok('raw-1022')), true, 'M2: profile created active, invite consumed');
-- M3: a refusal leaves no provisional profile, except the admin hold (R4-a: an admin cannot link a login without a profiles row)
select pg_temp.acct(1023); select pg_temp.mk(1023, 'supervisor'); select pg_temp.nocode(1023); select pg_temp.mkinv(1023, 1023, 'raw-1023');
select pg_temp.acct(1024); select pg_temp.mk(1024, 'office', 'resigned'); select pg_temp.nocode(1024); select pg_temp.mkinv(1024, 1024, 'raw-1024');
delete from public.profiles where id in (pg_temp.a(1023), pg_temp.a(1024));
create temp table t_m3 as select pg_temp.emp(1023) as e3, pg_temp.emp(1024) as e4;
select is(pg_temp.invite(1023, 'raw-1023')->>'outcome', 'needs_admin_link', 'M3: no profile row + a code-less supervisor: needs_admin_link');
select is(pg_temp.prof(1023) like 'pending:%' and pg_temp.emp(1023) = (select e3 from t_m3) and pg_temp.live('raw-1023'), true, 'M3 (R4-a): a PENDING profile now exists for the admin to link; employee untouched, invite live');
select is(pg_temp.invite(1024, 'raw-1024')->>'outcome', 'no_match', 'M3: no profile row + a resigned employee: no_match');
select is(not exists (select 1 from public.profiles where id = pg_temp.a(1024)) and pg_temp.emp(1024) = (select e4 from t_m3) and pg_temp.live('raw-1024'), true, 'M3: no profile row was left behind, employee untouched, invite live');
-- M4: an existing pending profile and a refusal: the profile row is byte-identical afterwards
select pg_temp.acct(1025); select pg_temp.mk(1025, 'guard', 'resigned'); select pg_temp.mkinv(1025, 1025, 'raw-1025');
update public.profiles set first_name = 'Keep', roles = array['guard'] where id = pg_temp.a(1025);
create temp table t_m4 as select pg_temp.profrow(1025) as p;
select is(pg_temp.invite(1025, 'raw-1025')->>'outcome', 'no_match', 'M4: an existing pending profile + a resigned employee: no_match');
select is(pg_temp.profrow(1025), (select p from t_m4), 'M4: the profile row (status, roles, updated_at included) is unchanged');

-- N1 (R4-d): the handler is narrow: any other error inside the block propagates and rolls everything back
select pg_temp.acct(1026); select pg_temp.mk(1026, 'guard'); select pg_temp.mkinv(1026, 1026, 'raw-1026');
delete from public.profiles where id = pg_temp.a(1026);
create function pg_temp.boom() returns trigger language plpgsql as $f$ begin raise exception 'pgtap boom'; end $f$;
create trigger pgtap_boom before update on public.employees for each row when (old.id = 'c8c8c8c8-0000-4000-8000-000000001026'::uuid) execute function pg_temp.boom();
select pg_temp.throws_authenticated(1026, $q$select public.link_profile_via_training_invite('raw-1026')$q$, 'P0001', 'N1: an unrelated P0001 inside the block is not swallowed');
drop trigger pgtap_boom on public.employees;
select is(not exists (select 1 from public.profiles where id = pg_temp.a(1026)) and pg_temp.live('raw-1026') and (select user_id is null from public.employees where id = pg_temp.e(1026)), true, 'N1: no provisional profile survives, invite live, employee unclaimed');

-- ===== #2932: a login linked at sign-up writes its "Linked to employee" row in the trigger's transaction ====================
-- Fixtures 1201+. slmk(n): an on-duty guard whose address is pgtap-sl-<n>. slnew(n, addr): a NEW login (id a(n)) signing up with address pgtap-sl-<addr>.
-- The trigger reads raw_user_meta_data for full_name ONLY; forged keys there (source, invite_id, training_invite_id, ...) must change nothing.
create function pg_temp.slmk(n int) returns void language plpgsql as $f$
begin
  perform pg_temp.mk(n, 'guard');
  update public.employees set email = 'pgtap-sl-' || n || '@pgtap.invalid', guard_code = (90000 + n)::text where id = pg_temp.e(n);
end $f$;
-- A CONFIRMED login (the Google case): since #2534 only a confirmed address links at INSERT; an unconfirmed one links when it is confirmed (slnew_unconf below).
create function pg_temp.slnew(n int, addr text, p_meta jsonb default '{}') returns void language sql as $f$
  insert into auth.users (id, email, aud, role, raw_user_meta_data, email_confirmed_at) values (pg_temp.a(n), 'pgtap-sl-' || addr || '@pgtap.invalid', 'authenticated', 'authenticated', p_meta, now())
$f$;
-- An UNCONFIRMED login: app-created style by default (no confirmation mail, generated password); p_self = a self sign-up (Auth mailed it, it holds a password).
create function pg_temp.slnew_unconf(n int, p_self boolean default false) returns void language sql as $f$
  insert into auth.users (id, email, aud, role, confirmation_sent_at, encrypted_password)
  values (pg_temp.a(n), 'pgtap-sl-' || n || '@pgtap.invalid', 'authenticated', 'authenticated', case when p_self then now() else null end, 'x-pgtap-password-hash')
$f$;
create function pg_temp.slrows(n int) returns int language sql as $f$
  select count(*)::int from public.audit_log where action = 'user.employee.link' and resource_id = pg_temp.a(n)::text
$f$;
create function pg_temp.slmeta(n int) returns jsonb language sql as $f$
  select metadata from public.audit_log where action = 'user.employee.link' and resource_id = pg_temp.a(n)::text
$f$;
-- slinv(emp, addr, raw, clicked, consumed, expired): an invite for employee <emp> sent to pgtap-sl-<addr>
create function pg_temp.slinv(p_emp int, p_addr text, p_raw text, p_clicked boolean, p_consumed boolean default false, p_expired boolean default false) returns void language sql as $f$
  insert into public.training_invites (employee_id, token_hash, sent_to, expires_at, clicked_at, consumed_at)
  values (pg_temp.e(p_emp), pg_temp.tok(p_raw), 'pgtap-sl-' || p_addr || '@pgtap.invalid',
          case when p_expired then now() - interval '1 day' else now() + interval '1 day' end,
          case when p_clicked then now() else null end, case when p_consumed then now() else null end)
$f$;

-- allow: an address on exactly one active employee, no invite: ONE system-actor row naming the primary slot. Catches: a sign-up link with no history row
select pg_temp.slmk(1201);
select pg_temp.slnew(1201, '1201');
select is(pg_temp.slrows(1201), 1, '#2932 allow: a login linked at sign-up writes exactly one user.employee.link row');
select is((select concat_ws('|', coalesce(actor_id::text, '-'), coalesce(actor_email, '-'), actor_role, resource_type, coalesce(ip::text, '-'), coalesce(user_agent, '-'))
             from public.audit_log where action = 'user.employee.link' and resource_id = pg_temp.a(1201)::text),
          '-|-|system|profile|-|-', '#2932: the actor is the system (no actor id / email, so the recipient gets no "Last active" from it); ip and user agent are NULL');
select is(pg_temp.slmeta(1201), jsonb_build_object('source', 'signup_email', 'employee_id', pg_temp.e(1201), 'slot', 'primary'), '#2932: source signup_email, the linked employee, slot primary, no invite_id');
-- a second login on the same employee (matched through its alias address): slot alias
update public.employees set emails = array['pgtap-sl-1202@pgtap.invalid'] where id = pg_temp.e(1201);
select pg_temp.slnew(1202, '1202');
select is(pg_temp.slrows(1202), 1, '#2932 allow: the second login matched by an alias address also writes one row');
select is(pg_temp.slmeta(1202), jsonb_build_object('source', 'signup_email', 'employee_id', pg_temp.e(1201), 'slot', 'alias'), '#2932: slot alias, the same employee');
-- R2-B1 deny (behaviour bug): the sign-up trigger NEVER labels a link "training_invite", whatever the client puts in user_metadata. The two createUser
-- callers no longer send training_invite_id, and a sign-up form can set raw_user_meta_data, so "via training invite" would be forgeable. Even a real,
-- clicked, live invite for this exact employee and address, whose id the sign-up carries, records signup_email with no invite_id.
-- Catches: an admin's activity log reading "via training invite" for a link the client merely claimed.
select pg_temp.slmk(1203); select pg_temp.slinv(1203, '1203', 'sl-raw-1203', true);
select pg_temp.slnew(1203, '1203', jsonb_build_object('training_invite_id', (select id::text from public.training_invites where token_hash = pg_temp.tok('sl-raw-1203'))));
select is(pg_temp.slrows(1203), 1, '#2932 R2-B1: a sign-up carrying a real clicked live invite id still writes exactly one row');
select is(pg_temp.slmeta(1203), jsonb_build_object('source', 'signup_email', 'employee_id', pg_temp.e(1203), 'slot', 'primary'), '#2932 R2-B1 deny: source stays signup_email, no invite_id, even for a real clicked live invite for that employee and address');
select pg_temp.slmk(1204);
select pg_temp.slnew(1204, '1204', jsonb_build_object('training_invite_id', gen_random_uuid()));
select is(pg_temp.slmeta(1204), jsonb_build_object('source', 'signup_email', 'employee_id', pg_temp.e(1204), 'slot', 'primary'), '#2932 R2-B1 deny: an arbitrary carried training_invite_id changes nothing');
-- fixture 1004 (above): the login was linked at creation; the invite RPC then answered already_active. Still exactly one row, and its source is signup_email (that invite was never clicked)
select is(pg_temp.slrows(1004)::text || '|' || (pg_temp.slmeta(1004) ->> 'source'), '1|signup_email', '#2932: after the invite redemption RPC, the login still has exactly one link row (the RPC writes none)');

-- deny: forged raw_user_meta_data is ignored (the sign-up form can set it)
select pg_temp.slmk(1209);
select pg_temp.slnew(1209, '1209', jsonb_build_object('source', 'training_invite', 'invite_id', gen_random_uuid(), 'employee_id', pg_temp.e(1201), 'slot', 'alias', 'full_name', 'Forger'));
select is(pg_temp.slrows(1209), 1, '#2932 deny: a sign-up carrying forged metadata still writes one row');
select is(pg_temp.slmeta(1209), jsonb_build_object('source', 'signup_email', 'employee_id', pg_temp.e(1209), 'slot', 'primary'), '#2932: and none of the forged source / invite_id / employee_id / slot reaches it');
-- deny: no row when the trigger links nothing: an ambiguous address (fixture 82), every terminal status (61..65), no matching employee
select is(pg_temp.slrows(82) + pg_temp.slrows(89), 0, '#2932 deny: an ambiguous address links nothing and writes no row');
select is((select sum(pg_temp.slrows(n))::int from generate_series(61, 65) n), 0, '#2932 deny: a terminal-status employee matched by email links nothing and writes no row');
select pg_temp.acct(1210);
select is(pg_temp.slrows(1210), 0, '#2932 deny: a login with no matching employee writes no row');

-- rollback: the row is written in the trigger's transaction and fails closed. A BEFORE INSERT trigger on audit_log that raises for this login
-- makes the whole sign-up fail: no profile, the employee slot untouched; once it is gone the same sign-up succeeds with one row.
select pg_temp.slmk(1211);
create trigger pgtap_boom_al before insert on public.audit_log for each row when (new.resource_id = 'c7c7c7c7-0000-4000-8000-000000001211') execute function pg_temp.boom();
create function pg_temp.slnew_state(n int) returns text language plpgsql as $f$
declare v_got text := 'no error';
begin
  begin
    perform pg_temp.slnew(n, n::text);
  exception when others then
    v_got := sqlstate;
  end;
  return v_got;
end $f$;
select is(pg_temp.slnew_state(1211), 'P0001', '#2932 rollback: an audit insert that raises fails the sign-up');
select is(not exists (select 1 from auth.users where id = pg_temp.a(1211)) and not exists (select 1 from public.profiles where id = pg_temp.a(1211))
          and (select user_id is null and linked_user_ids = '{}' from public.employees where id = pg_temp.e(1211)), true, '#2932 rollback: no login, no profile, the employee slot unchanged');
drop trigger pgtap_boom_al on public.audit_log;
select pg_temp.slnew(1211, '1211');
select is(pg_temp.slrows(1211) = 1 and (select user_id = pg_temp.a(1211) from public.employees where id = pg_temp.e(1211)), true, '#2932 rollback: without the failing trigger the same sign-up links and writes one row');

-- confirm path allow: an app-created login (invite / code: unconfirmed at insert, confirmed by Auth in a second update) links on confirmation (#2580), and that
-- link must write its row too. Catches: the deferred link writing no history (the clash #2580 created with the sign-up-time row).
select pg_temp.slmk(1212);
select pg_temp.slnew_unconf(1212);
select is(pg_temp.slrows(1212) = 0 and (select user_id is null from public.employees where id = pg_temp.e(1212)), true, '#2932 confirm path: an unconfirmed login links nothing and writes no row at insert');
update auth.users set email_confirmed_at = now() where id = pg_temp.a(1212);
select is(pg_temp.slrows(1212) = 1 and (select actor_id is null and actor_email is null and actor_role = 'system' from public.audit_log where action = 'user.employee.link' and resource_id = pg_temp.a(1212)::text), true, '#2932 confirm path allow: the confirmation writes exactly one row, by the system actor');
select is(pg_temp.slmeta(1212), jsonb_build_object('source', 'signup_email', 'employee_id', pg_temp.e(1212), 'slot', 'primary'), '#2932 confirm path allow: source signup_email, the linked employee, slot primary');
-- confirm path deny: a self sign-up (Auth mailed it, it holds a password) that gets confirmed is never auto-linked: no link, no row. Catches: a row for a link refused (or a link made) for a stranger's login.
select pg_temp.slmk(1213);
select pg_temp.slnew_unconf(1213, true);
update auth.users set email_confirmed_at = now() where id = pg_temp.a(1213);
select is(pg_temp.slrows(1213) = 0 and (select user_id is null from public.employees where id = pg_temp.e(1213)) and (select status = 'pending' from public.profiles where id = pg_temp.a(1213)), true, '#2932 confirm path deny: a confirmed self sign-up stays unlinked and pending, with no row');
-- no duplicate: running the link again for a login the employee already holds (the primary 1212, the alias 1202) makes no write, so logs no second row.
-- Catches: a re-run logging a link it did not make.
select public.auto_link_account_by_email(pg_temp.a(1212), 'pgtap-sl-1212@pgtap.invalid');
select public.auto_link_account_by_email(pg_temp.a(1202), 'pgtap-sl-1202@pgtap.invalid');
select is(pg_temp.slrows(1212) || '|' || pg_temp.slrows(1202), '1|1', '#2932 no duplicate: re-running the auto-link for an already linked primary / alias adds no row');
-- confirm path rollback: the row is written in the confirmation's transaction and fails closed: the failing audit insert makes the confirmation fail, the employee slot
-- stays empty and the profile pending; without the trigger the same confirmation links and writes one row.
select pg_temp.slmk(1214);
select pg_temp.slnew_unconf(1214);
create trigger pgtap_boom_al before insert on public.audit_log for each row when (new.resource_id = 'c7c7c7c7-0000-4000-8000-000000001214') execute function pg_temp.boom();
create function pg_temp.slconfirm_state(n int) returns text language plpgsql as $f$
declare v_got text := 'no error';
begin
  begin
    update auth.users set email_confirmed_at = now() where id = pg_temp.a(n);
  exception when others then
    v_got := sqlstate;
  end;
  return v_got;
end $f$;
select is(pg_temp.slconfirm_state(1214), 'P0001', '#2932 confirm path rollback: an audit insert that raises fails the confirmation');
select is((select email_confirmed_at is null from auth.users where id = pg_temp.a(1214)) and (select user_id is null and linked_user_ids = '{}' from public.employees where id = pg_temp.e(1214))
          and (select status = 'pending' from public.profiles where id = pg_temp.a(1214)), true, '#2932 confirm path rollback: still unconfirmed, the employee slot unchanged, the profile pending');
drop trigger pgtap_boom_al on public.audit_log;
update auth.users set email_confirmed_at = now() where id = pg_temp.a(1214);
select is(pg_temp.slrows(1214) = 1 and (select user_id = pg_temp.a(1214) from public.employees where id = pg_temp.e(1214)), true, '#2932 confirm path rollback: without the failing trigger the same confirmation links and writes one row');

-- #2875: a redemption that LINKS writes ONE user.employee.link audit row in the same transaction; every other outcome writes none
select pg_temp.acct(1030); select pg_temp.mk(1030, 'guard'); select pg_temp.mkinv(1030, 1030, 'raw-1030');
select is(pg_temp.invite(1030, 'raw-1030')->>'outcome', 'linked', 'AU1 #2875: a guard redeems its invite: linked');
select is((select count(*)::int from public.audit_log where action = 'user.employee.link' and resource_id = pg_temp.a(1030)::text), 1,
  'AU1 #2875: the link wrote exactly ONE user.employee.link audit row');
select is((select jsonb_build_object('actor_id', actor_id, 'actor_email', actor_email, 'actor_role', actor_role, 'resource_type', resource_type,
                                     'ip', ip, 'user_agent', user_agent, 'metadata', metadata)
             from public.audit_log where action = 'user.employee.link' and resource_id = pg_temp.a(1030)::text),
  jsonb_build_object('actor_id', pg_temp.a(1030), 'actor_email', 'pgtap-kk-1030@pgtap.invalid', 'actor_role', 'guard', 'resource_type', 'profile',
                     'ip', null, 'user_agent', null,
                     'metadata', jsonb_build_object('source', 'training_invite', 'employee_id', pg_temp.e(1030),
                                                    'invite_id', (select id from public.training_invites where token_hash = pg_temp.tok('raw-1030')))),
  'AU1 #2875: the row names the caller as actor, the invited employee and the invite; ip / user_agent stay null');
-- a second redemption of the same invite links nothing and adds no row
select is(pg_temp.invite(1030, 'raw-1030')->>'outcome', 'already_consumed', 'AU2 #2875: the replay: already_consumed');
select is((select count(*)::int from public.audit_log where action = 'user.employee.link' and resource_id = pg_temp.a(1030)::text), 1,
  'AU2 #2875: the replay wrote no further user.employee.link row');
-- a login that is not the invite's recipient is refused and leaves no row
select pg_temp.acct(1031); select pg_temp.acct(1032); select pg_temp.mk(1031, 'guard'); select pg_temp.mkinv(1031, 1032, 'raw-1031');
select is(pg_temp.invite(1031, 'raw-1031')->>'outcome', 'invalid', 'AU3 #2875: a login that is not the recipient: invalid');
select is((select count(*)::int from public.audit_log where action = 'user.employee.link' and resource_id = pg_temp.a(1031)::text), 0,
  'AU3 #2875: the refused redemption wrote no audit row');
-- the active holder who only consumes (R4-B2, fixture 919 above) did not link: no row
select is((select count(*)::int from public.audit_log where action = 'user.employee.link' and resource_id = pg_temp.a(919)::text), 0,
  'AU4 #2875: the already-active holder who consumes the invite wrote no audit row');

-- R1-B1: the row names the address that redeemed the invite (auth.users.email, which the recipient gate checked), not a stale profiles.email
select pg_temp.acct(1033); select pg_temp.mk(1033, 'guard'); select pg_temp.mkinv(1033, 1033, 'raw-1033');
update public.profiles set email = 'pgtap-kk-1033-old@pgtap.invalid' where id = pg_temp.a(1033);
select pg_temp.invite(1033, 'raw-1033');
select is((select actor_email from public.audit_log where action = 'user.employee.link' and resource_id = pg_temp.a(1033)::text), 'pgtap-kk-1033@pgtap.invalid',
  'AU5 #2875: the row names the auth address that redeemed the invite, not the stale profile address');

select * from finish();
rollback;
