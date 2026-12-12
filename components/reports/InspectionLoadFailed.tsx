'use client'

import { useEffect, useTransition } from 'react'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'
import { loadFailedText } from '@/lib/ui/failure-text'
import { TAP_MD } from '@/lib/ui/tap-target'
import { useSafeRefresh } from '@/lib/ui/safe-refresh'

/**
 * Shown by the SP inspection list pages when their server read failed: a fixed sentence and a retry, never the exception text and
 * never a dashboard of zeros (which would read as "no inspections").
 */
export default function InspectionLoadFailed() {
  const safeRefresh = useSafeRefresh()
  const [pending, startTransition] = useTransition()
  // The read failed on the server: leave a breadcrumb (constant label, no text) so a later report shows what the user hit.
  useEffect(() => { addBreadcrumbLazy('action.rejected', 'inspection-list:load') }, [])
  return (
    <div role="alert" className="bg-red-50 border border-red-200 rounded-xl p-4 flex flex-wrap items-center gap-3">
      <p className="text-sm text-red-800">{loadFailedText('the inspections')}</p>
      <button
        type="button"
        disabled={pending}
        onClick={() => {
          // The Retry button: probe first, so an unreachable server shows the connection toast instead of hard-reloading the page (h34).
          startTransition(async () => { await safeRefresh() })
        }}
        className={`${TAP_MD} text-sm font-medium text-red-800 border border-red-300 rounded-lg px-3 py-2 hover:bg-red-100 disabled:opacity-60 transition-colors`}
      >
        {pending ? 'Retrying…' : 'Try again'}
      </button>
    </div>
  )
}
