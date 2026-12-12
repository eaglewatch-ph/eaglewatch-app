'use client'

import { useSafeRefresh } from '@/lib/ui/safe-refresh'
import { TAP_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'

/**
 * Shown when the Records list (or its guard search) failed to load: never "0 records". `message` is one of the
 * loader's fixed lines (h34), never exception text. Retry is one useSafeRefresh re-read, which keeps the current URL
 * (filters, sort, page, and the portal's scope params).
 */
export default function RecordsLoadFailed({ message }: { message: string }) {
  const safeRefresh = useSafeRefresh()
  return (
    <div role="alert" className="rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-700">
      <p>{message}</p>
      <button
        type="button"
        onClick={() => { void safeRefresh() }}
        className={cn(TAP_MD, 'mt-2 rounded-md bg-red-700 px-3 py-1.5 text-sm font-medium text-white hover:bg-red-800 focus:outline-none focus-visible:ring-2 focus-visible:ring-red-700 focus-visible:ring-offset-2')}
      >
        Retry
      </button>
    </div>
  )
}
