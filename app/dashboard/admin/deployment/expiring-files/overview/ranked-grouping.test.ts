import { describe, expect, it } from 'vitest'
import { groupFigures, selectionFigures } from './ranked-figures'
import { aggregateRankedRows, groupTargetValue } from './ranked-grouping'
import type { RankedDetachmentRow } from './queries'

const INFO = { key: 'sa:c:x', label: 'McDonalds · Xena' }
const row = (id: string, o: Partial<RankedDetachmentRow>): RankedDetachmentRow => ({
  detachmentId: id, detachmentName: id, expiredDocs: 0, guardsAffected: 0, worstDaysOverdue: 0, perType: {}, ...o,
})
const A = row('a', {
  expiredDocs: 5, guardsAffected: 3, worstDaysOverdue: 40, perType: { nbi_clearance: 2, police_clearance: 3 },
  perTypeWorst: { nbi_clearance: 40, police_clearance: 10 }, guardSets: { 'nbi_clearance,police_clearance': 2, nbi_clearance: 1 },
})
const B = row('b', {
  expiredDocs: 4, guardsAffected: 2, worstDaysOverdue: 90, perType: { police_clearance: 1, drug_test: 3 },
  perTypeWorst: { police_clearance: 90, drug_test: 5 }, guardSets: { 'drug_test,police_clearance': 1, drug_test: 1 },
})

describe('aggregateRankedRows', () => {
  it('sums docs / guards / per type, takes the max worst, merges per-key worst and guard sets', () => {
    const g = aggregateRankedRows([A, B], INFO)
    expect(g).toMatchObject({
      detachmentId: null, detachmentName: 'McDonalds · Xena', expiredDocs: 9, guardsAffected: 5, worstDaysOverdue: 90,
      perType: { nbi_clearance: 2, police_clearance: 4, drug_test: 3 },
      perTypeWorst: { nbi_clearance: 40, police_clearance: 90, drug_test: 5 },
      guardSets: { 'nbi_clearance,police_clearance': 2, nbi_clearance: 1, 'drug_test,police_clearance': 1, drug_test: 1 },
    })
  })

  it('sums a set both stores share', () => {
    const g = aggregateRankedRows([A, row('c', { guardSets: { nbi_clearance: 4 }, perTypeWorst: {} })], INFO)
    expect(g.guardSets?.nbi_clearance).toBe(5)
  })

  it('keeps perTypeWorst / guardSets undefined when ANY store lacks them (an RPC without the selection columns)', () => {
    const old = row('old', { expiredDocs: 1, guardsAffected: 1, worstDaysOverdue: 3, perType: { lesc: 1 } })
    const g = aggregateRankedRows([A, old], INFO)
    expect(g.perTypeWorst).toBeUndefined()
    expect(g.guardSets).toBeUndefined()
    expect(g.expiredDocs).toBe(6)
    expect('perTypeWorst' in g).toBe(false)
  })
})

describe('groupFigures (exactness of group cells)', () => {
  it('no filter: sums and max, always exact', () => {
    expect(groupFigures([A, B], null)).toEqual({ expired: 9, guards: 5, worst: 90, expiringGuards: null })
  })

  it('a selection: store figures add up (guards) / max (worst) when every store is exact', () => {
    // NBI+Police: A guards = 2 + 1 = 3, worst 40; B guards = 1 (the set with police), worst 90.
    const f = groupFigures([A, B], ['nbi_clearance', 'police_clearance'])
    expect(f).toEqual({ expired: 5 + 1, guards: 3 + 1, worst: 90, expiringGuards: null })
    expect(selectionFigures(A, ['nbi_clearance', 'police_clearance']).guards).toBe(3)
  })

  it('is a dash (null) when ANY store cell is a dash', () => {
    // No selection columns: with NBI+Police selected, the old row has two selected documents and some it does not cover -> not derivable.
    const old = row('old', { expiredDocs: 3, guardsAffected: 2, worstDaysOverdue: 3, perType: { nbi_clearance: 1, police_clearance: 1, lesc: 1 } })
    expect(selectionFigures(old, ['nbi_clearance', 'police_clearance']).guards).toBeNull()
    const f = groupFigures([A, old], ['nbi_clearance', 'police_clearance'])
    expect(f.guards).toBeNull()
    expect(f.worst).toBeNull()
    expect(f.expired).toBe(5 + 2)
  })

  it('an old-RPC group is exact where every store is exact (single selected document)', () => {
    const o1 = row('o1', { expiredDocs: 3, guardsAffected: 3, worstDaysOverdue: 4, perType: { nbi_clearance: 2, lesc: 1 } })
    const o2 = row('o2', { expiredDocs: 2, guardsAffected: 2, worstDaysOverdue: 9, perType: { nbi_clearance: 2 } })
    expect(groupFigures([o1, o2], ['nbi_clearance'])).toEqual({ expired: 4, guards: 4, worst: null, expiringGuards: null }) // worst needs the full list for o1
    expect(groupFigures([o2], ['nbi_clearance'])).toEqual({ expired: 2, guards: 2, worst: 9, expiringGuards: null })
  })
})

describe('groupTargetValue', () => {
  const T = { a: { value: 3 }, b: { value: 4 } }
  it('is the sum of the stores targets only when EVERY store has one', () => {
    expect(groupTargetValue([A, B], T)).toBe(7)
    expect(groupTargetValue([A, B], { a: { value: 3 } })).toBeNull()
    expect(groupTargetValue([], T)).toBeNull()
    expect(groupTargetValue([row('x', { detachmentId: null })], T)).toBeNull()
  })
  it('ignores a store with nothing expired and no target (expiring-only), but not one with a backlog', () => {
    const quiet = row('q', { expiredDocs: 0 })
    expect(groupTargetValue([A, quiet], { a: { value: 3 } })).toBe(3)
    expect(groupTargetValue([A, B], { a: { value: 3 } })).toBeNull()
    expect(groupTargetValue([quiet], {})).toBeNull()
  })
})
