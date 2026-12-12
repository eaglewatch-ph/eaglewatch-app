// lib/sa-payroll/corrections/windows.ts
//
// Which SA payroll periods does a set of instants touch? A period is "touched"
// when an instant falls inside its PADDED fetch window (the one the ledger reads,
// `saFetchBounds`), because a sound-off there can pair with — or orphan — an
// in-period one. TS twin of the SQL helper `sa_correction_windows`; the parity
// contract is `__tests__/fixtures/sa-corrections/golden.json`, read by both sides.
//
// The window is NOT re-derived here: it is `saFetchBounds(start, end)`
// = [(start−1d)T00:00:00Z, (end+2d)T00:00:00Z), start inclusive, end exclusive.

import { saFetchBounds } from '../fetch-window'
import { isBiMonthlyStart, saPeriodWindowKey } from '../periods'

export type SaWindow = { startDate: string; endDate: string }

/** Bi-monthly SA periods whose padded fetch window contains at least one of the
 *  instants. De-duplicated by (start, end) — the batch-1/batch-2 twins collapse
 *  to one window — and sorted by start date. Unparseable instants are ignored. */
export function affectedWindows(
  periods: { start_date: string; end_date: string }[],
  timestamps: string[],
): SaWindow[] {
  const ms = timestamps.map((t) => Date.parse(t)).filter((n) => Number.isFinite(n))
  const hit = new Map<string, SaWindow>()
  for (const p of periods) {
    if (!isBiMonthlyStart(p.start_date)) continue // SA periods only (the shared test, as in filterSaPeriods)
    const b = saFetchBounds(p.start_date, p.end_date)
    if (ms.some((t) => t >= b.startMs && t < b.endMs)) {
      hit.set(saPeriodWindowKey(p), { startDate: p.start_date, endDate: p.end_date })
    }
  }
  return [...hit.values()].sort((a, b) => (a.startDate < b.startDate ? -1 : a.startDate > b.startDate ? 1 : 0))
}
