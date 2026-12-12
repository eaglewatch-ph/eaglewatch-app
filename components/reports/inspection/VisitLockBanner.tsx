import Link from 'next/link'
import { cn } from '@/lib/utils'
import { TAP_MD } from '@/lib/ui/tap-target'
import type { VisitLock } from '@/lib/sa-payroll/visit-lock'

// Advance notice under the Visit Date on the new SP inspection forms: a submitted or approved payroll period for the typed date makes the
// database refuse the filing (sp_inspection_visit_dates_guard). Nothing is disabled: the guard stays the authority and this only saves the SA
// a failed attempt. Plain data props, no hooks, no clock reads. The parent (VisitSpanFields) supplies the grid cell (`sm:col-span-2`).

const PAYROLL = '/dashboard/reports/securityassistant/payroll'

export default function VisitLockBanner({ lock }: { lock: VisitLock | null }) {
  if (!lock || lock.state === 'none') return null

  if (lock.state === 'unknown') {
    return (
      <div role="status" data-testid="visit-lock-banner" className="sm:col-span-2 rounded-lg border border-amber-300 bg-amber-50 px-4 py-3 text-sm text-amber-900">
        Couldn&apos;t check whether this visit date&apos;s payroll period is already submitted. If it is, you&apos;ll be told when you send your inspection.
      </div>
    )
  }

  const submitted = lock.state === 'submitted'
  return (
    <div role="alert" data-testid="visit-lock-banner" className="sm:col-span-2 rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-800 space-y-2">
      <p>
        {submitted
          ? `Payroll period ${lock.periodLabel} is already submitted, so an inspection dated this day will be refused. Open SA Payroll and tap Withdraw submission, file this inspection, then submit again.`
          : `Payroll period ${lock.periodLabel} has already been approved, so an inspection dated this day will be refused. Check the visit date, or ask an admin to record it.`}
      </p>
      {/* Approved has no Withdraw, so the link would lead nowhere useful. */}
      {submitted && (
        <Link
          href={`${PAYROLL}?period=${encodeURIComponent(lock.periodId)}`}
          className={cn('inline-flex items-center text-sm font-medium text-red-900 underline hover:text-red-700', TAP_MD)}
        >
          Open SA Payroll →
        </Link>
      )}
    </div>
  )
}
