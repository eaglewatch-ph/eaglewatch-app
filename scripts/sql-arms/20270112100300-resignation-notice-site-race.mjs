// scripts/sql-arms/20270112100300-resignation-notice-site-race.mjs
// replay-ok: Disposable SQL test fixture with synthetic rows, not a migration generator.
//
// Resignation records PR 2 (migration 20270112100300_resignation_notices.sql, #2607): the nightly reminder run reads the guard's site under
// SELECT ... FOR SHARE SKIP LOCKED and re-reads the filing's liveness under that lock. The failure the three rounds of fixes closed is a DISCLOSURE: a
// notice about a guard's resignation letter reaching the supervisor of a site the guard has already left, or HR being alerted about a guard already
// marked resigned. The functional test (supabase/tests/resignation_notices.test.sql) runs in ONE session, where the lock is always free, so only this
// spec can prove the lock. Each proof has a CONTROL that mutates the migration text and must FAIL.
//
// THE REAL CODE. The PAYLOAD is migration 20270108100300 (the filing, the lock, the epoch trigger) followed by the migration under test. The fixture is
// the sibling spec's (tables with real FKs, the dblink schedule helpers) plus minimal STAND-INS for what the run calls and the real code under test does
// not own: detachments, notifications, notification_registry, profiles (HR audience columns), has_admin_tier_role, doc201_licence_supervisor_users
// (reads fx.sa), doc201_licence_accounts (no linked accounts), and doc201_hard_copy_latest / doc201_copy_rows (no paper rows). The hard_copy_latest
// stand-in takes a SHARED advisory lock on 7771: a session holding it exclusively pauses the run after its outer read and before the row lock (a3).
//
//   a1   a transfer UPDATE (uncommitted) holds the guard's row: the run skips the guard (sent 0, skipped 1, no notice for anyone); after the transfer
//        commits, a second run notifies the NEW site's supervisor and HR only (never the old site's).
//   a2   the run's transaction is open (notices sent for site 1): a transfer UPDATE BLOCKS until the run commits, then completes; the notices
//        went to site 1's supervisor and HR, the transfer is after them.
//   a3   an exit COMMITS after the run's outer read but before its row lock (the run is paused at the stand-in): nothing is sent (skipped 1).
//   a4   a last-day correction COMMITS at the same pause point (same record and filing, still live; the fixture has no generation trigger, so the
//        expiry_date comparison is what catches it): no notice carries the old last day (skipped 1); a run after the pause sends nothing (40 days out).
//   a5   (20270113100500, #2772) the run is paused AFTER its validation (in the supervisor lookup stand-in, lock 7772): a wrapper last-day correction
//        BLOCKS on the letter row the run holds FOR SHARE until the run commits; the notice carries the last day the letter had under the lock.
//   a6   a last-day correction in progress (uncommitted) holds the letter row: the run skips the guard (skipped 1, sent 0); nothing is sent for either day.
//   c1a/c1b CONTROL: without FOR SHARE (a plain read) a1 fails (the old site's supervisor is notified) and a2's transfer does not wait.
//   c2   CONTROL: without the NOT FOUND skip, a1 fails (the skipped guard's notice goes out with no site).
//   c3   CONTROL: without the liveness re-read, a3 fails (the exited guard's notices are sent).
//   c4   CONTROL: without the filing/generation/last-day/overdue-cycle equality (liveness only), a4 fails (the old last day is sent).
//   c5a/c5b CONTROL: the letter read WITHOUT FOR SHARE (the old unlocked read): the correction does not wait for the run (a5: the race did not happen) and an
//        uncommitted correction does not stop the notice (a6 fails).
// The migrations under test are 20270112100300 (the run) then 20270113100500 (the run again, the letter locked); the controls mutate the second.
import fs from 'node:fs'
import base from './20270108100300-resignation-tag-race.mjs'

const OLD_MIG = fs.readFileSync('supabase/migrations/20270112100300_resignation_notices.sql', 'utf8')
const mig = fs.readFileSync('supabase/migrations/20270113100500_resignation_notice_run_letter_lock.sql', 'utf8')
if (!OLD_MIG.includes('resignation_notice_run') || !mig.includes('resignation_notice_run') || !mig.includes('FOR SHARE SKIP LOCKED')) throw new Error('migration does not look right')
const withRun = (m) => base.payload + '\n' + OLD_MIG + '\n' + m

const mutate = (from, to) => {
  const out = mig.replace(from, to)
  if (out === mig) throw new Error(`mutation not applied: ${from}`)
  return out
}
const noShare = mutate(' FOR SHARE SKIP LOCKED;', ';')
const noSkip = mutate('IF NOT FOUND THEN v_skipped := v_skipped + 1; CONTINUE; END IF;', '')
const recheckAt = mig.indexOf('IF NOT (public.resignation_filing_live(v_rec)')
const recheckEnd = mig.indexOf('END IF;', recheckAt) + 'END IF;'.length
if (recheckAt < 0 || recheckEnd < recheckAt) throw new Error('recheck block not found')
const noRecheck = mig.slice(0, recheckAt) + mig.slice(recheckEnd)
const liveOnly = mutate(`
            AND v_rec.document_type_id IS NOT DISTINCT FROM v_letter
            AND v_rec.filing_id IS NOT DISTINCT FROM r.filing_id AND v_rec.generation IS NOT DISTINCT FROM r.generation
            AND v_rec.expiry_date IS NOT DISTINCT FROM r.expiry_date AND v_rec.overdue_cycle IS NOT DISTINCT FROM r.overdue_cycle) THEN`, ') THEN')
// the migration's own postcondition would refuse this text, so the control drops it too
const noLetterLock = mutate('WHERE rec2.id = r.rec_id FOR SHARE SKIP LOCKED;', 'WHERE rec2.id = r.rec_id;')
  .replace(/ AND p\.prosrc LIKE '[^\n]*SKIP LOCKED%'/, '')

const A = 'e5a00000-0000-4000-b000-000000000001'
const D1 = 'd1000000-0000-4000-a000-000000000001'
const D2 = 'd1000000-0000-4000-a000-000000000002'
const SA1 = '5a000000-0000-4000-a000-000000000001'
const SA2 = '5a000000-0000-4000-a000-000000000002'
const HR = '4a000000-0000-4000-a000-000000000001'

const empOld = "CREATE TABLE public.employees (id uuid PRIMARY KEY, status text NOT NULL DEFAULT 'on_duty', detachment_id uuid);"
const edrOld = "expiry_date date, updated_by uuid, UNIQUE (employee_id, document_type_id));"
if (!base.fixture.includes(empOld) || !base.fixture.includes(edrOld)) throw new Error("fixture slices not found")
const profilesOld = 'CREATE TABLE public.profiles (id uuid PRIMARY KEY, roles text[] NOT NULL DEFAULT \'{}\');'
if (!base.fixture.includes(profilesOld)) throw new Error('profiles slice not found')
const fixture = base.fixture.replace(empOld, "CREATE TABLE public.employees (id uuid PRIMARY KEY, status text NOT NULL DEFAULT 'on_duty', detachment_id uuid, first_name text, last_name text);")
  .replace(edrOld, "expiry_date date, generation uuid DEFAULT gen_random_uuid(), updated_by uuid, UNIQUE (employee_id, document_type_id));")
  .replace(profilesOld, `CREATE TABLE public.profiles (id uuid PRIMARY KEY, roles text[] NOT NULL DEFAULT '{}', status text NOT NULL DEFAULT 'active',
  admin_classifications text[] NOT NULL DEFAULT '{}', manager_classifications text[] NOT NULL DEFAULT '{}');`) + `
CREATE FUNCTION public.has_admin_tier_role(r text[]) RETURNS boolean LANGUAGE sql IMMUTABLE AS $f$ SELECT true $f$;
CREATE TABLE public.detachments (id uuid PRIMARY KEY, name text NOT NULL);
INSERT INTO public.detachments VALUES ('${D1}', 'Site One'), ('${D2}', 'Site Two');
INSERT INTO public.profiles (id, admin_classifications) VALUES ('${HR}', '{hr}'), ('${SA1}', '{}'), ('${SA2}', '{}');
CREATE TABLE fx.sa (detachment_id uuid, user_id uuid);
INSERT INTO fx.sa VALUES ('${D1}', '${SA1}'), ('${D2}', '${SA2}');
-- the pause point of a5: after the run's validation (a session holding 7772 exclusively stops the run here)
CREATE FUNCTION public.doc201_licence_supervisor_users(p_det uuid) RETURNS TABLE (user_id uuid, email text) LANGUAGE plpgsql STABLE AS
  $f$ BEGIN PERFORM pg_advisory_xact_lock_shared(7772); RETURN QUERY SELECT s.user_id, NULL::text FROM fx.sa s WHERE s.detachment_id = p_det; END $f$;
CREATE FUNCTION public.doc201_licence_accounts(p_emp uuid) RETURNS uuid[] LANGUAGE sql STABLE AS $f$ SELECT ARRAY[]::uuid[] $f$;
-- the pause point of a3: after the run's outer read, before its row lock (the run reads the paper line first)
CREATE FUNCTION public.doc201_hard_copy_latest(p_emp uuid, p_key text, p_sub uuid DEFAULT NULL) RETURNS TABLE (action text, for_generation uuid)
  LANGUAGE plpgsql STABLE AS $f$ BEGIN PERFORM pg_advisory_xact_lock_shared(7771); RETURN; END $f$;
CREATE FUNCTION public.doc201_copy_rows(p_today date, p_a uuid, p_emps uuid[], p_b boolean DEFAULT false)
  RETURNS TABLE (doc_key text, lane text, possession text, promise_id uuid, promise_kind text, collected_by_name text) LANGUAGE sql STABLE AS $f$ SELECT NULL::text, NULL::text, NULL::text, NULL::uuid, NULL::text, NULL::text WHERE false $f$;
CREATE TABLE public.notification_registry (
  source text NOT NULL, key text NOT NULL, label text, description text, topic text, severity text, action_required boolean, enabled boolean NOT NULL DEFAULT true,
  channels text[], mandatory boolean, audience jsonb, route_via_registry boolean, added_on text, PRIMARY KEY (source, key));
CREATE TABLE public.notifications (id uuid PRIMARY KEY, recipient_id uuid NOT NULL, kind text NOT NULL, payload jsonb, related_guard_id uuid, related_detachment_id uuid);
CREATE TABLE fx.runs (step text PRIMARY KEY, res jsonb NOT NULL);
CREATE FUNCTION fx.do_run(p_step text) RETURNS void LANGUAGE plpgsql AS $f$ BEGIN INSERT INTO fx.runs VALUES (p_step, public.resignation_notice_run(current_date)); END $f$;
CREATE FUNCTION fx.empd(n int) RETURNS void LANGUAGE sql AS $f$ INSERT INTO public.employees (id, detachment_id) VALUES (fx.eid(n), '${D1}') $f$;
CREATE FUNCTION fx.notified(n int, who uuid) RETURNS bigint LANGUAGE sql AS $f$ SELECT count(*) FROM public.notifications WHERE related_guard_id = fx.eid(n) AND recipient_id = who $f$;
CREATE FUNCTION fx.notified_all(n int) RETURNS bigint LANGUAGE sql AS $f$ SELECT count(*) FROM public.notifications WHERE related_guard_id = fx.eid(n) $f$;
CREATE FUNCTION fx.det(n int) RETURNS uuid LANGUAGE sql AS $f$ SELECT detachment_id FROM public.employees WHERE id = fx.eid(n) $f$;
`

const CONN = (app) => `'dbname=arm user=postgres password=throwaway application_name=${app} options=-cstatement_timeout=30000'`
const q = (sql) => `$q$${sql}$q$`
const ACTIVATE = `ALTER TABLE public.document_types DISABLE TRIGGER document_types_resignation_guard;
UPDATE public.document_types SET is_active = true WHERE key = 'resignation_letter';
ALTER TABLE public.document_types ENABLE TRIGGER document_types_resignation_guard;`
const connect = `SELECT dblink_connect('holder', ${CONN('rs_holder')});
SELECT dblink_connect('arm', ${CONN('rs_arm')});`
const assert = (cond, msg) => `DO $t$ BEGIN IF (${cond}) IS NOT TRUE THEN RAISE EXCEPTION '${msg.replaceAll("'", "''")}'; END IF; END $t$;`
const out = (step) => `(SELECT outcome FROM fx.out WHERE step = '${step}')`
const res = (step, k) => `(SELECT res->>'${k}' FROM fx.runs WHERE step = '${step}')::int`
const SEED = (n) => `SELECT fx.empd(${n}); SELECT public.doc201_manual_record_write_as(jsonb_build_object('op', 'insert', 'employee_id', fx.eid(${n}),
  'row', jsonb_build_object('document_type_id', fx.lt(), 'expiry_date', current_date + 20, 'updated_by', '${A}'::uuid)), '${A}'::uuid);`
const TRANSFER = (n) => `UPDATE public.employees SET detachment_id = '${D2}' WHERE id = fx.eid(${n})`
const EXIT = (n) => `UPDATE public.employees SET status = 'resigned' WHERE id = fx.eid(${n})`
const RUN = `SELECT public.resignation_notice_run(current_date)::text`

// a1: a transfer in progress holds the row; the run (synchronous: SKIP LOCKED never waits) skips; after the commit a second run goes to the new site
const a1 = (n) => `
${connect}
${SEED(n)}
SELECT dblink_exec('holder', 'BEGIN');
SELECT dblink_exec('holder', ${q(TRANSFER(n))});
SELECT fx.do_run('a1_first');
${assert(`${res('a1_first', 'sent')} = 0 AND ${res('a1_first', 'skipped')} = 1 AND fx.notified_all(${n}) = 0`, 'a1: a guard whose row a transfer holds must be skipped (counted, nothing sent)')}
SELECT dblink_exec('holder', 'COMMIT');
SELECT fx.do_run('a1_second');
${assert(`${res('a1_second', 'sent')} = 2 AND fx.notified(${n}, '${SA2}') = 1 AND fx.notified(${n}, '${HR}') = 1 AND fx.notified(${n}, '${SA1}') = 0`,
  'a1: after the transfer commits only the NEW site supervisor and HR are notified, never the old site supervisor')}
${assert(`(SELECT count(*) FROM public.notifications WHERE related_guard_id = fx.eid(${n}) AND related_detachment_id = '${D2}') = 2`, 'a1: both notices carry the new site')}`

// a2: the run's transaction is open; the transfer waits for it
const a2 = (n) => `
${connect}
${SEED(n)}
SELECT dblink_exec('holder', 'BEGIN');
SELECT fx.hold_q('holder', ${q(RUN)});
SELECT fx.send_sql('a2', 'arm', $q$${TRANSFER(n)} RETURNING id::text$q$);
SELECT fx.wait_blocked('a2', 'rs_arm');
SELECT dblink_exec('holder', 'COMMIT');
SELECT fx.finish('a2', 'arm');
${assert(`${out('a2')} = 'ok'`, 'a2: the transfer must complete after the run commits (no deadlock, no timeout)')}
${assert(`fx.notified(${n}, '${SA1}') = 1 AND fx.notified(${n}, '${HR}') = 1 AND fx.notified(${n}, '${SA2}') = 0 AND fx.det(${n}) = '${D2}'`,
  'a2: the run notified the site the guard was at while it ran, and the transfer came after it')}`

// a3: the run is paused (advisory lock held by the holder) after its outer read; an exit commits; the run resumes
const a3 = (n) => `
${connect}
${SEED(n)}
SELECT dblink_exec('holder', $d$DO $x$ BEGIN PERFORM pg_advisory_lock(7771); END $x$$d$);
SELECT fx.send_sql('a3', 'arm', ${q(RUN)});
SELECT fx.wait_blocked('a3', 'rs_arm');
${EXIT(n)};
SELECT dblink_exec('holder', $d$DO $x$ BEGIN PERFORM pg_advisory_unlock(7771); END $x$$d$);
SELECT fx.finish('a3', 'arm');
${assert(`${out('a3')} = 'ok'`, 'a3: the run must complete')}
${assert(`fx.notified_all(${n}) = 0 AND (SELECT count(*) FROM public.resignation_notice_log WHERE employee_id = fx.eid(${n})) = 0`,
  'a3: a guard marked resigned before the run took the row lock must get no notice')}
${assert(`(SELECT detail::jsonb->>'skipped' FROM fx.out WHERE step = 'a3')::int = 1`, 'a3: the exited guard must be counted in skipped')}`

// a4: same pause as a3, but HR corrects the last day (live letter, same record) instead of an exit
const CORRECT = (n) => `UPDATE public.employee_document_records SET expiry_date = current_date + 40 WHERE employee_id = fx.eid(${n}) AND document_type_id = fx.lt()`
const a4 = (n) => `
${connect}
${SEED(n)}
SELECT dblink_exec('holder', $d$DO $x$ BEGIN PERFORM pg_advisory_lock(7771); END $x$$d$);
SELECT fx.send_sql('a4', 'arm', ${q(RUN)});
SELECT fx.wait_blocked('a4', 'rs_arm');
${CORRECT(n)};
SELECT dblink_exec('holder', $d$DO $x$ BEGIN PERFORM pg_advisory_unlock(7771); END $x$$d$);
SELECT fx.finish('a4', 'arm');
${assert(`${out('a4')} = 'ok'`, 'a4: the run must complete')}
${assert(`fx.notified_all(${n}) = 0 AND (SELECT count(*) FROM public.resignation_notice_log WHERE employee_id = fx.eid(${n})) = 0`,
  'a4: a letter whose last day was corrected before the run took the row lock must get no notice with the old last day')}
${assert(`(SELECT detail::jsonb->>'skipped' FROM fx.out WHERE step = 'a4')::int = 1`, 'a4: the corrected letter must be counted in skipped')}`

// a5 (#2772): the run is paused AFTER its validation (the supervisor lookup stand-in waits on lock 7772); a wrapper last-day correction must WAIT for the
// run (the letter row is held FOR SHARE), then complete after it; the notices carry the last day the letter had under the lock. A third connection runs it.
const a5 = (n, control) => `
${connect}
SELECT dblink_connect('arm2', ${CONN('rs_arm2')});
${SEED(n)}
SELECT dblink_exec('holder', $d$DO $x$ BEGIN PERFORM pg_advisory_lock(7772); END $x$$d$);
SELECT fx.send_sql('a5', 'arm', ${q(RUN)});
SELECT fx.wait_blocked('a5', 'rs_arm');
SELECT fx.send_sql('a5_w', 'arm2', fx.w_upd(${n}, current_date + 40));
${control ? '' : "SELECT fx.wait_blocked('a5_w', 'rs_arm2');"}
SELECT dblink_exec('holder', $d$DO $x$ BEGIN PERFORM pg_advisory_unlock(7772); END $x$$d$);
SELECT fx.finish('a5', 'arm');
SELECT fx.finish('a5_w', 'arm2');
${assert(`${out('a5')} = 'ok' AND ${out('a5_w')} = 'ok'`, 'a5: the run and the correction must both complete (no deadlock, no timeout)')}
${assert(`(SELECT count(*) FROM public.notifications WHERE related_guard_id = fx.eid(${n}) AND (payload->>'last_day')::date = current_date + 20) = 2`,
  'a5: both notices must carry the last day the letter had under the lock')}
${assert(`(SELECT expiry_date FROM public.employee_document_records WHERE employee_id = fx.eid(${n})) = current_date + 40`, 'a5: the correction stands after the run')}`

// a6 (#2772): a correction in progress (uncommitted) holds the letter row: the run skips the guard, nothing is sent
const a6 = (n) => `
${connect}
${SEED(n)}
SELECT dblink_exec('holder', 'BEGIN');
SELECT fx.hold_q('holder', fx.w_upd(${n}, current_date + 40));
SELECT fx.do_run('a6');
${assert(`${res('a6', 'sent')} = 0 AND ${res('a6', 'skipped')} = 1 AND fx.notified_all(${n}) = 0`, 'a6: a letter held by a correction in progress must be skipped (counted, nothing sent)')}
SELECT dblink_exec('holder', 'COMMIT');`

export default {
  fixture,
  payload: withRun(mig),
  arms: [
    { name: 'SMOKE: the run is bound and sends a notice for a live letter to the site supervisor and HR',
      inject: ACTIVATE,
      check: `
${SEED(70)}
SELECT fx.do_run('smoke');
${assert(`${res('smoke', 'sent')} = 2 AND fx.notified(70, '${SA1}') = 1 AND fx.notified(70, '${HR}') = 1`, 'smoke: the run must notify the site supervisor and HR')}`,
      expect: 'pass' },

    { name: 'a1. RACE: a transfer (uncommitted) holds the guard row: the run skips the guard; after the commit only the new site supervisor and HR are notified',
      inject: ACTIVATE, check: a1(71), expect: 'pass' },
    { name: 'a2. RACE: the run (transaction open) vs a transfer: the transfer waits for the run, then completes; the notices went to the site the guard was at',
      inject: ACTIVATE, check: a2(72), expect: 'pass' },
    { name: 'a3. RACE: an exit commits after the run\'s outer read but before its row lock: nothing is sent, the guard is counted in skipped',
      inject: ACTIVATE, check: a3(73), expect: 'pass' },

    { name: 'a4. RACE: a last-day correction commits after the run\'s outer read but before its row lock: no notice with the old last day, the letter is counted in skipped',
      inject: ACTIVATE, check: a4(78), expect: 'pass' },

    { name: 'a5. RACE: the run paused after its validation vs a wrapper last-day correction: the correction waits for the run, the notices carry the last day the letter had under the lock',
      inject: ACTIVATE, check: a5(81), expect: 'pass' },
    { name: 'a6. RACE: a last-day correction in progress holds the letter: the run skips the guard (skipped 1, sent 0)',
      inject: ACTIVATE, check: a6(82), expect: 'pass' },

    { name: 'c1a. CONTROL: without FOR SHARE the run notifies the OLD site supervisor while a transfer is in progress (a1 fails)',
      payload: withRun(noShare), inject: ACTIVATE, check: a1(74),
      expectError: 'a1: a guard whose row a transfer holds must be skipped' },
    { name: 'c1b. CONTROL: without FOR SHARE the transfer does not wait for the run (a2: the race did not happen)',
      payload: withRun(noShare), inject: ACTIVATE, check: a2(75),
      expectError: 'race did not happen' },
    { name: 'c2. CONTROL: without the NOT FOUND skip a guard whose row is held is notified with no site (a1 fails)',
      payload: withRun(noSkip), inject: ACTIVATE, check: a1(76),
      expectError: 'a1: a guard whose row a transfer holds must be skipped' },
    { name: 'c3. CONTROL: without the liveness re-read an exit committed before the row lock still sends the notices (a3 fails)',
      payload: withRun(noRecheck), inject: ACTIVATE, check: a3(77),
      expectError: 'a3: a guard marked resigned before the run took the row lock must get no notice' },
    { name: 'c4. CONTROL: with the liveness-only re-read a last-day correction committed before the row lock still sends the old last day (a4 fails)',
      payload: withRun(liveOnly), inject: ACTIVATE, check: a4(79),
      expectError: 'a4: a letter whose last day was corrected' },
    { name: 'c5a. CONTROL: with the old unlocked letter read the correction does not wait for the run (a5: the race did not happen)',
      payload: withRun(noLetterLock), inject: ACTIVATE, check: a5(83, false),
      expectError: 'race did not happen' },
    { name: 'c5b. CONTROL: with the old unlocked letter read an uncommitted correction does not stop the notice (a6 fails)',
      payload: withRun(noLetterLock), inject: ACTIVATE, check: a6(84),
      expectError: 'a6: a letter held by a correction in progress must be skipped' },
  ],
}
