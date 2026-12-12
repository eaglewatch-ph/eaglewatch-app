// lib/experience/snapshot.ts
// Pure helpers for the "6 months ago vs now" distribution comparison —
// consumes get_experience_snapshot() RPC rows. Dependency-free (client-safe).
import { BANDS } from './constants'
import { yearsBand } from './experience'
import type { BandCount, ExperienceBand } from './types'

/** One member row from get_experience_snapshot(p_as_of). */
export type SnapshotFact = {
  id: string
  det: string | null
  days: number
  unk: boolean
}

/** Same-day 6 calendar months earlier, day clamped to the target month's
 *  length (pure string/UTC math — tz-safe like the rest of lib/experience). */
export function sixMonthsBack(today: string): string {
  const [y, m, d] = today.split('-').map(Number)
  // Month arithmetic first, then clamp the day to the resulting month.
  const t = new Date(Date.UTC(y, m - 1 - 6, 1, 12))
  const ty = t.getUTCFullYear()
  const tm = t.getUTCMonth()
  const lastDay = new Date(Date.UTC(ty, tm + 1, 0, 12)).getUTCDate()
  const day = Math.min(d, lastDay)
  return `${ty}-${String(tm + 1).padStart(2, '0')}-${String(day).padStart(2, '0')}`
}

/** The date to reconstruct a month's roster "as of" — the calendar last day
 *  of that month, except the in-progress current month, which uses `today`
 *  itself (there's no "end of August" yet while it's still August; matches
 *  how the live "Total experience" tile reads *right now*, and how the Net
 *  change trend's current-month bar is understood as partial). Pure
 *  string/UTC math, tz-safe like `sixMonthsBack` above. */
export function monthEndDate(month: string, today: string): string {
  if (month === today.slice(0, 7)) return today
  const [y, m] = month.split('-').map(Number)
  // Date.UTC's month param is 0-indexed, so day 0 of month index `m` (m is
  // the 1-indexed month we want) lands on the last day of month `m` itself.
  const lastDay = new Date(Date.UTC(y, m, 0, 12)).getUTCDate()
  return `${month}-${String(lastDay).padStart(2, '0')}`
}

/** The month-end immediately BEFORE `month`'s — the extra reading the
 *  month-to-month decomposition needs to give the window's first month a
 *  predecessor (lib/experience/stock-decomposition.ts). Never the in-progress
 *  current month by construction (it precedes one), so it always resolves to a
 *  calendar month-end. */
export function priorMonthEndDate(month: string, today: string): string {
  const [y, m] = month.split('-').map(Number)
  const prev = new Date(Date.UTC(y, m - 2, 1, 12))
  const key = `${prev.getUTCFullYear()}-${String(prev.getUTCMonth() + 1).padStart(2, '0')}`
  return monthEndDate(key, today)
}

/** Count members per band (fixed BANDS order) — the "then" histogram.
 *  Reuses experience.ts:yearsBand — `hasStart` just needs to be non-null to
 *  mean "known"; any placeholder value works when `f.unk` is false. */
export function snapshotBandCounts(rows: SnapshotFact[]): BandCount[] {
  const counts = new Map<ExperienceBand, number>(BANDS.map(b => [b, 0]))
  for (const f of rows) {
    const band = yearsBand(f.days, f.unk ? null : 'known')
    counts.set(band, (counts.get(band) ?? 0) + 1)
  }
  return BANDS.map(band => ({ band, count: counts.get(band) ?? 0 }))
}
