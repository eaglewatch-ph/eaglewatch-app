import Link from 'next/link'
import { cn } from '@/lib/utils'
import { TAP_MD } from '@/lib/ui/tap-target'
import type { TodayLock } from '@/lib/sa-payroll/today-lock'

// Advance notice above the new sound-off form: a submitted (or reviewed) payroll period makes the database refuse the filing.
// The form stays usable: the guards remain the authority and this only saves the SA a failed attempt. Plain data props, no hooks.

const PAYROLL = '/dashboard/reports/securityassistant/payroll'

// Same side padding and width as the form's own wrapper (p-6 max-w-md), whose top padding supplies the gap below.
const Frame = ({ children }: { children: React.ReactNode }) => <div className="px-6 pt-6 max-w-md">{children}</div>

export default function TodayLockBanner({ lock }: { lock: TodayLock | null }) {
  if (!lock || lock.state === 'open') return null

  if (lock.state === 'unknown') {
    return (
      <Frame>
        <div role="status" className="rounded-lg border border-amber-300 bg-amber-50 px-4 py-3 text-sm text-amber-900">
          Couldn&apos;t check whether today&apos;s payroll period is already submitted. If it is, you&apos;ll be told when you send your sound-off.
        </div>
      </Frame>
    )
  }

  const submitted = lock.state === 'pending'
  const lead = lock.reason === 'today'
    ? `Payroll period ${lock.periodLabel} ${submitted ? 'is already submitted' : 'has already been reviewed'}, so a sound-off filed today will be refused.`
    : `Your open duty started in payroll period ${lock.periodLabel}, ${submitted ? 'which is already submitted' : 'which has already been reviewed'}, so End of Duty will be refused.`
  const what = lock.reason === 'today' ? 'your sound-off' : 'your End'
  const next = submitted
    ? `Open SA Payroll and tap Withdraw submission, file ${what}, then submit again.`
    : 'Ask a reviewer to send it back, or request a correction from SA Payroll.'

  return (
    <Frame>
      <div role="alert" className="rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-800 space-y-2">
        <p>{lead} {next}</p>
        <Link
          href={`${PAYROLL}?period=${encodeURIComponent(lock.periodId)}`}
          className={cn('inline-flex items-center text-sm font-medium text-red-900 underline hover:text-red-700', TAP_MD)}
        >
          Open SA Payroll →
        </Link>
      </div>
    </Frame>
  )
}
