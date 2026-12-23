// app/dashboard/admin/human-resources/experience/subreason-worklist/page.tsx
// Sub-reason capture worklist (Experience D5 follow-on): recent exits whose
// WHY was never recorded, so HR can chase exit interviews systematically.
// Recording happens on the movement's detail page — the sync trigger carries
// it onto the employment record and into the Experience analytics. Exits with
// no movement on file (bulk imports / roster reseeds) have nowhere to record,
// so they are a count + CSV, not a fake to-do list.
import Link from 'next/link'
import { requireAdminSection } from '@/lib/admin-rbac/require'
import { createAdminClient } from '@/lib/supabase/admin'
import { cn } from '@/lib/utils'
import { WIDE_PAGE } from '@/lib/ui/page-width'
import { TAP_MD } from '@/lib/ui/tap-target'
import { Button } from '@/components/ui/button'
import { PageHeading } from '@/components/ui/page-heading'
import { Panel } from '@/components/ui/panel'
import { LoadFailedAlert } from '@/components/ui/load-failed-alert'
import { ExperienceReadError } from '@/lib/experience/read-error'
import { FetchAllRowsError } from '@/lib/dashboard/fetch-all-rows'
import { loadSubReasonWorklist } from './data'
import { ExitsTable } from './ExitsTable'

export const metadata = { title: 'Subreason Worklist' }


export const dynamic = 'force-dynamic'

const EXPERIENCE_PATH = '/dashboard/admin/human-resources/experience'

export default async function SubReasonWorklistPage() {
  await requireAdminSection('human-resources')
  const admin = createAdminClient()
  const d = await loadSubReasonWorklist(admin).catch((e: unknown) => {
    // Only a read error becomes the "Couldn't load" panel; anything else (a redirect, a bug) keeps propagating.
    // ExperienceReadError logged itself when thrown; a paged read's error has not been logged yet.
    if (e instanceof FetchAllRowsError) console.error('[experience] read error', { read: 'subreason-worklist', code: e.code })
    if (e instanceof ExperienceReadError || e instanceof FetchAllRowsError) return null
    throw e
  })
  const backLink = (
    <Button asChild variant="outline" className={TAP_MD}>
      {/* tap-ok: the Button around it is the 44 px tap target and the link fills it */}
      <Link href={EXPERIENCE_PATH}>Back to Experience</Link>
    </Button>
  )

  if (!d) {
    return (
      <div className={cn(WIDE_PAGE, 'py-6 space-y-6')}>
        <PageHeading title="Exits with no sub-reason" secondary={backLink} />
        <LoadFailedAlert what="the list of exits" />
      </div>
    )
  }

  return (
    <div className={cn(WIDE_PAGE, 'py-6 space-y-6')}>
      <PageHeading
        title="Exits with no sub-reason"
        caption={<>
          Exits from the last 12 months with no recorded sub-reason. Open the movement, pick the
          sub-reason the exit interview surfaced, and Save — it flows into the Experience
          page&rsquo;s &ldquo;Why they left&rdquo; analytics automatically.
        </>}
        secondary={backLink}
      />

      <ExitsTable rows={d.recordable} />

      {d.unlinked.length > 0 && (
        <Panel title={`No movement on file (${d.unlinked.length.toLocaleString('en-US')})`}>
          <p className="text-sm text-muted-foreground">
            These exits were closed by bulk imports or roster reloads without a filed movement —
            or their movement was later cancelled/withdrawn — so there is no live movement to
            record a sub-reason against. They are included in the CSV above for
            offline reference; every exit filed through the app going forward lands in the
            recordable list instead.
          </p>
        </Panel>
      )}
    </div>
  )
}
