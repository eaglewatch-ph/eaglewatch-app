'use client'

import { useState, useTransition } from 'react'
import Link from 'next/link'
import { PhtTime } from '@/components/datetime/PhtTime'
import { PhtDateTime } from '@/components/datetime/PhtDateTime'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'
import { noteServerReached, useSafeRefresh } from '@/lib/ui/safe-refresh'
import { actionFailureText } from '@/lib/ui/failure-text'
import { isSignedOutRejection } from '@/lib/auth/signed-out'
import { isDayChangedRefusal } from '@/lib/sa-payroll/day-review-copy'
import { cn } from '@/lib/utils'
import { TAP_MD } from '@/lib/ui/tap-target'
import { tickSaPayrollDays, untickSaPayrollDay } from '../../day-review-actions'

export type BarMode = 'hidden' | 'readonly' | 'disabled' | 'active'
export type DayReviewBarProps = {
  mode: BarMode
  dmcId: string
  date: string
  state: 'current' | 'stale' | 'none'
  myReviewedAt: string | null
  others: { name: string; reviewedAt: string }[]
  expectedSourceFingerprint: string | null
  /** The day fingerprint the page rendered (null when a source failed): the tick is refused unless the server's fresh one is identical. */
  expectedDayFingerprint: string | null
  nextHref: string | null
  disabledReason: string | null
}

const TICK_FAIL = 'Mark reviewed failed — check your connection and try again.'
const UNTICK_FAIL = 'Undo failed — check your connection and try again.'
const BTN = 'text-sm rounded-lg px-4 py-2 font-medium disabled:opacity-50'

export default function DayReviewBar(p: DayReviewBarProps) {
  const safeRefresh = useSafeRefresh()
  const [msg, setMsg] = useState<string | null>(null)
  // Busy flag, not a transition around write + refresh (hard rule h21): the action is awaited, its result painted, then ONE refresh.
  const [busy, setBusy] = useState(false)
  // The refresh runs in this transition (safeRefresh({ startTransition })), so `isPending` keeps the controls locked until the refreshed page lands.
  const [isPending, startTransition] = useTransition()
  if (p.mode === 'hidden') return null

  async function run(crumb: string, fail: string, call: () => Promise<{ ok: true; data: unknown } | { error: string }>) {
    if (busy || isPending) return
    setMsg(null)
    setBusy(true)
    try {
      const res = await call()
      // The action returned (ok or a returned error): the server answered, so a connection-lost toast / armed retry is stale (h34).
      const owed = noteServerReached()
      if ('error' in res) {
        setMsg(res.error)
        // The page is behind the data: say so once and refresh so the admin reads what is there now (hard rule h34: breadcrumb + one refresh).
        if (isDayChangedRefusal(res.error)) { addBreadcrumbLazy('action.rejected', 'sa-payroll:tick-day-changed'); await safeRefresh({ startTransition }) }
        else if (owed) await safeRefresh({ startTransition }) // a returned error revalidated nothing: run the owed recovery refresh
      } else await safeRefresh({ startTransition })
    } catch (e) {
      // Rejected action (stale action id after a deploy, dropped connection): fixed words, never the exception text.
      addBreadcrumbLazy('action.rejected', crumb)
      setMsg(actionFailureText(e, fail))
      if (!isSignedOutRejection(e)) await safeRefresh({ startTransition })
    } finally {
      setBusy(false)
    }
  }
  const tick = () => void run('sa-payroll:tick-day', TICK_FAIL, () => tickSaPayrollDays(p.dmcId, [p.date], p.expectedSourceFingerprint ?? '', p.expectedDayFingerprint ? { [p.date]: p.expectedDayFingerprint } : {}))
  const untick = () => void run('sa-payroll:untick-day', UNTICK_FAIL, () => untickSaPayrollDay(p.dmcId, p.date))
  const editable = p.mode === 'active'
  // A source failed (mode 'disabled') so the tick's freshness is unknowable, but a tick of mine that exists is still history worth showing.
  const showsTick = p.state === 'current' || (p.mode === 'disabled' && p.state === 'none' && p.myReviewedAt !== null)

  return (
    <div className="sticky bottom-0 z-20 -mx-4 border-t border-gray-200 bg-white/95 px-4 py-3 backdrop-blur md:mx-0 md:rounded-xl md:border" role="region" aria-label="Day review">
      <div className="flex flex-wrap items-center gap-3">
        {showsTick && (
          <span className="text-sm font-medium text-green-800">
            Reviewed by you{p.myReviewedAt && <> · <PhtTime value={p.myReviewedAt} /></>}
          </span>
        )}
        {p.state === 'stale' && (
          <span className="text-sm font-medium text-amber-800">
            Changed since you ticked{p.myReviewedAt && <> at <PhtTime value={p.myReviewedAt} /></>}
          </span>
        )}
        {p.mode !== 'readonly' && !showsTick && (
          <button type="button" onClick={tick} disabled={busy || isPending || !editable} className={cn(BTN, 'bg-green-600 text-white hover:bg-green-700', TAP_MD)}>
            {p.state === 'stale' ? 'Re-tick' : 'Mark day reviewed'}
          </button>
        )}
        {p.mode !== 'readonly' && showsTick && (
          <button type="button" onClick={untick} disabled={busy || isPending || !editable} className={cn(BTN, 'border border-gray-300 text-gray-700 hover:bg-gray-50', TAP_MD)}>
            Undo
          </button>
        )}
        {p.nextHref && (
          <Link href={p.nextHref} className={cn('ml-auto inline-flex items-center text-sm font-medium text-blue-700 hover:underline', TAP_MD)}>Next unreviewed day →</Link>
        )}
      </div>
      {p.mode === 'disabled' && p.disabledReason && p.disabledReason.split('\n').map((line) => <p key={line} className="mt-1 text-xs text-amber-800">{line}</p>)}
      {p.others.map((o) => (
        <p key={o.name + o.reviewedAt} className="mt-1 text-xs text-gray-500">Also reviewed by {o.name} · <PhtDateTime value={o.reviewedAt} preset="monthDay" /></p>
      ))}
      {msg && <p role="alert" className="mt-1 text-xs text-red-700">{msg}</p>}
    </div>
  )
}
