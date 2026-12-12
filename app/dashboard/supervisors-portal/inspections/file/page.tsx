import { BackLink } from '@/components/nav/BackLink'
import { redirect } from 'next/navigation'
import { requireSupervisorOrAdminPage } from '@/lib/auth'
import { hasSupervisorCoverage } from '@/lib/dar-scope'
import { cn } from '@/lib/utils'
import { WIDE_PAGE } from '@/lib/ui/page-width'
import { loadFilingForm } from '@/lib/post-inspections/load-filing'
import { inspectionDateForShift } from '@/lib/post-inspections/rounds'
import InspectionFilingForm from './InspectionFilingForm'
import { PORTAL_BASE, portalScopeHref } from '@/components/nav/portal-nav-config'
import { getRequestNow } from '@/lib/datetime/request-now'

export const metadata = { title: 'File Inspection' }


export const dynamic = 'force-dynamic'

export default async function InspectionFilePage({
  searchParams,
}: {
  searchParams: Promise<{
    det?: string; dets?: string; sup?: string; client?: string; view?: string
    post?: string; shift?: string
  }>
}) {
  const scope = await searchParams
  const { det, post, shift } = scope
  const access = await requireSupervisorOrAdminPage()
  if (!det || !post || (shift !== 'DS' && shift !== 'NS')) {
    redirect(portalScopeHref(`${PORTAL_BASE}/inspections`, scope))
  }

  const date = inspectionDateForShift(shift, getRequestNow())

  if (!access.detachmentIds.includes(det)) {
    // Not a direct member — fall back to an active DAR covering-supervisor
    // window for this filing's operational date (DAR precedent).
    const covered = await hasSupervisorCoverage(det, date)
    if (!covered) {
      redirect(portalScopeHref(`${PORTAL_BASE}/inspections`, scope))
    }
  }

  const data = await loadFilingForm(det, post, shift, date)
  if (!data) redirect(portalScopeHref(`${PORTAL_BASE}/inspections`, scope, { det }))

  return (
    <div className={cn(WIDE_PAGE, 'py-6 max-w-2xl space-y-4')}>
      <div className="flex items-center justify-between gap-3">
        <div>
          <h2 className="text-lg font-semibold text-gray-900">
            {data.post.post_code} — {data.post.post_name}
          </h2>
          <p className="text-sm text-gray-500">{data.detachment.name} · {shift} · {date}</p>
        </div>
        <BackLink href={`/dashboard/supervisors-portal/inspections?det=${encodeURIComponent(det)}`}>Back to inspections</BackLink>
      </div>
      <InspectionFilingForm
        userId={access.userId}
        detachmentId={det}
        detachmentName={data.detachment.name}
        post={data.post}
        shift={shift}
        versionId={data.versionId}
        questions={data.questions}
        prefill={data.prefill}
        rosterGuards={data.rosterGuards}
      />
    </div>
  )
}
