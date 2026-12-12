// components/detachment/Doc201RollupCard.tsx
import Link from 'next/link'
import { getAdminAccess, canViewSection } from '@/lib/admin-rbac/access'
import { createClient } from '@/lib/supabase/server'
import { loadDetachmentDocRows } from '@/app/dashboard/admin/deployment/expiring-files/overview/queries'
import { getRequestTodayPHT } from '@/lib/datetime/request-now'
import GlanceCell from '@/components/detachment/GlanceCell'
import { cn } from '@/lib/utils'
import { TAP_MD } from '@/lib/ui/tap-target'

/** Per-site 201 chase roll-up: expired / expiring-30d / renewals awaiting
 *  verification across this detachment's active guards. Rendered only for
 *  viewers who can see the deployment section (same precedent as
 *  DetachmentExitTimingPanel — clients-view does not imply deployment-view).
 *  Degrades to null on any read failure (ancillary card, never 500s the page). */
export default async function Doc201RollupCard({ detachmentId }: { detachmentId: string }) {
  try {
    const access = await getAdminAccess()
    if (!access || !canViewSection(access, 'deployment')) return null
    const supabase = await createClient()
    const today = getRequestTodayPHT()
    const [{ expired, expiring, unavailable }, pendingRes] = await Promise.all([
      loadDetachmentDocRows(detachmentId, today),
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (supabase as any)
        .from('doc201_renewal_submissions')
        .select('id', { count: 'exact', head: true })
        .eq('detachment_id', detachmentId) // idx_drs_detachment_pending
        .eq('status', 'pending'),
    ])
    // A failed read would otherwise render as "0 expired": hide the card instead (it is ancillary).
    if (unavailable) return null
    const expiredDocs = expired.reduce((sum, r) => sum + r.expiredCount, 0)
    const pendingCount = (pendingRes?.count as number | null) ?? 0
    if (expiredDocs === 0 && expiring.length === 0 && pendingCount === 0) return null

    const chaseHref = `/dashboard/admin/deployment/expiring-files/detachment/${detachmentId}`
    const renewalsHref = '/dashboard/admin/deployment/expiring-files?tab=renewals'

    return (
      <div data-glance="docs" className="min-w-0 lg:flex-[2]">
        <div className="mb-2 flex items-center justify-between gap-2">
          <h3 className="text-xs font-semibold uppercase tracking-wide text-gray-500">201 Documents</h3>
          <Link href={chaseHref} className={cn(TAP_MD, 'inline-flex items-center text-xs font-medium text-blue-600 hover:underline')}>
            View 201 files &rarr;
          </Link>
        </div>
        <div className="grid grid-cols-2 gap-3 sm:grid-cols-3">
          <GlanceCell label="Expired 201 docs"
            value={String(expiredDocs)}
            sub={`${expired.length} guard(s)`}
            status={expiredDocs > 0 ? 'red' : 'ok'}
            href={chaseHref} />
          <GlanceCell label="Expiring ≤30d"
            value={String(expiring.length)}
            sub="guards"
            status={expiring.length > 0 ? 'amber' : 'ok'}
            href={chaseHref} />
          <GlanceCell label="Renewals awaiting review"
            value={String(pendingCount)}
            status={pendingCount > 0 ? 'amber' : 'ok'}
            href={renewalsHref} />
        </div>
      </div>
    )
  } catch (e) {
    console.error('[detachment] doc201 rollup failed', e)
    return null
  }
}
