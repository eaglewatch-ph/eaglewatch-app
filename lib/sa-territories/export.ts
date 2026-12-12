// Aggregate CSV rows for the territory stats table. Counts and straight-line km only: no store or home
// coordinates, no store names, so the file carries nothing the table does not already show.

import { normalizeFacetValue } from './region'
import { NO_REGION_KEY, type TerritoryStats } from './stats'

export const NO_REGION_LABEL = 'No region'

export const regionLabel = (key: string): string => (key === NO_REGION_KEY ? NO_REGION_LABEL : key)

export type StatsCsvRow = Record<string, string | number>

export interface StatsCsv {
  /** Column headers in order: SA, Stores, one per region, Average km, Farthest km. */
  columns: string[]
  rows: StatsCsvRow[]
}

const km = (v: number | null): string => (v === null ? '' : v.toFixed(1))

export function buildStatsCsv(stats: TerritoryStats): StatsCsv {
  const regionKeys = Object.keys(stats.total.byRegion).sort(
    (a, b) => Number(a === NO_REGION_KEY) - Number(b === NO_REGION_KEY) || a.localeCompare(b),
  )
  const columns = ['SA', 'Stores', ...regionKeys.map(regionLabel), 'Average km from home', 'Farthest km from home']
  const line = (
    name: string,
    storeCount: number,
    byRegion: Record<string, number>,
    avg: number | null,
    max: number | null,
  ): StatsCsvRow => {
    const row: StatsCsvRow = { SA: name, Stores: storeCount }
    for (const k of regionKeys) row[regionLabel(k)] = byRegion[k] ?? 0
    row['Average km from home'] = km(avg)
    row['Farthest km from home'] = km(max)
    return row
  }

  const reviewByRegion: Record<string, number> = {}
  for (const s of stats.needsReview.stores) {
    const k = normalizeFacetValue(s.area) ?? NO_REGION_KEY
    reviewByRegion[k] = (reviewByRegion[k] ?? 0) + 1
  }

  return {
    columns,
    rows: [
      ...stats.rows.map((r) => line(r.name, r.storeCount, r.byRegion, r.avgKm, r.maxKm)),
      line('Unassigned', stats.unassigned.storeCount, stats.unassigned.byRegion, null, null),
      line('Needs review', stats.needsReview.count, reviewByRegion, null, null),
      line('Total', stats.total.storeCount, stats.total.byRegion, null, null),
    ],
  }
}
