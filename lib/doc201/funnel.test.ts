// lib/doc201/funnel.test.ts
import { describe, it, expect } from 'vitest'
import {
  cycleWindows, buildCycleFunnel, decideFunnelVerdict,
  weeklySubmissionSplit, rejectReasonDistribution,
  summarizeCoverage, decideCoverageVerdict, visitsUnderstated, VISITS_RECORDED_FROM,
  FUNNEL_CYCLE_DAYS, VERDICT_MIN_SELF_SUBMISSIONS, VERDICT_MIN_READ_RATE, COVERAGE_MIN_REACHABLE_RATE,
  type FunnelEmployee, type FunnelNudgeRow, type FunnelPageView, type FunnelSubmission,
  type CoverageInput, type FunnelCoverage,
} from './funnel'

const EMP = (id: string, userIds: string[], lastSeenAt: string | null): FunnelEmployee =>
  ({ employeeId: id, userIds, lastSeenAt })
const NUDGE = (recipientId: string, createdAt: string, readAt: string | null = null): FunnelNudgeRow =>
  ({ recipientId, createdAt, readAt })

describe('cycleWindows', () => {
  it('produces [start, start+14) windows and includes the in-progress cycle', () => {
    const w = cycleWindows('2026-08-07', '2026-08-25')
    expect(w).toEqual([
      { index: 1, startDate: '2026-08-07', endDate: '2026-08-21' },
      { index: 2, startDate: '2026-08-21', endDate: '2026-09-04' },
    ])
  })
  it('day 13 is still cycle 1; day 14 starts cycle 2 (boundary exact)', () => {
    expect(cycleWindows('2026-08-07', '2026-08-20')).toHaveLength(1)
    expect(cycleWindows('2026-08-07', '2026-08-21')).toHaveLength(2)
  })
  it('returns [] when the first firing date is still in the future', () => {
    expect(cycleWindows('2026-08-07', '2026-08-06')).toEqual([])
  })
})

describe('visitsUnderstated', () => {
  const W = (index: number, startDate: string, endDate: string) => ({ index, startDate, endDate })

  it('flags the real cycle 1 — recording did not actually work until day 5 of it', () => {
    // Production fact this constant encodes: the 526-nudge firing was 08:03 PHT
    // on 2026-08-07 and the recorder deployed ~15:5x the same day, but it 403'd
    // for every guard (RLS) until PR #794 landed 2026-08-11. The deploy date is
    // NOT the working date — see the constant's doc comment.
    expect(VISITS_RECORDED_FROM).toBe('2026-08-11')
    expect(visitsUnderstated(W(1, '2026-08-07', '2026-08-21'))).toBe(true)
  })
  it('does NOT flag cycle 2 and later — fully instrumented', () => {
    expect(visitsUnderstated(W(2, '2026-08-21', '2026-09-04'))).toBe(false)
    expect(visitsUnderstated(W(3, '2026-09-04', '2026-09-18'))).toBe(false)
  })
  it('flags a cycle that opened before recording went live', () => {
    expect(visitsUnderstated(W(1, '2026-08-01', '2026-08-15'), '2026-08-07')).toBe(true)
  })
  it('boundary: recordedFrom one day before the window opens is fully covered', () => {
    expect(visitsUnderstated(W(1, '2026-08-08', '2026-08-22'), '2026-08-07')).toBe(false)
    expect(visitsUnderstated(W(1, '2026-08-07', '2026-08-21'), '2026-08-07')).toBe(true)
  })
})

describe('buildCycleFunnel', () => {
  const window = { index: 1, startDate: '2026-08-07', endDate: '2026-08-21' }
  const employees = [
    EMP('e1', ['u1', 'u1b'], '2026-08-01T00:00:00Z'),  // active (seen >= start-14d)
    EMP('e2', ['u2'], '2026-07-01T00:00:00Z'),          // dormant (stale heartbeat)
    EMP('e3', ['u3'], null),                            // dormant (never seen)
  ]
  const nudges = [
    NUDGE('u1', '2026-08-07T00:05:00Z', '2026-08-08T01:00:00Z'), // e1 primary
    NUDGE('u1b', '2026-08-07T00:05:00Z', null),                  // e1 linked dupe
    NUDGE('u2', '2026-08-07T00:05:00Z', null),                   // e2, unread
    NUDGE('u3', '2026-09-01T00:05:00Z', null),                   // e3, next cycle — excluded
  ]
  const pageViews: FunnelPageView[] = [
    { userId: 'u1b', viewDate: '2026-08-10' },  // e1 visited via LINKED account
    { userId: 'u9', viewDate: '2026-08-10' },   // unknown user → no employee → ignored
  ]
  const submissions: FunnelSubmission[] = [
    { employeeId: 'e1', submittedBy: 'u1', submittedAt: '2026-08-11T02:00:00Z', status: 'approved', rejectedReason: null },
  ]

  it('dedupes multi-account guards and counts ANY linked row read', () => {
    const f = buildCycleFunnel({ window, employees, nudges, pageViews, submissions })
    expect(f.nudged).toEqual({ active: 1, dormant: 1 })     // e1 active, e2 dormant (e3 out of window)
    expect(f.read).toEqual({ active: 1, dormant: 0 })       // e1's primary row was read
  })
  it('credits visits and submissions through linked accounts, within window only', () => {
    const f = buildCycleFunnel({ window, employees, nudges, pageViews, submissions })
    expect(f.visited).toEqual({ active: 1, dormant: 0 })
    expect(f.submitted).toEqual({ active: 1, dormant: 0 })
    expect(f.approved).toEqual({ active: 1, dormant: 0 })
    expect(f.selfSubmissionCount).toBe(1)
  })
  it('active boundary: heartbeat exactly at start-14d counts as active', () => {
    const f = buildCycleFunnel({
      window, nudges: [NUDGE('u2', '2026-08-07T00:05:00Z')], pageViews: [], submissions: [],
      employees: [EMP('e2', ['u2'], '2026-07-24T08:00:00Z')],  // PHT date = 2026-07-24 = start-14d
    })
    expect(f.nudged).toEqual({ active: 1, dormant: 0 })
  })
  it('computes lag from first nudge to first self-submission (median, p90)', () => {
    const f = buildCycleFunnel({ window, employees, nudges, pageViews, submissions })
    expect(f.lagDaysMedian).toBe(4)   // 08-07 -> 08-11
    expect(f.lagDaysP90).toBe(4)
  })
  it('supervisor-filed submissions do not count as self', () => {
    const f = buildCycleFunnel({
      window, employees, nudges, pageViews: [],
      submissions: [{ employeeId: 'e1', submittedBy: 'sup-1', submittedAt: '2026-08-11T02:00:00Z', status: 'pending', rejectedReason: null }],
    })
    expect(f.submitted).toEqual({ active: 0, dormant: 0 })
    expect(f.selfSubmissionCount).toBe(0)
  })

  it('lag counts only a SUBSEQUENT self-submission, not one filed before the nudge', () => {
    const f = buildCycleFunnel({
      window,
      employees: [EMP('e1', ['u1'], '2026-08-01T00:00:00Z')],
      nudges: [NUDGE('u1', '2026-08-10T00:05:00Z')],
      pageViews: [],
      submissions: [
        { employeeId: 'e1', submittedBy: 'u1', submittedAt: '2026-08-08T02:00:00Z', status: 'pending', rejectedReason: null },
        { employeeId: 'e1', submittedBy: 'u1', submittedAt: '2026-08-15T02:00:00Z', status: 'pending', rejectedReason: null },
      ],
    })
    expect(f.lagDaysMedian).toBe(5)  // 08-10 -> 08-15; the 08-08 filing precedes the nudge and is ignored for lag
    expect(f.submitted).toEqual({ active: 1, dormant: 0 })
    expect(f.selfSubmissionCount).toBe(2)
  })

  it('median interpolates for an even-length lag distribution', () => {
    const f = buildCycleFunnel({
      window,
      employees: [EMP('e1', ['u1'], '2026-08-01T00:00:00Z'), EMP('e2', ['u2'], '2026-08-01T00:00:00Z')],
      nudges: [NUDGE('u1', '2026-08-07T00:05:00Z'), NUDGE('u2', '2026-08-07T00:05:00Z')],
      pageViews: [],
      submissions: [
        { employeeId: 'e1', submittedBy: 'u1', submittedAt: '2026-08-09T02:00:00Z', status: 'pending', rejectedReason: null },  // lag 2
        { employeeId: 'e2', submittedBy: 'u2', submittedAt: '2026-08-13T02:00:00Z', status: 'pending', rejectedReason: null },  // lag 6
      ],
    })
    expect(f.lagDaysMedian).toBe(4)  // (2 + 6) / 2, not the low-biased nearest-rank 2
  })

  it('p90 stays nearest-rank (not linearly interpolated)', () => {
    const f = buildCycleFunnel({
      window,
      employees: [EMP('e1', ['u1'], '2026-08-01T00:00:00Z'), EMP('e2', ['u2'], '2026-08-01T00:00:00Z')],
      nudges: [NUDGE('u1', '2026-08-07T00:05:00Z'), NUDGE('u2', '2026-08-07T00:05:00Z')],
      pageViews: [],
      submissions: [
        { employeeId: 'e1', submittedBy: 'u1', submittedAt: '2026-08-09T02:00:00Z', status: 'pending', rejectedReason: null },  // lag 2
        { employeeId: 'e2', submittedBy: 'u2', submittedAt: '2026-08-13T02:00:00Z', status: 'pending', rejectedReason: null },  // lag 6
      ],
    })
    // Nearest-rank p90 of [2, 6] is 6 (the max); linear interpolation (R-7)
    // would give 5.6 — this pins nearest-rank as the intended behaviour.
    expect(f.lagDaysP90).toBe(6)
  })

  it('selfSubmissionCount is program-level: it counts a self-submission from an employee who was never nudged', () => {
    const f = buildCycleFunnel({
      window,
      employees: [EMP('e5', ['u5'], '2026-08-01T00:00:00Z')],
      nudges: [],
      pageViews: [],
      submissions: [
        { employeeId: 'e5', submittedBy: 'u5', submittedAt: '2026-08-10T02:00:00Z', status: 'pending', rejectedReason: null },
      ],
    })
    expect(f.selfSubmissionCount).toBe(1)
    expect(f.submitted).toEqual({ active: 0, dormant: 0 })  // Submitted stage is nudged-only
  })

  it('organicVisitors counts a non-nudged employee visit; Visited (funnel stage) does not', () => {
    const f = buildCycleFunnel({
      window,
      employees: [EMP('e6', ['u6'], '2026-08-01T00:00:00Z')],
      nudges: [],
      pageViews: [{ userId: 'u6', viewDate: '2026-08-10' }],
      submissions: [],
    })
    expect(f.organicVisitors).toBe(1)
    expect(f.visited).toEqual({ active: 0, dormant: 0 })
  })
})

describe('decideFunnelVerdict', () => {
  const done = { index: 1, startDate: '2026-08-07', endDate: '2026-08-21' }
  const mk = (selfSubmissionCount: number, readActive: number, nudgedActive: number) => ([{
    window: done,
    nudged: { active: nudgedActive, dormant: 0 }, read: { active: readActive, dormant: 0 },
    visited: { active: 0, dormant: 0 }, submitted: { active: 0, dormant: 0 }, approved: { active: 0, dormant: 0 },
    organicVisitors: 0, selfSubmissionCount, lagDaysMedian: null, lagDaysP90: null,
  }])
  it('is insufficient_data while cycle 1 is in progress', () => {
    const v = decideFunnelVerdict(mk(0, 0, 100), '2026-08-20')
    expect(v.kind).toBe('insufficient_data')
    if (v.kind === 'insufficient_data') expect(v.verdictDate).toBe('2026-08-21')
  })
  it('is insufficient_data when there are no cycles at all (first firing still in the future)', () => {
    const v = decideFunnelVerdict([], '2026-08-06')
    expect(v.kind).toBe('insufficient_data')
  })
  it('is no_nudges when the most recent complete cycle sent zero nudges — not reach_bottleneck', () => {
    const v = decideFunnelVerdict(mk(0, 0, 0), '2026-08-21')
    expect(v.kind).toBe('no_nudges')
    if (v.kind === 'no_nudges') expect(v.cycleIndex).toBe(1)
  })
  it('reach_bottleneck when BOTH below threshold after cycle 1', () => {
    const v = decideFunnelVerdict(mk(9, 29, 100), '2026-08-21')
    expect(v.kind).toBe('reach_bottleneck')
  })
  it('healthy at exactly 10 submissions OR exactly 30% read rate', () => {
    expect(decideFunnelVerdict(mk(VERDICT_MIN_SELF_SUBMISSIONS, 0, 100), '2026-08-21').kind).toBe('healthy')
    expect(decideFunnelVerdict(mk(0, 30, 100), '2026-08-21').kind).toBe('healthy')
    expect(VERDICT_MIN_READ_RATE).toBe(0.3)
  })
  it('judges the most recent COMPLETE cycle', () => {
    const cycles = [...mk(0, 0, 100), { ...mk(50, 90, 100)[0], window: { index: 2, startDate: '2026-08-21', endDate: '2026-09-04' } }]
    const v = decideFunnelVerdict(cycles, '2026-08-25')  // cycle 2 in progress
    expect(v.kind).toBe('reach_bottleneck')              // judged cycle 1
    if (v.kind === 'reach_bottleneck') expect(v.cycleIndex).toBe(1)
  })
})

describe('weeklySubmissionSplit', () => {
  it('buckets the last 8 PHT weeks, oldest first, zero-filled', () => {
    const rows = weeklySubmissionSplit(
      [{ submittedAt: '2026-08-05T02:00:00Z', self: true }, { submittedAt: '2026-08-05T03:00:00Z', self: false }],
      '2026-08-06',
    )
    expect(rows).toHaveLength(8)
    const last = rows[rows.length - 1]
    expect(last.self).toBe(1)
    expect(last.supervisor).toBe(1)
    expect(rows[0]).toMatchObject({ self: 0, supervisor: 0 })
  })
})

describe('rejectReasonDistribution', () => {
  it('groups top reasons and folds the tail into Other', () => {
    const subs = [
      ...Array(5).fill({ status: 'rejected', rejectedReason: 'Scan unreadable', self: true, decidedAt: '2026-08-01T00:00:00Z' }),
      ...['a', 'b', 'c', 'd', 'e', 'f', 'g'].map((r) => ({ status: 'rejected', rejectedReason: r, self: true, decidedAt: '2026-08-01T00:00:00Z' })),
      { status: 'rejected', rejectedReason: 'old', self: true, decidedAt: '2026-01-01T00:00:00Z' },   // outside 90d
      { status: 'rejected', rejectedReason: 'sup', self: false, decidedAt: '2026-08-01T00:00:00Z' },  // not self
    ]
    const out = rejectReasonDistribution(subs, '2026-08-06')
    expect(out[0]).toEqual({ reason: 'Scan unreadable', count: 5 })
    expect(out).toHaveLength(7)  // top 6 + Other
    expect(out[6].reason).toBe('Other')
    expect(out[6].count).toBe(2)
  })
})

describe('summarizeCoverage', () => {
  const today = '2026-08-21'  // cutoff = today - 14d = 2026-08-07
  const rows: CoverageInput[] = [
    { employeeId: 'e-none', userIds: [], lastSeenAt: null },                          // no portal account at all
    { employeeId: 'e-never', userIds: ['u2'], lastSeenAt: null },                     // account, never signed in
    { employeeId: 'e-active', userIds: ['u3'], lastSeenAt: '2026-08-07T00:00:00Z' },  // exactly cutoff -> active
    { employeeId: 'e-dormant', userIds: ['u4'], lastSeenAt: '2026-07-01T00:00:00Z' }, // stale -> dormant
  ]

  it('four-way splits: no-account guards are excluded from the seen-buckets entirely', () => {
    const c = summarizeCoverage(rows, today)
    expect(c).toEqual({
      needingRenewal: 4, reachable: 3, noAccount: 1, neverSignedIn: 1, dormant: 1, active: 1,
    })
  })

  it('the four sub-counts (noAccount/neverSignedIn/dormant/active) always sum to needingRenewal', () => {
    const c = summarizeCoverage(rows, today)
    expect(c.noAccount + c.neverSignedIn + c.dormant + c.active).toBe(c.needingRenewal)
  })

  it('empty input yields all zeros', () => {
    const c = summarizeCoverage([], today)
    expect(c).toEqual({ needingRenewal: 0, reachable: 0, noAccount: 0, neverSignedIn: 0, dormant: 0, active: 0 })
  })
})

describe('decideCoverageVerdict', () => {
  it('exactly at the 0.8 boundary is coverage_ok (the check is strictly <)', () => {
    const c: FunnelCoverage = { needingRenewal: 10, reachable: 8, noAccount: 2, neverSignedIn: 0, dormant: 0, active: 8 }
    expect(COVERAGE_MIN_REACHABLE_RATE).toBe(0.8)
    const v = decideCoverageVerdict(c)
    expect(v.kind).toBe('coverage_ok')
    if (v.kind === 'coverage_ok') expect(v.reachRate).toBe(0.8)
  })

  it('just below the boundary is a provisioning_bottleneck', () => {
    const c: FunnelCoverage = { needingRenewal: 10, reachable: 7, noAccount: 3, neverSignedIn: 0, dormant: 0, active: 7 }
    const v = decideCoverageVerdict(c)
    expect(v.kind).toBe('provisioning_bottleneck')
    if (v.kind === 'provisioning_bottleneck') {
      expect(v.reachRate).toBe(0.7)
      expect(v.noAccount).toBe(3)
      expect(v.needingRenewal).toBe(10)
    }
  })

  it('zero guards needing renewal is coverage_ok, never a bottleneck', () => {
    const c: FunnelCoverage = { needingRenewal: 0, reachable: 0, noAccount: 0, neverSignedIn: 0, dormant: 0, active: 0 }
    const v = decideCoverageVerdict(c)
    expect(v.kind).toBe('coverage_ok')
    if (v.kind === 'coverage_ok') expect(v.reachRate).toBe(1)
  })
})
