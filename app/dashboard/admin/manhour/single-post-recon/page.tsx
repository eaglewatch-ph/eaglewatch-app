// app/dashboard/admin/manhour/single-post-recon/page.tsx
import { requireAdminSection } from '@/lib/admin-rbac/require'
import { createAdminClient } from '@/lib/supabase/admin'
import { snapHalfMonthRange, addDays } from '@/lib/dmc-period'
import { fetchSinglePostReconData } from '@/lib/manhour/single-post-recon-query'
import { detectDiscrepancies, aggregateOverview } from '@/lib/manhour/single-post-recon'
import { OverviewClient } from './OverviewClient'
import { cn } from '@/lib/utils'
import { WIDE_PAGE } from '@/lib/ui/page-width'
import { getRequestTodayPHT } from '@/lib/datetime/request-now'

export const metadata = { title: 'Single-Post Recon' }


export const dynamic = 'force-dynamic'

export default async function SinglePostReconPage({
  searchParams,
}: {
  searchParams: Promise<{ d?: string }>
}) {
  // Before any read: this page reads with full rights, and the folder layout may not run again on a client navigation.
  await requireAdminSection('manhour')
  const sp = await searchParams
  const todayIso = getRequestTodayPHT()
  const anchor = sp.d ?? todayIso
  const { from, to } = snapHalfMonthRange(anchor)

  const admin = createAdminClient()
  const { dtrRows, soundoffRows } = await fetchSinglePostReconData(admin, from, to)
  const discrepancies = detectDiscrepancies({ dtrRows, soundoffRows, todayIso })
  const overview = aggregateOverview(discrepancies)

  const prevAnchor = snapHalfMonthRange(addDays(from, -1)).from
  const nextAnchor = snapHalfMonthRange(addDays(to, 1)).from

  return (
    <div className={cn(WIDE_PAGE, 'py-6')}>
      <header className="mb-4">
        <h1 className="text-lg font-semibold text-gray-900">Single-Post Reconciliation</h1>
        <p className="text-sm text-gray-600">
          Sound-off vs DTR billing-integrity flags for single-post detachments.
        </p>
      </header>
      <OverviewClient
        overview={overview}
        period={{ from, to }}
        prevAnchor={prevAnchor}
        nextAnchor={nextAnchor}
        totalFlags={discrepancies.length}
      />
    </div>
  )
}
