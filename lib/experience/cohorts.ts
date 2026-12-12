// lib/experience/cohorts.ts
// Pure cohort math: new-hire share (from loaded facts) and retention-chart
// row shaping (from the get_guard_hire_cohorts() RPC).
import type { GuardFact } from './types'

export type HireCohort = { hire_year: number; total: number; still_active: number }

export type NewHireShare = { pct: number; hires: number; known: number; unknown: number }

/** % of the given (already active-filtered, unit-filtered) facts whose current
 *  open stint started in today's PHT calendar year. `os` is the current-stint
 *  start — rehire-restart semantics by construction (#725). */
export function newHireShare(activeFacts: GuardFact[], today: string): NewHireShare {
  const year = today.slice(0, 4)
  let hires = 0
  let known = 0
  let unknown = 0
  for (const f of activeFacts) {
    if (!f.os) { unknown++; continue }
    known++
    if (f.os.slice(0, 4) === year) hires++
  }
  return { pct: known === 0 ? 0 : (hires / known) * 100, hires, known, unknown }
}

export type CohortChartRow = { label: string; pct: number; total: number; active: number }

/** Trailing `maxYears` cohorts as chart rows (oldest→newest); anything older
 *  collapses into one '≤YYYY' bucket so ancient thin cohorts don't stretch
 *  the axis. pct rounded to 1 decimal for stable labels. */
export function cohortChartRows(rows: HireCohort[], today: string, maxYears: number): CohortChartRow[] {
  const currentYear = Number(today.slice(0, 4))
  const cutoff = currentYear - maxYears + 1
  const kept = rows.filter(r => r.hire_year >= cutoff).sort((a, b) => a.hire_year - b.hire_year)
  const older = rows.filter(r => r.hire_year < cutoff)
  const out: CohortChartRow[] = []
  if (older.length > 0) {
    const total = older.reduce((s, r) => s + r.total, 0)
    const active = older.reduce((s, r) => s + r.still_active, 0)
    out.push({ label: `≤${cutoff - 1}`, pct: round1(total === 0 ? 0 : (active / total) * 100), total, active })
  }
  for (const r of kept) {
    out.push({ label: String(r.hire_year), pct: round1(r.total === 0 ? 0 : (r.still_active / r.total) * 100), total: r.total, active: r.still_active })
  }
  return out
}

function round1(n: number): number {
  return Math.round(n * 10) / 10
}
