// app/dashboard/reports/error.tsx
'use client'
import ConnectionErrorCard from '@/components/errors/ConnectionErrorCard'
import SignedOutCard from '@/components/errors/SignedOutCard'
import { isSignedOutRejection } from '@/lib/auth/signed-out'
import { useChunkRecovery } from '@/lib/use-chunk-recovery'

/**
 * Boundary for BOTH report portals — `/dashboard/reports/guard/*` (guards, on
 * phones) and `/dashboard/reports/securityassistant/*` (SAs).
 *
 * Neither had an error boundary at all, so anything thrown here escaped to
 * app/global-error.tsx, which replaces the whole document — the user lost the
 * nav and their place for what is usually a dropped request. That matters most
 * on the SA McDonald's dashboard, the single most common route in EWIAPP-C.
 *
 * Copy is deliberately plainer than the admin boundaries: the audience is
 * guards and SAs on mobile data, not staff at a desk.
 */
export default function ReportsError({
  error, reset,
}: { error: Error & { digest?: string }; reset: () => void }) {
  const mode = useChunkRecovery(error, '[ReportsError]')

  // A server action rejected because the session ended (the middleware's 401): not a crash. Same note on every page (R2-F2).
  if (isSignedOutRejection(error)) return <SignedOutCard reset={reset} />
  if (mode !== 'surface') return <ConnectionErrorCard mode={mode} />

  return (
    <div className="p-6">
      <div className="max-w-2xl mx-auto bg-red-50 border border-red-200 rounded-lg p-6">
        <h2 className="text-lg font-semibold text-red-800">This page couldn&apos;t load</h2>
        <p className="text-sm text-red-700 mt-2">
          Something went wrong opening this report. Try again — if it keeps happening, screenshot this and send it to the office.
        </p>
        <pre className="text-xs text-red-600 mt-3 bg-red-100 p-2 rounded overflow-x-auto" title={error.stack}>
          {error.message}
        </pre>
        <button
          type="button"
          onClick={reset}
          className="mt-4 text-sm px-3 py-1.5 rounded bg-red-100 text-red-800 font-medium hover:bg-red-200"
        >
          ↻ Try again
        </button>
      </div>
    </div>
  )
}
