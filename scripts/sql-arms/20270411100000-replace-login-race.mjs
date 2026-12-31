// scripts/sql-arms/20270411100000-replace-login-race.mjs
// replay-ok: Disposable SQL test fixture with synthetic rows, not a migration generator.
//
// replace_employee_login against offboarding and other writes in flight (20270411100000): what two overlapping sessions leave behind. The sequential cases are
// supabase/tests/replace_employee_login.test.sql. Real text of the migration, the offboarding trigger, the links_version trigger, the
// rehire helper it edits and the permission helpers, over a minimal fixture. Nothing is timed by sleeping: every wait is "until blocked"
// or "until finished", bounded, and a race that did not happen fails the arm.
//
//   1  OFFBOARD FIRST. Catches: a replace that judges the employee before the offboarding commits, then moves slots and writes a marker
//      on a departed record. It waits, answers employee_inactive and writes nothing.
//      CONTROL: the same schedule with the function's row locks removed replaces the departed employee's login (the arm can fail).
//   2  REPLACE FIRST. Catches: an offboarding that reads the row as it was before the swap and leaves the new login on.
//   3  CROSSED LOCKS (offboarding holds the employee row, the replace holds the profiles). Catches: a half-written result of the 40P01:
//      exactly one side dies and the committed state is wholly the other's.
//   4  THIRD LOGIN BEING TURNED ON (linked, activation not committed). Catches: a replace that counts it while still off and leaves two
//      other working logins. It waits, answers refused/other_logins and writes nothing.
//   5  OLD LOGIN'S AUTH ROW CHANGING (email_change_sent_at not committed). Catches: a replace that judges the old row and turns off a
//      login that "Turn the login back on" then refuses. It waits, answers refused/self_signup and writes nothing.
//   6  OLD LOGIN'S IDENTITY CHANGING (a Google identity's address not committed). Catches: the same, judged on the identity as it
//      was: the Auth row lock alone does not wait for it. It waits, answers refused/self_signup and writes nothing.
//   7  OLD LOGIN GETTING AN IDENTITY (the insert not committed). Catches: a replace whose Auth row lock lets the foreign key's
//      KEY SHARE through and never sees the new identity. It waits, answers refused/self_signup and writes nothing.
import fs from 'node:fs'

const MIG = fs.readFileSync('supabase/migrations/20270411100000_replace_employee_login.sql', 'utf8')
const OFFBOARD_MIG = fs.readFileSync('supabase/migrations/20260603160001_offboard_account_revoke.sql', 'utf8')

const sliceFile = (file, from, to) => {
  const ls = fs.readFileSync(file, 'utf8').split('\n')
  const a = ls.findIndex((l) => l.includes(from))
  if (a === -1) throw new Error(`slice: start anchor not found in ${file}: ${from}`)
  const b = ls.findIndex((l, i) => i >= a && l.includes(to))
  if (b === -1) throw new Error(`slice: end anchor not found in ${file}: ${to}`)
  return ls.slice(a, b + 1).join('\n')
}
const REHIRE_FN = sliceFile('supabase/migrations/20270316100000_rehire_login_restore.sql', 'CREATE OR REPLACE FUNCTION public._restore_rehired_logins(', 'REVOKE ALL ON FUNCTION public._restore_rehired_logins(')
const VERSION_MIG = 'supabase/migrations/20270128100500_employee_links_version_covers_emails.sql'
const VERSION_FN = sliceFile(VERSION_MIG, 'CREATE OR REPLACE FUNCTION public.employees_links_version_guard()', 'REVOKE ALL ON FUNCTION public.employees_links_version_guard()')
const VERSION_TRG = sliceFile(VERSION_MIG, 'CREATE OR REPLACE TRIGGER trg_employees_links_version', 'EXECUTE FUNCTION public.employees_links_version_guard();')
const SELF_SIGNUP_FN = sliceFile('supabase/migrations/20270127100000_profile_setup_office_staff_claim.sql', 'CREATE OR REPLACE FUNCTION public.auth_login_is_self_signup_by_id(', '$function$;')
const SECTION_EDIT_FN = sliceFile('supabase/migrations/20270114100200_resignation_sweep_people.sql', 'CREATE OR REPLACE FUNCTION public.resignation_section_edit_ok(', '$$;')
const TIER_FN = sliceFile('supabase/migrations/20261012200000_admin_tier_helpers.sql', 'CREATE OR REPLACE FUNCTION public.has_admin_tier_role(', '$fn$;')

const BARRIER_KEY = 7240100001
const CONN = (label) => `dbname=arm user=postgres password=throwaway application_name=rp_${label} options=-cstatement_timeout=40000`

const fixture = `
CREATE EXTENSION dblink;
CREATE SCHEMA auth;
CREATE TABLE auth.users (id uuid PRIMARY KEY, email text, confirmation_sent_at timestamptz, encrypted_password text, email_change_sent_at timestamptz);
CREATE TABLE auth.identities (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), user_id uuid NOT NULL REFERENCES auth.users (id) ON DELETE CASCADE, provider text NOT NULL, identity_data jsonb);
CREATE TABLE public.profiles (id uuid PRIMARY KEY, status text NOT NULL DEFAULT 'pending', roles text[] NOT NULL DEFAULT '{}', email text,
  admin_classifications text[] NOT NULL DEFAULT '{}');
CREATE TABLE public.admin_section_restrictions (classification text NOT NULL, section_key text NOT NULL, restricted_action text NOT NULL DEFAULT 'all',
  PRIMARY KEY (classification, section_key, restricted_action));
CREATE TABLE public.employees (id uuid PRIMARY KEY, employee_type text NOT NULL DEFAULT 'guard', status text NOT NULL DEFAULT 'on_duty',
  email text, emails text[] NOT NULL DEFAULT '{}', user_id uuid, linked_user_ids uuid[] NOT NULL DEFAULT '{}', links_version bigint NOT NULL DEFAULT 0);
CREATE TABLE public.audit_log (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), actor_id uuid, actor_email text, actor_role text NOT NULL,
  action text NOT NULL, resource_type text, resource_id text, metadata jsonb NOT NULL DEFAULT '{}'::jsonb);
${TIER_FN}
${SECTION_EDIT_FN}
${SELF_SIGNUP_FN}
${VERSION_FN}
${VERSION_TRG}
${REHIRE_FN}
${OFFBOARD_MIG}
-- Mimic Supabase: functions created in public are born executable by every API role; the migration's REVOKEs must undo it.
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT EXECUTE ON FUNCTIONS TO anon, authenticated, service_role;

CREATE SCHEMA fx;
CREATE TABLE fx.sent (step text PRIMARY KEY, t0 timestamptz NOT NULL);
CREATE TABLE fx.out (step text PRIMARY KEY, outcome text NOT NULL, detail text);
CREATE FUNCTION fx.a(n int) RETURNS uuid LANGUAGE sql IMMUTABLE AS $f$ SELECT ('a9a9a9a9-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid $f$;
CREATE FUNCTION fx.e(n int) RETURNS uuid LANGUAGE sql IMMUTABLE AS $f$ SELECT ('e9e9e9e9-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid $f$;

-- login 9 is the admin; login 1 (old, main slot) and login 2 (new, just linked: the version moved 0 -> 1) are on employee 1
INSERT INTO auth.users (id, email) SELECT fx.a(n), 'login' || n || '@example.invalid' FROM unnest(ARRAY[1, 2, 9]) n;
INSERT INTO public.profiles (id, status, roles) VALUES (fx.a(1), 'active', '{guard}'), (fx.a(2), 'active', '{guard}'), (fx.a(9), 'active', '{admin,super_admin}');
INSERT INTO public.employees (id, user_id) VALUES (fx.e(1), fx.a(1));
UPDATE public.employees SET linked_user_ids = ARRAY[fx.a(2)] WHERE id = fx.e(1);

CREATE FUNCTION fx.conn(p_label text) RETURNS void LANGUAGE plpgsql AS $f$
BEGIN PERFORM dblink_connect(p_label, format('${CONN('%s')}', p_label)); END $f$;
CREATE FUNCTION fx.exec(p_label text, p_sql text) RETURNS void LANGUAGE plpgsql AS $f$
BEGIN PERFORM dblink_exec(p_label, p_sql); END $f$;
CREATE FUNCTION fx.send(p_label text, p_step text, p_sql text) RETURNS void LANGUAGE plpgsql AS $f$
BEGIN
  IF dblink_send_query(p_label, p_sql) <> 1 THEN RAISE EXCEPTION 'race setup: could not send %', p_step; END IF;
  INSERT INTO fx.sent VALUES (p_step, clock_timestamp());
END $f$;
CREATE FUNCTION fx.wait_blocked(p_waiter text, p_holder text) RETURNS void LANGUAGE plpgsql AS $f$
DECLARE i int;
BEGIN
  FOR i IN 1..300 LOOP
    PERFORM pg_stat_clear_snapshot();
    IF EXISTS (SELECT 1 FROM pg_stat_activity w JOIN pg_stat_activity h ON h.pid = ANY (pg_blocking_pids(w.pid))
                WHERE w.application_name = 'rp_' || p_waiter AND h.application_name = 'rp_' || p_holder) THEN RETURN; END IF;
    PERFORM pg_sleep(0.05);
  END LOOP;
  RAISE EXCEPTION 'race did not happen: % never blocked on %', p_waiter, p_holder;
END $f$;
-- the replace returns its jsonb as text; the offboarding statement returns no rows
CREATE FUNCTION fx.finish(p_label text, p_step text) RETURNS void LANGUAGE plpgsql AS $f$
DECLARE i int; o text; d text;
BEGIN
  FOR i IN 1..600 LOOP
    EXIT WHEN dblink_is_busy(p_label) = 0;
    PERFORM pg_sleep(0.05);
  END LOOP;
  IF dblink_is_busy(p_label) <> 0 THEN RAISE EXCEPTION 'race setup: the % call never finished', p_step; END IF;
  BEGIN
    SELECT r INTO d FROM dblink_get_result(p_label) AS t(r text);
    o := 'ok';
  EXCEPTION WHEN OTHERS THEN
    o := SQLSTATE; d := SQLERRM;
  END;
  BEGIN PERFORM * FROM dblink_get_result(p_label) AS t(r text); EXCEPTION WHEN OTHERS THEN NULL; END;   -- drain
  INSERT INTO fx.out VALUES (p_step, o, d);
END $f$;

-- the call as the server action sends it: previewed version = the version before the link
CREATE FUNCTION fx.replace_sql() RETURNS text LANGUAGE sql AS $f$
  SELECT format('SELECT public.replace_employee_login(%L, %L, %L, %L, %L)::text', fx.a(9), fx.a(1), fx.a(2), fx.e(1),
    jsonb_build_object('employee_type', 'guard', 'links_version', 0, 'old_roles', '["guard"]'::jsonb, 'new_roles', '["guard"]'::jsonb)::text) $f$;
CREATE FUNCTION fx.offboard_sql() RETURNS text LANGUAGE sql AS $f$
  SELECT format('UPDATE public.employees SET status = ''resigned'' WHERE id = %L', fx.e(1)) $f$;
-- everything either side writes, as one line: employee status | main slot | list | old | new | open markers | replace audit rows
-- (its body names the table the migration under test creates later)
SET check_function_bodies = off;
CREATE FUNCTION fx.world() RETURNS text LANGUAGE sql AS $f$
  SELECT concat_ws(' ', e.status, right(e.user_id::text, 1), (SELECT string_agg(right(x::text, 1), ',') FROM unnest(e.linked_user_ids) x),
           (SELECT status FROM public.profiles WHERE id = fx.a(1)), (SELECT status FROM public.profiles WHERE id = fx.a(2)),
           (SELECT count(*) FROM public.employee_replaced_logins WHERE closed_at IS NULL),
           (SELECT count(*) FROM public.audit_log WHERE action = 'user.login.replaced'))
    FROM public.employees e WHERE e.id = fx.e(1) $f$;
`

const assert = (cond, msg) => `DO $t$ BEGIN IF (${cond}) IS NOT TRUE THEN RAISE EXCEPTION '${msg}: %', fx.world(); END IF; END $t$;`
const answer = (step) => `(SELECT detail::jsonb ->> 'status' FROM fx.out WHERE step = '${step}')`
const outcome = (step) => `(SELECT outcome FROM fx.out WHERE step = '${step}')`
const answerWithDetail = (step) => `(SELECT concat_ws('/', detail::jsonb ->> 'status', detail::jsonb ->> 'detail') FROM fx.out WHERE step = '${step}')`
const UNTOUCHED_BY_REPLACE = 'resigned 1 2 inactive inactive 0 0'

// the offboarding is in flight (uncommitted) when the replace arrives
const offboardFirst = `
SELECT fx.conn('off'); SELECT fx.conn('rep');
SELECT fx.exec('off', 'BEGIN');
SELECT fx.exec('off', fx.offboard_sql());
SELECT fx.send('rep', 'rep', fx.replace_sql());
SELECT fx.wait_blocked('rep', 'off');
SELECT fx.exec('off', 'COMMIT');
SELECT fx.finish('rep', 'rep');`

// another session's write is in flight (uncommitted) when the replace arrives
const writeFirst = (holder, write) => `
SELECT fx.conn('${holder}'); SELECT fx.conn('rep');
SELECT fx.exec('${holder}', 'BEGIN');
SELECT fx.exec('${holder}', ${write});
SELECT fx.send('rep', 'rep', fx.replace_sql());
SELECT fx.wait_blocked('rep', '${holder}');
SELECT fx.exec('${holder}', 'COMMIT');
SELECT fx.finish('rep', 'rep');`

export default {
  fixture,
  payload: MIG,
  arms: [
    { name: 'OFFBOARD FIRST: the replace waits, answers employee_inactive and writes nothing',
      check: `${offboardFirst}
${assert(`${outcome('rep')} = 'ok' AND ${answer('rep')} = 'employee_inactive'`, 'offboard first: the replace must be refused')}
${assert(`fx.world() = '${UNTOUCHED_BY_REPLACE}'`, 'offboard first: only the offboarding wrote')}`,
      expect: 'pass' },

    { name: 'OFFBOARD FIRST CONTROL: without the row locks the departed employee is replaced anyway',
      inject: `
DO $s$
DECLARE v text := pg_get_functiondef('public.replace_employee_login(uuid,uuid,uuid,uuid,jsonb)'::regprocedure);
BEGIN
  IF position('ORDER BY id FOR UPDATE' IN v) = 0 OR position('ORDER BY id FOR NO KEY UPDATE' IN v) = 0 THEN RAISE EXCEPTION 'control anchor missing'; END IF;
  EXECUTE replace(replace(v, 'ORDER BY id FOR NO KEY UPDATE', 'ORDER BY id'), 'ORDER BY id FOR UPDATE', 'ORDER BY id');
END $s$;`,
      check: `${offboardFirst}
${assert(`fx.world() = '${UNTOUCHED_BY_REPLACE}'`, 'offboard first: only the offboarding wrote')}`,
      expectError: 'offboard first: only the offboarding wrote' },

    { name: 'REPLACE FIRST: the offboarding waits, then turns off both logins; the replacement is whole',
      check: `
SELECT fx.conn('rep'); SELECT fx.conn('off');
SELECT fx.exec('rep', 'BEGIN');
SELECT fx.send('rep', 'rep', fx.replace_sql());
SELECT fx.finish('rep', 'rep');
SELECT fx.send('off', 'off', fx.offboard_sql() || ' RETURNING status');
SELECT fx.wait_blocked('off', 'rep');
SELECT fx.exec('rep', 'COMMIT');
SELECT fx.finish('off', 'off');
${assert(`${answer('rep')} = 'ok' AND ${outcome('off')} = 'ok'`, 'replace first: both must succeed')}
${assert(`fx.world() = 'resigned 2 1 inactive inactive 1 1'`, 'replace first: swapped, marked, and both logins off')}`,
      expect: 'pass' },

    { name: 'CROSSED LOCKS: exactly one side dies 40P01 and nothing is half-written',
      setup: `
CREATE FUNCTION public.t_barrier() RETURNS trigger LANGUAGE plpgsql AS $f$
BEGIN PERFORM pg_advisory_xact_lock(${BARRIER_KEY}); RETURN NEW; END $f$;
-- BEFORE: the offboarding holds the employee row here and has not reached the profiles yet
CREATE TRIGGER zz_t_barrier BEFORE UPDATE OF status ON public.employees FOR EACH ROW EXECUTE FUNCTION public.t_barrier();`,
      check: `
SELECT fx.conn('bar'); SELECT fx.conn('off'); SELECT fx.conn('rep');
SELECT fx.exec('bar', 'BEGIN');
SELECT fx.exec('bar', 'DO $b$ BEGIN PERFORM pg_advisory_xact_lock(${BARRIER_KEY}); END $b$');
SELECT fx.exec('off', 'BEGIN');
SELECT fx.send('off', 'off', fx.offboard_sql() || ' RETURNING status');
SELECT fx.wait_blocked('off', 'bar');
SELECT fx.exec('rep', 'BEGIN');
SELECT fx.send('rep', 'rep', fx.replace_sql());
SELECT fx.wait_blocked('rep', 'off');
SELECT fx.exec('bar', 'COMMIT');
DO $w$
BEGIN
  FOR i IN 1..600 LOOP
    EXIT WHEN dblink_is_busy('off') = 0 OR dblink_is_busy('rep') = 0;
    PERFORM pg_sleep(0.05);
  END LOOP;
END $w$;
SELECT fx.finish('off', 'off');
SELECT fx.finish('rep', 'rep');
SELECT fx.exec('off', 'COMMIT');
SELECT fx.exec('rep', 'COMMIT');
${assert(`(SELECT count(*) FROM fx.out WHERE outcome = '40P01') = 1 AND (SELECT count(*) FROM fx.out WHERE outcome = 'ok') = 1`, 'crossed locks: exactly one side must die 40P01')}
${assert(`fx.world() = CASE WHEN ${outcome('off')} = 'ok' THEN '${UNTOUCHED_BY_REPLACE}' ELSE 'on_duty 2 1 inactive active 1 1' END`, 'crossed locks: the committed state must be wholly one side')}`,
      expect: 'pass' },

    { name: 'THIRD LOGIN BEING TURNED ON: the replace waits, answers other_logins and writes nothing',
      // login 3 was linked before the fresh link, so its link must not move the version the call expects
      setup: `
INSERT INTO auth.users (id, email) VALUES (fx.a(3), 'login3@example.invalid');
INSERT INTO public.profiles (id, status, roles) VALUES (fx.a(3), 'inactive', '{guard}');
ALTER TABLE public.employees DISABLE TRIGGER trg_employees_links_version;
UPDATE public.employees SET linked_user_ids = ARRAY[fx.a(2), fx.a(3)] WHERE id = fx.e(1);
ALTER TABLE public.employees ENABLE TRIGGER trg_employees_links_version;`,
      check: `${writeFirst('act', `format('UPDATE public.profiles SET status = ''active'' WHERE id = %L', fx.a(3))`)}
${assert(`${outcome('rep')} = 'ok' AND ${answerWithDetail('rep')} = 'refused/other_logins'`, 'third login: the replace must be refused')}
${assert(`fx.world() = 'on_duty 1 2,3 active active 0 0'`, 'third login: the replace wrote nothing')}`,
      expect: 'pass' },

    { name: 'AUTH ROW CHANGING: the replace waits, answers self_signup and writes nothing',
      check: `${writeFirst('auth', `format('UPDATE auth.users SET email_change_sent_at = now() WHERE id = %L', fx.a(1))`)}
${assert(`${outcome('rep')} = 'ok' AND ${answerWithDetail('rep')} = 'refused/self_signup'`, 'auth row: the replace must be refused')}
${assert(`fx.world() = 'on_duty 1 2 active active 0 0'`, 'auth row: the replace wrote nothing')}`,
      expect: 'pass' },

    { name: 'OLD LOGIN\'S IDENTITY CHANGING: the replace waits, answers self_signup and writes nothing',
      // a Google identity on the login's own address: not a self sign-up until the address moves
      setup: `
INSERT INTO auth.identities (user_id, provider, identity_data) VALUES (fx.a(1), 'google', jsonb_build_object('email', 'login1@example.invalid'));`,
      check: `${writeFirst('idupd', `format('UPDATE auth.identities SET identity_data = jsonb_build_object(''email'', ''other@example.invalid'') WHERE user_id = %L', fx.a(1))`)}
${assert(`${outcome('rep')} = 'ok' AND ${answerWithDetail('rep')} = 'refused/self_signup'`, 'identity change: the replace must be refused')}
${assert(`fx.world() = 'on_duty 1 2 active active 0 0'`, 'identity change: the replace wrote nothing')}`,
      expect: 'pass' },

    { name: 'OLD LOGIN GETTING AN IDENTITY: the replace waits, answers self_signup and writes nothing',
      check: `${writeFirst('idins', `format('INSERT INTO auth.identities (user_id, provider, identity_data) VALUES (%L, ''google'', jsonb_build_object(''email'', ''other@example.invalid''))', fx.a(1))`)}
${assert(`${outcome('rep')} = 'ok' AND ${answerWithDetail('rep')} = 'refused/self_signup'`, 'new identity: the replace must be refused')}
${assert(`fx.world() = 'on_duty 1 2 active active 0 0'`, 'new identity: the replace wrote nothing')}`,
      expect: 'pass' },
  ],
}
