// scripts/sql-arms/20261125100000-mcdo-link-race.mjs
// replay-ok: Disposable SQL test fixture with synthetic rows, not a migration generator.
//
// mcdo_link_store (20261125100000, issue #2013): the CROSS-SESSION proofs. The functional proof (every status, move semantics, the agency
// and recon rules, grants) is supabase/tests/mcdo_link_store.test.sql; this spec holds what one session cannot show. It loads the REAL
// link migration AND the real unlink migration (20261124100000), because the contract between them is what is under test.
//
// HARNESS: the dblink holder / arm pattern of 20261124100000-mcdo-unlink-race.mjs. Nothing is timed by sleeping: every wait is "until
// blocked" or "until finished", bounded, and a race that did not happen fails the arm ("race did not happen"). World: detachments,
// mcdo_stores (with its 1:1 partial unique index), mcdo_detachment_recon.
//
//   1  UNLINK DURING THE LINK (#2013's mirror race). holder: the link RPC (D1 -> S1, already linked: the re-link / refresh), uncommitted;
//      arm: the pair unlink, seen blocked behind it; commit -> the unlink re-verifies under its lock and runs AFTER the whole link: the
//      store ends unlinked AND detachments.store_code ends NULL (never a code on an unlinked detachment).
//      CONTROL: the old linkOne writes (store write; unlink; late store_code write) end with the store unlinked and store_code SET.
//   2  LINK DURING THE UNLINK. holder: the unlink RPC, uncommitted; arm: the link RPC for the same pair, blocked; commit -> the link
//      goes through after it: linked WITH store_code set.
//   3  ONE STORE, TWO DETACHMENTS. holder: link(D1, S2) (a move away from S1), uncommitted; arm: link(D2, S2), blocked; commit ->
//      store_taken, S2 stays with D1, D2's code is untouched.
//      CONTROL: without the row lock the arm passes its free-store check on the old snapshot and steals S2 ('ok'), leaving D1's store_code
//      pointing at a store that is now D2's.
//   4  TWO MOVES THAT OVERLAP ON TWO STORES, OPPOSITE DIRECTIONS (D1 holds S2, D2 holds S1; D1 -> S1 and D2 -> S2). holder: a row lock
//      on S1; a and b both queue; release -> both finish with store_taken and NO deadlock (locks are taken in id order).
//      CONTROL: locking the target before the prior store deadlocks (40P01): a holds S1 wanting S2, b holds S2 wanting S1.
//   5  LOCK WAIT PAST lock_timeout. holder: a row lock on detachment D1; arm: a move D1 S1 -> S2 locks and writes the stores, then waits
//      on the detachment write; after 5 s it fails whole (55P03): the S1 link, the S2 freedom and every updated_at are unchanged.
import fs from 'node:fs'

const MIG = fs.readFileSync('supabase/migrations/20261125100000_mcdo_link_atomic.sql', 'utf8')
const UNLINK_MIG = fs.readFileSync('supabase/migrations/20261124100000_mcdo_unlink_atomic.sql', 'utf8')

// Each mutation must hit exactly once, or a control could silently become the real migration (a vacuous control).
function mutate(sql, re, to, what) {
  const hits = sql.match(new RegExp(re.source, re.flags.includes('g') ? re.flags : `${re.flags}g`))
  if (!hits || hits.length !== 1) throw new Error(`control "${what}": expected exactly one match for ${re}, got ${hits ? hits.length : 0}`)
  return sql.replace(re, () => to)
}
// control 3: no row lock (the target is only READ, then written)
const MIG_NO_LOCK = mutate(MIG, /ORDER BY s\.id\n       FOR UPDATE\n/, 'ORDER BY s.id\n', 'the row lock')
// control 4: the target store is locked before the prior store instead of in id order
const MIG_TARGET_FIRST = mutate(MIG, /ORDER BY s\.id\n       FOR UPDATE/, 'ORDER BY (s.id = p_store_id) DESC, s.id\n       FOR UPDATE', 'the id-ordered lock')

const CLIENT = 'c9c9c9c9-0000-4000-8000-000000000001'
const D1 = 'd9d9d9d9-0000-4000-8000-000000000001'
const D2 = 'd9d9d9d9-0000-4000-8000-000000000002'
// S1 sorts before S2: arm 4 depends on it
const S1 = '59595959-0000-4000-8000-000000000001'
const S2 = '59595959-0000-4000-8000-000000000002'
const CONN = (label) => `dbname=arm user=postgres password=throwaway application_name=ml_${label} options=-cstatement_timeout=40000`

const fixture = `
CREATE EXTENSION dblink;
CREATE TABLE public.detachments (id uuid PRIMARY KEY, name text NOT NULL, client_id uuid, store_code text);
CREATE TABLE public.mcdo_stores (id uuid PRIMARY KEY, store_code text NOT NULL, store_name text NOT NULL,
  detachment_id uuid REFERENCES public.detachments(id), agency text, updated_at timestamptz NOT NULL DEFAULT now());
CREATE UNIQUE INDEX mcdo_stores_detachment_id_uq ON public.mcdo_stores (detachment_id) WHERE detachment_id IS NOT NULL;
CREATE TABLE public.mcdo_detachment_recon (detachment_id uuid PRIMARY KEY REFERENCES public.detachments(id) ON DELETE CASCADE, classification text NOT NULL);

${UNLINK_MIG}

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
                WHERE w.application_name = 'ml_' || p_waiter AND h.application_name = 'ml_' || p_holder) THEN RETURN; END IF;
    PERFORM pg_sleep(0.05);
  END LOOP;
  RAISE EXCEPTION 'race did not happen: % never blocked on %', p_waiter, p_holder;
END $f$;
-- Wait until p_waiter is blocked behind ANYONE: a second waiter on a row queues on the first waiter's tuple lock, not on the holder.
CREATE FUNCTION fx.wait_blocked_any(p_waiter text) RETURNS void LANGUAGE plpgsql AS $f$
DECLARE i int;
BEGIN
  FOR i IN 1..300 LOOP
    PERFORM pg_stat_clear_snapshot();
    IF EXISTS (SELECT 1 FROM pg_stat_activity w WHERE w.application_name = 'ml_' || p_waiter AND cardinality(pg_blocking_pids(w.pid)) > 0) THEN RETURN; END IF;
    PERFORM pg_sleep(0.05);
  END LOOP;
  RAISE EXCEPTION 'race did not happen: % never blocked', p_waiter;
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
CREATE FUNCTION fx.link_sql(p_det uuid, p_store uuid) RETURNS text LANGUAGE sql AS $f$
  SELECT format('SELECT public.mcdo_link_store(%L, %L, %L)::text', p_det, '${CLIENT}', p_store) $f$;

-- readers (the committed state)
CREATE FUNCTION fx.s_det(p_store uuid) RETURNS uuid LANGUAGE sql AS $f$ SELECT detachment_id FROM public.mcdo_stores WHERE id = p_store $f$;
CREATE FUNCTION fx.s_agency(p_store uuid) RETURNS text LANGUAGE sql AS $f$ SELECT agency FROM public.mcdo_stores WHERE id = p_store $f$;
CREATE FUNCTION fx.d_code(p_det uuid) RETURNS text LANGUAGE sql AS $f$ SELECT store_code FROM public.detachments WHERE id = p_det $f$;
`

// the world every arm starts from: S1 (code C1) linked to D1 (code C1) with the Eaglewatch flag; D2 free (no code); S2 (code C2) free
const world = `
INSERT INTO public.detachments (id, name, client_id, store_code) VALUES ('${D1}', 'ml det 1', '${CLIENT}', 'C1'), ('${D2}', 'ml det 2', '${CLIENT}', NULL);
INSERT INTO public.mcdo_stores (id, store_code, store_name, detachment_id, agency, updated_at) VALUES
  ('${S1}', 'C1', 'ml store 1', '${D1}', 'Eaglewatch', '2020-01-01'),
  ('${S2}', 'C2', 'ml store 2', NULL, NULL, '2020-01-01');`
// arm 4: D1 holds S2 and D2 holds S1 (the stores are swapped through NULL to respect the 1:1 index)
const worldSwapped = `${world}
UPDATE public.mcdo_stores SET detachment_id = NULL WHERE id = '${S1}';
UPDATE public.mcdo_stores SET detachment_id = '${D1}', agency = 'Eaglewatch' WHERE id = '${S2}';
UPDATE public.mcdo_stores SET detachment_id = '${D2}', agency = 'Eaglewatch' WHERE id = '${S1}';
UPDATE public.detachments SET store_code = 'C2' WHERE id = '${D1}';
UPDATE public.detachments SET store_code = 'C1' WHERE id = '${D2}';`

const assert = (cond, msg) => `DO $t$ BEGIN IF (${cond}) IS NOT TRUE THEN RAISE EXCEPTION '${msg}'; END IF; END $t$;`
const out = (step) => `(SELECT outcome FROM fx.out WHERE step = '${step}')`
const detail = (step) => `(SELECT detail FROM fx.out WHERE step = '${step}')`
const status = (step) => `(${detail(step)}::jsonb ->> 'status')`
const open = (...labels) => labels.map((l) => `SELECT fx.conn('${l}');`).join('\n')
const verdict = (defectCond, bit, got) => `
DO $t$ BEGIN
  IF (${defectCond}) IS TRUE THEN RAISE EXCEPTION '${bit}';
  ELSE RAISE EXCEPTION 'control did not bite: %', ${got}; END IF;
END $t$;`

// 1: the link RPC of an already linked pair holds (uncommitted); the pair unlink queues on the store row
const schedule1 = `
${open('holder', 'arm')}
SELECT fx.exec('holder', 'BEGIN');
SELECT fx.call('holder', fx.link_sql('${D1}', '${S1}'));
SELECT fx.send('arm', 'u1', fx.unlink_sql('${D1}', '${S1}'));
SELECT fx.wait_blocked('arm', 'holder');
SELECT fx.exec('holder', 'COMMIT');
SELECT fx.finish('arm', 'u1');`

// 2: the unlink RPC holds (uncommitted); the link of the same pair queues on the store row
const schedule2 = `
${open('holder', 'arm')}
SELECT fx.exec('holder', 'BEGIN');
SELECT fx.call('holder', fx.unlink_sql('${D1}', '${S1}'));
SELECT fx.send('arm', 'l2', fx.link_sql('${D1}', '${S1}'));
SELECT fx.wait_blocked('arm', 'holder');
SELECT fx.exec('holder', 'COMMIT');
SELECT fx.finish('arm', 'l2');`

// 3: D1 moves to S2 (uncommitted); D2's link of the same S2 queues
const schedule3 = `
${open('holder', 'arm')}
SELECT fx.exec('holder', 'BEGIN');
SELECT fx.call('holder', fx.link_sql('${D1}', '${S2}'));
SELECT fx.send('arm', 'l3', fx.link_sql('${D2}', '${S2}'));
SELECT fx.wait_blocked('arm', 'holder');
SELECT fx.exec('holder', 'COMMIT');
SELECT fx.finish('arm', 'l3');`

// 4: a row lock on S1; a (D1 -> S1) and b (D2 -> S2) queue behind it, a first, then it is released
const schedule4 = `
${open('holder', 'a', 'b')}
SELECT fx.exec('holder', 'BEGIN');
SELECT fx.call('holder', format('SELECT id::text FROM public.mcdo_stores WHERE id = %L FOR UPDATE', '${S1}'));
SELECT fx.send('a', 'a4', fx.link_sql('${D1}', '${S1}'));
SELECT fx.wait_blocked('a', 'holder');
SELECT fx.send('b', 'b4', fx.link_sql('${D2}', '${S2}'));
SELECT fx.wait_blocked_any('b');
SELECT fx.exec('holder', 'COMMIT');
SELECT fx.finish('a', 'a4');
SELECT fx.finish('b', 'b4');`

// 5: a row lock on D1: the move locks and writes both stores, then waits on the detachment write until lock_timeout
const schedule5 = `
${open('holder', 'arm')}
SELECT fx.exec('holder', 'BEGIN');
SELECT fx.call('holder', format('SELECT id::text FROM public.detachments WHERE id = %L FOR UPDATE', '${D1}'));
SELECT fx.send('arm', 'l5', fx.link_sql('${D1}', '${S2}'));
SELECT fx.wait_blocked('arm', 'holder');
SELECT fx.finish('arm', 'l5');
SELECT fx.exec('holder', 'COMMIT');`

export default {
  fixture,
  payload: MIG,
  arms: [
    { name: 'SMOKE: the payload loads and the function exists with its grants (service_role only)',
      setup: world,
      check: `
${assert(`to_regprocedure('public.mcdo_link_store(uuid,uuid,uuid)') IS NOT NULL`, 'smoke: the function must exist')}
${assert(`NOT has_function_privilege('anon', 'public.mcdo_link_store(uuid,uuid,uuid)', 'EXECUTE') AND NOT has_function_privilege('authenticated', 'public.mcdo_link_store(uuid,uuid,uuid)', 'EXECUTE') AND has_function_privilege('service_role', 'public.mcdo_link_store(uuid,uuid,uuid)', 'EXECUTE')`, 'smoke: EXECUTE must be service_role only')}`,
      expect: 'pass' },

    { name: '1. UNLINK DURING THE LINK: the unlink waits for the whole link, then ends with the store unlinked AND store_code NULL',
      setup: world,
      check: `
${schedule1}
${assert(`${out('u1')} = 'ok' AND ${status('u1')} = 'ok'`, 'unlink during link: the unlink must run after the link and succeed')}
${assert(`fx.s_det('${S1}') IS NULL AND fx.s_agency('${S1}') IS NULL AND fx.d_code('${D1}') IS NULL`, 'unlink during link: the store must end unlinked with the flag cleared and NO store_code left on the detachment')}`,
      expect: 'pass' },
    { name: '1. UNLINK CONTROL: the old linkOne writes (store write; unlink; late store_code write) end with the store unlinked and store_code SET',
      setup: world,
      check: `
${open('a', 'b')}
SELECT fx.exec('a', format('UPDATE public.mcdo_stores SET detachment_id = %L, agency = ''Eaglewatch'', updated_at = now() WHERE id = %L', '${D1}', '${S1}'));
SELECT fx.call('b', fx.unlink_sql('${D1}', '${S1}'));
SELECT fx.exec('a', format('UPDATE public.detachments SET store_code = %L WHERE id = %L', 'C1', '${D1}'));
${verdict(`fx.s_det('${S1}') IS NULL AND fx.d_code('${D1}') = 'C1'`, 'unlink during link: the store is unlinked but the detachment keeps its store_code', `coalesce(fx.s_det('${S1}')::text, 'null') || ' ' || coalesce(fx.d_code('${D1}'), 'null')`)}`,
      expectError: 'unlink during link: the store is unlinked but the detachment keeps its store_code' },

    { name: '2. LINK DURING THE UNLINK: the link waits behind the unlink and ends linked WITH store_code set',
      setup: world,
      check: `
${schedule2}
${assert(`${out('l2')} = 'ok' AND ${status('l2')} = 'ok'`, 'link during unlink: the link must succeed after the unlink')}
${assert(`fx.s_det('${S1}') = '${D1}' AND fx.s_agency('${S1}') = 'Eaglewatch' AND fx.d_code('${D1}') = 'C1'`, 'link during unlink: the store must end linked, flagged, with the detachment store_code set')}`,
      expect: 'pass' },

    { name: '3. ONE STORE, TWO DETACHMENTS: the second link waits, then gets store_taken and changes nothing',
      setup: world,
      check: `
${schedule3}
${assert(`${out('l3')} = 'ok' AND ${status('l3')} = 'store_taken'`, 'two links: the second must be refused with store_taken')}
${assert(`fx.s_det('${S2}') = '${D1}' AND fx.d_code('${D1}') = 'C2' AND fx.d_code('${D2}') IS NULL AND fx.s_det('${S1}') IS NULL`, 'two links: S2 stays with D1 (which moved off S1), D2 keeps no code')}`,
      expect: 'pass' },
    { name: '3. TWO LINKS CONTROL: without the row lock the second link steals the store and leaves a stale store_code on the first',
      payload: MIG_NO_LOCK,
      setup: world,
      check: `
${schedule3}
${verdict(`${status('l3')} = 'ok' AND fx.s_det('${S2}') = '${D2}' AND fx.d_code('${D1}') = 'C2'`, 'two links: both links reported ok; the store ended with D2 while D1 still carries its store_code', `${out('l3')} || ' ' || coalesce(${status('l3')}, 'null') || ' ' || coalesce(fx.s_det('${S2}')::text, 'null')`)}`,
      expectError: 'two links: both links reported ok; the store ended with D2' },

    { name: '4. OPPOSING MOVES OVER THE SAME TWO STORES: both finish (store_taken), no deadlock',
      setup: worldSwapped,
      check: `
${schedule4}
${assert(`${out('a4')} = 'ok' AND ${status('a4')} = 'store_taken' AND ${out('b4')} = 'ok' AND ${status('b4')} = 'store_taken'`, 'opposing moves: both must finish with store_taken, no deadlock error')}
${assert(`fx.s_det('${S1}') = '${D2}' AND fx.s_det('${S2}') = '${D1}' AND fx.d_code('${D1}') = 'C2' AND fx.d_code('${D2}') = 'C1'`, 'opposing moves: nothing changed')}`,
      expect: 'pass' },
    { name: '4. OPPOSING MOVES CONTROL: locking the target before the prior store deadlocks (40P01)',
      payload: MIG_TARGET_FIRST,
      setup: worldSwapped,
      check: `
${schedule4}
${verdict(`${out('a4')} = '40P01' OR ${out('b4')} = '40P01'`, 'opposing moves: one of the two links was killed as a deadlock victim', `${out('a4')} || ' ' || ${out('b4')}`)}`,
      expectError: 'opposing moves: one of the two links was killed as a deadlock victim' },

    { name: '5. LOCK WAIT PAST lock_timeout: the move fails whole (55P03) after ~5 s and nothing is half-written',
      setup: world,
      check: `
${schedule5}
${assert(`${out('l5')} = '55P03'`, 'lock timeout: the RPC must fail with lock_not_available')}
${assert(`(SELECT ms FROM fx.out WHERE step = 'l5') >= 4500`, 'lock timeout: the RPC must have waited for lock_timeout, not failed early')}
${assert(`fx.s_det('${S1}') = '${D1}' AND fx.s_agency('${S1}') = 'Eaglewatch' AND fx.s_det('${S2}') IS NULL AND fx.s_agency('${S2}') IS NULL AND fx.d_code('${D1}') = 'C1'
          AND (SELECT count(*) FROM public.mcdo_stores WHERE updated_at = '2020-01-01') = 2`, 'lock timeout: both stores and the code must be exactly as before (the store writes rolled back with the function)')}`,
      expect: 'pass' },
  ],
}
