// lib/post-proposals/compare.ts — client-safe. The §5.1 comparison contract,
// shared by the Posts vs IDOF tab, the mismatch banner, the IDOF-form preview
// and draftToMatchIdof. Same horizon as the approval gate (sampleDateForDow),
// so they can never disagree.
import { authorizedGdsForDate } from '@/app/dashboard/admin/master-lists/stores/duty-utils'
import type { IdofEntry } from '@/types/master-lists'
import { countCell } from './apply-preview'
import { sampleDateForDow } from './gate'
import { WEEKDAYS, type LivePost, type Weekday } from './types'

export type Shift = 'DS' | 'NS'
export type ByShiftDow = Record<Shift, Record<Weekday, number>>
export type CompareCell = { shift: Shift; dow: Weekday; sampleDate: string; posts: number; authorized: number }
export type Comparison = { cells: CompareCell[]; mismatch: boolean; summary: Record<Shift, string> }

const SHORT: Record<Weekday, string> = { monday: 'Mon', tuesday: 'Tue', wednesday: 'Wed', thursday: 'Thu', friday: 'Fri', saturday: 'Sat', sunday: 'Sun' }

export function permanentAuthorisation(idofs: IdofEntry[], anchor: string): ByShiftDow {
  const out = { DS: {}, NS: {} } as ByShiftDow
  for (const w of WEEKDAYS) {
    const d = sampleDateForDow(anchor, w)
    out.DS[w] = authorizedGdsForDate(idofs, d, 'day', 'permanent')
    out.NS[w] = authorizedGdsForDate(idofs, d, 'night', 'permanent')
  }
  return out
}

/** True if any DS/NS × weekday cell of a permanent-authorisation grid is > 0 —
 *  i.e. some permanent guard is authorized somewhere in the horizon. Shared by
 *  the editor's ?match=idof seeding guard and the IdofMismatchWidget banner so
 *  both answer "is there anything permanent to match against?" identically. */
export function hasPermanentAuthorisation(auth: ByShiftDow): boolean {
  return (['DS', 'NS'] as const).some(s => WEEKDAYS.some(w => auth[s][w] > 0))
}

export function describeShiftDelta(deltaByDow: Partial<Record<Weekday, number>>): string {
  const nonzero = WEEKDAYS.filter(w => (deltaByDow[w] ?? 0) !== 0)
  if (nonzero.length === 0) return '✓'
  const fmt = (n: number) => (n > 0 ? `+${n}` : `−${-n}`)
  const first = deltaByDow[WEEKDAYS[0]] ?? 0
  if (nonzero.length === 7 && WEEKDAYS.every(w => deltaByDow[w] === first)) return `${fmt(first)} every day`
  return nonzero.map(w => `${SHORT[w]} ${fmt(deltaByDow[w]!)}`).join(' · ')
}

export function comparePostsToIdof(live: LivePost[], idofs: IdofEntry[], anchor: string): Comparison {
  const auth = permanentAuthorisation(idofs, anchor)
  const cells: CompareCell[] = []
  const delta: Record<Shift, Partial<Record<Weekday, number>>> = { DS: {}, NS: {} }
  for (const shift of ['DS', 'NS'] as const) for (const dow of WEEKDAYS) {
    const posts = countCell(live, shift, dow).permanent
    const authorized = auth[shift][dow]
    cells.push({ shift, dow, sampleDate: sampleDateForDow(anchor, dow), posts, authorized })
    delta[shift][dow] = posts - authorized
  }
  return {
    cells,
    mismatch: cells.some(c => c.posts !== c.authorized),
    summary: { DS: describeShiftDelta(delta.DS), NS: describeShiftDelta(delta.NS) },
  }
}
