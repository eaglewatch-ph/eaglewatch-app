// lib/store-shifts/to-fix.ts
//
// The "To fix" list on the store-shifts dashboards (McDonald's + Planet Sports): the data-quality items regrouped by
// the NEXT STEP, one row per store. A store's missing shift times sit in exactly one of the fill steps; everything else
// about that store is one row under "other". Pure: no React.

import { isPreticked } from './evidence-strength'
import type { BackfillSuggestion } from './load-dq-fix-context'
import type { DqItem } from './manpower-rollup'
import type { SaRef } from '@/lib/mcdo-stores/sa-name'

export type ToFixStep = 'ready' | 'check' | 'ask' | 'missing' | 'other'

/** Display order. */
export const TO_FIX_STEPS: readonly ToFixStep[] = ['ready', 'check', 'ask', 'missing', 'other']

export interface ToFixRow {
  detId: string
  store: string
  region: string
  saRefs: SaRef[]
  /** The items this row stands for: day before night. */
  items: DqItem[]
  suggestion?: BackfillSuggestion
}

export interface ToFix {
  steps: Record<ToFixStep, ToFixRow[]>
  /** DISTINCT stores across all steps (a store can have a fill row AND an "other" row). */
  stores: number
}

type Backfill = Record<string, BackfillSuggestion> | undefined

/** An authorized shift with no saved times. On a day-only client the night one is not that: it is a night post to remove. */
const isMissingTime = (i: DqItem, dayOnly: boolean) => i.kind === 'idof_no_window' && !(dayOnly && i.shift === 'night')

/** The step a store's missing shift times belong to. `strength` is the weakest tier across the missing shifts, so one
 *  shift with no sound-offs sends the whole store to "ask". */
function stepOf(sg: BackfillSuggestion | undefined, dayOnly: boolean): ToFixStep {
  if (!sg) return 'missing' // no suggestion loaded: a viewer without edit rights
  if (!sg.missing.day && (dayOnly || !sg.missing.night)) return 'other' // nothing fillable (half-typed times)
  if (isPreticked(sg.strength)) return 'ready'
  return sg.strength === 'none' ? 'ask' : 'check'
}

export function buildToFix(dq: DqItem[], backfill: Backfill, dayOnly: boolean): ToFix {
  const byStore = new Map<string, DqItem[]>()
  for (const item of dq) {
    const list = byStore.get(item.detId)
    if (list) list.push(item)
    else byStore.set(item.detId, [item])
  }
  const steps: Record<ToFixStep, ToFixRow[]> = { ready: [], check: [], ask: [], missing: [], other: [] }
  for (const [detId, items] of byStore) {
    const dayFirst = [...items].sort((a, b) => (a.shift === b.shift ? 0 : a.shift === 'day' ? -1 : 1))
    const { store, region, saRefs } = dayFirst[0]
    const row = (list: DqItem[]): ToFixRow => ({ detId, store, region, saRefs, items: list, suggestion: backfill?.[detId] })

    const missing = dayFirst.filter((i) => isMissingTime(i, dayOnly))
    let rest = dayFirst.filter((i) => !isMissingTime(i, dayOnly))
    // Day-only: "night post with no times" and "night post on a day-only client" are ONE problem with one action.
    if (dayOnly && rest.some((i) => i.kind === 'night_idof_dayonly')) rest = rest.filter((i) => i.kind !== 'idof_no_window')
    if (missing.length > 0) {
      const step = stepOf(backfill?.[detId], dayOnly)
      if (step === 'other') rest = [...missing, ...rest]
      else steps[step].push(row(missing))
    }
    if (rest.length > 0) steps.other.push(row(rest))
  }
  // Same collation as the fill dialog's sortSites. Low matches are flagged on the row, never reordered.
  for (const step of TO_FIX_STEPS) steps[step].sort((a, b) => a.store.localeCompare(b.store, 'en-PH'))
  return { steps, stores: byStore.size }
}

/** Distinct stores with an authorized shift that has no saved times. */
export function missingTimeStores(dq: DqItem[], dayOnly: boolean): number {
  return new Set(dq.filter((i) => isMissingTime(i, dayOnly)).map((i) => i.detId)).size
}

/** The fill dialog's site list: one per store with an `idof_no_window` item, with the server's suggestion.
 *  (The dialog itself drops the ones with nothing fillable.) */
export function missingTimeSites(dq: DqItem[], backfill: Backfill) {
  const seen = new Set<string>()
  return dq
    .filter((i) => i.kind === 'idof_no_window' && !seen.has(i.detId) && !!seen.add(i.detId))
    .map((i) => ({ detId: i.detId, store: i.store, region: i.region, suggestion: backfill?.[i.detId] }))
}
