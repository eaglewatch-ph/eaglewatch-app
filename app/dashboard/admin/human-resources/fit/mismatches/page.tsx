import { WIDE_PAGE } from '@/lib/ui/page-width'
import { cn } from '@/lib/utils'
import { requireAdminSection } from '@/lib/admin-rbac/require'
import { loadMismatchedDeployments } from '@/lib/fit/data'
import { loadFailedText } from '@/lib/ui/failure-text'
import { FitSubNav } from '../FitSubNav'
import { MismatchesClient } from './MismatchesClient'

export const metadata = { title: 'Guard Fit — Mismatches' }


export default async function MismatchesPage() {
  await requireAdminSection('human-resources')
  // A failed read must not look like "No mismatched deployments": show the load-failed panel instead.
  const result = await loadMismatchedDeployments().catch((e: unknown) => {
    console.error('[fit-mismatches] could not load the deployments', { error: e })
    return null
  })
  if (!result) {
    return (
      <div className={cn(WIDE_PAGE, 'py-6 space-y-4')}>
        <h1 className="text-xl font-semibold">Mismatched deployments</h1>
        <FitSubNav />
        <div role="alert" className="rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-900">
          {loadFailedText('the mismatched deployments')}
        </div>
      </div>
    )
  }
  return (
    <div className={cn(WIDE_PAGE, 'py-6 space-y-4')}>
      <div>
        <h1 className="text-xl font-semibold">Mismatched deployments</h1>
        <p className="text-sm text-muted-foreground">
          Deployed guards who don&apos;t fit their current site &mdash; those failing its requirements, or over-qualified at a low-requirement post.
          Examined {result.examined.toLocaleString()} deployed guards; {result.withCriteria.toLocaleString()} sit at a site with screening criteria set.
        </p>
      </div>
      <FitSubNav />
      <MismatchesClient rows={result.rows} />
    </div>
  )
}
