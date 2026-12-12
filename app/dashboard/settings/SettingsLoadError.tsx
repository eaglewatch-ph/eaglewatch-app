// app/dashboard/settings/SettingsLoadError.tsx
'use client'

import { useTransition } from 'react'
import { useSafeRefresh } from '@/lib/ui/safe-refresh'
import { TAP_ALWAYS } from '@/lib/ui/tap-target'

/**
 * Shown by a Settings section instead of its form when the server could not read the stored choices. A form mounted over a failed read would
 * show the defaults, and Save would then write them over the real values; this panel offers a Reload instead. The section mounts its stateful form
 * only when this panel is not shown, so a refresh that fixes the read starts the form fresh with the real values.
 */
export default function SettingsLoadError({ title }: { title: string }) {
  const safeRefresh = useSafeRefresh()
  const [pending, startTransition] = useTransition()
  return (
    <div role="alert" className="rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-800">
      <p className="font-medium">{title}</p>
      <p className="mt-1">Nothing was changed. Reload to see your saved choices before changing anything.</p>
      <button
        type="button"
        onClick={() => startTransition(async () => { await safeRefresh() })}
        disabled={pending}
        className={`mt-3 px-4 py-2 rounded-md bg-blue-600 text-white text-sm font-medium hover:bg-blue-700 disabled:opacity-50 ${TAP_ALWAYS}`}
      >
        {pending ? 'Reloading…' : 'Reload'}
      </button>
    </div>
  )
}
