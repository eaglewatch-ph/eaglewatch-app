import { WIDE_PAGE } from '@/lib/ui/page-width'
import { cn } from '@/lib/utils'
import { requireAdminSection } from '@/lib/admin-rbac/require'
import { loadMismatchedDeployments } from '@/lib/fit/data'
import { canEditSection } from '@/lib/admin-rbac/access'
import { LoadFailedAlert } from '@/components/ui/load-failed-alert'
import { PageHeading } from '@/components/ui/page-heading'
import { FitSubNav } from '../FitSubNav'
import { MismatchesClient } from './MismatchesClient'

export const metadata = { title: 'Guard Fit — Mismatches' }


export default async function MismatchesPage() {
  const access = await requireAdminSection('human-resources')
  // A failed read must not look like "No mismatched deployments": show the load-failed panel instead.
  const result = await loadMismatchedDeployments().catch((e: unknown) => {
    console.error('[fit-mismatches] could not load the deployments', { error: e })
    return null
  })
  if (!result) {
    return (
      <div className={cn(WIDE_PAGE, 'py-6 space-y-4')}>
        <PageHeading title="Guards who don't fit their site" />
        <FitSubNav />
        <LoadFailedAlert what="the guards who don't fit their site" />
      </div>
    )
  }
  return (
    <div className={cn(WIDE_PAGE, 'py-6 space-y-4')}>
      <PageHeading
        title="Guards who don't fit their site"
        caption={`Deployed guards who don't meet their site's requirements, or are over-qualified for it. Checked ${result.examined.toLocaleString()} deployed ${result.examined === 1 ? 'guard' : 'guards'}; ${result.withCriteria.toLocaleString()} of them ${result.withCriteria === 1 ? 'is' : 'are'} at a site that has requirements set.`}
      />
      <FitSubNav />
      {/* The better-site search needs Human Resources edit access (it reads home addresses). */}
      <MismatchesClient rows={result.rows} canEdit={canEditSection(access, 'human-resources')} />
    </div>
  )
}
