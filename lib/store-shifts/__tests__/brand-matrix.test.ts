import { describe, it, expect } from 'vitest'
import { buildBrandMatrix, type BrandMatrixInput } from '../brand-matrix'
import { PS_CONFIG } from '../clients'
import type { AuthStoreRow } from '../auth-view'

// Minimal StoreRollup-shaped fixtures (only the fields buildBrandMatrix reads).
function store(over: Partial<BrandMatrixInput>): BrandMatrixInput {
  return { brand: 'Other', region: 'NCR', authDayToday: 1, authNightToday: 0, ...over }
}

describe('buildBrandMatrix', () => {
  it('counts a closed-since store (closedOn set) in its brand/area cell and in totalSites — the as-of cohort list', () => {
    const row = (over: Partial<AuthStoreRow>): AuthStoreRow => ({
      id: 'x', name: 'X', region: 'NCR', area: 'NCR', brand: 'Planet Sports', closedOn: null,
      authDayToday: 1, authNightToday: 0, authManHoursDay: 12, authManHoursNight: 0, ...over,
    })
    const m = buildBrandMatrix(
      [row({ id: 'open' }), row({ id: 'closed', closedOn: '2026-09-20', authDayToday: 2 })],
      PS_CONFIG,
    )
    expect(m.rows).toHaveLength(1)
    expect(m.rows[0]).toMatchObject({ brand: 'Planet Sports', siteCount: 2, total: 3 })
    expect(m.rows[0].cells.NCR).toBe(3)
    expect(m.grandTotal).toBe(3)
    expect(m.totalSites).toBe(2)
  })

  it('sums authorized posts per brand x area and orders rows by site count desc', () => {
    const stores: BrandMatrixInput[] = [
      store({ brand: 'Foot Locker', region: 'NCR', authDayToday: 1 }),
      store({ brand: 'Foot Locker', region: 'NCR', authDayToday: 2 }),
      store({ brand: 'Foot Locker', region: 'Visayas', authDayToday: 1 }),
      store({ brand: 'Planet Sports', region: 'NCR', authDayToday: 1 }),
      store({ brand: 'Planet Sports', region: 'Luzon', authDayToday: 1 }),
      store({ brand: 'Planet Sports', region: 'Mindanao', authDayToday: 1 }),
      store({ brand: 'Planet Sports', region: 'Visayas', authDayToday: 1 }),
    ]
    const m = buildBrandMatrix(stores, PS_CONFIG)

    // columns are the 4 PS areas, in config order
    expect(m.areas).toEqual(['NCR', 'Luzon', 'Visayas', 'Mindanao'])

    // Planet Sports has 4 sites, Foot Locker has 3 -> PS row first
    expect(m.rows.map((r) => r.brand)).toEqual(['Planet Sports', 'Foot Locker'])

    const fl = m.rows.find((r) => r.brand === 'Foot Locker')!
    expect(fl.siteCount).toBe(3)
    expect(fl.cells.NCR).toBe(3) // 1 + 2 authorized posts
    expect(fl.cells.Visayas).toBe(1)
    expect(fl.cells.Luzon).toBe(0)
    expect(fl.total).toBe(4)

    expect(m.areaTotals.NCR).toBe(4) // FL 3 + PS 1
    expect(m.grandTotal).toBe(8)
    expect(m.totalSites).toBe(7)
  })

  it('counts night authorized posts too (day-only anomaly still shows in totals)', () => {
    const m = buildBrandMatrix(
      [store({ brand: 'Skechers', region: 'NCR', authDayToday: 1, authNightToday: 1 })],
      PS_CONFIG,
    )
    expect(m.rows[0].cells.NCR).toBe(2)
    expect(m.grandTotal).toBe(2)
  })

  it('includes a store with zero authorized posts in siteCount but not in post totals', () => {
    const m = buildBrandMatrix(
      [store({ brand: 'Hollister', region: 'NCR', authDayToday: 0, authNightToday: 0 })],
      PS_CONFIG,
    )
    expect(m.rows[0].siteCount).toBe(1)
    expect(m.rows[0].total).toBe(0)
    expect(m.grandTotal).toBe(0)
  })

  it('appends an unexpected area (region fallback) as an extra column, never drops it', () => {
    const m = buildBrandMatrix(
      [store({ brand: 'Converse', region: 'Other', authDayToday: 1 })],
      PS_CONFIG,
    )
    expect(m.areas).toEqual(['NCR', 'Luzon', 'Visayas', 'Mindanao', 'Other'])
    expect(m.areaTotals.Other).toBe(1)
  })

  it('maps a null brand to Other', () => {
    const m = buildBrandMatrix([store({ brand: null, region: 'NCR', authDayToday: 1 })], PS_CONFIG)
    expect(m.rows[0].brand).toBe('Other')
  })

  it('breaks a site-count tie by brand name ascending', () => {
    const m = buildBrandMatrix(
      [store({ brand: 'Sports Direct' }), store({ brand: 'Converse' })],
      PS_CONFIG,
    )
    expect(m.rows.map((r) => r.brand)).toEqual(['Converse', 'Sports Direct'])
  })
})
