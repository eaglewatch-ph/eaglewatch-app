// scripts/sql-arms/20270316100000-rehire-login-restore.mjs
// replay-ok: Disposable SQL test fixture with synthetic rows, not a migration generator.
//
// A rehired guard gets the login back (20270316100000): the automatic trigger, the admin's button and the one-time run, over a minimal
// fixture with the REAL text of the offboarding trigger, the self-sign-up activation guard, the status audit trigger and the permission
// helpers. Every login and employee is synthetic.
import fs from 'node:fs'

const MIG = fs.readFileSync('supabase/migrations/20270316100000_rehire_login_restore.sql', 'utf8')
const OFFBOARD_MIG = fs.readFileSync('supabase/migrations/20260603160001_offboard_account_revoke.sql', 'utf8')
const STATUS_AUDIT_FN = fs.readFileSync('supabase/migrations/20270116100300_employees_status_audit_bad_sub.sql', 'utf8')

const sliceFile = (file, from, to) => {
  const ls = fs.readFileSync(file, 'utf8').split('\n')
  const a = ls.findIndex((l) => l.includes(from))
  if (a === -1) throw new Error(`slice: start anchor not found in ${file}: ${from}`)
  const b = ls.findIndex((l, i) => i >= a && l.includes(to))
  if (b === -1) throw new Error(`slice: end anchor not found in ${file}: ${to}`)
  return ls.slice(a, b + 1).join('\n')
}
const SIGNUP_MIG = 'supabase/migrations/20270127100000_profile_setup_office_staff_claim.sql'
const SELF_SIGNUP_FN = sliceFile(SIGNUP_MIG, 'CREATE OR REPLACE FUNCTION public.auth_login_is_self_signup_by_id(', '$function$;')
const GUARD_FN = sliceFile(SIGNUP_MIG, 'CREATE OR REPLACE FUNCTION public.guard_profile_activation_self_signup()', 'REVOKE ALL ON FUNCTION public.guard_profile_activation_self_signup()')
const GUARD_TRG = sliceFile(SIGNUP_MIG, 'CREATE TRIGGER trg_profiles_activation_self_signup', 'EXECUTE FUNCTION public.guard_profile_activation_self_signup();')
const SECTION_EDIT_FN = sliceFile('supabase/migrations/20270114100200_resignation_sweep_people.sql', 'CREATE OR REPLACE FUNCTION public.resignation_section_edit_ok(', '$$;')
const TIER_FN = sliceFile('supabase/migrations/20261012200000_admin_tier_helpers.sql', 'CREATE OR REPLACE FUNCTION public.has_admin_tier_role(', '$fn$;')

const fixture = `
CREATE SCHEMA auth;
CREATE TABLE auth.users (id uuid PRIMARY KEY, email text, confirmation_sent_at timestamptz, encrypted_password text, email_change_sent_at timestamptz);
CREATE TABLE auth.identities (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), user_id uuid NOT NULL REFERENCES auth.users (id) ON DELETE CASCADE, provider text NOT NULL, identity_data jsonb);
CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS $f$ SELECT (NULLIF(current_setting('request.jwt.claims', true), '')::jsonb ->> 'sub')::uuid $f$;
CREATE TABLE public.profiles (id uuid PRIMARY KEY, status text NOT NULL DEFAULT 'pending', roles text[] NOT NULL DEFAULT '{}', email text,
  admin_classifications text[] NOT NULL DEFAULT '{}');
CREATE TABLE public.admin_section_restrictions (classification text NOT NULL, section_key text NOT NULL, restricted_action text NOT NULL DEFAULT 'all',
  PRIMARY KEY (classification, section_key, restricted_action));
INSERT INTO public.admin_section_restrictions VALUES ('no_hr', 'human-resources', 'write');
CREATE TABLE public.employees (id uuid PRIMARY KEY, employee_type text NOT NULL DEFAULT 'guard', status text NOT NULL DEFAULT 'on_duty',
  user_id uuid, linked_user_ids uuid[] NOT NULL DEFAULT '{}');
CREATE TABLE public.employees_status_audit (id bigserial PRIMARY KEY, employee_id uuid NOT NULL REFERENCES public.employees(id) ON DELETE CASCADE,
  old_status text, new_status text, changed_by uuid, changed_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE public.audit_log (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), created_at timestamptz NOT NULL DEFAULT now(), actor_id uuid, actor_email text,
  actor_role text NOT NULL DEFAULT 'system' CHECK (actor_role IN ('super_admin','department_manager','admin','supervisor','sa','guard','system','anonymous')),
  action text NOT NULL, resource_type text, resource_id text, metadata jsonb NOT NULL DEFAULT '{}'::jsonb);
${TIER_FN}
${SECTION_EDIT_FN}
${SELF_SIGNUP_FN}
${GUARD_FN}
${GUARD_TRG}
${STATUS_AUDIT_FN}
CREATE TRIGGER trg_employees_status_audit AFTER UPDATE OF status ON public.employees FOR EACH ROW EXECUTE FUNCTION public.log_employee_status_change();
${OFFBOARD_MIG}
-- Mimic Supabase: functions created in public are born executable by every API role; the migration's REVOKEs must undo it.
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT EXECUTE ON FUNCTIONS TO anon, authenticated, service_role;

CREATE SCHEMA fx;
CREATE FUNCTION fx.a(n int) RETURNS uuid LANGUAGE sql IMMUTABLE AS $f$ SELECT ('a9a9a9a9-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid $f$;
CREATE FUNCTION fx.e(n int) RETURNS uuid LANGUAGE sql IMMUTABLE AS $f$ SELECT ('e9e9e9e9-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid $f$;
-- a login with its Auth row (an address and no mailed confirmation: safe to activate)
CREATE FUNCTION fx.acct(n int, p_roles text[] DEFAULT '{guard}', p_status text DEFAULT 'active', p_cls text[] DEFAULT '{}') RETURNS void LANGUAGE sql AS $f$
  INSERT INTO auth.users (id, email) VALUES (fx.a(n), 'login' || n || '@example.invalid');
  INSERT INTO public.profiles (id, status, roles, email, admin_classifications) VALUES (fx.a(n), p_status, p_roles, 'login' || n || '@example.invalid', p_cls) $f$;
CREATE FUNCTION fx.emp(n int, p_acct int, p_status text DEFAULT 'on_duty', p_type text DEFAULT 'guard') RETURNS void LANGUAGE sql AS $f$
  INSERT INTO public.employees (id, status, employee_type, user_id) VALUES (fx.e(n), p_status, p_type, fx.a(p_acct)) $f$;
CREATE FUNCTION fx.go(n int, p_status text) RETURNS void LANGUAGE sql AS $f$ UPDATE public.employees SET status = p_status WHERE id = fx.e(n) $f$;
CREATE FUNCTION fx.pstatus(n int) RETURNS text LANGUAGE sql AS $f$ SELECT status FROM public.profiles WHERE id = fx.a(n) $f$;
CREATE FUNCTION fx.estatus(n int) RETURNS text LANGUAGE sql AS $f$ SELECT status FROM public.employees WHERE id = fx.e(n) $f$;
CREATE FUNCTION fx.roles(n int) RETURNS text[] LANGUAGE sql AS $f$ SELECT roles FROM public.profiles WHERE id = fx.a(n) $f$;
CREATE FUNCTION fx.nlog(p_action text, n int) RETURNS int LANGUAGE sql AS $f$
  SELECT count(*)::int FROM public.audit_log WHERE action = p_action AND resource_id = fx.a(n)::text $f$;
-- the button as the server action calls it: the expectation is read from the LIVE rows, p_over stands in for a stale screen
-- (its body names the function the migration under test creates later)
SET check_function_bodies = off;
CREATE FUNCTION fx.btn(p_actor int, p_acct int, p_emp int, p_roles text[] DEFAULT '{guard}', p_over jsonb DEFAULT '{}') RETURNS text LANGUAGE sql AS $f$
  SELECT concat_ws('/', r ->> 'status', r ->> 'detail')
    FROM (SELECT public.turn_login_back_on(fx.a(p_actor), fx.a(p_acct), fx.e(p_emp), p_roles,
            jsonb_build_object('employee_status', e.status, 'employee_type', e.employee_type, 'profile_roles', to_jsonb(p.roles)) || p_over) AS r
            FROM public.profiles p, public.employees e WHERE p.id = fx.a(p_acct) AND e.id = fx.e(p_emp)) x $f$;
`

const assert = (cond, msg) => `DO $t$ BEGIN IF (${cond}) IS NOT TRUE THEN RAISE EXCEPTION '${msg}'; END IF; END $t$;`
const BUTTON = 'public.turn_login_back_on(uuid,uuid,uuid,text[],jsonb)'
const HELPER = 'public._restore_rehired_logins(uuid,text)'

// employee 1 holds a primary and an alias login; employee 2 one login
const rehireWorld = `
SELECT fx.acct(1); SELECT fx.acct(2); SELECT fx.acct(3); SELECT fx.acct(4); SELECT fx.acct(5);
SELECT fx.emp(1, 1); UPDATE public.employees SET linked_user_ids = ARRAY[fx.a(2)] WHERE id = fx.e(1);
SELECT fx.emp(2, 3); SELECT fx.emp(3, 4); SELECT fx.emp(4, 5);
SELECT fx.go(1, 'resigned'); SELECT fx.go(2, 'dismissed'); SELECT fx.go(3, 'backout'); SELECT fx.go(4, 'awol_permanent');`

// acct 90 super admin, 91 admin who may edit HR, 92 admin who may not, 93 guard, 94 deactivated admin
const actors = `
SELECT fx.acct(90, '{admin,super_admin}');
SELECT fx.acct(91, '{admin}', 'active', '{ops}');
SELECT fx.acct(92, '{admin}', 'active', '{no_hr}');
SELECT fx.acct(93);
SELECT fx.acct(94, '{admin}', 'inactive', '{ops}');`

export default {
  fixture,
  payload: MIG,
  arms: [
    { name: 'SMOKE: the migration applies to an empty database; helper and button are closed to anon / authenticated',
      check: `
${assert(`EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = 'trg_restore_account_on_rehire' AND tgenabled = 'O')`, 'smoke: the rehire trigger must be on')}
${assert(`NOT has_function_privilege('anon', '${HELPER}', 'EXECUTE') AND NOT has_function_privilege('authenticated', '${HELPER}', 'EXECUTE')`, 'smoke: the helper must not be callable by a session role')}
${assert(`NOT has_function_privilege('anon', '${BUTTON}', 'EXECUTE') AND NOT has_function_privilege('authenticated', '${BUTTON}', 'EXECUTE')`, 'smoke: the button function must not be callable by a session role')}
${assert(`has_function_privilege('service_role', '${BUTTON}', 'EXECUTE')`, 'smoke: service_role must be able to call the button function')}
${assert(`(SELECT count(*) FROM public.audit_log) = 0`, 'smoke: the one-time run must do nothing on an empty database')}`,
      expect: 'pass' },

    { name: 'RESTORE: resigned / dismissed / backout / awol_permanent coming back turns on primary and alias guard logins, one audit row each',
      check: `
${rehireWorld}
${assert(`fx.pstatus(1) = 'inactive' AND fx.pstatus(2) = 'inactive' AND fx.pstatus(3) = 'inactive'`, 'restore: offboarding must have turned the logins off first')}
SELECT fx.go(1, 'on_duty'); SELECT fx.go(2, 'for_interview'); SELECT fx.go(3, 'on_duty'); SELECT fx.go(4, 'new_guard');
${assert(`fx.pstatus(1) = 'active' AND fx.pstatus(2) = 'active' AND fx.pstatus(3) = 'active' AND fx.pstatus(4) = 'active' AND fx.pstatus(5) = 'active'`, 'restore: the logins must be on again')}
${assert(`(SELECT count(*) FROM public.audit_log WHERE action = 'user.login.restored' AND actor_role = 'system' AND actor_id IS NULL AND actor_email IS NULL) = 5`, 'restore: one system audit row per login')}
${assert(`(SELECT metadata FROM public.audit_log WHERE resource_id = fx.a(2)::text) = jsonb_build_object('employee_id', fx.e(1), 'source', 'rehire')`, 'restore: the audit metadata carries ids and the source only')}`,
      expect: 'pass' },
    { name: 'RESTORE CONTROL: with the trigger off the logins stay off',
      inject: `ALTER TABLE public.employees DISABLE TRIGGER trg_restore_account_on_rehire;`,
      check: `
${rehireWorld}
SELECT fx.go(1, 'on_duty');
${assert(`fx.pstatus(1) = 'active' AND fx.pstatus(2) = 'active'`, 'restore: the logins must be on again')}`,
      expectError: 'restore: the logins must be on again' },

    { name: 'STAYS OFF: supervisor roles or type, pending, deceased, terminal to terminal, and a login a departed record also holds',
      check: `
SELECT fx.acct(10, '{guard,supervisor}'); SELECT fx.acct(11, '{guard}', 'pending'); SELECT fx.acct(12); SELECT fx.acct(13); SELECT fx.acct(14); SELECT fx.acct(15);
SELECT fx.emp(10, 10); SELECT fx.emp(11, 11); SELECT fx.emp(12, 12); SELECT fx.emp(13, 13); SELECT fx.emp(14, 14, 'on_duty', 'supervisor');
SELECT fx.emp(15, 15); SELECT fx.emp(16, 15);
SELECT fx.go(10, 'resigned'); SELECT fx.go(11, 'resigned'); SELECT fx.go(12, 'deceased'); SELECT fx.go(13, 'resigned'); SELECT fx.go(14, 'resigned');
SELECT fx.go(16, 'resigned'); SELECT fx.go(15, 'resigned');
SELECT fx.go(10, 'on_duty'); SELECT fx.go(11, 'on_duty'); SELECT fx.go(12, 'on_duty'); SELECT fx.go(13, 'dismissed'); SELECT fx.go(14, 'on_duty'); SELECT fx.go(15, 'on_duty');
${assert(`fx.pstatus(10) = 'inactive'`, 'stays off: a guard+supervisor login')}
${assert(`fx.pstatus(11) = 'pending'`, 'stays off: a pending login stays pending')}
${assert(`fx.pstatus(12) = 'inactive'`, 'stays off: deceased coming back needs an admin')}
${assert(`fx.pstatus(13) = 'inactive'`, 'stays off: terminal to terminal')}
${assert(`fx.pstatus(14) = 'inactive'`, 'stays off: a supervisor employee')}
${assert(`fx.pstatus(15) = 'inactive'`, 'stays off: a login a departed record also holds')}
${assert(`(SELECT count(*) FROM public.audit_log) = 0`, 'stays off: a login that does not qualify writes no audit row')}`,
      expect: 'pass' },

    { name: 'ERRORS: an unconfirmed (EWA01) login and any other error leave that login off, are recorded, and the employee write still commits',
      setup: `
CREATE FUNCTION public.t_boom() RETURNS trigger LANGUAGE plpgsql AS $f$ BEGIN RAISE EXCEPTION 'synthetic failure'; END $f$;`,
      check: `
SELECT fx.acct(20); SELECT fx.acct(21); SELECT fx.acct(22); SELECT fx.acct(23);
SELECT fx.emp(20, 20); UPDATE public.employees SET linked_user_ids = ARRAY[fx.a(21), fx.a(22)] WHERE id = fx.e(20); SELECT fx.emp(21, 23);
UPDATE public.employees SET status = 'resigned';
-- login 20 became a self sign-up (a mailed confirmation and a password); login 22's activation fails for another reason
UPDATE auth.users SET confirmation_sent_at = now(), encrypted_password = 'synthetic' WHERE id = fx.a(20);
CREATE TRIGGER zz_t_boom BEFORE UPDATE OF status ON public.profiles FOR EACH ROW WHEN (old.id = 'a9a9a9a9-0000-4000-8000-000000000022') EXECUTE FUNCTION public.t_boom();
-- one statement over several employees, as the roster import writes them
UPDATE public.employees SET status = 'on_duty';
${assert(`fx.estatus(20) = 'on_duty' AND fx.estatus(21) = 'on_duty'`, 'errors: the employee writes must commit')}
${assert(`fx.pstatus(20) = 'inactive' AND fx.pstatus(22) = 'inactive'`, 'errors: the failing logins stay off')}
${assert(`fx.pstatus(21) = 'active' AND fx.pstatus(23) = 'active'`, 'errors: the other logins still turn on')}
${assert(`(SELECT metadata ->> 'sqlstate' FROM public.audit_log WHERE action = 'user.login.restore_skipped' AND resource_id = fx.a(20)::text AND actor_role = 'system') = 'EWA01'`, 'errors: the unconfirmed login is recorded as skipped with EWA01')}
${assert(`(SELECT metadata FROM public.audit_log WHERE action = 'user.login.restore_skipped' AND resource_id = fx.a(22)::text) = jsonb_build_object('employee_id', fx.e(20), 'source', 'rehire', 'sqlstate', 'P0001')`, 'errors: another error is recorded by SQLSTATE only')}`,
      expect: 'pass' },

    { name: 'ON -> OFF -> ON -> OFF in one transaction ends off',
      check: `
SELECT fx.acct(30); SELECT fx.emp(30, 30);
BEGIN;
SELECT fx.go(30, 'resigned'); SELECT fx.go(30, 'on_duty'); SELECT fx.go(30, 'resigned'); SELECT fx.go(30, 'on_duty'); SELECT fx.go(30, 'resigned');
COMMIT;
${assert(`fx.pstatus(30) = 'inactive' AND fx.nlog('user.login.restored', 30) = 2`, 'on off: the last offboarding must win')}`,
      expect: 'pass' },

    { name: 'BUTTON allow: an entitled admin turns on a deceased-returned login, a demoted supervisor comes back as guard only, a super admin handles an admin login',
      check: `
${actors}
SELECT fx.acct(50); SELECT fx.acct(51, '{guard,supervisor}'); SELECT fx.acct(52, '{admin,guard}');
SELECT fx.emp(50, 50); SELECT fx.emp(51, 51); SELECT fx.emp(52, 52);
SELECT fx.go(50, 'deceased'); SELECT fx.go(51, 'resigned'); SELECT fx.go(52, 'deceased');
SELECT fx.go(50, 'on_duty'); SELECT fx.go(51, 'on_duty'); SELECT fx.go(52, 'on_duty');
${assert(`fx.pstatus(50) = 'inactive' AND fx.pstatus(51) = 'inactive' AND fx.pstatus(52) = 'inactive'`, 'button allow: all three were left for an admin')}
${assert(`fx.btn(91, 50, 50) = 'ok'`, 'button allow: an admin with the HR edit right')}
${assert(`fx.pstatus(50) = 'active'`, 'button allow: the login is on')}
${assert(`(SELECT actor_id = fx.a(91) AND actor_role = 'admin' AND metadata = jsonb_build_object('employee_id', fx.e(50), 'granted_roles', jsonb_build_array('guard')) FROM public.audit_log WHERE action = 'user.login.turned_on' AND resource_id = fx.a(50)::text)`, 'button allow: the audit row names the admin')}
${assert(`fx.btn(91, 50, 50) = 'not_off' AND fx.nlog('user.login.turned_on', 50) = 1`, 'button allow: a repeated click changes nothing')}
${assert(`fx.btn(90, 51, 51) = 'ok'`, 'button allow: super admin, demoted supervisor')}
${assert(`fx.pstatus(51) = 'active' AND fx.roles(51) = '{guard}'`, 'button allow: the demoted supervisor comes back with guard roles only')}
${assert(`fx.btn(90, 52, 52, '{guard,admin}') = 'ok' AND fx.roles(52) = '{guard,admin}'`, 'button allow: a super admin keeps the admin role the login already had')}`,
      expect: 'pass' },

    { name: 'BUTTON leaves it off: wrong actor, terminal employee, unlinked login, admin-tier login or role, stale screen, unconfirmed or unverifiable login',
      check: `
${actors}
SELECT fx.acct(60); SELECT fx.acct(61, '{admin,guard}'); SELECT fx.acct(62); SELECT fx.acct(63); SELECT fx.acct(64); SELECT fx.acct(65);
SELECT fx.emp(60, 60); SELECT fx.emp(61, 61); SELECT fx.emp(63, 63); SELECT fx.emp(64, 64); SELECT fx.emp(65, 65);
SELECT fx.go(60, 'deceased'); SELECT fx.go(61, 'deceased'); SELECT fx.go(63, 'resigned'); SELECT fx.go(64, 'deceased'); SELECT fx.go(65, 'deceased');
SELECT fx.go(60, 'on_duty'); SELECT fx.go(61, 'on_duty'); SELECT fx.go(64, 'on_duty'); SELECT fx.go(65, 'on_duty');
UPDATE public.profiles SET status = 'inactive' WHERE id = fx.a(62);
${assert(`fx.btn(93, 60, 60) = 'forbidden'`, 'button leaves it off: a guard')}
${assert(`fx.btn(94, 60, 60) = 'forbidden'`, 'button leaves it off: a deactivated admin')}
${assert(`fx.btn(92, 60, 60) = 'forbidden/human_resources'`, 'button leaves it off: an admin without the HR edit right')}
${assert(`fx.btn(91, 63, 63) = 'employee_inactive'`, 'button leaves it off: a terminal employee')}
${assert(`fx.btn(91, 62, 60) = 'not_linked'`, 'button leaves it off: a login not linked to this employee')}
${assert(`fx.btn(91, 61, 61, '{guard,admin}') = 'forbidden/admin_account'`, 'button leaves it off: a plain admin on an admin-tier login')}
${assert(`fx.btn(90, 60, 60, '{guard,admin}') = 'forbidden/roles'`, 'button leaves it off: granting an admin role the login did not have')}
${assert(`fx.btn(91, 60, 60, '{guard}', '{"employee_status":"for_interview"}') = 'changed/employee_status'`, 'button leaves it off: stale employee status')}
${assert(`fx.btn(91, 60, 60, '{guard}', '{"employee_type":"supervisor"}') = 'changed/employee_type'`, 'button leaves it off: stale employee type')}
${assert(`fx.btn(91, 60, 60, '{guard}', '{"profile_roles":["guard","supervisor"]}') = 'changed/profile_roles'`, 'button leaves it off: stale roles')}
UPDATE auth.users SET confirmation_sent_at = now(), encrypted_password = 'synthetic' WHERE id = fx.a(64);
UPDATE auth.users SET email = '' WHERE id = fx.a(65);
${assert(`fx.btn(91, 64, 64) = 'refused/self_signup'`, 'button leaves it off: an unconfirmed login is a refused status, not an exception')}
${assert(`fx.btn(91, 65, 65) = 'refused/unverified'`, 'button leaves it off: an unverifiable login is a refused status, not an exception')}
${assert(`(SELECT count(*) FROM public.profiles WHERE id IN (fx.a(60), fx.a(61), fx.a(62), fx.a(63), fx.a(64), fx.a(65)) AND status = 'inactive') = 6`, 'button leaves it off: every refused login stays off')}
${assert(`(SELECT count(*) FROM public.audit_log WHERE action = 'user.login.turned_on') = 0`, 'button leaves it off: nothing is audited as turned on')}`,
      expect: 'pass' },

    // deceased EVER, not only as the previous status: a return in steps must not turn the login on
    { name: 'STAYS OFF: deceased -> resigned -> on_duty needs an admin, and the button still turns it on',
      check: `
${actors}
SELECT fx.acct(70); SELECT fx.emp(70, 70);
SELECT fx.go(70, 'deceased'); SELECT fx.go(70, 'resigned'); SELECT fx.go(70, 'on_duty');
${assert(`fx.pstatus(70) = 'inactive' AND fx.nlog('user.login.restored', 70) = 0`, 'ever deceased: deceased -> resigned -> on_duty must stay off')}
${assert(`fx.btn(91, 70, 70) = 'ok' AND fx.pstatus(70) = 'active'`, 'ever deceased: the button must still work')}`,
      expect: 'pass' },
    { name: 'STAYS OFF: deceased -> on_duty -> resigned -> on_duty needs an admin, and the button still turns it on',
      check: `
${actors}
SELECT fx.acct(71); SELECT fx.emp(71, 71);
SELECT fx.go(71, 'deceased'); SELECT fx.go(71, 'on_duty'); SELECT fx.go(71, 'resigned'); SELECT fx.go(71, 'on_duty');
${assert(`fx.pstatus(71) = 'inactive' AND fx.nlog('user.login.restored', 71) = 0`, 'ever deceased: a later resignation and return must stay off')}
${assert(`fx.btn(91, 71, 71) = 'ok' AND fx.pstatus(71) = 'active'`, 'ever deceased: the button must still work')}`,
      expect: 'pass' },

    { name: 'BUTTON leaves it off: a login a departed record also holds (as alias or primary), until it is unlinked there',
      check: `
${actors}
SELECT fx.acct(72); SELECT fx.acct(73); SELECT fx.acct(74);
SELECT fx.emp(72, 72); SELECT fx.emp(73, 73); UPDATE public.employees SET linked_user_ids = ARRAY[fx.a(72)] WHERE id = fx.e(73);
SELECT fx.emp(74, 74); SELECT fx.emp(75, 74);
SELECT fx.go(73, 'resigned'); SELECT fx.go(72, 'resigned'); SELECT fx.go(72, 'on_duty');
SELECT fx.go(75, 'deceased'); SELECT fx.go(74, 'resigned'); SELECT fx.go(74, 'on_duty');
${assert(`fx.btn(91, 72, 72) = 'refused/departed_holder'`, 'button leaves it off: a departed record holds the login as an alias')}
${assert(`fx.btn(91, 74, 74) = 'refused/departed_holder'`, 'button leaves it off: a departed record holds the login as its primary')}
${assert(`fx.pstatus(72) = 'inactive' AND fx.pstatus(74) = 'inactive' AND (SELECT count(*) FROM public.audit_log WHERE action = 'user.login.turned_on') = 0`, 'button leaves it off: a refused click changes and audits nothing')}
UPDATE public.employees SET linked_user_ids = '{}' WHERE id = fx.e(73);
${assert(`fx.btn(91, 72, 72) = 'ok' AND fx.pstatus(72) = 'active'`, 'button allow: once unlinked from the departed record')}`,
      expect: 'pass' },

    { name: 'ONE-TIME RUN: turns on the logins of people who already came back, and leaves the others',
      // the world before the migration: no rehire trigger yet, so every returned employee still has an inactive login
      setup: `
SELECT fx.acct(40); SELECT fx.acct(41); SELECT fx.acct(42, '{guard}', 'inactive'); SELECT fx.acct(43); SELECT fx.acct(44, '{guard,supervisor}'); SELECT fx.acct(45); SELECT fx.acct(46); SELECT fx.acct(47);
SELECT fx.emp(40, 40); SELECT fx.emp(41, 41); SELECT fx.emp(42, 42); SELECT fx.emp(43, 43); SELECT fx.emp(44, 44); SELECT fx.emp(45, 45); SELECT fx.emp(46, 46); SELECT fx.emp(47, 47);
SELECT fx.go(40, 'resigned'); SELECT fx.go(41, 'deceased'); SELECT fx.go(43, 'resigned'); SELECT fx.go(44, 'resigned'); SELECT fx.go(45, 'dismissed'); SELECT fx.go(46, 'resigned');
SELECT fx.go(40, 'on_duty'); SELECT fx.go(41, 'on_duty'); SELECT fx.go(44, 'on_duty'); SELECT fx.go(45, 'for_interview'); SELECT fx.go(46, 'on_duty');
SELECT fx.go(45, 'on_duty'); SELECT fx.go(46, 'deceased'); SELECT fx.go(46, 'on_duty');
SELECT fx.go(47, 'deceased'); SELECT fx.go(47, 'resigned'); SELECT fx.go(47, 'on_duty');`,
      check: `
${assert(`fx.pstatus(40) = 'active' AND fx.pstatus(45) = 'active'`, 'one-time run: the qualifying logins are on')}
${assert(`fx.pstatus(41) = 'inactive' AND fx.pstatus(46) = 'inactive'`, 'one-time run: a return from deceased is left off')}
${assert(`fx.pstatus(47) = 'inactive'`, 'one-time run: ever deceased, with a later return from resigned, is left off')}
${assert(`fx.pstatus(42) = 'inactive'`, 'one-time run: no recorded return, left off')}
${assert(`fx.pstatus(43) = 'inactive' AND fx.pstatus(44) = 'inactive'`, 'one-time run: still gone, or supervisor roles, left off')}
${assert(`(SELECT count(*) FROM public.audit_log WHERE action = 'user.login.restored' AND metadata ->> 'source' = 'rehire_repair') = 2`, 'one-time run: the two restores are audited as the repair')}`,
      expect: 'pass' },
  ],
}
