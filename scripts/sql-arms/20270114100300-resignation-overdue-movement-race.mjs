// scripts/sql-arms/20270114100300-resignation-overdue-movement-race.mjs
// replay-ok: Disposable SQL test fixture with synthetic rows, not a migration generator.
//
// Resignation records PR 3b (migration 20270114100300_resignation_overdue_movement.sql, #2607 ruling f): the nightly run files a PENDING Resignation for a
// guard whose resignation letter's last day has passed. The failures the locks close: a Resignation filed (or withdrawn) for a guard whose exit is in
// progress, a movement filed from a last day a correction has just changed, a run withdrawing a row under a person's edit, and two overlapping runs filing the
// same key twice. The functional test (supabase/tests/resignation_overdue_movement.test.sql) runs in ONE session where every lock is free, so only this spec
// can prove them. Each proof has a CONTROL that mutates the migration text and must FAIL.
//
// THE REAL CODE. The PAYLOAD is migration 20270108100300 (the filing, the lock, the epoch trigger), 20270114100200 (who may act / who is told) and the
// migration under test. The fixture is the PR 2 notice spec's (tables with real FKs, dblink schedule helpers, stand-ins for profiles, detachments,
// notifications, the registry, doc201_licence_accounts) plus stand-ins for guard_movement_reports / its transition audit / admin_section_restrictions. A
// stand-in WRAPPER around the migration's own dedupe function takes a SHARED advisory lock on 7771: a session holding it exclusively pauses the run after its
// outer read and before the row locks (m4).
//
//   m1   an uncommitted exit holds the guard's row: the run skips the guard (filed 0, skipped 1, nothing filed).
//   m2   the run's transaction is open (row filed): an exit BLOCKS until the run commits; the next run withdraws the row (reason A).
//   m3   an uncommitted wrapper correction holds the letter: the run skips the guard (filed 0, skipped 1).
//   m4   a correction to a future day COMMITS between the outer read and the locks: nothing is filed with the old date.
//   m5a  a real acknowledge (employee row first) holds the guard during pass 1: the run skips it, the acknowledge stands.
//   m5b  a reviewer-notes edit holds only the movement row during pass 1: the run skips it (withdrawn 0) and never waits.
//   m6   two concurrent runs: the second waits at the run lock; both failed 0; exactly one row for the key.
//   g1   (20270114100400, the row guard) a wrapper correction to ANOTHER past day holds the guard and the letter (uncommitted) when an acknowledge starts:
//        the acknowledge WAITS, then is refused as stale (resignation_sweep_row_stale); the row stays pending, the guard on duty.
//   g2   the acknowledge holds the guard (uncommitted) when the editor's REAL payload (with its seen_letter_live) starts: the editor waits, the
//        acknowledge applies, then the wrapper answers its stale result {row: null, events: 0} and the letter is unchanged.
//   c1a/c1b CONTROL: no employee lock: m1 files for a guard whose exit is in progress; m2's exit does not wait.
//   c3   CONTROL: no letter lock: m3 files from a letter a correction holds.
//   c4   CONTROL: no letter re-check: m4 files the old date.
//   c5b  CONTROL: no movement FOR UPDATE SKIP LOCKED: m5b's run waits on the edit (lock timeout, counted failed) instead of skipping.
//   c6   CONTROL: no run advisory lock: m6's second run does not wait.
//   c7   CONTROL: no provenance check in the row guard: g1's acknowledge APPLIES the stale row (the guard is resigned from an old last day).
import fs from 'node:fs'
import base from './20270108100300-resignation-tag-race.mjs'
import notices from './20270112100300-resignation-notice-site-race.mjs'

const PEOPLE = fs.readFileSync('supabase/migrations/20270114100200_resignation_sweep_people.sql', 'utf8')
const mig = fs.readFileSync('supabase/migrations/20270114100300_resignation_overdue_movement.sql', 'utf8')
const GUARD = fs.readFileSync('supabase/migrations/20270114100400_resignation_sweep_row_guard.sql', 'utf8')
if (!PEOPLE.includes('resignation_sweep_actor_ok') || !mig.includes('_resignation_overdue_movement_impl')) throw new Error('migration does not look right')
if (!GUARD.includes('resignation_sweep_row_stale')) throw new Error('row guard migration does not look right')

// the pause point of m4: a wrapper around the migration's own dedupe function (the first thing pass 2 calls per row, before any row lock)
const PAUSE = `
ALTER FUNCTION public._resignation_overdue_key_blocked(uuid, int, date) RENAME TO _rokb_real;
CREATE FUNCTION public._resignation_overdue_key_blocked(p_f uuid, p_c int, p_d date) RETURNS boolean LANGUAGE plpgsql STABLE SET search_path = public AS
  $f$ BEGIN PERFORM pg_advisory_xact_lock_shared(7771); RETURN public._rokb_real(p_f, p_c, p_d); END $f$;`
const withRun = (m, g = GUARD) => base.payload + '\n' + PEOPLE + '\n' + m + '\n' + g + '\n' + PAUSE

const mutate = (from, to) => {
  const out = mig.replace(from, () => to)
  if (out === mig) throw new Error(`mutation not applied: ${from}`)
  return out
}
const noEmpLock = mutate('FROM public.employees e WHERE e.id = r.employee_id FOR SHARE SKIP LOCKED;', 'FROM public.employees e WHERE e.id = r.employee_id;')
const noLetterLock = mutate('FROM public.employee_document_records rec WHERE rec.id = r.rec_id FOR SHARE SKIP LOCKED;', 'FROM public.employee_document_records rec WHERE rec.id = r.rec_id;')
const recheckAt = mig.indexOf('IF NOT (public.resignation_filing_live(v_rec) AND v_rec.filing_id IS NOT DISTINCT FROM r.filing_id')
const recheckEnd = mig.indexOf('END IF;', recheckAt) + 'END IF;'.length
if (recheckAt < 0 || recheckEnd < recheckAt) throw new Error('recheck block not found')
const noRecheck = mig.slice(0, recheckAt) + mig.slice(recheckEnd)
const noMovementLock = mutate("AND g.guard_id = l.employee_id AND g.movement_type = 'resigned' AND g.submitted_by = c_sys\n         FOR UPDATE SKIP LOCKED;",
  "AND g.guard_id = l.employee_id AND g.movement_type = 'resigned' AND g.submitted_by = c_sys;")
const noRunLock = mutate("PERFORM pg_advisory_xact_lock(pg_catalog.hashtext('ew_resign_overdue_movement_run'));", '')

// the row guard without its provenance check (the letter is not re-read at the acknowledge)
const provAt = GUARD.indexOf('SELECT * INTO v_rec FROM public.employee_document_records rec WHERE rec.id = v_log.document_record_id FOR SHARE;')
const provEnd = GUARD.indexOf('END IF;', GUARD.indexOf('RAISE EXCEPTION', provAt)) + 'END IF;'.length
if (provAt < 0 || provEnd < provAt) throw new Error('provenance block not found')
const noProvenance = GUARD.slice(0, provAt) + GUARD.slice(provEnd)

const A = 'e5a00000-0000-4000-b000-000000000001'
const D1 = 'd1000000-0000-4000-a000-000000000001'
const STAFF1 = '57a00000-0000-4000-a000-000000000001'
const STAFF2 = '57a00000-0000-4000-a000-000000000002'
const SYS = '00000000-0000-0000-0000-0000000005a5'

const fixture = notices.fixture + `
INSERT INTO public.profiles (id, roles, admin_classifications) VALUES ('${STAFF1}', '{admin}', '{deployment}'), ('${STAFF2}', '{admin}', '{discipline}');
CREATE TABLE public.admin_section_restrictions (classification text NOT NULL, section_key text NOT NULL, restricted_action text NOT NULL DEFAULT 'all');
CREATE TABLE public.guard_movement_reports (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), guard_id uuid NOT NULL REFERENCES public.employees(id) ON DELETE CASCADE,
  detachment_id uuid NOT NULL REFERENCES public.detachments(id), movement_type text NOT NULL, effective_date date NOT NULL, submitted_by uuid NOT NULL, notes text,
  review_status text NOT NULL DEFAULT 'pending', applied_to_status boolean NOT NULL DEFAULT false, reviewer_notes text,
  prior_status text, withdrawn_at timestamptz, withdrawn_by uuid, withdrawn_reason text, cancelled_at timestamptz, cancelled_by uuid, cancel_reason text,
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE public.guard_movement_transition_audit (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), movement_id uuid NOT NULL REFERENCES public.guard_movement_reports(id) ON DELETE CASCADE,
  from_status text, to_status text NOT NULL, actor_id uuid, actor_role text NOT NULL, reason text, occurred_at timestamptz NOT NULL DEFAULT now());
-- the session's identity as the row guard reads it (the base fixture's auth.uid() is NULL); no claims => NULL as before
CREATE OR REPLACE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS $f$ SELECT nullif(nullif(current_setting('request.jwt.claims', true), '')::json ->> 'sub', '')::uuid $f$;
-- the Acknowledge as the funnel issues it: claims of a Deployment admin, the guard's row first, then the movement, then the guard's status, ONE transaction
CREATE FUNCTION fx.ack(n int) RETURNS text LANGUAGE plpgsql AS $f$ BEGIN
  PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', '${STAFF1}', 'role', 'authenticated')::text, true);
  PERFORM 1 FROM public.employees WHERE id = fx.eid(n) FOR UPDATE;
  UPDATE public.guard_movement_reports SET review_status = 'acknowledged', applied_to_status = true, prior_status = (SELECT status FROM public.employees WHERE id = fx.eid(n)) WHERE guard_id = fx.eid(n) AND submitted_by = '${SYS}';
  UPDATE public.employees SET status = 'resigned' WHERE id = fx.eid(n);
  RETURN 'acked';
END $f$;
-- the editor's save as the app sends it, carrying the liveness it saw when the dialog opened
CREATE FUNCTION fx.w_upd_seen(n int, exp date) RETURNS text LANGUAGE sql AS $f$
  SELECT format('SELECT public.doc201_manual_record_write_as(%L::jsonb, %L)::text', jsonb_build_object('op', 'update', 'id', fx.rid(n), 'seen_letter_live', true,
    'row', jsonb_build_object('document_type_id', fx.lt(), 'expiry_date', exp)), '${A}'::uuid) $f$;
CREATE FUNCTION fx.mv_count(n int) RETURNS bigint LANGUAGE sql AS $f$ SELECT count(*) FROM public.guard_movement_reports WHERE guard_id = fx.eid(n) AND submitted_by = '${SYS}' $f$;
CREATE FUNCTION fx.mv_status(n int) RETURNS text LANGUAGE sql AS $f$ SELECT string_agg(review_status, ',' ORDER BY created_at, id) FROM public.guard_movement_reports WHERE guard_id = fx.eid(n) $f$;
-- plpgsql: the log table is created by the payload, after the fixture
CREATE FUNCTION fx.mv_log(n int) RETURNS bigint LANGUAGE plpgsql AS $f$ BEGIN RETURN (SELECT count(*) FROM public.resignation_overdue_movement_log WHERE employee_id = fx.eid(n) AND outcome = 'filed'); END $f$;
CREATE FUNCTION fx.run_ov(p_step text) RETURNS void LANGUAGE plpgsql AS $f$ BEGIN INSERT INTO fx.runs VALUES (p_step, public._resignation_overdue_movement_impl(current_date)); END $f$;
`

const CONN = (app) => `'dbname=arm user=postgres password=throwaway application_name=${app} options=-cstatement_timeout=30000'`
const q = (sql) => `$q$${sql}$q$`
const ACTIVATE = `ALTER TABLE public.document_types DISABLE TRIGGER document_types_resignation_guard;
UPDATE public.document_types SET is_active = true WHERE key = 'resignation_letter';
ALTER TABLE public.document_types ENABLE TRIGGER document_types_resignation_guard;`
const connect = `SELECT dblink_connect('holder', ${CONN('rm_holder')});
SELECT dblink_connect('arm', ${CONN('rm_arm')});`
const assert = (cond, msg) => `DO $t$ BEGIN IF (${cond}) IS NOT TRUE THEN RAISE EXCEPTION '${msg.replaceAll("'", "''")}'; END IF; END $t$;`
const out = (step) => `(SELECT outcome FROM fx.out WHERE step = '${step}')`
const res = (step, k) => `(SELECT res->>'${k}' FROM fx.runs WHERE step = '${step}')::int`
// an overdue letter (last day yesterday) for guard n at D1, through the wrapper as the app writes it
const SEED = (n) => `SELECT fx.empd(${n}); SELECT public.doc201_manual_record_write_as(jsonb_build_object('op', 'insert', 'employee_id', fx.eid(${n}),
  'row', jsonb_build_object('document_type_id', fx.lt(), 'expiry_date', current_date - 1, 'updated_by', '${A}'::uuid)), '${A}'::uuid);`
const RUN = `SELECT public._resignation_overdue_movement_impl(current_date)::text`
const EXIT = (n) => `UPDATE public.employees SET status = 'resigned' WHERE id = fx.eid(${n})`
const FUTURE = (n) => fx_w_upd(n)
const CORRECT = (n) => `SELECT public.doc201_manual_record_write_as(jsonb_build_object('op', 'update', 'id', fx.rid(${n}), 'row', jsonb_build_object('document_type_id', fx.lt(), 'expiry_date', current_date + 40)), '${A}'::uuid)`
const fx_w_upd = (n) => `fx.w_upd(${n}, current_date + 40)`

const m1 = (n) => `
${connect}
${SEED(n)}
SELECT dblink_exec('holder', 'BEGIN');
SELECT dblink_exec('holder', ${q(EXIT(n))});
SELECT fx.run_ov('m1');
${assert(`${res('m1', 'filed')} = 0 AND ${res('m1', 'skipped')} = 1 AND fx.mv_count(${n}) = 0`, 'm1: a guard whose row an exit holds must be skipped (nothing filed)')}
SELECT dblink_exec('holder', 'COMMIT');`

const m2 = (n) => `
${connect}
${SEED(n)}
SELECT dblink_exec('holder', 'BEGIN');
SELECT fx.hold_q('holder', ${q(RUN)});
SELECT fx.send_sql('m2', 'arm', $q$${EXIT(n)} RETURNING id::text$q$);
SELECT fx.wait_blocked('m2', 'rm_arm');
SELECT dblink_exec('holder', 'COMMIT');
SELECT fx.finish('m2', 'arm');
${assert(`${out('m2')} = 'ok'`, 'm2: the exit must complete after the run commits (no deadlock, no timeout)')}
${assert(`fx.mv_count(${n}) = 1`, 'm2: the run filed the Resignation before the exit')}
SELECT fx.run_ov('m2_next');
${assert(`${res('m2_next', 'withdrawn')} = 1 AND fx.mv_status(${n}) = 'withdrawn'`, 'm2: the next run withdraws its row for a guard whose exit was recorded another way')}`

const m3 = (n) => `
${connect}
${SEED(n)}
SELECT dblink_exec('holder', 'BEGIN');
SELECT fx.hold_q('holder', ${FUTURE(n)});
SELECT fx.run_ov('m3');
${assert(`${res('m3', 'filed')} = 0 AND ${res('m3', 'skipped')} = 1 AND fx.mv_count(${n}) = 0`, 'm3: a letter held by a correction in progress must be skipped (nothing filed)')}
SELECT dblink_exec('holder', 'COMMIT');`

const m4 = (n) => `
${connect}
${SEED(n)}
SELECT dblink_exec('holder', $d$DO $x$ BEGIN PERFORM pg_advisory_lock(7771); END $x$$d$);
SELECT fx.send_sql('m4', 'arm', ${q(RUN)});
SELECT fx.wait_blocked('m4', 'rm_arm');
${CORRECT(n)};
SELECT dblink_exec('holder', $d$DO $x$ BEGIN PERFORM pg_advisory_unlock(7771); END $x$$d$);
SELECT fx.finish('m4', 'arm');
${assert(`${out('m4')} = 'ok'`, 'm4: the run must complete')}
${assert(`fx.mv_count(${n}) = 0 AND fx.mv_log(${n}) = 0`, 'm4: a letter whose last day was corrected before the run took the lock must not be filed with the old date')}`

// m5: the guard already has a run row (filed by a first run); the letter is then corrected to a future day, so pass 1 WOULD withdraw the row
const m5pre = (n) => `
${connect}
${SEED(n)}
SELECT fx.run_ov('m5_first');
${assert(`${res('m5_first', 'filed')} = 1`, 'm5: the first run files the row')}
${CORRECT(n)};`

const m5a = (n) => `${m5pre(n)}
SELECT dblink_exec('holder', 'BEGIN');
SELECT dblink_exec('holder', ${q(`DO $x$ BEGIN PERFORM 1 FROM public.employees WHERE id = fx.eid(${n}) FOR UPDATE; END $x$`)});
SELECT dblink_exec('holder', ${q(`UPDATE public.guard_movement_reports SET review_status = 'acknowledged', applied_to_status = true WHERE guard_id = fx.eid(${n})`)});
SELECT fx.run_ov('m5a');
${assert(`${res('m5a', 'withdrawn')} = 0 AND ${res('m5a', 'skipped')} = 1`, 'm5a: a guard an acknowledge holds must be skipped (counted, nothing withdrawn)')}
SELECT dblink_exec('holder', 'COMMIT');
${assert(`fx.mv_status(${n}) = 'acknowledged'`, 'm5a: the acknowledge stands')}`

const m5b = (n) => `${m5pre(n)}
SELECT dblink_exec('holder', 'BEGIN');
SELECT dblink_exec('holder', ${q(`UPDATE public.guard_movement_reports SET reviewer_notes = 'checked' WHERE guard_id = fx.eid(${n})`)});
SELECT dblink_exec('arm', 'SET lock_timeout = ''2s''');
CREATE TEMP TABLE m5b_res AS SELECT r FROM dblink('arm', ${q(RUN)}) AS t(r text);
SELECT dblink_exec('holder', 'COMMIT');
${assert(`(SELECT (r::jsonb->>'withdrawn')::int FROM m5b_res) = 0 AND (SELECT (r::jsonb->>'skipped')::int FROM m5b_res) = 1 AND fx.mv_status(${n}) = 'pending'`,
  'm5b: a row a person is editing must be skipped, never withdrawn under the edit')}`

const m6 = (n) => `
${connect}
${SEED(n)}
SELECT dblink_exec('holder', 'BEGIN');
SELECT fx.hold_q('holder', ${q(RUN)});
SELECT fx.send_sql('m6', 'arm', ${q(RUN)});
SELECT fx.wait_blocked('m6', 'rm_arm');
SELECT dblink_exec('holder', 'COMMIT');
SELECT fx.finish('m6', 'arm');
${assert(`${out('m6')} = 'ok' AND (SELECT detail::jsonb->>'failed' FROM fx.out WHERE step = 'm6')::int = 0`, 'm6: the second run must complete with failed 0')}
${assert(`fx.mv_count(${n}) = 1 AND fx.mv_log(${n}) = 1`, 'm6: two concurrent runs must file exactly one row for the key')}`

// g1: a filed row; a wrapper correction to ANOTHER past day is open (it holds the guard and the letter) when the acknowledge starts
const g1 = (n) => `
${connect}
${SEED(n)}
SELECT fx.run_ov('g1_first');
${assert(`${res('g1_first', 'filed')} = 1`, 'g1: the first run files the row')}
SELECT dblink_exec('holder', 'BEGIN');
SELECT fx.hold_q('holder', fx.w_upd(${n}, current_date - 5));
SELECT fx.send_sql('g1', 'arm', 'SELECT fx.ack(${n})');
SELECT fx.wait_blocked('g1', 'rm_arm');
SELECT dblink_exec('holder', 'COMMIT');
SELECT fx.finish('g1', 'arm');
${assert(`(SELECT detail FROM fx.out WHERE step = 'g1') LIKE 'resignation_sweep_row_stale%'`, 'g1: the acknowledge of a row whose letter was corrected to another past day must be refused as stale (resignation_sweep_row_stale), not applied')}
${assert(`fx.mv_status(${n}) = 'pending' AND (SELECT status FROM public.employees WHERE id = fx.eid(${n})) IS DISTINCT FROM 'resigned'`, 'g1: the row stays pending and the guard is not resigned')}`

// g2: the acknowledge (uncommitted) holds the guard when the editor's real payload (seen_letter_live true) starts
const g2 = (n) => `
${connect}
${SEED(n)}
SELECT fx.run_ov('g2_first');
${assert(`${res('g2_first', 'filed')} = 1`, 'g2: the first run files the row')}
SELECT dblink_exec('holder', 'BEGIN');
SELECT fx.hold_q('holder', 'SELECT fx.ack(${n})');
SELECT fx.send_sql('g2', 'arm', fx.w_upd_seen(${n}, current_date - 5));
SELECT fx.wait_blocked('g2', 'rm_arm');
SELECT dblink_exec('holder', 'COMMIT');
SELECT fx.finish('g2', 'arm');
${assert(`${out('g2')} = 'ok' AND (SELECT detail::jsonb FROM fx.out WHERE step = 'g2') = '{"row": null, "events": 0}'::jsonb`, 'g2: an editor save made while the acknowledge held the guard must answer the stale result {row: null, events: 0}')}
${assert(`fx.mv_status(${n}) = 'acknowledged' AND (SELECT status FROM public.employees WHERE id = fx.eid(${n})) = 'resigned'`, 'g2: the acknowledge applied')}
${assert(`(SELECT expiry_date FROM public.employee_document_records WHERE id = fx.rid(${n})) = current_date - 1`, 'g2: the letter is unchanged (the dead letter was not edited)')}`

export default {
  fixture,
  payload: withRun(mig),
  arms: [
    { name: 'SMOKE: the run is bound: an overdue letter gets one pending Resignation and a notice for each of the two staff users',
      inject: ACTIVATE,
      check: `
${SEED(60)}
SELECT fx.run_ov('smoke');
${assert(`${res('smoke', 'filed')} = 1 AND fx.mv_count(60) = 1 AND fx.mv_status(60) = 'pending' AND (SELECT count(*) FROM public.notifications WHERE related_guard_id = fx.eid(60) AND recipient_id IN ('${STAFF1}', '${STAFF2}')) = 2`,
  'smoke: one pending row and two staff notices')}`,
      expect: 'pass' },

    { name: 'm1. RACE: an exit (uncommitted) holds the guard row: the run skips the guard, nothing is filed', inject: ACTIVATE, check: m1(61), expect: 'pass' },
    { name: 'm2. RACE: the run (transaction open) vs an exit: the exit waits for the run; the next run withdraws the row', inject: ACTIVATE, check: m2(62), expect: 'pass' },
    { name: 'm3. RACE: a letter correction (uncommitted) holds the letter: the run skips the guard', inject: ACTIVATE, check: m3(63), expect: 'pass' },
    { name: 'm4. RACE: a correction to a future day commits between the outer read and the locks: nothing is filed with the old date', inject: ACTIVATE, check: m4(64), expect: 'pass' },
    { name: 'm5a. RACE: an acknowledge holds the guard during pass 1: the run skips it and the acknowledge stands', inject: ACTIVATE, check: m5a(65), expect: 'pass' },
    { name: 'm5b. RACE: a reviewer-notes edit holds only the movement row: the run skips it and never waits', inject: ACTIVATE, check: m5b(66), expect: 'pass' },
    { name: 'm6. RACE: two concurrent runs: the second waits at the run lock; exactly one row for the key', inject: ACTIVATE, check: m6(67), expect: 'pass' },

    { name: 'g1. RACE: a letter correction to another past day (uncommitted) vs an acknowledge: the acknowledge waits, then is refused as stale', inject: ACTIVATE, check: g1(74), expect: 'pass' },
    { name: 'g2. RACE: an acknowledge (uncommitted) vs the editor save: the editor waits, then answers the stale result and the letter is unchanged', inject: ACTIVATE, check: g2(75), expect: 'pass' },

    { name: 'c1a. CONTROL: without the employee lock the run files for a guard whose exit is in progress (m1 fails)',
      payload: withRun(noEmpLock), inject: ACTIVATE, check: m1(68), expectError: 'm1: a guard whose row an exit holds must be skipped' },
    { name: 'c1b. CONTROL: without the employee lock the exit does not wait for the run (m2: the race did not happen)',
      payload: withRun(noEmpLock), inject: ACTIVATE, check: m2(69), expectError: 'race did not happen' },
    { name: 'c3. CONTROL: without the letter lock the run files from a letter a correction holds (m3 fails)',
      payload: withRun(noLetterLock), inject: ACTIVATE, check: m3(70), expectError: 'm3: a letter held by a correction in progress must be skipped' },
    { name: 'c4. CONTROL: without the letter re-check a correction committed before the locks still files the old date (m4 fails)',
      payload: withRun(noRecheck), inject: ACTIVATE, check: m4(71), expectError: 'm4: a letter whose last day was corrected' },
    { name: 'c5b. CONTROL: without FOR UPDATE SKIP LOCKED on the movement the run waits on the edit instead of skipping (m5b fails)',
      payload: withRun(noMovementLock), inject: ACTIVATE, check: m5b(72), expectError: 'm5b: a row a person is editing must be skipped' },
    { name: 'c6. CONTROL: without the run advisory lock the second run does not wait (m6: the race did not happen)',
      payload: withRun(noRunLock), inject: ACTIVATE, check: m6(73), expectError: 'race did not happen' },
    { name: 'c7. CONTROL: without the provenance check the acknowledge applies the stale row (g1 fails)',
      payload: withRun(mig, noProvenance), inject: ACTIVATE, check: g1(76), expectError: 'g1: the acknowledge of a row whose letter was corrected' },
  ],
}
