'use client'

import { useSafeRefresh } from '@/lib/ui/safe-refresh'
import { TAP_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'

/**
 * Shown when the Out Guards read failed. Never an all-clear: nothing below it is trustworthy
 * (#2608). Fixed text (h34) — never the exception text; Retry is one useSafeRefresh re-read.
 */
export default function OutGuardsLoadFailed() {
  const safeRefresh = useSafeRefresh()
  return (
    <div role="alert" className="rounded-lg border border-amber-200 bg-amber-50 p-4 text-sm text-amber-900">
      <p className="font-semibold">Couldn&apos;t load Out Guards.</p>
      <p className="mt-1">Nothing below is an all-clear. Try again in a moment.</p>
      <button
        type="button"
        onClick={() => { void safeRefresh() }}
        className={cn(TAP_MD, 'mt-3 rounded-md bg-amber-600 px-3 py-1.5 text-sm font-medium text-white hover:bg-amber-700 focus:outline-none focus-visible:ring-2 focus-visible:ring-amber-700 focus-visible:ring-offset-2')}
      >
        ↻ Try again
      </button>
    </div>
  )
}
