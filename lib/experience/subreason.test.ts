// Sub-reason analytics (Experience D5): lostBySubReason, boomerangBySubReason,
// and the lostRows() passthrough that feeds them.
import { describe, expect, it } from 'vitest'
import { lostBySubReason } from './selectors'
import { boomerangBySubReason, buildReturnStarts } from './boomerang'
import { lostRows } from './flow'
import type { EpisodeRow, GuardFact, LostRow } from './types'

const lostRow = (over: Partial<LostRow>): LostRow => ({
  id: 'g1', name: 'Guard', code: null, exitDate: '2026-07-01', reason: 'resigned',
  detachmentId: null, detachment: 'Unassigned', tenureAtExitYears: 1, totalYearsLost: 2,
  subReason: null, ...over,
})

describe('lostBySubReason', () => {
  it('buckets captured exits only; nulls are excluded (coverage, not a bucket)', () => {
    const rows = [
      lostRow({ id: 'a', subReason: 'pay', totalYearsLost: 3 }),
      lostRow({ id: 'b', subReason: 'pay', totalYearsLost: 1 }),
      lostRow({ id: 'c', subReason: 'distance', totalYearsLost: 10 }),
      lostRow({ id: 'd', subReason: null }),
      lostRow({ id: 'e' , subReason: undefined }),
    ]
    const out = lostBySubReason(rows)
    expect(out).toEqual([
      { subReason: 'pay', years: 4, count: 2 },
      { subReason: 'distance', years: 10, count: 1 },
    ])
    // Coverage figure the panel derives: total - Σcount (rows d + e here)
    expect(rows.length - out.reduce((s, r) => s + r.count, 0)).toBe(2)
  })

  it('sorts by guard count, then years, then key (deterministic)', () => {
    const out = lostBySubReason([
      lostRow({ id: 'a', subReason: 'health', totalYearsLost: 1 }),
      lostRow({ id: 'b', subReason: 'abroad', totalYearsLost: 1 }),
      lostRow({ id: 'c', subReason: 'pay', totalYearsLost: 9 }),
    ])
    // equal counts → equal years for health/abroad → key ascending; pay's
    // years lead within the same count tier
    expect(out.map(r => r.subReason)).toEqual(['pay', 'abroad', 'health'])
  })

  it('empty input → empty output (the panel renders its explanatory empty state)', () => {
    expect(lostBySubReason([])).toEqual([])
  })
})

describe('boomerangBySubReason', () => {
  const today = '2026-08-12'
  const starts = buildReturnStarts(
    [
      // g-pay exited 2025-09-01 and came back within 183 days
      { employee_id: 'g-pay', start_date: '2025-10-01', end_date: null, exit_reason: null, detachment_id: null },
      // g-far exited 2025-09-01, never returned
    ] as EpisodeRow[],
    today,
  )

  it('splits by captured sub-reason and skips uncaptured rows entirely', () => {
    const out = boomerangBySubReason(
      [
        { id: 'g-pay', exitDate: '2025-09-01', reason: 'resigned', subReason: 'pay' },
        { id: 'g-far', exitDate: '2025-09-01', reason: 'resigned', subReason: 'distance' },
        { id: 'g-unk', exitDate: '2025-09-01', reason: 'resigned', subReason: null },
        { id: 'g-abs', exitDate: '2025-09-01', reason: 'resigned' },
        // Captured sub-reason on a back-out: still no row — never started.
        { id: 'g-bo', exitDate: '2025-09-01', reason: 'backout', subReason: 'pay' },
      ],
      starts, today,
    )
    expect(out.map(r => r.subReason)).toEqual(['pay', 'distance'])
    expect(out[0].matured).toBe(1) // the back-out's captured 'pay' did not leak in
    const pay = out[0]
    expect(pay.matured).toBe(1)
    expect(pay.returned).toBe(1)
    expect(pay.pct).toBe(100)
    const distance = out[1]
    expect(distance.matured).toBe(1)
    expect(distance.returned).toBe(0)
    expect(distance.pct).toBe(0)
  })

  it('recent exits stay censored (pct null when nothing matured)', () => {
    const out = boomerangBySubReason(
      [{ id: 'g-new', exitDate: '2026-08-01', reason: 'resigned', subReason: 'pay' }],
      new Map(), today,
    )
    expect(out).toHaveLength(1)
    expect(out[0].matured).toBe(0)
    expect(out[0].recent).toBe(1)
    expect(out[0].pct).toBeNull()
  })
})

describe('lostRows sub-reason passthrough', () => {
  it('carries exit_sub_reason from the winning (latest) episode; missing → null', () => {
    const eps: EpisodeRow[] = [
      // older terminal close with a DIFFERENT sub-reason — must lose the dedup
      { employee_id: 'g1', start_date: '2024-01-01', end_date: '2026-06-01', exit_reason: 'resigned', detachment_id: null, exit_sub_reason: 'health' },
      { employee_id: 'g1', start_date: '2026-06-15', end_date: '2026-07-20', exit_reason: 'resigned', detachment_id: null, exit_sub_reason: 'pay' },
      { employee_id: 'g2', start_date: '2026-01-01', end_date: '2026-07-01', exit_reason: 'backout', detachment_id: null },
    ]
    const facts = new Map<string, GuardFact>([
      ['g1', { id: 'g1', det: null, st: 'resigned', ew: 400, out: 0, hs: '2024-01-01', os: null, lx: null }],
      ['g2', { id: 'g2', det: null, st: 'backout', ew: 180, out: 0, hs: '2026-01-01', os: null, lx: null }],
    ])
    const rows = lostRows(
      eps, facts, { start: '2026-01-01', end: '2026-12-31' }, 'ew',
      () => 'n', () => null, () => 'd',
    )
    const g1 = rows.find(r => r.id === 'g1')!
    const g2 = rows.find(r => r.id === 'g2')!
    expect(g1.subReason).toBe('pay')      // latest exit wins, with ITS sub-reason
    expect(g2.subReason).toBeNull()       // column absent → null, not undefined
  })
})
