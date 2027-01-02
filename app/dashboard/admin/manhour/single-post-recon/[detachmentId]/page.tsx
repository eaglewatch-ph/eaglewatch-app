// app/dashboard/admin/manhour/single-post-recon/[detachmentId]/page.tsx
import { BackLink } from '@/components/nav/BackLink'
import { canEditSection } from '@/lib/admin-rbac/access'
import { requireAdminSection } from '@/lib/admin-rbac/require'
import { createAdminClient } from '@/lib/supabase/admin'
import { snapHalfMonthRange } from '@/lib/dmc-period'
import { fetchSinglePostReconData } from '@/lib/manhour/single-post-recon-query'
import { detectDiscrepancies } from '@/lib/manhour/single-post-recon'
import { fetchSinglePostEscalations } from '@/lib/manhour/single-post-recon-escalations-query'
import { DrilldownClient } from '../DrilldownClient'
import { cn } from '@/lib/utils'
import { WIDE_PAGE } from '@/lib/ui/page-width'
import { detachmentNameForTitle } from '@/lib/page-titles'
import { BreadcrumbName } from '@/components/nav/breadcrumbs/BreadcrumbContext'
import { getRequestTodayPHT } from '@/lib/datetime/request-now'

export async function generateMetadata({ params }: { params: Promise<{ detachmentId: string }> }) {
  const { detachmentId } = await params
  const name = await detachmentNameForTitle(detachmentId)
  return { title: name ? `Single-Post Recon — ${name}` : 'Single-Post Recon' }
}


export const dynamic = 'force-dynamic'

export default async function SinglePostReconDrilldown({
  params, searchParams,
}: {
  params: Promise<{ detachmentId: string }>
  searchParams: Promise<{ d?: string }>
}) {
  // The view gate, before any read: this page reads with full rights, and the folder layout may not run again on a client navigation.
  const access = await requireAdminSection('manhour')
  const { detachmentId } = await params
  // Classification axis, computed ONCE here and threaded down. escalateSinglePostFlag
  // and escalateSinglePostBulk both pair requireAdmin with
  // requireSectionEdit('manhour'), so a read-only-manhour admin would otherwise
  // get live Escalate controls that fail inside the modal. The view gate above admits
  // admins only, so bare canEditSection is the right narrowing.
  const canEdit = canEditSection(access, 'manhour')
  const sp = await searchParams
  const todayIso = getRequestTodayPHT()
  const { from, to } = snapHalfMonthRange(sp.d ?? todayIso)

  const admin = createAdminClient()
  const [{ dtrRows, soundoffRows }, filed] = await Promise.all([
    fetchSinglePostReconData(admin, from, to, detachmentId),
    fetchSinglePostEscalations(admin, detachmentId, from),
  ])
  const discrepancies = detectDiscrepancies({ dtrRows, soundoffRows, todayIso })
  const detachmentName = dtrRows[0]?.detachment_name ?? discrepancies[0]?.detachment_name ?? 'Detachment'

  return (
    <div className={cn(WIDE_PAGE, 'py-6')}>
      <BreadcrumbName value={detachmentId} label={detachmentName} />
      <BackLink href={`/dashboard/admin/manhour/single-post-recon?d=${from}`}>Back to overview</BackLink>
      <h1 className="mt-2 mb-1 text-lg font-semibold text-gray-900">{detachmentName}</h1>
      <p className="mb-4 text-sm text-gray-600">{from} – {to} · {discrepancies.length} flags</p>
      <DrilldownClient discrepancies={discrepancies} filed={filed} periodAnchor={from} canEdit={canEdit} />
    </div>
  )
}
