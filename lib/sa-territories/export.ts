// Aggregate CSV rows for the territory stats table. Counts and straight-line km only: no store or home
// coordinates, no store names, so the file carries nothing the table does not already show.

import type { TerritoryClientConfig } from './clients'
import { normalizeFacetValue } from './region'
import { NO_REGION_KEY, type TerritoryStats } from './stats'
import { NOT_IN_TERRITORIES_KEY, type SaGroup } from './store-list'

export const NO_REGION_LABEL = 'No region'

export const regionLabel = (key: string): string => (key === NO_REGION_KEY ? NO_REGION_LABEL : key)

export type StatsCsvRow = Record<string, string | number>

export interface StatsCsv {
  /** Column headers in order: SA, Stores, one per region, Average km, Farthest km. */
  columns: string[]
  rows: StatsCsvRow[]
}

const km = (v: number | null): string => (v === null ? '' : v.toFixed(1))

/** The roll-up totals to add: `groups` = `groupBySa` of the same filtered list the stats were computed from. */
export interface StatsCsvRollup {
  client: TerritoryClientConfig
  groups: readonly SaGroup[]
}

const total = (v: number | null): number | string => (v === null ? '' : Math.round(v * 100) / 100)

/** Today's columns, then (only when the roll-up is there) its totals. Stores only the roll-up knows get their own row. */
export function buildStatsCsv(stats: TerritoryStats, rollup?: StatsCsvRollup): StatsCsv {
  const groups = rollup && rollup.groups.every((g) => g.totals.manHours !== null) ? rollup.groups : null
  // Listed even when some group's totals are unknown: these stores are in the file only through this row.
  const outside = rollup?.groups.find((g) => g.key === NOT_IN_TERRITORIES_KEY)
  const allByRegion = { ...stats.total.byRegion }
  for (const [k, n] of Object.entries(outside?.byRegion ?? {})) allByRegion[k] = (allByRegion[k] ?? 0) + n

  const extra: [string, (g: SaGroup) => number | null][] = groups
    ? [
        ['Day posts', (g) => g.totals.dayPosts],
        ...(rollup!.client.dayOnly ? [] : [['Night posts', (g: SaGroup) => g.totals.nightPosts] as [string, (g: SaGroup) => number | null]]),
        [`${rollup!.client.manHoursBasis === 'scheduled' ? 'Scheduled' : 'Authorized'} man-hours per day`, (g) => g.totals.manHours],
        ['Relievers', (g) => g.totals.relievers],
        ['Unfilled posts (roster)', (g) => g.totals.unfilled],
        ['To fix', (g) => g.totals.dqCount],
      ]
    : []

  const regionKeys = Object.keys(allByRegion).sort(
    (a, b) => Number(a === NO_REGION_KEY) - Number(b === NO_REGION_KEY) || a.localeCompare(b),
  )
  const columns = [
    'SA', 'Stores', ...regionKeys.map(regionLabel), 'Average km from home', 'Farthest km from home', ...extra.map(([h]) => h),
  ]
  const line = (
    name: string,
    storeCount: number,
    byRegion: Record<string, number>,
    avg: number | null,
    max: number | null,
    /** Group keys this row sums; one for an SA, all of them for Total. */
    keys: readonly string[],
  ): StatsCsvRow => {
    const row: StatsCsvRow = { SA: name, Stores: storeCount }
    for (const k of regionKeys) row[regionLabel(k)] = byRegion[k] ?? 0
    row['Average km from home'] = km(avg)
    row['Farthest km from home'] = km(max)
    const own = (groups ?? []).filter((g) => keys.includes(g.key))
    for (const [header, value] of extra) row[header] = total(own.reduce((sum, g) => sum + (value(g) ?? 0), 0))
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
      ...stats.rows.map((r) => line(r.name, r.storeCount, r.byRegion, r.avgKm, r.maxKm, [r.key])),
      line('Unassigned', stats.unassigned.storeCount, stats.unassigned.byRegion, null, null, ['unassigned']),
      line('Needs review', stats.needsReview.count, reviewByRegion, null, null, ['needs_review']),
      ...(outside ? [line('Not in territories', outside.totals.stores, outside.byRegion, null, null, [outside.key])] : []),
      line('Total', stats.total.storeCount + (outside?.totals.stores ?? 0), allByRegion, null, null, (groups ?? []).map((g) => g.key)),
    ],
  }
}
