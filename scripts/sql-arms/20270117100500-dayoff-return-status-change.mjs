// scripts/sql-arms/20270117100500-dayoff-return-status-change.mjs
// replay-ok: Disposable SQL test fixture with synthetic rows, not a migration generator.
//
// The owner-only status-change record and K3, migration 20270117100500_dayoff_return_status_change_record.sql (issue #2648, case 2 and 3c). The pgTAP file
// supabase/tests/licence_guard_request_override.test.sql (section 10) proves the stamp matrix, the privileges, the catalog sets and every K3 predicate that ONE transaction can
// show. This spec holds what needs SEPARATE committed transactions: a movement witnessed in an EARLIER transaction, the tombstones (cancel / rekey and back), the unnoted
// writers (editor, system, the restricted admin, a non-on_duty prior), the real undo / cancel, and the rollback script.
//
// WORLD and PAYLOAD: those of 20270111100300-dayoff-return-bounded-locks.mjs and 20270113100200-dayoff-return-mixed-chain.mjs (imported / sliced) plus the record block of the
// migration under test (sliced). The world has no gm_file_movement: "filed by the editor" is its write order by hand in ONE transaction (movement INSERT, the wrapper's note,
// the employees UPDATE); the pgTAP file runs the real function. The bulk undo function is not in the world either: its V3 shape (an editor restoring a day-off from on_duty at the
// same store) is an unnoted editor write, arm C. Every transaction is its own dblink call; each arm has the control that must FAIL.
//
//   K  a movement filed in ONE transaction by the editor, then B, in enforce with an expired licence: returned, no hold.   CONTROL: the PR-A stub of K3 -> held.
//   W  the note names a movement applied in an EARLIER transaction: the source is 'unverified', B held.   CONTROL: without the witness txid term it is returned.
//   E  the real undo (gm_revert_request_restoring_guard) of a 3c B PAUSED after its restore (the record row written, the guard row locked), a barrier before its DELETE of the movement: S2 edits the
//      source movement (E1) or the undo's own movement (E2): no 40P01; in E1 S2 does not wait on S1; in E2 S1's DELETE waits on S2 only and both commit.   CONTROL: an invalidator that DELETEs the
//      guard's record (the Rev 3 shape) makes S2 wait on S1 (E1) and a deadlock_detected (E2).
//   T  the source movement cancelled and flipped back / rekeyed away and back (each its own committed transaction): held.   CONTROL: without the tombstone term it is returned.
//   C  unnoted writes: the editor and the system return B; the restricted admin and an editor restoring from another off-duty status stay held.   CONTROL: the K3 stub holds all.
//   U  the real gm_revert undo and cancel of a movement-sourced and of an unnoted B: restored.   CONTROL: the stub answers licence_unprovable.
//   R  the rollback script: the three tables drop (the sequence goes with them), B is held with hold + notice, the run has no error.
import race from './20261108120000-gm-file-movement-race.mjs'
import { assert, slice } from './lib/kit.mjs'
import { ADMIN, D1, mutate } from './20270106110000-dayoff-return-locked-recheck.mjs'
import { NEW_BLOCK, assemble, armsWorld, TODAY, D2 } from './20270111100300-dayoff-return-bounded-locks.mjs'

const MIG = 'supabase/migrations/20270117100500_dayoff_return_status_change_record.sql'
const MIG_B = 'supabase/migrations/20270113100200_dayoff_return_mixed_type_chain.sql'
const K2 = slice(MIG_B, 'CREATE OR REPLACE FUNCTION public.licence_dayoff_chain_proof(', '$function$;')
const REQ = slice(MIG_B, 'CREATE OR REPLACE FUNCTION public.licence_grant_reversal_request(', '$$;')
const C_BLOCK = slice(MIG, 'CREATE SEQUENCE IF NOT EXISTS public.licence_status_change_seq', '-- 6. grants and comments')
const base = `${NEW_BLOCK}\n${K2}\n${REQ}`
const payload = assemble(`${base}\n${C_BLOCK}`)
const payloadStub = assemble(base)                                              // controls: K3 is the PR-A stub (false)
const payloadNoWitness = assemble(`${base}\n${mutate(C_BLOCK, 'w.movement_type = NEW.status AND w.applied_txid = txid_current() AND NOT w.ineligible) THEN', 'w.movement_type = NEW.status AND NOT w.ineligible) THEN')}`)
const payloadNoTomb = assemble(`${base}\n${mutate(C_BLOCK, 't.tomb_seq > c.change_id', 'false')}`)

const TOMB_INS = "  INSERT INTO public.licence_status_source_tombstones (movement_id, tomb_seq) VALUES (OLD.id, nextval('public.licence_status_change_seq'))"
const payloadRecDel = assemble(`${base}\n${mutate(C_BLOCK, TOMB_INS, '  DELETE FROM public.licence_status_changes WHERE employee_id = OLD.guard_id;\n' + TOMB_INS)}`)   // control E: the Rev 3 record-deleting invalidator

const A2 = 'a8a8a8a8-0000-4000-8000-0000000000a2'
const CLAIMS = JSON.stringify({ sub: ADMIN, role: 'authenticated' })
const CLAIMS_A2 = JSON.stringify({ sub: A2, role: 'authenticated' })
const world = `${armsWorld}
CREATE OR REPLACE FUNCTION public.is_admin_tier() RETURNS boolean LANGUAGE sql STABLE AS $$ SELECT coalesce(auth.uid() IN ('${ADMIN}'::uuid, '${A2}'::uuid), false) $$;
CREATE OR REPLACE FUNCTION public.is_active_user() RETURNS boolean LANGUAGE sql STABLE AS $$ SELECT auth.uid() IS NOT NULL $$;
INSERT INTO public.profiles (id, status, roles, admin_classifications) VALUES ('${A2}', 'active', ARRAY['admin'], ARRAY['hr']);
INSERT INTO public.admin_section_restrictions (classification, section_key, restricted_action) VALUES ('hr', 'deployment', 'write');`
const SW = 'swap_day_off'
const guard = (g, st = 'on_duty') => `SELECT fx.mk(${g}, '${st}'); UPDATE public.employees SET license_expiry_date = '2099-01-01' WHERE id = fx.g(${g});`
const rq = (n, g, off, type = SW) => `INSERT INTO public.guard_requests (id, request_type, subject_guard_id, detachment_id, start_date, end_date, reason, status, approved_by, approved_at, filing_supervisor_id)
  VALUES (fx.rq(${n}), '${type}', fx.g(${g}), '${D1}', ${TODAY} + (${off}), ${TODAY} + (${off}), 'status record fixture', 'approved', '${ADMIN}', now(), '${ADMIN}');`
const expire = (g) => `UPDATE public.employees SET license_expiry_date = '2020-01-01' WHERE id = fx.g(${g});`
const enforce = `UPDATE public.licence_posting_settings SET mode = 'enforce';`
const as = (label, claims = null) => `SELECT fx.conn('${label}', ${claims === null ? 'NULL' : `'${claims}'`});`
const mat = (n) => `SELECT fx.call('s', fx.mat_sql(${n}));`
const MVINS = (g, k = 1) => `INSERT INTO public.guard_movement_reports (id, guard_id, detachment_id, movement_type, effective_date, expected_return, review_status, submitted_by, applied_to_status, notes)
  VALUES (fx.m(${g}, ${k}), fx.g(${g}), '${D1}', '${SW}', ${TODAY} - 4, ${TODAY} - 4, 'acknowledged', '${ADMIN}', true, 'status record arm')`
const NOTE = (g, k = 1) => `SELECT public.licence_note_applied_op(fx.m(${g}, ${k}), NULL, fx.g(${g}))`
const SETSW = (g) => `UPDATE public.employees SET status = '${SW}' WHERE id = fx.g(${g})`
// gm_file_movement's write order in ONE transaction (movement INSERT, the note, the employees UPDATE), as the signed-in editor
const filed = (g) => `SELECT fx.exec('adm', $x$${MVINS(g)}; ${NOTE(g)}; ${SETSW(g)}$x$);`
// the same write with the movement applied in an EARLIER transaction (the witness txid differs)
const filedEarlier = (g) => `SELECT fx.exec('adm', $x$${MVINS(g)}$x$);\nSELECT fx.exec('adm', $x$${NOTE(g)}; ${SETSW(g)}$x$);`
const direct = (label, g) => `SELECT fx.exec('${label}', $x$${SETSW(g)}$x$);
DO $d$ BEGIN IF to_regclass('public.licence_status_changes') IS NOT NULL THEN UPDATE public.licence_status_changes SET changed_on = ${TODAY} - 4 WHERE employee_id = fx.g(${g}); END IF; END $d$;`
const run = (tag) => `CREATE TEMP TABLE ${tag} AS SELECT fx.call('s', fx.cron_sql()) AS r;`
const returned = (tag, n, g, why) => assert(`(SELECT r FROM ${tag}) LIKE '%auto_returned:' || fx.rq(${n})::text || '%' AND fx.status(${g}) = 'on_duty' AND fx.holds(${n}) = 0`, `${why}: B must be returned (no hold)`)
const held = (tag, n, g, why) => assert(`fx.status(${g}) = '${SW}' AND fx.holds(${n}) = 1 AND (SELECT r FROM ${tag}) LIKE '%blocked_licence_return:' || fx.rq(${n})::text || '%'`, `${why}: B must be held (hold + notice)`)
const upd = { pending: '{"status":"pending","approved_at":null,"approved_by":null}', cancelled: `{"status":"cancelled","cancelled_at":"2026-01-01T00:00:00Z","cancelled_by":"${ADMIN}","cancelled_actor_role":"admin"}` }
const audit = `{"actor_id":"${ADMIN}","actor_role":"admin","reason":"arm"}`
const revert = (tag, n, g, to) => `CREATE TEMP TABLE t_${tag} AS SELECT fx.call('adm', format('SELECT public.gm_revert_request_restoring_guard(%L, ''approved'', %L::jsonb, %L::jsonb, %L, %L, true, false)::text', fx.rq(${n}), '${upd[to]}', '${audit}', fx.g(${g}), '${D1}')) AS r;`
const restored = (tag, n, g, to, why) => assert(`(SELECT r::jsonb FROM t_${tag})->>'status' = 'restored' AND fx.status(${g}) = 'on_duty' AND (SELECT status FROM public.guard_requests WHERE id = fx.rq(${n})) = '${to}'
  AND fx.rq_link(${n}) IS NULL AND NOT EXISTS (SELECT 1 FROM public.guard_request_postings WHERE request_id = fx.rq(${n}))`, `${why}: the revert must be restored (movement deleted, posting gone, guard on duty)`)
const record = (g) => `(SELECT source_kind FROM public.licence_status_changes WHERE employee_id = fx.g(${g}))`

// ---- K: a movement filed in ONE transaction -------------------------------------------------------------------------------------------------------
const setupK = `${world}\n${guard(1)}\n${rq(1, 1, -1)}`
const recordK = assert(`${record(1)} = 'movement'`, 'K: the record must name the witnessed movement as the source')
const checkK = `${as('s')}\n${as('adm', CLAIMS)}
${filed(1)}
${mat(1)}
${expire(1)}\n${enforce}
${recordK}
${run('k1')}
${returned('k1', 1, 1, 'K')}`

// ---- W: the note names a movement applied in an EARLIER transaction -----------------------------------------------------------------------------------
const checkW = `${as('s')}\n${as('adm', CLAIMS)}
${filedEarlier(1)}
${mat(1)}
${expire(1)}\n${enforce}
${assert(`${record(1)} = 'unverified'`, 'W: a note naming a movement applied in an earlier transaction must be recorded as unverified')}
${run('w1')}
${held('w1', 1, 1, 'W')}`

// ---- T: the source withdrawn / rekeyed and edited back, each in its own committed transaction ---------------------------------------------------------
const setupT = `${world}\n${guard(1)}\n${rq(1, 1, -1)}\n${guard(2)}\n${rq(2, 2, -1)}`
const checkT = `${as('s')}\n${as('adm', CLAIMS)}
${filed(1)}\n${filed(2)}
${mat(1)}\n${mat(2)}
SELECT fx.exec('s', format('UPDATE public.guard_movement_reports SET review_status = %L WHERE id = %L', 'cancelled', fx.m(1, 1)));
SELECT fx.exec('s', format('UPDATE public.guard_movement_reports SET review_status = %L WHERE id = %L', 'acknowledged', fx.m(1, 1)));
SELECT fx.exec('s', format('UPDATE public.guard_movement_reports SET id = %L WHERE id = %L', 'f1f1f1f1-0000-4000-8000-0000000004ff', fx.m(2, 1)));
SELECT fx.exec('s', format('UPDATE public.guard_movement_reports SET id = %L WHERE id = %L', fx.m(2, 1), 'f1f1f1f1-0000-4000-8000-0000000004ff'));
${expire(1)}\n${expire(2)}\n${enforce}
${run('t1')}
${held('t1', 1, 1, 'T cancel and flip back')}
${held('t1', 2, 2, 'T rekey away and back')}`

// ---- C: unnoted writers ------------------------------------------------------------------------------------------------------------------------------
const setupC = `${world}\n${guard(1)}\n${rq(1, 1, -1)}\n${guard(2)}\n${rq(2, 2, -1)}\n${guard(3, 'on_sick_leave')}\n${rq(3, 3, -1)}\n${guard(4)}\n${rq(4, 4, -1)}`
const checkC = `${as('s')}\n${as('adm', CLAIMS)}\n${as('a2', CLAIMS_A2)}
${direct('adm', 1)}\n${direct('a2', 2)}\n${direct('adm', 3)}\n${direct('s', 4)}
${mat(1)}\n${mat(2)}\n${mat(3)}\n${mat(4)}
${[1, 2, 3, 4].map(expire).join('\n')}\n${enforce}
${run('c1')}
${returned('c1', 1, 1, 'C the editor, from on_duty (the bulk-undo shape)')}
${returned('c1', 4, 4, 'C the system (no claims)')}
${held('c1', 2, 2, 'C the restricted admin (C1)')}
${held('c1', 3, 3, 'C an editor restoring a day-off from another off-duty status (prior not on_duty)')}`

// ---- U: the real undo and cancel ---------------------------------------------------------------------------------------------------------------------
const setupU = `${world}\n${guard(1)}\n${rq(1, 1, -1)}\n${guard(2)}\n${rq(2, 2, -1)}`
const checkU = `${as('s')}\n${as('adm', CLAIMS)}
${filed(1)}\n${direct('adm', 2)}
${mat(1)}\n${mat(2)}
${expire(1)}\n${expire(2)}\n${enforce}
${revert('u1', 1, 1, 'pending')}
${revert('u2', 2, 2, 'cancelled')}
${restored('u1', 1, 1, 'pending', 'U1 undo of a movement-sourced B')}
${restored('u2', 2, 2, 'cancelled', 'U2 cancel of an unnoted B')}`


// ---- E: the real undo parked after its restore, against an edit of the source movement or of the undo's own movement ------------------------------------
const BARRIER = 8115010010
const setupE = `${world}\n${guard(1)}\n${rq(1, 1, -1)}`
// the barrier: the undo's DELETE of the movement (a statement trigger fires before the scan, so before any row lock) waits on an advisory lock the holder owns
const barrierE = `CREATE FUNCTION fx.undo_barrier() RETURNS trigger LANGUAGE plpgsql SET lock_timeout = '30s' AS $f$
BEGIN PERFORM pg_advisory_xact_lock(${BARRIER}); RETURN NULL; END $f$;
CREATE TRIGGER zz_undo_barrier BEFORE DELETE ON public.guard_movement_reports FOR EACH STATEMENT EXECUTE FUNCTION fx.undo_barrier();
CREATE FUNCTION fx.row_held(p_sql text) RETURNS boolean LANGUAGE plpgsql AS $f$
BEGIN EXECUTE p_sql; RETURN false; EXCEPTION WHEN lock_not_available THEN RETURN true; END $f$;`
const undoSql = `format('SELECT public.gm_revert_request_restoring_guard(%L, ''approved'', %L::jsonb, %L::jsonb, %L, %L, true, false)::text', fx.rq(1), '${upd.pending}', '${audit}', fx.g(1), '${D1}')`
const edit = (id) => `format('UPDATE public.guard_movement_reports SET effective_date = effective_date - 1 WHERE id = %L', ${id})`
const parked = `${as('s')}\n${as('holder')}\n${as('adm', CLAIMS)}\n${as('s2')}
${filed(1)}
${mat(1)}
${expire(1)}\n${enforce}
${barrierE}
SELECT fx.exec('holder', 'BEGIN');
SELECT fx.call('holder', 'SELECT pg_advisory_xact_lock(${BARRIER})::text');
SELECT fx.send('adm', 'undo', ${undoSql});
SELECT fx.wait_blocked('adm', 'holder');
${assert(`fx.waits_on_advisory('adm')`, 'race did not happen: the undo is not parked on the barrier')}
${assert(`fx.row_held('SELECT 1 FROM public.employees WHERE id = ' || quote_literal(fx.g(1)) || ' FOR NO KEY UPDATE NOWAIT') AND fx.row_held('SELECT 1 FROM public.licence_status_changes WHERE employee_id = ' || quote_literal(fx.g(1)) || ' FOR NO KEY UPDATE NOWAIT')`, 'race did not happen: the parked undo does not hold the guard row and its record row (the restore has not been written)')}`
const out = (step) => `(SELECT outcome FROM fx.out WHERE step = '${step}')`
const detail = (step) => `coalesce((SELECT detail FROM fx.out WHERE step = '${step}'), '{}')`
const undone = `${assert(`NOT EXISTS (SELECT 1 FROM fx.out WHERE outcome = '40P01')`, 'E: no session may be chosen as the deadlock victim (40P01)')}
${assert(`${out('undo')} = 'ok' AND ${detail('undo')}::jsonb->>'status' = 'restored' AND fx.status(1) = 'on_duty' AND NOT EXISTS (SELECT 1 FROM public.guard_request_postings WHERE request_id = fx.rq(1)) AND (SELECT status FROM public.guard_requests WHERE id = fx.rq(1)) = 'pending'`, 'E: the undo must finish restored, with the posting gone')}`
// E1: S2 edits the SOURCE movement M while the undo is parked: no wait on S1 (it commits at once)
const checkE1 = `${parked}
SELECT fx.send('s2', 'edit', ${edit('fx.m(1, 1)')});
${assert(`NOT fx.busy_for('s2', 1200)`, 'E1: the edit of the source movement must not wait on the parked undo')}
SELECT fx.finish('s2', 'edit');
SELECT fx.exec('holder', 'COMMIT');
SELECT fx.finish('adm', 'undo');
${assert(`${out('edit')} = 'ok' AND EXISTS (SELECT 1 FROM public.licence_status_source_tombstones WHERE movement_id = fx.m(1, 1))`, 'E1: the edit commits and tombstones the source movement')}
${undone}`
// E2: S2 edits the undo's OWN movement in an open transaction: the undo's DELETE waits on S2 only, and both commit
const checkE2 = `${parked}
CREATE TABLE fx.e2_movement AS SELECT fx.rq_link(1) AS id;   -- saved while the undo is parked before its DELETE: the DELETE clears the request link, so fx.rq_link(1) would then be NULL
SELECT fx.exec('s2', 'BEGIN');
SELECT fx.send('s2', 'edit', ${edit('fx.rq_link(1)')});
SELECT pg_sleep(0.7);
SELECT fx.exec('holder', 'COMMIT');
SELECT pg_sleep(1.8);
SELECT fx.finish('s2', 'edit');
SELECT fx.finish('adm', 'undo') WHERE dblink_is_busy('adm') = 0;
${assert(`NOT EXISTS (SELECT 1 FROM fx.out WHERE outcome = '40P01')`, 'E2: no session may be chosen as the deadlock victim (40P01)')}
SELECT fx.wait_blocked('adm', 's2');
${assert(`fx.waits_on_row('adm', 'public.guard_movement_reports') AND (SELECT array_agg(DISTINCT h.application_name) FROM pg_stat_activity w JOIN pg_stat_activity h ON h.pid = ANY (pg_blocking_pids(w.pid)) WHERE w.application_name = 'gfm_adm') = ARRAY['gfm_s2']`, 'E2: the DELETE of the undo must wait on the editing session only')}
SELECT fx.exec('s2', 'COMMIT');
SELECT fx.finish('adm', 'undo');
${assert(`${out('edit')} = 'ok' AND (SELECT id FROM fx.e2_movement) IS NOT NULL AND NOT EXISTS (SELECT 1 FROM public.guard_movement_reports WHERE id = (SELECT id FROM fx.e2_movement))`, 'E2: both commit and the edited movement is gone')}
${undone}`

// ---- R: the rollback script --------------------------------------------------------------------------------------------------------------------------
const STUB = `CREATE OR REPLACE FUNCTION public.licence_dayoff_record_proof(p_request_id uuid, p_employee_id uuid, p_new_det uuid, p_undo boolean) RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER
  SET search_path TO 'public', 'pg_catalog', 'pg_temp' AS $function$ SELECT false; $function$;`
const ROLLBACK = `${STUB}
DROP TRIGGER guard_request_postings_pin_status_change ON public.guard_request_postings;
DROP FUNCTION public.guard_request_postings_pin_status_change();
ALTER TABLE public.guard_request_postings DROP COLUMN status_change_id;
DROP TRIGGER licence_status_source_tombstone_upd ON public.guard_movement_reports; DROP TRIGGER licence_status_source_tombstone_del ON public.guard_movement_reports;
DROP TRIGGER licence_movement_apply_witness_ins ON public.guard_movement_reports; DROP TRIGGER licence_movement_apply_witness_upd ON public.guard_movement_reports;
DROP TRIGGER licence_status_change_mark ON public.employees;
DROP FUNCTION public.licence_status_source_tombstone(); DROP FUNCTION public.licence_movement_apply_witness_mark(); DROP FUNCTION public.licence_status_change_mark();
DROP TABLE public.licence_status_changes, public.licence_movement_apply_witness, public.licence_status_source_tombstones`
const checkR = `${as('s')}\n${as('adm', CLAIMS)}
${filed(1)}
${mat(1)}
${expire(1)}\n${enforce}
SELECT fx.exec('s', $x$${ROLLBACK}$x$);
${assert(`to_regclass('public.licence_status_change_seq') IS NULL AND to_regclass('public.licence_status_changes') IS NULL`, 'R: the sequence and the three tables must be gone after the rollback script (no DROP SEQUENCE)')}
${run('r1')}
${held('r1', 1, 1, 'R after the rollback')}`

export default {
  fixture: race.fixture,
  template: race.template,
  payload,
  arms: [
    { name: 'K. a movement filed in one transaction by the editor (witnessed), then B: returned in enforce with an expired licence, no hold', setup: setupK, check: checkK, expect: 'pass' },
    { name: 'K control: with the PR-A stub of K3 the same case is held (the arm bites)', setup: setupK, payload: payloadStub, check: checkK.replace(recordK, ''), expectError: 'B must be returned' },
    { name: 'W. a note naming a movement applied in an earlier transaction is unverified: B held', setup: setupK, check: checkW, expect: 'pass' },
    { name: 'W control: without the witness transaction-id term the same note is trusted and B is returned (the arm bites)', setup: setupK, payload: payloadNoWitness, check: checkW, expectError: 'unverified' },
    { name: 'T. the source movement cancelled and flipped back, or rekeyed away and back, stays held', setup: setupT, check: checkT, expect: 'pass' },
    { name: 'T control: without the tombstone term the same edits are forgiven and B is returned (the arm bites)', setup: setupT, payload: payloadNoTomb, check: checkT, expectError: 'must be held' },
    { name: 'C. unnoted writes: the editor and the system return B; the restricted admin and a restore from another off-duty status stay held', setup: setupC, check: checkC, expect: 'pass' },
    { name: 'C control: with the K3 stub the editor\'s unnoted write is held too (the arm bites)', setup: setupC, payload: payloadStub, check: checkC, expectError: 'must be returned' },
    { name: 'U. the real undo of a movement-sourced B and cancel of an unnoted B are restored', setup: setupU, check: checkU, expect: 'pass' },
    { name: 'U control: with the K3 stub the real revert answers licence_unprovable (the arm bites)', setup: setupU, payload: payloadStub, check: checkU, expectError: 'must be restored' },
    { name: 'E1. the real undo parked after its restore: an edit of the source movement does not wait on it and no deadlock follows', setup: setupE, check: checkE1, expect: 'pass' },
    { name: 'E1 control: with a record-deleting invalidator (Rev 3) the edit waits on the parked undo (the arm bites)', setup: setupE, payload: payloadRecDel, check: checkE1, expectError: 'must not wait on the parked undo' },
    { name: 'E2. the real undo parked after its restore: an edit of its own movement makes the DELETE wait on that session only; both commit, no 40P01', setup: setupE, check: checkE2, expect: 'pass' },
    { name: 'E2 control: with a record-deleting invalidator (Rev 3) the same schedule deadlocks (the arm bites)', setup: setupE, payload: payloadRecDel, check: checkE2, expectError: 'deadlock victim' },
    { name: 'R. the rollback script drops the tables and the sequence goes with them; B is held with hold + notice and the run has no error', setup: setupK, check: checkR, expect: 'pass' },
  ],
}
