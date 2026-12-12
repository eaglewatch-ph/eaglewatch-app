'use client'

import { useState, useTransition, type ReactNode } from 'react'
import { ChevronRight } from 'lucide-react'
import ConfirmActionDialog from '@/components/ConfirmActionDialog'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'
import { noteServerReached, useSafeRefresh } from '@/lib/ui/safe-refresh'
import { actionFailureText } from '@/lib/ui/failure-text'
import { isSignedOutRejection } from '@/lib/auth/signed-out'
import { isDayChangedRefusal } from '@/lib/sa-payroll/day-review-copy'
import { cn } from '@/lib/utils'
import { TAP_MD } from '@/lib/ui/tap-target'
import { tickSaPayrollDays } from './day-review-actions'

/** remainingDays: date -> the day fingerprint this page rendered, for exactly the days it shows as not yet (or no longer) reviewed. Only those dates are ticked, and only if they still hash the same. */
type Props = { dmcId: string; reviewed: number; total: number; expectedSourceFingerprint: string; remainingDays: Record<string, string>; canTick: boolean
  /** The server-rendered content of exactly those days (the same DaySections the day page uses, from the same data that was hashed). Mark all is only offered after it: no content, no button. */
  children?: ReactNode
}
const FAIL = 'Mark all failed — check your connection and try again.'

export default function DayReviewSummary({ dmcId, reviewed, total, expectedSourceFingerprint, remainingDays, canTick, children }: Props) {
  const safeRefresh = useSafeRefresh()
  const [confirming, setConfirming] = useState(false)
  const [msg, setMsg] = useState<string | null>(null)
  // Busy flag, not a transition around write + refresh (hard rule h21): the action is awaited, its result painted, then ONE refresh.
  const [busy, setBusy] = useState(false)
  // The refresh runs in this transition (safeRefresh({ startTransition })), so `isPending` keeps the controls locked until the refreshed page lands.
  const [isPending, startTransition] = useTransition()
  const remaining = Object.keys(remainingDays).length

  async function markAll() {
    setConfirming(false)
    if (busy || isPending) return
    setMsg(null)
    setBusy(true)
    try {
      const res = await tickSaPayrollDays(dmcId, Object.keys(remainingDays), expectedSourceFingerprint, remainingDays)
      // The action returned (ok or a returned error): the server answered, so a connection-lost toast / armed retry is stale (h34).
      const owed = noteServerReached()
      if ('error' in res) {
        setMsg(res.error)
        // Some day changed after this page rendered: nothing was saved; refresh once so the list shows what changed (hard rule h34).
        if (isDayChangedRefusal(res.error)) { addBreadcrumbLazy('action.rejected', 'sa-payroll:tick-all-days-changed'); await safeRefresh({ startTransition }) }
        else if (owed) await safeRefresh({ startTransition }) // a returned error revalidated nothing: run the owed recovery refresh
      } else await safeRefresh({ startTransition })
    } catch (e) {
      addBreadcrumbLazy('action.rejected', 'sa-payroll:tick-all-days')
      setMsg(actionFailureText(e, FAIL))
      if (!isSignedOutRejection(e)) await safeRefresh({ startTransition })
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="space-y-3 rounded-xl border border-gray-200 bg-white px-4 py-3">
      <p className="text-sm font-medium text-gray-900">{reviewed} of {total} days reviewed by you</p>
      {canTick && remaining > 0 && children != null && (
        // Collapsed by default, and Mark all is the LAST thing inside it: an admin reaches the button only by opening the list of what it certifies.
        <details className="group">
          <summary className={cn('flex cursor-pointer list-none items-center gap-1.5 text-sm font-medium text-blue-700 hover:underline [&::-webkit-details-marker]:hidden', TAP_MD)}>
            <ChevronRight aria-hidden className="h-4 w-4 shrink-0 text-gray-400 transition-transform group-open:rotate-90" />
            Review the {remaining} remaining day{remaining === 1 ? '' : 's'}
          </summary>
          <div className="mt-3 space-y-6">{children}</div>
          <div className="mt-4 border-t border-gray-200 pt-3">
            <button type="button" onClick={() => setConfirming(true)} disabled={busy || isPending}
              className={cn('text-sm rounded-lg px-3 py-1.5 font-medium bg-green-600 text-white hover:bg-green-700 disabled:opacity-50', TAP_MD)}>
              Mark all remaining days reviewed
            </button>
          </div>
        </details>
      )}
      {msg && <p role="alert" className="text-xs text-red-700">{msg}</p>}
      <ConfirmActionDialog
        open={confirming}
        onOpenChange={setConfirming}
        title="Mark all remaining days reviewed?"
        description={`This records that YOU looked at the ${remaining} day${remaining === 1 ? '' : 's'} still to review (days that changed since you ticked them included). Your ticks go stale if a day's data changes afterwards.`}
        confirmLabel="Mark reviewed"
        onConfirm={() => void markAll()}
      />
    </div>
  )
}
