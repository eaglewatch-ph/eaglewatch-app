// scripts/sql-arms/20270126100000-undo-keeps-newer-ledger.mjs
// replay-ok: Disposable SQL test fixture with synthetic rows, not a migration generator.
//
// The licence ledger after a transfer undo that keeps a still-covering leave, migration 20270126100000_undo_leave_transfer_keeps_newer.sql (issues #3116, #3124; plan R-6 / L4).
// The functional proof (status, store, replies, grants) is supabase/tests/licence_guard_request_override.test.sql section 14. This spec holds what ONE transaction cannot show:
// the trigger's ledger rules depend on the transaction that wrote the live row (rule 3, the operation finishing its own write, applies only inside the writing transaction).
//
// WORLD: the one of 20270106110000-dayoff-return-locked-recheck.mjs / 20270111100300-dayoff-return-bounded-locks.mjs (imported), plus the applied-order stamp (20270109100240), the request
// record (20270124100000), a detachment_merges stub (the newest guard trigger names it), the Deployment-edit gate stub. PAYLOAD: the REAL bodies: the licence foundation, the
// materializer of 20270117100900, the NEWEST licence_posting_guard (20270123100000: ledger rules 1-4) and, sliced from the migration under test, gm_movement_applied_after,
// gm_dayoff_restore_target, gm_transfer_undo_keeps_store and gm_revert_request_restoring_guard.
//
//   L4  guard at A on duty with a valid licence. Transfer T (A -> B) is materialized and COMMITTED, then a covering consecutive day-off C at B, COMMITTED. The Deployment editor undoes T
//       (the real wrapper, branch b: the guard keeps the day-off and goes back to A) in its own committed transaction: the guard is consecutive_day_off at A, C's live ledger row is
//       superseded (rule 4: the write is not the exact inverse of it and not its own transaction's), no live row and no grant row remain. With the licence expired and enforce on, the
//       return to duty at A is REFUSED (EWL01, nothing proven); with an override grant it is returned.
//   CONTROL  the same sequence in ONE transaction: rule 3 rewrites C's row in place, so a live row remains: the assertion "the undo must supersede C's live row" FAILS, which is why pgTAP
//       (one transaction) cannot show the ledger outcome.
import fs from 'node:fs'
import race from './20261108120000-gm-file-movement-race.mjs'
import { assert, slice } from './lib/kit.mjs'
import { licence, POSTINGS, RESTORE, ADMIN, D1, FAR } from './20270106110000-dayoff-return-locked-recheck.mjs'
import { armsWorld, TODAY, D2 } from './20270111100300-dayoff-return-bounded-locks.mjs'

const MIG = 'supabase/migrations/20270126100000_undo_leave_transfer_keeps_newer.sql'
const MIG_DEPLOY = 'supabase/migrations/20270117100900_materialize_deployment_gate.sql'
const MIG_SEQ = 'supabase/migrations/20270109100240_movement_apply_seq.sql'
const MIG_REC = 'supabase/migrations/20270124100000_newer_swap_keeps_status.sql'
const MIG_GUARD = 'supabase/migrations/20270123100000_merge_detachment_live_processes.sql'

const MAT_DEPLOY = slice(MIG_DEPLOY, 'CREATE OR REPLACE FUNCTION public.materialize_one_request(', '$function$;')
const STAMP = slice(MIG_SEQ, 'CREATE SEQUENCE IF NOT EXISTS public.guard_movement_apply_seq', 'FOR EACH ROW EXECUTE FUNCTION public.guard_movement_reports_stamp_applied_seq();')
const RECORD = slice(MIG_REC, 'CREATE TABLE IF NOT EXISTS public.guard_request_materialized_movements (', 'FOR EACH ROW EXECUTE FUNCTION public.guard_request_postings_record_movement();')
const NEW_GUARD = slice(MIG_GUARD, 'CREATE OR REPLACE FUNCTION public.licence_posting_guard()', '$$;')
const fn = (name, end = '$function$;') => slice(MIG, `CREATE OR REPLACE FUNCTION public.${name}(`, end)
const UNDER_TEST = [fn('gm_movement_applied_after'), fn('gm_dayoff_restore_target'), fn('gm_transfer_undo_keeps_store'), fn('gm_revert_request_restoring_guard', 'END$function$;')].join('\n')
if (!fs.readFileSync(MIG, 'utf8').includes('gm_transfer_undo_keeps_store')) throw new Error('migration under test not found')

const GRANT_COL = "ALTER TABLE public.licence_posting_grants ADD COLUMN IF NOT EXISTS relabel_from uuid;"   // the column 20270123100000 adds, read by the newest guard trigger
const payload = `${licence}\n${GRANT_COL}\n${POSTINGS}\n${RECORD}\n${STAMP}\n${MAT_DEPLOY}\n${NEW_GUARD}\n${RESTORE}\n${UNDER_TEST}`

const CLAIMS = JSON.stringify({ sub: ADMIN, role: 'authenticated' })
const world = `${armsWorld}
CREATE TABLE public.detachment_merges (src_id uuid, dst_id uuid, merge_txid bigint);
CREATE FUNCTION public.can_edit_admin_section(p_section text) RETURNS boolean LANGUAGE sql STABLE AS $$ SELECT coalesce(auth.uid() = '${ADMIN}'::uuid, false) $$;
-- a standalone return to duty at A as the editor (committed); EWL01 is caught so the refusal can be asserted
CREATE FUNCTION fx.try_return(p_g int, p_override boolean) RETURNS text LANGUAGE plpgsql AS $f$
BEGIN
  IF p_override THEN PERFORM public.licence_grant_override(fx.g(p_g), 'on_duty', '${D1}', 'sql-arms synthetic override', 'sql_arms'); END IF;
  UPDATE public.employees SET status = 'on_duty' WHERE id = fx.g(p_g);
  RETURN 'returned';
EXCEPTION WHEN SQLSTATE 'EWL01' THEN RETURN 'EWL01';
END $f$;
CREATE FUNCTION fx.live(p_g int) RETURNS int LANGUAGE plpgsql AS $f$
DECLARE v int; BEGIN SELECT count(*)::int INTO v FROM public.licence_applied_ops WHERE employee_id = fx.g(p_g) AND superseded_at IS NULL; RETURN v; END $f$;
CREATE FUNCTION fx.grants(p_g int) RETURNS int LANGUAGE plpgsql AS $f$
DECLARE v int; BEGIN SELECT count(*)::int INTO v FROM public.licence_posting_grants WHERE employee_id = fx.g(p_g); RETURN v; END $f$;`

// guard 1 at A (D1), on duty, valid licence. T = request 1: a transfer A -> B (D2), due today. C = request 2: a consecutive day-off at B covering today.
const setup = `${world}
SELECT fx.mk(1, 'on_duty');
UPDATE public.employees SET license_expiry_date = '${FAR}' WHERE id = fx.g(1);
SELECT fx.rq_mk(1, 1, 0);
UPDATE public.guard_requests SET request_type = 'transfer', admin_assigned_detachment_id = '${D2}', approved_at = now() WHERE id = fx.rq(1);
INSERT INTO public.guard_requests (id, request_type, subject_guard_id, detachment_id, start_date, end_date, reason, status, approved_by, approved_at, filing_supervisor_id)
VALUES (fx.rq(2), 'consecutive_day_off', fx.g(1), '${D2}', ${TODAY}, ${TODAY} + 1, 'ledger arm fixture', 'approved', '${ADMIN}', now(), '${ADMIN}');`

const UPD = '{"status":"cancelled","cancelled_at":"2026-01-01T00:00:00Z","cancelled_by":"' + ADMIN + '","cancelled_actor_role":"admin"}'
const AUD = '{"actor_id":"' + ADMIN + '","actor_role":"admin","reason":"arm"}'
const undoT = `format('SELECT public.gm_revert_request_restoring_guard(%L, ''approved'', %L::jsonb, %L::jsonb, %L, %L, true, false, NULL, p_expected_movement_id => (SELECT r.materialized_movement_id FROM public.guard_requests r WHERE r.id = %L))::text', fx.rq(1), '${UPD}', '${AUD}', fx.g(1), '${D1}', fx.rq(1))`
const as = (label, claims = null) => `SELECT fx.conn('${label}', ${claims === null ? 'NULL' : `'${claims}'`});`

// the steps, as the editor's session 'adm'
const matT = `SELECT fx.call('adm', fx.mat_sql(1));`
const matC = `SELECT fx.call('adm', fx.mat_sql(2));`
const afterMat = `${assert(`fx.status(1) = 'consecutive_day_off' AND fx.det(1) = '${D2}' AND fx.live(1) = 1`, 'L4 setup: T moved the guard to B, C put them on the day-off at B, and C owns the one live ledger row')}`
const undo = `CREATE TEMP TABLE undo AS SELECT fx.call('adm', ${undoT}) AS r;`
const undone = `${assert(`(SELECT r::jsonb FROM undo)->>'status' = 'restored' AND fx.status(1) = 'consecutive_day_off' AND fx.det(1) = '${D1}'`, 'L4: the undo must be restored: the guard keeps the consecutive day-off and goes back to A')}
${assert(`fx.live(1) = 0 AND fx.grants(1) = 0`, "L4: the undo must supersede the live ledger row of C (rule 4) and leave no live row and no grant row")}`
const expired = `UPDATE public.employees SET license_expiry_date = '2020-01-01' WHERE id = fx.g(1);
UPDATE public.licence_posting_settings SET mode = 'enforce';`
const returns = `CREATE TEMP TABLE ret1 AS SELECT fx.call('adm', 'SELECT fx.try_return(1, false)') AS r;
${assert(`(SELECT r FROM ret1) = 'EWL01' AND fx.status(1) = 'consecutive_day_off'`, 'L4: the return to duty at A with an expired licence must be refused (EWL01): nothing proves it')}
CREATE TEMP TABLE ret2 AS SELECT fx.call('adm', 'SELECT fx.try_return(1, true)') AS r;
${assert(`(SELECT r FROM ret2) = 'returned' AND fx.status(1) = 'on_duty' AND fx.det(1) = '${D1}'`, 'L4: with an override grant the return to duty at A must go through')}`

// separate committed transactions (each fx.call / fx.exec is its own autocommit statement of the session)
const checkL4 = `${as('adm', CLAIMS)}
${matT}
${matC}
${afterMat}
${undo}
${undone}
${expired}
${returns}`

// CONTROL: T, C and the undo in ONE transaction of the session
const checkControl = `${as('adm', CLAIMS)}
SELECT fx.exec('adm', 'BEGIN');
${matT}
${matC}
${undo}
SELECT fx.exec('adm', 'COMMIT');
${undone}`

export default {
  fixture: race.fixture,
  template: race.template,
  payload,
  arms: [
    { name: "L4. T and C committed, then the undo of T (branch b) in its own transaction: C's live ledger row is superseded, no live row, no grant; the return to duty at A is refused when expired and goes through with an override", setup, check: checkL4, expect: 'pass' },
    { name: "L4 control: the same sequence in ONE transaction leaves the row of C live (rule 3 rewrites it in place), so the superseded assertion fails (the arm bites)", setup, check: checkControl, expectError: 'must supersede' },
  ],
}
