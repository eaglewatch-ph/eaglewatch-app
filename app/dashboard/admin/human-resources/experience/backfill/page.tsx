// app/dashboard/admin/human-resources/experience/backfill/page.tsx
import Link from 'next/link'
import { requireAdminSection } from '@/lib/admin-rbac/require'
import { canEditSection } from '@/lib/admin-rbac/access'
import { createAdminClient } from '@/lib/supabase/admin'
import { cn } from '@/lib/utils'
import { WIDE_PAGE } from '@/lib/ui/page-width'
import { TAP_MD } from '@/lib/ui/tap-target'
import { loadBackfillWorklist, type BackfillKind } from './data'
import { BackfillWorklistClient } from './BackfillWorklistClient'

export const metadata = { title: 'Experience — Backfill' }


export const dynamic = 'force-dynamic'

export default async function BackfillWorklistPage({
  searchParams,
}: {
  // `?kind=undated_exit` lets the Experience page's exit-timing footnote land
  // straight on the half of the worklist that fixes its median.
  searchParams: Promise<{ kind?: string }>
}) {
  const access = await requireAdminSection('human-resources')
  // Every backfill write needs Human Resources edit (requireAdminSectionEdit); viewers see the list read-only.
  const canEdit = canEditSection(access, 'human-resources')
  const params = await searchParams
  const initialKind: BackfillKind = params.kind === 'undated_exit' ? 'undated_exit' : 'prior_stint'
  const admin = createAdminClient()
  const worklist = await loadBackfillWorklist(admin)

  return (
    <div className={cn(WIDE_PAGE, 'py-6 space-y-6')}>
      <header className="space-y-1">
        <Link href="/dashboard/admin/human-resources/experience" className={cn('text-sm text-gray-500 hover:text-gray-700 inline-flex items-center', TAP_MD)}>
          ← Experience
        </Link>
        <h1 className="text-2xl font-bold">Missing-date backfill</h1>
        <p className="text-sm text-gray-500">
          Employment records with dates missing from the 201 import — recovering them makes tenure and
          exit-timing figures true. Pick a list below.
        </p>
      </header>

      <BackfillWorklistClient
        today={worklist.today}
        rows={worklist.rows}
        priorStint={worklist.priorStint}
        undatedExit={worklist.undatedExit}
        initialKind={initialKind}
        canEdit={canEdit}
      />
    </div>
  )
}
