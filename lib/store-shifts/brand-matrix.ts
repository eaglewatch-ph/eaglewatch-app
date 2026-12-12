// lib/store-shifts/brand-matrix.ts
// Brand x Area post-count matrix for fallback-basis clients (Planet Sports).
// `brand` lives only on StoreRollup, so this is a per-store aggregation (not the
// core's hours x shift ShiftSummary). Cells = authorized posts today
// (authDayToday + authNightToday) so totals reconcile to the client's authorized
// headcount; rows ordered by site count desc (spec §3), columns = config.regions
// plus any extra region present in the data.
import { buildRegionOrder, type ClientShiftConfig } from './clients'

/** The StoreRollup fields this builder reads (kept minimal for testability). */
export interface BrandMatrixInput {
  brand: string | null
  region: string
  authDayToday: number
  authNightToday: number
}

export interface BrandMatrixRow {
  brand: string
  siteCount: number
  /** area -> authorized post count */
  cells: Record<string, number>
  total: number
}

export interface BrandMatrix {
  areas: string[]
  rows: BrandMatrixRow[]
  areaTotals: Record<string, number>
  grandTotal: number
  totalSites: number
}

export function buildBrandMatrix(stores: BrandMatrixInput[], config: ClientShiftConfig): BrandMatrix {
  // Reuse the centralized region-ordering helper (shared with summarize/aggregate/snapshot
  // so column order never drifts); it appends a trailing 'Combined' which the matrix omits.
  const areas = buildRegionOrder(config.regions, stores).filter((r) => r !== 'Combined')

  const byBrand = new Map<string, BrandMatrixRow>()
  const areaTotals: Record<string, number> = Object.fromEntries(areas.map((a) => [a, 0]))
  let grandTotal = 0

  for (const s of stores) {
    const brand = s.brand ?? 'Other'
    const posts = (s.authDayToday || 0) + (s.authNightToday || 0)
    let row = byBrand.get(brand)
    if (!row) {
      row = { brand, siteCount: 0, cells: Object.fromEntries(areas.map((a) => [a, 0])), total: 0 }
      byBrand.set(brand, row)
    }
    row.siteCount += 1
    row.cells[s.region] = (row.cells[s.region] ?? 0) + posts
    row.total += posts
    areaTotals[s.region] = (areaTotals[s.region] ?? 0) + posts
    grandTotal += posts
  }

  const rows = [...byBrand.values()].sort(
    (a, b) => b.siteCount - a.siteCount || a.brand.localeCompare(b.brand),
  )

  return { areas, rows, areaTotals, grandTotal, totalSites: stores.length }
}
