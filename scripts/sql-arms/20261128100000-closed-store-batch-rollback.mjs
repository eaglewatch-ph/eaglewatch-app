// scripts/sql-arms/20261128100000-closed-store-batch-rollback.mjs
// replay-ok: Disposable SQL test fixture with synthetic rows, not a migration generator.
//
// Rehearsal of the ROLLBACK of PR 3b-1, SQL part A (#1778, migration 20261128100000_closed_store_batch_paths.sql; plan
// docs/superpowers/plans/2026-11-11-revert-closed-store-guard.md, Rev 4 addendum, "P1-3 (rollback)"). The world is the one of
// 20261111210000-closed-store-rollback.mjs (the pre-3a world; imported, not retyped), on which this file first applies the 3a migration (the
// helper, gm_revert_request_restoring_guard 5b) and 4b E's two bulk bodies (20261118120400 changes (a) and (c), sliced from the migration file),
// and records a BASELINE of every function 3b-1 touches or promises not to touch: md5(pg_get_functiondef), proconfig, proacl, prosecdef and the
// comment of bulk_apply_guard_movement, bulk_undo_guard_movement, gm_revert_request_restoring_guard (replaced), cron_return_due_borrowed,
// gm_return_borrowed, _reseed_employees_run and gm_closed_store_conflict (untouched: they must never change, and where the world lacks one the
// baseline proves it stays absent).
//
//   1. PASS arm: apply the 3b-1 migration, then the rollback statements exactly as its header gives them, in the header's order: (a) the 3a body of
//      gm_revert_request_restoring_guard with its ACL and comment, (b) 4b E's bulk_undo_guard_movement body, then DROP bulk_undo_guard_movement_rows,
//      (c) 4b E's bulk_apply_guard_movement body. The check asserts that the rows function is gone, that every replaced function equals its baseline
//      (definition, settings, ACL, SECURITY mode, comment) and that the untouched ones never changed.
//   2. CONTROL, a skipped step is caught: leaving bulk_apply_guard_movement on the 3b-1 body fails the baseline comparison.
//   3. CONTROL, the new function is dropped last: a rollback that forgets DROP FUNCTION bulk_undo_guard_movement_rows fails the "nothing 3b-1 added is left" check.
//   4. PASS arm, the migration alone: it replaces the three functions, adds the rows function, and leaves gm_closed_store_conflict and
//      gm_return_borrowed byte for byte (definition and ACL) as they were.
//
// RLS is not modelled (the session is the table owner): the rollback is about definitions, settings and grants; behaviour is the pgTAP files'.
import fs from 'node:fs'
import rollback3a from './20261111210000-closed-store-rollback.mjs'
import race from './20261108120000-gm-file-movement-race.mjs'
import { slice } from './lib/kit.mjs'

const MIG = 'supabase/migrations/20261128100000_closed_store_batch_paths.sql'
const MIG_3A = 'supabase/migrations/20261111210000_gm_closed_store_conflict.sql'
const MIG_E = 'supabase/migrations/20261118120400_bulk_undo_lock_order_relief_rls.sql'
const mig = fs.readFileSync(MIG, 'utf8')
const mig3a = fs.readFileSync(MIG_3A, 'utf8')

// the rollback statements as the header names them
const R_REVERT = slice(MIG_3A, 'CREATE OR REPLACE FUNCTION public.gm_revert_request_restoring_guard(', 'GRANT EXECUTE ON FUNCTION public.gm_revert_request_restoring_guard')
const R_UNDO = slice(MIG_E, 'CREATE OR REPLACE FUNCTION public.bulk_undo_guard_movement(', 'GRANT EXECUTE ON FUNCTION public.bulk_undo_guard_movement')
const R_APPLY = slice(MIG_E, 'CREATE OR REPLACE FUNCTION public.bulk_apply_guard_movement(', 'GRANT EXECUTE ON FUNCTION public.bulk_apply_guard_movement')
const DROP_ROWS = 'DROP FUNCTION public.bulk_undo_guard_movement_rows(uuid[], uuid[], boolean);'
const DROP_WRAPPER = 'DROP FUNCTION public.gm_file_movement_if_unassigned(jsonb);'

// the header must give the same order and names (a drift between the header and this rehearsal fails loudly)
for (const needle of ['(a) gm_revert_request_restoring_guard: re-run the 20261111210000 section 5b body', '(b) bulk_undo_guard_movement: re-run the 20261118120400 change (a) body',
  'DROP FUNCTION public.bulk_undo_guard_movement_rows(uuid[], uuid[], boolean)', '(c) bulk_apply_guard_movement: re-run the 20261118120400 change (c) body', DROP_WRAPPER.slice(0, -1)]) {
  if (!mig.includes(needle)) throw new Error(`the migration header's ROLLBACK text drifted from this rehearsal; expected it to contain: ${needle}`)
}

const TRACKED = ['bulk_apply_guard_movement', 'bulk_undo_guard_movement', 'gm_revert_request_restoring_guard',
  'cron_return_due_borrowed', 'gm_return_borrowed', '_reseed_employees_run', 'gm_closed_store_conflict']

// the pre-3b-1 world: pre-3a world + the 3a migration + 4b E's two bulk bodies, then the baseline
const worldSetup = `
${rollback3a.arms[0].setup}
${mig3a}
${R_UNDO}
${R_APPLY}
CREATE TABLE public.rb3b_baseline AS
SELECT p.oid::regprocedure::text AS k, md5(pg_get_functiondef(p.oid)) AS def, p.proconfig::text AS cfg, p.proacl::text AS acl, p.prosecdef AS sec,
       obj_description(p.oid, 'pg_proc') AS cmt
  FROM pg_proc p WHERE p.pronamespace = 'public'::regnamespace AND p.proname IN (${TRACKED.map((n) => `'${n}'`).join(', ')});
CREATE TABLE public.rb3b_names AS SELECT unnest(ARRAY[${TRACKED.map((n) => `'${n}'`).join(', ')}]) AS n;
`

const rollbackSql = ({ skipApply = false, skipDrop = false } = {}) => `
${R_REVERT}
${R_UNDO}
${skipDrop ? '' : DROP_ROWS}
${skipApply ? '' : R_APPLY}
${skipDrop ? '' : DROP_WRAPPER}`

const goneCheck = `
DO $t$ BEGIN
  IF to_regprocedure('public.bulk_undo_guard_movement_rows(uuid[], uuid[], boolean)') IS NOT NULL THEN
    RAISE EXCEPTION 'rollback: an object 3b-1 added (bulk_undo_guard_movement_rows) is still there';
  END IF;
  IF to_regprocedure('public.gm_file_movement_if_unassigned(jsonb)') IS NOT NULL THEN
    RAISE EXCEPTION 'rollback: an object 3b-1 added (gm_file_movement_if_unassigned) is still there';
  END IF;
END $t$;`

const baselineCheck = `
DO $t$ DECLARE r record; BEGIN
  FOR r IN SELECT * FROM public.rb3b_baseline LOOP
    IF NOT EXISTS (SELECT 1 FROM pg_proc p WHERE p.oid::regprocedure::text = r.k AND md5(pg_get_functiondef(p.oid)) = r.def
                    AND p.proconfig::text IS NOT DISTINCT FROM r.cfg AND p.proacl::text IS NOT DISTINCT FROM r.acl AND p.prosecdef = r.sec
                    AND obj_description(p.oid, 'pg_proc') IS NOT DISTINCT FROM r.cmt) THEN
      RAISE EXCEPTION 'rollback: % differs from the pre-3b-1 baseline (definition, settings, ACL, SECURITY mode or comment)', r.k;
    END IF;
  END LOOP;
  -- no function of the tracked names appeared that the baseline did not have (an untouched function that is absent in this world stays absent)
  IF (SELECT count(*) FROM pg_proc p WHERE p.pronamespace = 'public'::regnamespace AND p.proname IN (SELECT n FROM public.rb3b_names))
     <> (SELECT count(*) FROM public.rb3b_baseline) THEN
    RAISE EXCEPTION 'rollback: the set of tracked functions changed';
  END IF;
END $t$;`

// the migration changed what it should (so the rollback has something to undo), and left the untouched ones alone
const changedCheck = `
DO $t$ BEGIN
  IF to_regprocedure('public.bulk_undo_guard_movement_rows(uuid[], uuid[], boolean)') IS NULL THEN RAISE EXCEPTION 'the migration did not add the rows function'; END IF;
  IF to_regprocedure('public.gm_file_movement_if_unassigned(jsonb)') IS NULL THEN RAISE EXCEPTION 'the migration did not add the if-unassigned filing'; END IF;
  IF (SELECT count(*) FROM public.rb3b_baseline r JOIN pg_proc p ON p.oid::regprocedure::text = r.k
       WHERE (r.k LIKE 'bulk_apply%' OR r.k LIKE 'bulk_undo%' OR r.k LIKE 'gm_revert_request%')
         AND md5(pg_get_functiondef(p.oid)) <> r.def) < 3 THEN RAISE EXCEPTION 'the migration did not replace the three functions'; END IF;
  IF EXISTS (SELECT 1 FROM public.rb3b_baseline r JOIN pg_proc p ON p.oid::regprocedure::text = r.k
              WHERE r.k IN ('gm_closed_store_conflict(text,uuid,text,uuid,boolean)', 'gm_return_borrowed(uuid,boolean)')
                AND (md5(pg_get_functiondef(p.oid)) <> r.def OR p.proacl::text IS DISTINCT FROM r.acl)) THEN
    RAISE EXCEPTION 'the migration changed a function it must not touch';
  END IF;
END $t$;`

export default {
  fixture: race.fixture,
  template: race.template,
  payload: mig,
  arms: [
    {
      name: 'rollback: the 3b-1 migration then its header rollback restores every replaced function to the pre-3b-1 baseline (body, settings, ACL, SECURITY mode, comment), drops the rows function and leaves the untouched functions as they were',
      setup: worldSetup,
      inject: rollbackSql(),
      check: `${goneCheck}\n${baselineCheck}`,
      expect: 'pass',
    },
    {
      name: 'the migration replaces the three functions, adds the rows function and leaves gm_closed_store_conflict / gm_return_borrowed byte for byte as they were',
      setup: worldSetup,
      check: changedCheck,
      expect: 'pass',
    },
    {
      name: 'CONTROL: a rollback that leaves bulk_apply_guard_movement on the 3b-1 body fails the baseline comparison',
      setup: worldSetup,
      inject: rollbackSql({ skipApply: true }),
      check: baselineCheck,
      expectError: 'rollback: bulk_apply_guard_movement(uuid[],text,date,text,uuid,date) differs from the pre-3b-1 baseline',
    },
    {
      name: 'CONTROL: a rollback that forgets to DROP bulk_undo_guard_movement_rows fails the "nothing 3b-1 added is left" check',
      setup: worldSetup,
      inject: rollbackSql({ skipDrop: true }),
      check: goneCheck,
      expectError: 'rollback: an object 3b-1 added (bulk_undo_guard_movement_rows) is still there',
    },
  ],
}
