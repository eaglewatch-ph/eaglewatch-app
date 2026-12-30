// The one count behind the Branches / Full / Partial / No Guard tiles, the SA line counts, the phone card's pill and the SA home
// Stores card. Today it counts the shift running now (guards on duty); on a past date, guards reported (and day guards who covered
// a night) against required.
import type { ShiftView } from '@/lib/soundoff/shift-board'

export type Viewing = 'today' | 'past' | 'future'
export type CoverageState = 'full' | 'partial' | 'none' | 'idle'
export type StoreShifts = { lastNight: ShiftView | null; dsShift: ShiftView; nsShift: ShiftView }

export function storeCoverage(store: StoreShifts, viewing: Viewing): { state: CoverageState; have: number; required: number } {
  const shifts = viewing === 'today'
    ? [store.lastNight, store.dsShift, store.nsShift].filter((s): s is ShiftView => !!s?.running)
    : viewing === 'past'
      ? [store.dsShift, store.nsShift].filter((s) => s.required > 0 && s.status !== 'closed')
      : []
  let have = 0
  let required = 0
  for (const s of shifts) {
    required += s.required
    have += Math.min(viewing === 'today' ? s.have : s.reported + s.coveredByDay, s.required)
  }
  const state = required === 0 ? 'idle' : have >= required ? 'full' : have === 0 ? 'none' : 'partial'
  return { state, have, required }
}

export function countCoverage(stores: StoreShifts[], viewing: Viewing) {
  const states = stores.map((s) => storeCoverage(s, viewing).state)
  const count = (state: CoverageState) => states.filter((s) => s === state).length
  return { totalStores: stores.length, fullCount: count('full'), partialCount: count('partial'), noneCount: count('none'), idleCount: count('idle') }
}
