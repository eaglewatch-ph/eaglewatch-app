import { describe, expect, it } from 'vitest'
import { haversineKm } from '../geo'
import { computeTerritoryStats, NO_REGION_KEY } from '../stats'
import type { ClassifiedStore, StoreAssignee, TerritorySa, TerritoryStore } from '../types'

let n = 0
const cs = (
  assignee: StoreAssignee,
  over: Partial<TerritoryStore> = {},
): ClassifiedStore => {
  n += 1
  return {
    assignee,
    store: {
      detachmentId: `d${n}`,
      name: `Store ${n}`,
      storeCode: null,
      status: 'operational',
      lat: 14.5,
      lng: 121,
      area: 'Luzon',
      city: null,
      storeRegion: null,
      saEmployeeIds: assignee.kind === 'sa' ? [assignee.employeeId] : [],
      needsReview: assignee.kind === 'needs_review',
      needsReviewReason: assignee.kind === 'needs_review' ? 'two SAs' : null,
      ...over,
    },
  }
}
const sa = (employeeId: string, name: string, home: TerritorySa['home'] = { lat: 14, lng: 121, approximate: false }): TerritorySa => ({
  employeeId,
  name,
  employeeType: 'sa',
  home,
})
const A: StoreAssignee = { kind: 'sa', employeeId: 'a' }
const B: StoreAssignee = { kind: 'sa', employeeId: 'b' }
const ALL = { kind: 'all' } as const

describe('computeTerritoryStats', () => {
  it('counts stores per SA with avg and max straight-line km from home', () => {
    const home = { lat: 14, lng: 121, approximate: false }
    const stores = [
      cs(A, { lat: 15, lng: 121 }),
      cs(A, { lat: 16, lng: 121 }),
      cs(A, { lat: 14, lng: 121 }),
    ]
    const stats = computeTerritoryStats({ stores, sas: [sa('a', 'Ana', home)] })
    const row = stats.rows[0]
    const d1 = haversineKm(home, { lat: 15, lng: 121 })
    const d2 = haversineKm(home, { lat: 16, lng: 121 })
    expect(row.storeCount).toBe(3)
    expect(row.kmKnown).toBe(true)
    expect(row.maxKm).toBeCloseTo(d2, 6)
    expect(row.avgKm).toBeCloseTo((d1 + d2 + 0) / 3, 6)
  })

  it('shows km as unknown for an SA without a home', () => {
    const stats = computeTerritoryStats({ stores: [cs(A)], sas: [sa('a', 'Ana', null)] })
    expect(stats.rows[0]).toMatchObject({ storeCount: 1, kmKnown: false, avgKm: null, maxKm: null })
  })

  it('counts stores without coordinates but leaves them out of km', () => {
    const home = { lat: 14, lng: 121, approximate: false }
    const stores = [cs(A, { lat: 15, lng: 121 }), cs(A, { lat: null, lng: null })]
    const row = computeTerritoryStats({ stores, sas: [sa('a', 'Ana', home)] }).rows[0]
    expect(row.storeCount).toBe(2)
    expect(row.unmappedCount).toBe(1)
    expect(row.avgKm).toBeCloseTo(haversineKm(home, { lat: 15, lng: 121 }), 6)
  })

  it('has no km for an SA with a home but no mapped stores', () => {
    const row = computeTerritoryStats({ stores: [cs(A, { lat: null, lng: null })], sas: [sa('a', 'Ana')] }).rows[0]
    expect(row.kmKnown).toBe(false)
    expect(row.avgKm).toBeNull()
  })

  it('lists SAs with no stores, sorted by name', () => {
    const stats = computeTerritoryStats({ stores: [cs(B)], sas: [sa('b', 'Zed'), sa('a', 'Ana')] })
    expect(stats.rows.map((r) => [r.name, r.storeCount])).toEqual([
      ['Ana', 0],
      ['Zed', 1],
    ])
  })

  it('splits byRegion and the regions sum to the SA total and to All', () => {
    const stores = [
      cs(A, { area: 'Luzon' }),
      cs(A, { area: 'NCR' }),
      cs(A, { area: 'NCR' }),
      cs(B, { area: null }),
      cs({ kind: 'unassigned' }, { area: 'Luzon' }),
    ]
    const stats = computeTerritoryStats({ stores, sas: [sa('a', 'Ana'), sa('b', 'Ben')] })
    const rowA = stats.rows.find((r) => r.name === 'Ana')!
    expect(rowA.byRegion).toEqual({ Luzon: 1, NCR: 2 })
    expect(stats.rows.find((r) => r.name === 'Ben')!.byRegion).toEqual({ [NO_REGION_KEY]: 1 })
    const sum = (r: Record<string, number>) => Object.values(r).reduce((x, y) => x + y, 0)
    for (const r of stats.rows) expect(sum(r.byRegion)).toBe(r.storeCount)
    expect(stats.total.byRegion).toEqual({ Luzon: 2, NCR: 2, [NO_REGION_KEY]: 1 })
    expect(sum(stats.total.byRegion)).toBe(stats.total.storeCount)
    const parts = stats.rows.reduce((s, r) => s + r.storeCount, 0) + stats.unassigned.storeCount + stats.needsReview.count
    expect(parts).toBe(stats.total.storeCount)
  })

  it('follows the region filter (counts, km, buckets)', () => {
    const home = { lat: 14, lng: 121, approximate: false }
    const stores = [
      cs(A, { area: 'Luzon', lat: 15, lng: 121 }),
      cs(A, { area: 'NCR', lat: 16, lng: 121 }),
      cs({ kind: 'unassigned' }, { area: 'NCR' }),
      cs({ kind: 'needs_review' }, { area: 'Luzon' }),
    ]
    const stats = computeTerritoryStats({
      stores,
      sas: [sa('a', 'Ana', home)],
      region: { kind: 'value', value: 'NCR' },
    })
    expect(stats.rows[0].storeCount).toBe(1)
    expect(stats.rows[0].byRegion).toEqual({ NCR: 1 })
    expect(stats.rows[0].maxKm).toBeCloseTo(haversineKm(home, { lat: 16, lng: 121 }), 6)
    expect(stats.unassigned.storeCount).toBe(1)
    expect(stats.needsReview.count).toBe(0)
    expect(stats.total.storeCount).toBe(2)
  })

  it('follows the No region filter and the McDo group filter', () => {
    const stores = [
      cs(A, { area: null, storeRegion: 'NORTH' }),
      cs(A, { area: 'Luzon', storeRegion: 'NORTH' }),
      cs(A, { area: 'Luzon', storeRegion: 'SOUTH' }),
    ]
    const sas = [sa('a', 'Ana')]
    expect(computeTerritoryStats({ stores, sas, region: { kind: 'none' } }).total.storeCount).toBe(1)
    expect(computeTerritoryStats({ stores, sas, group: { kind: 'value', value: 'NORTH' } }).total.storeCount).toBe(2)
    expect(computeTerritoryStats({ stores, sas, region: ALL, group: ALL }).total.storeCount).toBe(3)
  })

  it('buckets unassigned stores separately', () => {
    const stats = computeTerritoryStats({
      stores: [cs({ kind: 'unassigned' }, { area: 'Luzon' }), cs({ kind: 'unassigned' }, { area: null })],
      sas: [],
    })
    expect(stats.unassigned.storeCount).toBe(2)
    expect(stats.unassigned.byRegion).toEqual({ Luzon: 1, [NO_REGION_KEY]: 1 })
    expect(stats.rows).toEqual([])
  })

  it('counts and lists needs-review stores, not under any SA', () => {
    const review = cs({ kind: 'needs_review' }, { name: 'B Store' })
    const review2 = cs({ kind: 'needs_review' }, { name: 'A Store' })
    const stats = computeTerritoryStats({ stores: [review, cs(A), review2], sas: [sa('a', 'Ana')] })
    expect(stats.needsReview.count).toBe(2)
    expect(stats.needsReview.stores.map((s) => s.name)).toEqual(['A Store', 'B Store'])
    expect(stats.rows[0].storeCount).toBe(1)
    expect(stats.total.storeCount).toBe(3)
  })

  it('treats a store flagged needsReview as review even if classified to an SA', () => {
    const flagged = cs(A, { needsReview: true, needsReviewReason: 'x' })
    const stats = computeTerritoryStats({ stores: [flagged], sas: [sa('a', 'Ana')] })
    expect(stats.needsReview.count).toBe(1)
    expect(stats.rows[0].storeCount).toBe(0)
  })

  it('supports TBD labels: counted, no km, grouped by label, after SAs', () => {
    const tbd: StoreAssignee = { kind: 'label', label: 'New SA - Reyes' }
    const stats = computeTerritoryStats({
      stores: [cs(tbd, { area: 'Luzon' }), cs(tbd, { area: 'NCR' }), cs(A)],
      sas: [sa('a', 'Ana')],
    })
    expect(stats.rows.map((r) => r.name)).toEqual(['Ana', 'New SA - Reyes'])
    const row = stats.rows[1]
    expect(row.assignee).toEqual(tbd)
    expect(row).toMatchObject({ storeCount: 2, kmKnown: false, avgKm: null, maxKm: null })
    expect(row.byRegion).toEqual({ Luzon: 1, NCR: 1 })
  })

  it('does not drop a store assigned to an SA missing from the list', () => {
    const stats = computeTerritoryStats({ stores: [cs(B)], sas: [] })
    expect(stats.rows).toHaveLength(1)
    expect(stats.rows[0]).toMatchObject({ storeCount: 1, kmKnown: false })
    expect(stats.total.storeCount).toBe(1)
  })

  it('does not mutate its input', () => {
    const stores = [cs(A), cs(B)]
    const sas = [sa('b', 'Ben'), sa('a', 'Ana')]
    const snapshot = JSON.stringify({ stores, sas })
    computeTerritoryStats({ stores, sas })
    expect(JSON.stringify({ stores, sas })).toBe(snapshot)
  })
})
