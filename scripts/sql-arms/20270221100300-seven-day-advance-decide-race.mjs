// replay-ok: Disposable SQL test fixture with synthetic rows, not a migration generator.
// Arms for the 7th-Day Duty advance request racing the day-7 materialization (migrations 20270221100000 tables, 20270221100100 write routines, 20270221100200 reconcile).
// The functional proof is supabase/tests/seven_day_duty_*.test.sql, one session each; this spec holds what one session cannot show: an approver deciding an advance request WHILE
// reconcile creates the guard's day 7 that the request is waiting for. Both lock the advance REQUEST row first (plan Part 5 E), so one of them runs entirely before the other.
//
// WORLD. Same minimal world as 20270221100200-seven-day-reconcile-extend-race.mjs: profiles / employees / clients / detachments, stand-ins for auth.uid() and the role helpers (the
// caller is an admin who may view and edit), a plain table standing in for the streak matview, the REAL migration files as the payload (the reconcile migration's refresh / cron parts are
// cut). The request (for_approval, submitted by the SA), the matview row of day 7 and the activation are injected after the payload.
//
// RACE 1 (decide first). s1 approves the request and holds its transaction open; s2 runs reconcile once it is seen waiting on s1 (reconcile locks the request row before it reads it).
// After s1 commits the new day 7 inherits the DECIDED status: approved, with the decision linked, the request used and pointing at the day.
//   CONTROL 1: the request lock removed from reconcile. It reads the request as still for_approval, the day is created for_approval and the approval is lost on the day.
// RACE 2 (materialize first). s1 runs reconcile (creates the day, request -> used, version bumped) and holds its transaction open; s2 decides the request once it is seen waiting on s1.
// After s1 commits the decide sees a request that is no longer for_approval at the version it opened: P0409 ("Changed since opened"), no decision row written, the day keeps the status
// it inherited.
//   CONTROL 2: the request lock removed from seven_day_advance_decide. It passes its checks on the stale row, queues only at its UPDATE and then writes an approval onto a request that is
//   already used (a decision for a request nobody can act on any more).
// Each control must fail on the named assertion, proving the arm bites for the right reason.
import fs from 'node:fs'

const MIG1 = fs.readFileSync('supabase/migrations/20270221100000_seven_day_duty_tables.sql', 'utf8')
const MIG2 = fs.readFileSync('supabase/migrations/20270221100100_seven_day_duty_rpcs.sql', 'utf8')
const MIG3_FULL = fs.readFileSync('supabase/migrations/20270221100200_seven_day_duty_reconcile.sql', 'utf8')
// keep the routines only: from the merge helper to the job schedule (the guard, the refresh body and cron.schedule belong to production)
const FROM = MIG3_FULL.indexOf('-- 2. merge chain')
const TO = MIG3_FULL.indexOf('-- 6. the jobs')
if (FROM < 0 || TO < FROM) throw new Error('payload: the routine section of the reconcile migration was not found')
const MIG3 = MIG3_FULL.slice(FROM, TO)

// CONTROL 1: reconcile without the request-row lock
const RECONCILE_LOCK = "r.status not in ('used', 'expired') order by r.id for update;"
if (MIG3.indexOf(RECONCILE_LOCK) < 0) throw new Error('control 1: the reconcile request lock was not found, the control would be vacuous')
const MIG3_NO_LOCK = MIG3.replace(RECONCILE_LOCK, () => "r.status not in ('used', 'expired');")

// CONTROL 2: seven_day_advance_decide without the request-row lock (the FOR UPDATE select inside that function only; resubmit has its own, earlier)
const DECIDE_START = MIG2.indexOf('create or replace function public.seven_day_advance_decide')
const DECIDE_LOCK = 'from public.seven_day_advance_requests r where r.id = p_request_id for update;'
const DECIDE_LOCK_AT = MIG2.indexOf(DECIDE_LOCK, DECIDE_START)
if (DECIDE_START < 0 || DECIDE_LOCK_AT < 0) throw new Error('control 2: the decide request lock was not found, the control would be vacuous')
const MIG2_NO_LOCK = MIG2.slice(0, DECIDE_LOCK_AT) + 'from public.seven_day_advance_requests r where r.id = p_request_id;' + MIG2.slice(DECIDE_LOCK_AT + DECIDE_LOCK.length)

const MIG = `${MIG1}\n${MIG2}\n${MIG3}`
const MIG_NO_RECONCILE_LOCK = `${MIG1}\n${MIG2}\n${MIG3_NO_LOCK}`
const MIG_NO_DECIDE_LOCK = `${MIG1}\n${MIG2_NO_LOCK}\n${MIG3}`
if (MIG_NO_RECONCILE_LOCK === MIG || MIG_NO_DECIDE_LOCK === MIG) throw new Error('control: a lock was not removed, the control would be vacuous')

const SA = 'a9a9a9a9-0000-4000-8000-0000000000a1'
const ADMIN = 'a9a9a9a9-0000-4000-8000-0000000000a2'
const EMP = 'b9b9b9b9-0000-4000-8000-0000000000b1'
const GUARD = 'b9b9b9b9-0000-4000-8000-0000000000b2'
const DET = 'd9d9d9d9-0000-4000-8000-000000000001'
const CLIENT = 'c9c9c9c9-0000-4000-8000-000000000001'
const SUB = 'e9e9e9e9-0000-4000-8000-000000000001'
const REQ = 'f9f9f9f9-0000-4000-8000-000000000001'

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

// after the payload: activate; the SA's advance request for the guard's day 7 (today) waits for approval; the streak data already shows that day 7.
// One transaction: the submission and the request point at each other through a deferred foreign key.
const inject = `
UPDATE public.seven_day_control SET activated_at = now(), floor = (now() at time zone 'Asia/Manila')::date - 60;
BEGIN;
INSERT INTO public.seven_day_submissions (id, reason_preset, reason_text, submitted_by_login, submitted_by_employee, submitted_by_employee_set, advance_request_id)
VALUES ('${SUB}', 'emergency', 'a valid justification', '${SA}', '${EMP}', ARRAY['${EMP}']::uuid[], '${REQ}');
INSERT INTO public.seven_day_advance_requests (id, guard_id, expected_date, expected_streak_start, detachment_id, client_kind, status, current_submission_id)
SELECT '${REQ}', '${GUARD}', t.today, t.today - 6, '${DET}', 'mcdonalds', 'for_approval', '${SUB}'
  FROM (SELECT (now() at time zone 'Asia/Manila')::date AS today) t;
COMMIT;
INSERT INTO public.v_dtr_consecutive_streaks (guard_id, detachment_id, work_date, duty_streak_days, shift, streak_bounded)
SELECT '${GUARD}', '${DET}', t.today, 7, 'DS', true FROM (SELECT (now() at time zone 'Asia/Manila')::date AS today) t;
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
// s2 starts only once another backend holds a row lock mode on the requests table (s1, once it has reached the request)
const GATE = `DO $g$ DECLARE i int; BEGIN
  FOR i IN 1..200 LOOP
    PERFORM pg_stat_clear_snapshot();
    IF EXISTS (SELECT 1 FROM pg_locks l WHERE l.locktype = 'relation' AND l.relation = 'public.seven_day_advance_requests'::regclass AND l.granted
               AND l.mode IN ('RowShareLock', 'RowExclusiveLock') AND l.pid <> pg_backend_pid()) THEN RETURN; END IF;
    PERFORM pg_sleep(0.05);
  END LOOP;
  RAISE EXCEPTION 'race setup: s1 never touched the requests table';
END $g$;`

const DECIDE = `SELECT * FROM public.seven_day_advance_decide('${REQ}', 1, 'approved', NULL)`
const RECONCILE = `SELECT * FROM public.seven_day_reconcile('recent', false)`
// race 1: the approver first, reconcile queued behind it
const raceDecideFirst = {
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
// race 2: reconcile first (a service-role style call: no auth.uid()), the approver queued behind it
const raceMaterializeFirst = {
  s1: `BEGIN;
INSERT INTO public.race_results (session, outcome) SELECT 's1', 'ok' FROM (${RECONCILE}) x;
${WAIT_S2_BLOCKED}
COMMIT;`,
  s2: `${GATE}
SELECT set_config('race.sub', '${ADMIN}', false);
DO $x$ BEGIN
  PERFORM * FROM public.seven_day_advance_decide('${REQ}', 1, 'approved', NULL);
  INSERT INTO public.race_results (session, outcome) VALUES ('s2', 'ok');
EXCEPTION WHEN OTHERS THEN
  INSERT INTO public.race_results (session, outcome) VALUES ('s2', SQLSTATE);
END $x$;`,
}

const checkDecideFirst = `
${assert(`(SELECT outcome FROM public.race_results WHERE session = 's1') = 'ok'`, 'race: the approval must succeed')}
${assert(`(SELECT outcome FROM public.race_results WHERE session = 's2') = 'ok'`, 'race: reconcile must succeed while the request is being approved')}
${assert(`(SELECT count(*) FROM public.seven_day_duties WHERE work_date = (now() at time zone 'Asia/Manila')::date AND day_number = 7) = 1`, 'race: day 7 must be created once')}
${assert(`(SELECT status FROM public.seven_day_duties WHERE day_number = 7) = 'approved'`, 'race: the new day 7 must inherit the approved status')}
${assert(`(SELECT d.current_decision_id FROM public.seven_day_duties d WHERE d.day_number = 7) = (SELECT q.current_decision_id FROM public.seven_day_advance_requests q WHERE q.id = '${REQ}')`, 'race: the new day 7 must carry the approval decision')}
${assert(`(SELECT status || ':' || (applied_duty_id IS NOT NULL)::text FROM public.seven_day_advance_requests WHERE id = '${REQ}') = 'used:true'`, 'race: the request must be used and point at the day')}
${assert(`(SELECT count(*) FROM public.seven_day_duty_links l JOIN public.seven_day_duties d ON d.id = l.duty_id WHERE d.day_number = 7 AND l.superseded_at IS NULL AND l.decision_id IS NOT NULL) = 1`, 'race: the new day must have one live link with the decision')}`

const checkMaterializeFirst = `
${assert(`(SELECT outcome FROM public.race_results WHERE session = 's1') = 'ok'`, 'race: reconcile must succeed')}
${assert(`(SELECT outcome FROM public.race_results WHERE session = 's2') = 'P0409'`, 'race: the decide of a request that was used meanwhile must be refused with P0409')}
${assert(`(SELECT count(*) FROM public.seven_day_decisions) = 0`, 'race: no decision may be written for a used request')}
${assert(`(SELECT status || ':' || version FROM public.seven_day_advance_requests WHERE id = '${REQ}') = 'used:2'`, 'race: the request must stay used at version 2')}
${assert(`(SELECT status FROM public.seven_day_duties WHERE day_number = 7) = 'for_approval'`, 'race: the new day 7 must keep the status it inherited (for_approval)')}`

export default {
  fixture,
  payload: MIG,
  arms: [
    { name: 'SMOKE: decide, then reconcile: the new day 7 inherits the approval and the request is used',
      inject,
      check: `SELECT set_config('race.sub', '${ADMIN}', false);
SELECT * FROM public.seven_day_advance_decide('${REQ}', 1, 'approved', NULL);
SELECT set_config('race.sub', '', false);
SELECT * FROM public.seven_day_reconcile('recent', false);
INSERT INTO public.race_results (session, outcome) VALUES ('s1', 'ok'), ('s2', 'ok');
${checkDecideFirst}`,
      expect: 'pass' },
    { name: 'SMOKE: reconcile, then decide: the decide is refused P0409 and writes nothing',
      inject,
      check: `SELECT * FROM public.seven_day_reconcile('recent', false);
SELECT set_config('race.sub', '${ADMIN}', false);
DO $x$ BEGIN
  PERFORM * FROM public.seven_day_advance_decide('${REQ}', 1, 'approved', NULL);
  INSERT INTO public.race_results (session, outcome) VALUES ('s2', 'ok');
EXCEPTION WHEN OTHERS THEN
  INSERT INTO public.race_results (session, outcome) VALUES ('s2', SQLSTATE);
END $x$;
INSERT INTO public.race_results (session, outcome) VALUES ('s1', 'ok');
${checkMaterializeFirst}`,
      expect: 'pass' },
    { name: 'RACE 1: reconcile queued behind the approver of the request; the new day 7 inherits the approval',
      inject, race: raceDecideFirst, check: checkDecideFirst, expect: 'pass' },
    { name: 'RACE 2: the approver queued behind reconcile materializing the day; refused P0409, no decision written',
      inject, race: raceMaterializeFirst, check: checkMaterializeFirst, expect: 'pass' },
    { name: 'RACE CONTROL 1: without the request lock in reconcile the new day 7 is created for_approval and the approval is lost on it (proves race 1 bites)',
      payload: MIG_NO_RECONCILE_LOCK, inject, race: raceDecideFirst, check: checkDecideFirst,
      expectError: 'the new day 7 must inherit the approved status' },
    { name: 'RACE CONTROL 2: without the request lock in seven_day_advance_decide an approval is written onto a used request (proves race 2 bites)',
      payload: MIG_NO_DECIDE_LOCK, inject, race: raceMaterializeFirst, check: checkMaterializeFirst,
      expectError: 'the decide of a request that was used meanwhile must be refused with P0409' },
  ],
}
