// lib/experience/selectors.test.ts
import { describe, it, expect } from 'vitest'
import {
  leaderboard, milestones, milestonesForMonth, lostByReason, biggestLosers,
  isOverdueMilestone, countOverdue, daysLateMilestone,
} from './selectors'
import { DAYS_PER_YEAR } from './constants'
import type { GuardFact, LostRow, GroupResolver, MilestoneAwardStatus } from './types'

const detName = (id: string | null) => (id ? `Det ${id}` : 'Unassigned')
const nameOf = (id: string) => `Guard ${id}`
const codeOf = (id: string) => `EW-${id}`

function fact(p: Partial<GuardFact> & { id: string }): GuardFact {
  return { det: null, st: 'on_duty', ew: 0, out: 0, hs: null, os: null, lx: null, ...p }
}

describe('leaderboard', () => {
  it('ranks crews by avg years, min crew size 3, current-detachment attribution', () => {
    const big = Array.from({ length: 3 }, (_, i) =>
      fact({ id: `A${i}`, det: 'A', ew: Math.round(6 * DAYS_PER_YEAR), hs: '2020-01-01' }))
    const small = [fact({ id: 'B0', det: 'B', ew: Math.round(9 * DAYS_PER_YEAR), hs: '2017-01-01' })]
    const board = leaderboard([...big, ...small], 'ew', detName, 3)
    expect(board).toHaveLength(1)         // crew B too small (1 < 3)
    expect(board[0].detachmentId).toBe('A')
    expect(board[0].crewSize).toBe(3)
    expect(board[0].avgYears).toBeCloseTo(6, 1)
  })
})

describe('milestones', () => {
  it('flags guards hitting 1/5/10-yr anniversaries this calendar month from open-stint start', () => {
    const today = '2026-07-21'
    const facts: GuardFact[] = [
      fact({ id: '1', det: 'A', os: '2021-07-04', hs: '2021-07-04' }),  // 5y this July
      fact({ id: '2', det: 'A', os: '2026-07-30', hs: '2026-07-30' }),  // 0y (hired this month) - not a milestone
      fact({ id: '3', det: 'A', os: '2020-03-04', hs: '2020-03-04' }),  // anniversary in March - excluded
    ]
    const rows = milestones(facts, today, nameOf, codeOf, detName)
    expect(rows.map(r => r.id)).toEqual(['1'])
    expect(rows[0].milestoneYears).toBe(5)
    expect(rows[0].anniversaryDate).toBe('2026-07-04')
  })

  it('clamps a leap-day anniversary (Feb 29) to Feb 28 in a non-leap current year', () => {
    const today = '2026-02-21' // 2026 is not a leap year
    const facts: GuardFact[] = [
      fact({ id: '9', det: 'A', os: '2016-02-29', hs: '2016-02-29' }), // 2016 leap year -> 10y milestone this Feb
    ]
    const rows = milestones(facts, today, nameOf, codeOf, detName)
    expect(rows).toHaveLength(1)
    expect(rows[0].milestoneYears).toBe(10)
    expect(Number.isNaN(Date.parse(rows[0].anniversaryDate))).toBe(false)
    expect(rows[0].anniversaryDate.slice(8, 10)).toBe('28')
  })
})

describe('milestonesForMonth', () => {
  const name = () => 'G', code = () => null, det = () => 'Det'
  it('computes a past month in the same year', () => {
    // os 2021-03-10 → 5-yr anniversary lands in 2026-03
    const f = fact({ id: 'a', os: '2021-03-10' })
    const rows = milestonesForMonth([f], '2026-03', name, code, det)
    expect(rows).toHaveLength(1)
    expect(rows[0].milestoneYears).toBe(5)
    expect(rows[0].anniversaryDate).toBe('2026-03-10')
  })
  it('computes a trailing month in the previous calendar year', () => {
    // os 2024-11-05 → 1-yr anniversary in 2025-11
    const f = fact({ id: 'b', os: '2024-11-05' })
    const rows = milestonesForMonth([f], '2025-11', name, code, det)
    expect(rows).toHaveLength(1)
    expect(rows[0].milestoneYears).toBe(1)
  })
  it('excludes non-milestone years and other months', () => {
    const f = fact({ id: 'c', os: '2024-11-05' }) // 2 yrs in 2026-11 → not a milestone
    expect(milestonesForMonth([f], '2026-11', name, code, det)).toHaveLength(0)
    expect(milestonesForMonth([f], '2026-10', name, code, det)).toHaveLength(0)
  })
  it('clamps Feb-29 starts to Feb-28 in non-leap display years', () => {
    const f = fact({ id: 'd', os: '2024-02-29' })
    const rows = milestonesForMonth([f], '2025-02', name, code, det)
    expect(rows).toHaveLength(1)
    expect(rows[0].anniversaryDate).toBe('2025-02-28')
  })
  it('milestones(today) delegates to the current month', () => {
    const f = fact({ id: 'e', os: '2025-07-15' })
    const viaToday = milestones([f], '2026-07-20', name, code, det)
    const viaMonth = milestonesForMonth([f], '2026-07', name, code, det)
    expect(viaToday).toEqual(viaMonth)
  })
})

describe('biggestLosers', () => {
  it('groups lost rows by detachment, sums yearsLost, sorts desc', () => {
    const lost: LostRow[] = [
      { id: 'a1', name: '', code: null, exitDate: '2026-07-01', reason: 'resigned', detachmentId: 'A', detachment: 'Det A', tenureAtExitYears: 1, totalYearsLost: 2 },
      { id: 'a2', name: '', code: null, exitDate: '2026-07-02', reason: 'dismissed', detachmentId: 'A', detachment: 'Det A', tenureAtExitYears: 1, totalYearsLost: 3 },
      { id: 'b1', name: '', code: null, exitDate: '2026-07-03', reason: 'resigned', detachmentId: 'B', detachment: 'Det B', tenureAtExitYears: 1, totalYearsLost: 4 },
    ]
    const rows = biggestLosers(lost)
    expect(rows).toHaveLength(2)
    expect(rows[0].detachmentId).toBe('A')
    expect(rows[0].yearsLost).toBeCloseTo(5, 5)
    expect(rows[0].count).toBe(2)
    expect(rows[1].detachmentId).toBe('B')
    expect(rows[1].yearsLost).toBeCloseTo(4, 5)
    expect(rows[1].count).toBe(1)
  })

  it('groups null-detachment rows under a stable key', () => {
    const lost: LostRow[] = [
      { id: 'c1', name: '', code: null, exitDate: '2026-07-01', reason: 'resigned', detachmentId: null, detachment: 'Unassigned', tenureAtExitYears: 1, totalYearsLost: 1 },
      { id: 'c2', name: '', code: null, exitDate: '2026-07-02', reason: 'resigned', detachmentId: null, detachment: 'Unassigned', tenureAtExitYears: 1, totalYearsLost: 1.5 },
    ]
    const rows = biggestLosers(lost)
    expect(rows).toHaveLength(1)
    expect(rows[0].detachmentId).toBe('__unassigned__')
    expect(rows[0].yearsLost).toBeCloseTo(2.5, 5)
    expect(rows[0].count).toBe(2)
  })
})

describe('client-rollup group-by', () => {
  function fact(id: string, det: string, ewDays: number): GuardFact {
    return { id, det, st: 'active', ew: ewDays, out: 0, hs: '2020-01-01', os: '2020-01-01', lx: null }
  }
  function lostRow(det: string, yrs: number): LostRow {
    return { id: 'L' + det + yrs, name: 'X', code: null, exitDate: '2026-07-01', reason: 'resigned',
      detachmentId: det, detachment: 'D-' + det, tenureAtExitYears: yrs, totalYearsLost: yrs }
  }

  // d1,d2 belong to client c1; d3 to client c2.
  const clientOf: GroupResolver = (detId) =>
    detId === 'd1' || detId === 'd2' ? { id: 'c1', label: 'ClientOne' }
    : detId === 'd3' ? { id: 'c2', label: 'ClientTwo' } : null

  it('leaderboard groups crews by client when a resolver is given', () => {
    const facts = [
      fact('a', 'd1', 365), fact('b', 'd2', 1095), fact('c', 'd2', 730), // c1: 3 guards
      fact('x', 'd3', 3650), fact('y', 'd3', 3650),                       // c2: 2 guards (< minCrew)
    ]
    const rows = leaderboard(facts, 'ew', (id) => 'det-' + id, 3, { resolve: clientOf })
    expect(rows).toHaveLength(1)          // only c1 meets minCrew=3
    expect(rows[0].detachmentId).toBe('c1')
    expect(rows[0].detachment).toBe('ClientOne')
    expect(rows[0].crewSize).toBe(3)
  })

  it('biggestLosers rolls years up to the client', () => {
    const lost = [lostRow('d1', 2), lostRow('d2', 3), lostRow('d3', 5)]
    const rows = biggestLosers(lost, { resolve: clientOf })
    expect(rows[0]).toMatchObject({ detachmentId: 'c1', detachment: 'ClientOne', yearsLost: 5, count: 2 })
    expect(rows[1]).toMatchObject({ detachmentId: 'c2', detachment: 'ClientTwo', yearsLost: 5, count: 1 })
  })

  it('buckets rows with no client mapping under "No client"', () => {
    const lost = [lostRow('d1', 2), lostRow('unknownDet', 9)]
    const rows = biggestLosers(lost, { resolve: clientOf })
    expect(rows).toHaveLength(2)
    expect(rows.find(r => r.detachmentId === 'c1')).toMatchObject(
      { detachmentId: 'c1', detachment: 'ClientOne', yearsLost: 2, count: 1 })
    expect(rows.find(r => r.detachmentId === '__no_client__')).toMatchObject(
      { detachmentId: '__no_client__', detachment: 'No client', yearsLost: 9, count: 1 })
  })

  it('leaderboard buckets client-less crews under "No client"', () => {
    const facts = [
      fact('a', 'd1', 365), fact('b', 'd2', 1095), fact('c', 'd2', 730), // c1: 3 guards
      fact('p', 'unknownDet', 365), fact('q', 'unknownDet', 730), fact('r', 'unknownDet', 1095), // no client: 3 guards
    ]
    const rows = leaderboard(facts, 'ew', (id) => 'det-' + id, 3, { resolve: clientOf })
    expect(rows).toHaveLength(2)
    expect(rows.find(r => r.detachmentId === '__no_client__')).toMatchObject(
      { detachmentId: '__no_client__', detachment: 'No client', crewSize: 3 })
  })
})

describe('lostByReason', () => {
  it('sums total years lost per terminal reason', () => {
    const lost: LostRow[] = [
      { id: 'a', name: '', code: null, exitDate: '2026-07-01', reason: 'resigned', detachmentId: null, detachment: '', tenureAtExitYears: 1, totalYearsLost: 2 },
      { id: 'b', name: '', code: null, exitDate: '2026-07-02', reason: 'resigned', detachmentId: null, detachment: '', tenureAtExitYears: 1, totalYearsLost: 3 },
      { id: 'c', name: '', code: null, exitDate: '2026-07-03', reason: 'dismissed', detachmentId: null, detachment: '', tenureAtExitYears: 1, totalYearsLost: 1 },
    ]
    const by = lostByReason(lost)
    expect(by.find(r => r.reason === 'resigned')?.years).toBeCloseTo(5, 5)
    expect(by.find(r => r.reason === 'resigned')?.count).toBe(2)
    expect(by.find(r => r.reason === 'dismissed')?.years).toBeCloseTo(1, 5)
    expect(by.find(r => r.reason === 'dismissed')?.count).toBe(1)
  })
})

describe('isOverdueMilestone / countOverdue', () => {
  const row = (status: MilestoneAwardStatus, anniversaryDate: string) => ({ status, anniversaryDate })

  it('flags a pending milestone whose anniversary has already passed', () => {
    expect(isOverdueMilestone(row('pending', '2026-06-01'), '2026-07-21')).toBe(true)
  })

  it('does not flag a pending milestone whose anniversary is still upcoming', () => {
    expect(isOverdueMilestone(row('pending', '2026-08-01'), '2026-07-21')).toBe(false)
  })

  it('does not flag a pending milestone whose anniversary is exactly today — due, not late', () => {
    expect(isOverdueMilestone(row('pending', '2026-07-21'), '2026-07-21')).toBe(false)
  })

  it.each(['prepared', 'awarded', 'skipped'] as const)(
    'never flags a %s milestone, even with a past anniversary', (status) => {
      expect(isOverdueMilestone(row(status, '2026-01-01'), '2026-07-21')).toBe(false)
    },
  )

  it('countOverdue tallies only the overdue rows in a mixed list', () => {
    const rows = [
      row('pending', '2026-01-01'),  // overdue
      row('pending', '2026-12-01'),  // not yet due
      row('pending', '2026-07-21'),  // due today, not overdue
      row('prepared', '2026-01-01'), // actioned, not overdue
      row('pending', '2025-01-01'),  // overdue
    ]
    expect(countOverdue(rows, '2026-07-21')).toBe(2)
  })

  it('countOverdue on an empty list is 0', () => {
    expect(countOverdue([], '2026-07-21')).toBe(0)
  })
})

describe('daysLateMilestone', () => {
  it('computes whole days between anniversary and today', () => {
    expect(daysLateMilestone('2026-07-01', '2026-07-21')).toBe(20)
  })

  it('clamps to 0 for a same-day or future anniversary rather than going negative', () => {
    expect(daysLateMilestone('2026-07-21', '2026-07-21')).toBe(0)
    expect(daysLateMilestone('2026-08-01', '2026-07-21')).toBe(0)
  })
})
