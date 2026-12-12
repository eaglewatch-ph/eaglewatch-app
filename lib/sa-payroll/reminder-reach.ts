// lib/sa-payroll/reminder-reach.ts
//
// Which blocking cells a reminder can actually chase. The nudge / digest chase `owedBySa()` over the
// `selectLookbackPeriods()` window (12 most recent FINISHED periods) — so a blocking cell in the CURRENT period, or
// in a finished period older than the 12th, is never mentioned in a reminder. This module REUSES both functions
// (it copies neither), so it cannot drift from what the reminder really sends.

import 'server-only'
import type { SaPeriod } from './periods'
import { owedBySa, type ObligationCell } from './obligations'
import { selectLookbackPeriods } from './unsubmitted-shared'

/** For each SA: the period start dates a reminder WOULD chase. `allPeriods` is newest-first (as readSaPeriods returns). */
export function reminderReach(cells: ObligationCell[], allPeriods: SaPeriod[], today: string): (saId: string) => Set<string> {
  const lookback = new Set(selectLookbackPeriods(allPeriods, today).map((p) => p.start_date))
  const memo = new Map<string, Set<string>>()
  return (saId) => {
    let s = memo.get(saId)
    if (!s) {
      s = new Set(owedBySa(cells, saId).filter((c) => lookback.has(c.period.start_date)).map((c) => c.period.start_date))
      memo.set(saId, s)
    }
    return s
  }
}
