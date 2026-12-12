// replay-ok: Disposable SQL test fixture, not a migration generator.
// Self-test for the runner's sentinel (scripts/lib/sql-arms-sentinel.mjs). Every arm here is about the RUNNER, not about
// any migration. The sentinel is a computed value (`<a>::bigint * <b>`), so the proof must appear as the PRODUCT on stdout.
//
// Mutation proof: make sessionOutput/judgeSession ignore the missing check and every `sentinel missing` arm below turns
// red with "NO ERROR RAISED — this control is toothless"; weaken the presence test to "stdout contains the alias" and the
// `…-but-…` arms turn red while the plain `\q` arms stay green.
//
// The two R19 negative controls (stdout text that merely LOOKS like an error; one race session raising the expected error
// while the other quits) are deliberately NOT arms here: they must FAIL, and a committed failing arm would keep `--all`
// red. They are proven Docker-free on the pure judge in scripts/__tests__/sql-arms-sentinel.test.ts.
export default {
  fixture: '',
  payload: 'SELECT 1;',
  arms: [
    // Controls: the sentinel must neither break a clean run nor hide a real error.
    { name: 'control-clean', expect: 'pass' },
    { name: 'control-no-trailing-semicolon', payload: 'SELECT 5', expect: 'pass' },
    { name: 'control-real-error',
      payload: `DO $t$ BEGIN RAISE EXCEPTION 'deliberate sentinel-selftest error'; END $t$;`,
      expectError: 'deliberate sentinel-selftest error' },
    // The silent stops: psql exits 0, prints nothing, runs nothing after the \q.
    { name: 'quit-silently', payload: `SELECT 1;\n\\q\nSELECT 2;`, expectError: 'sentinel missing' },
    { name: 'quit-before-postcondition',
      setup: '\\q',
      check: `DO $t$ BEGIN RAISE EXCEPTION 'postcondition ran'; END $t$;`,
      expectError: 'sentinel missing' },
    // Race sessions are checked one by one: s1 quits silently, s2 is fine.
    { name: 'race-session-quits', race: { s1: '\\q', s2: 'SELECT 1;' }, expectError: 'sentinel missing' },
    // The sentinel text reaches stdout WITHOUT having run. A check that looks for the text passes both; the product check does not.
    //   echo-but-skipped: ECHO=all echoes every input line, including the skipped sentinel inside an unterminated \if false.
    //     OBSERVED on postgres:17-alpine (2026-10-08): exit 3; stdout = the echoed `\if false` block INCLUDING the sentinel statement
    //     text; stderr = `psql:<stdin>:N: error: reached EOF without finding closing \endif(s)` (lowercase `error:`, so not a database
    //     ERROR). The product is never printed -> the runner's `sentinel missing`. Pinned to that text below.
    //   alias-printed-but-quit: \echo prints the alias, then \q stops.
    { name: 'echo-but-skipped', setup: '\\set ECHO all\n\\if false', expectError: 'sentinel missing' },
    { name: 'alias-printed-but-quit', setup: '\\echo sqlarms_sentinel\n\\q', expectError: 'sentinel missing' },
    // Characterisation: psql 17 answers these itself (verified on the runner image); the sentinel is the backstop if a psql ever stops doing so.
    { name: 'unterminated-quote', payload: `SELECT 'abc`, expectError: 'unterminated' },
    { name: 'unterminated-dollar-quote', payload: `DO $$ BEGIN PERFORM 1;`, expectError: 'unterminated' },
  ],
}
