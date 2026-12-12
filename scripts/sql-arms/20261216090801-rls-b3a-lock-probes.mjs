// scripts/sql-arms/20261216090801-rls-b3a-lock-probes.mjs
// replay-ok: Disposable SQL test fixture with synthetic rows, not a migration generator.
//
// Admin-tier batch B3a (Time and attendance, SA payroll DMC and kpi): the LOCK-CONTENTION probes and the deparse-preflight arms, split
// out of the differential (20261216090800-rls-b3a-differential.mjs) exactly as B1 and B2 did. The lock probes hold a lock from a
// second dblink session and assert that U7 (dar_entries) and U8 (dar_supervisor_coverage), the two window-flagged units, each give up
// after their ~2 s lock_timeout leaving the table's policies untouched, and that U3 (six tables) rolls back whole when blocked on its
// LAST table. Their verdict depends on WALL-CLOCK TIME and lock queueing, so it can change without any file changing: a timing /
// concurrency probe must NEVER be frozen (skipped because its inputs are unchanged). The differential is pure SQL over fixed inputs
// and may be frozen; this spec is the part that always runs. See scripts/lib/sql-arms-frozen.mjs.
//
// The preflight arms (plan F6) are the EXECUTED half of the deparse preflight (scripts/rls-admin-tier/preflight.mjs): on the fixture at
// prod's pre-batch state each unit's preflight script ends in DRY-RUN-OK; with one expected text corrupted it raises
// 'deparse mismatch' and never reaches DRY-RUN-OK; with a policy absent it raises too. A Vitest cannot run SQL, so this is where that
// is proved.
//
// The fixture is the differential's world (prod's policies on the 23 tables from docs/rls/batches/b3a.prod.json, plus the context
// tables the policies read) without the matrix machinery: no baseline capture, no mustAllow, because no arm reads the matrix.
import { readFileSync } from 'node:fs'
import b3a from '../rls-admin-tier/batches/b3a.mjs'
import { preflightSql, assertionSql, changedRows } from '../rls-admin-tier/preflight-lib.mjs'
import { fixtureSql } from '../lib/rls-differential.mjs'

const readDump = (f) => { const d = JSON.parse(readFileSync(f, 'utf8')); return typeof d.dump === 'string' ? JSON.parse(d.dump) : d }
const dump = readDump('docs/rls/batches/b3a.prod.json')
const stageB = readDump('docs/rls/batches/b3a.stage-b.json')
const TABLES = [...new Set(b3a.units.flatMap((u) => u.tables))]
const unitFile = (label) => { const u = b3a.units.find((x) => x.label === label); return `supabase/migrations/${u.stamp}_${u.slug}.sql` }
const unitText = (label) => readFileSync(unitFile(label), 'utf8')
const unitBody = (label) => unitText(label).split('-- BEGIN UNIT')[1].split('-- END UNIT')[0]
// statement_timeout: a unit that lost its lock_timeout fails in 10 s with a different message instead of hanging the arm.
// The probe's upper bound is 8 s: the ~2 s lock_timeout plus the dblink connect and the pg_policies read on a slow CI runner.
const CONN = `'dbname=arm user=postgres password=throwaway options=-cstatement_timeout=10000'`

const fixture = `CREATE EXTENSION dblink;\n` + fixtureSql({ dump, tables: TABLES, context: b3a.context.tables, batchPolicyCmds: [], extraRows: b3a.extraRows, mustAllow: [] })

// A window-flagged single-table unit: ACCESS SHARE held from a second session, the unit gives up with a lock timeout, in time, and the
// table's policies are exactly as they were.
const holdProbe = (label, table) => ({
  name: `${label} (${table}) gives up after ~2 s behind a held lock and changes nothing`,
  payload: 'SELECT 1;',
  check: `
SELECT dblink_connect('holder', ${CONN});
SELECT dblink_exec('holder', 'BEGIN');
SELECT dblink_exec('holder', 'LOCK TABLE public.${table} IN ACCESS SHARE MODE');
DO $c$ DECLARE t0 timestamptz := clock_timestamp(); msg text := 'no error'; before text; BEGIN
  SELECT string_agg(policyname || coalesce(qual, '') || coalesce(with_check, ''), '|' ORDER BY policyname) INTO before FROM pg_policies WHERE tablename = '${table}';
  IF before IS NULL THEN RAISE EXCEPTION 'no policies on ${table} before the probe (the probe would prove nothing)'; END IF;
  BEGIN PERFORM dblink_exec(${CONN}, $u$${unitBody(label)}$u$); EXCEPTION WHEN others THEN msg := SQLERRM; END;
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

// The multi-table atomicity probe: U3 holds six tables; the LAST table the unit touches (its last CREATE POLICY) is blocked, so the
// earlier tables' DROP/CREATE have already run inside the unit's transaction when the timeout fires. Nothing may stay changed.
const U3_BODY = unitBody('U3')
const U3_TABLES = b3a.units.find((u) => u.label === 'U3').tables
const lastTouched = [...U3_BODY.matchAll(/CREATE POLICY "[^"]+" ON public\."([a-z0-9_]+)"/g)].map((m) => m[1]).at(-1)
if (!U3_TABLES.includes(lastTouched)) throw new Error(`U3's last touched table ${lastTouched} is not in the unit`)

// ---- the deparse preflight arms (F6) ----
const preflight = (label) => { const rows = changedRows(dump, stageB, b3a.units.find((u) => u.label === label).tables); return { rows, sql: preflightSql(unitText(label), rows, `b3a ${label}`) } }
const corrupt = (rows, i) => rows.map((r, k) => (k === i ? { ...r, using: `${r.using ?? ''} AND false` } : r))

export default {
  fixture,
  payload: 'SELECT 1;',
  // Lock probes wait ~2 s each behind a held lock; the preflight arms apply a unit inside a rolled-back transaction. Declared at the
  // ceiling from the start, as the differential does: a hung arm still dies, and CI is ~3x slower than a local run.
  sessionTimeoutMs: 600_000,
  arms: [
    ...b3a.units.filter((u) => u.window).map((u) => holdProbe(u.label, u.tables[0])),
    {
      name: `U3 blocked on its last touched table (${lastTouched}) rolls back its earlier tables too (no partial apply), and applies once unblocked`,
      payload: 'SELECT 1;',
      check: `
SELECT dblink_connect('holder', ${CONN});
SELECT dblink_exec('holder', 'BEGIN');
SELECT dblink_exec('holder', 'LOCK TABLE public.${lastTouched} IN ACCESS SHARE MODE');
DO $c$ DECLARE t0 timestamptz := clock_timestamp(); msg text := 'no error'; before text; after_ text;
  snap text := $q$SELECT string_agg(tablename || '.' || policyname || coalesce(qual, '') || coalesce(with_check, ''), '|' ORDER BY tablename, policyname)
                  FROM pg_policies WHERE schemaname = 'public' AND tablename IN (${U3_TABLES.map((t) => `'${t}'`).join(', ')})$q$;
BEGIN
  EXECUTE snap INTO before;
  BEGIN PERFORM dblink_exec(${CONN}, $u$${U3_BODY}$u$); EXCEPTION WHEN others THEN msg := SQLERRM; END;
  IF msg NOT LIKE '%lock timeout%' THEN RAISE EXCEPTION 'expected a lock timeout, got: %', msg; END IF;
  IF clock_timestamp() - t0 < interval '1.5 seconds' THEN RAISE EXCEPTION 'gave up after only % (the lock was never contended)', clock_timestamp() - t0; END IF;
  EXECUTE snap INTO after_;
  IF after_ IS DISTINCT FROM before THEN RAISE EXCEPTION 'U3 policies changed despite the timeout (earlier tables were not rolled back)'; END IF;
  PERFORM dblink_exec('holder', 'ROLLBACK');
  PERFORM dblink_exec(${CONN}, $u$${U3_BODY}$u$);
  EXECUTE snap INTO after_;
  IF after_ IS NOT DISTINCT FROM before THEN RAISE EXCEPTION 'the unblocked U3 unit changed nothing (the rollback check above proved nothing)'; END IF;
END $c$;`,
      expect: 'pass',
    },
    // F6, executed: every unit's preflight script ends in DRY-RUN-OK on prod's pre-batch state (the unit applies, every rewritten policy's
    // collapsed text equals its stage-b text, then the wrapper rolls back). One script per unit, one transaction each.
    ...b3a.units.map((u) => ({
      name: `preflight ${u.label}: the script applies the unit, finds every rewritten policy's text equal to stage-b and ends in DRY-RUN-OK (${preflight(u.label).rows.length} policies)`,
      payload: 'SELECT 1;',
      check: preflight(u.label).sql,
      expectError: `DRY-RUN-OK: preflight b3a ${u.label}`,
    })),
    // ... with ONE expected text corrupted it raises and never reaches DRY-RUN-OK ...
    ...['U1', 'U5', 'U7'].map((label) => {
      const { rows } = preflight(label)
      const i = rows.length - 1
      return {
        name: `preflight ${label}: one corrupted expected text (${rows[i].table}.${rows[i].name}) raises 'deparse mismatch' and never reaches DRY-RUN-OK`,
        payload: 'SELECT 1;',
        check: preflightSql(unitText(label), corrupt(rows, i), `b3a ${label}`),
        expectError: `deparse mismatch: ${rows[i].table}.${rows[i].name}`,
      }
    }),
    // ... and so does a policy that is absent after the unit (here: a name the unit never creates).
    {
      name: 'preflight: an expected policy that is absent after the unit raises deparse mismatch',
      payload: 'SELECT 1;',
      check: preflightSql(unitText('U6'), [...preflight('U6').rows, { table: 'sa_soundoffs', name: 'sa_soundoffs: no such policy', using: '(true)', check: null }], 'b3a U6'),
      expectError: 'deparse mismatch: sa_soundoffs.sa_soundoffs: no such policy',
    },
    {
      name: 'preflight: the assertion block alone raises on a wrong expectation (assertionSql is not vacuous)',
      payload: 'SELECT 1;',
      check: assertionSql([{ table: 'dar_entries', name: 'dar_entries_write_admin', using: '(false)', check: '(false)' }]),
      expectError: 'deparse mismatch: dar_entries.dar_entries_write_admin',
    },
  ],
}
