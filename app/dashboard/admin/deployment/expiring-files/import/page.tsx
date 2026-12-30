// app/dashboard/admin/deployment/expiring-files/import/page.tsx
import { redirect } from 'next/navigation'
import { requireAdminSection } from '@/lib/admin-rbac/require'
import { canEditSection } from '@/lib/admin-rbac/access'
import { createAdminClient } from '@/lib/supabase/admin'
import Doc201ImportClient from './Doc201ImportClient'
import OriginalsImportCard from '@/components/doc201/OriginalsImportCard'
import { getRequestNow } from '@/lib/datetime/request-now'
import { loadOriginalsLastUpload } from '@/lib/doc201/originals-last-upload'
import { loadUnfinishedDoc201Imports, unfinishedAgeLabel } from './unfinished'

export const metadata = { title: '201 Files Audit — Import' }


export const dynamic = 'force-dynamic'

export default async function Doc201ImportPage() {
  // requireAdminSection redirects non-viewers; canEditSection then narrows to
  // editors only (viewer-but-not-editor bounces back to the list page). The
  // server action (parseDoc201Import / commitDoc201Import) re-checks edit
  // access via requireSectionEdit — this gate is UX only, not the security
  // boundary.
  const access = await requireAdminSection('deployment')
  if (!canEditSection(access, 'deployment')) redirect('/dashboard/admin/deployment/expiring-files')

  // Batches whose save stopped halfway (a timeout mid-commit): without this the
  // page had no way back to them once the tab was closed.
  const admin = createAdminClient()
  const [loaded, lastUpload] = await Promise.all([loadUnfinishedDoc201Imports(admin), loadOriginalsLastUpload(admin)])
  // Age is computed here, from the request's one clock, and passed down as text.
  const nowMs = getRequestNow()
  const unfinished = loaded.map((it) => ({ ...it, ageLabel: unfinishedAgeLabel(it.startedAt, nowMs) }))

  return (
    <div className="mx-auto max-w-4xl space-y-6 p-4 sm:p-6 md:space-y-8">
      <Doc201ImportClient unfinished={unfinished} />
      <OriginalsImportCard lastUpload={lastUpload} />
    </div>
  )
}
