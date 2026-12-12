// app/dashboard/supervisors-portal/error.tsx
'use client'
import ConnectionErrorCard from '@/components/errors/ConnectionErrorCard'
import SignedOutCard from '@/components/errors/SignedOutCard'
import { isSignedOutRejection } from '@/lib/auth/signed-out'
import { useChunkRecovery } from '@/lib/use-chunk-recovery'
import { TAP_ALWAYS } from '@/lib/ui/tap-target'

export default function SupervisorsPortalError({
  error, reset,
}: { error: Error & { digest?: string }; reset: () => void }) {
  // Same hook as the admin boundary — this one previously had NO Sentry capture
  // and no chunk recovery at all, so supervisor-side crashes were invisible.
  const mode = useChunkRecovery(error, '[SupervisorsPortalError]')

  // A server action rejected because the session ended (the middleware's 401): not a crash. Same note on every page (R2-F2).
  if (isSignedOutRejection(error)) return <SignedOutCard reset={reset} />
  if (mode !== 'surface') return <ConnectionErrorCard mode={mode} />

  return (
    <div className="p-6">
      <div className="max-w-2xl mx-auto bg-red-50 border border-red-200 rounded-lg p-6">
        <h2 className="text-lg font-semibold text-red-800">This page couldn&apos;t load</h2>
        <p className="text-sm text-red-700 mt-2">
          The supervisors portal hit an unexpected error. Try again, or open a specific tab from the navigation.
        </p>
        <pre className="text-xs text-red-600 mt-3 bg-red-100 p-2 rounded overflow-x-auto" title={error.stack}>
          {error.message}
        </pre>
        <button
          type="button"
          onClick={reset}
          className={`mt-4 text-sm px-3 py-1.5 rounded bg-red-100 text-red-800 font-medium hover:bg-red-200 ${TAP_ALWAYS}`}
        >
          ↻ Try again
        </button>
      </div>
    </div>
  )
}
