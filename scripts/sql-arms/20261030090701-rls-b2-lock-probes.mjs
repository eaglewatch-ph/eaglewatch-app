// scripts/sql-arms/20261030090701-rls-b2-lock-probes.mjs
// replay-ok: Disposable SQL test fixture with synthetic rows, not a migration generator.
//
// Admin-tier batch B2 (Clients, detachments and deployment): the LOCK-CONTENTION probes, split out of the differential
// (20261030090700-rls-b2-differential.mjs) exactly as B1 did. They hold a lock from a second dblink session and assert that
// U6 (detachment_supervisors) and U7 (detachments), the two window-flagged hot tables, each give up after their ~2 s
// lock_timeout leaving the table's policies untouched, and that A2 rolls back whole when blocked on its last table
// (mcdo_store_imports) after U1..U7. Their verdict depends on WALL-CLOCK TIME and lock queueing, so it can change without any
// file changing: a timing/concurrency probe must NEVER be frozen (skipped because its inputs are unchanged). The differential
// is pure SQL over fixed inputs and may be frozen; this spec is the part that always runs. See scripts/lib/sql-arms-frozen.mjs.
//
// The fixture is the differential's world (prod's policies on the 35 tables from docs/rls/batches/b2.prod.json, plus the context
// tables the policies read) without the matrix machinery: no baseline capture, no mustAllow, because no arm reads the matrix.
import { readFileSync } from 'node:fs'
import b2 from '../rls-admin-tier/batches/b2.mjs'
import { fixtureSql } from '../lib/rls-differential.mjs'

const dump = JSON.parse(readFileSync('docs/rls/batches/b2.prod.json', 'utf8'))
const TABLES = [...new Set(b2.units.flatMap((u) => u.tables))]
const FILES = b2.units.map((u) => `supabase/migrations/${u.stamp}_${u.slug}.sql`)
const unitIx = (label) => { const i = b2.units.findIndex((u) => u.label === label); if (i < 0) throw new Error('no unit ' + label); return i }
const unitBody = (label) => readFileSync(FILES[unitIx(label)], 'utf8').split('-- BEGIN UNIT')[1].split('-- END UNIT')[0]
const U6 = unitBody('U6')
const U7 = unitBody('U7')
const A2_UNIT = unitBody('A2')
const A2_IX = unitIx('A2')
const A2_TABLES = b2.units[A2_IX].tables
const ALL_BUT_A2 = FILES.filter((_, i) => i !== A2_IX).map((f) => readFileSync(f, 'utf8')).join('\n')
// statement_timeout: a unit that lost its lock_timeout fails in 10 s with a different message instead of hanging the arm.
// The probe's upper bound is 8 s: the ~2 s lock_timeout plus the dblink connect and the pg_policies read on a slow CI runner.
const CONN = `'dbname=arm user=postgres password=throwaway options=-cstatement_timeout=10000'`

const fixture = `CREATE EXTENSION dblink;\n` + fixtureSql({ dump, tables: TABLES, context: b2.context.tables, batchPolicyCmds: [], extraRows: b2.extraRows, mustAllow: [] })

// U6 / U7: one hot table each, ACCESS SHARE held from a second session, the unit gives up with a lock timeout, in time, and the
// table's policies are exactly as they were.
const holdProbe = (label, unit, table) => ({
  name: `${label} (${table}) gives up after ~2 s behind a held lock and changes nothing`,
  payload: 'SELECT 1;',
  check: `
SELECT dblink_connect('holder', ${CONN});
SELECT dblink_exec('holder', 'BEGIN');
SELECT dblink_exec('holder', 'LOCK TABLE public.${table} IN ACCESS SHARE MODE');
DO $c$ DECLARE t0 timestamptz := clock_timestamp(); msg text := 'no error'; before text; BEGIN
  SELECT string_agg(policyname || coalesce(qual, '') || coalesce(with_check, ''), '|' ORDER BY policyname) INTO before FROM pg_policies WHERE tablename = '${table}';
  IF before IS NULL THEN RAISE EXCEPTION 'no policies on ${table} before the probe (the probe would prove nothing)'; END IF;
  BEGIN PERFORM dblink_exec(${CONN}, $u$${unit}$u$); EXCEPTION WHEN others THEN msg := SQLERRM; END;
  IF msg NOT LIKE '%lock timeout%' THEN RAISE EXCEPTION 'expected a lock timeout, got: %', msg; END IF;
  IF clock_timestamp() - t0 > interval '8 seconds' THEN RAISE EXCEPTION 'waited % (lock_timeout not applied)', clock_timestamp() - t0; END IF;
  IF clock_timestamp() - t0 < interval '1.5 seconds' THEN RAISE EXCEPTION 'gave up after only % (the lock was never contended)', clock_timestamp() - t0; END IF;
  IF (SELECT string_agg(policyname || coalesce(qual, '') || coalesce(with_check, ''), '|' ORDER BY policyname) FROM pg_policies WHERE tablename = '${table}') IS DISTINCT FROM before THEN
    RAISE EXCEPTION '${table} policies changed despite the timeout';
  END IF;
END $c$;
SELECT dblink_exec('holder', 'ROLLBACK');`,
  expect: 'pass',
})

export default {
  fixture,
  payload: 'SELECT 1;',
  arms: [
    holdProbe('U6', U6, 'detachment_supervisors'),
    holdProbe('U7', U7, 'detachments'),
    {
      name: 'A2 blocked on its last table (mcdo_store_imports) rolls back its earlier tables too (no partial apply), and applies once unblocked',
      payload: ALL_BUT_A2,
      check: `
SELECT dblink_connect('holder', ${CONN});
SELECT dblink_exec('holder', 'BEGIN');
SELECT dblink_exec('holder', 'LOCK TABLE public.${A2_TABLES[A2_TABLES.length - 1]} IN ACCESS SHARE MODE');
DO $c$ DECLARE t0 timestamptz := clock_timestamp(); msg text := 'no error'; before text; after_ text;
  snap text := $q$SELECT string_agg(tablename || '.' || policyname || coalesce(qual, '') || coalesce(with_check, ''), '|' ORDER BY tablename, policyname)
                  FROM pg_policies WHERE schemaname = 'public' AND tablename IN (${A2_TABLES.map((t) => `'${t}'`).join(', ')})$q$;
BEGIN
  EXECUTE snap INTO before;
  BEGIN PERFORM dblink_exec(${CONN}, $u$${A2_UNIT}$u$); EXCEPTION WHEN others THEN msg := SQLERRM; END;
  IF msg NOT LIKE '%lock timeout%' THEN RAISE EXCEPTION 'expected a lock timeout, got: %', msg; END IF;
  IF clock_timestamp() - t0 < interval '1.5 seconds' THEN RAISE EXCEPTION 'gave up after only % (the lock was never contended)', clock_timestamp() - t0; END IF;
  EXECUTE snap INTO after_;
  IF after_ IS DISTINCT FROM before THEN RAISE EXCEPTION 'A2 policies changed despite the timeout (earlier tables were not rolled back)'; END IF;
  PERFORM dblink_exec('holder', 'ROLLBACK');
  PERFORM dblink_exec(${CONN}, $u$${A2_UNIT}$u$);
  EXECUTE snap INTO after_;
  IF after_ IS NOT DISTINCT FROM before THEN RAISE EXCEPTION 'the unblocked A2 unit changed nothing (the rollback check above proved nothing)'; END IF;
END $c$;`,
      expect: 'pass',
    },
  ],
}
