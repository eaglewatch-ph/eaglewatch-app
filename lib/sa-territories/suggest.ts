// "Suggest balance": pure, deterministic move suggestions over the stores as the open proposal leaves them (the overlay).
// Never applied by itself; the editor shows them and the admin adds them one by one or all at once. No clock, no I/O.
//
// RULE. A store covered by exactly one SA is suggested for a move to the NEAREST OTHER SA home (straight-line, ties to the
// lower employee id) when BOTH hold, judged on running counts:
//   1. distance: the store is at least MIN_SAVING_KM closer to that SA's home than to its current SA's home;
//   2. balance:  count(current SA) - count(target SA) >= 2 (so after the move the target is still not above the source, and
//      the sum of squared per-SA store counts strictly falls, i.e. the spread of counts shrinks).
// Candidates are visited by distance saved, biggest first (ties: store name, then id). Each accepted suggestion updates the
// running counts before the next candidate is judged, so one SA is never drained or flooded beyond the rule. Only the nearest
// other home is tried for a store: if it fails the balance test the store is left alone.
//
// SKIPPED AND COUNTED (never dropped silently): stores with no coordinates, stores whose current SA has no home pin (so no
// current distance), and SAs without a home pin (never a target). Needs-review stores, unassigned stores and TBD-label stores
// are not SA-covered and are out of scope. Counts per SA include every store the SA covers, mapped or not.

import { haversineKm } from './geo'
import type { ClassifiedStore, TerritorySa } from './types'

/** A move must save at least this much straight-line distance to be worth suggesting. */
export const MIN_SAVING_KM = 0.1

export interface BalanceSuggestion {
  detachmentId: string
  storeName: string
  storeCode: string | null
  fromEmployeeId: string
  toEmployeeId: string
  fromKm: number
  toKm: number
  savedKm: number
  /** Store counts of the two SAs just before this suggestion (running, so later ones build on earlier ones). */
  fromCountBefore: number
  toCountBefore: number
}

export interface BalanceSkipped {
  /** SA-covered stores with no coordinates. */
  storesWithoutCoordinates: number
  /** SA-covered, mapped stores whose current SA has no home pin. */
  storesWithoutHome: number
  /** SAs known to the page that have no home pin (never a target). */
  sasWithoutHome: number
}

export interface BalanceSuggestions {
  suggestions: BalanceSuggestion[]
  skipped: BalanceSkipped
}

export interface SuggestInput {
  /** The stores as the proposal leaves them (the overlay), all regions. */
  stores: readonly ClassifiedStore[]
  sas: readonly TerritorySa[]
  /** When given, only these employees may be targets (the editor's pickable SAs). */
  targetIds?: ReadonlySet<string>
}

export function suggestBalance(input: SuggestInput): BalanceSuggestions {
  const homes = new Map<string, { lat: number; lng: number }>()
  for (const sa of input.sas) if (sa.home) homes.set(sa.employeeId, sa.home)
  const skipped: BalanceSkipped = {
    storesWithoutCoordinates: 0,
    storesWithoutHome: 0,
    sasWithoutHome: input.sas.filter((s) => !s.home).length,
  }

  const counts = new Map<string, number>()
  for (const sa of input.sas) counts.set(sa.employeeId, 0)
  const targets = [...homes.keys()].filter((id) => !input.targetIds || input.targetIds.has(id)).sort()

  interface Candidate {
    c: ClassifiedStore
    from: string
    to: string
    fromKm: number
    toKm: number
  }
  const candidates: Candidate[] = []
  for (const c of input.stores) {
    if (c.store.needsReview || c.assignee.kind !== 'sa') continue
    const from = c.assignee.employeeId
    counts.set(from, (counts.get(from) ?? 0) + 1)
    if (c.store.lat === null || c.store.lng === null) {
      skipped.storesWithoutCoordinates += 1
      continue
    }
    const fromHome = homes.get(from)
    if (!fromHome) {
      skipped.storesWithoutHome += 1
      continue
    }
    const at = { lat: c.store.lat, lng: c.store.lng }
    let best: { id: string; km: number } | null = null
    for (const id of targets) {
      if (id === from) continue
      const km = haversineKm(homes.get(id)!, at)
      if (best === null || km < best.km) best = { id, km }
    }
    if (!best) continue
    const fromKm = haversineKm(fromHome, at)
    if (best.km <= fromKm - MIN_SAVING_KM) candidates.push({ c, from, to: best.id, fromKm, toKm: best.km })
  }

  candidates.sort(
    (a, b) =>
      b.fromKm - b.toKm - (a.fromKm - a.toKm) ||
      a.c.store.name.localeCompare(b.c.store.name) ||
      a.c.store.detachmentId.localeCompare(b.c.store.detachmentId),
  )

  const suggestions: BalanceSuggestion[] = []
  for (const k of candidates) {
    const fromCount = counts.get(k.from) ?? 0
    const toCount = counts.get(k.to) ?? 0
    if (fromCount - toCount < 2) continue
    counts.set(k.from, fromCount - 1)
    counts.set(k.to, toCount + 1)
    suggestions.push({
      detachmentId: k.c.store.detachmentId,
      storeName: k.c.store.name,
      storeCode: k.c.store.storeCode,
      fromEmployeeId: k.from,
      toEmployeeId: k.to,
      fromKm: k.fromKm,
      toKm: k.toKm,
      savedKm: k.fromKm - k.toKm,
      fromCountBefore: fromCount,
      toCountBefore: toCount,
    })
  }
  return { suggestions, skipped }
}
