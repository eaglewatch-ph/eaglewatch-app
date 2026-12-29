import Link from 'next/link'
import { BackLink } from '@/components/nav/BackLink'
import { redirect } from 'next/navigation'
import { requireSupervisorOrAdminPage } from '@/lib/auth'
import { requireSupervisorCoverageOrAdmin } from '@/lib/dar-scope'
import { loadEditorContext, readLatestRejected, readOpenProposal } from '@/lib/post-proposals/read'
import { ProposalEditor } from '@/components/post-proposals/ProposalEditor'
import EmptyState from '@/components/supervisors-portal/EmptyState'
import { PORTAL_BASE, portalScopeHref } from '@/components/nav/portal-nav-config'
import { TAP_ALWAYS } from '@/lib/ui/tap-target'
import { WIDE_PAGE } from '@/lib/ui/page-width'
import { cn } from '@/lib/utils'
import { getRequestTodayPHT } from '@/lib/datetime/request-now'

export const metadata = { title: 'Set up posts' }
export const dynamic = 'force-dynamic'

export default async function PostSetupPage({ searchParams }: {
  searchParams: Promise<{ det?: string; dets?: string; sup?: string; client?: string; view?: string }>
}) {
  const params = await searchParams
  const access = await requireSupervisorOrAdminPage()
  const base = `${PORTAL_BASE}/daily-reports/post-setup`
  if (!params.det) {
    if (access.detachmentIds.length === 0) {
      return <EmptyState title="No detachments" body="You're not assigned to any detachment. Ask an admin to grant you supervisor assignment." />
    }
    if (access.detachmentIds.length === 1) {
      redirect(portalScopeHref(base, params, { det: access.detachmentIds[0] }))
    }
    return (
      <div className="max-w-2xl mx-auto p-4 space-y-3">
        <h1 className="text-lg font-semibold">Set up posts — choose a detachment</h1>
        <ul className="space-y-2">
          {access.detachments.map(d => (
            <li key={d.id}>
              <Link href={portalScopeHref(base, params, { det: d.id })} className={`block rounded border p-3 hover:bg-zinc-50 ${TAP_ALWAYS}`}>
                <span className="font-medium">{d.name}</span>
                {d.clientName && <span className="ml-2 text-xs text-zinc-500">{d.clientName}</span>}
              </Link>
            </li>
          ))}
        </ul>
      </div>
    )
  }

  const det = params.det
  const today = getRequestTodayPHT()
  await requireSupervisorCoverageOrAdmin(det, today)
  const [context, open, rejected] = await Promise.all([
    loadEditorContext(det), readOpenProposal(det), readLatestRejected(det),
  ])

  return (
    <div className={cn(WIDE_PAGE, 'py-6 space-y-4')}>
      <BackLink href={portalScopeHref(`${PORTAL_BASE}/daily-reports`, params, { det })}>Back to daily reports</BackLink>
      <h1 className="text-xl font-semibold">Set up posts — {context.detachmentName}</h1>
      <p className="text-sm text-zinc-600">List every post here, one row per physical post. Admin approves it; only then does it become the DAR roster.</p>
      <ProposalEditor key={det} {...context} detachmentId={det} mode="supervisor" todayStr={today} proposal={open.proposal} latestRejected={rejected.proposal} requestReadFailed={open.failed || rejected.failed} currentUserId={access.userId} />
    </div>
  )
}
