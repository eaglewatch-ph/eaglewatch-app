import { notFound } from 'next/navigation'
import Link from 'next/link'
import { isStaging, STAGING_PROBLEM_CODES } from '@/lib/staging/flag'
import { STAGING_REASON_MAINTENANCE } from '@/lib/staging/gate'
import { TAP_ALWAYS } from '@/lib/ui/tap-target'

export const metadata = { title: 'Staging' }
// Reads the request's search params and the deploy's env: never prerendered.
export const dynamic = 'force-dynamic'

// Where the staging gate (middleware.ts) sends everyone it turns away: an account not on the access list, a refresh in
// progress, or a staging deploy whose config is inconsistent (the constant problem code is shown, nothing else).
export default async function StagingDeniedPage({ searchParams }: { searchParams: Promise<{ r?: string | string[] }> }) {
  if (!isStaging()) notFound()
  const { r } = await searchParams
  const reason = Array.isArray(r) ? r[0] : r
  const maintenance = reason === STAGING_REASON_MAINTENANCE
  const problem = (STAGING_PROBLEM_CODES as readonly string[]).includes(reason ?? '') ? reason : null

  return (
    <div className="min-h-dvh flex items-center justify-center bg-muted">
      <div className="bg-card rounded-2xl shadow-sm border border-border p-10 w-full max-w-sm text-center">
        {maintenance ? (
          <>
            <h1 className="text-xl font-bold text-foreground mb-2">Staging is being refreshed</h1>
            <p className="text-sm text-muted-foreground">
              This test copy of the Eagle Watch app is being reloaded with fresh data. Please try again in a little while.
            </p>
          </>
        ) : problem ? (
          <>
            <h1 className="text-xl font-bold text-foreground mb-2">Staging is not available</h1>
            <p className="text-sm text-muted-foreground mb-2">This test copy of the Eagle Watch app is set up incorrectly and is switched off.</p>
            <p className="text-xs text-muted-foreground">Code: {problem}</p>
          </>
        ) : (
          <>
            <h1 className="text-xl font-bold text-foreground mb-2">Staging access</h1>
            <p className="text-sm text-muted-foreground mb-8">
              This is a test copy of the Eagle Watch app. Your account is not on the staging access list.
            </p>
            {/* The gate already revoked the session and cleared its cookies, and a server action is never exempt from the gate, so this is a plain link. */}
            <Link href="/login" className={`inline-flex items-center text-sm text-link underline ${TAP_ALWAYS}`}>
              Sign in with a different account
            </Link>
          </>
        )}
      </div>
    </div>
  )
}
