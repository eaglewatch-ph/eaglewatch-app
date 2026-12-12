// Per-SA territory statistics over already-classified stores. Pure: no clock,
// no I/O. Stats follow the region / McDo-group filter, so every figure here is
// "within the current filter".

import { haversineKm } from './geo'
import { filterStoresByFacets, normalizeFacetValue } from './region'
import type {
  ClassifiedStore,
  FacetFilter,
  TerritorySa,
  TerritoryStore,
  TerritoryTbdLabel,
} from './types'

/** `byRegion` key for stores with no area ("No region"). Real areas are never empty. */
export const NO_REGION_KEY = ''

export type StatsRowAssignee = { kind: 'sa'; employeeId: string } | TerritoryTbdLabel

export interface SaStatsRow {
  /** Stable React key: employee id, or `label:<text>` for a TBD label. */
  key: string
  assignee: StatsRowAssignee
  name: string
  storeCount: number
  /** Store counts per area; sums to `storeCount`. */
  byRegion: Record<string, number>
  /** Average straight-line km home -> store over stores with coordinates; null when unknown. */
  avgKm: number | null
  maxKm: number | null
  /** True when km could be computed (home known and at least one mapped store). */
  kmKnown: boolean
  /** Stores counted above that have no coordinates (left out of km, never dropped). */
  unmappedCount: number
}

export interface BucketStats {
  storeCount: number
  byRegion: Record<string, number>
}

export interface TerritoryStats {
  rows: SaStatsRow[]
  unassigned: BucketStats
  needsReview: { count: number; stores: TerritoryStore[] }
  /** Every store in the filter: rows + unassigned + needs review. */
  total: BucketStats
}

export interface TerritoryStatsInput {
  stores: readonly ClassifiedStore[]
  sas: readonly TerritorySa[]
  region?: FacetFilter
  group?: FacetFilter
}

const ALL: FacetFilter = { kind: 'all' }
const UNKNOWN_SA_NAME = 'Unknown SA'

const regionKey = (area: string | null): string => normalizeFacetValue(area) ?? NO_REGION_KEY

function bump(map: Record<string, number>, key: string): void {
  map[key] = (map[key] ?? 0) + 1
}

interface Accumulator {
  row: SaStatsRow
  home: TerritorySa['home']
  kmSum: number
  kmCount: number
}

function newAccumulator(assignee: StatsRowAssignee, name: string, home: TerritorySa['home']): Accumulator {
  return {
    row: {
      key: assignee.kind === 'sa' ? assignee.employeeId : `label:${assignee.label}`,
      assignee,
      name,
      storeCount: 0,
      byRegion: {},
      avgKm: null,
      maxKm: null,
      kmKnown: false,
      unmappedCount: 0,
    },
    home,
    kmSum: 0,
    kmCount: 0,
  }
}

const byName = (a: SaStatsRow, b: SaStatsRow): number =>
  a.name.localeCompare(b.name) || a.key.localeCompare(b.key)

export function computeTerritoryStats(input: TerritoryStatsInput): TerritoryStats {
  const region = input.region ?? ALL
  const group = input.group ?? ALL
  const visible = filterStoresByFacets(
    input.stores.map((c) => c.store),
    region,
    group,
  )
  const visibleIds = new Set(visible.map((s) => s.detachmentId))
  const classified = input.stores.filter((c) => visibleIds.has(c.store.detachmentId))

  const bySa = new Map<string, Accumulator>()
  for (const sa of input.sas) {
    bySa.set(sa.employeeId, newAccumulator({ kind: 'sa', employeeId: sa.employeeId }, sa.name, sa.home))
  }
  const byLabel = new Map<string, Accumulator>()
  const unassigned: BucketStats = { storeCount: 0, byRegion: {} }
  const total: BucketStats = { storeCount: 0, byRegion: {} }
  const reviewStores: TerritoryStore[] = []

  for (const { store, assignee } of classified) {
    const key = regionKey(store.area)
    total.storeCount += 1
    bump(total.byRegion, key)

    if (store.needsReview || assignee.kind === 'needs_review') {
      reviewStores.push(store)
      continue
    }
    if (assignee.kind === 'unassigned') {
      unassigned.storeCount += 1
      bump(unassigned.byRegion, key)
      continue
    }

    let acc: Accumulator
    if (assignee.kind === 'sa') {
      let found = bySa.get(assignee.employeeId)
      if (!found) {
        found = newAccumulator({ kind: 'sa', employeeId: assignee.employeeId }, UNKNOWN_SA_NAME, null)
        bySa.set(assignee.employeeId, found)
      }
      acc = found
    } else {
      let found = byLabel.get(assignee.label)
      if (!found) {
        found = newAccumulator({ kind: 'label', label: assignee.label }, assignee.label, null)
        byLabel.set(assignee.label, found)
      }
      acc = found
    }

    acc.row.storeCount += 1
    bump(acc.row.byRegion, key)
    if (store.lat === null || store.lng === null) {
      acc.row.unmappedCount += 1
    } else if (acc.home) {
      const km = haversineKm(acc.home, { lat: store.lat, lng: store.lng })
      acc.kmSum += km
      acc.kmCount += 1
      acc.row.maxKm = acc.row.maxKm === null ? km : Math.max(acc.row.maxKm, km)
    }
  }

  const finish = (acc: Accumulator): SaStatsRow => {
    if (acc.kmCount > 0) {
      acc.row.kmKnown = true
      acc.row.avgKm = acc.kmSum / acc.kmCount
    }
    return acc.row
  }

  reviewStores.sort((a, b) => a.name.localeCompare(b.name) || a.detachmentId.localeCompare(b.detachmentId))

  return {
    rows: [...[...bySa.values()].map(finish).sort(byName), ...[...byLabel.values()].map(finish).sort(byName)],
    unassigned,
    needsReview: { count: reviewStores.length, stores: reviewStores },
    total,
  }
}
