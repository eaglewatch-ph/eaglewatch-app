'use client'

import { useSafeRefresh } from '@/lib/ui/safe-refresh'
import { TAP_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'

/**
 * Shown when a New Guards read failed. Never three empty stages or "No record on file" rows (a failed read is not an
 * all-clear). Fixed text (h34), never the exception text; Retry is one useSafeRefresh re-read.
 */
export default function NewGuardsLoadFailed() {
  const safeRefresh = useSafeRefresh()
  return (
    <div role="alert" className="rounded-lg border border-red-200 bg-red-50 p-4 text-sm text-red-900">
      <p className="font-semibold">Couldn&apos;t load the new guards — try again.</p>
      <p className="mt-1">Nothing here is an all-clear until the list loads.</p>
      <button
        type="button"
        onClick={() => { void safeRefresh() }}
        className={cn(TAP_MD, 'mt-3 rounded-md bg-red-700 px-3 py-1.5 text-sm font-medium text-white hover:bg-red-800 focus:outline-none focus-visible:ring-2 focus-visible:ring-red-700 focus-visible:ring-offset-2')}
      >
        Retry
      </button>
    </div>
  )
}
