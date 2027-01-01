// The one count behind the Branches / Full / Partial / No Guard tiles, the SA line counts, the phone card's pill and the SA home
// Stores card. Today it counts the shift running now (guards on duty); on a past date, guards reported (and day guards who covered
// a night) against required.
import type { Duty, ShiftCode, ShiftView } from '@/lib/soundoff/shift-board'

export type Viewing = 'today' | 'past' | 'future'
export type CoverageState = 'full' | 'partial' | 'none' | 'idle'
export type StoreShifts = { lastNight: ShiftView | null; dsShift: ShiftView; nsShift: ShiftView }

/** The shifts on the page, last night (today's page only) first. */
const shiftsOf = (store: StoreShifts) => [store.lastNight, store.dsShift, store.nsShift].filter((s): s is ShiftView => !!s)

/** The shifts that count: today the ones running now, on a past date both of that date's. */
export function coveredShifts(store: StoreShifts, viewing: Viewing): ShiftView[] {
  if (viewing === 'today') return shiftsOf(store).filter((s) => s.running)
  return viewing === 'past' ? [store.dsShift, store.nsShift].filter((s) => s.required > 0 && s.status !== 'closed') : []
}

export function storeCoverage(store: StoreShifts, viewing: Viewing): { state: CoverageState; have: number; required: number } {
  const shifts = coveredShifts(store, viewing)
  let have = 0
  let required = 0
  for (const s of shifts) {
    required += s.required
    have += Math.min(viewing === 'today' ? s.have : s.reported + s.coveredByDay, s.required)
  }
  const state = required === 0 ? 'idle' : have >= required ? 'full' : have === 0 ? 'none' : 'partial'
  return { state, have, required }
}

/** Who the phone card names under that count. Today: the guards with a duty still open on a shift that is running or not over yet, so
 *  a guard who started early is named (with the shift) before the count takes that shift. On a past date: everyone who reported, day
 *  then night. One line per guard and shift. */
export function cardDuties(store: StoreShifts, viewing: Viewing): { shift: ShiftCode; duty: Duty }[] {
  if (viewing === 'future') return []
  const shifts = viewing === 'today'
    ? shiftsOf(store).filter((s) => s.running || !s.over)
    : [store.dsShift, store.nsShift]
  return shifts.flatMap((view) => {
    const shift: ShiftCode = view === store.dsShift ? 'DS' : 'NS'
    const byGuard = new Map<string, Duty>()
    for (const duty of view.duties) {
      if (viewing === 'today' && (!duty.start || duty.endId || duty.endedElsewhere)) continue
      // The duty with a Start, for its time.
      if (!byGuard.get(duty.guardId)?.start) byGuard.set(duty.guardId, duty)
    }
    return [...byGuard.values()].map((duty) => ({ shift, duty }))
  })
}

export function countCoverage(stores: StoreShifts[], viewing: Viewing) {
  const states = stores.map((s) => storeCoverage(s, viewing).state)
  const count = (state: CoverageState) => states.filter((s) => s === state).length
  return { totalStores: stores.length, fullCount: count('full'), partialCount: count('partial'), noneCount: count('none'), idleCount: count('idle') }
}
