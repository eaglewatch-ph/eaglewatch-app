// scripts/sql-arms/20270127100000-profile-setup-office-staff-claim.mjs
// replay-ok: Disposable SQL test fixture with synthetic rows, not a migration generator.
//
// Issue #3348, migration 20270127100000_profile_setup_office_staff_claim.sql: head-office staff sign up without a guard code.
// profiles.office_staff_claim is the person's own statement; submit_profile_setup(…, p_office_staff) is the only writer.
//
// THE FAILURES THIS CATCHES:
//   - the office exemption leaking: a non-office save with a blank guard code must still raise (an incomplete guard sign-up gets no stamp);
//   - a signed-in user setting office_staff_claim by writing profiles directly (UPDATE or INSERT) instead of through the function: today only the
//     admins_update_all policy writes profiles, and a future self-update policy would let a person badge themself;
//   - the deployed app's call (seven named arguments, no p_office_staff) breaking in the minutes between a deploy and this file being applied;
//   - an edit that does not carry the flag (office -> guard keeps the flag, guard -> office keeps the old code), or that reaches a deactivated login;
//   - Manage Users > Delete — force re-submit (reset_profile_setup) leaving the claim behind: the reset login would keep the Office staff badge and
//     reopen the form pre-ticked;
//   - the admin grant asking the self sign-up marker BY EMAIL after reading the Auth email: an email change in between made it answer false
//     ("safe") for an address no Auth row holds; auth_login_is_self_signup_by_id answers by user id (true / false, NULL for an unknown user) and is
//     callable by the service role only; it also answers NULL for an Auth row with no email (#3351 R4-B1), so the app fails closed as before;
//   - the same grant's marker check and its activating UPDATE being two requests: an Auth email change landing between them left the login active.
//     trg_profiles_activation_self_signup refuses a move to 'active' while the login's Auth row exists and the by-id marker is not FALSE (SQLSTATE EWA01 for TRUE; EWA02 for NULL, a
//     blank email: #3351 R5-B2; its own code so missing evidence is never worded as unsafe: #3361 R1-B2), in the write itself, after reading that Auth row FOR SHARE so an uncommitted concurrent Auth UPDATE is waited out (#3351 R5-B3).
//
// WORLD: profiles modelled on the live catalog (docs: .review snapshot 2026-12-09): RLS on; policies admins_update_all (UPDATE) and
// authenticated_read_all (SELECT) only, NO INSERT policy and NO self-update policy; table grants wide on purpose (SELECT, INSERT, UPDATE to
// authenticated) so that it is the policy, not a missing grant, that refuses. The pre-migration submit_profile_setup is the 20270108100000 body
// (identical to production's pg_get_functiondef), sliced from that file with its REVOKE / GRANT.
import { readFileSync } from 'node:fs'
import { assert, asAuth, asService, asPostgres, id, slice } from './lib/kit.mjs'

const MIG = 'supabase/migrations/20270127100000_profile_setup_office_staff_claim.sql'
const PREV = 'supabase/migrations/20270108100000_pending_self_edit_db_agreement.sql'
const OLD_FN = slice(PREV, 'create function public.submit_profile_setup(', 'grant  execute on function public.submit_profile_setup(')
const MIGRATION = readFileSync(MIG, 'utf8')

// a control is a text mutation of the migration that must change something
const mutate = (from, to, label) => {
  if (!MIGRATION.includes(from)) throw new Error(`control ${label}: text not found in ${MIG}`)
  return MIGRATION.replace(from, () => to)
}

const FRESH = 1, SUBMITTED = 2, DEACTIVATED = 3, ADMIN = 4, ACTIVE = 5, SELF_SIGNUP = 6, APP_MADE = 7, EMAIL_CHANGED = 8, GOOGLE_OTHER_MAIL = 10, BLANK_NULL = 11, BLANK_SPACES = 12, CONF_CHANGED = 13, CONF_FOREIGN = 14, CONF_PLAIN = 15
const UNKNOWN = 99
const STAMP = '2026-11-01 00:00:00+00'

const fixture = `
ALTER ROLE service_role BYPASSRLS;
CREATE SCHEMA auth;
CREATE TABLE auth.users (id uuid PRIMARY KEY, email text, confirmation_sent_at timestamptz, encrypted_password text, email_change_sent_at timestamptz, email_confirmed_at timestamptz);
CREATE TABLE auth.identities (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), user_id uuid NOT NULL, provider text NOT NULL, identity_data jsonb);
CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE
  AS $$ SELECT (nullif(current_setting('request.jwt.claims', true), '')::jsonb->>'sub')::uuid $$;
GRANT USAGE ON SCHEMA auth TO authenticated, service_role;
CREATE TABLE public.profiles (
  id uuid PRIMARY KEY,
  email text NOT NULL,
  full_name text,
  roles text[] NOT NULL DEFAULT '{}',
  status text NOT NULL DEFAULT 'pending',
  created_at timestamptz NOT NULL DEFAULT now(),
  guard_code_input text,
  first_name text, middle_name text, last_name text, suffix text, contact_number text,
  profile_form_submitted_at timestamptz
);
CREATE FUNCTION public.is_active_user() RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public
  AS $$ SELECT EXISTS (SELECT 1 FROM public.profiles WHERE id = auth.uid() AND status = 'active') $$;
CREATE FUNCTION public.is_admin() RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public
  AS $$ SELECT EXISTS (SELECT 1 FROM public.profiles WHERE id = auth.uid() AND status = 'active' AND roles @> ARRAY['admin']) $$;
-- what reset_profile_setup reads besides profiles: the employee rows holding the login, and the admin-tier role test
CREATE TABLE public.employees (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), user_id uuid, linked_user_ids uuid[] NOT NULL DEFAULT '{}', email text);
-- the sign-up auto-link, reduced to what matters here: it links the employee holding the address and ACTIVATES the profile (as the live one does)
CREATE FUNCTION public.auto_link_account_by_email(p_uid uuid, p_email text) RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path TO 'public' AS $f$
BEGIN
  UPDATE public.employees SET user_id = p_uid WHERE lower(email) = lower(p_email) AND user_id IS NULL;
  UPDATE public.profiles SET status = 'active', roles = ARRAY['guard'] WHERE id = p_uid;
END $f$;
CREATE FUNCTION public.has_admin_tier_role(r text[]) RETURNS boolean LANGUAGE sql IMMUTABLE AS $$ SELECT coalesce(r && ARRAY['admin', 'super_admin'], false) $$;
ALTER TABLE public.profiles ENABLE ROW LEVEL SECURITY;
-- the live policy set (the only two on profiles): no INSERT policy, no self-update policy
CREATE POLICY admins_update_all ON public.profiles FOR UPDATE TO authenticated
  USING ((SELECT is_active_user()) AND (SELECT is_admin()));
CREATE POLICY authenticated_read_all ON public.profiles FOR SELECT TO authenticated
  USING (id = (SELECT auth.uid()) OR (SELECT is_active_user()));
GRANT SELECT, INSERT, UPDATE ON public.profiles TO authenticated;
GRANT ALL ON public.profiles TO service_role;

INSERT INTO auth.users VALUES
  ('${id(FRESH)}', 'fresh@example.invalid'), ('${id(SUBMITTED)}', 'submitted@example.invalid'), ('${id(DEACTIVATED)}', 'off@example.invalid'),
  ('${id(ADMIN)}', 'admin@example.invalid'), ('${id(ACTIVE)}', 'active@example.invalid'), ('${id(9)}', 'noprofile@example.invalid');
-- the marker's inputs: a self sign-up (confirmation mail sent + a password), an app-created login (a password, no confirmation mail), a login whose
-- email was changed through Auth, and a Google login whose identity holds another address than the login's
INSERT INTO auth.users (id, email, confirmation_sent_at, encrypted_password, email_change_sent_at) VALUES
  ('${id(SELF_SIGNUP)}', 'selfsignup@example.invalid', '${STAMP}', 'x', NULL),
  ('${id(APP_MADE)}', 'appmade@example.invalid', NULL, 'x', NULL),
  ('${id(EMAIL_CHANGED)}', 'changed@example.invalid', NULL, NULL, '${STAMP}'),
  ('${id(GOOGLE_OTHER_MAIL)}', 'google@example.invalid', NULL, NULL, NULL),
  ('${id(BLANK_NULL)}', NULL, NULL, 'x', NULL),
  ('${id(BLANK_SPACES)}', '   ', NULL, 'x', NULL);
INSERT INTO auth.identities (user_id, provider, identity_data) VALUES
  ('${id(APP_MADE)}', 'email', '{"email":"appmade@example.invalid"}'),
  ('${id(GOOGLE_OTHER_MAIL)}', 'google', '{"email":"other@example.invalid"}');
-- the email-confirmation arm's inputs (K): pending sign-ups, each with an employee on its address: a changed email, a foreign-address identity, a plain one
INSERT INTO auth.users (id, email, confirmation_sent_at, encrypted_password, email_change_sent_at) VALUES
  ('${id(CONF_CHANGED)}', 'confchanged@example.invalid', NULL, NULL, '${STAMP}'),
  ('${id(CONF_FOREIGN)}', 'confforeign@example.invalid', NULL, NULL, NULL),
  ('${id(CONF_PLAIN)}', 'confplain@example.invalid', NULL, NULL, NULL);
INSERT INTO auth.identities (user_id, provider, identity_data) VALUES ('${id(CONF_FOREIGN)}', 'google', '{"email":"elsewhere@example.invalid"}');
INSERT INTO public.profiles (id, email) VALUES
  ('${id(CONF_CHANGED)}', 'confchanged@example.invalid'), ('${id(CONF_FOREIGN)}', 'confforeign@example.invalid'), ('${id(CONF_PLAIN)}', 'confplain@example.invalid');
INSERT INTO public.employees (email) VALUES ('confchanged@example.invalid'), ('confforeign@example.invalid'), ('confplain@example.invalid');
-- the sign-in trigger's row: pending, nothing submitted yet
INSERT INTO public.profiles (id, email, full_name) VALUES ('${id(FRESH)}', 'fresh@example.invalid', 'Juan Dela Cruz');
INSERT INTO public.profiles (id, email, guard_code_input, first_name, last_name, contact_number, profile_form_submitted_at) VALUES
  ('${id(SUBMITTED)}', 'submitted@example.invalid', 'G-1', 'Juan', 'Cruz', '09000000001', '${STAMP}');
INSERT INTO public.profiles (id, email, status) VALUES ('${id(DEACTIVATED)}', 'off@example.invalid', 'inactive');
INSERT INTO public.profiles (id, email, status, roles) VALUES ('${id(ADMIN)}', 'admin@example.invalid', 'active', ARRAY['admin']);
INSERT INTO public.profiles (id, email, status) VALUES ('${id(ACTIVE)}', 'active@example.invalid', 'active');
-- the activation trigger's inputs: pending logins of every marker answer (true, false, NULL for no Auth row / no email), and an ACTIVE marker login
INSERT INTO public.profiles (id, email) VALUES
  ('${id(SELF_SIGNUP)}', 'selfsignup@example.invalid'), ('${id(EMAIL_CHANGED)}', 'changed@example.invalid'), ('${id(APP_MADE)}', 'appmade@example.invalid'),
  ('${id(BLANK_NULL)}', 'blank1@example.invalid'), ('${id(BLANK_SPACES)}', 'blank2@example.invalid'), ('${id(UNKNOWN)}', 'unknown@example.invalid');
INSERT INTO public.profiles (id, email, status) VALUES ('${id(GOOGLE_OTHER_MAIL)}', 'google@example.invalid', 'active');

${OLD_FN}
`

// One call as the signed-in user; its outcome is kept in session settings so the arm can assert it as the owner afterwards.
const call = (n, args) => `
${asAuth(n)}
SELECT set_config('arm.st', '', false), set_config('arm.msg', '', false), set_config('arm.stamp', '', false);
DO $t$ BEGIN
  PERFORM set_config('arm.stamp', coalesce(public.submit_profile_setup(${args})::text, 'NULL'), false);
  PERFORM set_config('arm.st', 'ok', false);
EXCEPTION WHEN OTHERS THEN
  PERFORM set_config('arm.st', SQLSTATE, false); PERFORM set_config('arm.msg', SQLERRM, false);
END $t$;
${asPostgres}`

const NAMES = `'Juan', '', 'Dela Cruz', '', '09000000001'`
const row = (n) => `(SELECT p FROM public.profiles p WHERE p.id = '${id(n)}')`
const REQUIRED = 'Guard code, first name, last name, and contact number are required.'

// A. head-office staff save with no guard code: succeeds, flag set, code NULL, still pending, stamped
const officeSaves = `
${call(FRESH, `'', ${NAMES}, '', true`)}
${assert(`current_setting('arm.st') = 'ok' AND current_setting('arm.stamp') <> 'NULL'`, 'A: an office-staff save with a blank guard code must succeed and return the stamp it wrote')}
${assert(`(SELECT office_staff_claim FROM public.profiles WHERE id = '${id(FRESH)}')
  AND (SELECT guard_code_input FROM public.profiles WHERE id = '${id(FRESH)}') IS NULL
  AND (SELECT status FROM public.profiles WHERE id = '${id(FRESH)}') = 'pending'
  AND (SELECT profile_form_submitted_at::text FROM public.profiles WHERE id = '${id(FRESH)}') = current_setting('arm.stamp')
  AND (SELECT first_name || '|' || last_name || '|' || contact_number FROM public.profiles WHERE id = '${id(FRESH)}') = 'Juan|Dela Cruz|09000000001'`,
  'A: the office save must store the flag, a NULL guard code, the names and the stamp, and leave the login pending')}`

// A+. the positive twin of B: a guard sign-up WITH a code is saved, flag false, code stored
const guardSaves = `
${call(FRESH, `'G-77', ${NAMES}, '', false`)}
${assert(`current_setting('arm.st') = 'ok' AND current_setting('arm.stamp') <> 'NULL'`, 'A+: a guard save with a code must succeed')}
${assert(`NOT (SELECT office_staff_claim FROM public.profiles WHERE id = '${id(FRESH)}')
  AND (SELECT guard_code_input FROM public.profiles WHERE id = '${id(FRESH)}') = 'G-77'`, 'A+: a guard save must store the code and leave the flag false')}`

// B. a non-office save with a blank code (empty, spaces, U+00A0, NULL, flag NULL) still raises and writes nothing
const blankStillRefused = (codeSql, flagSql, label) => `
${call(FRESH, `${codeSql}, ${NAMES}, '', ${flagSql}`)}
${assert(`current_setting('arm.st') = 'P0001' AND current_setting('arm.msg') = '${REQUIRED}'`, `B: ${label} must be refused with the required-fields message`)}
${assert(`(SELECT profile_form_submitted_at FROM public.profiles WHERE id = '${id(FRESH)}') IS NULL
  AND NOT (SELECT office_staff_claim FROM public.profiles WHERE id = '${id(FRESH)}')`, `B: ${label} must write no stamp and no flag`)}`
const blankArms = `
${blankStillRefused(`''`, 'false', 'a blank code without the office flag')}
${blankStillRefused(`'   '`, 'false', 'a spaces-only code without the office flag')}
${blankStillRefused(`E'\\u00a0'`, 'false', 'a no-break-space code without the office flag')}
${blankStillRefused(`NULL`, 'NULL', 'a NULL code with a NULL office flag')}`

// B2. office staff still need name and contact
const officeNeedsNameAndContact = `
${call(FRESH, `'', '', '', 'Dela Cruz', '', '09000000001', '', true`)}
${assert(`current_setting('arm.st') = 'P0001'`, 'B2: an office save with a blank first name must be refused')}
${call(FRESH, `'', 'Juan', '', '  ', '', '09000000001', '', true`)}
${assert(`current_setting('arm.st') = 'P0001'`, 'B2: an office save with a blank last name must be refused')}
${call(FRESH, `'', 'Juan', '', 'Dela Cruz', '', '', '', true`)}
${assert(`current_setting('arm.st') = 'P0001'`, 'B2: an office save with a blank contact number must be refused')}
${assert(`(SELECT profile_form_submitted_at FROM public.profiles WHERE id = '${id(FRESH)}') IS NULL`, 'B2: nothing may be stamped by the refused office saves')}
${call(FRESH, `'', 'Juan', '', 'Dela Cruz', '', '09000000001', '', true`)}
${assert(`current_setting('arm.st') = 'ok'`, 'B2 twin: the same office save with all three present must succeed')}`

// C. the deployed app's call: seven NAMED arguments, no p_office_staff
const sevenNamedArgs = `
${call(FRESH, `p_guard_code => 'G-88', p_first_name => 'Juan', p_middle_name => '', p_last_name => 'Dela Cruz', p_suffix => '', p_contact_number => '09000000001', p_expected_stamp => ''`)}
${assert(`current_setting('arm.st') = 'ok' AND current_setting('arm.stamp') <> 'NULL'`, 'C: the seven-named-argument call must still work')}
${assert(`NOT (SELECT office_staff_claim FROM public.profiles WHERE id = '${id(FRESH)}')
  AND (SELECT guard_code_input FROM public.profiles WHERE id = '${id(FRESH)}') = 'G-88'`, 'C: the old call must store the code and leave the flag false')}`

// D. a signed-in user cannot set the flag by writing profiles directly
const asUser = (n, sql) => `${asAuth(n)}\n${sql}\n${asPostgres}`
const directWritesDenied = `
${asUser(FRESH, `UPDATE public.profiles SET office_staff_claim = true WHERE id = '${id(FRESH)}';`)}
${asUser(ACTIVE, `UPDATE public.profiles SET office_staff_claim = true WHERE id = '${id(ACTIVE)}';`)}
${assert(`NOT EXISTS (SELECT 1 FROM public.profiles WHERE office_staff_claim)`, 'D: a pending or active non-admin user must not set office_staff_claim by UPDATE on profiles')}
${asAuth(9)}
SELECT set_config('arm.st', '', false);
DO $t$ BEGIN
  INSERT INTO public.profiles (id, email, office_staff_claim) VALUES ('${id(9)}', 'noprofile@example.invalid', true);
  PERFORM set_config('arm.st', 'ok', false);
EXCEPTION WHEN OTHERS THEN PERFORM set_config('arm.st', SQLSTATE, false);
END $t$;
${asPostgres}
${assert(`current_setting('arm.st') = '42501' AND NOT EXISTS (SELECT 1 FROM public.profiles WHERE id = '${id(9)}')`, 'D: a signed-in user must not INSERT a profile row with the flag (no INSERT policy)')}`

// D+. positive twins: the same writes are possible for who may write profiles (an admin by policy, the service role by bypass), so D is not passing on a dead fixture
const directWritesAllowedForWriters = `
${asUser(ADMIN, `UPDATE public.profiles SET office_staff_claim = true WHERE id = '${id(ACTIVE)}';`)}
${assert(`(SELECT office_staff_claim FROM public.profiles WHERE id = '${id(ACTIVE)}')`, 'D+: an admin must be able to UPDATE the column (the fixture policy is live)')}
${asService}
INSERT INTO public.profiles (id, email, office_staff_claim) VALUES ('${id(9)}', 'noprofile@example.invalid', true);
${asPostgres}
${assert(`(SELECT office_staff_claim FROM public.profiles WHERE id = '${id(9)}')`, 'D+: the service role must be able to INSERT the column')}`

// E. an edit carries the flag both ways; a deactivated login writes nothing
const editSwitches = `
${call(SUBMITTED, `'', 'Juan', '', 'Cruz', '', '09000000001', '${STAMP}', true`)}
${assert(`current_setting('arm.st') = 'ok' AND current_setting('arm.stamp') <> 'NULL' AND current_setting('arm.stamp') <> '${STAMP}'`, 'E: a guard sign-up edited to office staff must save and move the stamp')}
${assert(`(SELECT office_staff_claim FROM public.profiles WHERE id = '${id(SUBMITTED)}')
  AND (SELECT guard_code_input FROM public.profiles WHERE id = '${id(SUBMITTED)}') IS NULL`, 'E: the edit to office staff must set the flag and clear the old guard code')}
${call(SUBMITTED, `'G-2', 'Juan', '', 'Cruz', '', '09000000001', '2020-01-01 00:00:00+00', false`)}
${assert(`current_setting('arm.st') = 'P0001' AND current_setting('arm.msg') = 'details_changed'`, 'E: a stale stamp must still raise details_changed (the lock compare is kept)')}`

const officeToGuard = `
${call(SUBMITTED, `'', 'Juan', '', 'Cruz', '', '09000000001', '${STAMP}', true`)}
${assert(`current_setting('arm.st') = 'ok'`, 'E2: fixture step: the edit to office staff must save')}
${call(SUBMITTED, `'G-2', 'Juan', '', 'Cruz', '', '09000000001', (SELECT profile_form_submitted_at::text FROM public.profiles WHERE id = '${id(SUBMITTED)}'), false`)}
${assert(`current_setting('arm.st') = 'ok' AND current_setting('arm.stamp') <> 'NULL'`, 'E2: an office sign-up edited back to a guard sign-up must save')}
${assert(`NOT (SELECT office_staff_claim FROM public.profiles WHERE id = '${id(SUBMITTED)}')
  AND (SELECT guard_code_input FROM public.profiles WHERE id = '${id(SUBMITTED)}') = 'G-2'`, 'E2: the edit back to a guard sign-up must clear the flag and store the code')}`

const deactivatedWritesNothing = `
${call(DEACTIVATED, `'', ${NAMES}, '', true`)}
${assert(`current_setting('arm.st') = 'ok' AND current_setting('arm.stamp') = 'NULL'`, 'E3: a deactivated login gets NULL back (nothing written), like every other save')}
${assert(`NOT (SELECT office_staff_claim FROM public.profiles WHERE id = '${id(DEACTIVATED)}')
  AND (SELECT profile_form_submitted_at FROM public.profiles WHERE id = '${id(DEACTIVATED)}') IS NULL`, 'E3: a deactivated login must not get the flag or a stamp')}
${call(FRESH, `'', ${NAMES}, '', true`)}
${assert(`(SELECT office_staff_claim FROM public.profiles WHERE id = '${id(FRESH)}')`, 'E3 twin: the same call by a pending login must write the flag')}`

// F. shape: one function, the new signature, the old grants
const shape = `
${assert(`(SELECT count(*) FROM pg_proc WHERE proname = 'submit_profile_setup' AND pronamespace = 'public'::regnamespace) = 1
  AND EXISTS (SELECT 1 FROM pg_proc WHERE oid = 'public.submit_profile_setup(text, text, text, text, text, text, text, boolean)'::regprocedure AND prosecdef AND prorettype = 'timestamptz'::regtype
    AND proconfig = ARRAY['search_path=public'])`, 'F: exactly one submit_profile_setup, the eight-parameter SECURITY DEFINER one returning the stamp, search_path pinned')}
${assert(`has_function_privilege('authenticated', 'public.submit_profile_setup(text, text, text, text, text, text, text, boolean)', 'EXECUTE')
  AND has_function_privilege('service_role', 'public.submit_profile_setup(text, text, text, text, text, text, text, boolean)', 'EXECUTE')
  AND NOT has_function_privilege('anon', 'public.submit_profile_setup(text, text, text, text, text, text, text, boolean)', 'EXECUTE')
  AND NOT EXISTS (SELECT 1 FROM pg_proc p, aclexplode(p.proacl) a WHERE p.proname = 'submit_profile_setup' AND a.grantee = 0)`, 'F: authenticated and service_role execute; anon and PUBLIC do not')}
${assert(`EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'profiles' AND column_name = 'office_staff_claim'
  AND is_nullable = 'NO' AND column_default = 'false' AND data_type = 'boolean')`, 'F: office_staff_claim must be boolean NOT NULL default false')}
${assert(`NOT EXISTS (SELECT 1 FROM public.profiles WHERE office_staff_claim)`, 'F: no existing row may carry the flag after the migration')}`

// H. Manage Users > Delete — force re-submit clears the claim with the other submitted answers; the same reset leaves a guard sign-up's other state alone
const resetClearsClaim = `
UPDATE public.profiles SET office_staff_claim = true WHERE id = '${id(SUBMITTED)}';
UPDATE public.employees SET user_id = NULL;
DO $t$ BEGIN
  PERFORM set_config('arm.reset', public.reset_profile_setup('${id(ADMIN)}', '${id(SUBMITTED)}', ARRAY[]::text[], 'pending', ARRAY[]::text[])->>'status', false);
END $t$;
${assert(`current_setting('arm.reset') = 'ok'`, 'H: fixture step: the reset must answer ok')}
${assert(`NOT (SELECT office_staff_claim FROM public.profiles WHERE id = '${id(SUBMITTED)}')
  AND (SELECT profile_form_submitted_at FROM public.profiles WHERE id = '${id(SUBMITTED)}') IS NULL
  AND (SELECT guard_code_input FROM public.profiles WHERE id = '${id(SUBMITTED)}') IS NULL`, 'H: a reset login must not keep office_staff_claim')}`

// I. the by-id self sign-up marker (#3351 R3-B1): allow (the service role gets true / false / NULL) and deny (nobody else can ask it)
const markerById = `
${asService}
SELECT set_config('arm.m1', coalesce(public.auth_login_is_self_signup_by_id('${id(SELF_SIGNUP)}')::text, 'NULL'), false),
       set_config('arm.m2', coalesce(public.auth_login_is_self_signup_by_id('${id(APP_MADE)}')::text, 'NULL'), false),
       set_config('arm.m3', coalesce(public.auth_login_is_self_signup_by_id('${id(UNKNOWN)}')::text, 'NULL'), false),
       set_config('arm.m4', coalesce(public.auth_login_is_self_signup_by_id('${id(EMAIL_CHANGED)}')::text, 'NULL'), false),
       set_config('arm.m5', coalesce(public.auth_login_is_self_signup_by_id('${id(GOOGLE_OTHER_MAIL)}')::text, 'NULL'), false),
       set_config('arm.m6', coalesce(public.auth_login_is_self_signup_by_id('${id(BLANK_NULL)}')::text, 'NULL'), false),
       set_config('arm.m7', coalesce(public.auth_login_is_self_signup_by_id('${id(BLANK_SPACES)}')::text, 'NULL'), false);
${asPostgres}
${assert(`current_setting('arm.m1') = 'true'`, 'I: a self-signed-up password login must carry the marker')}
${assert(`current_setting('arm.m2') = 'false'`, 'I: an app-created login must not carry the marker')}
${assert(`current_setting('arm.m3') = 'NULL'`, 'I: an unknown user id must answer NULL, never false')}
${assert(`current_setting('arm.m4') = 'true'`, 'I: a login whose email was changed through Auth must carry the marker')}
${assert(`current_setting('arm.m5') = 'true'`, 'I: a login with an identity holding another address must carry the marker')}
${assert(`current_setting('arm.m6') = 'NULL' AND current_setting('arm.m7') = 'NULL'`, 'I: an Auth row with a NULL or blank email must answer NULL (fail closed), never false')}
${assert(`has_function_privilege('service_role', 'public.auth_login_is_self_signup_by_id(uuid)', 'EXECUTE')
  AND NOT has_function_privilege('anon', 'public.auth_login_is_self_signup_by_id(uuid)', 'EXECUTE')
  AND NOT has_function_privilege('authenticated', 'public.auth_login_is_self_signup_by_id(uuid)', 'EXECUTE')
  AND NOT EXISTS (SELECT 1 FROM pg_proc p, aclexplode(p.proacl) a WHERE p.proname = 'auth_login_is_self_signup_by_id' AND a.grantee = 0)
  AND EXISTS (SELECT 1 FROM pg_proc WHERE proname = 'auth_login_is_self_signup_by_id' AND prosecdef AND proconfig = ARRAY['search_path=public, pg_temp'])`,
  'I: only the service role may execute the by-id marker (not anon, authenticated or PUBLIC); SECURITY DEFINER with a pinned search_path')}`

// J. the activation trigger (#3351 R4-B2, #3351 R5-B2/B3): a profile may not MOVE TO 'active' while its Auth row exists and the by-id marker is not FALSE. Deny: a self
// sign-up, a changed email and a login whose email went blank (NULL answer) are refused (also when REactivated from inactive), nothing written. Allow: an
// app-created login and a login with no Auth row activate. Untouched: an UPDATE that does not change the status, or keeps it 'active', on a marker login.
const tryActivate = (n, key) => `
DO $t$ BEGIN
  UPDATE public.profiles SET status = 'active' WHERE id = '${id(n)}';
  PERFORM set_config('arm.${key}', 'ok', false);
EXCEPTION WHEN OTHERS THEN
  PERFORM set_config('arm.${key}', SQLSTATE || '/' || SQLERRM, false);
END $t$;`
const statusOf = (n) => `(SELECT status FROM public.profiles WHERE id = '${id(n)}')`
const activationTrigger = `
${tryActivate(SELF_SIGNUP, 'j1')}
${tryActivate(EMAIL_CHANGED, 'j2')}
${tryActivate(APP_MADE, 'j3')}
${tryActivate(UNKNOWN, 'j4')}
${tryActivate(BLANK_NULL, 'j5')}
${tryActivate(BLANK_SPACES, 'j6')}
${assert(`current_setting('arm.j1') = 'EWA01/activation_self_signup_refused' AND ${statusOf(SELF_SIGNUP)} = 'pending'`, 'J: activating a self sign-up login by UPDATE must raise activation_self_signup_refused and leave it pending')}
${assert(`current_setting('arm.j2') = 'EWA01/activation_self_signup_refused' AND ${statusOf(EMAIL_CHANGED)} = 'pending'`, 'J: activating a login whose email was changed through Auth must raise and leave it pending')}
${assert(`current_setting('arm.j3') = 'ok' AND ${statusOf(APP_MADE)} = 'active'`, 'J allow: activating an app-created login must succeed')}
${assert(`current_setting('arm.j4') = 'ok' AND ${statusOf(UNKNOWN)} = 'active'`, 'J allow: a profile with no Auth row must still activate')}
${assert(`current_setting('arm.j5') = 'EWA02/activation_self_signup_unverified' AND current_setting('arm.j6') = 'EWA02/activation_self_signup_unverified' AND ${statusOf(BLANK_NULL)} = 'pending' AND ${statusOf(BLANK_SPACES)} = 'pending'`, 'J: activating a login whose Auth email is blank (NULL answer) must raise EWA02 (evidence missing, not the marker refusal EWA01) and leave it pending')}
${assert(`(SELECT pg_get_functiondef(p.oid) FROM pg_proc p WHERE p.proname = 'guard_profile_activation_self_signup') ~* 'FROM auth\\.users [a-z]+ WHERE [a-z.]+ = NEW\\.id FOR SHARE'`, 'J: the trigger must read the Auth row FOR SHARE before judging the marker')}
-- untouched: an active marker login (GOOGLE_OTHER_MAIL) keeps being updated, also with status set to the value it already holds
DO $t$ BEGIN
  UPDATE public.profiles SET status = 'active', roles = ARRAY['admin'] WHERE id = '${id(GOOGLE_OTHER_MAIL)}';
  UPDATE public.profiles SET full_name = 'Renamed' WHERE id = '${id(SELF_SIGNUP)}';
  PERFORM set_config('arm.j7', 'ok', false);
EXCEPTION WHEN OTHERS THEN
  PERFORM set_config('arm.j7', SQLSTATE || '/' || SQLERRM, false);
END $t$;
${assert(`current_setting('arm.j7') = 'ok' AND ${statusOf(GOOGLE_OTHER_MAIL)} = 'active' AND ${statusOf(SELF_SIGNUP)} = 'pending'`, 'J untouched: a marker login updated without a status change, or with status kept active, must not be refused')}
-- leaving 'active' is never refused, and coming back is (reactivation counts as moving to active)
UPDATE public.profiles SET status = 'inactive' WHERE id = '${id(GOOGLE_OTHER_MAIL)}';
${tryActivate(GOOGLE_OTHER_MAIL, 'j8')}
${assert(`current_setting('arm.j8') = 'EWA01/activation_self_signup_refused' AND ${statusOf(GOOGLE_OTHER_MAIL)} = 'inactive'`, 'J: reactivating an inactive marker login must raise and leave it inactive')}
${assert(`EXISTS (SELECT 1 FROM pg_proc p WHERE p.proname = 'guard_profile_activation_self_signup' AND p.prosecdef AND p.proconfig = ARRAY['search_path=public, pg_temp'])
  AND NOT has_function_privilege('anon', 'public.guard_profile_activation_self_signup()', 'EXECUTE')
  AND NOT has_function_privilege('authenticated', 'public.guard_profile_activation_self_signup()', 'EXECUTE')
  AND NOT EXISTS (SELECT 1 FROM pg_proc p, aclexplode(p.proacl) a WHERE p.proname = 'guard_profile_activation_self_signup' AND a.grantee = 0)`,
  'J: the trigger function must be SECURITY DEFINER with a pinned search_path and no anon / authenticated / PUBLIC execute')}`

// K. email confirmation (#3351 R4-B2 follow-up): the live on_auth_user_email_confirmed trigger (20270116150000) runs handle_user_email_confirmed on Auth's own UPDATE. A pending
// login with a changed email or a foreign-address identity is left pending, nothing linked, and Auth's UPDATE succeeds (the activation trigger never fires);
// a plain pending login still links and activates (so the stub is live and the refusals are not vacuous).
const confirmEmail = (n, key) => `
DO $t$ BEGIN
  UPDATE auth.users SET email_confirmed_at = now() WHERE id = '${id(n)}';
  PERFORM set_config('arm.${key}', 'ok', false);
EXCEPTION WHEN OTHERS THEN
  PERFORM set_config('arm.${key}', SQLSTATE || '/' || SQLERRM, false);
END $t$;`
const linkedTo = (n) => `EXISTS (SELECT 1 FROM public.employees WHERE user_id = '${id(n)}')`
const confirmArms = `
DROP TRIGGER IF EXISTS on_auth_user_email_confirmed ON auth.users;
CREATE TRIGGER on_auth_user_email_confirmed AFTER UPDATE OF email_confirmed_at ON auth.users FOR EACH ROW
  WHEN (OLD.email_confirmed_at IS NULL AND NEW.email_confirmed_at IS NOT NULL) EXECUTE FUNCTION public.handle_user_email_confirmed();
${confirmEmail(CONF_CHANGED, 'k1')}
${confirmEmail(CONF_FOREIGN, 'k2')}
${confirmEmail(CONF_PLAIN, 'k3')}
${assert(`current_setting('arm.k1') = 'ok' AND ${statusOf(CONF_CHANGED)} = 'pending' AND NOT ${linkedTo(CONF_CHANGED)}`, 'K: confirming the email of a pending login whose email was changed through Auth must succeed and leave it pending and unlinked')}
${assert(`current_setting('arm.k2') = 'ok' AND ${statusOf(CONF_FOREIGN)} = 'pending' AND NOT ${linkedTo(CONF_FOREIGN)}`, 'K: confirming the email of a pending login with a foreign-address identity must succeed and leave it pending and unlinked')}
${assert(`current_setting('arm.k3') = 'ok' AND ${statusOf(CONF_PLAIN)} = 'active' AND ${linkedTo(CONF_PLAIN)}`, 'K twin: a plain pending login must still link and activate on confirmation')}
${assert(`EXISTS (SELECT 1 FROM pg_proc p WHERE p.proname = 'handle_user_email_confirmed' AND p.prosecdef AND p.proconfig = ARRAY['search_path=public'])
  AND NOT has_function_privilege('anon', 'public.handle_user_email_confirmed()', 'EXECUTE')
  AND NOT has_function_privilege('authenticated', 'public.handle_user_email_confirmed()', 'EXECUTE')
  AND has_function_privilege('service_role', 'public.handle_user_email_confirmed()', 'EXECUTE')
  AND NOT EXISTS (SELECT 1 FROM pg_proc p, aclexplode(p.proacl) a WHERE p.proname = 'handle_user_email_confirmed' AND a.grantee = 0)`, 'K: handle_user_email_confirmed must stay SECURITY DEFINER with search_path public and execute for the service role only')}`

// controls: each breaks one rule of the migration; the arm that guards the rule must fail
const BLANK_RULE = `  if not v_office and (p_guard_code is null or p_guard_code ~ v_blank) then
    raise exception 'Guard code, first name, last name, and contact number are required.';
  end if;`
const NO_BLANK_RULE = mutate(BLANK_RULE, '', 'C1')
const NO_EDIT_FLAG = mutate(`    profile_form_submitted_at = excluded.profile_form_submitted_at,
    office_staff_claim        = excluded.office_staff_claim`, `    profile_form_submitted_at = excluded.profile_form_submitted_at`, 'C2')
const CODE_KEPT = mutate(`case when v_office then null else nullif(trim(p_guard_code), '') end`, `nullif(trim(p_guard_code), '')`, 'C3')
const SELF_UPDATE_POLICY = `${MIGRATION}
CREATE POLICY self_update ON public.profiles FOR UPDATE TO authenticated USING (id = (SELECT auth.uid()));`
// both defaults go: a defaulted parameter cannot follow one without, and the point is that a call without p_office_staff must find no function
const NO_DEFAULT = mutate('p_expected_stamp text default null,\n  p_office_staff   boolean default false', 'p_expected_stamp text,\n  p_office_staff   boolean', 'C4')

const KEEPS_CLAIM = mutate('         office_staff_claim        = false,\n', '', 'C6')
const MARKER_OPEN = mutate('REVOKE ALL ON FUNCTION public.auth_login_is_self_signup_by_id(uuid) FROM PUBLIC, anon, authenticated;', '', 'C7')
const MARKER_NO_EMAIL_CHANGE = mutate('          OR u.email_change_sent_at IS NOT NULL\n', '', 'C8')
const MARKER_BLANK_EMAIL_FALSE = mutate("CASE WHEN btrim(coalesce(u.email, '')) = '' THEN NULL", "CASE WHEN false THEN NULL", 'C9')
const ONLY_TRUE_REFUSES = mutate('IF v_marker IS NULL THEN', 'IF false THEN', 'C13')
const NULL_AS_MARKER = mutate("ERRCODE = 'EWA02', MESSAGE = 'activation_self_signup_unverified'", "ERRCODE = 'EWA01', MESSAGE = 'activation_self_signup_refused'", 'C15')
const NO_ROW_LOCK = mutate('PERFORM 1 FROM auth.users u WHERE u.id = NEW.id FOR SHARE;', 'PERFORM 1 FROM auth.users u WHERE u.id = NEW.id;', 'C14')
const NO_ACTIVATION_TRIGGER = `${MIGRATION}\nDROP TRIGGER trg_profiles_activation_self_signup ON public.profiles;`
const CONFIRM_BLOCK = `  IF NEW.email_change_sent_at IS NOT NULL
     OR EXISTS (SELECT 1 FROM auth.identities i WHERE i.user_id = NEW.id AND i.provider <> 'email'
                 AND lower(i.identity_data ->> 'email') IS DISTINCT FROM lower(NEW.email)) THEN
    RETURN NEW;
  END IF;

`
const CONFIRM_NO_MARKER_ARMS = mutate(CONFIRM_BLOCK, '', 'C12')
const TRIGGER_ON_EVERY_ACTIVE = mutate("WHEN (NEW.status = 'active' AND OLD.status IS DISTINCT FROM 'active')", "WHEN (NEW.status = 'active')", 'C11')

export default {
  fixture,
  payload: MIGRATION,
  arms: [
    { name: 'pre-migration (fixture fidelity): the live seven-argument function refuses a blank guard code with the required-fields message',
      payload: 'SELECT 1;', check: `${call(FRESH, `'', ${NAMES}, ''`)}\n${assert(`current_setting('arm.msg') = '${REQUIRED}'`, 'fixture: the old function must raise the required-fields message')}`, expect: 'pass' },
    { name: 'A. head-office staff save with no guard code: succeeds, flag set, code NULL, still pending', check: officeSaves, expect: 'pass' },
    { name: 'A+ twin. a guard save with a code stores the code and leaves the flag false', check: guardSaves, expect: 'pass' },
    { name: 'B. a blank / spaces / no-break-space / NULL guard code without the office flag is still refused, nothing written', check: blankArms, expect: 'pass' },
    { name: 'B2. office staff still need first name, last name and contact (and the complete call succeeds)', check: officeNeedsNameAndContact, expect: 'pass' },
    { name: 'C. the deployed seven-named-argument call (no p_office_staff) still works and keeps the flag false', check: sevenNamedArgs, expect: 'pass' },
    { name: 'D. a signed-in user cannot set office_staff_claim by UPDATE or INSERT on profiles', check: directWritesDenied, expect: 'pass' },
    { name: 'D+ twin. an admin can UPDATE the column and the service role can INSERT it (the denial is the policy, not a dead fixture)', check: directWritesAllowedForWriters, expect: 'pass' },
    { name: 'E. a guard sign-up edited to office staff sets the flag, clears the code and moves the stamp; a stale stamp still raises details_changed',
      check: editSwitches, expect: 'pass' },
    { name: 'E2. an office sign-up edited back to a guard sign-up clears the flag and stores the code', check: officeToGuard, expect: 'pass' },
    { name: 'E3. a deactivated login writes nothing (NULL back); the same call by a pending login writes the flag', check: deactivatedWritesNothing, expect: 'pass' },
    { name: 'F. one eight-parameter SECURITY DEFINER function, grants to authenticated + service_role only, boolean NOT NULL default false column', check: shape, expect: 'pass' },
    { name: 'H. Delete — force re-submit (reset_profile_setup) clears office_staff_claim with the stamp and the guard code', check: resetClearsClaim, expect: 'pass' },
    { name: 'I. the by-id self sign-up marker: true for a self sign-up / changed email / foreign identity, false for an app-created login, NULL for an unknown id; service role only',
      check: markerById, expect: 'pass' },
    { name: 'J. a profile cannot move to active while its Auth login carries the self sign-up marker (deny, also for a blank-email login), with the Auth row read FOR SHARE; app-created and no-Auth-row logins activate (allow), and updates that keep the status are untouched (allow)',
      check: activationTrigger, expect: 'pass' },
    { name: 'K. confirming the email of a pending login with a changed email or a foreign-address identity succeeds and leaves it pending and unlinked; a plain login still links',
      check: confirmArms, expect: 'pass' },
    { name: 'G. the migration applied twice is a no-op', payload: `${MIGRATION}\n${MIGRATION}`, check: `${shape}\n${officeSaves}`, expect: 'pass' },
    // controls
    { name: 'C1 control: the blank-code rule dropped for everyone lets a non-office save through (arm B bites)', payload: NO_BLANK_RULE, check: blankArms, expectError: 'B: a blank code without the office flag must be refused' },
    { name: 'C2 control: the conflict update does not write the flag, so an edit to office staff keeps the old state (arm E bites)', payload: NO_EDIT_FLAG, check: editSwitches, expectError: 'E: the edit to office staff must set the flag and clear the old guard code' },
    { name: 'C3 control: an office save that keeps the typed code stores it (arm A bites)', payload: CODE_KEPT, check: `${call(FRESH, `'typed-by-mistake', ${NAMES}, '', true`)}\n${assert(`(SELECT guard_code_input FROM public.profiles WHERE id = '${id(FRESH)}') IS NULL`, 'C3: an office save must store a NULL guard code even when one was typed')}`, expectError: 'C3: an office save must store a NULL guard code' },
    { name: 'C4 control: without the default on the new parameter the seven-argument call fails (arm C bites)', payload: NO_DEFAULT, check: sevenNamedArgs, expectError: 'C: the seven-named-argument call must still work' },
    { name: 'C5 control: a self-update policy on profiles lets a user set the flag directly (arm D bites)', payload: SELF_UPDATE_POLICY, check: directWritesDenied, expectError: 'D: a pending or active non-admin user must not set office_staff_claim' },
    { name: 'C6 control: a reset that does not clear the claim leaves the badge on a reset login (arm H bites)', payload: KEEPS_CLAIM, check: resetClearsClaim, expectError: 'H: a reset login must not keep office_staff_claim' },
    { name: 'C7 control: the by-id marker left open to PUBLIC lets anon / authenticated ask it (arm I bites)', payload: MARKER_OPEN, check: markerById, expectError: 'I: only the service role may execute the by-id marker' },
    { name: 'C8 control: a by-id marker without the email-change arm answers false for a changed email (arm I bites)', payload: MARKER_NO_EMAIL_CHANGE, check: markerById, expectError: 'I: a login whose email was changed through Auth must carry the marker' },
    { name: 'C9 control: a by-id marker that answers false for a login with no email lets the grant through (arm I bites)', payload: MARKER_BLANK_EMAIL_FALSE, check: markerById, expectError: 'I: an Auth row with a NULL or blank email must answer NULL' },
    { name: 'C10 control: no activation trigger lets a marker login be activated by UPDATE (arm J bites)', payload: NO_ACTIVATION_TRIGGER, check: activationTrigger, expectError: 'J: activating a self sign-up login by UPDATE must raise' },
    { name: 'C11 control: a trigger without the status-change test refuses a marker login that is already active (arm J bites)', payload: TRIGGER_ON_EVERY_ACTIVE, check: activationTrigger, expectError: 'J untouched: a marker login updated without a status change' },
    { name: 'C13 control: a trigger that refuses only TRUE lets a blank-email login activate (arm J bites)', payload: ONLY_TRUE_REFUSES, check: activationTrigger, expectError: 'J: activating a login whose Auth email is blank' },
    { name: 'C15 control: a trigger that raises the marker refusal for missing evidence would send the delete advice for a blank-email login (arm J bites)', payload: NULL_AS_MARKER, check: activationTrigger, expectError: 'J: activating a login whose Auth email is blank' },
    { name: 'C14 control: a trigger that reads the Auth row without FOR SHARE waits for no concurrent Auth update (arm J bites)', payload: NO_ROW_LOCK, check: activationTrigger, expectError: 'J: the trigger must read the Auth row FOR SHARE' },
    { name: 'C12 control: handle_user_email_confirmed without the two extra marker arms auto-links the login and the activation trigger raises inside the Auth UPDATE (arm K bites)', payload: CONFIRM_NO_MARKER_ARMS, check: confirmArms, expectError: 'K: confirming the email of a pending login whose email was changed through Auth must succeed' },
  ],
}
