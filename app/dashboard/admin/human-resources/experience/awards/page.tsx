// app/dashboard/admin/human-resources/experience/awards/page.tsx
import Link from 'next/link'
import { requireAdminSection } from '@/lib/admin-rbac/require'
import { createAdminClient } from '@/lib/supabase/admin'
import { cn } from '@/lib/utils'
import { WIDE_PAGE } from '@/lib/ui/page-width'
import { Button } from '@/components/ui/button'
import { TAP_MD } from '@/lib/ui/tap-target'
import { PageHeading } from '@/components/ui/page-heading'
import { LoadFailedAlert } from '@/components/ui/load-failed-alert'
import { ExperienceReadError } from '@/lib/experience/read-error'
import { FetchAllRowsError } from '@/lib/dashboard/fetch-all-rows'
import { loadAwardsWorklist } from './data'
import { AwardsWorklistClient } from './AwardsWorklistClient'

export const metadata = { title: 'Experience — Awards' }


export const dynamic = 'force-dynamic'

export default async function AwardsWorklistPage() {
  await requireAdminSection('human-resources')
  const admin = createAdminClient()
  const worklist = await loadAwardsWorklist(admin).catch((e: unknown) => {
    // Only a read error (the experience figures, or this list's own paged award / exit reads) becomes the
    // "Couldn't load" panel; anything else (a redirect, a bug) keeps propagating.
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
        <PageHeading title="Loyalty awards" secondary={backLink} />
        <LoadFailedAlert what="the award list" />
      </div>
    )
  }

  return (
    <div className={cn(WIDE_PAGE, 'py-6 space-y-6')}>
      <PageHeading
        title="Loyalty awards"
        caption="Service-milestone anniversaries for the trailing 12 months — acknowledge each award once it has been issued."
        secondary={backLink}
      />

      <AwardsWorklistClient today={worklist.today} months={worklist.months} rows={worklist.rows} />
    </div>
  )
}
