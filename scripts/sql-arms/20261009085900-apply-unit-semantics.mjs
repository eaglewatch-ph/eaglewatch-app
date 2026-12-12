// scripts/sql-arms/20261009085900-apply-unit-semantics.mjs
// replay-ok: Disposable SQL test fixture with synthetic rows, not a migration generator.
//
// Measures what a migration "transaction unit" can rely on under Postgres 17 (prod is 17.6), before
// any batch of the admin-tier RLS rewrite is written. Not tied to a migration: it pins Postgres
// semantics and the dry-run wrapper, and its results are recorded in docs/rls/apply-path-findings.md.
// The unit under test runs in a SECOND session through dblink, so this session can observe the
// catalog afterwards (the runner pipes one psql session; a FATAL there would end the arm).
import { wrapForDryRun } from '../rls-admin-tier/dry-run-wrap.mjs'

const CONN = `'dbname=arm user=postgres password=throwaway'`

const fixture = `
CREATE EXTENSION dblink;
CREATE TABLE public.t1 (id int);
CREATE TABLE public.t2 (id int);
ALTER TABLE public.t1 ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.t2 ENABLE ROW LEVEL SECURITY;
CREATE POLICY p1 ON public.t1 FOR SELECT USING (true);
CREATE POLICY p2 ON public.t2 FOR SELECT USING (true);
CREATE TABLE public.policy_before AS
  SELECT tablename::text AS tablename, policyname::text AS policyname, qual
    FROM pg_policies WHERE schemaname = 'public';
CREATE FUNCTION public.assert_policies_unchanged(label text) RETURNS void LANGUAGE plpgsql AS $f$
DECLARE diff int;
BEGIN
  SELECT count(*) INTO diff FROM (
    (SELECT tablename::text, policyname::text, qual FROM pg_policies WHERE schemaname = 'public'
     EXCEPT SELECT tablename, policyname, qual FROM public.policy_before)
    UNION ALL
    (SELECT tablename, policyname, qual FROM public.policy_before
     EXCEPT SELECT tablename::text, policyname::text, qual FROM pg_policies WHERE schemaname = 'public')) d;
  IF diff > 0 THEN RAISE EXCEPTION '%: partial apply - % policy difference(s)', label, diff; END IF;
END $f$;
-- Runs sql in a fresh session; returns the error text ('no error' on success) and the elapsed seconds.
CREATE FUNCTION public.run_remote(sql text, OUT msg text, OUT secs numeric) LANGUAGE plpgsql AS $f$
DECLARE t0 timestamptz := clock_timestamp();
BEGIN
  BEGIN
    PERFORM dblink_exec(${CONN}, sql);
    msg := 'no error';
  -- OTHERS does not catch query_canceled (57014), which is what a forwarded statement_timeout raises;
  -- name it, or the elapsed-time and unchanged-catalog assertions never run.
  EXCEPTION
    WHEN query_canceled THEN msg := SQLERRM;
    WHEN others THEN msg := SQLERRM;
  END;
  secs := extract(epoch FROM clock_timestamp() - t0);
END $f$;
`

// A unit that rewrites both tables' policies, then runs `tail`.
const unit = (head, tail) => `DO $u$ BEGIN
  ${head}
  DROP POLICY IF EXISTS p1 ON public.t1;
  CREATE POLICY p1 ON public.t1 FOR SELECT USING (false);
  DROP POLICY IF EXISTS p2 ON public.t2;
  CREATE POLICY p2 ON public.t2 FOR SELECT USING (false);
  ${tail}
END $u$;`

const LOCK2 = `PERFORM set_config('lock_timeout', '2s', true);`
// T1, the only unit template (owner 2026-10-09), with the cap shortened to 3 s so the arm is quick. Units write 20s.
const T1 = `${LOCK2} PERFORM set_config('transaction_timeout', '3s', true);`
const SLOW = `PERFORM pg_sleep(10);`

// Asserts run_remote(sql) failed with `like` (and NOT with `unlike`), took between lo and hi seconds, and changed nothing.
const expectRemoteFailure = (sql, like, lo, hi, label, unlike = null) => `
DO $c$ DECLARE r record; BEGIN
  SELECT * INTO r FROM public.run_remote(${dq(sql)});
  IF r.msg = 'no error' THEN RAISE EXCEPTION '${label}: unit succeeded after % s but should have failed', round(r.secs, 1); END IF;
  IF r.msg NOT LIKE ${lit(like)} THEN RAISE EXCEPTION '${label}: wrong failure: %', r.msg; END IF;
  ${unlike ? `IF r.msg LIKE ${lit(unlike)} THEN RAISE EXCEPTION '${label}: forbidden outcome: %', r.msg; END IF;` : ''}
  IF r.secs < ${lo} OR r.secs > ${hi} THEN RAISE EXCEPTION '${label}: took % s, expected ${lo}-${hi}s', round(r.secs, 1); END IF;
  PERFORM public.assert_policies_unchanged('${label}');
END $c$;`

function dq(s) {
  let tag = 'q'
  while (s.includes(`$${tag}$`)) tag += 'q'
  return `$${tag}$${s}$${tag}$`
}
function lit(s) { return `'${s.replace(/'/g, "''")}'` }

export default {
  fixture,
  payload: 'SELECT 1;',
  arms: [
    {
      name: 'a unit whose last statement fails leaves zero policy change',
      check: expectRemoteFailure(unit(LOCK2, `RAISE EXCEPTION 'unit postcondition failed';`),
        '%unit postcondition failed%', 0, 5, 'atomic'),
      expect: 'pass',
    },
    {
      name: 'control: the same unit without the failure DOES change policies (the assertion is not vacuous)',
      check: `SELECT * FROM public.run_remote(${dq(unit(LOCK2, ''))}); SELECT public.assert_policies_unchanged('control');`,
      // Symmetric EXCEPT: each of the 2 rewritten policies contributes its old row and its new row.
      expectError: 'control: partial apply - 4 policy difference(s)',
    },
    {
      name: 'lock_timeout set inside the unit bounds a wait behind another session (~2s, no change)',
      check: `
SELECT dblink_connect('holder', ${CONN});
SELECT dblink_exec('holder', 'BEGIN');
SELECT dblink_exec('holder', 'LOCK TABLE public.t2 IN ACCESS SHARE MODE');
${expectRemoteFailure(unit(LOCK2, ''), '%lock timeout%', 1.5, 6, 'lock_timeout')}
SELECT dblink_exec('holder', 'ROLLBACK');`,
      expect: 'pass',
    },
    {
      // GATE: T1. transaction_timeout ends the SESSION (FATAL), which is why the unit runs through dblink.
      name: 'T1: transaction_timeout set INSIDE the unit caps a slow unit and rolls it back',
      check: expectRemoteFailure(unit(T1, SLOW), '%transaction timeout%', 2, 8, 'T1 direct'),
      expect: 'pass',
    },
    {
      // GATE: T1 through the dry-run path. Every prod dry run is a wrapped T1 unit; the cap must still fire inside
      // the wrapper's DO + EXECUTE, and the outcome must be the cap, never DRY-RUN-OK after the full sleep.
      name: 'T1 through the dry-run wrapper: the cap still fires and nothing changes',
      check: expectRemoteFailure(wrapForDryRun(unit(T1, SLOW), 'T1 slow unit'), '%transaction timeout%', 2, 8, 'T1 wrapped', '%DRY-RUN-OK%'),
      expect: 'pass',
    },
    {
      // GATE: the cap must not fire on a quick T1 unit (the arm above is not just "anything with T1 fails").
      name: 'T1 through the dry-run wrapper: a quick unit still reports DRY-RUN-OK',
      check: expectRemoteFailure(wrapForDryRun(unit(T1, ''), 'T1 quick unit'), '%DRY-RUN-OK%', 0, 5, 'T1 wrapped quick'),
      expect: 'pass',
    },
    {
      // DATA ONLY (owner 2026-10-09: not a template). Recorded in the findings doc for the owner.
      name: 'data: session-level transaction_timeout set BEFORE the unit',
      check: expectRemoteFailure(`SET transaction_timeout = '3s'; ${unit(LOCK2, SLOW)}`, '%', 2, 8, 'data session cap'),
      expect: 'pass',
    },
    {
      // DATA ONLY (owner 2026-10-09: not a template).
      name: 'data: SET LOCAL statement_timeout before a single-DO unit in an explicit transaction',
      check: expectRemoteFailure(`BEGIN; SET LOCAL statement_timeout = '3s'; ${unit(LOCK2, SLOW)} COMMIT;`,
        '%statement timeout%', 2, 8, 'data statement cap'),
      expect: 'pass',
    },
    {
      name: 'dry-run wrapper: a passing unit reports DRY-RUN-OK and changes nothing',
      check: expectRemoteFailure(wrapForDryRun(unit(LOCK2, ''), 'arm unit'), '%DRY-RUN-OK%', 0, 5, 'dry-run ok'),
      expect: 'pass',
    },
    {
      name: 'dry-run wrapper: a failing unit surfaces its own error, not DRY-RUN-OK',
      check: expectRemoteFailure(wrapForDryRun(unit(LOCK2, `RAISE EXCEPTION 'unit postcondition failed';`), 'arm unit'),
        '%unit postcondition failed%', 0, 5, 'dry-run fail'),
      expect: 'pass',
    },
    {
      name: 'dry-run wrapper: top-level DDL plus its own DO block is rolled back too (helper-unit shape)',
      check: `${expectRemoteFailure(wrapForDryRun(`CREATE FUNCTION public.dry_f() RETURNS int LANGUAGE sql AS $$ SELECT 1 $$;
DO $$ BEGIN IF to_regprocedure('public.dry_f()') IS NULL THEN RAISE EXCEPTION 'not created'; END IF; END $$;`, 'helper shape'),
        '%DRY-RUN-OK%', 0, 5, 'dry-run ddl')}
DO $c$ BEGIN IF to_regprocedure('public.dry_f()') IS NOT NULL THEN RAISE EXCEPTION 'dry run left public.dry_f behind'; END IF; END $c$;`,
      expect: 'pass',
    },
  ],
}
