// app/dashboard/admin/deployment/accessibility/travel-export/route.ts
//
// CSV export for the Accessibility "Travel grades" tab. Route handlers do NOT
// run the segment's layout, so this re-applies the deployment-section view gate
// itself (mirrors overdue-export/route.ts).
//
// The TRAVEL_COLS array below IS the field allowlist — nothing outside it is
// ever serialized, regardless of what the loader row carries.

import { redirect } from 'next/navigation'
import { requireAdminSection } from '@/lib/admin-rbac/require'
import { toCsv, csvResponse, type CsvColumn } from '@/lib/csv'
import { todayPHT, formatTimestampDatePHT } from '@/lib/datetime/pht'
import { formatMinutes } from '@/lib/accessibility/travel-bands'
import { loadTravelRows, type TravelRow } from '@/lib/accessibility/travel-loader'
import { formatTenure, loadAtSiteSince } from '@/lib/accessibility/tenure'
import { createAdminClient } from '@/lib/supabase/admin'
import { employeeStatusText } from '@/lib/employees'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

const VERIFICATION_LABEL: Record<TravelRow['verification'], string> = {
  admin_verified: 'Admin-verified',
  flagged: 'Flagged',
  consistent: 'Consistent',
  computed_only: 'Computed only',
  unverifiable: "Can't verify",
}

const SECTION_LABEL: Record<TravelRow['status'], string> = {
  flagged: 'Flagged claims',
  graded: 'Graded',
  ungraded: 'Ungraded',
}

// atSiteSince/today are per-request (each export run has its own "as of"
// date and its own guard set), so the column list closes over them instead
// of living as a module-level constant.
function buildTravelCols(atSiteSince: Map<string, string | null>, today: string): CsvColumn<TravelRow>[] {
  return [
    { header: 'Guard name',        accessor: (r) => r.guardName ?? '' },
    { header: 'Guard code',        accessor: (r) => r.guardCode ?? '' },
    { header: 'Detachment',        accessor: (r) => r.detachmentName ?? '' },
    { header: 'City',              accessor: (r) => r.city ?? '' },
    { header: 'Home address',      accessor: (r) => r.guardAddress ?? '' },
    { header: 'Detachment address', accessor: (r) => r.detachmentAddress ?? '' },
    { header: 'Section',           accessor: (r) => SECTION_LABEL[r.status] },
    { header: 'Status',            accessor: (r) => r.empStatus ? employeeStatusText(r.empStatus) : '' },
    { header: 'Employed since',    accessor: (r) => r.startDate ?? '' },
    { header: 'Tenure',            accessor: (r) => formatTenure(r.startDate, today) ?? '' },
    { header: 'At site since',     accessor: (r) => atSiteSince.get(r.id) ?? '' },
    { header: 'Grade',             accessor: (r) => r.grade ?? '' },
    { header: 'Grade source',      accessor: (r) => r.gradeSource },
    { header: 'Claimed (raw)',     accessor: (r) => r.claimRaw ?? '' },
    { header: 'Claimed (minutes)', accessor: (r) => r.claimedMinutes ?? '' },
    { header: 'Claimed grade',     accessor: (r) => r.claimedGrade ?? '' },
    { header: 'Distance (km)',     accessor: (r) => r.km ?? '' },
    { header: 'Estimated (minutes)', accessor: (r) => r.computedMinutes ?? '' },
    { header: 'Estimated',         accessor: (r) => formatMinutes(r.computedMinutes) },
    { header: 'Computed grade',    accessor: (r) => r.computedGrade ?? '' },
    { header: 'Computed source',   accessor: (r) => r.computedSource ?? '' },
    { header: 'Verification',      accessor: (r) => VERIFICATION_LABEL[r.verification] },
    { header: 'Verification note', accessor: (r) => r.verificationDetail },
    { header: 'Home geocode',      accessor: (r) => r.homePrecision ?? '' },
    { header: 'Transport',         accessor: (r) => r.transportModes.join('; ') },
    { header: 'Last confirmed',    accessor: (r) => r.lastConfirmedAt ? formatTimestampDatePHT(r.lastConfirmedAt) : 'Never' },
  ]
}

export async function GET(request: Request) {
  const access = await requireAdminSection('deployment')
  // requireAdminSection also admits a profile with admin_classifications but no admin role; the service-role read below needs the admin tier.
  if (!access.isAdmin) redirect('/dashboard')

  const url = new URL(request.url)
  const { rows } = await loadTravelRows({
    q: url.searchParams.get('q') ?? undefined,
    grade: url.searchParams.get('grade') ?? undefined,
    detachment: url.searchParams.get('detachment') ?? undefined,
  })

  const atSiteSince = await loadAtSiteSince(
    createAdminClient(),
    rows.map((r) => ({ employeeId: r.id, detachmentId: r.detachmentId })),
  )
  const today = todayPHT()

  return csvResponse(`accessibility-travel-grades-${today}.csv`, toCsv(buildTravelCols(atSiteSince, today), rows))
}
