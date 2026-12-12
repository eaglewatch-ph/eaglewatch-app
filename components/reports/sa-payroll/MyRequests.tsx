// components/reports/sa-payroll/MyRequests.tsx
// "My requests (last 60 days)" under the SA payroll grid: every correction request of the SA in the window, all statuses, newest first.
// A server component with no hooks. Every date is PHT (PhtDateTime / dayMonthPht). A failed read is an explicit "couldn't load", never an empty list.
import { PhtDateTime } from '@/components/datetime/PhtDateTime'
import { dayMonthPht } from '@/lib/datetime/day-month-pht'
import { formatReviewerChange } from '@/lib/sa-payroll/corrections/reviewer-change'
import { MY_REQUESTS_DAYS, type MyRequestListRow } from '@/lib/sa-payroll/corrections/request-state'
import { SA_REQUEST_WORDS } from '@/lib/sa-payroll/corrections/sa-wording'
import CorrectionStatusBadge from './CorrectionStatusBadge'

const TIMED = new Set<MyRequestListRow['kind']>(['correct_time', 'add_end', 'add_start'])

export default function MyRequests({ rows, known, heading }: { rows: MyRequestListRow[]; known: boolean; heading: string }) {
  return (
    <section aria-labelledby="my-requests-heading" className="space-y-2">
      <h2 id="my-requests-heading" className="text-sm font-semibold uppercase tracking-wide text-gray-700">{heading}</h2>
      {!known ? (
        <p role="status" className="rounded-lg border border-gray-200 bg-white px-4 py-3 text-sm text-gray-600">Couldn&apos;t load your requests — reload to retry.</p>
      ) : rows.length === 0 ? (
        <p className="rounded-lg border border-gray-200 bg-white px-4 py-3 text-sm text-gray-500">No requests in the last {MY_REQUESTS_DAYS} days.</p>
      ) : (
        <ul className="space-y-2">
          {rows.map((r) => {
            const day = dayMonthPht(r.targetAt)
            // the contract (finding 8) takes nullable times and returns null when either is null or nothing really changed: no guard needed here
            const change = formatReviewerChange({ proposedAt: r.proposedAt, reviewerProposedAt: r.reviewerProposedAt })
            return (
              <li key={r.id} className="rounded-lg border border-gray-200 bg-white p-3 text-sm">
                <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-gray-500">
                  {day && <span>Duty on {day}</span>}
                  <span>asked <PhtDateTime value={r.requestedAt} preset="medium" /></span>
                  <CorrectionStatusBadge status={r.status} />
                </div>
                <p className="mt-1 text-gray-900">
                  {SA_REQUEST_WORDS[r.kind]}
                  {TIMED.has(r.kind) && r.proposedAt ? <> at <PhtDateTime value={r.proposedAt} preset="medium" /></> : null}
                </p>
                {change && <p className="mt-1 text-gray-800">{change}</p>}
                {r.decisionNote && <p className="mt-1 text-gray-700">{r.decisionNote}</p>}
              </li>
            )
          })}
        </ul>
      )}
    </section>
  )
}
