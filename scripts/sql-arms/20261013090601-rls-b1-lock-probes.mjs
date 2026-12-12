// scripts/sql-arms/20261013090601-rls-b1-lock-probes.mjs
// replay-ok: Disposable SQL test fixture with synthetic rows, not a migration generator.
//
// Admin-tier batch B1 (People and HR): the two LOCK-CONTENTION probes, split out of 20261013090600-rls-b1-differential.mjs.
// They hold a lock from a second dblink session and assert that a unit gives up after its ~2 s lock_timeout (U6 on employees)
// and that A1 rolls back whole when blocked on its last table. Their verdict depends on WALL-CLOCK TIME and lock queueing, so
// it can change without any file changing: a timing/concurrency probe must NEVER be frozen (skipped because its inputs are
// unchanged). The differential is pure SQL over fixed inputs and may be frozen; this spec is the part that always runs.
// See scripts/lib/sql-arms-frozen.mjs.
//
// The fixture is the differential's world (prod's policies on the 37 tables from docs/rls/batches/b1.prod.json) without the
// matrix machinery: no baseline capture, no extra rows, no mustAllow, because neither arm reads the matrix. The A1 arm applies
// the six other units first, so the full table set is needed; the arm text is byte-identical to the differential's former arms.
import { readFileSync } from 'node:fs'
import b1 from '../rls-admin-tier/batches/b1.mjs'
import { fixtureSql } from '../lib/rls-differential.mjs'

const dump = JSON.parse(readFileSync('docs/rls/batches/b1.prod.json', 'utf8'))
const TABLES = [...new Set(b1.units.flatMap((u) => u.tables))]
const FILES = b1.units.map((u) => `supabase/migrations/${u.stamp}_${u.slug}.sql`)
const unitIx = (label) => { const i = b1.units.findIndex((u) => u.label === label); if (i < 0) throw new Error('no unit ' + label); return i }
const unitBody = (label) => readFileSync(FILES[unitIx(label)], 'utf8').split('-- BEGIN UNIT')[1].split('-- END UNIT')[0]
const U6 = unitBody('U6')
const A1_UNIT = unitBody('A1')
const A1_IX = unitIx('A1')
const ALL_BUT_A1 = FILES.filter((_, i) => i !== A1_IX).map((f) => readFileSync(f, 'utf8')).join('\n')
// statement_timeout: a unit that lost its lock_timeout fails in 10 s with a different message instead of hanging the arm
const CONN = `'dbname=arm user=postgres password=throwaway options=-cstatement_timeout=10000'`

const fixture = `CREATE EXTENSION dblink;\n` + fixtureSql({ dump, tables: TABLES, batchPolicyCmds: [], extraRows: b1.extraRows, mustAllow: [] })

export default {
  fixture,
  payload: 'SELECT 1;',
  arms: [
    {
      name: 'U6 (employees) gives up after ~2 s behind a held lock and changes nothing',
      payload: 'SELECT 1;',
      check: `
SELECT dblink_connect('holder', ${CONN});
SELECT dblink_exec('holder', 'BEGIN');
SELECT dblink_exec('holder', 'LOCK TABLE public.employees IN ACCESS SHARE MODE');
DO $c$ DECLARE t0 timestamptz := clock_timestamp(); msg text := 'no error'; before text; BEGIN
  SELECT string_agg(policyname || coalesce(qual, '') || coalesce(with_check, ''), '|' ORDER BY policyname) INTO before FROM pg_policies WHERE tablename = 'employees';
  BEGIN PERFORM dblink_exec(${CONN}, $u$${U6}$u$); EXCEPTION WHEN others THEN msg := SQLERRM; END;
  IF msg NOT LIKE '%lock timeout%' THEN RAISE EXCEPTION 'expected a lock timeout, got: %', msg; END IF;
  IF clock_timestamp() - t0 > interval '6 seconds' THEN RAISE EXCEPTION 'waited % (lock_timeout not applied)', clock_timestamp() - t0; END IF;
  IF clock_timestamp() - t0 < interval '1.5 seconds' THEN RAISE EXCEPTION 'gave up after only % (the lock was never contended)', clock_timestamp() - t0; END IF;
  IF (SELECT string_agg(policyname || coalesce(qual, '') || coalesce(with_check, ''), '|' ORDER BY policyname) FROM pg_policies WHERE tablename = 'employees') IS DISTINCT FROM before THEN
    RAISE EXCEPTION 'employees policies changed despite the timeout';
  END IF;
END $c$;
SELECT dblink_exec('holder', 'ROLLBACK');`,
      expect: 'pass',
    },
    {
      name: 'A1 blocked on its last table rolls back its earlier tables too (no partial apply), and applies once unblocked',
      payload: ALL_BUT_A1,
      check: `
SELECT dblink_connect('holder', ${CONN});
SELECT dblink_exec('holder', 'BEGIN');
SELECT dblink_exec('holder', 'LOCK TABLE public.website_inquiries IN ACCESS SHARE MODE');
DO $c$ DECLARE t0 timestamptz := clock_timestamp(); msg text := 'no error'; before text; after_ text;
  snap text := $q$SELECT string_agg(tablename || '.' || policyname || coalesce(qual, '') || coalesce(with_check, ''), '|' ORDER BY tablename, policyname)
                  FROM pg_policies WHERE schemaname = 'public' AND tablename IN ('employees_name_audit', 'website_leads_trash', 'website_applications', 'website_inquiries')$q$;
BEGIN
  EXECUTE snap INTO before;
  BEGIN PERFORM dblink_exec(${CONN}, $u$${A1_UNIT}$u$); EXCEPTION WHEN others THEN msg := SQLERRM; END;
  IF msg NOT LIKE '%lock timeout%' THEN RAISE EXCEPTION 'expected a lock timeout, got: %', msg; END IF;
  IF clock_timestamp() - t0 < interval '1.5 seconds' THEN RAISE EXCEPTION 'gave up after only % (the lock was never contended)', clock_timestamp() - t0; END IF;
  EXECUTE snap INTO after_;
  IF after_ IS DISTINCT FROM before THEN RAISE EXCEPTION 'A1 policies changed despite the timeout (earlier tables were not rolled back)'; END IF;
  PERFORM dblink_exec('holder', 'ROLLBACK');
  PERFORM dblink_exec(${CONN}, $u$${A1_UNIT}$u$);
  EXECUTE snap INTO after_;
  IF after_ IS NOT DISTINCT FROM before THEN RAISE EXCEPTION 'the unblocked A1 unit changed nothing (the rollback check above proved nothing)'; END IF;
END $c$;`,
      expect: 'pass',
    },
  ],
}
