// The runner's sentinel logic (scripts/lib/sql-arms-sentinel.mjs) — everything that can be proven without Docker.
// The Docker half is the self-test spec scripts/sql-arms/000-runner-sentinel-selftest.mjs.
import fs from 'node:fs'
import { describe, expect, it } from 'vitest'
import { SENTINEL_MISSING, failureGist, firstErrorBlock, judgeArm, judgeSession, makeSentinel, sentinelRan, sessionOutput, withSentinel } from '../lib/sql-arms-sentinel.mjs'

const fixed = () => { const n = [123456, 654321]; return makeSentinel(() => n.shift() as number) }
const PRODUCT = String(BigInt(123456) * BigInt(654321))          // 80779853376
const ok = (stdout: string, stderr = '', code = 0) => ({ stdout, stderr, code, timedOut: false })
const printed = (n = PRODUCT) => ` sqlarms_sentinel \n------------------\n ${n}\n(1 row)\n`
const MISSING = new RegExp(`ERROR:  ${SENTINEL_MISSING.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`)
const sess = (name: string, r: ReturnType<typeof ok>, timeout = '', bothStreams = false) => ({ name, r, timeout, bothStreams })
const REAL = (msg: string) => `psql:<stdin>:3: ERROR:  ${msg}\n`

describe('makeSentinel / withSentinel', () => {
  it('is `a::bigint * b` with two 6-digit integers; the statement never contains the product', () => {
    const s = fixed()
    expect(s.sql).toBe('SELECT 123456::bigint * 654321 AS sqlarms_sentinel;')
    expect(s.product).toBe(PRODUCT)
    expect(s.sql).not.toContain(PRODUCT)
    const r = makeSentinel()
    expect(r.a).toBeGreaterThanOrEqual(100_000); expect(r.a).toBeLessThan(1_000_000)
    expect(r.b).toBeGreaterThanOrEqual(100_000); expect(r.b).toBeLessThan(1_000_000)
  })
  it('appends a bare `;` line first, so a last statement without a semicolon cannot swallow it', () =>
    expect(withSentinel('SELECT 5', fixed())).toBe('SELECT 5\n;\nSELECT 123456::bigint * 654321 AS sqlarms_sentinel;\n'))
})

describe('sentinelRan — the PRODUCT as a whole stdout line', () => {
  const s = fixed()
  it('accepts psql\'s aligned result', () => expect(sentinelRan(printed(), s)).toBe(true))
  it('rejects an echoed statement (ECHO=all) and a printed alias — the text is there, the result is not', () => {
    expect(sentinelRan(`${s.sql}\n`, s)).toBe(false)
    expect(sentinelRan('sqlarms_sentinel\n', s)).toBe(false)
  })
  it('rejects the product as a substring of a longer number or a longer line', () => {
    expect(sentinelRan(printed(`1${PRODUCT}`), s)).toBe(false)
    expect(sentinelRan(`result: ${PRODUCT}\n`, s)).toBe(false)
  })
})

describe('sessionOutput — what the judge reads for one session', () => {
  const s = fixed()
  it('a clean session is returned unchanged (stdout only on success, as before)', () => {
    expect(sessionOutput(ok(printed(), 'NOTICE: hi\n'), '', s, false)).toBe(printed())
  })
  it('a quiet early stop (exit 0, no product) gets the sentinel-missing error', () => {
    expect(sessionOutput(ok(''), '', s, false)).toMatch(MISSING)
    expect(sessionOutput(ok(''), '', s, true)).toMatch(MISSING)
  })
  it('echoed-but-never-run is a quiet stop: stdout holds the statement text and psql\'s own non-ERROR complaint', () => {
    const r = ok(`${s.sql}\n`, 'psql:<stdin>:9: error: reached EOF without finding closing \\endif(s)\n', 3)
    expect(sessionOutput(r, '', s, false)).toMatch(MISSING)
  })
  it('the product on STDERR is not a proof (streams are judged separately)', () => {
    expect(sessionOutput(ok('', `${PRODUCT}\n`), '', s, true)).toMatch(MISSING)
  })
  it('a real ERROR (stderr) is left alone — ON_ERROR_STOP legitimately stops before the sentinel', () => {
    const out = sessionOutput(ok('', REAL('boom'), 3), '', s, false)
    expect(out).toContain('ERROR:  boom')
    expect(out).not.toMatch(MISSING)
  })
  it('a timed-out session carries its TIMEOUT error and no sentinel-missing line', () => {
    const out = sessionOutput({ stdout: '', stderr: '', code: 143, timedOut: true }, '\nERROR:  TIMEOUT: psql session exceeded 60s and was killed\n', s, false)
    expect(out).toContain('TIMEOUT')
    expect(out).not.toMatch(MISSING)
  })
  it('stdout text that merely looks like an error is marked, so no text search can take it for one', () => {
    const out = sessionOutput(ok('ERROR: expected denial\n'), '', s, false)
    expect(out).not.toMatch(/^ERROR: expected denial/m)
    expect(out).toContain('stdout> ERROR: expected denial')
  })
})

describe('judgeSession', () => {
  const s = fixed()
  it('real error comes from stderr or the timeout block only', () => {
    expect(judgeSession(ok('ERROR: x\n'), '', s, false).error).toBeNull()
    expect(judgeSession(ok('', 'ERROR: x\n'), '', s, false).error).toBeNull()                 // stderr WITHOUT the psql prefix
    expect(judgeSession(ok('', REAL('boom'), 3), '', s, false).error).toBe('ERROR:  boom')
    expect(judgeSession({ stdout: '', stderr: '', code: 143, timedOut: true }, '\nERROR:  TIMEOUT: x\n', s, false).error).toBe('ERROR:  TIMEOUT: x')
  })
  it('missing = no real error and no product', () => {
    expect(judgeSession(ok(''), '', s, false).missing).toBe(true)
    expect(judgeSession(ok(printed()), '', s, false).missing).toBe(false)
    expect(judgeSession(ok('', REAL('boom'), 3), '', s, false).missing).toBe(false)
  })
})

describe('firstErrorBlock', () => {
  it('captures a multi-line RAISE up to CONTEXT and strips the psql prefix', () =>
    expect(firstErrorBlock('psql:<stdin>:7: ERROR:  line one\nline two\nCONTEXT:  PL/pgSQL\n')).toBe('ERROR:  line one\nline two'))
  it('returns null when there is none', () => expect(firstErrorBlock('NOTICE: hi\n')).toBeNull())
})

describe('judgeArm — every session on its own', () => {
  const s = fixed()
  const clean = (name: string) => sess(name, ok(printed()))
  const quit = (name: string, bothStreams = false) => sess(name, ok(''), '', bothStreams)
  const errored = (name: string, msg: string, bothStreams = false) => sess(name, ok('', REAL(msg), 3), '', bothStreams)

  it('pass arm: all sessions clean -> ok', () =>
    expect(judgeArm({ expect: 'pass' }, [clean('single')], s)).toEqual({ ok: true, detail: 'no error' }))
  it('pass arm: a NOTICE on stderr is the detail', () =>
    expect(judgeArm({ expect: 'pass' }, [sess('single', ok(printed(), 'psql:<stdin>:2: NOTICE:  migrated 3 rows\n'))], s).detail).toBe('NOTICE:  migrated 3 rows'))
  it('pass arm: a real error fails with that error', () =>
    expect(judgeArm({ expect: 'pass' }, [errored('single', 'boom')], s)).toEqual({ ok: false, detail: 'ERROR:  boom' }))
  it('pass arm: a quiet stop fails with sentinel missing (naming the session)', () => {
    const j = judgeArm({ expect: 'pass' }, [quit('single')], s)
    expect(j.ok).toBe(false)
    expect(j.detail).toBe(`single: ${SENTINEL_MISSING}`)
  })
  it('expectError arm: matching real error -> ok; non-matching -> not ok; none -> toothless', () => {
    expect(judgeArm({ expectError: 'boom' }, [errored('single', 'boom here')], s).ok).toBe(true)
    expect(judgeArm({ expectError: 'zzz' }, [errored('single', 'boom here')], s).ok).toBe(false)
    expect(judgeArm({ expectError: 'boom' }, [clean('single')], s)).toEqual({ ok: false, detail: 'NO ERROR RAISED — this control is toothless' })
  })
  it('a self-test arm that expects `sentinel missing` is ok when a session is missing, and not ok when none is', () => {
    expect(judgeArm({ expectError: 'sentinel missing' }, [quit('single')], s).ok).toBe(true)
    expect(judgeArm({ expectError: 'sentinel missing' }, [clean('single')], s)).toEqual({ ok: false, detail: 'NO ERROR RAISED — this control is toothless' })
  })

  // R19 negative control 1: `\echo ERROR: expected denial` then `\q`, expectError 'expected denial'. The text is on STDOUT,
  // so it is not a real error; the session never ran to its end -> the arm FAILS with sentinel missing.
  it('fake-error-echo-then-quit: a stdout line that looks like the expected error is not an error; the arm FAILS with sentinel missing', () => {
    const recorded = sess('single', ok('ERROR: expected denial\n'))
    const j = judgeArm({ expectError: 'expected denial' }, [recorded], s)
    expect(j.ok).toBe(false)
    expect(j.detail).toBe(`single: ${SENTINEL_MISSING}`)
  })
  // R19 negative control 2: s1 raises the expected error, s2 quits silently -> FAIL, sentinel missing in race_s2.
  it('race-s1-errors-s2-quits: another session\'s expected error cannot excuse a session that quit; the arm FAILS with sentinel missing in race_s2', () => {
    const sessions = [clean('pre'), errored('race_s1', 'expected denial here', true), quit('race_s2', true), clean('check')]
    const j = judgeArm({ expectError: 'expected denial' }, sessions, s)
    expect(j.ok).toBe(false)
    expect(j.detail).toBe(`race_s2: ${SENTINEL_MISSING}`)
  })
  it('the same race arm passes when s2 ran to its end (the control is about the quit, not the race shape)', () =>
    expect(judgeArm({ expectError: 'expected denial' }, [clean('pre'), errored('race_s1', 'expected denial here', true), sess('race_s2', ok(printed()), '', true), clean('check')], s).ok).toBe(true))
  // Review fix: `\warn ERROR: expected denial` then `\q` writes a BARE `ERROR:` to STDERR. Only a psql-prefixed error
  // (`psql:<stdin>:N: ERROR:`, which ON_ERROR_STOP guarantees for every real server error) is real.
  it('warn-then-quit: a bare ERROR: on STDERR (no psql prefix) with no product is not an error; the arm FAILS with sentinel missing', () => {
    const j = judgeArm({ expectError: 'expected denial' }, [sess('single', ok('', 'ERROR: expected denial\n', 0))], s)
    expect(j.ok).toBe(false)
    expect(j.detail).toBe(`single: ${SENTINEL_MISSING}`)
  })
  it('a bare ERROR: on stderr does not turn a pass arm into a failure either (it is just text)', () =>
    expect(judgeArm({ expect: 'pass' }, [sess('single', ok(printed(), 'ERROR: shown by \\warn\n'))], s).ok).toBe(true))
  // Review fix: with SEVERAL real errors the expectError must match EACH, not only the first.
  it('race-s1-expected-s2-deadlock: both sessions error; the arm FAILS because race_s2 is not the expected error', () => {
    const sessions = [clean('pre'), errored('race_s1', 'expected denial here', true), errored('race_s2', 'deadlock detected', true), clean('check')]
    const j = judgeArm({ expectError: 'expected denial' }, sessions, s)
    expect(j).toEqual({ ok: false, detail: 'race_s2: ERROR:  deadlock detected' })
  })
  it('alsoExpect: a named CONSEQUENCE error in a later session is tolerated; an unnamed one, or a first error that is not expectError, is not', () => {
    const arm = { expectError: 'race did not happen', alsoExpect: ['race setup: s1 never took'] }
    const sessions = (e1: string, e2: string) => [errored('race_s1', e1, true), errored('race_s2', e2, true)]
    expect(judgeArm(arm, sessions('race did not happen: s2 never blocked', 'race setup: s1 never took the advisory lock'), s).ok).toBe(true)
    expect(judgeArm(arm, sessions('race did not happen: s2 never blocked', 'deadlock detected'), s)).toEqual({ ok: false, detail: 'race_s2: ERROR:  deadlock detected' })
    expect(judgeArm(arm, sessions('race setup: s1 never took the advisory lock', 'race did not happen'), s).ok).toBe(false)   // first error must be expectError itself
    expect(judgeArm({ ...arm, alsoExpect: 'race setup' }, sessions('race did not happen', 'race setup: x'), s).ok).toBe(true)       // a bare string works
  })
  it('race: BOTH sessions raising the expected error passes; the unexpected one may come first', () => {
    expect(judgeArm({ expectError: 'expected denial' }, [errored('race_s1', 'expected denial A', true), errored('race_s2', 'expected denial B', true)], s)).toEqual({ ok: true, detail: 'ERROR:  expected denial A' })
    expect(judgeArm({ expectError: 'expected denial' }, [errored('race_s1', 'deadlock detected', true), errored('race_s2', 'expected denial B', true)], s).detail).toBe('race_s1: ERROR:  deadlock detected')
  })
  it('the first error is taken from the real-error sessions only', () => {
    const sessions = [sess('single', ok('ERROR: decoy first\n', REAL('real one'), 3))]
    expect(judgeArm({ expectError: 'real one' }, sessions, s)).toEqual({ ok: true, detail: 'ERROR:  real one' })
  })
  const TO = '\nERROR:  TIMEOUT: race session exceeded 60s and was killed\n'
  const killed = (name: string, bothStreams = true) => sess(name, { stdout: '', stderr: '', code: 143, timedOut: true }, TO, bothStreams)
  it('race-s1-errors-s2-times-out: another session\'s expected error cannot excuse a killed session; the arm FAILS naming race_s2', () => {
    const j = judgeArm({ expectError: 'expected denial' }, [clean('pre'), errored('race_s1', 'expected denial here', true), killed('race_s2'), clean('check')], s)
    expect(j.ok).toBe(false)
    expect(j.detail).toBe('race_s2: ERROR:  TIMEOUT: race session exceeded 60s and was killed')
  })
  it('pass arm: a timed-out session fails the arm naming the session', () => {
    const j = judgeArm({ expect: 'pass' }, [killed('single', false)], s)
    expect(j.ok).toBe(false)
    expect(j.detail).toMatch(/^single: ERROR:  TIMEOUT/)
  })
  it('a timeout beats an earlier session\'s real error, whichever order the sessions ran in', () => {
    expect(judgeArm({ expectError: 'expected denial' }, [killed('race_s1'), errored('race_s2', 'expected denial here', true)], s).ok).toBe(false)
  })
  it('an arm that expects TIMEOUT itself still passes on a killed session', () =>
    expect(judgeArm({ expectError: 'TIMEOUT' }, [killed('single', false)], s).ok).toBe(true))
  it('a timeout is a real error', () => {
    const j = judgeArm({ expectError: 'TIMEOUT' }, [sess('single', { stdout: '', stderr: '', code: 143, timedOut: true }, '\nERROR:  TIMEOUT: psql session exceeded 60s and was killed\n')], s)
    expect(j.ok).toBe(true)
  })
})

// Combination rules: a missing sentinel, a real error and a timeout never excuse one another (one test per pairing).
describe('judgeArm — missing sentinel x real error x timeout never excuse one another', () => {
  const s = fixed()
  const clean = (name: string) => sess(name, ok(printed()))
  const quit = (name: string) => sess(name, ok(''), '', true)
  const errored = (name: string, msg: string) => sess(name, ok('', REAL(msg), 3), '', true)
  const TO = '\nERROR:  TIMEOUT: race session exceeded 60s and was killed\n'
  const killed = (name: string) => sess(name, { stdout: '', stderr: '', code: 143, timedOut: true }, TO, true)
  const SENT = { expectError: 'sentinel missing' }

  // INVARIANT: alsoExpect tolerates ADDITIONAL errors only; the primary expected outcome must itself be observed.
  it('alsoExpect never substitutes for the primary: a sentinel arm with NO missing session fails on a tolerated error alone (Codex recheck)', () => {
    const arm = { ...SENT, alsoExpect: 'permission denied' }
    const j = judgeArm(arm, [clean('race_s1'), errored('race_s2', 'permission denied for table example')], s)
    expect(j.ok).toBe(false)
    expect(j.detail).toBe('ERROR:  permission denied for table example')   // not "ok": the sentinel was never missing
    expect(judgeArm(arm, [clean('race_s1'), clean('race_s2')], s).ok).toBe(false)                       // nothing observed at all: toothless
    expect(judgeArm(arm, [quit('race_s1'), errored('race_s2', 'permission denied for table example')], s).ok).toBe(true)   // primary observed + tolerated extra
  })
  it('alsoExpect never substitutes for the primary: an expectError arm whose FIRST real error is only an alsoExpect fails', () => {
    const arm = { expectError: 'race did not happen', alsoExpect: 'race setup' }
    expect(judgeArm(arm, [errored('race_s1', 'race setup: s1 never took the lock'), errored('race_s2', 'race did not happen')], s).ok).toBe(false)
    expect(judgeArm(arm, [clean('race_s1'), errored('race_s2', 'race setup: s1 never took the lock')], s).ok).toBe(false)
  })

  // missing x real
  it('missing x real: an expected missing sentinel does NOT excuse another session\'s unexpected real error (Codex P2)', () => {
    const j = judgeArm(SENT, [quit('race_s1'), errored('race_s2', 'permission denied for table example')], s)
    expect(j.ok).toBe(false)
    expect(j.detail).toBe(`race_s1: ${SENTINEL_MISSING}\nrace_s2: ERROR:  permission denied for table example`)
  })
  it('missing x real: the same arm passes when the other error is a NAMED consequence (alsoExpect), and when there is none', () => {
    expect(judgeArm({ ...SENT, alsoExpect: 'permission denied' }, [quit('race_s1'), errored('race_s2', 'permission denied for table example')], s).ok).toBe(true)
    expect(judgeArm(SENT, [quit('race_s1'), clean('race_s2')], s).ok).toBe(true)
  })
  it('missing x real (reverse): a real-error arm is not excused by a quit session, even though a real error matched', () =>
    expect(judgeArm({ expectError: 'expected denial' }, [errored('race_s1', 'expected denial here'), quit('race_s2')], s).ok).toBe(false))

  // missing x timeout
  it('missing x timeout: an expected missing sentinel does NOT excuse a killed session', () => {
    const j = judgeArm(SENT, [quit('race_s1'), killed('race_s2')], s)
    expect(j.ok).toBe(false)
    expect(j.detail).toBe('race_s2: ERROR:  TIMEOUT: race session exceeded 60s and was killed')
  })
  it('missing x timeout (reverse): an expected TIMEOUT does NOT excuse a session that quit', () =>
    expect(judgeArm({ expectError: 'TIMEOUT' }, [killed('race_s1'), quit('race_s2')], s).ok).toBe(false))

  // real x timeout
  it('real x timeout: an expected real error does NOT excuse a killed session', () =>
    expect(judgeArm({ expectError: 'expected denial' }, [errored('race_s1', 'expected denial here'), killed('race_s2')], s).ok).toBe(false))
  it('real x timeout (reverse): an expected TIMEOUT does NOT excuse another session\'s unexpected real error', () => {
    const j = judgeArm({ expectError: 'TIMEOUT' }, [killed('race_s1'), errored('race_s2', 'deadlock detected')], s)
    expect(j.ok).toBe(false)
    expect(j.detail).toBe('race_s2: ERROR:  deadlock detected')
  })
})

describe('the runner routes EVERY arm session through the sentinel', () => {
  const src = fs.readFileSync(new URL('../verify-sql-arms.mjs', import.meta.url), 'utf8')
  it('no arm session uses the bare psql() / psqlRace() helpers', () => {
    expect(src).not.toMatch(/psql\('arm'/)
    expect(src).not.toMatch(/psqlRace\(/)
  })
  it('single, pre, race_s1, race_s2 and check all call armSession', () => {
    for (const n of ['single', 'pre', 'race_s1', 'race_s2', 'check']) expect(src).toMatch(new RegExp(`armSession\\('${n}'`))
    expect(src).toMatch(/appName: 'race_s1', race: true/)
    expect(src).toMatch(/appName: 'race_s2', race: true/)
  })
  it('the verdict comes from judgeArm over the recorded sessions, not from a text search', () => {
    expect(src).toMatch(/judgeArm\(arm, sessions, SENTINEL\)/)
    expect(src).not.toMatch(/out\.search\(/)
  })
})

describe('failureGist (the reason printed under a FAIL line in --all)', () => {
  const out = [
    'spec: x', '  ✓ passes the happy path', '      NOTICE:  fine',
    '  ✗ CONTROL a surviving grant is caught', '      expected an error, got none', '      second detail', '      third detail',
    '  ✓ another pass',
    '  ✗ passes born-closed', '      ERROR:  TIMEOUT: arm exceeded 60s and was killed',
    '', '1/3 arms matched.',
  ].join('\n')

  it('names every failed arm with the first lines of its detail, and no passing arm', () => {
    expect(failureGist(out)).toEqual([
      '  ✗ CONTROL a surviving grant is caught', '      expected an error, got none', '      second detail',
      '  ✗ passes born-closed', '      ERROR:  TIMEOUT: arm exceeded 60s and was killed',
    ])
  })

  it('never prints more than maxLines', () => {
    expect(failureGist(out, { maxLines: 2 })).toEqual(['  ✗ CONTROL a surviving grant is caught', '      expected an error, got none'])
  })

  it('a spec that died outside any arm falls back to its last lines (never an empty reason)', () => {
    const died = 'starting container\nError response from daemon: no space left on device\n\ncould not start postgres\n'
    expect(failureGist(died)).toEqual(['starting container', 'Error response from daemon: no space left on device', 'could not start postgres'])
  })
})
