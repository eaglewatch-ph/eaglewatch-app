// scripts/sql-arms/20261124100000-mcdo-unlink-race.mjs
// replay-ok: Disposable SQL test fixture with synthetic rows, not a migration generator.
//
// mcdo_unlink_store (20261124100000, issue #1984): the CROSS-SESSION proofs. The functional proof (every status, the agency/code
// rules, grants) is supabase/tests/mcdo_unlink_store.test.sql; this spec holds what one session cannot show: what overlapping
// sessions end up with when an editor re-links or moves the store while an unlink is in flight.
//
// HARNESS (the dblink holder / arm pattern of 20261112100000-reclassify-employee-race.mjs). The check session opens dblink sessions
// ('holder', 'arm', 'a', 'b'), drives them in a fixed order and judges COMMITTED state. Nothing is timed by sleeping: every wait is
// "until blocked" or "until finished", bounded, and a race that did not happen fails the arm ("race did not happen"). The world is
// two tables (detachments, mcdo_stores with its 1:1 partial unique index); the function under test is the REAL migration text.
//
// The re-link writes below are linkOne's (reconcile/actions.ts): the store UPDATE (detachment_id + agency), THEN the detachments
// store_code UPDATE, each its own autocommit statement.
//
//   1  RE-LINK DURING THE UNLINK. holder: the unlink RPC, uncommitted; arm: linkOne's store write, seen blocked behind it; commit ->
//      the re-link goes through, its code write follows: the store ends linked WITH detachments.store_code set.
//      CONTROL: the old separate writes (unlink; re-link; late code clear) end with the store linked and store_code NULL (the bug).
//   2  PAIR MOVED WHILE WAITING. holder: another editor moves the store to a different detachment, uncommitted; arm: the pair-mode
//      unlink, seen blocked; commit -> the FOR UPDATE re-check finds no row: not_linked, and nothing changed (the move, its agency and
//      the first detachment's code all stand).
//      CONTROL: a lock query that does not re-check the detachment unlinks the store from its NEW detachment.
//   3  LOCK WAIT PAST lock_timeout. holder: a row lock on the detachment (uncommitted); arm: the RPC locks and updates the store, then
//      waits on the detachment write; after 5 s it fails whole (55P03) and nothing is half-written: the store keeps its link, flag and
//      updated_at.
import fs from 'node:fs'

const MIG = fs.readFileSync('supabase/migrations/20261124100000_mcdo_unlink_atomic.sql', 'utf8')

// Each mutation must hit exactly once, or a control could silently become the real migration (a vacuous control).
function mutate(sql, re, to, what) {
  const hits = sql.match(new RegExp(re.source, re.flags.includes('g') ? re.flags : `${re.flags}g`))
  if (!hits || hits.length !== 1) throw new Error(`control "${what}": expected exactly one match for ${re}, got ${hits ? hits.length : 0}`)
  return sql.replace(re, () => to)
}
// control 2: the store is found by id alone (the detachment is not re-checked after the lock wait)
const MIG_NO_RECHECK = mutate(MIG,
  /WHERE s\.detachment_id = p_detachment_id\n     AND \(p_store_id IS NULL OR s\.id = p_store_id\)/,
  'WHERE (p_store_id IS NULL AND s.detachment_id = p_detachment_id) OR s.id = p_store_id', 'the pair re-check')

const CLIENT = 'c8c8c8c8-0000-4000-8000-000000000001'
const D1 = 'd8d8d8d8-0000-4000-8000-000000000001'
const D2 = 'd8d8d8d8-0000-4000-8000-000000000002'
const S1 = '58585858-0000-4000-8000-000000000001'
const CONN = (label) => `dbname=arm user=postgres password=throwaway application_name=mu_${label} options=-cstatement_timeout=40000`

const fixture = `
CREATE EXTENSION dblink;
CREATE TABLE public.detachments (id uuid PRIMARY KEY, name text NOT NULL, client_id uuid, store_code text);
CREATE TABLE public.mcdo_stores (id uuid PRIMARY KEY, store_code text NOT NULL, store_name text NOT NULL,
  detachment_id uuid REFERENCES public.detachments(id), agency text, updated_at timestamptz NOT NULL DEFAULT now());
CREATE UNIQUE INDEX mcdo_stores_detachment_id_uq ON public.mcdo_stores (detachment_id) WHERE detachment_id IS NOT NULL;

CREATE SCHEMA fx;
CREATE TABLE fx.sent (step text PRIMARY KEY, t0 timestamptz NOT NULL);
CREATE TABLE fx.out (step text PRIMARY KEY, outcome text NOT NULL, detail text, ms numeric);

CREATE FUNCTION fx.conn(p_label text) RETURNS void LANGUAGE plpgsql AS $f$
BEGIN PERFORM dblink_connect(p_label, format('${CONN('%s')}', p_label)); END $f$;
CREATE FUNCTION fx.exec(p_label text, p_sql text) RETURNS void LANGUAGE plpgsql AS $f$
BEGIN PERFORM dblink_exec(p_label, p_sql); END $f$;
CREATE FUNCTION fx.call(p_label text, p_sql text) RETURNS text LANGUAGE sql AS $f$ SELECT r FROM dblink(p_label, p_sql) AS t(r text) $f$;
CREATE FUNCTION fx.send(p_label text, p_step text, p_sql text) RETURNS void LANGUAGE plpgsql AS $f$
BEGIN
  IF dblink_send_query(p_label, p_sql) <> 1 THEN RAISE EXCEPTION 'race setup: could not send %', p_step; END IF;
  INSERT INTO fx.sent VALUES (p_step, clock_timestamp());
END $f$;
-- Wait until p_waiter's backend is blocked behind p_holder's (bounded).
CREATE FUNCTION fx.wait_blocked(p_waiter text, p_holder text) RETURNS void LANGUAGE plpgsql AS $f$
DECLARE i int;
BEGIN
  FOR i IN 1..300 LOOP
    PERFORM pg_stat_clear_snapshot();
    IF EXISTS (SELECT 1 FROM pg_stat_activity w JOIN pg_stat_activity h ON h.pid = ANY (pg_blocking_pids(w.pid))
                WHERE w.application_name = 'mu_' || p_waiter AND h.application_name = 'mu_' || p_holder) THEN RETURN; END IF;
    PERFORM pg_sleep(0.05);
  END LOOP;
  RAISE EXCEPTION 'race did not happen: % never blocked on %', p_waiter, p_holder;
END $f$;
-- Wait for p_label's statement to finish (bounded) and record its outcome: 'ok' + the result text, or the SQLSTATE + message.
CREATE FUNCTION fx.finish(p_label text, p_step text) RETURNS void LANGUAGE plpgsql AS $f$
DECLARE i int; o text; d text; t0 timestamptz;
BEGIN
  FOR i IN 1..600 LOOP
    EXIT WHEN dblink_is_busy(p_label) = 0;
    PERFORM pg_sleep(0.05);
  END LOOP;
  IF dblink_is_busy(p_label) <> 0 THEN RAISE EXCEPTION 'race setup: the % call never finished', p_step; END IF;
  SELECT s.t0 INTO t0 FROM fx.sent s WHERE s.step = p_step;
  BEGIN
    SELECT r INTO d FROM dblink_get_result(p_label) AS t(r text);
    o := 'ok';
  EXCEPTION WHEN OTHERS THEN
    o := SQLSTATE; d := SQLERRM;
  END;
  BEGIN PERFORM * FROM dblink_get_result(p_label) AS t(r text); EXCEPTION WHEN OTHERS THEN NULL; END;   -- drain
  INSERT INTO fx.out VALUES (p_step, o, d, round(extract(epoch FROM clock_timestamp() - t0) * 1000));
END $f$;

-- the statements the sessions send
CREATE FUNCTION fx.unlink_sql(p_det uuid, p_store uuid) RETURNS text LANGUAGE sql AS $f$
  SELECT format('SELECT public.mcdo_unlink_store(%L, %L, %L)::text', p_det, '${CLIENT}', p_store) $f$;
-- linkOne's two writes (reconcile/actions.ts), each its own autocommit statement
CREATE FUNCTION fx.relink_store_sql(p_det uuid, p_store uuid) RETURNS text LANGUAGE sql AS $f$
  SELECT format('UPDATE public.mcdo_stores SET detachment_id = %L, agency = ''Eaglewatch'', updated_at = now() WHERE id = %L RETURNING id::text', p_det, p_store) $f$;
CREATE FUNCTION fx.relink_code_sql(p_det uuid, p_code text) RETURNS text LANGUAGE sql AS $f$
  SELECT format('UPDATE public.detachments SET store_code = %L WHERE id = %L RETURNING id::text', p_code, p_det) $f$;

-- readers (the committed state)
CREATE FUNCTION fx.s_det() RETURNS uuid LANGUAGE sql AS $f$ SELECT detachment_id FROM public.mcdo_stores WHERE id = '${S1}' $f$;
CREATE FUNCTION fx.s_agency() RETURNS text LANGUAGE sql AS $f$ SELECT agency FROM public.mcdo_stores WHERE id = '${S1}' $f$;
CREATE FUNCTION fx.d_code(p_det uuid) RETURNS text LANGUAGE sql AS $f$ SELECT store_code FROM public.detachments WHERE id = p_det $f$;
`

// the world every arm starts from: store S1 (code C1) linked to D1 (code C1) with the Eaglewatch flag; D2 free
const world = `
INSERT INTO public.detachments (id, name, client_id, store_code) VALUES ('${D1}', 'mu det 1', '${CLIENT}', 'C1'), ('${D2}', 'mu det 2', '${CLIENT}', NULL);
INSERT INTO public.mcdo_stores (id, store_code, store_name, detachment_id, agency, updated_at)
  VALUES ('${S1}', 'C1', 'mu store 1', '${D1}', 'Eaglewatch', '2020-01-01');`

const assert = (cond, msg) => `DO $t$ BEGIN IF (${cond}) IS NOT TRUE THEN RAISE EXCEPTION '${msg}'; END IF; END $t$;`
const out = (step) => `(SELECT outcome FROM fx.out WHERE step = '${step}')`
const detail = (step) => `(SELECT detail FROM fx.out WHERE step = '${step}')`
const open = (...labels) => labels.map((l) => `SELECT fx.conn('${l}');`).join('\n')
const verdict = (defectCond, bit, got) => `
DO $t$ BEGIN
  IF (${defectCond}) IS TRUE THEN RAISE EXCEPTION '${bit}';
  ELSE RAISE EXCEPTION 'control did not bite: %', ${got}; END IF;
END $t$;`

// 1: the unlink RPC holds (uncommitted); another editor's re-link of the SAME pair queues behind it, then its code write follows
const schedule1 = `
${open('holder', 'arm')}
SELECT fx.exec('holder', 'BEGIN');
SELECT fx.call('holder', fx.unlink_sql('${D1}', '${S1}'));
SELECT fx.send('arm', 'l1', fx.relink_store_sql('${D1}', '${S1}'));
SELECT fx.wait_blocked('arm', 'holder');
SELECT fx.exec('holder', 'COMMIT');
SELECT fx.finish('arm', 'l1');
SELECT fx.send('arm', 'l2', fx.relink_code_sql('${D1}', 'C1'));
SELECT fx.finish('arm', 'l2');`

// 2: another editor moves the store to D2 (uncommitted); the pair-mode unlink for (D1, S1) queues on the row
const schedule2 = `
${open('holder', 'arm')}
SELECT fx.exec('holder', 'BEGIN');
SELECT fx.exec('holder', format('UPDATE public.mcdo_stores SET detachment_id = %L WHERE id = %L', '${D2}', '${S1}'));
SELECT fx.send('arm', 'u2', fx.unlink_sql('${D1}', '${S1}'));
SELECT fx.wait_blocked('arm', 'holder');
SELECT fx.exec('holder', 'COMMIT');
SELECT fx.finish('arm', 'u2');`

// 3: a row lock on D1 (uncommitted): the RPC gets the store, updates it, then waits on the detachment write until lock_timeout
const schedule3 = `
${open('holder', 'arm')}
SELECT fx.exec('holder', 'BEGIN');
SELECT fx.call('holder', format('SELECT id::text FROM public.detachments WHERE id = %L FOR UPDATE', '${D1}'));
SELECT fx.send('arm', 'u3', fx.unlink_sql('${D1}', '${S1}'));
SELECT fx.wait_blocked('arm', 'holder');
SELECT fx.finish('arm', 'u3');
SELECT fx.exec('holder', 'COMMIT');`

export default {
  fixture,
  payload: MIG,
  arms: [
    { name: 'SMOKE: the payload loads and the function exists with its grants (service_role only)',
      setup: world,
      check: `
${assert(`to_regprocedure('public.mcdo_unlink_store(uuid,uuid,uuid)') IS NOT NULL`, 'smoke: the function must exist')}
${assert(`NOT has_function_privilege('anon', 'public.mcdo_unlink_store(uuid,uuid,uuid)', 'EXECUTE') AND NOT has_function_privilege('authenticated', 'public.mcdo_unlink_store(uuid,uuid,uuid)', 'EXECUTE') AND has_function_privilege('service_role', 'public.mcdo_unlink_store(uuid,uuid,uuid)', 'EXECUTE')`, 'smoke: EXECUTE must be service_role only')}`,
      expect: 'pass' },

    { name: '1. RE-LINK DURING THE UNLINK: the same-pair re-link waits behind the unlink and ends linked WITH store_code set',
      setup: world,
      check: `
${schedule1}
${assert(`${out('l1')} = 'ok' AND ${out('l2')} = 'ok'`, 're-link: both re-link writes must complete')}
${assert(`fx.s_det() = '${D1}' AND fx.s_agency() = 'Eaglewatch' AND fx.d_code('${D1}') = 'C1'`, 're-link: the store must end linked, flagged, with the detachment store_code set')}`,
      expect: 'pass' },
    { name: '1. RE-LINK CONTROL: the old separate writes (unlink; re-link; late store_code clear) end with the store linked and store_code NULL',
      setup: world,
      check: `
${open('a', 'b')}
SELECT fx.exec('a', format('UPDATE public.mcdo_stores SET detachment_id = NULL, updated_at = now() WHERE id = %L AND detachment_id = %L', '${S1}', '${D1}'));
SELECT fx.exec('b', format('UPDATE public.mcdo_stores SET detachment_id = %L, agency = ''Eaglewatch'', updated_at = now() WHERE id = %L', '${D1}', '${S1}'));
SELECT fx.exec('b', format('UPDATE public.detachments SET store_code = %L WHERE id = %L', 'C1', '${D1}'));
SELECT fx.exec('a', format('UPDATE public.detachments SET store_code = NULL WHERE id = %L AND store_code = %L', '${D1}', 'C1'));
${verdict(`fx.s_det() = '${D1}' AND fx.d_code('${D1}') IS NULL`, 're-link: the store is linked and the detachment store_code is NULL', `coalesce(fx.s_det()::text, 'null') || ' ' || coalesce(fx.d_code('${D1}'), 'null')`)}`,
      expectError: 're-link: the store is linked and the detachment store_code is NULL' },

    { name: '2. PAIR MOVED WHILE WAITING: the pair-mode unlink re-checks under the lock, gets not_linked and changes nothing',
      setup: world,
      check: `
${schedule2}
${assert(`${out('u2')} = 'ok' AND ${detail('u2')}::jsonb = '{"status": "not_linked"}'::jsonb`, 'moved pair: the unlink must answer not_linked')}
${assert(`fx.s_det() = '${D2}' AND fx.s_agency() = 'Eaglewatch' AND fx.d_code('${D1}') = 'C1' AND fx.d_code('${D2}') IS NULL`, 'moved pair: the move, its flag and both store_codes must stand')}`,
      expect: 'pass' },
    { name: '2. PAIR MOVED CONTROL: a lock query that does not re-check the detachment unlinks the store from its NEW detachment',
      payload: MIG_NO_RECHECK,
      setup: world,
      check: `
${schedule2}
${verdict(`fx.s_det() IS NULL`, 'moved pair: the unlink destroyed the other editor move', `${out('u2')} || ' ' || coalesce(fx.s_det()::text, 'null')`)}`,
      expectError: 'moved pair: the unlink destroyed the other editor' },

    { name: '3. LOCK WAIT PAST lock_timeout: the RPC fails whole (55P03) after ~5 s and nothing is half-written',
      setup: world,
      check: `
${schedule3}
${assert(`${out('u3')} = '55P03'`, 'lock timeout: the RPC must fail with lock_not_available')}
${assert(`(SELECT ms FROM fx.out WHERE step = 'u3') >= 4500`, 'lock timeout: the RPC must have waited for lock_timeout, not failed early')}
${assert(`fx.s_det() = '${D1}' AND fx.s_agency() = 'Eaglewatch' AND fx.d_code('${D1}') = 'C1'
          AND (SELECT updated_at FROM public.mcdo_stores WHERE id = '${S1}') = '2020-01-01'`, 'lock timeout: the store must keep its link, flag and updated_at (its unlink write rolled back with the function)')}`,
      expect: 'pass' },
  ],
}
