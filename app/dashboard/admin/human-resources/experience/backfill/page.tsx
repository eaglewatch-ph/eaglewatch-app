// app/dashboard/admin/human-resources/experience/backfill/page.tsx
import Link from 'next/link'
import { requireAdminSection } from '@/lib/admin-rbac/require'
import { canEditSection } from '@/lib/admin-rbac/access'
import { createAdminClient } from '@/lib/supabase/admin'
import { cn } from '@/lib/utils'
import { WIDE_PAGE } from '@/lib/ui/page-width'
import { Button } from '@/components/ui/button'
import { TAP_MD } from '@/lib/ui/tap-target'
import { PageHeading } from '@/components/ui/page-heading'
import { LoadFailedAlert } from '@/components/ui/load-failed-alert'
import { ExperienceReadError } from '@/lib/experience/read-error'
import { FetchAllRowsError } from '@/lib/dashboard/fetch-all-rows'
import { loadBackfillWorklist, type BackfillKind } from './data'
import { BackfillWorklistClient } from './BackfillWorklistClient'

export const metadata = { title: 'Experience — Missing dates' }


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
  const worklist = await loadBackfillWorklist(admin).catch((e: unknown) => {
    // Only a read error (this list's own paged reads) becomes the "Couldn't load" panel; anything else (a redirect, a bug) keeps propagating.
    if (e instanceof ExperienceReadError || e instanceof FetchAllRowsError) return null
    throw e
  })
  const backLink = (
    <Button asChild variant="outline" className={TAP_MD}>
      {/* tap-ok: the Button around it is the 44 px tap target and the link fills it */}
      <Link href="/dashboard/admin/human-resources/experience">Back to Experience</Link>
    </Button>
  )

  if (!worklist) {
    return (
      <div className={cn(WIDE_PAGE, 'py-6 space-y-6')}>
        <PageHeading title="Missing dates" secondary={backLink} />
        <LoadFailedAlert what="the missing-dates list" />
      </div>
    )
  }

  return (
    <div className={cn(WIDE_PAGE, 'py-6 space-y-6')}>
      <PageHeading
        title="Missing dates"
        caption="Employment records with dates missing from the 201 import. Recovering them makes tenure and exit-timing figures true. Pick a list below."
        secondary={backLink}
      />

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
