// replay-ok: Disposable SQL test fixture with synthetic rows, not a migration generator.
// Arms for the 7th-Day Duty double submit (migrations 20270221100000_seven_day_duty_tables.sql + 20270221100100_seven_day_duty_rpcs.sql + 20270330100000_seven_day_change_waiting_reason.sql,
// and 20270402100000_seven_day_reliever_asked.sql, which each replace seven_day_submit). The functional proof (matrix, identity, states, errors)
// is supabase/tests/seven_day_duty_*.test.sql, one session each; this spec holds what one session cannot show: two submits of the SAME day overlapping.
//
// WORLD. Minimal profiles / employees / clients / detachments and stand-ins for auth.uid() and the role helpers (the SA below is in scope, the admin helpers are false). The migrations are the
// REAL files, loaded as the payload. The duty row and the activation are injected after the payload.
//
// RACE (double submit). s1 submits day D (version 1) and holds its transaction open; s2 submits the same day with the same version once it is seen waiting on s1. After s1 commits, s2 must be
// refused with P0409: exactly one submission, one live link, the day at version 2. Since 20270330100000 a for_approval day may be changed, so the VERSION check of the re-check after the
// lock is the only thing that refuses s2.
//   CONTROL: the FOR UPDATE removed from seven_day_submit. s2 no longer waits at the read, but its own UPDATE of the day still queues behind s1; once s1 commits, s2 writes AGAIN (a second submission
//   and a second link replace the first, version 3). The control ALSO drops the live-link unique index (seven_day_duty_links_live_uq): with it in place the loser would die on a duplicate key,
//   which would show the index, not the lock. The check must fail on the P0409 assertion, proving the arm bites for the right reason.
import fs from 'node:fs'

const MIG1 = fs.readFileSync('supabase/migrations/20270221100000_seven_day_duty_tables.sql', 'utf8')
const MIG2 = fs.readFileSync('supabase/migrations/20270221100100_seven_day_duty_rpcs.sql', 'utf8')
const MIG3 = fs.readFileSync('supabase/migrations/20270330100000_seven_day_change_waiting_reason.sql', 'utf8')
const MIG4 = fs.readFileSync('supabase/migrations/20270402100000_seven_day_reliever_asked.sql', 'utf8')
const MIG = `${MIG1}\n${MIG2}\n${MIG3}\n${MIG4}`

// the control edits the LAST definition of seven_day_submit, the one that runs
const LOCK = 'order by d.id for update loop'
if (MIG4.split(LOCK).length !== 2) {
  throw new Error('control: the submit lock was not found exactly once, the control would be vacuous')
}
// the live-link unique index is the SECOND line of defence: without the lock the loser would die on a duplicate key instead of writing twice. The control drops it too, so the
// only thing left between the two submits is the row lock under test.
const LIVE_UQ = 'create unique index seven_day_duty_links_live_uq on public.seven_day_duty_links (duty_id) where superseded_at is null;'
if (MIG1.indexOf(LIVE_UQ) < 0) throw new Error('control: the live-link unique index was not found, the control would be vacuous')
const MIG_NO_LOCK = `${MIG1.replace(LIVE_UQ, () => '')}\n${MIG2}\n${MIG3}\n${MIG4.replace(LOCK, () => 'order by d.id loop')}`
if (MIG_NO_LOCK === MIG) throw new Error('control: the lock was not removed, the control would be vacuous')

const SA = 'a9a9a9a9-0000-4000-8000-0000000000a1'
const EMP = 'b9b9b9b9-0000-4000-8000-0000000000b1'
const GUARD = 'b9b9b9b9-0000-4000-8000-0000000000b2'
const DET = 'd9d9d9d9-0000-4000-8000-000000000001'
const CLIENT = 'c9c9c9c9-0000-4000-8000-000000000001'
const DUTY = 'dd9d9d9d-0000-4000-8000-000000000001'

const fixture = `
CREATE SCHEMA IF NOT EXISTS auth;
CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS $f$ SELECT nullif(current_setting('race.sub', true), '')::uuid $f$;
CREATE TABLE public.employees (id uuid PRIMARY KEY, user_id uuid, linked_user_ids uuid[] NOT NULL DEFAULT '{}');
CREATE TABLE public.profiles (id uuid PRIMARY KEY, status text NOT NULL, roles text[] NOT NULL);
CREATE TABLE public.clients (id uuid PRIMARY KEY, name text);
CREATE TABLE public.detachments (id uuid PRIMARY KEY, name text, client_id uuid);
CREATE FUNCTION public.is_active_user() RETURNS boolean LANGUAGE sql STABLE AS $f$ SELECT true $f$;
CREATE FUNCTION public.is_admin_tier() RETURNS boolean LANGUAGE sql STABLE AS $f$ SELECT false $f$;
CREATE FUNCTION public.doc201_admin_can_view_section(uuid, text) RETURNS boolean LANGUAGE sql STABLE AS $f$ SELECT false $f$;
CREATE FUNCTION public.can_edit_reports_sa_section() RETURNS boolean LANGUAGE sql STABLE AS $f$ SELECT false $f$;
CREATE FUNCTION public.viewer_scope_detachment_ids() RETURNS uuid[] LANGUAGE sql STABLE AS $f$ SELECT ARRAY['${DET}']::uuid[] $f$;
CREATE FUNCTION public.viewer_coverage_window_detachments() RETURNS uuid[] LANGUAGE sql STABLE AS $f$ SELECT '{}'::uuid[] $f$;
CREATE FUNCTION public.viewer_coverage_window_froms() RETURNS date[] LANGUAGE sql STABLE AS $f$ SELECT '{}'::date[] $f$;
CREATE FUNCTION public.viewer_coverage_window_untils() RETURNS date[] LANGUAGE sql STABLE AS $f$ SELECT '{}'::date[] $f$;
-- 20270402100000 recreates seven_day_submissions_json, a SQL function that must resolve this at creation
CREATE FUNCTION public.seven_day_viewer_is(uuid, uuid[]) RETURNS boolean LANGUAGE sql STABLE AS $f$ SELECT false $f$;
CREATE TABLE public.race_results (session text, outcome text);
GRANT ALL ON ALL TABLES IN SCHEMA public TO service_role;
ALTER ROLE service_role BYPASSRLS;
GRANT USAGE ON SCHEMA public TO service_role;
INSERT INTO public.profiles (id, status, roles) VALUES ('${SA}', 'active', ARRAY['sa', 'supervisor']);
INSERT INTO public.employees (id, user_id) VALUES ('${EMP}', '${SA}'), ('${GUARD}', NULL);
INSERT INTO public.clients (id, name) VALUES ('${CLIENT}', 'McDonalds');
INSERT INTO public.detachments (id, name, client_id) VALUES ('${DET}', 'pgTAP race site', '${CLIENT}');
`

// after the payload: activate and add one pending day
const inject = `
UPDATE public.seven_day_control SET activated_at = now(), floor = '2026-12-01';
INSERT INTO public.seven_day_duties (id, guard_id, work_date, detachment_id, client_kind, shift, streak_start, streak_bounded, day_number, status, pending_since)
VALUES ('${DUTY}', '${GUARD}', '2027-01-10', '${DET}', 'mcdonalds', 'DS', '2027-01-04', true, 7, 'pending_sa', now());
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
// s2 starts only once another backend holds a row lock mode on the days table (s1, after its submit)
const GATE = `DO $g$ DECLARE i int; BEGIN
  FOR i IN 1..200 LOOP
    PERFORM pg_stat_clear_snapshot();
    IF EXISTS (SELECT 1 FROM pg_locks l WHERE l.locktype = 'relation' AND l.relation = 'public.seven_day_duties'::regclass AND l.granted
               AND l.mode IN ('RowShareLock', 'RowExclusiveLock') AND l.pid <> pg_backend_pid()) THEN RETURN; END IF;
    PERFORM pg_sleep(0.05);
  END LOOP;
  RAISE EXCEPTION 'race setup: s1 never touched the days table';
END $g$;`

const SUBMIT = `SELECT * FROM public.seven_day_submit(ARRAY['${DUTY}']::uuid[], ARRAY[1], 'emergency', 'a valid justification')`
const race = {
  s1: `BEGIN; SELECT set_config('race.sub', '${SA}', false);
INSERT INTO public.race_results (session, outcome) SELECT 's1', 'ok' FROM (${SUBMIT}) x;
${WAIT_S2_BLOCKED}
COMMIT;`,
  s2: `${GATE}
SELECT set_config('race.sub', '${SA}', false);
DO $x$ BEGIN
  PERFORM * FROM public.seven_day_submit(ARRAY['${DUTY}']::uuid[], ARRAY[1], 'emergency', 'a valid justification');
  INSERT INTO public.race_results (session, outcome) VALUES ('s2', 'ok');
EXCEPTION WHEN sqlstate 'P0409' THEN
  INSERT INTO public.race_results (session, outcome) VALUES ('s2', 'P0409');
END $x$;`,
}
const checkRace = `
${assert(`(SELECT outcome FROM public.race_results WHERE session = 's1') = 'ok'`, 'race: s1 must submit')}
${assert(`(SELECT outcome FROM public.race_results WHERE session = 's2') = 'P0409'`, 'race: the second submit of the same day and version must be refused with P0409')}
${assert(`(SELECT count(*) FROM public.seven_day_submissions) = 1`, 'race: exactly one submission may exist')}
${assert(`(SELECT count(*) FROM public.seven_day_duty_links WHERE duty_id = '${DUTY}') = 1`, 'race: the day must have exactly one link')}
${assert(`(SELECT status || ':' || version FROM public.seven_day_duties WHERE id = '${DUTY}') = 'for_approval:2'`, 'race: the day must be for_approval at version 2')}`

export default {
  fixture,
  payload: MIG,
  arms: [
    { name: 'SMOKE: the migrations load in the minimal world and a submit works',
      inject,
      check: `SELECT set_config('race.sub', '${SA}', false);
SELECT * FROM public.seven_day_submit(ARRAY['${DUTY}']::uuid[], ARRAY[1], 'emergency', 'a valid justification');
${assert(`(SELECT status || ':' || version FROM public.seven_day_duties WHERE id = '${DUTY}') = 'for_approval:2'`, 'smoke: the submit must move the day to for_approval, version 2')}`,
      expect: 'pass' },
    { name: 'RACE: a second submit queued behind the first is seen waiting, then refused P0409; one submission, one link, version 2',
      inject, race, check: checkRace, expect: 'pass' },
    { name: 'RACE CONTROL: without the row lock in seven_day_submit the second submit writes again (proves the arm bites)',
      payload: MIG_NO_LOCK, inject, race, check: checkRace,
      expectError: 'the second submit of the same day and version must be refused with P0409' },
  ],
}
