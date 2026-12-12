import { requireAdminSection } from '@/lib/admin-rbac/require'
import { getAdminAccess, canEditSection } from '@/lib/admin-rbac/access'
import { WIDE_PAGE } from '@/lib/ui/page-width'
import { cn } from '@/lib/utils'
import { loadCoverage } from './load'
import CoverageClient from './CoverageClient'

export const metadata = { title: 'CI Email Coverage' }

export const revalidate = 0

export default async function CiEmailCoveragePage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>
}) {
  // The reports layout already gates the subtree; repeated here as
  // defense-in-depth, matching share-links/page.tsx.
  await requireAdminSection('reports-admin')
  const access = await getAdminAccess()
  // Writes edit CLIENT data, so the edit affordance keys on the clients
  // section — not reports-admin. Read-only admins still see everything.
  const canWrite = !!access && canEditSection(access, 'clients')

  const sp = await searchParams
  const initialClientId = typeof sp.client === 'string' ? sp.client : null

  const { clientRows, siteRows, stats } = await loadCoverage()

  return (
    <div className={cn(WIDE_PAGE, 'py-6 space-y-4')}>
      <div>
        <h1 className="text-2xl font-bold text-gray-900">CI Email Coverage</h1>
        <p className="text-sm text-gray-500 mt-0.5">
          Which clients and sites a Critical Incident email can actually reach — and which have nobody on file.
        </p>
      </div>
      <CoverageClient
        clientRows={clientRows}
        siteRows={siteRows}
        stats={stats}
        canWrite={canWrite}
        initialClientId={initialClientId}
      />
    </div>
  )
}
