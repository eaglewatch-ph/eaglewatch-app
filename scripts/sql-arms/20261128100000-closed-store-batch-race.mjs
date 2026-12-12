// scripts/sql-arms/20261128100000-closed-store-batch-race.mjs
// replay-ok: Disposable SQL test fixture with synthetic rows, not a migration generator.
//
// PR 3b-1, SQL part A (#1778, migration 20261128100000_closed_store_batch_paths.sql; plan docs/superpowers/plans/2026-11-11-revert-closed-store-guard.md,
// Rev 4 addendum, "P2-6 (pre-lock timeout)" and the X1 / lock-order notes): the CROSS-SESSION proofs one pgTAP transaction cannot show. The functional proof
// (reply contract, skip reasons, the flag path, text tripwires) is supabase/tests/bulk_apply_guard_movement_store_closed.test.sql,
// bulk_undo_guard_movement.test.sql and gm_revert_request_movement_cleanup.test.sql.
//
// WORLD: the pre-3a world of 20261111210000-closed-store-rollback.mjs (imported), the 3a migration, 4b E's two bulk bodies (sliced from the migration
// file), then the 3b-1 migration as the payload. HARNESS: the dblink holder / arm pattern of 20261108120000-gm-file-movement-race.mjs (fx.conn /
// fx.send / fx.wait_blocked / fx.finish): every wait is "until blocked" or "until finished", and a race that did not happen fails the arm.
//
//   P1   bulk APPLY: a second session holds the target store FOR UPDATE (a termination in flight) past 5 s -> the apply is blocked on the store row,
//        then ends in 55P03 about 5 s after it started; NOTHING is applied (no movement, the guard untouched).
//   P2   bulk UNDO (rows API): the old store of an assignment order is held past 5 s -> 55P03, the movement is kept and the guard untouched.
//   P3   bulk UNDO (legacy wrapper) vs a Guard Request CANCEL of the same movement, both orders (the cancel first, the undo first): both queue on the
//        guard row (guard first in both), the loser finds the movement gone / the link cleared and ends normally: no 40P01, no 55P03, one movement
//        delete, the request cancelled, the guard restored.
import fs from 'node:fs'
import rollback3a from './20261111210000-closed-store-rollback.mjs'
import race from './20261108120000-gm-file-movement-race.mjs'
import { assert, slice } from './lib/kit.mjs'

const MIG = 'supabase/migrations/20261128100000_closed_store_batch_paths.sql'
const MIG_3A = 'supabase/migrations/20261111210000_gm_closed_store_conflict.sql'
const MIG_E = 'supabase/migrations/20261118120400_bulk_undo_lock_order_relief_rls.sql'
const mig = fs.readFileSync(MIG, 'utf8')
const E_BODIES = slice(MIG_E, 'CREATE OR REPLACE FUNCTION public.bulk_undo_guard_movement(', 'GRANT EXECUTE ON FUNCTION public.bulk_apply_guard_movement')

const ADMIN = 'a8a8a8a8-0000-4000-8000-0000000000a1'
const D1 = 'd8d8d8d8-0000-4000-8000-000000000001'
const D2 = 'd8d8d8d8-0000-4000-8000-000000000002'
const D3 = 'd8d8d8d8-0000-4000-8000-000000000003'
const CLAIMS = JSON.stringify({ sub: ADMIN, role: 'authenticated' })
const TODAY = `(now() AT TIME ZONE 'Asia/Manila')::date`

const world = `
${rollback3a.arms[0].setup}
${fs.readFileSync(MIG_3A, 'utf8')}
${E_BODIES}
CREATE OR REPLACE FUNCTION public.is_permanent_out_status(p_status text) RETURNS boolean LANGUAGE sql IMMUTABLE
  AS $$ SELECT p_status IS NOT NULL AND p_status IN ('dismissed', 'backout', 'resigned', 'awol_permanent', 'deceased') $$;
GRANT EXECUTE ON FUNCTION public.is_permanent_out_status(text) TO authenticated, service_role;
CREATE OR REPLACE FUNCTION public.has_blocking_tag(p_guard uuid) RETURNS boolean LANGUAGE sql STABLE AS $$ SELECT false $$;
-- the Guard Request tables the revert function writes (the columns of its update allowlist, the audit insert and the movement link); RLS is not modelled
CREATE TABLE public.guard_requests (id uuid PRIMARY KEY, status text NOT NULL, subject_guard_id uuid, approved_at timestamptz, approved_by uuid,
                                    cancelled_at timestamptz, cancelled_by uuid, cancelled_actor_role text,
                                    materialized_movement_id uuid REFERENCES public.guard_movement_reports(id) ON DELETE SET NULL);
CREATE TABLE public.guard_request_audit (id bigserial PRIMARY KEY, request_id uuid NOT NULL, from_status text, to_status text, actor_id uuid, actor_role text, reason text);
CREATE FUNCTION fx.rq(n int) RETURNS uuid LANGUAGE sql IMMUTABLE AS $f$ SELECT ('b8b8b8b8-0000-4000-8000-0000000004' || lpad(n::text, 2, '0'))::uuid $f$;
CREATE FUNCTION fx.mvcount(n int) RETURNS int LANGUAGE sql AS $f$ SELECT count(*)::int FROM public.guard_movement_reports WHERE guard_id = fx.g(n) $f$;
CREATE FUNCTION fx.rq_status(n int) RETURNS text LANGUAGE sql AS $f$ SELECT status FROM public.guard_requests WHERE id = fx.rq(n) $f$;
-- the statements the sessions send
CREATE FUNCTION fx.apply_sql(n int, p_det uuid) RETURNS text LANGUAGE sql AS $f$
  SELECT format('SELECT count(*)::text FROM public.bulk_apply_guard_movement(ARRAY[%L]::uuid[], ''assignment_order'', %L::date, ''race'', %L, NULL)', fx.g(n), ${TODAY}, p_det) $f$;
CREATE FUNCTION fx.undo_rows_sql(n int, k int) RETURNS text LANGUAGE sql AS $f$
  SELECT format('SELECT count(*)::text FROM public.bulk_undo_guard_movement_rows(ARRAY[%L]::uuid[], ARRAY[NULL]::uuid[])', fx.m(n, k)) $f$;
CREATE FUNCTION fx.undo_sql(n int, k int) RETURNS text LANGUAGE sql AS $f$
  SELECT format('SELECT public.bulk_undo_guard_movement(ARRAY[%L]::uuid[], ARRAY[NULL]::uuid[])::text', fx.m(n, k)) $f$;
CREATE FUNCTION fx.cancel_sql(n int) RETURNS text LANGUAGE sql AS $f$
  SELECT format('SELECT public.gm_revert_request_restoring_guard(%L, ''approved'', %L::jsonb, %L::jsonb, %L, NULL, false, false)::text',
    fx.rq(n), jsonb_build_object('status', 'cancelled', 'cancelled_at', now(), 'cancelled_by', '${ADMIN}'::uuid, 'cancelled_actor_role', 'admin'),
    jsonb_build_object('actor_id', '${ADMIN}'::uuid, 'actor_role', 'admin', 'reason', NULL), fx.g(n)) $f$;
CREATE FUNCTION fx.hold_store_sql(p_id uuid) RETURNS text LANGUAGE sql AS $f$ SELECT format('SELECT id::text FROM public.detachments WHERE id = %L FOR UPDATE', p_id) $f$;
`

// a guard on an assignment order: at D2, movement 1 an acknowledged assignment order whose prior store is p_prior
const seedAo = (n, p_prior) => `SELECT fx.mk(${n}, 'on_duty');
UPDATE public.employees SET status = 'issued_assignment_order', detachment_id = '${D2}' WHERE id = fx.g(${n});
SELECT fx.mv(${n}, 1, 'assignment_order', 'on_duty', now() - interval '1 hour');
UPDATE public.guard_movement_reports SET prior_detachment_id = '${p_prior}' WHERE id = fx.m(${n}, 1);`
// the same plus an approved Guard Request that materialized movement 1
const seedReq = (n) => `${seedAo(n, D1)}
INSERT INTO public.guard_requests (id, status, subject_guard_id, materialized_movement_id) VALUES (fx.rq(${n}), 'approved', fx.g(${n}), fx.m(${n}, 1));`

const as = (label) => `SELECT fx.conn('${label}', '${CLAIMS}');`
const begin = (label) => `SELECT fx.exec('${label}', 'BEGIN');`
const commit = (label) => `SELECT fx.exec('${label}', 'COMMIT');`
const rollbackTx = (label) => `SELECT fx.exec('${label}', 'ROLLBACK');`
const out = (step) => `(SELECT outcome FROM fx.out WHERE step = '${step}')`
const detail = (step) => `(SELECT detail FROM fx.out WHERE step = '${step}')`
const ms = (step) => `(SELECT ms FROM fx.out WHERE step = '${step}')`
const NO_DEADLOCK = (...steps) => steps.map((s) => assert(`${out(s)} = 'ok'`, `${s} must end normally (no 40P01 deadlock, no 55P03 lock timeout)`)).join('\n')

// P1 / P2: a store held past 5 s fails the call with 55P03 after ~5 s and nothing is written
const scheduleHold = (store, sql, step) => `
${as('hb')}
${as('ha')}
${begin('hb')}
SELECT fx.call('hb', fx.hold_store_sql('${store}'));
SELECT fx.send('ha', '${step}', ${sql});
SELECT fx.wait_blocked('ha', 'hb');
SELECT fx.finish('ha', '${step}');
${rollbackTx('hb')}`

// P3: two sessions on one movement; h = the holder (uncommitted), w = the waiter on the guard row
const scheduleP3 = (n, first) => {
  const cancel = `fx.cancel_sql(${n})`
  const undo = `fx.undo_sql(${n}, 1)`
  const [hold, wait] = first === 'cancel' ? [cancel, undo] : [undo, cancel]
  return `
${as('h3')}
${as('w3')}
${begin('h3')}
CREATE TEMP TABLE hold3 AS SELECT fx.call('h3', ${hold}) AS r;
SELECT fx.send('w3', 'w3', ${wait});
SELECT fx.wait_blocked('w3', 'h3');
${commit('h3')}
SELECT fx.finish('w3', 'w3');
${NO_DEADLOCK('w3')}`
}

const checkNothingApplied = (n) => `
${assert(`${out('ap')} = '55P03'`, 'P1: the bulk apply must end in 55P03 (the 5s bound of the store pre-lock) while the store is held')}
${assert(`${ms('ap')} BETWEEN 4000 AND 12000`, 'P1: it must give up at about 5 s (not wait for the holder, not fail at once)')}
${assert(`fx.mvcount(${n}) = 0 AND fx.status(${n}) = 'on_duty' AND fx.det(${n}) = '${D1}'`, 'P1: nothing may be applied: no movement, the guard untouched')}`

export default {
  fixture: race.fixture,
  template: race.template,
  payload: mig,
  arms: [
    {
      name: 'P1. bulk apply: the target store held past 5 s -> blocked on the store row, then 55P03 after ~5 s, nothing applied',
      setup: `${world}\nSELECT fx.mk(1, 'on_duty');`,
      check: `${scheduleHold(D2, 'fx.apply_sql(1, \'' + D2 + '\')', 'ap')}\n${checkNothingApplied(1)}`,
      expect: 'pass',
    },
    {
      name: 'P2. bulk undo (rows API): the old store held past 5 s -> 55P03 after ~5 s, the movement is kept and the guard untouched',
      setup: `${world}\n${seedAo(2, D3)}`,
      check: `${scheduleHold(D3, 'fx.undo_rows_sql(2, 1)', 'un')}
${assert(`${out('un')} = '55P03'`, 'P2: the bulk undo must end in 55P03 while the old store is held')}
${assert(`${ms('un')} BETWEEN 4000 AND 12000`, 'P2: it must give up at about 5 s')}
${assert(`fx.mvcount(2) = 1 AND fx.status(2) = 'issued_assignment_order' AND fx.det(2) = '${D2}'`, 'P2: nothing may be undone: the movement is kept, the guard untouched')}`,
      expect: 'pass',
    },
    {
      name: 'P3a. bulk undo (legacy wrapper) vs Guard Request cancel of the same movement, cancel first: the undo queues on the guard row, finds the movement gone, returns 0; no 40P01',
      setup: `${world}\n${seedReq(3)}`,
      check: `${scheduleP3(3, 'cancel')}
${assert(`${detail('w3')} = '0'`, 'P3a: the undo, run after the cancel committed, must find the movement already deleted and undo nothing')}
${assert(`fx.mvcount(3) = 0 AND fx.rq_status(3) = 'cancelled' AND fx.status(3) = 'on_duty'`, 'P3a: one cancel: the movement deleted, the request cancelled, the guard restored')}
${assert(`(SELECT materialized_movement_id FROM public.guard_requests WHERE id = fx.rq(3)) IS NULL`, 'P3a: the request link is cleared')}
${assert(`(SELECT count(*) FROM public.guard_request_audit WHERE request_id = fx.rq(3)) = 1`, 'P3a: exactly one request audit row')}`,
      expect: 'pass',
    },
    {
      name: 'P3b. the same, undo first: the cancel queues on the guard row, restores, finds the link already cleared by the undo\'s delete, commits; no 40P01',
      setup: `${world}\n${seedReq(4)}`,
      check: `${scheduleP3(4, 'undo')}
${assert(`(${detail('w3')})::jsonb->>'status' = 'restored'`, 'P3b: the cancel must commit its restore after the undo')}
${assert(`fx.mvcount(4) = 0 AND fx.rq_status(4) = 'cancelled' AND fx.status(4) = 'on_duty'`, 'P3b: the movement is gone (deleted by the undo), the request cancelled, the guard on duty')}
${assert(`(SELECT materialized_movement_id FROM public.guard_requests WHERE id = fx.rq(4)) IS NULL`, 'P3b: the request link is cleared (by the undo delete via ON DELETE SET NULL, by the cancel otherwise)')}`,
      expect: 'pass',
    },
  ],
}
