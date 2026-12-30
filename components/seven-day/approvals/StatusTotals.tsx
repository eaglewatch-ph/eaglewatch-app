'use client'

// The five totals, each a button that opens its list. The month picker sits with Approved and Rejected, the only two it changes.
import { Button } from '@/components/ui/button'
import { monthLabel } from '@/lib/ai-grammar/coaching-view'
import type { OverviewStatus } from '@/lib/seven-day/overview'
import { TAP_MD, TAP_SELECT_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'
import { plural, VIEW_LABELS, type ApprovalView } from './model'

const NOT_AVAILABLE = 'Not available'

export function StatusTotals({ view, onView, waiting, truncated, others, month, months, pickedMonth, onMonth, monthPending }: {
  view: ApprovalView
  onView: (view: ApprovalView) => void
  /** Null = the list could not be read. */
  waiting: { cases: number; days: number } | null
  truncated: boolean
  /** Null = the totals could not be read. */
  others: Record<OverviewStatus, number> | null
  /** The month the numbers are for; `pickedMonth` is the one being loaded. */
  month: string
  months: string[]
  pickedMonth: string
  onMonth: (month: string) => void
  monthPending: boolean
}) {
  // Below md the grid is tight, so the first case comes sooner.
  const total = (key: ApprovalView, label: string, value: string, className?: string) => (
    <Button
      type="button"
      variant="outline"
      aria-pressed={view === key}
      onClick={() => onView(key)}
      className={cn(TAP_MD, 'h-auto flex-col items-start gap-0 whitespace-normal px-2 py-1 text-left md:px-4 md:py-2 aria-pressed:border-primary aria-pressed:bg-muted aria-pressed:ring-1 aria-pressed:ring-primary', className)}
    >
      <span className="text-xs font-normal text-muted-foreground">{label}</span>
      <span className="text-sm font-semibold tabular-nums md:text-base">{value}</span>
    </Button>
  )
  const count = (status: OverviewStatus) => (others ? String(others[status]) : NOT_AVAILABLE)
  const waitingText = !waiting ? NOT_AVAILABLE
    : truncated ? `${waiting.cases} shown` : `${plural(waiting.cases, 'case')}, ${plural(waiting.days, 'day')}`

  return (
    <div className="grid grid-cols-4 items-stretch gap-1.5 md:flex md:flex-wrap md:gap-2">
      {total('for_approval', VIEW_LABELS.for_approval, waitingText, 'col-span-2')}
      {total('pending_sa', VIEW_LABELS.pending_sa, count('pending_sa'))}
      {total('returned', VIEW_LABELS.returned, count('returned'))}
      <div className="col-span-4 grid grid-cols-2 items-stretch gap-1.5 md:flex md:flex-wrap md:gap-2" aria-busy={monthPending}>
        {total('approved', `${VIEW_LABELS.approved}, duties in ${monthLabel(month)}`, count('approved'))}
        {total('rejected', `${VIEW_LABELS.rejected}, duties in ${monthLabel(month)}`, count('rejected'))}
        <select aria-label="Month of approved and rejected duties" value={pickedMonth} onChange={(e) => onMonth(e.target.value)} className={`${TAP_SELECT_MD} col-span-2 self-center rounded-lg border bg-background px-3 py-2 text-base md:text-sm`}>
          {months.map((m) => <option key={m} value={m}>{monthLabel(m)}</option>)}
        </select>
      </div>
    </div>
  )
}
