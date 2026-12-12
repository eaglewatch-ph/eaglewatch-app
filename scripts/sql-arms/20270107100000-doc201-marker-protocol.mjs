// scripts/sql-arms/20270107100000-doc201-marker-protocol.mjs
// replay-ok: Disposable SQL test fixture with synthetic rows, not a migration generator.
//
// Renewal marker protocol, PR-1 of #2619 (migrations 20270107100000 .. 20270107100300, also #2629): the CROSS-SESSION proofs. The functional proof
// (ACL, SETs, statuses, fence text forms) is supabase/tests/doc201_renewal_marker_protocol.test.sql; this spec holds what one session cannot show.
//
// THE REAL CODE. Every function under test is sliced out of its migration file, never re-typed. The fixture is the PRE-state of the sibling spec
// 20270105100000-doc201-import-confirm-lock-order.mjs (its tables, carry functions, 1109 closer, the dblink schedule helpers) with the 20270105100000
// import and cleanup wrapper installed on top; the PAYLOAD is the four new migrations. A CONTROL arm keeps the old bodies (payload = a comment) or
// installs a deliberately wrong variant of the new one, and must FAIL: it raises 'control bites: ...' when the failure it predicts happened.
//
// SCHEDULE (no sleeping): a HOLDER session takes a lock or runs a REAL function in an open transaction, the ARM session starts its function ASYNC and
// is seen BLOCKED in pg_locks / pg_blocking_pids (a call that never blocks fails the arm: "race did not happen"), then the holder commits. Outcomes
// are told apart: ok, 40P01 (deadlock), 55P03 (lock timeout), 'timeout' (the harness gave up: stuck).
//
//   kid  the import's marker locks wait on the SAME advisory lock doc201_marker_lock takes.   CONTROL: a different key namespace: the import never blocks.
//   k1a  the cleanup wrapper leaves an APPROVED submission's marker alone.                    CONTROL: the 20270105100000 wrapper clears it mid-copy.
//   k1b  a reopen claim in flight (uncommitted): the wrapper and release_row wait, then no-op. CONTROL: the pre-fix marker-id-only DELETE removes the stub.
//   k3   an import chunk listing an APPROVED id keeps its marker, confirms nothing.           CONTROL: the 20270105100000 import clears it.
//   k6a / k6b  import vs the REAL closer on one submission, both start orders: no 40P01, one confirmation, one carry. CONTROL (k6a): a record lock taken BEFORE K
//        (an order no fixed body uses) deadlocks, so the order K -> record matters.
//   k6c  two import lock lists in opposite order take K in the same (sorted) order.           CONTROL: an unsorted loop deadlocks.
//   k7   #2629: a REJECTED submission's skipped marker is returned (skippedMarkerIds) and cleared by a clear-only replay, which confirms nothing; a replay
//        after HR reopened it keeps the marker.                                                CONTROL: the 20270105100000 result has no skippedMarkerIds.
//   k7b  the staging fence: a submission whose updated_at moved is not confirmed, keeps its marker, carries nothing; an unmoved one is confirmed.
//                                                                                              CONTROL: the 20270105100000 import confirms and carries it.
//   k8a / k8b  the closer vs HR employee delete, both orders: no 40P01, nothing orphaned (key share).  CONTROL (k8c): the closer taking the employee NO KEY UPDATE after the record deadlocks.
//   k11  the closer vs a MANUAL LICENCE WRITE (no source_record: employee FOR NO KEY UPDATE only): the closer waits on its licence read (FOR SHARE, after the
//        record lock), then answers changed, nothing claimed or carried.  CONTROL: the pre-fix closer (plain licence read) closes with ok and carries after a
//        licence correction committed between its expiry check and the carry (the carry's advisory lock held by a third session opens that window).
//   k12a / k12b  a REJECTED Security License bare stub: the import and the reject cleanup in BOTH orders (K held by one, the other waits) end in the same state,
//        the stub deleted.                                                                   CONTROL (k12): the import's clear without the release (a plain UPDATE) leaves the stub when it ran first.
//   k9   a marker displaced onto another type's record: the wrapper never locks it, so an import write chunk holding it and waiting on the canonical record does not deadlock.
//                                                                                              CONTROL: a release that searches by marker alone deadlocks.
//   k10c the closer refuses (no_longer_holds / changed), writing and carrying nothing, after a hand record delete, an expiry correction and a licence change.
//                                                                                              CONTROL: the 20261109150100 closer closes and carries.
//   k13  #2664 R5-B2/R5-B3: doc201_stamp_renewal_marker (20270121100300) on a submission whose marker the REAL import is clearing in an open transaction: the stamp waits on K,
//        then reads the committed status and answers not_pending, writing nothing (the marker stays null).  CONTROL: a stamp whose status read happens BEFORE the lock (the old
//        app-side read-then-write) writes the confirmed submission's id back.
import fs from 'node:fs'
import base from './20270105100000-doc201-import-confirm-lock-order.mjs'

const MIGS = ['20270107100000_doc201_marker_lock_and_clear.sql', '20270107100100_doc201_closer_marker_lock.sql',
  '20270107100200_doc201_import_marker_steps.sql', '20270107100300_doc201_import_marker_protocol.sql'].map((f) => fs.readFileSync(`supabase/migrations/${f}`, 'utf8'))
// #2664: the import confirm step was restated by 20270121100200 (marker ownership). Every arm below must run the INSTALLED body, so that statement replaces the
// 20270107100200 one in place (not appended: the control swaps anchor on text that must stay unique).
const OWN = fs.readFileSync('supabase/migrations/20270121100200_doc201_import_confirm_needs_marker.sql', 'utf8')
const fnIn = (text, name) => {
  const a = text.indexOf(`CREATE OR REPLACE FUNCTION public.${name}(`)
  const b = text.indexOf('\n$$;', a) + '\n$$;'.length
  if (a < 0 || b < a) throw new Error(`function ${name} not found`)
  return text.slice(a, b)
}
const newAll = (() => { const all = MIGS.join('\n'); return all.replace(fnIn(all, 'doc201_import_confirm_step'), () => fnIn(OWN, 'doc201_import_confirm_step')) })()
const PREV = fs.readFileSync('supabase/migrations/20270105100000_doc201_import_confirm_lock_order.sql', 'utf8')
const prevFn = (name) => {
  const a = PREV.indexOf(`CREATE OR REPLACE FUNCTION public.${name}(`)
  const b = PREV.indexOf('\n$$;', a) + '\n$$;'.length
  if (a < 0 || b < a) throw new Error(`prev function ${name} not found`)
  return PREV.slice(a, b)
}
const swap = (text, from, to) => {
  if (text.split(from).length !== 2) throw new Error(`control anchor not unique: ${from.slice(0, 60)}`)
  return text.replace(from, () => to)
}
// control payloads
const UNSORTED = newAll + `
CREATE OR REPLACE FUNCTION public.doc201_import_marker_locks(p jsonb) RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE s uuid; e uuid; t uuid;
BEGIN   -- CONTROL: the lock order is the list order, not the sorted key order
  FOR s IN SELECT x::uuid FROM jsonb_array_elements_text(p->'confirmSubmissionIds') x LOOP
    SELECT employee_id, document_type_id INTO e, t FROM public.doc201_renewal_submissions WHERE id = s;
    PERFORM public.doc201_marker_lock(e, t);
  END LOOP;
END $$;`
const OTHER_KEY = swap(newAll, "pg_catalog.hashtextextended('doc201_marker|' || s.employee_id", "pg_catalog.hashtextextended('doc201_markerX|' || s.employee_id")
const EMP_NKU = swap(swap(newAll, `  PERFORM 1 FROM public.employees em WHERE em.id = v_s.employee_id FOR KEY SHARE;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('status', 'not_found');
  END IF;
`, ''), '  SELECT s.status INTO v_status FROM public.doc201_renewal_submissions s WHERE s.id = p_submission_id;',
  '  PERFORM 1 FROM public.employees em WHERE em.id = v_s.employee_id FOR NO KEY UPDATE;\n  SELECT s.status INTO v_status FROM public.doc201_renewal_submissions s WHERE s.id = p_submission_id;')
const PLAIN_LIC_READ = swap(newAll, 'WHERE em.id = v_s.employee_id FOR SHARE;\n  ELSE', 'WHERE em.id = v_s.employee_id;\n  ELSE')
const PLAIN_CLEAR = (() => {
  const a = newAll.indexOf('    FOR v_rel IN')
  const b = newAll.indexOf('    END LOOP;\n', a) + '    END LOOP;\n'.length
  if (a < 0 || b < a) throw new Error('control anchor not found: the import release loop')
  // the old behaviour is the release loop gone AND the plain UPDATE's predicate back to pending/approved only, so the plain clear takes a rejected marker too
  return swap(newAll.slice(0, a) + newAll.slice(b),
    `
                                               OR (x.status IN ('rejected', 'withdrawn') AND x.employee_id = m.employee_id AND x.document_type_id = m.document_type_id)))`, '))')
})()
// #2664: the stamp function is sliced from its own migration (a NEW function: it is appended to the payload only by the k13 arms; the REVOKE / GRANT lines are not run here).
const STAMP_FN = fnIn(fs.readFileSync('supabase/migrations/20270121100300_doc201_stamp_renewal_marker.sql', 'utf8'), 'doc201_stamp_renewal_marker')
const WITH_STAMP = newAll + '\n' + STAMP_FN
// CONTROL: the submission's status is read BEFORE the marker lock (the old read-then-write shape), not FOR SHARE after the record lock
const STALE_STAMP = newAll + '\n' + swap(swap(STAMP_FN, '  PERFORM public.doc201_marker_lock(v_emp, v_type);',
  '  SELECT s.status INTO v_status FROM public.doc201_renewal_submissions s WHERE s.id = p_submission;\n  PERFORM public.doc201_marker_lock(v_emp, v_type);'),
  `  SELECT s.status INTO v_status
    FROM public.doc201_renewal_submissions s WHERE s.id = p_submission FOR SHARE;
  IF NOT FOUND THEN RETURN 'not_found'; END IF;
`, '')
const OLD_BODY = '-- control: the 20270105100000 import / wrapper and the 20261109150100 closer stay in place'

const TL = 'd0c20702-0000-4000-8000-000000009100', TA = 'd0c20702-0000-4000-8000-000000009001', TB = 'd0c20702-0000-4000-8000-000000009002'
const BATCH = 'd0c20702-0000-4000-8000-000000009300', ACTOR = 'd0c20702-0000-4000-8000-000000009400', CLAIMED = '2026-10-30 10:00:00+00'
const L0 = '2026-01-01', X = '2026-09-09', Y = '2027-01-01', C = '2028-01-01'

const fixture = `${base.fixture}

-- the PRE-state of this spec: the 20270105100000 import and cleanup wrapper (the new migrations replace them), the real FK cascade of the submissions
${prevFn('doc201_apply_import_writes')}
${prevFn('doc201_clear_renewal_marker')}
ALTER TABLE public.doc201_renewal_submissions DROP CONSTRAINT doc201_renewal_submissions_employee_id_fkey, ADD CONSTRAINT doc201_renewal_submissions_employee_id_fkey FOREIGN KEY (employee_id) REFERENCES public.employees(id) ON DELETE CASCADE;
CREATE FUNCTION fx.close2(sub int, cur date) RETURNS text LANGUAGE sql AS
  $f$ SELECT format('SELECT public.doc201_close_submission_already_current(%L, %L, %L, %L)::text', fx.sid(sub), '${ACTOR}'::uuid, '${C}'::date, cur) $f$;
CREATE FUNCTION fx.stamp_sql(sub int) RETURNS text LANGUAGE sql AS $f$ SELECT format('SELECT public.doc201_stamp_renewal_marker(%L, %L)::text', fx.sid(sub), '${ACTOR}'::uuid) $f$;
CREATE FUNCTION fx.clear_sql(sub int) RETURNS text LANGUAGE sql AS $f$ SELECT format('SELECT public.doc201_clear_renewal_marker(%L)::text', fx.sid(sub)) $f$;
CREATE FUNCTION fx.setst(sub int, st text) RETURNS void LANGUAGE sql AS $f$ UPDATE public.doc201_renewal_submissions SET status = st WHERE id = fx.sid(sub) $f$;
-- the two submissions 77 / 78 in ascending marker-lock-key order
CREATE FUNCTION fx.kord() RETURNS uuid[] LANGUAGE sql AS
  $f$ SELECT array_agg(id ORDER BY hashtextextended('doc201_marker|' || employee_id::text || '|' || document_type_id::text, 0))
        FROM public.doc201_renewal_submissions WHERE id IN (fx.sid(77), fx.sid(78)) $f$;
CREATE FUNCTION fx.mlocks_sql(ids uuid[]) RETURNS text LANGUAGE sql AS
  $f$ SELECT format('SELECT public.doc201_import_marker_locks(%L::jsonb)::text', jsonb_build_object('confirmSubmissionIds', to_jsonb(ids))) $f$;
CREATE FUNCTION fx.mlock_of(sub uuid) RETURNS text LANGUAGE sql AS
  $f$ SELECT format('SELECT public.doc201_marker_lock(%L, %L)::text', s.employee_id, s.document_type_id) FROM public.doc201_renewal_submissions s WHERE s.id = sub $f$;
`

const connect = `SELECT dblink_connect('holder', 'dbname=arm user=postgres password=throwaway application_name=mp_holder options=-cstatement_timeout=30000');
SELECT dblink_connect('arm', 'dbname=arm user=postgres password=throwaway application_name=mp_arm options=-cstatement_timeout=30000');
SELECT dblink_connect('other', 'dbname=arm user=postgres password=throwaway application_name=mp_other options=-cstatement_timeout=30000');
SELECT dblink_connect('g', 'dbname=arm user=postgres password=throwaway application_name=mp_g options=-cstatement_timeout=30000');`
const assert = (cond, msg) => `DO $t$ BEGIN IF (${cond}) IS NOT TRUE THEN RAISE EXCEPTION '${msg.replaceAll("'", "''")}'; END IF; END $t$;`
const out = (s) => `(SELECT outcome FROM fx.out WHERE step = '${s}')`
const detail = (s) => `(SELECT detail FROM fx.out WHERE step = '${s}')`
const q = (sql) => `$q$${sql}$q$`
const noCycle = (arm, hold) => `DO $t$ BEGIN IF NOT (${out(arm)} = 'ok' AND ${out(hold)} = 'ok') THEN
  RAISE EXCEPTION 'deadlock or stall: ${arm} [%] (%), ${hold} [%] (%): 40P01 = lock cycle, 55P03 = lock timeout, timeout = stuck', ${out(arm)}, ${detail(arm)}, ${out(hold)}, ${detail(hold)}; END IF; END $t$;`
const bites = (step, name) => `DO $t$ BEGIN
  IF '40P01' IN (${out(step)}, ${out(step + '_h')}) THEN RAISE EXCEPTION 'control bites: ${name} deadlock detected (40P01), as the old / wrong body predicts';
  ELSE RAISE EXCEPTION 'control did not bite: ${name} outcomes [%] / [%]', ${out(step)}, ${out(step + '_h')}; END IF; END $t$;`
const waitsOn = (step, locktype) => assert(`(SELECT locktype FROM fx.waits WHERE step = '${step}') = '${locktype}'`, `${step}: the arm did not wait on a ${locktype} lock`)
const rowLock = (emp, typ, mode) => `SELECT 1::text FROM public.employee_document_records WHERE id = fx.rid(${emp}, '${typ}') ${mode}`
// direct (single-session) import call as the app sends it
const IMPD = (extra) => `public.doc201_apply_import_writes(jsonb_build_object('batchId', '${BATCH}'::uuid, 'claimedAt', '${CLAIMED}'::timestamptz, 'userId', '${ACTOR}'::uuid, 'lescTypeId', '${TL}'::uuid) || ${extra})`

// holder takes the first lock (raw), arm starts, is seen blocked, holder calls its REAL function (expression), commits
const cycle = (step, seed, holderLock, armExpr, holderExpr, tail) => `
${connect}
${seed}
SELECT dblink_exec('holder', 'BEGIN');
SELECT fx.hold_q('holder', ${q(holderLock)});
SELECT fx.send_sql('${step}', 'arm', ${armExpr});
SELECT fx.wait_blocked('${step}', 'mp_arm');
SELECT fx.hold_try('${step}_h', 'holder', ${holderExpr});
SELECT fx.hold_end('${step}_h', 'holder');
SELECT fx.finish('${step}', 'arm', 20);
${tail}`
// holder runs a REAL function in an open transaction (holding everything it takes), arm starts, is seen blocked, holder commits
const openHolder = (step, seed, holderExpr, armExpr, tail) => `
${connect}
${seed}
SELECT dblink_exec('holder', 'BEGIN');
SELECT fx.hold_try('${step}_h', 'holder', ${holderExpr});
SELECT fx.send_sql('${step}', 'arm', ${armExpr});
SELECT fx.wait_blocked('${step}', 'mp_arm');
SELECT fx.hold_end('${step}_h', 'holder');
SELECT fx.finish('${step}', 'arm', 20);
${tail}`
// holder runs a raw statement (uncommitted), arm starts, blocked, holder commits
const rawHolder = (step, seed, holderSql, armExpr, tail) => `
${connect}
${seed}
SELECT dblink_exec('holder', 'BEGIN');
SELECT fx.hold_q('holder', ${q(holderSql)});
SELECT fx.send_sql('${step}', 'arm', ${armExpr});
SELECT fx.wait_blocked('${step}', 'mp_arm');
SELECT dblink_exec('holder', 'COMMIT');
SELECT fx.finish('${step}', 'arm', 20);
${tail}`

// a Security License submission with a promise, its marker stub, and a licence equal to the expiry the closer is called with (C)
const seedLesc = (n) => `SELECT fx.emp(${n}, '${C}'); SELECT fx.sub(${n}, ${n}, '${TL}', true); SELECT fx.stub(${n}, '${TL}', ${n});`
// a REJECTED Security License submission whose record is still the bare marker stub (a licence import writes the expiry to employees, not the record)
const seedRejStub = (n) => `SELECT fx.emp(${n}, '${L0}'); SELECT fx.sub(${n}, ${n}, '${TL}'); SELECT fx.stub(${n}, '${TL}', ${n}); SELECT fx.setst(${n}, 'rejected');`
const seedSub = (n, extra = '') => `SELECT fx.emp(${n}, '${L0}'); SELECT fx.sub(${n}, ${n}, '${TA}', true); ${extra}`
// k7: base spec's "skipped" choreography with a REJECTED submission: step 2 blocks on record TA; the stale marker then appears on TB (displaced) and a
// third session locks it, so step 5 meets a held, clear-eligible marker
const skippedRejected = (step, n) => `
${connect}
SELECT fx.emp(${n}, '${L0}'); SELECT fx.sub(${n}, ${n}, '${TA}'); SELECT fx.rec(${n}, '${TA}', '2026-02-02', ${n}); SELECT fx.rec(${n}, '${TB}', '${Y}');
SELECT fx.setst(${n}, 'rejected');
SELECT dblink_exec('holder', 'BEGIN');
SELECT fx.hold_q('holder', ${q(rowLock(n, TA, 'FOR NO KEY UPDATE'))});
SELECT fx.send_sql('${step}', 'arm', fx.imp_sql(fx.confirm(${n}) || fx.rec_write(${n}, '${TA}', '2026-02-02', '2026-03-03')));
SELECT fx.wait_blocked('${step}', 'mp_arm');
SELECT dblink_exec('other', ${q(`UPDATE public.employee_document_records SET pending_renewal_id = fx.sid(${n}) WHERE id = fx.rid(${n}, '${TB}')`)});
SELECT dblink_exec('g', 'BEGIN');
SELECT fx.hold_q('g', ${q(rowLock(n, TB, 'FOR UPDATE'))});
SELECT dblink_exec('holder', 'COMMIT');
SELECT fx.finish('${step}', 'arm', 4);
SELECT dblink_exec('g', 'ROLLBACK');
${assert(`${out(step)} = 'ok'`, `${step}: the import waited on a row another transaction held (outcome is not ok)`)}
${assert(`(${detail(step)}::jsonb->>'markersSkipped')::int = 1 AND (${detail(step)}::jsonb->>'confirmed')::int = 0`, `${step}: one skipped marker, nothing confirmed (the submission is rejected)`)}
${assert(`${detail(step)}::jsonb->'skippedMarkerIds' = jsonb_build_array(fx.sid(${n}))`, `${step}: the skipped marker's submission id is not returned (skippedMarkerIds): the retry would drop it (#2629)`)}`

export default {
  fixture,
  payload: newAll,
  arms: [
    { name: 'SMOKE: the four migrations load; a plain confirm-only call confirms, clears the marker and returns the new keys empty',
      check: `
SELECT fx.emp(60, '${L0}'); SELECT fx.sub(60, 60, '${TA}'); SELECT fx.rec(60, '${TA}', '${Y}', 60);
CREATE TEMP TABLE smoke AS SELECT ${IMPD(`jsonb_build_object('confirmSubmissionIds', jsonb_build_array(fx.sid(60)))`)} AS r;
${assert(`(SELECT r->>'confirmed' FROM smoke) = '1' AND (SELECT r->'skippedMarkerIds' FROM smoke) = '[]'::jsonb AND (SELECT r->'fenceSkipped' FROM smoke) = '0'::jsonb`, 'smoke: result')}
${assert(`fx.status(60) = 'confirmed_by_import' AND fx.marker(60, '${TA}') = 'null'`, 'smoke: confirmed, marker cleared')}`,
      expect: 'pass' },

    // ---- kid: the import's K is doc201_marker_lock's K ----
    { name: 'kid. RACE: doc201_marker_lock held in an open transaction blocks doc201_import_marker_locks for that submission (same advisory key)',
      check: rawHolder('kid', seedSub(70, `SELECT fx.rec(70, '${TA}', '${Y}', 70);`), `SELECT public.doc201_marker_lock(fx.eid(70), '${TA}')::text`,
        `fx.mlocks_sql(ARRAY[fx.sid(70)])`, `${waitsOn('kid', 'advisory')}\n${assert(`${out('kid')} = 'ok'`, 'kid: the waiting call must complete')}`),
      expect: 'pass' },
    { name: 'kid. RACE CONTROL: an import helper with another key namespace never waits on the marker lock',
      payload: OTHER_KEY,
      check: rawHolder('kid', seedSub(71, `SELECT fx.rec(71, '${TA}', '${Y}', 71);`), `SELECT public.doc201_marker_lock(fx.eid(71), '${TA}')::text`,
        `fx.mlocks_sql(ARRAY[fx.sid(71)])`, ''),
      expectError: 'race did not happen' },

    // ---- k1: the cleanup wrapper ----
    { name: 'k1a. the cleanup wrapper (a delayed reject cleanup after reject -> reopen -> approve claim) leaves the APPROVED submission\'s marker alone',
      check: `SELECT fx.emp(72, '${L0}'); SELECT fx.sub(72, 72, '${TA}'); SELECT fx.stub(72, '${TA}', 72); SELECT fx.setst(72, 'approved');
CREATE TEMP TABLE k1a AS SELECT public.doc201_clear_renewal_marker(fx.sid(72)) AS n;
${assert(`(SELECT n FROM k1a) = 0 AND fx.marker(72, '${TA}') = fx.sid(72)::text`, 'k1a: the approved submission\'s marker was cleared mid-copy')}`,
      expect: 'pass' },
    { name: 'k1a. CONTROL: the 20270105100000 wrapper (status <> pending) clears the approved submission\'s marker',
      payload: OLD_BODY,
      check: `SELECT fx.emp(73, '${L0}'); SELECT fx.sub(73, 73, '${TA}'); SELECT fx.stub(73, '${TA}', 73); SELECT fx.setst(73, 'approved');
CREATE TEMP TABLE k1a AS SELECT public.doc201_clear_renewal_marker(fx.sid(73)) AS n;
${assert(`(SELECT n FROM k1a) = 0 AND fx.marker(73, '${TA}') = fx.sid(73)::text`, 'k1a: the approved submission\'s marker was cleared mid-copy')}`,
      expectError: 'k1a: the approved submission\'s marker was cleared mid-copy' },
    { name: 'k1b. RACE: a reopen claim in flight (uncommitted): the wrapper waits on the submission, then no-ops; so does doc201_marker_release_row',
      check: rawHolder('k1b', `SELECT fx.emp(74, '${L0}'); SELECT fx.sub(74, 74, '${TA}'); SELECT fx.stub(74, '${TA}', 74); SELECT fx.setst(74, 'rejected');
SELECT fx.emp(75, '${L0}'); SELECT fx.sub(75, 75, '${TA}'); SELECT fx.stub(75, '${TA}', 75); SELECT fx.setst(75, 'rejected');`,
        `UPDATE public.doc201_renewal_submissions SET status = 'pending' WHERE id = fx.sid(74) OR id = fx.sid(75)`, `fx.clear_sql(74)`, `
${assert(`${out('k1b')} = 'ok' AND ${detail('k1b')} = '0'`, 'k1b: the waiting wrapper must complete with 0')}
${assert(`fx.has_rec(74, '${TA}') AND fx.marker(74, '${TA}') = fx.sid(74)::text`, 'k1b: the reopened submission lost its stub or marker')}
CREATE TEMP TABLE k1h AS SELECT public.doc201_marker_release_row(fx.sid(75), fx.rid(75, '${TA}'), ARRAY['rejected', 'withdrawn']) AS n;
${assert(`(SELECT n FROM k1h) = 0 AND fx.marker(75, '${TA}') = fx.sid(75)::text`, 'k1b: release_row touched a reopened (pending) submission')}`),
      expect: 'pass' },
    { name: 'k1b. CONTROL: the pre-fix marker-id-only DELETE removes the reopened stub',
      check: `SELECT fx.emp(76, '${L0}'); SELECT fx.sub(76, 76, '${TA}'); SELECT fx.stub(76, '${TA}', 76);
DELETE FROM public.employee_document_records WHERE id = fx.rid(76, '${TA}') AND pending_renewal_id = fx.sid(76) AND expiry_date IS NULL;
${assert(`fx.has_rec(76, '${TA}')`, 'k1b: the reopened submission lost its stub or marker')}`,
      expectError: 'k1b: the reopened submission lost its stub or marker' },

    // ---- k3: import vs an approval in flight ----
    { name: 'k3. an import chunk listing an APPROVED id (mid-copy) keeps its marker and confirms nothing',
      check: `SELECT fx.emp(79, '${L0}'); SELECT fx.sub(79, 79, '${TA}'); SELECT fx.rec(79, '${TA}', '${Y}', 79); SELECT fx.setst(79, 'approved');
CREATE TEMP TABLE k3 AS SELECT ${IMPD(`fx.confirm(79)`)} AS r;
${assert(`(SELECT r->>'confirmed' FROM k3) = '0' AND fx.status(79) = 'approved' AND fx.marker(79, '${TA}') = fx.sid(79)::text`, 'k3: the import cleared the marker of an approved submission mid-copy')}`,
      expect: 'pass' },
    { name: 'k3. CONTROL: the 20270105100000 import clears the approved submission\'s marker mid-copy',
      payload: OLD_BODY,
      check: `SELECT fx.emp(80, '${L0}'); SELECT fx.sub(80, 80, '${TA}'); SELECT fx.rec(80, '${TA}', '${Y}', 80); SELECT fx.setst(80, 'approved');
CREATE TEMP TABLE k3 AS SELECT ${IMPD(`fx.confirm(80)`)} AS r;
${assert(`fx.status(80) = 'approved' AND fx.marker(80, '${TA}') = fx.sid(80)::text`, 'k3: the import cleared the marker of an approved submission mid-copy')}`,
      expectError: 'k3: the import cleared the marker of an approved submission mid-copy' },

    // ---- k6: import vs the REAL closer ----
    { name: 'k6a. RACE: the REAL closer holds K, the record and the submission (open transaction); the import waits on K, then finds it confirmed: no cycle, one confirmation, one carry',
      check: openHolder('k6a', seedSub(81, `SELECT fx.rec(81, '${TA}', '${C}', 81);`), `fx.close2(81, '${C}')`, `fx.imp_sql(fx.confirm(81))`, `
${noCycle('k6a', 'k6a_h')}
${waitsOn('k6a', 'advisory')}
${assert(`${detail('k6a_h')}::jsonb->>'status' = 'ok' AND (${detail('k6a')}::jsonb->>'confirmed')::int = 0`, 'k6a: the closer closed it, the import found it already confirmed')}
${assert(`fx.status(81) = 'confirmed_by_import' AND fx.marker(81, '${TA}') = 'null' AND fx.carries() = 1`, 'k6a: one confirmation, marker cleared, exactly one carry')}`),
      expect: 'pass' },
    { name: 'k6b. RACE: the REAL import holds K, the records and the submission (open transaction); the closer waits on K, then answers already_decided: no cycle, one carry',
      check: openHolder('k6b', seedSub(82, `SELECT fx.rec(82, '${TA}', '${C}', 82);`), `fx.imp_sql(fx.confirm(82))`, `fx.close2(82, '${C}')`, `
${noCycle('k6b', 'k6b_h')}
${waitsOn('k6b', 'advisory')}
${assert(`${detail('k6b')}::jsonb->>'status' = 'already_decided' AND (${detail('k6b_h')}::jsonb->>'confirmed')::int = 1`, 'k6b: the import confirmed it, the closer found it decided')}
${assert(`fx.status(82) = 'confirmed_by_import' AND fx.marker(82, '${TA}') = 'null' AND fx.carries() = 1`, 'k6b: one confirmation, marker cleared, exactly one carry')}`),
      expect: 'pass' },
    { name: 'k6a. RACE CONTROL: a record lock taken BEFORE K (no fixed body does this) deadlocks the import against the closer',
      check: cycle('k6a', seedSub(83, `SELECT fx.rec(83, '${TA}', '${C}', 83);`), rowLock(83, TA, 'FOR NO KEY UPDATE'), `fx.imp_sql(fx.confirm(83))`, `fx.close2(83, '${C}')`, bites('k6a', 'k6a')),
      expectError: 'control bites: k6a deadlock detected (40P01)' },
    { name: 'k6c. RACE: two import lock lists in opposite order take K in the same sorted order: no cycle',
      check: `
${connect}
SELECT fx.emp(77, '${L0}'); SELECT fx.sub(77, 77, '${TA}'); SELECT fx.emp(78, '${L0}'); SELECT fx.sub(78, 78, '${TA}');
SELECT dblink_exec('holder', 'BEGIN');
SELECT fx.hold_q('holder', fx.mlock_of((fx.kord())[1]));
SELECT fx.send_sql('k6c', 'arm', fx.mlocks_sql(ARRAY[(fx.kord())[2], (fx.kord())[1]]));
SELECT fx.wait_blocked('k6c', 'mp_arm');
SELECT fx.hold_try('k6c_h', 'holder', fx.mlocks_sql(ARRAY[(fx.kord())[1], (fx.kord())[2]]));
SELECT fx.hold_end('k6c_h', 'holder');
SELECT fx.finish('k6c', 'arm', 20);
${noCycle('k6c', 'k6c_h')}`,
      expect: 'pass' },
    { name: 'k6c. RACE CONTROL: an unsorted lock loop (list order) deadlocks the same two imports',
      payload: UNSORTED,
      check: `
${connect}
SELECT fx.emp(77, '${L0}'); SELECT fx.sub(77, 77, '${TA}'); SELECT fx.emp(78, '${L0}'); SELECT fx.sub(78, 78, '${TA}');
SELECT dblink_exec('holder', 'BEGIN');
SELECT fx.hold_q('holder', fx.mlock_of((fx.kord())[1]));
SELECT fx.send_sql('k6c', 'arm', fx.mlocks_sql(ARRAY[(fx.kord())[2], (fx.kord())[1]]));
SELECT fx.wait_blocked('k6c', 'mp_arm');
SELECT fx.hold_try('k6c_h', 'holder', fx.mlocks_sql(ARRAY[(fx.kord())[1], (fx.kord())[2]]));
SELECT fx.hold_end('k6c_h', 'holder');
SELECT fx.finish('k6c', 'arm', 20);
${bites('k6c', 'k6c')}`,
      expectError: 'control bites: k6c deadlock detected (40P01)' },

    // ---- k7: #2629 ----
    { name: 'k7. #2629: a REJECTED submission\'s marker that is held at the clear is skipped, returned in skippedMarkerIds, and cleared by a clear-only replay that confirms nothing',
      check: `${skippedRejected('k7', 30)}
CREATE TEMP TABLE k7r AS SELECT ${IMPD(`jsonb_build_object('confirmSubmissionIds', '[]'::jsonb, 'clearMarkerSubmissionIds', jsonb_build_array(fx.sid(30)))`)} AS r;
${assert(`(SELECT r->>'confirmed' FROM k7r) = '0' AND fx.status(30) = 'rejected' AND fx.marker(30, '${TB}') = 'null' AND fx.marker(30, '${TA}') = 'null'`, 'k7: the replay did not clear the rejected submission\'s marker (or confirmed something)')}`,
      expect: 'pass' },
    { name: 'k7. a replay after HR REOPENED the submission keeps its marker and confirms nothing',
      check: `${skippedRejected('k7', 31)}
SELECT fx.setst(31, 'pending');
CREATE TEMP TABLE k7r AS SELECT ${IMPD(`jsonb_build_object('confirmSubmissionIds', '[]'::jsonb, 'clearMarkerSubmissionIds', jsonb_build_array(fx.sid(31)))`)} AS r;
${assert(`(SELECT r->>'confirmed' FROM k7r) = '0' AND fx.status(31) = 'pending' AND fx.marker(31, '${TB}') = fx.sid(31)::text`, 'k7: the replay touched a reopened submission')}`,
      expect: 'pass' },
    { name: 'k7. RACE CONTROL: the 20270105100000 import returns no skippedMarkerIds for the rejected submission (the retry drops its marker)',
      payload: OLD_BODY,
      check: skippedRejected('k7', 32),
      expectError: 'k7: the skipped marker\'s submission id is not returned' },

    // ---- k7b: the staging fence ----
    { name: 'k7b. the staging fence: a submission whose updated_at moved after staging (reject -> reopen, promise edit) is NOT confirmed, keeps its marker, carries nothing; an unmoved one is confirmed',
      check: `
SELECT fx.emp(34, '${L0}'); SELECT fx.sub(34, 34, '${TA}', true); SELECT fx.rec(34, '${TA}', '${Y}', 34);
SELECT fx.emp(35, '${L0}'); SELECT fx.sub(35, 35, '${TA}', true); SELECT fx.rec(35, '${TA}', '${Y}', 35);
CREATE TEMP TABLE fz AS SELECT s.id, to_json(s.updated_at) #>> '{}' AS f FROM public.doc201_renewal_submissions s WHERE s.id IN (fx.sid(34), fx.sid(35));
UPDATE public.doc201_renewal_submissions SET updated_at = updated_at + interval '1 second' WHERE id = fx.sid(34);
CREATE TEMP TABLE k7b AS SELECT ${IMPD(`jsonb_build_object('confirmSubmissionIds', jsonb_build_array(fx.sid(34), fx.sid(35)), 'confirmSubmissionFences', (SELECT jsonb_object_agg(id::text, f) FROM fz))`)} AS r;
${assert(`(SELECT r->>'confirmed' FROM k7b) = '1' AND (SELECT r->>'fenceSkipped' FROM k7b) = '1'`, 'k7b: one confirmed, one fence-skipped')}
${assert(`fx.status(34) = 'pending' AND fx.marker(34, '${TA}') = fx.sid(34)::text`, 'k7b: the moved submission was confirmed or lost its marker')}
${assert(`fx.status(35) = 'confirmed_by_import' AND fx.marker(35, '${TA}') = 'null' AND fx.carries() = 1`, 'k7b: the unmoved one is confirmed once, with one carry')}`,
      expect: 'pass' },
    { name: 'k7b. CONTROL: the 20270105100000 import confirms and carries the submission HR reopened after staging',
      payload: OLD_BODY,
      check: `
SELECT fx.emp(36, '${L0}'); SELECT fx.sub(36, 36, '${TA}', true); SELECT fx.rec(36, '${TA}', '${Y}', 36);
UPDATE public.doc201_renewal_submissions SET updated_at = updated_at + interval '1 second' WHERE id = fx.sid(36);
CREATE TEMP TABLE k7b AS SELECT ${IMPD(`fx.confirm(36)`)} AS r;
${assert(`fx.status(36) = 'pending' AND fx.carries() = 0`, 'k7b: the reopened submission was confirmed and carried')}`,
      expectError: 'k7b: the reopened submission was confirmed and carried' },

    // ---- k8: HR employee delete ----
    { name: 'k8a. RACE: the REAL closer holds the employee key share; HR delete waits, then completes: no 40P01, nothing orphaned',
      check: openHolder('k8a', seedSub(84, `SELECT fx.rec(84, '${TA}', '${C}', 84);`), `fx.close2(84, '${C}')`, `$q$DELETE FROM public.employees WHERE id = fx.eid(84)$q$`, `
${noCycle('k8a', 'k8a_h')}
${assert(`${detail('k8a_h')}::jsonb->>'status' = 'ok' AND NOT EXISTS (SELECT 1 FROM public.employees WHERE id = fx.eid(84)) AND NOT fx.has_rec(84, '${TA}') AND NOT EXISTS (SELECT 1 FROM public.doc201_renewal_submissions WHERE employee_id = fx.eid(84))`, 'k8a: closer ok, then the delete left an orphan')}`),
      expect: 'pass' },
    { name: 'k8b. RACE: HR delete first (uncommitted); the closer waits on the employee key share, then answers not_found: no 40P01, nothing written',
      check: rawHolder('k8b', seedSub(85, `SELECT fx.rec(85, '${TA}', '${C}', 85);`), `DELETE FROM public.employees WHERE id = fx.eid(85)`, `fx.close2(85, '${C}')`, `
${assert(`${out('k8b')} = 'ok' AND ${detail('k8b')}::jsonb->>'status' = 'not_found' AND NOT EXISTS (SELECT 1 FROM public.employees WHERE id = fx.eid(85)) AND fx.carries() = 0`, 'k8b: the closer did not answer not_found for a deleted employee')}`),
      expect: 'pass' },
    { name: 'k8c. RACE CONTROL: a closer taking the employee NO KEY UPDATE after the record deadlocks against HR delete (the Revision 1 shape)',
      payload: EMP_NKU,
      check: cycle('k8c', seedSub(86, `SELECT fx.rec(86, '${TA}', '${C}', 86);`), rowLock(86, TA, 'FOR NO KEY UPDATE'), `$q$DELETE FROM public.employees WHERE id = fx.eid(86)$q$`, `fx.close2(86, '${C}')`, bites('k8c', 'k8c')),
      expectError: 'control bites: k8c deadlock detected (40P01)' },

    // ---- k11: the closer vs a manual licence write ----
    { name: 'k11. RACE: a manual licence write (uncommitted) holds the employee; the closer waits on its licence read, then answers changed: nothing claimed, nothing carried, no 40P01',
      check: openHolder('k11', seedLesc(93),
        `fx.lw_sql(93, '2029-09-09', '${C}')`, `fx.close2(93, '${C}')`, `
${waitsOn('k11', 'transactionid')}
${noCycle('k11', 'k11_h')}
${assert(`${detail('k11')}::jsonb->>'status' = 'changed' AND fx.lic(93) = '2029-09-09' AND fx.status(93) = 'pending' AND fx.marker(93, '${TL}') = fx.sid(93)::text AND fx.carries() = 0`, 'k11: the closer answered something other than changed, or wrote / carried, after a licence correction')}`),
      expect: 'pass' },
    { name: 'k11. RACE CONTROL: the pre-fix closer (plain licence read) answers ok and carries although a licence correction committed after its expiry check',
      payload: PLAIN_LIC_READ,
      check: `
${connect}
${seedLesc(94)}
SELECT dblink_exec('holder', 'BEGIN');
SELECT fx.hold_q('holder', ${q(`SELECT public.doc201_hard_copy_lock(fx.eid(94), 'lesc')::text`)});
SELECT fx.send_sql('k11c', 'arm', fx.close2(94, '${C}'));
SELECT fx.wait_blocked('k11c', 'mp_arm');
SELECT fx.hold_try('k11c_w', 'other', fx.lw_sql(94, '2029-09-09', '${C}'));
SELECT dblink_exec('holder', 'COMMIT');
SELECT fx.finish('k11c', 'arm', 20);
DO $t$ BEGIN
  IF ${out('k11c_w')} = 'ok' AND ${out('k11c')} = 'ok' AND ${detail('k11c')}::jsonb->>'status' = 'ok' AND fx.lic(94) = '2029-09-09' AND fx.carries() = 1 THEN
    RAISE EXCEPTION 'control bites: k11 the closer answered ok and carried after the licence was corrected to 2029-09-09';
  ELSE RAISE EXCEPTION 'control did not bite: k11 writer [%] closer [%] (%)', ${out('k11c_w')}, ${out('k11c')}, ${detail('k11c')}; END IF; END $t$;`,
      expectError: 'control bites: k11 the closer answered ok and carried' },

    // ---- k12: the import and the reject cleanup release a rejected stub the same way, in either order ----
    { name: 'k12a. RACE: the REAL import holds K first; the reject cleanup waits, then finds no marker: the rejected bare stub is gone',
      check: openHolder('k12a', seedRejStub(96), `fx.imp_sql(fx.confirm(96))`, `fx.clear_sql(96)`, `
${noCycle('k12a', 'k12a_h')}
${waitsOn('k12a', 'advisory')}
${assert(`${detail('k12a')} = '0' AND fx.marker(96, '${TL}') = 'norow' AND fx.status(96) = 'rejected'`, 'k12a: the import ran first and left the rejected stub behind (or the cleanup found a marker)')}`),
      expect: 'pass' },
    { name: 'k12b. RACE: the reject cleanup holds K first; the import waits, then has nothing to clear: the rejected bare stub is gone (the same final state)',
      check: openHolder('k12b', seedRejStub(97), `fx.clear_sql(97)`, `fx.imp_sql(fx.confirm(97))`, `
${noCycle('k12b', 'k12b_h')}
${waitsOn('k12b', 'advisory')}
${assert(`${detail('k12b_h')} = '1' AND (${detail('k12b')}::jsonb->>'confirmed')::int = 0 AND fx.marker(97, '${TL}') = 'norow' AND fx.status(97) = 'rejected'`, 'k12b: the cleanup ran first and the final state differs')}`),
      expect: 'pass' },
    { name: 'k12. RACE CONTROL: an import that clears a rejected marker with a plain UPDATE (no release) leaves the bare stub when it ran first',
      payload: PLAIN_CLEAR,
      check: openHolder('k12c', seedRejStub(98), `fx.imp_sql(fx.confirm(98))`, `fx.clear_sql(98)`, `
${assert(`fx.marker(98, '${TL}') = 'norow'`, 'k12: the import ran first and left the rejected stub behind')}`),
      expectError: 'k12: the import ran first and left the rejected stub behind' },

    // ---- k9: displaced marker ----
    { name: 'k9. RACE: a marker displaced onto another type\'s record: an import write chunk holds it and waits on the canonical record; the wrapper never locks the displaced one: no cycle',
      check: cycle('k9', `SELECT fx.emp(90, '${L0}'); SELECT fx.sub(90, 90, '${TB}'); SELECT fx.setst(90, 'rejected'); SELECT fx.rec(90, '${TB}', '${Y}'); SELECT fx.rec(90, '${TA}', '${Y}', 90);`,
        rowLock(90, TB, 'FOR NO KEY UPDATE'),
        `fx.imp_sql(jsonb_build_object('recordWrites', (fx.rec_write(90, '${TA}', '${Y}', '${X}')->'recordWrites') || (fx.rec_write(90, '${TB}', '${Y}', '${X}')->'recordWrites')))`,
        `fx.clear_sql(90)`, `
${noCycle('k9', 'k9_h')}
${assert(`${detail('k9_h')} = '0' AND fx.marker(90, '${TA}') = fx.sid(90)::text`, 'k9: the wrapper released or searched the displaced marker')}`),
      expect: 'pass' },
    { name: 'k9. RACE CONTROL: a release that searches by marker alone locks the displaced record and deadlocks with the import',
      check: cycle('k9', `SELECT fx.emp(91, '${L0}'); SELECT fx.sub(91, 91, '${TB}'); SELECT fx.setst(91, 'rejected'); SELECT fx.rec(91, '${TB}', '${Y}'); SELECT fx.rec(91, '${TA}', '${Y}', 91);`,
        rowLock(91, TB, 'FOR NO KEY UPDATE'),
        `fx.imp_sql(jsonb_build_object('recordWrites', (fx.rec_write(91, '${TA}', '${Y}', '${X}')->'recordWrites') || (fx.rec_write(91, '${TB}', '${Y}', '${X}')->'recordWrites')))`,
        `$q$SELECT id::text FROM public.employee_document_records WHERE pending_renewal_id = fx.sid(91) FOR NO KEY UPDATE$q$`, bites('k9', 'k9')),
      expectError: 'control bites: k9 deadlock detected (40P01)' },

    // ---- k10c: the closer checks what it claims ----
    { name: 'k10c. the closer refuses and writes / carries nothing after a hand record delete (no_longer_holds), an expiry correction (changed) and a licence change (changed)',
      check: `
SELECT fx.emp(87, '${L0}'); SELECT fx.sub(87, 87, '${TA}', true); SELECT fx.rec(87, '${TA}', '${C}', 87); DELETE FROM public.employee_document_records WHERE id = fx.rid(87, '${TA}');
SELECT fx.emp(88, '${L0}'); SELECT fx.sub(88, 88, '${TA}', true); SELECT fx.rec(88, '${TA}', '${C}', 88); UPDATE public.employee_document_records SET expiry_date = '2029-09-09' WHERE id = fx.rid(88, '${TA}');
SELECT fx.emp(89, '${C}'); SELECT fx.sub(89, 89, '${TL}', true); SELECT fx.stub(89, '${TL}', 89); UPDATE public.employees SET license_expiry_date = '2029-09-09' WHERE id = fx.eid(89);
CREATE TEMP TABLE k10 AS SELECT
  public.doc201_close_submission_already_current(fx.sid(87), '${ACTOR}', '${C}', '${C}') AS a,
  public.doc201_close_submission_already_current(fx.sid(88), '${ACTOR}', '${C}', '${C}') AS b,
  public.doc201_close_submission_already_current(fx.sid(89), '${ACTOR}', '${C}', '${C}') AS c;
${assert(`(SELECT a->>'status' FROM k10) = 'no_longer_holds' AND (SELECT b->>'status' FROM k10) = 'changed' AND (SELECT c->>'status' FROM k10) = 'changed'`, 'k10c: the closer closed a submission it no longer owns')}
${assert(`fx.status(87) = 'pending' AND fx.status(88) = 'pending' AND fx.status(89) = 'pending' AND fx.carries() = 0 AND fx.marker(88, '${TA}') = fx.sid(88)::text`, 'k10c: the refusal wrote or carried something')}`,
      expect: 'pass' },
    { name: 'k10c. CONTROL: the 20261109150100 closer closes a submission whose record was hand-deleted and carries its promise',
      payload: OLD_BODY,
      check: `
SELECT fx.emp(92, '${L0}'); SELECT fx.sub(92, 92, '${TA}', true); SELECT fx.rec(92, '${TA}', '${C}', 92); DELETE FROM public.employee_document_records WHERE id = fx.rid(92, '${TA}');
CREATE TEMP TABLE k10 AS SELECT public.doc201_close_submission_already_current(fx.sid(92), '${ACTOR}', '${C}', '${C}') AS a;
${assert(`(SELECT a->>'status' FROM k10) = 'no_longer_holds'`, 'k10c: the closer closed a submission it no longer owns')}`,
      expectError: 'k10c: the closer closed a submission it no longer owns' },

    // ---- k13: a late / retried stamp vs the import that confirms the submission ----
    // the submission is already stamped (its first stamp call committed, the response was lost); the import confirms it and clears the marker in an open transaction; the retried stamp must not put it back
    { name: 'k13. RACE: the REAL import confirms a stamped submission (open transaction, marker cleared); the retried stamp waits on K, then answers not_pending and writes nothing',
      payload: WITH_STAMP,
      check: openHolder('k13', seedSub(99, `SELECT fx.rec(99, '${TA}', '${Y}', 99);`), `fx.imp_sql(fx.confirm(99))`, `fx.stamp_sql(99)`, `
${noCycle('k13', 'k13_h')}
${waitsOn('k13', 'advisory')}
${assert(`${detail('k13')} = 'not_pending' AND (${detail('k13_h')}::jsonb->>'confirmed')::int = 1`, 'k13: the stamp did not answer not_pending after the import confirmed the submission')}
${assert(`fx.status(99) = 'confirmed_by_import' AND fx.marker(99, '${TA}') = 'null'`, 'k13: the marker of a confirmed submission was written back by the late stamp')}`),
      expect: 'pass' },
    { name: 'k13. RACE CONTROL: a stamp that reads the status BEFORE the lock writes the confirmed submission\'s id back (the old read-then-write)',
      payload: STALE_STAMP,
      check: openHolder('k13', seedSub(100, `SELECT fx.rec(100, '${TA}', '${Y}', 100);`), `fx.imp_sql(fx.confirm(100))`, `fx.stamp_sql(100)`, `
${assert(`fx.status(100) = 'confirmed_by_import' AND fx.marker(100, '${TA}') = 'null'`, 'k13: the marker of a confirmed submission was written back by the late stamp')}`),
      expectError: 'k13: the marker of a confirmed submission was written back by the late stamp' },
  ],
}
