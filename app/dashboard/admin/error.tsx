// app/dashboard/admin/error.tsx
'use client'
import ConnectionErrorCard from '@/components/errors/ConnectionErrorCard'
import SignedOutCard from '@/components/errors/SignedOutCard'
import { isSignedOutRejection } from '@/lib/auth/signed-out'
import { useChunkRecovery } from '@/lib/use-chunk-recovery'
import { TAP_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'

export default function AdminDashboardError({
  error, reset,
}: { error: Error & { digest?: string }; reset: () => void }) {
  // Handles the chunk-load path (one-time reload, then an offline / weak-signal
  // message instead of a stack trace) AND the Sentry capture: boundary-caught
  // render errors never fire window.onerror, so without an explicit capture
  // they are invisible. Same hook as app/global-error.tsx.
  const mode = useChunkRecovery(error, '[AdminDashboardError]')

  // A server action rejected because the session ended (the middleware's 401): not a crash. Same note on every page (R2-F2).
  if (isSignedOutRejection(error)) return <SignedOutCard reset={reset} />
  if (mode !== 'surface') return <ConnectionErrorCard mode={mode} />

  return (
    <div className="p-6">
      <div className="max-w-2xl mx-auto bg-red-50 border border-red-200 rounded-lg p-6">
        <h2 className="text-lg font-semibold text-red-800">Dashboard couldn&apos;t load</h2>
        <p className="text-sm text-red-700 mt-2">
          The admin dashboard hit an unexpected error. Try again, or open a specific section directly from the sidebar.
        </p>
        <pre className="text-xs text-red-600 mt-3 bg-red-100 p-2 rounded overflow-x-auto" title={error.stack}>
          {error.message}
        </pre>
        <button
          type="button"
          onClick={reset}
          className={cn(TAP_MD, 'mt-4 text-sm px-3 py-1.5 rounded bg-red-100 text-red-800 font-medium hover:bg-red-200')}
        >
          ↻ Try again
        </button>
      </div>
    </div>
  )
}
