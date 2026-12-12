// scripts/sql-arms/20270124120100-dayoff-release-evidence.mjs
// replay-ok: Disposable SQL test fixture with synthetic rows, not a migration generator.
//
// The released lender's evidence of the day-off return proof, migration 20270124120100_dayoff_release_evidence.sql (issue #3123). The pgTAP file supabase/tests/licence_guard_request_override.test.sql
// (section 14) proves the capture, the use-time checks and every denial inside ONE transaction. This spec holds what needs SEPARATE committed transactions: the nightly return after the release,
// and the chain's defer-then-return across two nights.
//
// WORLD and MIGRATION: those of 20270113100200-dayoff-return-mixed-chain.mjs (imported pieces) plus the objects of the migration under test (the table, the capture trigger, the dispatcher and the chain
// proof, sliced from the file). The controls run the migration WITHOUT the evidence objects (the pre-change bodies) or a mutated copy of the released branch.
//
//   N1   (T2) swap A, swap N borrowed from it, each in its own transaction; A is cancelled as the owner does the restore wrapper (status UPDATE, link cleared, movement deleted); the next night's run
//        in ENFORCE with an expired licence returns N: auto_returned, guard on duty, no hold, no notice.   CONTROL: the pre-change migration leaves N held (hold + notice).
//   N2a  (T5) consecutive C, swap B onto C's row, the release of C and the cron run all in ONE transaction: B waits a night (no return, no hold, no event, one same_txn retry row).
//        CONTROL: a released branch without the defer test returns B in that same transaction (a false ledger row).
//   N2b  the same fixture committed, then the next night: exactly one auto_returned and the retry row is gone.
//   N3   (P2-4) a transfer puts the guard on duty, then the T2 chain (swap A, swap N onto A's row), A is released, N is returned by the nightly run: the transfer's ORIGINAL ledger row is live again
//        (no ledger row was written at the release, so the return's rule 2 reactivates the row A had superseded).   CONTROL: the pre-change migration leaves N held and A's row live.
//   R    (P1-3) the release takes no lock: a restricted admin's status-only undo of A (approved -> pending) overlaps an UNCOMMITTED noted employee change (a movement apply), in both orders: neither waits for
//        the other, both commit, no 23505, exactly one live ledger row (the movement apply's), the evidence was captured but names a superseded row, so N's nightly return is held (hold + notice).
//        CONTROL: a capture function that locks the guard row (the lock inversion the design avoids) makes the undo / the movement apply wait.
//   F3   (known limit, fails closed) the same undo of A overlaps an UNCOMMITTED materialize_one_request(N): both commit, no 23505, no evidence for N (its posting was invisible to the capture), N's return is held.
//        CONTROL: the locking capture function.
//   B    (A6) the backout (the two reader bodies of 20270111100300 / 20270113100200 re-created verbatim, md5-guarded): a still-provable survivor is 'ok' before and held after; a second guard, with an intervening
//        employee operation, keeps its ledger rows exactly.   CONTROLS: a backout that does nothing leaves the survivor provable; a backout that also touches the ledger changes the second guard's rows.
import race from './20261108120000-gm-file-movement-race.mjs'
import { assert, slice } from './lib/kit.mjs'
import { ADMIN, D1, mutate } from './20270106110000-dayoff-return-locked-recheck.mjs'
import { NEW_BLOCK, assemble, armsWorld, TODAY, D2 } from './20270111100300-dayoff-return-bounded-locks.mjs'

const MIG_B = 'supabase/migrations/20270113100200_dayoff_return_mixed_type_chain.sql'
const MIG = 'supabase/migrations/20270124120100_dayoff_release_evidence.sql'
const MIG_K1 = 'supabase/migrations/20270111100300_dayoff_return_bounded_locks_later_movement.sql'
const K2_OLD = slice(MIG_B, 'CREATE OR REPLACE FUNCTION public.licence_dayoff_chain_proof(', '$function$;')
const K1_OLD = slice(MIG_K1, 'CREATE OR REPLACE FUNCTION public.licence_dayoff_return_grant(', '$function$;')
const REQ = slice(MIG_B, 'CREATE OR REPLACE FUNCTION public.licence_grant_reversal_request(', '$$;')
const EVIDENCE = slice(MIG, 'CREATE TABLE IF NOT EXISTS public.licence_dayoff_released_lenders', '-- 5. grants and comments')
const migration = assemble(`${NEW_BLOCK}\n${K2_OLD}\n${REQ}\n${EVIDENCE}`)
const migrationPre = assemble(`${NEW_BLOCK}\n${K2_OLD}\n${REQ}`)                        // control N1: the bodies before this change (no evidence table, no capture, the old dispatcher)
// control N2: the released branch (the SECOND defer test of the chain proof) always answers ok
const DEFER = "CASE WHEN l.applied_txid = txid_current() THEN 'defer' ELSE 'ok' END"
const at = EVIDENCE.lastIndexOf(DEFER)
if (at < 0 || EVIDENCE.indexOf(DEFER) === at) throw new Error('the released branch of the chain proof has no defer test of its own any more')
const migrationNoDefer = assemble(`${NEW_BLOCK}\n${K2_OLD}\n${REQ}\n${EVIDENCE.slice(0, at)}'ok'${EVIDENCE.slice(at + DEFER.length)}`)
// control R / F3: the capture function takes the guard row lock first (the request -> guard lock inversion of the discarded design): it must then wait for any session that holds the guard
const CAPTURE_HEAD = 'BEGIN\n  -- borrow (K1, the lender half)'
const migrationLocking = assemble(`${NEW_BLOCK}\n${K2_OLD}\n${REQ}\n${mutate(EVIDENCE, CAPTURE_HEAD, 'BEGIN\n  PERFORM 1 FROM public.employees e WHERE e.id = OLD.subject_guard_id FOR NO KEY UPDATE;\n  -- borrow (K1, the lender half)')}`)

const world = `${armsWorld}
CREATE OR REPLACE FUNCTION public.is_admin_tier() RETURNS boolean LANGUAGE sql STABLE AS $$ SELECT coalesce(auth.uid() = '${ADMIN}'::uuid, false) $$;
CREATE OR REPLACE FUNCTION public.is_active_user() RETURNS boolean LANGUAGE sql STABLE AS $$ SELECT auth.uid() IS NOT NULL $$;
-- the release helper runs the wrapper's DELETE as a session role (service_role, which bypasses RLS): this fixture world grants it only that
GRANT SELECT, DELETE ON public.guard_movement_reports TO service_role;
-- the stand-in of the restore wrapper's DELETE frame: the revoke function keeps the evidence of a delete run inside a PL/pgSQL function of THIS name (SECURITY INVOKER, as the wrapper is), by the call stack
CREATE FUNCTION public.gm_revert_request_restoring_guard(p_movement uuid) RETURNS text LANGUAGE plpgsql SECURITY INVOKER AS $f$
DECLARE v_n int;
BEGIN
  DELETE FROM public.guard_movement_reports WHERE id = p_movement;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  RETURN v_n::text;
END $f$;
GRANT EXECUTE ON FUNCTION public.gm_revert_request_restoring_guard(uuid) TO service_role;
-- a movement apply as gm_file_movement writes it, in ONE statement: the movement INSERT, the note, the employees UPDATE (a store change: the ledger's rule 1 supersedes the live row and writes a new one)
CREATE FUNCTION fx.moved(n int) RETURNS text LANGUAGE plpgsql AS $f$
BEGIN
  INSERT INTO public.guard_movement_reports (id, guard_id, detachment_id, movement_type, effective_date, expected_return, review_status, submitted_by, applied_to_status, notes)
  VALUES (fx.m(n, 1), fx.g(n), '${D2}', 'swap_day_off', ${TODAY} - 1, ${TODAY} - 1, 'acknowledged', '${ADMIN}', true, 'release evidence arm');
  PERFORM public.licence_note_applied_op_core(fx.m(n, 1), NULL, fx.g(n));
  UPDATE public.employees SET detachment_id = '${D2}' WHERE id = fx.g(n);
  RETURN 'moved';
END $f$;`
const guard = (g) => `SELECT fx.mk(${g}, 'on_duty'); UPDATE public.employees SET license_expiry_date = '2099-01-01' WHERE id = fx.g(${g});`
const rq = (n, g, off, type) => `INSERT INTO public.guard_requests (id, request_type, subject_guard_id, detachment_id, start_date, end_date, reason, status, approved_by, approved_at, filing_supervisor_id)
  VALUES (fx.rq(${n}), '${type}', fx.g(${g}), '${D1}', ${TODAY} + (${off}), ${TODAY} + (${off}), 'release evidence fixture', 'approved', '${ADMIN}', now(), '${ADMIN}');`
const SW = 'swap_day_off'
const CO = 'consecutive_day_off'
const expire = (g) => `UPDATE public.employees SET license_expiry_date = '2020-01-01' WHERE id = fx.g(${g});`
const enforce = `UPDATE public.licence_posting_settings SET mode = 'enforce';`
const as = (label) => `SELECT fx.conn('${label}', NULL);`
const mat = (label, n) => `SELECT fx.call('${label}', fx.mat_sql(${n}));`
// the release as the restore wrapper does it, on connection `label`: status out of approved, link cleared, movement deleted (the capture trigger fires on the first statement). The link is read on `label` itself:
// inside an open transaction there (N2a) the harness connection would see no link, and the DELETE would remove nothing; the arm asserts it removed exactly one movement. The wrapper runs all three statements in ONE
// transaction (the revoke trigger keeps the evidence of a movement deleted by the capturing transaction only), so outside an open transaction (inTx false) the helper opens one. The wrapper is SECURITY INVOKER: its
// DELETE runs as the editor's role inside its own PL/pgSQL frame, and only a delete run inside the frame of gm_revert_request_restoring_guard keeps the evidence (the revoke function reads its call stack, R4-B1: a
// direct DELETE by the same role revokes, see the pgTAP D16), so the helper runs the DELETE through a stand-in function of that name (world above) as service_role.
const release = (label, n, inTx = false) => `${inTx ? '' : `SELECT fx.exec('${label}', 'BEGIN');\n`}CREATE TEMP TABLE rel_${label}_${n} AS SELECT fx.call('${label}', format('SELECT materialized_movement_id::text FROM public.guard_requests WHERE id = %L', fx.rq(${n}))) AS id;
SELECT fx.call('${label}', format('UPDATE public.guard_requests SET status = ''cancelled'', cancelled_at = now() WHERE id = %L', fx.rq(${n})));
SELECT fx.call('${label}', format('UPDATE public.guard_requests SET materialized_movement_id = NULL WHERE id = %L', fx.rq(${n})));
SELECT fx.exec('${label}', 'SET ROLE service_role');
CREATE TEMP TABLE reldel_${label}_${n} AS SELECT fx.call('${label}', format('SELECT public.gm_revert_request_restoring_guard(%L)', (SELECT id FROM rel_${label}_${n}))) AS n;
SELECT fx.exec('${label}', 'RESET ROLE');
${assert(`(SELECT n FROM reldel_${label}_${n}) = '1'`, 'release: the DELETE of the lender movement must remove exactly one row (the link read on the releasing connection)')}${inTx ? '' : `\nSELECT fx.exec('${label}', 'COMMIT');`}`
const retries = (n) => `(SELECT count(*) FROM public.guard_request_cron_retries WHERE request_id = fx.rq(${n}) AND kind = 'return' AND reason = 'same_txn')`
const evidence = (n) => `(SELECT count(*) FROM public.licence_dayoff_released_lenders WHERE survivor_request_id = fx.rq(${n}))`

// ---- N1: borrow -------------------------------------------------------------------------------------------------------------------------------
const setupN1 = `${world}\n${guard(1)}\n${rq(1, 1, -1, SW)}\n${rq(2, 1, 0, SW)}`
const checkN1 = `${as('s')}
${mat('s', 1)}
${mat('s', 2)}
${expire(1)}
${enforce}
${release('s', 1)}
SELECT fx.call('s', 'SELECT fx.next_night()');
CREATE TEMP TABLE run1 AS SELECT fx.call('s', fx.cron_sql()) AS r;
${assert(`(SELECT r FROM run1) LIKE '%auto_returned:' || fx.rq(2) || '%' AND fx.status(1) = 'on_duty'`, 'N1: the newer swap must be auto_returned the night after its lender was cancelled, in enforce with an expired licence')}
${assert(`fx.holds(2) = 0 AND (SELECT r FROM run1) NOT LIKE '%blocked_licence_return%'`, 'N1: no return hold and no notice')}`

// ---- N2: chain --------------------------------------------------------------------------------------------------------------------------------
const setupN2 = `${world}\n${guard(1)}\n${rq(1, 1, -4, CO)}\n${rq(2, 1, -2, SW)}`
// a: materialize, expire, release and the cron in ONE transaction: the chain's live row belongs to this transaction
const checkN2a = `${as('s')}
SELECT fx.exec('s', 'BEGIN');
${mat('s', 1)}
${mat('s', 2)}
SELECT fx.call('s', $q$${expire(1)}$q$);
SELECT fx.call('s', $q$${enforce}$q$);
${release('s', 1, true)}
CREATE TEMP TABLE n1 AS SELECT fx.call('s', fx.cron_sql()) AS r;
SELECT fx.exec('s', 'COMMIT');
${assert(`${evidence(2)} = 1`, 'N2a: the release must have captured one evidence row for the swap')}
${assert(`(SELECT r FROM n1) NOT LIKE '%auto_returned%' AND (SELECT r FROM n1) NOT LIKE '%blocked_licence_return%' AND fx.status(1) <> 'on_duty' AND fx.holds(2) = 0 AND ${retries(2)} = 1`, 'N2a: night 1 must not return the guard (a chain written by this transaction), with no hold, no event and one same_txn retry row')}`
const checkN2b = `${checkN2a}
SELECT fx.call('s', 'SELECT fx.next_night()');
CREATE TEMP TABLE n2 AS SELECT fx.call('s', fx.cron_sql()) AS r;
${assert(`(SELECT r FROM n2) LIKE '%auto_returned:' || fx.rq(2)::text || '%' AND fx.status(1) = 'on_duty' AND fx.holds(2) = 0 AND (SELECT count(*) FROM public.guard_request_cron_retries WHERE request_id = fx.rq(2)) = 0`, 'N2b: night 2 must return him, exactly once, and the retry row is gone')}
${assert(`(SELECT count(*) FROM regexp_matches((SELECT r FROM n2), 'auto_returned', 'g')) = 1`, 'N2b: exactly one auto_returned')}`

// ---- N3: the transfer's original ledger row is live again after the release and the return ------------------------------------------------------
// guard 1 on sick leave; transfer T (rq 1) posts him on duty at D2; swap A (rq 2) and swap N (rq 3, onto A's row); the release of A writes no ledger row, so N's return spends A's row and rule 2 of the
// ledger trigger reactivates the row A had superseded: T's.
const setupN3 = `${world}
SELECT fx.mk(1, 'on_sick_leave'); UPDATE public.employees SET license_expiry_date = '2099-01-01' WHERE id = fx.g(1);
${rq(1, 1, -3, 'transfer')}
UPDATE public.guard_requests SET admin_assigned_detachment_id = '${D2}' WHERE id = fx.rq(1);
${rq(2, 1, -1, SW)}
${rq(3, 1, 0, SW)}`
const checkN3 = `${as('s')}
${mat('s', 1)}
CREATE TEMP TABLE t_op AS SELECT id FROM public.licence_applied_ops WHERE request_id = fx.rq(1);
${assert(`(SELECT count(*) FROM t_op) = 1 AND fx.status(1) = 'on_duty' AND fx.det(1) = '${D2}'`, 'N3 fixture: the transfer must have posted the guard on duty at D2 with one ledger row of its own')}
${mat('s', 2)}
${mat('s', 3)}
${expire(1)}
${enforce}
${release('s', 2)}
${assert(`(SELECT count(*) FROM public.licence_applied_ops WHERE employee_id = fx.g(1) AND superseded_at IS NULL AND request_id = fx.rq(2)) = 1 AND (SELECT superseded_at IS NOT NULL FROM public.licence_applied_ops WHERE id = (SELECT id FROM t_op))`, 'N3 fixture: A was released, the row of A is still the live one and the row of the transfer is superseded')}
SELECT fx.call('s', 'SELECT fx.next_night()');
CREATE TEMP TABLE run3 AS SELECT fx.call('s', fx.cron_sql()) AS r;
${assert(`(SELECT r FROM run3) LIKE '%auto_returned:' || fx.rq(3) || '%' AND fx.status(1) = 'on_duty' AND fx.holds(3) = 0`, 'N3: N must be auto_returned through the released lender (no hold)')}
${assert(`(SELECT count(*) FROM public.licence_applied_ops WHERE employee_id = fx.g(1) AND superseded_at IS NULL) = 1 AND (SELECT superseded_at IS NULL AND superseded_by IS NULL FROM public.licence_applied_ops WHERE id = (SELECT id FROM t_op))`, 'N3: the ORIGINAL ledger row of the transfer must be live again (the only live row), not a new one')}`

// ---- R / F3: the release takes no lock --------------------------------------------------------------------------------------------------------------
const undoA = `format('UPDATE public.guard_requests SET status = ''pending'', approved_at = NULL, approved_by = NULL WHERE id = %L', fx.rq(1))`
const liveOps = `(SELECT count(*) FROM public.licence_applied_ops WHERE employee_id = fx.g(1) AND superseded_at IS NULL)`
// afterwards: the guard falls due in enforce with an expired licence; N is held, not returned
const heldAfter = (tag) => `${expire(1)}
${enforce}
SELECT fx.call('s', 'SELECT fx.next_night()');
CREATE TEMP TABLE run_${tag} AS SELECT fx.call('s', fx.cron_sql()) AS r;
${assert(`(SELECT r FROM run_${tag}) NOT LIKE '%auto_returned%' AND (SELECT r FROM run_${tag}) LIKE '%blocked_licence_return:' || fx.rq(2) || '%' AND fx.status(1) = 'swap_day_off' AND fx.holds(2) = 1`, '${tag}: N must be held (a hold and the notice), never returned: the evidence is unusable')}`
const setupR = `${world}\n${guard(1)}\n${rq(1, 1, -1, SW)}\n${rq(2, 1, 0, SW)}`
// the holder commits AFTER the arm ran; whether the arm waited is judged from the 1.5 s poll taken while the holder was still open
const noWait = (tag, what) => assert(`NOT (SELECT busy FROM wait_${tag})`, `${tag}: ${what} must not wait for the other session (the release takes no lock)`)
const outcomes = (tag, steps) => assert(steps.map((st) => `${out(st)} = 'ok'`).join(' AND '), `${tag}: both sessions must commit with no error (no 23505, no deadlock)`)
const out = (step) => `(SELECT outcome FROM fx.out WHERE step = '${step}')`
const afterR = (tag) => `${assert(`${liveOps} = 1 AND (SELECT movement_id = fx.m(1, 1) AND request_id IS NULL FROM public.licence_applied_ops WHERE employee_id = fx.g(1) AND superseded_at IS NULL)`, '${tag}: exactly one live ledger row, the one of the movement apply')}
${assert(`(SELECT status FROM public.guard_requests WHERE id = fx.rq(1)) = 'pending' AND ${evidence(2)} = 1`, '${tag}: A was un-approved and the evidence was captured (it names the row the movement apply superseded)')}
${heldAfter(tag)}`
// R1: the movement apply is uncommitted when the undo runs
const checkR1 = `${as('s')}\n${as('h')}\n${as('u')}
${mat('s', 1)}
${mat('s', 2)}
SELECT fx.exec('h', 'BEGIN');
SELECT fx.call('h', 'SELECT fx.moved(1)');
SELECT fx.send('u', 'u', ${undoA});
CREATE TEMP TABLE wait_R1 AS SELECT fx.busy_for('u', 1500) AS busy;
SELECT fx.exec('h', 'COMMIT');
SELECT fx.finish('u', 'u');
${noWait('R1', 'the status-only undo')}
${outcomes('R1', ['u'])}
${afterR('R1')}`
// R2: the undo is uncommitted when the movement apply runs
const checkR2 = `${as('s')}\n${as('h')}\n${as('u')}
${mat('s', 1)}
${mat('s', 2)}
SELECT fx.exec('u', 'BEGIN');
SELECT fx.exec('u', ${undoA});
SELECT fx.send('h', 'h', 'SELECT fx.moved(1)');
CREATE TEMP TABLE wait_R2 AS SELECT fx.busy_for('h', 1500) AS busy;
SELECT fx.exec('u', 'COMMIT');
SELECT fx.finish('h', 'h');
${noWait('R2', 'the movement apply')}
${outcomes('R2', ['h'])}
${afterR('R2')}`
// F3: materialize_one_request(N) is uncommitted when the undo runs
const checkF3 = `${as('s')}\n${as('h')}\n${as('u')}
${mat('s', 1)}
SELECT fx.exec('h', 'BEGIN');
SELECT fx.call('h', fx.mat_sql(2));
SELECT fx.send('u', 'u', ${undoA});
CREATE TEMP TABLE wait_F3 AS SELECT fx.busy_for('u', 1500) AS busy;
SELECT fx.exec('h', 'COMMIT');
SELECT fx.finish('u', 'u');
${noWait('F3', 'the status-only undo')}
${outcomes('F3', ['u'])}
${assert(`fx.rq_link(2) IS NOT NULL AND (SELECT status FROM public.guard_requests WHERE id = fx.rq(1)) = 'pending' AND ${evidence(2)} = 0 AND ${liveOps} = 1 AND (SELECT request_id = fx.rq(1) FROM public.licence_applied_ops WHERE employee_id = fx.g(1) AND superseded_at IS NULL)`, 'F3: N materialized, A un-approved, no evidence for N (its posting was invisible to the capture) and the row of A is the one live row')}
${heldAfter('F3')}`

// ---- B: the backout --------------------------------------------------------------------------------------------------------------------------------------
const NEW_GRANT_MD5 = 'b2708f75b500e186bb6fd88a43a50340'
const NEW_CHAIN_MD5 = '653db2dac8e307c1dff4719bd0472562'
const OLD_GRANT_MD5 = '6f9f36311b1dbfccd3bd93083dc2c68c'
const OLD_CHAIN_MD5 = '701d3e4f0d376b2cdbf4cd4029ae5e5b'
const md5Is = (fn, md5) => `(SELECT md5(prosrc) FROM pg_proc WHERE pronamespace = 'public'::regnamespace AND proname = '${fn}') = '${md5}'`
// the reader rollback of the migration header's BACKOUT section: both readers asserted to be this file's bodies, the two old bodies re-created verbatim, both asserted by md5
const backout = (extra = '') => `BEGIN;
SET LOCAL lock_timeout = '5s';
DO $b$ BEGIN IF NOT (${md5Is('licence_dayoff_return_grant', NEW_GRANT_MD5)} AND ${md5Is('licence_dayoff_chain_proof', NEW_CHAIN_MD5)}) THEN RAISE EXCEPTION 'backout: a reader is not the body of the evidence migration'; END IF; END $b$;
${K1_OLD}
${K2_OLD}
DO $b$ BEGIN IF NOT (${md5Is('licence_dayoff_return_grant', OLD_GRANT_MD5)} AND ${md5Is('licence_dayoff_chain_proof', OLD_CHAIN_MD5)}) THEN RAISE EXCEPTION 'backout: a reader is not the old body after the rollback'; END IF; END $b$;
${extra}
COMMIT;`
const setupB = `${world}\n${guard(1)}\n${rq(1, 1, -1, SW)}\n${rq(2, 1, 0, SW)}\n${guard(2)}\n${rq(3, 2, -1, SW)}\n${rq(4, 2, 0, SW)}`
const dispatch = (n, g) => `format('SELECT public.licence_dayoff_return_grant(%L, %L, %L, ''nightly'', ''arm'', NULL)', fx.rq(${n}), fx.g(${g}), '${D1}')`
const ledger2 = `SELECT * FROM public.licence_applied_ops WHERE employee_id = fx.g(2)`
const checkB = (script) => `${as('s')}
${mat('s', 1)}
${mat('s', 2)}
${mat('s', 3)}
${mat('s', 4)}
${expire(1)}
${expire(2)}
${enforce}
${release('s', 1)}
${release('s', 3)}
-- guard 2: an employee operation after the release (a noted store change: its row is superseded, a new live row is written)
SELECT fx.call('s', 'SELECT fx.moved(2)');
${assert(`${evidence(2)} = 1 AND ${evidence(4)} = 1`, 'B fixture: both releases captured their evidence')}
SELECT fx.exec('s', 'BEGIN');
CREATE TEMP TABLE b_before AS SELECT fx.call('s', ${dispatch(2, 1)}) AS r;
SELECT fx.exec('s', 'ROLLBACK');
${assert(`(SELECT r FROM b_before) = 'ok'`, 'B: guard 1 must be provable through the evidence before the backout (the fixture is not a broken one)')}
CREATE TEMP TABLE led_before AS ${ledger2};
SELECT fx.exec('s', $bo$${script}$bo$);
SELECT fx.exec('s', 'BEGIN');
CREATE TEMP TABLE b_after AS SELECT fx.call('s', ${dispatch(2, 1)}) AS r;
SELECT fx.exec('s', 'ROLLBACK');
${assert(`(SELECT r FROM b_after) = 'unproven'`, 'B: guard 1 must be held after the backout (the evidence is no longer read)')}
${assert(`(SELECT count(*) FROM led_before) = (SELECT count(*) FROM public.licence_applied_ops WHERE employee_id = fx.g(2)) AND NOT EXISTS (SELECT * FROM led_before EXCEPT ${ledger2}) AND NOT EXISTS (${ledger2} EXCEPT SELECT * FROM led_before)`, 'B: the ledger rows of the second guard must be unchanged by the backout')}
SELECT fx.call('s', 'SELECT fx.next_night()');
CREATE TEMP TABLE run_b AS SELECT fx.call('s', fx.cron_sql()) AS r;
${assert(`(SELECT r FROM run_b) NOT LIKE '%auto_returned:' || fx.rq(2) || '%' AND (SELECT r FROM run_b) LIKE '%blocked_licence_return:' || fx.rq(2) || '%' AND fx.status(1) = 'swap_day_off'`, 'B: the next night must hold guard 1 (hold + notice) as before this change')}`

export default {
  fixture: race.fixture,
  template: race.template,
  payload: migration,
  arms: [
    { name: 'N1 borrow. the newer swap is returned by the nightly run after its lender was cancelled (status UPDATE, link cleared, movement deleted), in enforce with an expired licence',
      setup: setupN1, check: checkN1, expect: 'pass' },
    { name: 'N1 control: with the pre-change bodies the same return is held (the arm bites)',
      setup: setupN1, payload: migrationPre, check: checkN1, expectError: 'must be auto_returned' },
    { name: 'N2a chain, one transaction. materialize, release and cron in ONE transaction: night 1 defers (no return, no hold, no event, a same_txn retry row)',
      setup: setupN2, check: checkN2a, expect: 'pass' },
    { name: 'N2a control: a released branch without the defer test returns the chain in that same transaction (the arm bites)',
      setup: setupN2, payload: migrationNoDefer, check: checkN2a, expectError: 'night 1 must not return' },
    { name: 'N2b chain, next night. the same fixture is returned exactly once on night 2 and the retry row is gone',
      setup: setupN2, check: checkN2b, expect: 'pass' },
    { name: 'N3 the transfer\'s original ledger row is live again after the lender\'s release and the newer swap\'s nightly return (no ledger row written at the release)',
      setup: setupN3, check: checkN3, expect: 'pass' },
    { name: 'N3 control: with the pre-change bodies N is held and the transfer\'s row stays superseded (the arm bites)',
      setup: setupN3, payload: migrationPre, check: checkN3, expectError: 'must be auto_returned' },
    { name: 'R1 the status-only undo of A runs while an uncommitted movement apply holds the guard: it does not wait, both commit, one live ledger row, N held',
      setup: setupR, check: checkR1, expect: 'pass' },
    { name: 'R1 control: a capture that locks the guard row makes the undo wait for the movement apply (the arm bites)',
      setup: setupR, payload: migrationLocking, check: checkR1, expectError: 'must not wait' },
    { name: 'R2 the movement apply runs while an uncommitted status-only undo of A is open: it does not wait, both commit, one live ledger row, N held',
      setup: setupR, check: checkR2, expect: 'pass' },
    { name: 'R2 control: a capture that locks the guard row makes the movement apply wait for the undo (the arm bites)',
      setup: setupR, payload: migrationLocking, check: checkR2, expectError: 'must not wait' },
    { name: 'F3 known limit. the status-only undo of A runs while materialize_one_request(N) is uncommitted: both commit, no evidence for N, N held (fails closed)',
      setup: setupR, check: checkF3, expect: 'pass' },
    { name: 'F3 control: a capture that locks the guard row makes the undo wait for the materialization (the arm bites)',
      setup: setupR, payload: migrationLocking, check: checkF3, expectError: 'must not wait' },
    { name: 'B backout. guard 1 is ok before the reader rollback and held after; guard 2 (an intervening employee operation) keeps its ledger rows',
      setup: setupB, check: checkB(backout()), expect: 'pass' },
    { name: 'B control 1: a backout that does nothing leaves guard 1 provable (the arm bites)',
      setup: setupB, check: checkB('DO $x$ BEGIN NULL; END $x$;'), expectError: 'must be held after the backout' },
    { name: 'B control 2: a backout that also touches the ledger changes the second guard\'s rows (the arm bites)',
      setup: setupB, check: checkB(backout("UPDATE public.licence_applied_ops SET superseded_at = now() WHERE employee_id = fx.g(2) AND superseded_at IS NULL;")), expectError: 'second guard' },
  ],
}
