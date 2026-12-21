// app/dashboard/admin/human-resources/experience/drain-calibration/page.tsx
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
import { loadDrainCalibrationData } from './data'
import { DrainCalibrationClient } from './DrainCalibrationClient'

export const metadata = { title: 'Experience — Drain Calibration' }


export const dynamic = 'force-dynamic'

export default async function DrainCalibrationPage() {
  const access = await requireAdminSection('human-resources')
  // setDrainOverride / clearDrainOverride need Human Resources edit; viewers see the thresholds read-only.
  const canEdit = canEditSection(access, 'human-resources')
  const admin = createAdminClient()
  const calib = await loadDrainCalibrationData(admin).catch((e: unknown) => {
    // Only a read error becomes the "Couldn't load" panel; anything else (a redirect, a bug) keeps propagating.
    if (e instanceof ExperienceReadError || e instanceof FetchAllRowsError) return null
    throw e
  })
  const backLink = (
    <Button asChild variant="outline" className={TAP_MD}>
      {/* tap-ok: the Button around it is the 44 px tap target and the link fills it */}
      <Link href="/dashboard/admin/human-resources/experience">Back to Experience</Link>
    </Button>
  )

  if (!calib) {
    return (
      <div className={cn(WIDE_PAGE, 'py-6 space-y-6')}>
        <PageHeading title="Drain-alert calibration" secondary={backLink} />
        <LoadFailedAlert what="the alert thresholds" />
      </div>
    )
  }

  return (
    <div className={cn(WIDE_PAGE, 'py-6 space-y-6')}>
      <PageHeading
        title="Drain-alert calibration"
        caption="The warning and serious levels for the experience-drain alert, where they come from, and a manual override when you need to set them yourself."
        secondary={backLink}
      />

      <DrainCalibrationClient
        resolved={calib.resolved}
        preview={calib.preview}
        trailing30dNet={calib.trailing30dNet}
        minOrganicMonths={calib.minOrganicMonths}
        canEdit={canEdit}
      />
    </div>
  )
}
