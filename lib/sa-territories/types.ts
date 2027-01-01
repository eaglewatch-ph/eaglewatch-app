// Shared plain-data types for the SA territory map. Everything here is
// serialisable (crosses the RSC boundary); the loader (later task) produces it.

import type { DqItem, StoreRollup } from '@/lib/store-shifts/manpower-rollup'
import type { StoreShiftCounts } from '@/lib/store-shifts/sa-workload'

export interface TerritoryStore {
  detachmentId: string
  name: string
  storeCode: string | null
  status: string
  lat: number | null
  lng: number | null
  /** `detachments.area`, exactly as stored (McDo: Luzon / NCR). */
  area: string | null
  city: string | null
  /** `mcdo_stores.region` (NORTH / SOUTH / VISMIN), the optional "McDo group". */
  storeRegion: string | null
  /** Employees holding a canonical SA assignment (position = 'Security Assistant'). */
  saEmployeeIds: string[]
  needsReview: boolean
  needsReviewReason: string | null
}

export interface TerritoryHome {
  lat: number
  lng: number
  /** True when the geocode is not rooftop-grade. */
  approximate: boolean
}

export interface TerritorySa {
  employeeId: string
  name: string
  employeeType: string
  /** Null when the viewer may not see it, or the employee has no coordinates. */
  home: TerritoryHome | null
}

/** An SA not yet in the app ("TBD"), used by proposals in PR B. */
export interface TerritoryTbdLabel {
  kind: 'label'
  label: string
}

/** Who covers a store, already classified by the loader (position predicate). */
export type StoreAssignee =
  | { kind: 'sa'; employeeId: string }
  | TerritoryTbdLabel
  | { kind: 'unassigned' }
  | { kind: 'needs_review' }

export interface ClassifiedStore {
  store: TerritoryStore
  assignee: StoreAssignee
}

/** Narrowing for one facet (region or McDo group). */
export type FacetFilter =
  | { kind: 'all' }
  | { kind: 'none' }
  | { kind: 'value'; value: string }
  /** A grouped option: every store whose value is not exactly one of `excluded`, missing values included. */
  | { kind: 'outside'; value: string; excluded: readonly string[] }

export interface FacetOption {
  /** Stable URL/select value: 'all', 'none', or the stored value itself. */
  value: string
  label: string
  filter: FacetFilter
  count: number
}

/** What the viewer may see; decided server-side, so the client never has to guess. */
export interface TerritoryViewer {
  isAdmin: boolean
  /** The viewer's own employee row (primary login, else a lone alias), or null. */
  ownEmployeeId: string | null
  /** True when at least one home pin may be shown to this viewer. */
  canSeeHomes: boolean
}

/** Everything the territory page needs, plain and serialisable (crosses the RSC boundary). */
export interface TerritoryPageData {
  stores: ClassifiedStore[]
  sas: TerritorySa[]
  viewer: TerritoryViewer
  /** Stores without coordinates: counted and listed, never dropped. */
  unmappedCount: number
  /**
   * Homes of employees who cover no store (yet), by employee id: a free SA a proposal can move stores to. Filled for an
   * admin viewer who may see homes AND gets the proposal editor, and only for the SAs the editor can pick; `{}` for
   * everyone else (the same gate as `TerritorySa.home`).
   */
  otherHomes: Record<string, TerritoryHome>
}

/** A territory proposal (`sa_territory_proposals`), camelCased and serialisable. */
export interface ProposalSummary {
  id: string
  clientId: string
  name: string
  note: string | null
  status: 'draft' | 'applied' | 'discarded'
  /** ISO timestamps; null when the value is not known client-side (a just-created proposal). */
  createdAt: string | null
  updatedAt: string | null
}

/**
 * Last inspection and today's sound-offs per store (lib/sa-territories/store-facts.ts). `storeIds` = the stores asked for: a
 * store outside it is unknown, and one inside it but absent from a `byStore` has none (for the inspection, it must also be in
 * `lastInspection.storeIds`, the stores that read answered). `ok: false` = could not load.
 */
export interface StoreFacts {
  /** 'own' = a plain SA viewer: `storeIds` are their stores only, and the inspections are the ones they may see. */
  scope: 'all' | 'own'
  storeIds: string[]
  /** Store id -> the newest `inspected_at`. */
  lastInspection: { ok: true; storeIds: string[]; byStore: Record<string, string> } | { ok: false }
  /** Store id -> guard sound-offs filed today. */
  soundoffsToday: { ok: true; byStore: Record<string, number> } | { ok: false }
}

/** Hours, guards and data-quality items per store (lib/sa-territories/rollup.ts). `ok: false` = they could not load. */
export type TerritoryRollup =
  | {
      ok: true
      stores: StoreRollup[]
      dq: DqItem[]
      /** `windowCoverage(...).problem`: the stores behind the "no shift times" filter. */
      noWindowIds: string[]
      /** Day / night posts per detachment id. */
      shiftCounts: StoreShiftCounts
      /** The guard-phone read failed: every phone is unknown, not "none on file". */
      phonesUnavailable: boolean
      /** Detachment id -> the store-group label Manpower shows (ungrouped stores absent); null = groups could not load. */
      storeGroups: Record<string, string> | null
    }
  | { ok: false }
