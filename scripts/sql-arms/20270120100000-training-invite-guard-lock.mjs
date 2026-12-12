// scripts/sql-arms/20270120100000-training-invite-guard-lock.mjs
// replay-ok: Disposable SQL test fixture with synthetic rows, not a migration generator.
//
// guard_training_invite_user_insert (20270120100000): the CROSS-SESSION proof of its FOR SHARE read of the invite. The sequential cases
// (every refusal, the allow path, the resting marker, the grants) are supabase/tests/training_invite_user_insert_guard.test.sql; one
// session cannot show the lock, and every revoke there commits before the write, so deleting FOR SHARE leaves all of them green.
//
// HARNESS (the dblink holder / arm pattern of 20261230100000-account-link-delete-race.mjs). The check session opens dblink sessions
// ('holder', 'arm'), drives them in a fixed order and judges COMMITTED state. Nothing is timed by sleeping: every wait is "until blocked"
// or "until finished", bounded, and a race that did not happen fails the arm. The world is a minimal fixture (auth.users, the invite
// table, profiles, a stand-in for handle_new_user) with the REAL function and trigger text of the migration. The arm's call stands in for
// Auth's createUser: ONE transaction that INSERTs the user (no marker), then UPDATEs raw_app_meta_data with the marker.
//
//   1  REVOKE vs CREATE. Catches: a createUser racing an invite revoke that has not committed yet reading the old live invite row and
//      leaving a confirmed login (and its profile) behind a revoked invite. holder: DELETE the invite, uncommitted; arm: the createUser
//      transaction, seen blocked on the holder (its marker UPDATE waits for the invite row); commit -> the arm raises 'training invite is
//      not valid', and no auth user and no profile remain (the whole transaction, the INSERT included, rolled back).
//      CONTROL: the function without FOR SHARE: the arm is not blocked, reads the old row and finishes with a user and a profile on a
//      deleted invite.
import fs from 'node:fs'

const MIG = fs.readFileSync('supabase/migrations/20270120100000_training_invite_user_insert_guard.sql', 'utf8')
const FN_START = 'CREATE OR REPLACE FUNCTION public.guard_training_invite_user_insert'
const FN_END = '$function$;'
const fnFrom = MIG.indexOf(FN_START)
const fnTo = MIG.indexOf(FN_END, fnFrom)
if (fnFrom === -1 || fnTo === -1) throw new Error('slice: the guard function was not found in the migration')
const FN = MIG.slice(fnFrom, fnTo + FN_END.length)
const FN_NO_LOCK = FN.replace(/\n\s*FOR SHARE;/, ';')
if (FN_NO_LOCK === FN) throw new Error('control: FOR SHARE was not found in the guard function')

const CONN = (label) => `dbname=arm user=postgres password=throwaway application_name=tig_${label} options=-cstatement_timeout=40000`

const INVITE = 'd3d3d3d3-0000-4000-8000-000000000001'
const USER = 'd1d1d1d1-0000-4000-8000-000000000001'
const ADDR = 'tig-1@example.invalid'

const fixture = `
CREATE EXTENSION dblink;
CREATE SCHEMA auth;
CREATE TABLE auth.users (id uuid PRIMARY KEY, email text, raw_app_meta_data jsonb NOT NULL DEFAULT '{}', email_confirmed_at timestamptz);
CREATE TABLE public.training_invites (id uuid PRIMARY KEY, consumed_at timestamptz, expires_at timestamptz NOT NULL, sent_to text);
CREATE TABLE public.profiles (id uuid PRIMARY KEY, email text);
-- stands in for handle_new_user: the profile exists as soon as the auth user row does
CREATE FUNCTION public.tig_new_user() RETURNS trigger LANGUAGE plpgsql AS $f$
BEGIN INSERT INTO public.profiles (id, email) VALUES (NEW.id, NEW.email); RETURN NEW; END $f$;
CREATE TRIGGER tig_on_auth_user_created AFTER INSERT ON auth.users FOR EACH ROW EXECUTE FUNCTION public.tig_new_user();
INSERT INTO public.training_invites (id, expires_at, sent_to) VALUES ('${INVITE}', now() + interval '1 day', '${ADDR}');

CREATE SCHEMA fx;
CREATE TABLE fx.sent (step text PRIMARY KEY, t0 timestamptz NOT NULL);
CREATE TABLE fx.out (step text PRIMARY KEY, outcome text NOT NULL, detail text, ms numeric);

-- Auth's createUser as measured on the local Auth (#2983): one transaction, INSERT without the marker, then the marker UPDATE
CREATE FUNCTION fx.create_user() RETURNS text LANGUAGE plpgsql AS $f$
BEGIN
  INSERT INTO auth.users (id, email, raw_app_meta_data) VALUES ('${USER}', '${ADDR}', '{"provider":"email"}'::jsonb);
  UPDATE auth.users SET raw_app_meta_data = raw_app_meta_data || jsonb_build_object('training_invite_id', '${INVITE}') WHERE id = '${USER}';
  RETURN 'created';
END $f$;

-- ---- the dblink sessions (as in the account-link spec) ----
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
                WHERE w.application_name = 'tig_' || p_waiter AND h.application_name = 'tig_' || p_holder) THEN RETURN; END IF;
    PERFORM pg_sleep(0.05);
  END LOOP;
  RAISE EXCEPTION 'race did not happen: % never blocked on %', p_waiter, p_holder;
END $f$;
-- blocked on anything OR finished (bounded): a control with no lock runs straight through
CREATE FUNCTION fx.wait_parked_or_done(p_label text) RETURNS void LANGUAGE plpgsql AS $f$
DECLARE i int;
BEGIN
  FOR i IN 1..300 LOOP
    PERFORM pg_stat_clear_snapshot();
    IF dblink_is_busy(p_label) = 0 THEN RETURN; END IF;
    IF EXISTS (SELECT 1 FROM pg_stat_activity w WHERE w.application_name = 'tig_' || p_label AND cardinality(pg_blocking_pids(w.pid)) > 0) THEN RETURN; END IF;
    PERFORM pg_sleep(0.05);
  END LOOP;
  RAISE EXCEPTION 'race did not happen: % neither blocked nor finished', p_label;
END $f$;
CREATE FUNCTION fx.finish(p_label text, p_step text) RETURNS void LANGUAGE plpgsql AS $f$
DECLARE i int; o text; d text; t0 timestamptz;
BEGIN
  FOR i IN 1..600 LOOP
    EXIT WHEN dblink_is_busy(p_label) = 0;
    PERFORM pg_sleep(0.05);
  END LOOP;
  IF dblink_is_busy(p_label) <> 0 THEN RAISE EXCEPTION 'race setup: the % call never finished', p_step; END IF;
  SELECT s.t0 INTO t0 FROM fx.sent s WHERE s.step = p_step;
  BEGIN
    SELECT r INTO d FROM dblink_get_result(p_label) AS t(r text);
    o := 'ok';
  EXCEPTION WHEN OTHERS THEN
    o := SQLSTATE; d := SQLERRM;
  END;
  BEGIN PERFORM * FROM dblink_get_result(p_label) AS t(r text); EXCEPTION WHEN OTHERS THEN NULL; END;   -- drain
  INSERT INTO fx.out VALUES (p_step, o, d, round(extract(epoch FROM clock_timestamp() - t0) * 1000));
END $f$;
`

const assert = (cond, msg) => `DO $t$ BEGIN IF (${cond}) IS NOT TRUE THEN RAISE EXCEPTION '${msg}'; END IF; END $t$;`
const out = (step) => `(SELECT outcome FROM fx.out WHERE step = '${step}')`
const detail = (step) => `(SELECT detail FROM fx.out WHERE step = '${step}')`
const verdict = (defectCond, bit, got) => `
DO $t$ BEGIN
  IF (${defectCond}) IS TRUE THEN RAISE EXCEPTION '${bit}';
  ELSE RAISE EXCEPTION 'control did not bite: %', ${got}; END IF;
END $t$;`

const REVOKE_SQL = `DELETE FROM public.training_invites WHERE id = ''${INVITE}''`
// the holder's revoke is uncommitted while the arm's createUser transaction runs
const open = `SELECT fx.conn('holder'); SELECT fx.conn('arm');
SELECT fx.exec('holder', 'BEGIN');
SELECT fx.exec('holder', '${REVOKE_SQL}');
SELECT fx.send('arm', 'a1', 'SELECT fx.create_user()');`
const schedule1 = `
${open}
SELECT fx.wait_blocked('arm', 'holder');
SELECT fx.exec('holder', 'COMMIT');
SELECT fx.finish('arm', 'a1');`
const schedule1Control = `
${open}
SELECT fx.wait_parked_or_done('arm');
SELECT fx.exec('holder', 'COMMIT');
SELECT fx.finish('arm', 'a1');`

export default {
  fixture,
  payload: MIG,
  arms: [
    { name: 'SMOKE: the migration loads; the trigger is installed and enabled on auth.users',
      check: assert(`EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = 'guard_training_invite_user_insert' AND tgrelid = 'auth.users'::regclass AND tgenabled = 'O')`, 'smoke: the guard trigger must be enabled'),
      expect: 'pass' },

    { name: '1. REVOKE vs CREATE: the createUser transaction waits for the uncommitted invite delete, then raises; no auth user and no profile remain',
      check: `
${schedule1}
${assert(`${out('a1')} = 'P0001' AND ${detail('a1')} = 'training invite is not valid'`, 'revoke vs create: the createUser must be refused once the revoke commits')}
${assert(`NOT EXISTS (SELECT 1 FROM auth.users) AND NOT EXISTS (SELECT 1 FROM public.profiles) AND NOT EXISTS (SELECT 1 FROM public.training_invites)`, 'revoke vs create: no user and no profile may remain, the invite stays deleted')}`,
      expect: 'pass' },
    { name: '1. REVOKE vs CREATE CONTROL: without FOR SHARE the createUser is not held back and leaves a login on the deleted invite',
      inject: FN_NO_LOCK,
      check: `
${schedule1Control}
${verdict(`${out('a1')} = 'ok' AND EXISTS (SELECT 1 FROM auth.users) AND EXISTS (SELECT 1 FROM public.profiles) AND NOT EXISTS (SELECT 1 FROM public.training_invites)`,
  'revoke vs create: a login and a profile were created on a deleted invite', `${out('a1')}::text || ' ' || coalesce(${detail('a1')}, '')`)}`,
      expectError: 'revoke vs create: a login and a profile were created on a deleted invite' },
  ],
}
