'use client'

// What the server said when it refused Submit — rendered from the action's
// RETURN VALUE (never an audit read), so the SA sees exactly the duties the
// server judged, even if the page's own ledger is a render behind.

import Link from 'next/link'
import { TAP_ALWAYS } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'
import { onDutyNowRefusalMessage, type RefusedOnDutyNow, type RefusedOpenDuty } from '@/lib/sa-payroll/submit-outcome'
import { PhtDateTime } from '@/components/datetime/PhtDateTime'
import RequestCorrection from '@/components/reports/sa-payroll/RequestCorrection'

const KIND_LABEL: Record<RefusedOpenDuty['kind'], string> = {
  unpaired_start: 'Start with no End within 24h',
  orphan_end: 'End with no Start',
}

export default function SubmitRefusalPanel({
  duties, onDutyNow = null, gridDates,
}: { duties: RefusedOpenDuty[]; onDutyNow?: RefusedOnDutyNow | null; gridDates: string[] }) {
  if (duties.length === 0 && !onDutyNow) return null
  const onGrid = new Set(gridDates)
  const n = duties.length
  // Still on shift and nothing else wrong: a neutral note, not a fault.
  if (n === 0 && onDutyNow) {
    return (
      <div role="alert" data-testid="submit-refusal-on-duty" className="rounded-lg border border-emerald-300 bg-emerald-50 px-4 py-3 text-sm text-emerald-900">
        <strong>Submit refused — you are still on duty.</strong>{' '}
        {onDutyNowRefusalMessage(onDutyNow.at)}
      </div>
    )
  }
  return (
    <div role="alert" className="rounded-lg border border-red-300 bg-red-50 px-4 py-3 text-sm text-red-900">
      <strong>Submit refused — {n} incomplete {n === 1 ? 'duty' : 'duties'}.</strong>{' '}
      Every duty needs a Start and an End sound-off. Fix each one below, then submit again.
      <ul className="mt-2 space-y-1">
        {duties.map((d, i) => (
          <li key={d.id ?? `${d.kind}-${d.at}-${i}`} className="flex flex-wrap items-center gap-x-3 gap-y-1">
            <span>{KIND_LABEL[d.kind]} — <PhtDateTime value={d.at} preset="medium" /></span>
            {d.id && (
              <Link
                href={`/dashboard/reports/securityassistant/soundoff/${d.id}`}
                className={cn('inline-flex items-center font-semibold underline hover:text-red-700', TAP_ALWAYS)}
              >
                Open sound-off →
              </Link>
            )}
            {onGrid.has(d.workDate) && (
              <a href={`#day-${d.workDate}`} className={cn('inline-flex items-center underline hover:text-red-700', TAP_ALWAYS)}>
                Show in grid ↓
              </a>
            )}
            {d.id && <RequestCorrection duty={{ id: d.id, kind: d.kind, at: d.at, workDate: d.workDate }} />}
          </li>
        ))}
      </ul>
      {onDutyNow && (
        <p className="mt-2 text-emerald-900" data-testid="submit-refusal-on-duty">
          Also: {onDutyNowRefusalMessage(onDutyNow.at)}
        </p>
      )}
    </div>
  )
}
