'use client'
import { useTransition } from 'react'
// A Statistics tab whose read threw. Renders inside the layout, so the heading and the tabs stay and the user can move to another tab.
import SignedOutCard from '@/components/errors/SignedOutCard'
import ConnectionErrorCard from '@/components/errors/ConnectionErrorCard'
import { LoadFailedAlert } from '@/components/ui/load-failed-alert'
import { isSignedOutRejection } from '@/lib/auth/signed-out'
import { useChunkRecovery } from '@/lib/use-chunk-recovery'
import { useSafeRefresh } from '@/lib/ui/safe-refresh'

export default function StatisticsError({ error, reset }: { error: Error & { digest?: string }; reset: () => void }) {
  // Also the Sentry capture: a boundary-caught render error never reaches window.onerror (same hook as app/dashboard/admin/error.tsx).
  const mode = useChunkRecovery(error, '[StatisticsError]')
  const safeRefresh = useSafeRefresh()
  const [, startTransition] = useTransition()

  if (isSignedOutRejection(error)) return <SignedOutCard reset={reset} />
  if (mode !== 'surface') return <ConnectionErrorCard mode={mode} />

  return <LoadFailedAlert what="these statistics" onRetry={() => {
    // The boundary clears only together with the refreshed payload (reset first would re-catch the cached failure): reset runs in the refresh's transition, once the probe passed.
    void safeRefresh({ startTransition, onRefreshed: reset })
  }} />
}
