'use client'

import { useState, useTransition } from 'react'
import { noteServerReached, useSafeRefresh } from '@/lib/ui/safe-refresh'
import { fileIasFromDeviation } from './actions'
import { TAP_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'

export function FileIasButton({ deviationActionId }: { deviationActionId: string }) {
  const safeRefresh = useSafeRefresh()
  const [error, setError] = useState<string | null>(null)
  const [pending, start] = useTransition()
  function submit() {
    setError(null)
    start(async () => {
      const res = await fileIasFromDeviation({ deviationActionId })
      // The action revalidates nothing: the ok path refreshes; a returned error only when an earlier rejected call owes one.
      const refreshOwed = noteServerReached()
      if (!res.ok) { setError(res.error); if (refreshOwed) await safeRefresh({ startTransition: start }) }
      else await safeRefresh({ startTransition: start })
    })
  }
  return (
    <div className="rounded-lg border border-blue-300 border-dashed bg-blue-50 p-3 space-y-2">
      <p className="text-xs text-blue-700">This deviation has no IAS form yet.</p>
      {error && <p className="text-xs text-rose-600">{error}</p>}
      <button onClick={submit} disabled={pending} className={cn(TAP_MD, 'w-full rounded-md bg-blue-600 text-white text-sm py-1.5 disabled:opacity-50')}>
        {pending ? 'Filing…' : 'File IAS form'}
      </button>
    </div>
  )
}
