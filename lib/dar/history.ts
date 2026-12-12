// lib/dar/history.ts
//
// One detachment's DAR, day by day, for the supervisors-portal Daily Reports
// page. That page only linked to TODAY's DAR, so a supervisor who filed all
// week saw no trace of it there — the page read as empty.
//
// Status comes from deriveStatus (invariant #13: never re-order it). The two
// flags it also takes — post-pool overshoot and the DMC deadline — need
// per-day pool and payroll lookups the list doesn't warrant, so both are
// passed false: a past day with no rows reads "Not started", never "Past
// deadline". The full verdict lives on the DAR page itself, one tap away.

import { addDaysPHT } from '@/lib/datetime/pht'
import { deriveStatus, type DarEntryProjection, type DarStatus } from './list-dar-rows'

export type DarHistoryEntry = {
  work_date: string
  shift: string | null
  draft_or_submitted: DarEntryProjection['draft_or_submitted']
  signed_at: string | null
  is_late: boolean | null
}

export type DarHistoryDay = {
  date: string
  status: DarStatus
  /** Post × shift rows on file for the day. */
  entries: number
  /** Rows filed after the shift's deadline. */
  late: number
  /** Distinct shifts with at least one row, e.g. ['day', 'night']. */
  shifts: string[]
}

/** Newest first: `today`, then each of the previous `days - 1` days. */
export function summarizeDarHistory(
  rows: DarHistoryEntry[],
  today: string,
  days: number,
): DarHistoryDay[] {
  const byDate = new Map<string, DarHistoryEntry[]>()
  for (const r of rows) {
    const list = byDate.get(r.work_date)
    if (list) list.push(r)
    else byDate.set(r.work_date, [r])
  }
  const out: DarHistoryDay[] = []
  for (let i = 0; i < days; i++) {
    const date = addDaysPHT(today, -i)
    const dayRows = byDate.get(date) ?? []
    out.push({
      date,
      status: deriveStatus(dayRows, false, false),
      entries: dayRows.length,
      late: dayRows.filter((r) => r.is_late).length,
      shifts: [...new Set(dayRows.map((r) => (r.shift ?? '').toLowerCase()).filter(Boolean))].sort(),
    })
  }
  return out
}
