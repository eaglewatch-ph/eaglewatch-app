import { describe, it, expect } from 'vitest'
import {
  decideRollbackAlert,
  buildRollbackAlertMessage,
  computeBreakdownDelta,
  breakdownFromRpc,
  parseStoredBreakdown,
  trackWalsenders,
  type RollbackBreakdown,
  type Walsender,
  RATIO_PCT,
  MIN_ROLLBACKS,
  FLOOD_ROLLBACKS,
  type TxnSample,
} from '../rollback-ratio'

const T0 = '2026-09-11T04:00:00.000Z'
const T1 = '2026-09-11T05:00:00.000Z' // +60 min

const sample = (at: string, commits: number, rollbacks: number, statsReset: string | null = null): TxnSample => ({
  at,
  commits,
  rollbacks,
  statsReset,
})

describe('decideRollbackAlert — it never fires when it cannot know', () => {
  it('does not fire on the first run', () => {
    const v = decideRollbackAlert(null, sample(T1, 1000, 1000))
    expect(v).toMatchObject({ fire: false, reason: 'first-sample', ratioPct: null })
  })

  it('does not fire across a stats_reset change', () => {
    const prev = sample(T0, 5_000_000, 300_000_000, null)
    const now = sample(T1, 10, 999_999, '2026-09-11T04:30:00.000Z')
    expect(decideRollbackAlert(prev, now)).toMatchObject({ fire: false, reason: 'counters-reset' })
  })

  it('does not fire when a counter went BACKWARDS (reset without stats_reset moving)', () => {
    const prev = sample(T0, 5_000_000, 300_000_000)
    expect(decideRollbackAlert(prev, sample(T1, 10, 20))).toMatchObject({
      fire: false,
      reason: 'counters-reset',
    })
    // Only commits regressing is equally suspect.
    expect(decideRollbackAlert(prev, sample(T1, 10, 300_000_000))).toMatchObject({
      fire: false,
      reason: 'counters-reset',
    })
  })

  it('handles a window with no transactions at all without dividing by zero', () => {
    const prev = sample(T0, 100, 100)
    const v = decideRollbackAlert(prev, sample(T1, 100, 100))
    expect(v).toMatchObject({ fire: false, reason: 'below-threshold', ratioPct: 0 })
    expect(Number.isFinite(v.ratioPct as number)).toBe(true)
  })

  it('does not crash on a zero or reversed elapsed time', () => {
    const prev = sample(T1, 100, 100)
    expect(decideRollbackAlert(prev, sample(T1, 200, 100)).minutes).toBe(0)
    expect(decideRollbackAlert(prev, sample(T0, 200, 100)).minutes).toBe(0)
  })
})

describe('decideRollbackAlert — measured reality', () => {
  // The real numbers from 2026-09-11: 280 rollbacks / 15,785 commits over 83 min.
  it('stays silent at the measured NORMAL rate (1.74%)', () => {
    const prev = sample(T0, 5_040_721, 304_792_558)
    const now = sample(T1, 5_040_721 + 15_785, 304_792_558 + 280)
    const v = decideRollbackAlert(prev, now)
    expect(v.fire).toBe(false)
    expect(v.reason).toBe('below-threshold')
    expect(v.ratioPct).toBeLessThan(2)
  })

  // The incident: ~360,000 rollbacks/hour at 98.5%.
  it('fires at the INCIDENT rate', () => {
    const prev = sample(T0, 5_000_000, 300_000_000)
    const now = sample(T1, 5_000_000 + 5_500, 300_000_000 + 360_000)
    const v = decideRollbackAlert(prev, now)
    expect(v.fire).toBe(true)
    expect(v.ratioPct).toBeGreaterThan(95)
  })
})

describe('decideRollbackAlert — the two arms', () => {
  it('needs BOTH the ratio and the floor', () => {
    // 100% ratio but only 10 rollbacks — a near-idle database, not an incident.
    const quiet = decideRollbackAlert(sample(T0, 0, 0), sample(T1, 0, 10))
    expect(quiet).toMatchObject({ fire: false, reason: 'below-threshold', ratioPct: 100 })

    // Over the floor but a healthy ratio.
    const busy = decideRollbackAlert(sample(T0, 0, 0), sample(T1, 100_000, MIN_ROLLBACKS + 1))
    expect(busy.fire).toBe(false)
    expect(busy.ratioPct).toBeLessThan(RATIO_PCT)
  })

  it('fires on the ratio arm exactly at the thresholds', () => {
    // 600 rollbacks / 2400 commits = 20.0% — both conditions met at the boundary.
    const v = decideRollbackAlert(sample(T0, 0, 0), sample(T1, 2_400, 600))
    expect(v).toMatchObject({ fire: true, reason: 'ratio' })
    expect(v.ratioPct).toBeCloseTo(20, 5)
  })

  it('fires on the flood arm regardless of a healthy ratio', () => {
    // 1% ratio — well under RATIO_PCT — but a huge absolute volume.
    const v = decideRollbackAlert(sample(T0, 0, 0), sample(T1, 10_000_000, FLOOD_ROLLBACKS))
    expect(v).toMatchObject({ fire: true, reason: 'flood' })
    expect(v.ratioPct).toBeLessThan(RATIO_PCT)
  })

  it('reports the deltas it judged on', () => {
    const v = decideRollbackAlert(sample(T0, 1_000, 2_000), sample(T1, 1_100, 3_000))
    expect(v.commitDelta).toBe(100)
    expect(v.rollbackDelta).toBe(1_000)
    expect(v.minutes).toBe(60)
  })
})

describe('buildRollbackAlertMessage', () => {
  it('names the ratio and the counts in the ratio case', () => {
    const v = decideRollbackAlert(sample(T0, 0, 0), sample(T1, 2_400, 600))
    const { title, body } = buildRollbackAlertMessage(v)
    expect(title).toContain('20.0%')
    expect(body).toContain('600')
    expect(body).toContain('3,000') // total transactions
    expect(body).toContain('60 min')
  })

  it('leads with the volume in the flood case', () => {
    const v = decideRollbackAlert(sample(T0, 0, 0), sample(T1, 10_000_000, FLOOD_ROLLBACKS))
    expect(buildRollbackAlertMessage(v).title).toMatch(/rollback flood/i)
  })

  it('tells the reader where to look', () => {
    const v = decideRollbackAlert(sample(T0, 0, 0), sample(T1, 2_400, 600))
    const { body } = buildRollbackAlertMessage(v)
    expect(body).toContain('pg_stat_activity')
    expect(body).toContain('40001')
  })
})

// ── Who rolled back (issue #2410) ───────────────────────────────────────────

const RESET = '2026-11-17T12:42:00.000Z'
const bd = (byRole: Record<string, number>, over: Partial<RollbackBreakdown> = {}): RollbackBreakdown => ({
  statementsAvailable: true,
  statementsReset: RESET,
  statementsDealloc: 0,
  byRole,
  sessionsAbandoned: 4,
  sessionsFatal: 0,
  sessionsKilled: 0,
  ...over,
})
const withBd = (s: TxnSample, b: RollbackBreakdown | null | undefined): TxnSample => ({ ...s, breakdown: b })

describe('computeBreakdownDelta', () => {
  it('splits the rollback delta into per-role statements and the part with no ROLLBACK statement', () => {
    // Catches the 11-20 mystery staying invisible: 10,000 rolled back but only 5,400 via a statement.
    const prev = withBd(sample(T0, 0, 0), bd({ service_role: 100, authenticated: 50, authenticator: 10 }))
    const now = withBd(
      sample(T1, 0, 10_000),
      bd({ service_role: 5_200, authenticated: 350, authenticator: 10 }, { sessionsAbandoned: 6, sessionsKilled: 2 }),
    )
    const { breakdown, reason } = computeBreakdownDelta(prev, now, 10_000)
    expect(reason).toBeNull()
    expect(breakdown?.byRole).toEqual([
      { role: 'service_role', delta: 5_100 },
      { role: 'authenticated', delta: 300 },
    ]) // authenticator moved by 0: dropped
    expect(breakdown?.explicitTotal).toBe(5_400)
    expect(breakdown?.withoutStatement).toBe(4_600)
    expect(breakdown).toMatchObject({ sessionsAbandoned: 2, sessionsFatal: 0, sessionsKilled: 2 })
  })

  it('clamps withoutStatement at 0 when statements outnumber xact_rollback (counters read at different instants)', () => {
    const prev = withBd(sample(T0, 0, 0), bd({ a: 0 }))
    const now = withBd(sample(T1, 0, 90), bd({ a: 100 }))
    expect(computeBreakdownDelta(prev, now, 90).breakdown?.withoutStatement).toBe(0)
  })

  it('keeps the top 5 roles and folds the rest into others', () => {
    const roles = ['a', 'b', 'c', 'd', 'e', 'f', 'g']
    const prev = withBd(sample(T0, 0, 0), bd({}))
    const now = withBd(sample(T1, 0, 100), bd(Object.fromEntries(roles.map((r, i) => [r, 10 + i]))))
    const { breakdown } = computeBreakdownDelta(prev, now, 100)
    expect(breakdown?.byRole.map((r) => r.role)).toEqual(['g', 'f', 'e', 'd', 'c'])
    expect(breakdown?.others).toBe(11 + 10) // b + a
  })

  it('a role that first appears this hour counts from zero', () => {
    const prev = withBd(sample(T0, 0, 0), bd({ service_role: 5 }))
    const now = withBd(sample(T1, 0, 50), bd({ service_role: 5, postgres: 7 }))
    expect(computeBreakdownDelta(prev, now, 50).breakdown?.byRole).toEqual([{ role: 'postgres', delta: 7 }])
  })

  it('says unavailable, not garbage, when pg_stat_statements was reset between samples', () => {
    // A reset restarts every per-role count at 0: the naive delta would be negative or tiny and wrongly name a role.
    const prev = withBd(sample(T0, 0, 0), bd({ service_role: 18_000 }))
    const now = withBd(sample(T1, 0, 900), bd({ service_role: 40 }, { statementsReset: '2026-11-20T10:00:00.000Z' }))
    const out = computeBreakdownDelta(prev, now, 900)
    expect(out.breakdown).toBeNull()
    expect(out.reason).toMatch(/reset/)
  })

  it('declines when pg_stat_statements evicted entries between samples, even though no count went backwards', () => {
    // An evicted statement re-appears from 0: 100 -> evicted -> 150 new rollbacks reads as +50 and would call the other 100 'no ROLLBACK statement'.
    const prev = withBd(sample(T0, 0, 0), bd({ service_role: 100 }))
    const now = withBd(sample(T1, 0, 200), bd({ service_role: 150 }, { statementsDealloc: 1 }))
    const out = computeBreakdownDelta(prev, now, 200)
    expect(out.breakdown).toBeNull()
    expect(out.reason).toMatch(/evicted/)
    // an older stored sample with no dealloc field reads as null and declines once, like a changed stats_reset
    const old = parseStoredBreakdown({ statementsAvailable: true, statementsReset: RESET, byRole: { service_role: 100 }, sessionsAbandoned: 4, sessionsFatal: 0, sessionsKilled: 0 })
    expect(computeBreakdownDelta(withBd(sample(T0, 0, 0), old), withBd(sample(T1, 0, 200), bd({ service_role: 150 })), 200).breakdown).toBeNull()
  })

  it('says unavailable when any role count went backwards without a visible reset', () => {
    const prev = withBd(sample(T0, 0, 0), bd({ service_role: 500 }))
    const now = withBd(sample(T1, 0, 900), bd({ service_role: 40 }))
    expect(computeBreakdownDelta(prev, now, 900).breakdown).toBeNull()
  })

  it('says unavailable when a session counter went backwards', () => {
    const prev = withBd(sample(T0, 0, 0), bd({}, { sessionsFatal: 9 }))
    const now = withBd(sample(T1, 0, 900), bd({}, { sessionsFatal: 1 }))
    expect(computeBreakdownDelta(prev, now, 900).breakdown).toBeNull()
  })

  it('does not crash on an old (pre-change) previous sample that has no breakdown', () => {
    const out = computeBreakdownDelta(sample(T0, 0, 0), withBd(sample(T1, 0, 900), bd({ a: 1 })), 900)
    expect(out.breakdown).toBeNull()
    expect(out.reason).toMatch(/previous/)
  })

  it('says unavailable when the RPC failed this hour, and when pg_stat_statements is not installed (local/CI)', () => {
    const prev = withBd(sample(T0, 0, 0), bd({ a: 1 }))
    expect(computeBreakdownDelta(prev, sample(T1, 0, 900), 900).breakdown).toBeNull()
    const none = bd({}, { statementsAvailable: false, statementsReset: null, statementsDealloc: null })
    const out = computeBreakdownDelta(withBd(sample(T0, 0, 0), none), withBd(sample(T1, 0, 900), none), 900)
    expect(out.breakdown).toBeNull()
    expect(out.reason).toMatch(/pg_stat_statements/)
  })
})

describe('breakdown parsing', () => {
  it('coerces bigint strings from the RPC (string concatenation would make every delta garbage)', () => {
    const b = breakdownFromRpc({
      statements_available: true,
      statements_reset: RESET,
      statements_dealloc: '0',
      by_role: { service_role: '18137', authenticated: 3326 },
      sessions_abandoned: '4',
      sessions_fatal: 0,
      sessions_killed: '0',
    })
    expect(b).toMatchObject({ byRole: { service_role: 18_137, authenticated: 3_326 }, statementsDealloc: 0, sessionsAbandoned: 4, statementsAvailable: true })
  })

  it('rejects a malformed RPC answer instead of storing NaN', () => {
    expect(breakdownFromRpc({ by_role: { a: 'x' }, sessions_abandoned: 1, sessions_fatal: 1, sessions_killed: 1 })).toBeNull()
    expect(breakdownFromRpc(null)).toBeNull()
  })

  it('treats a stored sample from before this change as having no breakdown', () => {
    expect(parseStoredBreakdown(undefined)).toBeNull()
    const b = bd({ service_role: 3 })
    expect(parseStoredBreakdown(JSON.parse(JSON.stringify(b)))).toEqual({ ...b, xmax: null, walsenders: null }) // absent = unknown, never an error
  })
})

describe('buildRollbackAlertMessage — the who block', () => {
  const verdict = decideRollbackAlert(sample(T0, 0, 0), sample(T1, 2_400, 10_000))

  it('names the roles, the no-statement remainder and the session deltas', () => {
    const prev = withBd(sample(T0, 0, 0), bd({ service_role: 100 }))
    const now = withBd(sample(T1, 2_400, 10_000), bd({ service_role: 5_200, authenticated: 300 }, { sessionsAbandoned: 5 }))
    const { body } = buildRollbackAlertMessage(verdict, computeBreakdownDelta(prev, now, verdict.rollbackDelta))
    expect(body).toContain('Who rolled back (explicit ROLLBACK/ABORT): service_role 5,100 · authenticated 300')
    expect(body).toContain('Ended with no ROLLBACK statement at all (autocommit errors, dropped connections): 4,600')
    expect(body).toContain('`authenticator` = API requests that hit a database error')
    expect(body).toContain('a named role = that client itself sent ROLLBACK (deliberately, or cleaning up after an error).')
    expect(body).toContain('Sessions abandoned +1, fatal +0, killed +0')
  })

  it('states why when the breakdown is unavailable, and still carries the core alert text', () => {
    const outcome = computeBreakdownDelta(sample(T0, 0, 0), sample(T1, 2_400, 10_000), verdict.rollbackDelta)
    const { body } = buildRollbackAlertMessage(verdict, outcome)
    expect(body).toContain('Who rolled back: not available.')
    expect(body).toContain('pg_stat_activity')
  })

  it('is unchanged when no breakdown outcome is passed', () => {
    expect(buildRollbackAlertMessage(verdict).body).not.toContain('Who rolled back')
  })
})

// ── Realtime replication tally (issue #2410) ────────────────────────────────

const WS_START = '2026-11-28T00:10:00.000Z'
const ws = (over: Partial<Walsender> = {}): Walsender => ({
  pid: 268825,
  backendStart: WS_START,
  appName: 'realtime_replication_connection',
  xmaxBase: 3_471_900,
  commitsBase: 0,
  ...over,
})
const withRepl = (s: TxnSample, xmax: number | null, walsenders: Walsender[] | null, byRole: Record<string, number> = {}): TxnSample => ({
  ...s,
  breakdown: bd(byRole, { xmax, walsenders }),
})
const untrackedWs = (over: Partial<Walsender> = {}) => ws({ xmaxBase: null, commitsBase: null, ...over })

describe('decideRollbackAlert — the Realtime walsender tally', () => {
  const prev = withRepl(sample(T0, 0, 0), 3_480_000, [ws()])

  it('does NOT fire when the hour\'s rollbacks are the walsender flushing on exit (the 2026-11 false alarm)', () => {
    // Without the allowance 13,400 / 33,400 = 40% over the floor: fires 'ratio'.
    const now = withRepl(sample(T1, 20_000, 13_400), 3_485_000, [])
    expect(decideRollbackAlert({ ...prev, breakdown: bd({}, { xmax: 3_480_000, walsenders: [ws()] }) }, sample(T1, 20_000, 13_400)).fire).toBe(true)
    const v = decideRollbackAlert(prev, now)
    expect(v).toMatchObject({
      fire: false,
      reason: 'below-threshold',
      rawRollbackDelta: 13_400,
      replicationAllowance: 13_100, // 3_485_000 - 3_471_900
      rollbackDelta: 300,
      replicationSessionsEnded: 1,
      replicationSessionsUntracked: 0,
    })
  })

  it('still fires a real flood that lands in the same window as the session exit', () => {
    const v = decideRollbackAlert(prev, withRepl(sample(T1, 20_000, 360_000), 3_485_000, []))
    expect(v).toMatchObject({ fire: true, reason: 'flood', rollbackDelta: 346_900, rawRollbackDelta: 360_000 })
  })

  it('fires on the remainder when the tally is above the allowance', () => {
    const p = withRepl(sample(T0, 0, 0), 3_480_000, [ws({ xmaxBase: 3_478_000 })])
    const v = decideRollbackAlert(p, withRepl(sample(T1, 10_000, 9_000), 3_480_000, []))
    expect(v).toMatchObject({ fire: true, reason: 'ratio', replicationAllowance: 2_000, rollbackDelta: 7_000 })
    expect(v.ratioPct).toBeCloseTo((7_000 / 17_000) * 100, 5)
  })

  it('never sets aside more than the raw delta', () => {
    const v = decideRollbackAlert(prev, withRepl(sample(T1, 20_000, 100), 3_485_000, []))
    expect(v).toMatchObject({ rollbackDelta: 0, replicationAllowance: 100, fire: false })
  })

  it('sets nothing aside while the walsender is still connected', () => {
    const now = withRepl(sample(T1, 20_000, 13_400), 3_485_000, [ws()])
    expect(decideRollbackAlert(prev, now)).toMatchObject({ fire: true, replicationAllowance: 0, replicationSessionsEnded: 0 })
  })

  it('an ended session with an untracked start adds nothing and is reported', () => {
    const p = withRepl(sample(T0, 0, 0), 3_480_000, [untrackedWs()])
    const v = decideRollbackAlert(p, withRepl(sample(T1, 20_000, 13_400), 3_485_000, []))
    expect(v).toMatchObject({ fire: true, replicationAllowance: 0, replicationSessionsEnded: 1, replicationSessionsUntracked: 1 })
  })

  it('a pid reused with a new backend_start is a different session (the old one ended)', () => {
    const now = withRepl(sample(T1, 20_000, 13_400), 3_485_000, [ws({ backendStart: '2026-11-28T04:00:00.000Z', xmaxBase: 3_484_000 })])
    expect(decideRollbackAlert(prev, now)).toMatchObject({ replicationSessionsEnded: 1, replicationAllowance: 13_100 })
  })

  it('a write-then-rollback storm inflates xids but not commits, so it is NOT set aside in a walsender-exit window', () => {
    // 60,000 transactions wrote and rolled back: xmax rose by 60,200 since the base, commits by only 1,000.
    // Setting aside the xid count (60,200) would net the storm to zero and return below-threshold.
    const p = withRepl(sample(T0, 0, 0), 3_480_000, [ws({ xmaxBase: 3_480_000 })])
    const v = decideRollbackAlert(p, withRepl(sample(T1, 1_000, 60_200), 3_540_200, []))
    expect(v).toMatchObject({ fire: true, reason: 'flood', replicationAllowance: 1_000, rollbackDelta: 59_200 })
  })

  it('never sets aside rollbacks that explicit ROLLBACK statements account for', () => {
    // 13,400 rolled back, 13,000 of them by service_role's own ROLLBACK statements: at most 400 can be the walsender's.
    const p = withRepl(sample(T0, 0, 0), 3_480_000, [ws()], { service_role: 0 })
    const v = decideRollbackAlert(p, withRepl(sample(T1, 20_000, 13_400), 3_485_000, [], { service_role: 13_000 }))
    expect(v).toMatchObject({ fire: true, reason: 'ratio', replicationAllowance: 400, rollbackDelta: 13_000, replicationWithheld: false })
  })

  it('withholds the allowance when an evicted entry makes the explicit count unknowable (a flood must not hide in it)', () => {
    // service_role's 50,000-call entry is evicted, then 55,000 new ROLLBACK calls land: the delta reads +5,000 and the explicit
    // count is under-counted, so "unexplained" would be inflated and the 60,000-xid tally would absorb the real flood.
    const p = withRepl(sample(T0, 0, 0), 3_480_000, [ws({ xmaxBase: 3_420_000 })], { service_role: 50_000 })
    const now = withRepl(sample(T1, 60_000, 60_000), 3_480_000, [], { service_role: 55_000 })
    now.breakdown = { ...now.breakdown!, statementsDealloc: 1 }
    expect(decideRollbackAlert(p, now)).toMatchObject({
      fire: true, reason: 'flood', replicationAllowance: 0, rollbackDelta: 60_000, replicationWithheld: true,
    })
  })

  it('withholds the allowance on an eviction even when the sampled counts look consistent', () => {
    // 55,000 of 60,000 rollbacks are service_role's own ROLLBACKs, but an eviction means that count may be wrong either way:
    // setting aside anything could absorb a real flood, so nothing is set aside and the 60,000 fire.
    const p = withRepl(sample(T0, 0, 0), 3_480_000, [ws({ xmaxBase: 3_420_000 })], { service_role: 0 })
    const now = withRepl(sample(T1, 60_000, 60_000), 3_480_000, [], { service_role: 55_000 })
    now.breakdown = { ...now.breakdown!, statementsDealloc: 1 }
    expect(decideRollbackAlert(p, now)).toMatchObject({ fire: true, replicationAllowance: 0, rollbackDelta: 60_000, replicationWithheld: true })
  })

  it('withholds the allowance when pg_stat_statements was reset or a role count went backwards', () => {
    const p = withRepl(sample(T0, 0, 0), 3_480_000, [ws({ xmaxBase: 3_420_000 })], { service_role: 100_000 })
    const withheld = { fire: true, replicationAllowance: 0, rollbackDelta: 60_000, replicationWithheld: true }
    // evicted and recreated below its previous cumulative value
    const evicted = withRepl(sample(T1, 60_000, 60_000), 3_480_000, [], { service_role: 55_000 })
    evicted.breakdown = { ...evicted.breakdown!, statementsDealloc: 1 }
    expect(decideRollbackAlert(p, evicted)).toMatchObject(withheld)
    // a statements reset between samples restarts every role from 0, even one that did not go backwards
    const reset = withRepl(sample(T1, 60_000, 60_000), 3_480_000, [], { service_role: 120_000 })
    reset.breakdown = { ...reset.breakdown!, statementsReset: '2026-11-28T00:00:00.000Z' }
    expect(decideRollbackAlert(p, reset)).toMatchObject(withheld)
    // a partial per-user reset: same reset stamp and eviction counter, but a role's count went down
    const partial = withRepl(sample(T1, 60_000, 60_000), 3_480_000, [], { service_role: 55_000 })
    expect(decideRollbackAlert(p, partial)).toMatchObject(withheld)
    // an unknown eviction counter (a sample stored before the field existed) is not exact either
    const unknownDealloc = withRepl(sample(T1, 60_000, 60_000), 3_480_000, [], { service_role: 100_000 })
    unknownDealloc.breakdown = { ...unknownDealloc.breakdown!, statementsDealloc: null }
    expect(decideRollbackAlert(p, unknownDealloc)).toMatchObject(withheld)
  })

  it('does not report a withheld allowance when no walsender ended (nothing to set aside)', () => {
    const p = withRepl(sample(T0, 0, 0), 3_480_000, [ws()], { service_role: 100_000 })
    const now = withRepl(sample(T1, 60_000, 60_000), 3_480_000, [ws()], { service_role: 55_000 })
    expect(decideRollbackAlert(p, now)).toMatchObject({ replicationAllowance: 0, replicationWithheld: false })
  })

  it('a role named like an Object.prototype member cannot turn the decision into NaN', () => {
    // pb.byRole['constructor'] on a plain object is the inherited function: the delta became NaN and both thresholds went false.
    const p = withRepl(sample(T0, 0, 0), 3_480_000, [], { service_role: 5 })
    const now = withRepl(sample(T1, 1_000, 60_000), 3_480_100, [], { service_role: 5, constructor: 10, toString: Number.NaN })
    const v = decideRollbackAlert(p, now)
    expect(Number.isFinite(v.rollbackDelta)).toBe(true)
    expect(v).toMatchObject({ fire: true, reason: 'flood', rollbackDelta: 60_000 })
  })

  it('sets aside with no extra cap when pg_stat_statements is unavailable in either sample', () => {
    const p = withRepl(sample(T0, 0, 0), 3_480_000, [ws()])
    const now = withRepl(sample(T1, 20_000, 13_400), 3_485_000, [])
    now.breakdown = { ...now.breakdown!, statementsAvailable: false, statementsDealloc: null }
    expect(decideRollbackAlert(p, now)).toMatchObject({ fire: false, replicationAllowance: 13_100, replicationWithheld: false })
  })

  it('withholds the allowance when the RPC saw a reset or eviction during its own scan (unavailable, but dealloc is known)', () => {
    // db_txn_rollback_breakdown returns statements_available=false with a NON-null dealloc when pg_stat_statements moved mid-scan.
    // Treating that as "extension unavailable" would let the 60,000-xid tally absorb the 55,000-call flood and stay silent.
    const p = withRepl(sample(T0, 0, 0), 3_480_000, [ws({ xmaxBase: 3_420_000 })], { service_role: 50_000 })
    const now = withRepl(sample(T1, 60_000, 60_000), 3_480_000, [], {})
    now.breakdown = { ...now.breakdown!, statementsAvailable: false, statementsDealloc: 1 }
    expect(decideRollbackAlert(p, now)).toMatchObject({
      fire: true, reason: 'flood', replicationAllowance: 0, rollbackDelta: 60_000, replicationWithheld: true,
    })
  })

  it('samples stored before this change (no xmax/walsenders) decide exactly as before', () => {
    const oldPrev = withBd(sample(T0, 0, 0), parseStoredBreakdown({ statementsAvailable: true, statementsReset: RESET, statementsDealloc: 0, byRole: {}, sessionsAbandoned: 4, sessionsFatal: 0, sessionsKilled: 0 }))
    expect(oldPrev.breakdown).toMatchObject({ xmax: null, walsenders: null })
    const v = decideRollbackAlert(oldPrev, withRepl(sample(T1, 20_000, 13_400), 3_485_000, []))
    expect(v).toMatchObject({ fire: true, reason: 'ratio', rollbackDelta: 13_400, rawRollbackDelta: 13_400, replicationAllowance: 0, replicationSessionsEnded: 0 })
    expect(decideRollbackAlert(sample(T0, 0, 0), sample(T1, 20_000, 13_400))).toMatchObject({ fire: true, rollbackDelta: 13_400 })
  })
})

describe('trackWalsenders', () => {
  const rpcWs = untrackedWs

  it('carries the base of the same session (pid AND backendStart)', () => {
    const prev = withRepl(sample(T0, 500, 0), 3_480_000, [ws({ xmaxBase: 3_471_900, commitsBase: 77 })])
    const now = withRepl(sample(T1, 0, 0), 3_490_000, [rpcWs()])
    expect(trackWalsenders(prev, now)).toEqual([ws({ xmaxBase: 3_471_900, commitsBase: 77 })])
  })

  it('a new session starts from the previous sample\'s xmax', () => {
    const prev = withRepl(sample(T0, 500, 0), 3_480_000, [])
    const now = withRepl(sample(T1, 0, 0), 3_490_000, [rpcWs({ pid: 999 })])
    expect(trackWalsenders(prev, now)?.[0]).toMatchObject({ pid: 999, xmaxBase: 3_480_000, commitsBase: 500 })
  })

  it('a first run after deploy (previous list unknown) tracks nothing, and its ended session gives no allowance', () => {
    const prev = withRepl(sample(T0, 0, 0), 3_480_000, null)
    const now1 = withRepl(sample(T1, 0, 0), 3_490_000, [rpcWs()])
    const tracked = trackWalsenders(prev, now1)
    expect(tracked?.[0]).toMatchObject({ xmaxBase: null, commitsBase: null })
    expect(trackWalsenders(null, now1)?.[0]).toMatchObject({ xmaxBase: null, commitsBase: null })
    const stored = withRepl(sample(T1, 0, 0), 3_490_000, tracked)
    const gone = withRepl(sample(T1, 20_000, 13_400), 3_495_000, [])
    expect(decideRollbackAlert(stored, gone)).toMatchObject({ replicationAllowance: 0, replicationSessionsUntracked: 1 })
  })

  it('unknown now stays unknown, not "none"', () => {
    expect(trackWalsenders(null, withRepl(sample(T1, 0, 0), 1, null))).toBeNull()
  })
})

describe('replication fields parsing', () => {
  it('reads xmax (text) and the walsender list from the RPC, and round-trips through storage', () => {
    const b = breakdownFromRpc({
      statements_available: false, statements_reset: null, statements_dealloc: null, by_role: {},
      sessions_abandoned: 0, sessions_fatal: 0, sessions_killed: 0,
      xmax: '3485000',
      walsenders: [{ pid: 268825, backend_start: WS_START, application_name: 'realtime_replication_connection' }, { pid: 7, backend_start: null, application_name: null }],
    })
    expect(b?.xmax).toBe(3_485_000)
    expect(b?.walsenders).toEqual([
      { pid: 268825, backendStart: WS_START, appName: 'realtime_replication_connection', xmaxBase: null, commitsBase: null },
      { pid: 7, backendStart: null, appName: null, xmaxBase: null, commitsBase: null },
    ])
    const stored = { ...b!, walsenders: [{ ...b!.walsenders![0], xmaxBase: 3_471_900, commitsBase: 1_234 }] }
    expect(parseStoredBreakdown(JSON.parse(JSON.stringify(stored)))).toEqual(stored)
  })

  it('an empty list is "none", an absent key is "unknown", a non-finite xmax is null', () => {
    const base = { statements_available: true, statements_reset: RESET, statements_dealloc: 0, by_role: {}, sessions_abandoned: 0, sessions_fatal: 0, sessions_killed: 0 }
    expect(breakdownFromRpc({ ...base, walsenders: [], xmax: 'abc' })).toMatchObject({ walsenders: [], xmax: null })
    expect(breakdownFromRpc(base)).toMatchObject({ walsenders: null, xmax: null })
  })
})

describe('buildRollbackAlertMessage — replication set-aside', () => {
  it('says how many rollbacks were set aside and flags an untracked ended session', () => {
    const p = withRepl(sample(T0, 0, 0), 3_480_000, [ws(), untrackedWs({ pid: 5 })])
    const v = decideRollbackAlert(p, withRepl(sample(T1, 20_000, 360_000), 3_485_000, []))
    const { body } = buildRollbackAlertMessage(v)
    expect(body).toContain('Set aside: 13,100 rollbacks reported by the Realtime replication connection when it disconnected (not real failures).')
    expect(body).toMatch(/1 replication connection\(s\) disconnected in this window but their start was not tracked/)
  })

  it('says the allowance was withheld when the statement statistics were trimmed, and only then', () => {
    const p = withRepl(sample(T0, 0, 0), 3_480_000, [ws({ xmaxBase: 3_420_000 })], { service_role: 100_000 })
    const evicted = withRepl(sample(T1, 60_000, 60_000), 3_480_000, [], { service_role: 55_000 })
    const line = 'statement statistics were reset or trimmed in between, so its rollbacks could not be told apart from real ones and nothing was set aside'
    expect(buildRollbackAlertMessage(decideRollbackAlert(p, evicted)).body).toContain(line)
    const exact = withRepl(sample(T1, 60_000, 60_000), 3_480_000, [], { service_role: 100_000 })
    expect(buildRollbackAlertMessage(decideRollbackAlert(p, exact)).body).not.toContain(line)
  })

  it('has no set-aside line when nothing was set aside', () => {
    const v = decideRollbackAlert(sample(T0, 0, 0), sample(T1, 2_400, 600))
    expect(buildRollbackAlertMessage(v).body).not.toContain('Set aside')
  })
})
