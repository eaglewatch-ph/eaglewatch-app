// app/dashboard/admin/human-resources/experience/awol-90d/export/route.ts
// CSV exports for the 90-day AWOL deep-dive. Same data path as the page
// (loadAwol90) so the download can never disagree with the screen.
import type { NextRequest } from 'next/server'
import { redirect } from 'next/navigation'
import { requireAdminSection } from '@/lib/admin-rbac/require'
import { createAdminClient } from '@/lib/supabase/admin'
import { toCsv, csvResponse } from '@/lib/csv'
import { loadAwol90 } from '../data'
import {
  AWOL90_BY_CLIENT_CSV_COLUMNS, AWOL90_BY_CLIENT_EXPORT_FILENAME,
  AWOL90_BY_DET_CSV_COLUMNS, AWOL90_BY_DET_EXPORT_FILENAME,
  AWOL90_COHORT_CSV_COLUMNS, AWOL90_COHORT_EXPORT_FILENAME,
  AWOL90_GUARD_CSV_COLUMNS, AWOL90_GUARD_EXPORT_FILENAME,
} from '../export-columns'

export const dynamic = 'force-dynamic'
export const runtime = 'nodejs'

export async function GET(req: NextRequest) {
  // Route handlers don't run the HR layout's gate — apply it explicitly (same
  // note as the parent export route).
  const access = await requireAdminSection('human-resources')
  // requireAdminSection also admits a profile with admin_classifications but no admin role; the service-role read below needs the admin tier.
  if (!access.isAdmin) redirect('/dashboard')
  const admin = createAdminClient()
  const d = await loadAwol90(admin)
  const type = req.nextUrl.searchParams.get('type')

  if (type === 'by-detachment') {
    return csvResponse(
      `${AWOL90_BY_DET_EXPORT_FILENAME}-${d.today}.csv`,
      toCsv(AWOL90_BY_DET_CSV_COLUMNS, d.byDetachment.rows),
    )
  }
  if (type === 'by-client') {
    return csvResponse(
      `${AWOL90_BY_CLIENT_EXPORT_FILENAME}-${d.today}.csv`,
      toCsv(AWOL90_BY_CLIENT_CSV_COLUMNS, d.byClient.rows),
    )
  }
  if (type === 'cohorts') {
    return csvResponse(
      `${AWOL90_COHORT_EXPORT_FILENAME}-${d.today}.csv`,
      toCsv(AWOL90_COHORT_CSV_COLUMNS, d.cohorts),
    )
  }
  return csvResponse(
    `${AWOL90_GUARD_EXPORT_FILENAME}-${d.today}.csv`,
    toCsv(AWOL90_GUARD_CSV_COLUMNS, d.guards),
  )
}
