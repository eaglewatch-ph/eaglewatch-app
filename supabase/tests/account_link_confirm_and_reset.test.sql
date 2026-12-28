-- Proof for 20270116150000_account_link_confirmed_email_and_reset.sql, run by `supabase test db`.
--
-- Under test:
--   #2534  handle_new_user() auto-links by email only a CONFIRMED sign-up; on_auth_user_email_confirmed (AFTER UPDATE OF email_confirmed_at)
--          links a pending, unheld account once its address is confirmed. Deny: an unconfirmed sign-up takes no slot and stays pending.
--          R4-B2: a verified Google sign-in that takes over a stranger's mailed sign-up (stamp kept, password cleared) still links.
--   #2598  public.link_account_to_employee(...) refuses a login a stranger may hold the password of (a self sign-up: confirmation mail
--          sent AND a password present) with status 'refused' / detail 'self_signup' and writes nothing; a Google-takeover login and an
--          app-created login link as before. public.auth_login_is_self_signup(email) is the same marker for the training invite.
--   #2500  public.reset_profile_setup(...) (SECURITY DEFINER, service_role-only EXECUTE): unlinks the account everywhere and resets the
--          profile in one transaction, after re-checking the actor and the gate's read under row locks. Every deny asserts nothing changed.
--   R5-B1 / R5-F1  the shared linker public._link_profile_to_employee refuses a self sign-up login (outcome 'self_signup', nothing written) on
--          every self-service path: the training-invite redemption, link_profile_via_guard_code and link_profile_for_setup. The invite stays
--          unconsumed and unexpired. An app-created login and a Google-takeover login still link through the invite.
--   R6-F2  a confirmed Google-only login whose owner changed its email through Auth self-service (the app never changes a login's email)
--          is a self sign-up marker too, on all three routes (auth_login_is_self_signup, _link_profile_to_employee, link_account_to_employee):
--          arm 1 email_change_sent_at set; arm 2 a non-email identity whose address differs from the login's. A genuine Google takeover
--          (the identity's address equals the login's, no email change) still links.
--
-- Synthetic fixtures only (.invalid addresses, fixed UUIDs); everything rolls back.
begin;
create extension if not exists pgtap with schema extensions;
select plan(87);

create function pg_temp.a(n int) returns uuid language sql immutable as $f$ select ('c9c9c9c9-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid $f$;
create function pg_temp.e(n int) returns uuid language sql immutable as $f$ select ('cacacaca-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid $f$;
-- a sign-up with address pgtap-cr-<n>@pgtap.invalid; confirmed or not
create function pg_temp.signup(n int, p_confirmed boolean) returns uuid language plpgsql as $f$
begin
  insert into auth.users (id, email, aud, role, email_confirmed_at)
  values (pg_temp.a(n), 'pgtap-cr-' || n || '@pgtap.invalid', 'authenticated', 'authenticated', case when p_confirmed then now() end);
  return pg_temp.a(n);
end $f$;
create function pg_temp.confirm(n int) returns void language sql as $f$ update auth.users set email_confirmed_at = now() where id = pg_temp.a(n) $f$;
-- an on-duty employee of the given type carrying the address of account <addr_n>
create function pg_temp.mk(n int, p_type text, addr_n int) returns uuid language plpgsql as $f$
begin
  insert into public.employees (id, employee_type, status, guard_code, email)
  values (pg_temp.e(n), p_type, 'on_duty', 'PGT-CR-' || n, 'pgtap-cr-' || addr_n || '@pgtap.invalid');
  return pg_temp.e(n);
end $f$;
create function pg_temp.prof(n int) returns text language sql as $f$ select status || ':' || roles::text from public.profiles where id = pg_temp.a(n) $f$;
create function pg_temp.slot(n int) returns text language sql as $f$
  select coalesce(user_id::text, '-') || '|' || coalesce(linked_user_ids, '{}')::text from public.employees where id = pg_temp.e(n)
$f$;

-- ===== #2534: the email auto-link waits for confirmation ======================================================================
-- deny: an unconfirmed sign-up matching a guard takes no slot and stays pending
select pg_temp.mk(1, 'guard', 1); select pg_temp.signup(1, false);
select is(pg_temp.slot(1), '-|{}', 'unconfirmed sign-up: the employee''s primary slot stays empty');
select is(pg_temp.prof(1), 'pending:{}', 'unconfirmed sign-up: the profile stays pending with no roles');
-- allow: confirming the address links it
select pg_temp.confirm(1);
select is(pg_temp.slot(1), pg_temp.a(1) || '|{}', 'on confirmation: the account becomes the employee''s primary');
select is(pg_temp.prof(1), 'active:{guard}', 'on confirmation: the profile is active with the guard role');

-- allow: a sign-up that arrives confirmed (Google, admin-created) links at insert, as before
select pg_temp.mk(2, 'supervisor', 2); select pg_temp.signup(2, true);
select is(pg_temp.slot(2), pg_temp.a(2) || '|{}', 'confirmed sign-up: linked at insert');
select is(pg_temp.prof(2), 'active:{guard,supervisor}', 'confirmed sign-up: supervisor roles');

-- deny then allow: the slot is taken by the real employee's login; an unconfirmed second sign-up on the address is not appended
select pg_temp.mk(3, 'guard', 3);
insert into auth.users (id, email, aud, role, email_confirmed_at) values (pg_temp.a(30), 'pgtap-cr-30@pgtap.invalid', 'authenticated', 'authenticated', now());
update public.profiles set status = 'active', roles = array['guard'] where id = pg_temp.a(30);
update public.employees set user_id = pg_temp.a(30) where id = pg_temp.e(3);
select pg_temp.signup(3, false);
select is(pg_temp.slot(3), pg_temp.a(30) || '|{}', 'unconfirmed sign-up on a held address: not appended as an alias');
select is(pg_temp.prof(3), 'pending:{}', 'unconfirmed sign-up on a held address: stays pending');
select pg_temp.confirm(3);
select is(pg_temp.slot(3), pg_temp.a(30) || '|{' || pg_temp.a(3) || '}', 'confirmed: appended as an alias, the primary is kept');

-- deny: an admin acted while the address waited (deactivated the account / linked it elsewhere): confirmation does not auto-link
select pg_temp.mk(4, 'guard', 4); select pg_temp.signup(4, false);
update public.profiles set status = 'inactive' where id = pg_temp.a(4);
select pg_temp.confirm(4);
select is(pg_temp.slot(4), '-|{}', 'confirmation of a deactivated account: no link');
select is(pg_temp.prof(4), 'inactive:{}', 'confirmation of a deactivated account: still inactive');
select pg_temp.mk(5, 'guard', 5); select pg_temp.signup(5, false);
insert into public.employees (id, employee_type, status, guard_code, user_id) values (pg_temp.e(50), 'guard', 'on_duty', 'PGT-CR-50', pg_temp.a(5));
select pg_temp.confirm(5);
select is(pg_temp.slot(5), '-|{}', 'confirmation of an account an admin linked to another employee: the address match is not linked too');
select is(pg_temp.slot(50), pg_temp.a(5) || '|{}', 'the admin''s link stands');

-- deny: only the NULL -> confirmed change links (a later update of the stamp does not re-link an account an admin unlinked)
update public.employees set user_id = null where id = pg_temp.e(1);
update public.profiles set status = 'pending', roles = array[]::text[] where id = pg_temp.a(1);
update auth.users set email_confirmed_at = now() + interval '1 minute' where id = pg_temp.a(1);
select is(pg_temp.slot(1), '-|{}', 're-stamping an already confirmed address does not re-link');

-- deny: unchanged link rules still apply at confirmation (a terminal employee is not linked)
insert into public.employees (id, employee_type, status, guard_code, email) values (pg_temp.e(6), 'guard', 'resigned', 'PGT-CR-6', 'pgtap-cr-6@pgtap.invalid');
select pg_temp.signup(6, false); select pg_temp.confirm(6);
select is(pg_temp.slot(6) || ' ' || pg_temp.prof(6), '-|{} pending:{}', 'confirmation matching a resigned employee: no link, still pending');

-- deny (R1-B2): an admin Reset or Unlink while the address waited leaves pending + guard and no holder: confirmation does not re-link
select pg_temp.mk(7, 'guard', 7); select pg_temp.signup(7, false);
update public.profiles set status = 'pending', roles = '{guard}' where id = pg_temp.a(7);
select pg_temp.confirm(7);
select is(pg_temp.slot(7) || ' ' || pg_temp.prof(7), '-|{} pending:{guard}', 'confirmation of an account an admin reset or unlinked: no re-link, still pending');
-- deny (R1-B3): roles an admin set while the address waited are neither overwritten nor widened by an auto-link
select pg_temp.mk(8, 'sa', 8); select pg_temp.signup(8, false);
update public.profiles set roles = '{guard}' where id = pg_temp.a(8);
select pg_temp.confirm(8);
select is(pg_temp.slot(8) || ' ' || pg_temp.prof(8), '-|{} pending:{guard}', 'confirmation keeps the roles an admin set while it waited: no link, no overwrite');
-- deny (R2-F2): a SELF sign-up (Auth sent it a confirmation mail; the app has none, so a stranger called Auth's sign-up with a
-- password they chose) is not auto-linked when the employee clicks that mail: the stranger's password would open the linked account
select pg_temp.mk(9, 'sa', 9); select pg_temp.signup(9, false);
update auth.users set encrypted_password = '$2a$10$strangerchosenpasswordhashxxxxxxxxxxxxxxxxxxxxxxxxxxxx', confirmation_sent_at = now() where id = pg_temp.a(9);
select pg_temp.confirm(9);
select is(pg_temp.slot(9) || ' ' || pg_temp.prof(9), '-|{} pending:{}', 'confirmation of a self sign-up: no link, still pending for an admin');
-- allow (R4-B2): a verified Google sign-in that takes over a stranger's mailed, unconfirmed sign-up: Auth keeps confirmation_sent_at,
-- clears the password and stamps the confirmation. It is the employee's own login: it links (the case the R4 early return broke)
select pg_temp.mk(11, 'sa', 11); select pg_temp.signup(11, false);
update auth.users set encrypted_password = '$2a$10$strangerchosenpasswordhashxxxxxxxxxxxxxxxxxxxxxxxxxxxx', confirmation_sent_at = now() where id = pg_temp.a(11);
update auth.users set encrypted_password = '', email_confirmed_at = now() where id = pg_temp.a(11);
select is(pg_temp.slot(11) || ' ' || pg_temp.prof(11), pg_temp.a(11) || '|{} active:{guard,supervisor,sa}', 'Google takeover of a mailed sign-up (stamp kept, password cleared): linked at its confirmation');
-- allow (R3-F1): an app-created login (admin createUser with email_confirm: Auth inserts it unconfirmed with a generated password, then
-- stamps the confirmation in a second update, and never sends a mail) still links at that confirmation: the training invite's path
select pg_temp.mk(10, 'sa', 10); select pg_temp.signup(10, false);
update auth.users set encrypted_password = '$2a$10$strangerchosenpasswordhashxxxxxxxxxxxxxxxxxxxxxxxxxxxx' where id = pg_temp.a(10);
select pg_temp.confirm(10);
select is(pg_temp.slot(10) || ' ' || pg_temp.prof(10), pg_temp.a(10) || '|{} active:{guard,supervisor,sa}', 'app-created login with a generated password: linked at its confirmation');

-- grants and bindings
select is((select count(*)::int from pg_trigger where tgrelid = 'auth.users'::regclass and tgname = 'on_auth_user_email_confirmed' and tgenabled = 'O'), 1, 'the confirmation trigger is bound and enabled');
select is((select count(*)::int from pg_trigger where tgrelid = 'auth.users'::regclass and tgfoid = 'public.handle_new_user()'::regprocedure and tgenabled = 'O'), 1, 'the insert trigger binding is unchanged');
select is(has_function_privilege('authenticated', 'public.auto_link_account_by_email(uuid,text)', 'EXECUTE')
          or has_function_privilege('anon', 'public.auto_link_account_by_email(uuid,text)', 'EXECUTE'), false, 'auto_link_account_by_email is closed to authenticated and anon');
select is(has_function_privilege('authenticated', 'public.handle_user_email_confirmed()', 'EXECUTE')
          or has_function_privilege('anon', 'public.handle_user_email_confirmed()', 'EXECUTE'), false, 'handle_user_email_confirmed is closed to authenticated and anon');
select is((select count(*)::int from pg_proc p, aclexplode(p.proacl) x
            where p.oid in ('public.auto_link_account_by_email(uuid,text)'::regprocedure, 'public.handle_user_email_confirmed()'::regprocedure,
                            'public.handle_new_user()'::regprocedure, 'public.reset_profile_setup(uuid,uuid,text[],text,text[])'::regprocedure)
              and x.grantee = 0), 0, 'no PUBLIC grant on any of the four functions');
select is((select bool_and(prosecdef) from pg_proc where proname in ('auto_link_account_by_email', 'handle_user_email_confirmed', 'handle_new_user', 'reset_profile_setup')), true, 'all four are SECURITY DEFINER');
select is((select bool_and(proconfig::text like '%search_path=public%') from pg_proc where proname in ('auto_link_account_by_email', 'handle_user_email_confirmed', 'handle_new_user', 'reset_profile_setup')), true, 'all four pin search_path');

-- ===== #2500: Reset as one locked step =========================================================================================
-- actors: regular admin 901, super admin 951, an inactive admin 902, a guard 903
insert into auth.users (id, email, aud, role, email_confirmed_at)
  select pg_temp.a(n), 'pgtap-cr-actor-' || n || '@pgtap.invalid', 'authenticated', 'authenticated', now() from unnest(array[901, 902, 903, 951]) n;
update public.profiles set status = 'active', roles = array['admin'] where id = pg_temp.a(901);
update public.profiles set status = 'inactive', roles = array['admin'] where id = pg_temp.a(902);
update public.profiles set status = 'active', roles = array['guard'] where id = pg_temp.a(903);
update public.profiles set status = 'active', roles = array['admin', 'super_admin'] where id = pg_temp.a(951);
-- an active, linked account with filled-in setup answers
create function pg_temp.linked(n int, p_alias boolean default false) returns void language plpgsql as $f$
begin
  insert into auth.users (id, email, aud, role, email_confirmed_at) values (pg_temp.a(n), 'pgtap-cr-r' || n || '@pgtap.invalid', 'authenticated', 'authenticated', now());
  update public.profiles set status = 'active', roles = array['guard', 'supervisor'], first_name = 'Juan', middle_name = 'Santos', last_name = 'Cruz', suffix = 'Jr',
         contact_number = '09170000000', guard_code_input = 'PGT-R', profile_form_submitted_at = now() where id = pg_temp.a(n);
  if p_alias then
    insert into auth.users (id, email, aud, role, email_confirmed_at) values (pg_temp.a(n + 500), 'pgtap-cr-r' || (n + 500) || '@pgtap.invalid', 'authenticated', 'authenticated', now());
    insert into public.employees (id, employee_type, status, guard_code, user_id, linked_user_ids) values (pg_temp.e(n), 'guard', 'on_duty', 'PGT-CR-' || n, pg_temp.a(n + 500), array[pg_temp.a(n)]);
  else
    insert into public.employees (id, employee_type, status, guard_code, user_id) values (pg_temp.e(n), 'guard', 'on_duty', 'PGT-CR-' || n, pg_temp.a(n));
  end if;
end $f$;
create function pg_temp.rs(p_actor int, n int, p_roles text[] default array['guard', 'supervisor'], p_status text default 'active',
                           p_new text[] default array['guard']) returns jsonb language sql as $f$
  select public.reset_profile_setup(pg_temp.a(p_actor), pg_temp.a(n), p_roles, p_status, p_new)
$f$;
create function pg_temp.full(n int) returns text language sql as $f$
  select status || ':' || roles::text || ':' || coalesce(first_name, '-') || coalesce(middle_name, '-') || coalesce(last_name, '-') || coalesce(suffix, '-') || coalesce(contact_number, '-')
         || coalesce(guard_code_input, '-') || ':' || (profile_form_submitted_at is null)::text from public.profiles where id = pg_temp.a(n)
$f$;

-- allow: regular admin, primary link
select pg_temp.linked(101);
create temp table t_r(k text primary key, r jsonb);
insert into t_r select 'ok', pg_temp.rs(901, 101);
select is((select r ->> 'status' from t_r where k = 'ok'), 'ok', 'reset: ok');
select is((select r -> 'unlinked' from t_r where k = 'ok'), to_jsonb(array[pg_temp.e(101)]), 'reset: the employee it was cleared from is returned');
select is(pg_temp.slot(101), '-|{}', 'reset: the employee no longer holds the account');
select is(pg_temp.full(101), 'pending:{guard}:------:true', 'reset: pending, operational roles -> guard, setup answers cleared');
-- allow: alias link
select pg_temp.linked(102, true);
select is(pg_temp.rs(901, 102) ->> 'status', 'ok', 'reset of an alias: ok');
select is(pg_temp.slot(102), pg_temp.a(602) || '|{}', 'reset of an alias: dropped from the alias list, the primary is untouched');
-- allow: super admin on an admin-tier account
select pg_temp.linked(103); update public.profiles set roles = array['admin', 'department_manager', 'supervisor', 'guard'] where id = pg_temp.a(103);
select is(pg_temp.rs(951, 103, array['admin', 'department_manager', 'supervisor', 'guard'], 'active', array['guard', 'admin', 'department_manager']) ->> 'status', 'ok', 'super admin may reset an admin-tier account');
select is(pg_temp.full(103), 'pending:{guard,admin,department_manager}:------:true', 'reset of an admin-tier account keeps its RBAC roles, operational roles -> guard');

-- deny: each leaves the account linked and untouched
select pg_temp.linked(110);
create temp table t_before as select pg_temp.full(110) as p, pg_temp.slot(110) as s;
create function pg_temp.untouched(n int) returns boolean language sql as $f$
  select pg_temp.full(n) = (select p from t_before) and pg_temp.slot(n) = (select s from t_before)
$f$;
select is(pg_temp.rs(901, 110, array['guard']) ->> 'status', 'changed', 'roles changed since the gate read: changed');
select is(pg_temp.rs(901, 110, array['guard', 'supervisor'], 'pending') ->> 'status', 'changed', 'status changed since the gate read: changed');
select is(pg_temp.rs(901, 110, null, null) ->> 'status', 'changed', 'no gate snapshot: changed');
select is(pg_temp.rs(903, 110) ->> 'status', 'forbidden', 'a non-admin actor: forbidden');
select is(pg_temp.rs(902, 110) ->> 'status', 'forbidden', 'an inactive admin actor: forbidden');
select is(pg_temp.untouched(110), true, 'after every refusal the account is still linked and its answers intact');
select pg_temp.linked(111); update public.profiles set roles = array['admin', 'guard'] where id = pg_temp.a(111);
select is(pg_temp.rs(901, 111, array['admin', 'guard'], 'active', array['guard', 'admin']) ->> 'status', 'forbidden', 'a regular admin on an admin-tier account: forbidden');
select is(pg_temp.slot(111), pg_temp.a(111) || '|{}', 'refused admin-tier reset: still linked');
select is(pg_temp.rs(901, 999) ->> 'status', 'not_found', 'an unknown account: not_found');
select is((public.reset_profile_setup(pg_temp.a(951), '00000000-0000-0000-0000-0000000005a5'::uuid, array['guard'], 'active', array['guard'])) ->> 'status', 'forbidden', 'the System actor is never reset');
select throws_ok($$ select pg_temp.rs(901, 110, array['guard', 'supervisor'], 'active', array['guard', 'super_admin']) $$,
                 '22023', 'reset_roles_invalid', 'new roles may not add a role the account does not hold (except guard)');
select throws_ok($$ select pg_temp.rs(901, 110, array['guard', 'supervisor'], 'active', array['guard', null]) $$,
                 '22023', 'reset_args_invalid', 'a NULL role element is refused');
select is(pg_temp.untouched(110), true, 'the raised refusals wrote nothing');

-- grants
select is(has_function_privilege('service_role', 'public.reset_profile_setup(uuid,uuid,text[],text,text[])', 'EXECUTE'), true, 'service_role may call reset_profile_setup');
select is(has_function_privilege('authenticated', 'public.reset_profile_setup(uuid,uuid,text[],text,text[])', 'EXECUTE'), false, 'authenticated may not call reset_profile_setup');
select is(has_function_privilege('anon', 'public.reset_profile_setup(uuid,uuid,text[],text,text[])', 'EXECUTE'), false, 'anon may not call reset_profile_setup');

-- ===== #2598: the admin link refuses a self sign-up login =======================================================================
-- the snapshot the server action would send, from the live rows
create function pg_temp.snap(p_acct uuid, p_emp uuid) returns jsonb language sql as $f$
  select jsonb_build_object('profile_status', p.status, 'profile_roles', to_jsonb(p.roles), 'employee_status', e.status,
           'employee_type', e.employee_type, 'position', e.position, 'user_id', e.user_id, 'linked_user_ids', to_jsonb(e.linked_user_ids),
           'holder_ids', '[]'::jsonb, 'guard_code', e.guard_code)
    from public.profiles p, public.employees e where p.id = p_acct and e.id = p_emp
$f$;
create function pg_temp.lk(n int) returns jsonb language sql as $f$
  select public.link_account_to_employee(pg_temp.a(901), pg_temp.a(n), pg_temp.e(n), 'primary', array['guard'], '{}'::jsonb, pg_temp.snap(pg_temp.a(n), pg_temp.e(n)))
$f$;
-- a pending login (unconfirmed sign-up, no address match) and an employee with no holder
create function pg_temp.pending(n int, p_stamp boolean, p_password text) returns void language plpgsql as $f$
begin
  perform pg_temp.signup(n, false);
  update auth.users set confirmation_sent_at = case when p_stamp then now() end, encrypted_password = p_password where id = pg_temp.a(n);
  insert into public.employees (id, employee_type, status, guard_code) values (pg_temp.e(n), 'guard', 'on_duty', 'PGT-CR-' || n);
end $f$;
-- deny: a self sign-up (mailed AND a password): refused, nothing written (also with the employee's mail clicked: confirmed login)
select pg_temp.pending(201, true, '$2a$10$strangerchosenpasswordhashxxxxxxxxxxxxxxxxxxxxxxxxxxxx');
select pg_temp.confirm(201);
update public.profiles set status = 'pending', roles = array[]::text[] where id = pg_temp.a(201);
select is(pg_temp.lk(201) ->> 'status' || '/' || (pg_temp.lk(201) ->> 'detail'), 'refused/self_signup', 'admin link of a confirmed self sign-up: refused, self_signup');
select is(pg_temp.slot(201) || ' ' || pg_temp.prof(201), '-|{} pending:{}', 'refused self sign-up: the employee is not claimed and the profile stays pending');
-- allow: a Google takeover (stamp kept, password cleared) links
select pg_temp.pending(202, true, '');
select is(pg_temp.lk(202) ->> 'status', 'ok', 'admin link of a Google-takeover login (stamp, no password): ok');
select is(pg_temp.slot(202) || ' ' || pg_temp.prof(202), pg_temp.a(202) || '|{} active:{guard}', 'linked takeover login: primary and active');
-- allow: an app-created login (generated password, never mailed) links
select pg_temp.pending(203, false, '$2a$10$generatedpasswordhashxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx');
select is(pg_temp.lk(203) ->> 'status', 'ok', 'admin link of an app-created login (password, never mailed): ok');
-- the invite's marker, by address: same three cases
select is(public.auth_login_is_self_signup('PGTAP-CR-201@pgtap.invalid '), true, 'auth_login_is_self_signup: mailed + password, any case or padding: true');
select is(public.auth_login_is_self_signup('pgtap-cr-202@pgtap.invalid'), false, 'auth_login_is_self_signup: Google takeover (password cleared): false');
select is(public.auth_login_is_self_signup('pgtap-cr-203@pgtap.invalid'), false, 'auth_login_is_self_signup: app-created login: false');
select is(public.auth_login_is_self_signup('pgtap-cr-nobody@pgtap.invalid'), false, 'auth_login_is_self_signup: no such login: false');
select is(has_function_privilege('service_role', 'public.auth_login_is_self_signup(text)', 'EXECUTE'), true, 'service_role may call auth_login_is_self_signup');
select is(has_function_privilege('authenticated', 'public.auth_login_is_self_signup(text)', 'EXECUTE')
          or has_function_privilege('anon', 'public.auth_login_is_self_signup(text)', 'EXECUTE'), false, 'authenticated and anon may not call auth_login_is_self_signup');
-- the restated link keeps its grants
select is(has_function_privilege('service_role', 'public.link_account_to_employee(uuid,uuid,uuid,text,text[],jsonb,jsonb)', 'EXECUTE'), true, 'service_role may call link_account_to_employee');
select is(has_function_privilege('authenticated', 'public.link_account_to_employee(uuid,uuid,uuid,text,text[],jsonb,jsonb)', 'EXECUTE')
          or has_function_privilege('anon', 'public.link_account_to_employee(uuid,uuid,uuid,text,text[],jsonb,jsonb)', 'EXECUTE'), false, 'authenticated and anon may not call link_account_to_employee');

-- ===== R5-B1 / R5-F1: the self-service links refuse a self sign-up login ========================================================
-- a pending login (see pg_temp.pending) whose employee has a name and an invite sent to the login's address; the profile carries a saved
-- profile-setup submission so link_profile_for_setup can run
create function pg_temp.selfsvc(n int, p_stamp boolean, p_password text) returns void language plpgsql as $f$
begin
  perform pg_temp.pending(n, p_stamp, p_password);
  update public.employees set first_name = 'Juan', last_name = 'Dela Cruz' where id = pg_temp.e(n);
  update public.profiles set guard_code_input = 'PGT-CR-' || n, first_name = 'Juan', last_name = 'Dela Cruz', contact_number = '09000000001',
         profile_form_submitted_at = '2026-12-02T00:00:00Z' where id = pg_temp.a(n);
  insert into public.training_invites (employee_id, token_hash, sent_to, expires_at)
  values (pg_temp.e(n), encode(sha256(convert_to('pgtap-token-' || n, 'UTF8')), 'hex'), 'pgtap-cr-' || n || '@pgtap.invalid', now() + interval '1 day');
end $f$;
create function pg_temp.inv(n int) returns text language sql as $f$
  select coalesce(consumed_at::text, '-') || ' ' || (expires_at > now())::text from public.training_invites where employee_id = pg_temp.e(n)
$f$;
-- each path as the signed-in account: the invite and the setup link as authenticated, the guard-code link as service_role (as its grants say)
create function pg_temp.via(n int, p_path text) returns text language plpgsql as $f$
declare v_r jsonb;
begin
  perform set_config('request.jwt.claims', jsonb_build_object('sub', pg_temp.a(n), 'role', 'authenticated')::text, true);
  if p_path = 'guard_code' then set local role service_role; else set local role authenticated; end if;
  -- if / elsif, not one CASE expression: the executable check covers every branch's function once the role is set
  if p_path = 'invite' then v_r := public.link_profile_via_training_invite('pgtap-token-' || n);
  elsif p_path = 'setup' then v_r := public.link_profile_for_setup('2026-12-02T00:00:00Z', '{}'::jsonb);
  else v_r := public.link_profile_via_guard_code('PGT-CR-' || n, 'Juan Dela Cruz');
  end if;
  reset role;
  return v_r ->> 'outcome';
end $f$;
-- deny: a self sign-up (mailed AND a password; the employee's mail clicked, so confirmed) on each path: self_signup, nothing written
select pg_temp.selfsvc(301, true, '$2a$10$strangerchosenpasswordhashxxxxxxxxxxxxxxxxxxxxxxxxxxxx'); select pg_temp.confirm(301);
select is(pg_temp.via(301, 'invite'), 'self_signup', 'invite redemption by a confirmed self sign-up: self_signup');
select is(pg_temp.slot(301) || ' ' || pg_temp.prof(301) || ' ' || pg_temp.inv(301), '-|{} pending:{} - true', 'refused invite: employee unlinked, profile pending, invite unconsumed and unexpired');
select pg_temp.selfsvc(302, true, '$2a$10$strangerchosenpasswordhashxxxxxxxxxxxxxxxxxxxxxxxxxxxx'); select pg_temp.confirm(302);
select is(pg_temp.via(302, 'guard_code'), 'self_signup', 'guard-code link by a confirmed self sign-up: self_signup');
select is(pg_temp.slot(302) || ' ' || pg_temp.prof(302), '-|{} pending:{}', 'refused guard-code link: employee unlinked, profile pending');
select pg_temp.selfsvc(303, true, '$2a$10$strangerchosenpasswordhashxxxxxxxxxxxxxxxxxxxxxxxxxxxx'); select pg_temp.confirm(303);
select is(pg_temp.via(303, 'setup'), 'self_signup', 'profile-setup link by a confirmed self sign-up: self_signup');
select is(pg_temp.slot(303) || ' ' || pg_temp.prof(303), '-|{} pending:{}', 'refused profile-setup link: employee unlinked, profile pending');
-- allow: an app-created login (generated password, never mailed) links through the invite and consumes it
select pg_temp.selfsvc(304, false, '$2a$10$generatedpasswordhashxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx');
select is(pg_temp.via(304, 'invite'), 'linked', 'invite redemption by an app-created login: linked');
select is(pg_temp.slot(304) || ' ' || pg_temp.prof(304), pg_temp.a(304) || '|{} active:{guard}', 'linked app-created login: primary and active');
select ok((select consumed_at is not null from public.training_invites where employee_id = pg_temp.e(304)), 'linked app-created login: the invite is consumed');
-- allow: a Google takeover (stamp kept, password cleared) links through the invite
select pg_temp.selfsvc(305, true, '');
select is(pg_temp.via(305, 'invite'), 'linked', 'invite redemption by a Google-takeover login: linked');
select is(pg_temp.slot(305) || ' ' || pg_temp.prof(305), pg_temp.a(305) || '|{} active:{guard}', 'linked takeover login: primary and active');
-- the restated helper keeps its grants: no API role may call it
select is(has_function_privilege('authenticated', 'public._link_profile_to_employee(uuid,uuid)', 'EXECUTE')
          or has_function_privilege('anon', 'public._link_profile_to_employee(uuid,uuid)', 'EXECUTE')
          or has_function_privilege('service_role', 'public._link_profile_to_employee(uuid,uuid)', 'EXECUTE'), false, 'no API role may call _link_profile_to_employee');

-- ===== R6-F2: a login whose email was changed through Auth self-service is a self sign-up marker =================================
-- Proven on a private stack: a confirmed Google-only login (no confirmation mail, no password) whose owner changes its email ends with the
-- NEW address, confirmation_sent_at still NULL, email_change_sent_at set, and its google identity still holding the OLD address.
-- A google identity for the account; p_email is the address that identity carries
create function pg_temp.gid(n int, p_email text) returns void language sql as $f$
  insert into auth.identities (provider_id, user_id, identity_data, provider)
  values ('pgtap-sub-' || n, pg_temp.a(n), jsonb_build_object('sub', 'pgtap-sub-' || n, 'email', p_email), 'google')
$f$;
-- arm 1: email_change_sent_at set (the double-confirm change left its stamp)
select pg_temp.selfsvc(401, false, ''); select pg_temp.confirm(401);
update auth.users set email_change_sent_at = now() where id = pg_temp.a(401);
-- arm 2: a google identity still holding the old (stranger's) address
select pg_temp.selfsvc(402, false, ''); select pg_temp.confirm(402);
select pg_temp.gid(402, 'pgtap-cr-old-402@pgtap.invalid');
select is(public.auth_login_is_self_signup('pgtap-cr-401@pgtap.invalid'), true, 'auth_login_is_self_signup: changed email (email_change_sent_at set): true');
select is(public.auth_login_is_self_signup('pgtap-cr-402@pgtap.invalid'), true, 'auth_login_is_self_signup: google identity with another address: true');
select is(pg_temp.via(401, 'invite'), 'self_signup', 'invite redemption by a changed-email login (email_change_sent_at): self_signup');
select is(pg_temp.via(402, 'invite'), 'self_signup', 'invite redemption by a changed-email login (foreign google identity): self_signup');
select is(pg_temp.lk(401) ->> 'status' || '/' || (pg_temp.lk(401) ->> 'detail'), 'refused/self_signup', 'admin link of a changed-email login (email_change_sent_at): refused, self_signup');
select is(pg_temp.lk(402) ->> 'status' || '/' || (pg_temp.lk(402) ->> 'detail'), 'refused/self_signup', 'admin link of a changed-email login (foreign google identity): refused, self_signup');
select is(pg_temp.slot(401) || ' ' || pg_temp.prof(401) || ' ' || pg_temp.inv(401), '-|{} pending:{} - true', 'refused changed-email login (arm 1): nothing linked, invite unconsumed');
select is(pg_temp.slot(402) || ' ' || pg_temp.prof(402) || ' ' || pg_temp.inv(402), '-|{} pending:{} - true', 'refused changed-email login (arm 2): nothing linked, invite unconsumed');
-- allow (R4-B2): a genuine Google takeover whose identity carries the login's own address and no email change still links
select pg_temp.selfsvc(403, true, ''); select pg_temp.gid(403, 'pgtap-cr-403@pgtap.invalid');
select is(public.auth_login_is_self_signup('pgtap-cr-403@pgtap.invalid'), false, 'auth_login_is_self_signup: takeover whose google identity carries the login address: false');
select is(pg_temp.via(403, 'invite'), 'linked', 'invite redemption by a takeover login with a matching google identity: linked');
select pg_temp.pending(404, true, ''); select pg_temp.gid(404, 'PGTAP-CR-404@pgtap.invalid');
select is(pg_temp.lk(404) ->> 'status', 'ok', 'admin link of a takeover login with a matching google identity (any case): ok');

select * from finish();
rollback;
