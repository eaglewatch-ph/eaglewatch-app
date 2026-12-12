import type { Candidate, StoreLite } from '@/lib/mcdo-stores/match'
import type { GuardCoverage } from '@/lib/mcdo-stores/coverage'

export type ReconClassification = 'roving' | 'non_store' | 'no_store_found' | 'franchise'

export const RECON_CLASSIFICATIONS: ReconClassification[] = ['roving', 'non_store', 'no_store_found', 'franchise']

export const CLASSIFICATION_LABELS: Record<ReconClassification, string> = {
  roving: 'Roving / multi-store',
  non_store: 'Non-store post',
  no_store_found: 'No store in chart',
  franchise: 'Franchise store (never sent)',
}

export type DetachmentLite = {
  id: string
  name: string
  status: string
  city: string | null
  area: string | null
  latitude: number | null
  longitude: number | null
  store_code: string | null
}

// One queue row per detachment that still needs a decision.
export type ReconRow = {
  detachment: DetachmentLite
  candidates: Candidate[]
  saName: string | null
  coverage: GuardCoverage
  // Approved UIRs held for a missing store link (uir_mcdo_sends, no_store_link), by detachment.
  // Absent / 0 = none, or the count read failed (the page then passes heldFailed).
  heldCount?: number
  // PHT day ("YYYY-MM-DD") of the latest held / approved-unsent UIR of this post (lib/mcdo-stores/closed-store-link.ts). The manual picker
  // offers a closed store (ReconcileData.closedUnlinkedStores, shipped once) when it closed on or after that day. Set by the page for
  // posts with held UIRs only; absent = none waiting or unreadable, so no closed store is offered.
  latestUnsentDay?: string
}

// Queue order: most held UIRs first, then most-confident match first (bulk-confirm candidates surface at top).
export function compareReconRows(a: ReconRow, b: ReconRow): number {
  return ((b.heldCount ?? 0) - (a.heldCount ?? 0)) || ((b.candidates[0]?.score ?? 0) - (a.candidates[0]?.score ?? 0))
}

export type ClassifiedRow = {
  detachment: DetachmentLite
  classification: ReconClassification
  note: string | null
  coverage: GuardCoverage
  /** Roving posts only: the stores this post covers (mcdo_roving_stores), any store, linked to its own post or not. */
  rovingStores?: StoreLite[]
  /** Roving posts only: reports held as "store not picked" (hold reason no_roving_pick). Absent = 0 or the count read failed. */
  rovingPickHeld?: number
}

/** A store's side of a link: the ROG chart row plus when it closed (null = open). */
export type LinkedStore = StoreLite & { closed_at: string | null }

// One row per linked detachment <-> store pair (the Linked tab).
export type LinkedRow = {
  detachment: DetachmentLite
  store: LinkedStore
  saName: string | null
  coverage: GuardCoverage
}

export type ReportBuckets = {
  classified: ClassifiedRow[]            // intentionally unlinked
  storesOursUnlinked: StoreLite[]        // agency='Eaglewatch' AND detachment_id IS NULL (open stores)
  /** Stores linked to a detachment this page cannot show (a non-McDo detachment, or one the viewer's RLS hides): in no other list. */
  storesLinkedElsewhere: StoreLite[]
}

export type ReconCounts = {
  activeTotal: number
  activeLinked: number
  activeResolved: number   // linked OR classified
  activeFranchise: number  // active posts classified franchise (a subset of activeResolved)
}

export type ReconcileData = {
  rows: ReconRow[]              // every unlinked, unclassified detachment (any status); the client filters by status
  linkedRows: LinkedRow[]
  unlinkedStores: StoreLite[]   // open unlinked stores, for the manual store picker (client-side search)
  closedUnlinkedStores: StoreLite[] // closed unlinked stores, shipped once; the picker filters them per post by ReconRow.latestUnsentDay
  openStores: StoreLite[]       // every open store, linked or not: the roving list editor's search (a store may be on a roving list and linked to its own post)
  report: ReportBuckets
  counts: ReconCounts
  /** False on a server-action response render, which skips the guard reads: every row then carries UNAVAILABLE_COVERAGE
   *  as a placeholder and the client keeps its earlier snapshot instead. True on every full render. */
  coverageLoaded: boolean
}

export type { Candidate, StoreLite } from '@/lib/mcdo-stores/match'
