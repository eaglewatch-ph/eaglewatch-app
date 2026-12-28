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
  const total = (key: ApprovalView, label: string, value: string, className?: string) => (
    <Button
      type="button"
      variant="outline"
      aria-pressed={view === key}
      onClick={() => onView(key)}
      className={cn(TAP_MD, 'h-auto flex-col items-start gap-0 whitespace-normal py-2 text-left aria-pressed:border-primary aria-pressed:bg-muted aria-pressed:ring-1 aria-pressed:ring-primary', className)}
    >
      <span className="text-xs font-normal text-muted-foreground">{label}</span>
      <span className="text-base font-semibold tabular-nums">{value}</span>
    </Button>
  )
  const count = (status: OverviewStatus) => (others ? String(others[status]) : NOT_AVAILABLE)
  const waitingText = !waiting ? NOT_AVAILABLE
    : truncated ? `${waiting.cases} shown` : `${plural(waiting.cases, 'case')}, ${plural(waiting.days, 'day')}`

  return (
    <div className="grid grid-cols-2 items-stretch gap-2 sm:flex sm:flex-wrap">
      {total('for_approval', VIEW_LABELS.for_approval, waitingText, 'col-span-2')}
      {total('pending_sa', VIEW_LABELS.pending_sa, count('pending_sa'))}
      {total('returned', VIEW_LABELS.returned, count('returned'))}
      <div className="col-span-2 grid grid-cols-2 items-stretch gap-2 sm:flex sm:flex-wrap" aria-busy={monthPending}>
        {total('approved', `${VIEW_LABELS.approved}, duties in ${monthLabel(month)}`, count('approved'))}
        {total('rejected', `${VIEW_LABELS.rejected}, duties in ${monthLabel(month)}`, count('rejected'))}
        <select aria-label="Month of approved and rejected duties" value={pickedMonth} onChange={(e) => onMonth(e.target.value)} className={`${TAP_SELECT_MD} col-span-2 self-center rounded-lg border bg-background px-3 py-2 text-base md:text-sm`}>
          {months.map((m) => <option key={m} value={m}>{monthLabel(m)}</option>)}
        </select>
      </div>
    </div>
  )
}
