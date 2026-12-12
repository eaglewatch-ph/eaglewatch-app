// app/dashboard/admin/deployment/guard-movement/import/page.tsx
//
// Daily movement-sheet importer. Paste the deployed/out-guards sheet, preview
// the matched movements (section-aware: DEPLOYED rows = returns to duty, OUT
// rows = leaves/out), then commit through the canonical submitMovement path.

import { redirect } from 'next/navigation'
import Link from 'next/link'
import { cn } from '@/lib/utils'
import { WIDE_PAGE } from '@/lib/ui/page-width'
import { TAP_ALWAYS } from '@/lib/ui/tap-target'
import { requireAdmin } from '@/lib/auth'
import { getAdminAccess, canEditSection } from '@/lib/admin-rbac/access'
import GuardMovementTabBarLive from '@/components/nav/GuardMovementTabBarLive'
import ImportClient from './ImportClient'
import { getRequestTodayPHT } from '@/lib/datetime/request-now'

export const metadata = { title: 'Guard Movement · Import' }


export const dynamic = 'force-dynamic'

export default async function GuardMovementImportPage() {
  await requireAdmin()
  // The whole page exists to write movements — commitMovementImport is gated
  // on requireSectionEdit('deployment'), so a viewer-but-not-editor bounces
  // back to the queue rather than pasting a sheet they can never commit.
  // Same shape as the sibling importer at expiring-files/import/page.tsx.
  // The server action re-checks; this gate is UX only, not the boundary.
  if (!canEditSection(await getAdminAccess(), 'deployment')) {
    redirect('/dashboard/admin/deployment/guard-movement')
  }

  return (
    <div className={cn(WIDE_PAGE, 'py-6 space-y-5')}>
      <GuardMovementTabBarLive today={getRequestTodayPHT()} />
      <div>
        <h1 className="text-xl md:text-2xl font-semibold text-gray-900">Guard Movement · Import</h1>
        <p className="text-sm text-gray-500">
          Paste the daily sheet to file leaves, AWOLs, resignations, and
          return-to-duty deployments in one pass. Nothing is written until you
          review the preview and click Import.
        </p>
      </div>
      {/* Below md only. The review grid this page exists for is nine compact
          columns in an overflow-x-auto scroller with NO phone layout — a
          deliberate, accepted cost (the flow starts by pasting spreadsheet
          text, which is desk work either way), and the six tap-ok markers in
          ImportClient name it. What was missing was telling the person
          holding the phone. This says it before they paste anything, and
          points at the one sibling surface that IS phone-shaped: the queue,
          whose QueuePageShell card view is built for exactly that. Static
          markup in the Server Component, so it costs the desktop nothing. */}
      <div className="md:hidden rounded-md border border-amber-200 bg-amber-50 px-4 py-3">
        <p className="text-sm text-amber-900">
          <span className="font-semibold">Bulk import is a desk tool.</span>{' '}
          The preview below is a nine-column review grid you scroll sideways —
          workable on a computer, not on a phone. Open this page on a desktop
          to paste and reconcile a sheet.
        </p>
        <Link
          href="/dashboard/admin/deployment/guard-movement"
          className={cn(TAP_ALWAYS, 'mt-1.5 inline-flex items-center gap-1 text-sm font-medium text-amber-900 underline hover:text-amber-950 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-amber-500')}
        >
          File one movement in the queue instead
          <span aria-hidden="true">→</span>
        </Link>
      </div>
      <ImportClient />
    </div>
  )
}
