// Plain-text cells for the printed store list (McDo + Planet Sports).
//
// The on-screen store lists cannot go to paper as they are: the McDo table
// scrolls inside a 70dvh box (rows past it are clipped on paper), the PS table
// pages 25 rows at a time, and both are wider than A4. Each report therefore
// prints a separate plain table of EVERY filtered row, in the on-screen sort
// and column choice, and these helpers render its cells as text — no
// buttons, tap targets or badges.
//
// The flag lists are also what the on-screen badges render from, so the
// screen and the paper cannot disagree about which flags a store carries.

import type { StoreRollup } from './manpower-rollup'

/** McDo's store flags, in badge order: hours drift, vacancy, reliever ratio. */
export function mcdoStoreFlags(s: StoreRollup): string[] {
  const flags: string[] = []
  if (s.dayDrift || s.nightDrift) flags.push('drift')
  if (s.slotsTotal > 0 && s.slotsFilled < s.slotsTotal) flags.push('vacancy')
  if (s.relieverRatio) flags.push(s.relieverRatio)
  return flags
}

/** Planet Sports' store flags: no authorization data, hours drift, vacancy. */
export function psStoreFlags(s: StoreRollup): string[] {
  const flags: string[] = []
  if (s.basis === 'none') flags.push('no data')
  if (s.dayDrift || s.nightDrift) flags.push('hours drift')
  if (s.slotsFilled < s.slotsTotal) flags.push('vacancy')
  return flags
}

export interface StorePrintOptions {
  /** The report's own number format for relievers (the two differ slightly). */
  fmtNum: (n: number) => string
  /** Which report's flag rules apply. */
  flags: (s: StoreRollup) => string[]
  /** Label for `s.basis` (PS only). */
  basisLabel?: (basis: StoreRollup['basis']) => string
}

/** Shown where guard phones would appear when the phone read failed (the rollup's `phonesUnavailable`). */
export const PHONES_UNAVAILABLE_TEXT = 'Phone numbers could not be loaded'

const DASH = '—'

function shiftText(hours: number | null, window: string | null): string {
  if (hours == null) return DASH
  return window ? `${hours}h ${window}` : `${hours}h`
}

/**
 * One printed cell. `colId` is a store-list column id from either report;
 * `store` carries the city on a second line (as on screen), `guard` lists
 * every assigned guard with their number — paper has no expand row to hide
 * the rest behind a "+2".
 */
export function storePrintText(colId: string, s: StoreRollup, o: StorePrintOptions): string {
  switch (colId) {
    case 'store': return s.city ? `${s.name}\n${s.city}` : s.name
    case 'region':
    case 'area': return s.region
    case 'brand': return s.brand ?? 'Other'
    case 'sa': return s.saRefs.length > 0 ? s.saRefs.map((r) => r.name).join(', ') : DASH
    case 'city': return s.city ?? DASH
    case 'guard':
      return s.guards.length > 0
        ? s.guards.map((g) => (g.phone ? `${g.name} ${g.phone}` : g.name)).join('\n')
        : DASH
    case 'day': return shiftText(s.dayHours, s.dayWindow)
    case 'night': return shiftText(s.nightHours, s.nightWindow)
    case 'authorized': return String(s.authDayToday + s.authNightToday)
    case 'basis': return o.basisLabel ? o.basisLabel(s.basis) : s.basis
    case 'relievers': return o.fmtNum(s.netRelieverTotal)
    case 'coverage': return s.slotsTotal === 0 && s.slotsFilled === 0 ? DASH : `${s.slotsFilled}/${s.slotsTotal}`
    case 'flags': {
      const f = o.flags(s)
      return f.length > 0 ? f.join(', ') : DASH
    }
    default: return ''
  }
}
