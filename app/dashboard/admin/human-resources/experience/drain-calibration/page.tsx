// app/dashboard/admin/human-resources/experience/drain-calibration/page.tsx
import Link from 'next/link'
import { requireAdminSection } from '@/lib/admin-rbac/require'
import { canEditSection } from '@/lib/admin-rbac/access'
import { createAdminClient } from '@/lib/supabase/admin'
import { cn } from '@/lib/utils'
import { WIDE_PAGE } from '@/lib/ui/page-width'
import { TAP_MD } from '@/lib/ui/tap-target'
import { loadDrainCalibrationData } from './data'
import { DrainCalibrationClient } from './DrainCalibrationClient'

export const metadata = { title: 'Experience — Drain Calibration' }


export const dynamic = 'force-dynamic'

export default async function DrainCalibrationPage() {
  const access = await requireAdminSection('human-resources')
  // setDrainOverride / clearDrainOverride need Human Resources edit; viewers see the thresholds read-only.
  const canEdit = canEditSection(access, 'human-resources')
  const admin = createAdminClient()
  const calib = await loadDrainCalibrationData(admin)

  return (
    <div className={cn(WIDE_PAGE, 'py-6 space-y-6')}>
      <header className="space-y-1">
        <Link
          href="/dashboard/admin/human-resources/experience"
          className={cn('text-sm text-gray-500 hover:text-gray-700 inline-flex items-center', TAP_MD)}
        >
          ← Experience
        </Link>
        <h1 className="text-2xl font-bold">Drain-alert calibration</h1>
        <p className="text-sm text-gray-500">
          What the experience-drain warn/danger thresholds are, where they come from, and a manual override
          when you need to control them directly.
        </p>
      </header>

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
