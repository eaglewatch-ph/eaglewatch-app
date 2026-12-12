import { describe, expect, it } from 'vitest'
import { suggestBalance, MIN_SAVING_KM } from '../suggest'
import type { ClassifiedStore, TerritorySa } from '../types'

// Synthetic geography on one meridian: 0.01 degree of latitude is about 1.11 km.
const sa = (employeeId: string, lat: number | null): TerritorySa => ({
  employeeId, name: employeeId.toUpperCase(), employeeType: 'sa', home: lat === null ? null : { lat, lng: 121, approximate: false },
})
const store = (id: string, owner: string | null, lat: number | null, over: Partial<ClassifiedStore['store']> = {}): ClassifiedStore => ({
  assignee: owner ? { kind: 'sa', employeeId: owner } : { kind: 'unassigned' },
  store: {
    detachmentId: id, name: `Store ${id}`, storeCode: `C-${id}`, status: 'operational',
    lat, lng: lat === null ? null : 121, area: 'Luzon', city: null, storeRegion: null,
    saEmployeeIds: owner ? [owner] : [], needsReview: false, needsReviewReason: null, ...over,
  },
})

// a lives at 14.00, b at 14.10 (about 11 km apart). a covers four stores, three of them nearer b; b covers one.
const A = sa('a', 14.0)
const B = sa('b', 14.1)

describe('suggestBalance', () => {
  it('suggests a store to the nearest other home when it is closer and the counts are at least two apart', () => {
    const stores = [store('s1', 'a', 14.09), store('s2', 'a', 14.0), store('s3', 'a', 14.0), store('s4', 'b', 14.1)]
    const out = suggestBalance({ stores, sas: [A, B] })
    expect(out.suggestions.map((s) => [s.detachmentId, s.fromEmployeeId, s.toEmployeeId])).toEqual([['s1', 'a', 'b']])
    const s = out.suggestions[0]
    expect(s.savedKm).toBeCloseTo(s.fromKm - s.toKm, 6)
    expect(s.savedKm).toBeGreaterThan(MIN_SAVING_KM)
    expect([s.fromCountBefore, s.toCountBefore]).toEqual([3, 1])
  })

  it('never suggests a move that does not reduce the spread (counts one apart)', () => {
    const stores = [store('s1', 'a', 14.09), store('s2', 'a', 14.0), store('s3', 'b', 14.1)]
    expect(suggestBalance({ stores, sas: [A, B] }).suggestions).toEqual([])
  })

  it('never suggests a move that is not closer, however unbalanced the counts', () => {
    const stores = [store('s1', 'a', 14.0), store('s2', 'a', 14.01), store('s3', 'a', 14.02)]
    expect(suggestBalance({ stores, sas: [A, B] }).suggestions).toEqual([])
  })

  it('updates running counts so one SA is not drained below the rule: 4 vs 0 moves two stores, not three', () => {
    const stores = [store('s1', 'a', 14.09), store('s2', 'a', 14.08), store('s3', 'a', 14.07), store('s4', 'a', 14.06)]
    const out = suggestBalance({ stores, sas: [A, B] })
    expect(out.suggestions.map((s) => s.detachmentId)).toEqual(['s1', 's2'])
    expect(out.suggestions.map((s) => [s.fromCountBefore, s.toCountBefore])).toEqual([[4, 0], [3, 1]])
  })

  it('orders by distance saved, then name, and is stable under input order', () => {
    const stores = [store('s1', 'a', 14.07), store('s2', 'a', 14.09), store('s3', 'a', 14.08), store('s4', 'a', 14.0)]
    const one = suggestBalance({ stores, sas: [A, B] }).suggestions.map((s) => s.detachmentId)
    const two = suggestBalance({ stores: [...stores].reverse(), sas: [B, A] }).suggestions.map((s) => s.detachmentId)
    expect(one).toEqual(['s2', 's3'])
    expect(two).toEqual(one)
  })

  it('targets the NEAREST other home among several, ties to the lower id', () => {
    const C = sa('c', 14.2)
    const stores = [store('s1', 'a', 14.09), store('s2', 'a', 14.0), store('s3', 'a', 14.0)]
    expect(suggestBalance({ stores, sas: [A, B, C] }).suggestions.map((s) => s.toEmployeeId)).toEqual(['b'])
  })

  it('skips and counts stores without coordinates, stores whose SA has no home, and SAs without a home', () => {
    const noHome = sa('n', null)
    const stores = [
      store('s1', 'a', null), store('s2', 'a', 14.0), store('s3', 'a', 14.0),
      store('s4', 'n', 14.09), store('s5', 'n', 14.09),
    ]
    const out = suggestBalance({ stores, sas: [A, B, noHome] })
    expect(out.skipped).toEqual({ storesWithoutCoordinates: 1, storesWithoutHome: 2, sasWithoutHome: 1 })
    expect(out.suggestions).toEqual([])
  })

  it('never uses an SA without a home as a target', () => {
    const noHome = sa('n', null)
    const stores = [store('s1', 'a', 14.0), store('s2', 'a', 14.0), store('s3', 'a', 14.0)]
    expect(suggestBalance({ stores, sas: [A, noHome] }).suggestions).toEqual([])
  })

  it('honours the target allow-list', () => {
    const stores = [store('s1', 'a', 14.09), store('s2', 'a', 14.0), store('s3', 'a', 14.0)]
    expect(suggestBalance({ stores, sas: [A, B], targetIds: new Set(['a']) }).suggestions).toEqual([])
    expect(suggestBalance({ stores, sas: [A, B], targetIds: new Set(['b']) }).suggestions).toHaveLength(1)
  })

  it('ignores unassigned, TBD-label and needs-review stores', () => {
    const stores = [
      store('s1', null, 14.09),
      { assignee: { kind: 'label' as const, label: 'TBD' }, store: store('s2', null, 14.09).store },
      store('s3', 'a', 14.09, { needsReview: true }),
      store('s4', 'a', 14.0), store('s5', 'a', 14.0),
    ]
    expect(suggestBalance({ stores, sas: [A, B] }).suggestions).toEqual([])
  })

  it('counts a free SA (no stores) as a target with a count of zero', () => {
    const stores = [store('s1', 'a', 14.09), store('s2', 'a', 14.0)]
    const out = suggestBalance({ stores, sas: [A, B] })
    expect(out.suggestions.map((s) => s.detachmentId)).toEqual(['s1'])
  })
})
