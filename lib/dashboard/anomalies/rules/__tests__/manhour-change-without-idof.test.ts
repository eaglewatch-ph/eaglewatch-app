import { describe, it, expect } from 'vitest'
import {
  isManhourChangeWithoutIdof,
  buildManhourChangeItems,
  type DayPoint,
  type FlaggedDet,
} from '../manhour-change-without-idof'

function days(...pairs: [number, number][]): DayPoint[] {
  // [authorized, actual]
  return pairs.map(([authorized, actual], i) => ({ date: `2026-07-0${i + 1}`, authorized, actual }))
}

describe('isManhourChangeWithoutIdof', () => {
  it('flags a detachment that drifts every day with no recent IDOF', () => {
    expect(isManhourChangeWithoutIdof(days([10, 8], [10, 8], [10, 8]), false)).toBe(true)
  })
  it('does NOT flag when an IDOF was filed within the window', () => {
    expect(isManhourChangeWithoutIdof(days([10, 8], [10, 8], [10, 8]), true)).toBe(false)
  })
  it('does NOT flag when at least one day is in agreement', () => {
    expect(isManhourChangeWithoutIdof(days([10, 8], [10, 10], [10, 8]), false)).toBe(false)
  })
  it('does NOT flag a day whose authorized is 0 (no authoritative count)', () => {
    expect(isManhourChangeWithoutIdof(days([0, 3], [0, 3], [0, 3]), false)).toBe(false)
  })
  it('flags an OVER-staffed (undocumented increase) drift too', () => {
    expect(isManhourChangeWithoutIdof(days([8, 11], [8, 11], [8, 11]), false)).toBe(true)
  })
  it('returns false on an empty window', () => {
    expect(isManhourChangeWithoutIdof([], false)).toBe(false)
  })
})

describe('buildManhourChangeItems', () => {
  it('maps each flagged detachment to a warn row linking to its manhours tab', () => {
    const flagged: FlaggedDet[] = [
      { id: 'd1', name: 'Store 1', latest: { date: '2026-07-03', authorized: 10, actual: 8 } },
    ]
    const items = buildManhourChangeItems(flagged, 3)
    expect(items).toHaveLength(1)
    expect(items[0]).toMatchObject({
      id: 'd1',
      name: 'Store 1',
      severity: 'warn',
      href: '/dashboard/admin/clients/detachments/d1?tab=manhours',
    })
    expect(items[0].subText).toBe('8 on duty vs 10 authorized · 3d, no IDOF filed')
  })
  it('returns [] for no flagged detachments', () => {
    expect(buildManhourChangeItems([], 3)).toEqual([])
  })
})
