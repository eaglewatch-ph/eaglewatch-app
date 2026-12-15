// replay-ok: Disposable SQL test fixture with synthetic rows, not a migration generator.
// Arms for the 7th-Day Duty extension race (migrations 20270221100000 tables, 20270221100100 write routines, 20270221100200 reconcile). The functional proof is
// supabase/tests/seven_day_duty_*.test.sql, one session each; this spec holds what one session cannot show: an approver deciding days 7-9 WHILE reconcile inserts day 10 of the same streak.
//
// WORLD. Minimal profiles / employees / clients / detachments, stand-ins for auth.uid() and the role helpers (the caller is an admin who may view and edit), a plain table standing in for the
// streak matview, and the REAL migration files as the payload (the reconcile migration's refresh / cron parts are cut: they need the production body and pg_cron). The days, the submission
// and the activation are injected after the payload.
//
// RACE (Review Focus 1: an extension racing a decision, both succeed). s1 approves days 7-9 and holds its transaction open; s2 runs reconcile once it is seen waiting on s1 (reconcile locks the
// guard's rows in id order, so it queues behind the approver, it does not fail or deadlock). After s1 commits, reconcile finishes: day 10 exists as pending_sa, days 7-9 are approved at
// version 2 (reconcile must not touch them: nothing about them changed), and no evidence_changed event was written.
//   CONTROL: reconcile derives the streak start one day off, so it believes days 7-9 changed. It then waits for s1 as well, but once s1 commits it rewrites the approved days (version 3 and
//   three evidence_changed events). The check must fail, proving the arm bites for the right reason (reconcile touching decided days), not for a timing accident.
import fs from 'node:fs'

const MIG1 = fs.readFileSync('supabase/migrations/20270221100000_seven_day_duty_tables.sql', 'utf8')
const MIG2 = fs.readFileSync('supabase/migrations/20270221100100_seven_day_duty_rpcs.sql', 'utf8')
const MIG3_FULL = fs.readFileSync('supabase/migrations/20270221100200_seven_day_duty_reconcile.sql', 'utf8')
// keep the routines only: from the merge helper to the job schedule (the guard, the refresh body and cron.schedule belong to production)
const FROM = MIG3_FULL.indexOf('-- 2. merge chain')
const TO = MIG3_FULL.indexOf('-- 6. the jobs')
if (FROM < 0 || TO < FROM) throw new Error('payload: the routine section of the reconcile migration was not found')
const MIG3 = MIG3_FULL.slice(FROM, TO)

const STREAK_START = '(s.work_date - (s.duty_streak_days - 1)::int) as streak_start'
if (MIG3.indexOf(STREAK_START) < 0) throw new Error('control: the streak start derivation was not found, the control would be vacuous')
const MIG3_BAD = MIG3.replace(STREAK_START, () => '(s.work_date - (s.duty_streak_days)::int) as streak_start')

const MIG = `${MIG1}\n${MIG2}\n${MIG3}`
const MIG_BAD = `${MIG1}\n${MIG2}\n${MIG3_BAD}`

const SA = 'a9a9a9a9-0000-4000-8000-0000000000a1'
const ADMIN = 'a9a9a9a9-0000-4000-8000-0000000000a2'
const EMP = 'b9b9b9b9-0000-4000-8000-0000000000b1'
const GUARD = 'b9b9b9b9-0000-4000-8000-0000000000b2'
const DET = 'd9d9d9d9-0000-4000-8000-000000000001'
const CLIENT = 'c9c9c9c9-0000-4000-8000-000000000001'
const SUB = 'e9e9e9e9-0000-4000-8000-000000000001'
const day = (n) => `dd9d9d9d-0000-4000-8000-00000000000${n}`

const fixture = `
CREATE SCHEMA IF NOT EXISTS auth;
CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS $f$ SELECT nullif(current_setting('race.sub', true), '')::uuid $f$;
CREATE TABLE public.employees (id uuid PRIMARY KEY, user_id uuid, linked_user_ids uuid[] NOT NULL DEFAULT '{}');
CREATE TABLE public.profiles (id uuid PRIMARY KEY, status text NOT NULL, roles text[] NOT NULL);
CREATE TABLE public.clients (id uuid PRIMARY KEY, name text);
CREATE TABLE public.detachments (id uuid PRIMARY KEY, name text, client_id uuid);
CREATE TABLE public.detachment_merges (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), src_id uuid NOT NULL, dst_id uuid NOT NULL, merged_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE public.v_dtr_consecutive_streaks (guard_id uuid, detachment_id uuid, work_date date, duty_streak_days bigint, off_streak_days bigint, shift text,
  streak_bounded boolean, streak_start_evidence text, PRIMARY KEY (guard_id, work_date));
CREATE FUNCTION public.is_active_user() RETURNS boolean LANGUAGE sql STABLE AS $f$ SELECT true $f$;
CREATE FUNCTION public.is_admin_tier() RETURNS boolean LANGUAGE sql STABLE AS $f$ SELECT true $f$;
CREATE FUNCTION public.doc201_admin_can_view_section(uuid, text) RETURNS boolean LANGUAGE sql STABLE AS $f$ SELECT true $f$;
CREATE FUNCTION public.can_edit_reports_sa_section() RETURNS boolean LANGUAGE sql STABLE AS $f$ SELECT true $f$;
CREATE FUNCTION public.viewer_scope_detachment_ids() RETURNS uuid[] LANGUAGE sql STABLE AS $f$ SELECT '{}'::uuid[] $f$;
CREATE FUNCTION public.viewer_coverage_window_detachments() RETURNS uuid[] LANGUAGE sql STABLE AS $f$ SELECT '{}'::uuid[] $f$;
CREATE FUNCTION public.viewer_coverage_window_froms() RETURNS date[] LANGUAGE sql STABLE AS $f$ SELECT '{}'::date[] $f$;
CREATE FUNCTION public.viewer_coverage_window_untils() RETURNS date[] LANGUAGE sql STABLE AS $f$ SELECT '{}'::date[] $f$;
CREATE TABLE public.race_results (session text, outcome text);
GRANT ALL ON ALL TABLES IN SCHEMA public TO service_role;
ALTER ROLE service_role BYPASSRLS;
GRANT USAGE ON SCHEMA public TO service_role;
INSERT INTO public.profiles (id, status, roles) VALUES ('${SA}', 'active', ARRAY['sa', 'supervisor']), ('${ADMIN}', 'active', ARRAY['admin']);
INSERT INTO public.employees (id, user_id) VALUES ('${EMP}', '${SA}'), ('${GUARD}', NULL);
INSERT INTO public.clients (id, name) VALUES ('${CLIENT}', 'McDonalds');
INSERT INTO public.detachments (id, name, client_id) VALUES ('${DET}', 'pgTAP race site', '${CLIENT}');
`

// after the payload: activate; days 7-9 submitted by the SA and waiting for approval; the streak data already shows day 10
const inject = `
UPDATE public.seven_day_control SET activated_at = now(), floor = (now() at time zone 'Asia/Manila')::date - 60;
INSERT INTO public.seven_day_submissions (id, reason_preset, reason_text, submitted_by_login, submitted_by_employee, submitted_by_employee_set)
VALUES ('${SUB}', 'emergency', 'a valid justification', '${SA}', '${EMP}', ARRAY['${EMP}']::uuid[]);
INSERT INTO public.seven_day_duties (id, guard_id, work_date, detachment_id, client_kind, shift, streak_start, streak_bounded, day_number, status, current_submission_id)
SELECT ('dd9d9d9d-0000-4000-8000-00000000000' || n)::uuid, '${GUARD}', t.today - (5 - n), '${DET}', 'mcdonalds', 'DS', t.today - 10, true, n + 6, 'for_approval', '${SUB}'
  FROM generate_series(1, 3) n, (SELECT (now() at time zone 'Asia/Manila')::date AS today) t;
INSERT INTO public.seven_day_duty_links (duty_id, submission_id, work_date, detachment_id_snapshot, detachment_name_snapshot, client_kind_snapshot, day_number_snapshot, streak_start_snapshot, shift_snapshot)
SELECT d.id, '${SUB}', d.work_date, d.detachment_id, 'pgTAP race site', d.client_kind, d.day_number, d.streak_start, d.shift FROM public.seven_day_duties d;
INSERT INTO public.v_dtr_consecutive_streaks (guard_id, detachment_id, work_date, duty_streak_days, shift, streak_bounded)
SELECT '${GUARD}', '${DET}', t.today - (5 - n), n + 6, 'DS', true
  FROM generate_series(1, 4) n, (SELECT (now() at time zone 'Asia/Manila')::date AS today) t;
`

const assert = (cond, msg) => `DO $t$ BEGIN IF (${cond}) IS NOT TRUE THEN RAISE EXCEPTION '${msg}'; END IF; END $t$;`
// s1 holds until it OBSERVES s2 blocked on it; nothing is timed by sleeping
const WAIT_S2_BLOCKED = `
DO $w$ DECLARE i int; BEGIN
  FOR i IN 1..200 LOOP
    PERFORM pg_stat_clear_snapshot();
    IF EXISTS (SELECT 1 FROM pg_stat_activity a WHERE a.application_name = 'race_s2' AND a.wait_event_type = 'Lock'
               AND pg_backend_pid() = ANY (pg_blocking_pids(a.pid))) THEN RETURN; END IF;
    PERFORM pg_sleep(0.05);
  END LOOP;
  RAISE EXCEPTION 'race did not happen: s2 never blocked on s1';
END $w$;`
// s2 starts only once another backend holds a row lock mode on the days table (s1, after its decision)
const GATE = `DO $g$ DECLARE i int; BEGIN
  FOR i IN 1..200 LOOP
    PERFORM pg_stat_clear_snapshot();
    IF EXISTS (SELECT 1 FROM pg_locks l WHERE l.locktype = 'relation' AND l.relation = 'public.seven_day_duties'::regclass AND l.granted
               AND l.mode IN ('RowShareLock', 'RowExclusiveLock') AND l.pid <> pg_backend_pid()) THEN RETURN; END IF;
    PERFORM pg_sleep(0.05);
  END LOOP;
  RAISE EXCEPTION 'race setup: s1 never touched the days table';
END $g$;`

const DECIDE = `SELECT * FROM public.seven_day_decide(ARRAY['${day(1)}', '${day(2)}', '${day(3)}']::uuid[], ARRAY[1, 1, 1], 'approved', NULL)`
const race = {
  s1: `BEGIN; SELECT set_config('race.sub', '${ADMIN}', false);
INSERT INTO public.race_results (session, outcome) SELECT 's1', 'ok' FROM (${DECIDE}) x;
${WAIT_S2_BLOCKED}
COMMIT;`,
  s2: `${GATE}
DO $x$ BEGIN
  PERFORM * FROM public.seven_day_reconcile('recent', false);
  INSERT INTO public.race_results (session, outcome) VALUES ('s2', 'ok');
EXCEPTION WHEN OTHERS THEN
  INSERT INTO public.race_results (session, outcome) VALUES ('s2', SQLSTATE);
END $x$;`,
}
const checkRace = `
${assert(`(SELECT count(*) FROM public.race_results WHERE session = 's1' AND outcome = 'ok') = 3`, 'race: the approval of the three days must succeed')}
${assert(`(SELECT outcome FROM public.race_results WHERE session = 's2') = 'ok'`, 'race: reconcile must succeed while days 7-9 are being approved')}
${assert(`(SELECT count(*) FROM public.seven_day_duties WHERE status = 'pending_sa' AND day_number = 10) = 1`, 'race: day 10 must be created as pending_sa')}
${assert(`(SELECT count(*) FROM public.seven_day_duties WHERE status = 'approved' AND version = 2 AND day_number BETWEEN 7 AND 9) = 3`, 'race: days 7-9 must be approved at version 2 (reconcile must not touch decided days)')}
${assert(`(SELECT count(*) FROM public.seven_day_events WHERE event = 'evidence_changed') = 0`, 'race: reconcile must write no evidence_changed event for days nothing changed on')}`

export default {
  fixture,
  payload: MIG,
  arms: [
    { name: 'SMOKE: the three migrations load in the minimal world; reconcile creates day 10 and leaves days 7-9 alone',
      inject,
      check: `SELECT * FROM public.seven_day_reconcile('recent', false);
${assert(`(SELECT count(*) FROM public.seven_day_duties WHERE day_number = 10 AND status = 'pending_sa') = 1`, 'smoke: day 10 must be created')}
${assert(`(SELECT count(*) FROM public.seven_day_duties WHERE day_number BETWEEN 7 AND 9 AND status = 'for_approval' AND version = 1) = 3`, 'smoke: days 7-9 must be untouched')}`,
      expect: 'pass' },
    { name: 'RACE: reconcile queues behind the approver of days 7-9, then inserts day 10; both succeed, the approvals stay at version 2',
      inject, race, check: checkRace, expect: 'pass' },
    { name: 'RACE CONTROL: a reconcile that thinks days 7-9 changed rewrites the approved days (proves the arm bites)',
      payload: MIG_BAD, inject, race, check: checkRace,
      expectError: 'days 7-9 must be approved at version 2' },
  ],
}
