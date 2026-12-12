'use client'

import { useState, useTransition } from 'react'
import { nudgeAllStalledCases } from '@/app/dashboard/admin/discipline-cases/nudge-actions'
import { summarizeBulkNudge } from '@/app/dashboard/admin/discipline-cases/lib/nudge-result'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'
import { isNextRedirect } from '@/lib/offline/queue-handlers'
import { TAP_MD } from '@/lib/ui/tap-target'
import { actionFailureText } from '@/lib/ui/failure-text'
import { useSafeRefresh } from '@/lib/ui/safe-refresh'

/** Inline "Nudge all" button beside the stalled-discipline anomaly badge.
 *  Plain-data props only (RSC boundary). Calls the same server action the
 *  workbench header uses; the action derives the stalled set server-side. */
export function StalledNudgeButton({ count }: { count: number }) {
  const [pending, start] = useTransition()
  const [msg, setMsg] = useState<string | null>(null)
  const safeRefresh = useSafeRefresh()
  if (count <= 0) return null
  function fire(e: React.MouseEvent) {
    e.preventDefault(); e.stopPropagation()
    setMsg(null)
    start(async () => {
      try {
        const res = await nudgeAllStalledCases()
        setMsg(res.ok ? summarizeBulkNudge(res).text : res.error)
        if (res.ok) await safeRefresh({ startTransition: start })
      } catch (e) {
        if (isNextRedirect(e)) return // navigation in progress — no message
        addBreadcrumbLazy('action.rejected', 'discipline:nudge-all')
        setMsg(actionFailureText(e, 'Nudge failed — check your connection and try again.')) // fixed copy, never the exception text
      }
    })
  }
  return (
    <span className="flex items-center gap-1.5">
      <button
        type="button"
        onClick={fire}
        disabled={pending}
        aria-label={`Nudge the discipline team about ${count} stalled cases`}
        className={`shrink-0 rounded-full border border-amber-300 bg-amber-50 px-2 py-0.5 text-[10px] font-medium text-amber-800 hover:bg-amber-100 disabled:opacity-50 ${TAP_MD}`}
      >
        {pending ? 'Nudging…' : '🔔 Nudge all'}
      </button>
      {msg && <span className="text-[10px] text-amber-700">{msg}</span>}
    </span>
  )
}
