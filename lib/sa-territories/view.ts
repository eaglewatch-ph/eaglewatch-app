// Pure view-model for the territory map: which pins, home squares, shaded
// territories and home->store lines to draw, given the filter, the legend's
// hidden set and the "focused" SA. No clock, no I/O, no Leaflet; the Leaflet
// view and the test stub both render this same model.

import { convexHull, haversineKm } from './geo'
import { filterStoresByFacets } from './region'
import {
  NEEDS_REVIEW_COLOR,
  TBD_COLOR,
  UNASSIGNED_COLOR,
  colorForAssignee,
  unfilledColor,
} from './palette'
import type { ClassifiedStore, FacetFilter, StoreAssignee, TerritorySa } from './types'

export const UNASSIGNED_KEY = 'unassigned'
export const NEEDS_REVIEW_KEY = 'needs_review'
export const labelKey = (label: string): string => `label:${label}`

/** Stable legend / hide / focus key: employee id, `label:<text>`, 'unassigned' or 'needs_review'. */
export function assigneeKey(assignee: StoreAssignee): string {
  switch (assignee.kind) {
    case 'sa':
      return assignee.employeeId
    case 'label':
      return labelKey(assignee.label)
    case 'unassigned':
      return UNASSIGNED_KEY
    case 'needs_review':
      return NEEDS_REVIEW_KEY
  }
}

/** Legend bucket of a store. A flagged store counts under "Needs review", matching the stats. */
export function storeKey(c: ClassifiedStore): string {
  return c.store.needsReview ? NEEDS_REVIEW_KEY : assigneeKey(c.assignee)
}

/** Colour of a legend bucket (SA colours come from the palette). */
export function colorForKey(palette: ReadonlyMap<string, string>, key: string): string {
  if (key === UNASSIGNED_KEY) return UNASSIGNED_COLOR
  if (key === NEEDS_REVIEW_KEY) return NEEDS_REVIEW_COLOR
  if (key.startsWith('label:')) return TBD_COLOR
  return palette.get(key) ?? UNASSIGNED_COLOR
}

/** Classified stores that pass the region / McDo-group filter (same rule as the stats). */
export function filterClassified(
  stores: readonly ClassifiedStore[],
  region: FacetFilter,
  group: FacetFilter,
): ClassifiedStore[] {
  const keep = new Set(filterStoresByFacets(stores.map((c) => c.store), region, group).map((s) => s.detachmentId))
  return stores.filter((c) => keep.has(c.store.detachmentId))
}

export type LatLngTuple = [number, number]

export interface MapPin {
  id: string
  name: string
  storeCode: string | null
  position: LatLngTuple
  /** Legend bucket (see `storeKey`). */
  key: string
  /** Assigned SA's name when the store belongs to exactly one SA; else null. */
  saName: string | null
  color: string
  needsReview: boolean
  needsReviewReason: string | null
  /** Straight-line km from that SA's home; null unless the home is in the data. */
  km: number | null
  faded: boolean
  /** Proposed mode: the store changes SA in the open proposal (ring + arrow on the map). */
  moved: boolean
  /** Who covered it before the move (an SA name, a label, or "No SA"); null unless `moved`. */
  movedFrom: string | null
  /** Unfilled posts when pins are coloured by them; null in SA colouring or when not available. */
  unfilled?: number | null
}

export interface MapHome {
  key: string
  name: string
  position: LatLngTuple
  approximate: boolean
  color: string
  faded: boolean
}

export interface MapPolygon {
  key: string
  name: string
  color: string
  points: LatLngTuple[]
  faded: boolean
}

export interface MapLine {
  key: string
  color: string
  from: LatLngTuple
  to: LatLngTuple
  faded: boolean
}

export interface TerritoryMapModel {
  pins: MapPin[]
  homes: MapHome[]
  polygons: MapPolygon[]
  lines: MapLine[]
}

export interface MapModelInput {
  /** Already filtered by region / group. */
  stores: readonly ClassifiedStore[]
  sas: readonly TerritorySa[]
  palette: ReadonlyMap<string, string>
  /** Legend keys switched off. */
  hidden: ReadonlySet<string>
  /** Legend key of the SA picked in the stats table; others are drawn faded. */
  focusKey: string | null
  shade: boolean
  showLines: boolean
  /** Viewer's own employee id: their home shows even when they cover nothing in this filter. */
  ownEmployeeId: string | null
  /** Proposed mode: store id -> who covers it today, for every store the overlay moves. */
  moves?: ReadonlyMap<string, StoreAssignee>
  /** What PIN colour means (default 'sa'). Homes, lines and shaded territories always keep the SA colours. */
  colorBy?: 'sa' | 'unfilled'
  /** Store id -> unfilled posts, for 'unfilled'; a store missing here is "not available". */
  unfilled?: ReadonlyMap<string, number>
}

/** Display name of an assignee for the "moved from" line. */
function assigneeName(a: StoreAssignee, saById: ReadonlyMap<string, TerritorySa>): string {
  if (a.kind === 'sa') return saById.get(a.employeeId)?.name ?? 'Unknown SA'
  if (a.kind === 'label') return a.label
  return 'No SA'
}

export function buildTerritoryMapModel(input: MapModelInput): TerritoryMapModel {
  const { palette, hidden, focusKey } = input
  const saById = new Map(input.sas.map((s) => [s.employeeId, s]))
  const isFaded = (key: string): boolean => focusKey !== null && key !== focusKey

  const pins: MapPin[] = []
  const hullPoints = new Map<string, { lat: number; lng: number }[]>()
  const lines: MapLine[] = []
  const covered = new Set<string>()

  for (const c of input.stores) {
    const { store, assignee } = c
    const key = storeKey(c)
    const saId = assignee.kind === 'sa' ? assignee.employeeId : null
    if (saId) covered.add(saId)
    if (store.lat === null || store.lng === null || hidden.has(key)) continue

    const sa = saId ? saById.get(saId) : undefined
    const home = sa?.home ?? null
    const color = colorForAssignee(palette, assignee)
    const from = input.moves?.get(store.detachmentId)
    const position: LatLngTuple = [store.lat, store.lng]
    const byUnfilled = input.colorBy === 'unfilled'
    const unfilled = byUnfilled ? (input.unfilled?.get(store.detachmentId) ?? null) : null
    pins.push({
      id: store.detachmentId,
      name: store.name,
      storeCode: store.storeCode,
      position,
      key,
      saName: sa?.name ?? (assignee.kind === 'label' ? assignee.label : null),
      color: byUnfilled ? unfilledColor(unfilled) : color,
      unfilled,
      needsReview: store.needsReview,
      needsReviewReason: store.needsReviewReason,
      km: home ? haversineKm(home, { lat: store.lat, lng: store.lng }) : null,
      faded: isFaded(key),
      moved: from !== undefined,
      movedFrom: from === undefined ? null : assigneeName(from, saById),
    })

    if (saId && key === saId) {
      const list = hullPoints.get(saId) ?? []
      list.push({ lat: store.lat, lng: store.lng })
      hullPoints.set(saId, list)
      if (input.showLines && home) {
        lines.push({
          key: `${saId}:${store.detachmentId}`,
          color,
          from: [home.lat, home.lng],
          to: position,
          faded: isFaded(saId),
        })
      }
    }
  }

  const polygons: MapPolygon[] = []
  if (input.shade) {
    for (const [saId, pts] of hullPoints) {
      const hull = convexHull(pts)
      if (hull.length < 3) continue
      polygons.push({
        key: saId,
        name: saById.get(saId)?.name ?? 'SA',
        color: palette.get(saId) ?? UNASSIGNED_COLOR,
        points: hull.map((p): LatLngTuple => [p.lat, p.lng]),
        faded: isFaded(saId),
      })
    }
  }

  const homes: MapHome[] = []
  for (const sa of input.sas) {
    if (!sa.home || hidden.has(sa.employeeId)) continue
    if (!covered.has(sa.employeeId) && sa.employeeId !== input.ownEmployeeId) continue
    homes.push({
      key: sa.employeeId,
      name: sa.name,
      position: [sa.home.lat, sa.home.lng],
      approximate: sa.home.approximate,
      color: palette.get(sa.employeeId) ?? UNASSIGNED_COLOR,
      faded: isFaded(sa.employeeId),
    })
  }

  return { pins, homes, polygons, lines }
}

/** Points the camera should frame: the focused SA's pins and home, else every visible pin. */
export function framingPoints(model: TerritoryMapModel, focusKey: string | null): LatLngTuple[] {
  if (focusKey !== null) {
    const own = [
      ...model.pins.filter((p) => p.key === focusKey).map((p) => p.position),
      ...model.homes.filter((h) => h.key === focusKey).map((h) => h.position),
    ]
    if (own.length > 0) return own
  }
  return model.pins.map((p) => p.position)
}
