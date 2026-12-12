// Read-only line for a dated SP inspection visit: "Wed, Nov 4, 2026 · 11:30 PM → Thu, Nov 5, 2026 · 12:30 AM (1 h 0 min, overnight)".
// Null for a legacy row (the detail view shows its times plus "Date not recorded"). No hooks, no clock: renders the same
// in server and client trees (PhtDate / PhtTime are the PHT render helpers).
import { PhtDate } from '@/components/datetime/PhtDate'
import { PhtTime } from '@/components/datetime/PhtTime'
import { visitSpan, visitTimeSpentMismatch } from '@/lib/sa-inspections/visit-span'
import { formatVisitDuration } from '@/lib/sa-inspections/visit-form'

export type VisitSummaryRow = {
  visit_date?: string | null
  end_date?: string | null
  start_time?: string | null
  end_time?: string | null
}

export default function VisitSpanSummary({ row, timeSpentMins }: { row: VisitSummaryRow; timeSpentMins?: number | null }) {
  const { visit_date, end_date, start_time, end_time } = row
  const span = visitSpan({ visit_date, end_date, start_time, end_time })
  if (visit_date && end_date && span) {
    const mismatch = visitTimeSpentMismatch(span.mins, timeSpentMins)
    return (
      <span>
        <PhtDate ymd={visit_date} /> · <PhtTime value={span.startIso} /> → {span.overnight && <><PhtDate ymd={end_date} /> · </>}
        <PhtTime value={span.endIso} /> ({formatVisitDuration(span.mins)}{span.overnight ? ', overnight' : ''})
        {mismatch && (
          <span
            data-testid="visit-time-spent-hint"
            className="mt-1 block rounded border border-amber-300 bg-amber-50 px-2 py-1 text-xs text-amber-900"
          >
            Time Spent was entered as {formatVisitDuration(mismatch.timeSpentMins)} — the visit times above are what payroll counts.
          </span>
        )}
      </span>
    )
  }
  if (visit_date && end_date) {
    return <span><PhtDate ymd={visit_date} /> → <PhtDate ymd={end_date} /></span>
  }
  return null
}
