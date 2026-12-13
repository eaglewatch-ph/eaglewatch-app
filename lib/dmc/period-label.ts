// The DMC period as people read it: by its dates, never by the stored period_code (a DMC editor can store any shape-valid text there).
// One wording for the signing email (manhour/dmc/actions.ts) and the client signing portal, so the page matches the email it was opened from.
import { formatShortDatePHT } from '@/lib/datetime/pht'

/** "Nov 26, 2026 – Dec 10, 2026" from two YYYY-MM-DD dates. */
export function dmcPeriodLabel(start: string, end: string): string {
  return `${formatShortDatePHT(start, { year: true })} – ${formatShortDatePHT(end, { year: true })}`
}

/** The label spanning every sheet listed (earliest start to latest end), or null when none has both dates. */
export function dmcPeriodLabelOf(rows: ReadonlyArray<{ period_start: string | null; period_end: string | null }>): string | null {
  let start: string | null = null, end: string | null = null
  for (const r of rows) {
    if (!r.period_start || !r.period_end) continue
    if (start === null || r.period_start < start) start = r.period_start   // YYYY-MM-DD sorts as dates
    if (end === null || r.period_end > end) end = r.period_end
  }
  return start && end ? dmcPeriodLabel(start, end) : null
}
