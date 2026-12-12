// app/dashboard/admin/human-resources/experience/retention-worklist/export/route.ts
// CSV exports for the 90-day retention worklist. Same data path as the page
// (loadRetentionWorklist) so the download can never disagree with the screen.
import type { NextRequest } from 'next/server'
import { redirect } from 'next/navigation'
import { requireAdminSection } from '@/lib/admin-rbac/require'
import { createAdminClient } from '@/lib/supabase/admin'
import { toCsv, csvResponse } from '@/lib/csv'
import { loadRetentionWorklist } from '../data'
import {
  RETENTION_GUARD_CSV_COLUMNS, RETENTION_GUARD_EXPORT_FILENAME,
  RETENTION_SITE_CSV_COLUMNS, RETENTION_SITE_EXPORT_FILENAME,
} from '../export-columns'

export const dynamic = 'force-dynamic'
export const runtime = 'nodejs'

export async function GET(req: NextRequest) {
  // Route handlers don't run the HR layout's gate — apply it explicitly (same
  // note as the sibling export routes).
  const access = await requireAdminSection('human-resources')
  // requireAdminSection also admits a profile with admin_classifications but no admin role; the service-role read below needs the admin tier.
  if (!access.isAdmin) redirect('/dashboard')
  const admin = createAdminClient()
  const d = await loadRetentionWorklist(admin)
  const params = req.nextUrl.searchParams

  if (params.get('type') === 'sites') {
    return csvResponse(
      `${RETENTION_SITE_EXPORT_FILENAME}-${d.today}.csv`,
      toCsv(RETENTION_SITE_CSV_COLUMNS, d.sites),
    )
  }
  // Guard list: high-churn sites only by default (the worklist proper);
  // ?scope=all downloads the company-wide list the All-sites view shows.
  const rows = params.get('scope') === 'all' ? d.rows : d.rows.filter(r => r.highChurn)
  return csvResponse(
    `${RETENTION_GUARD_EXPORT_FILENAME}-${d.today}.csv`,
    toCsv(RETENTION_GUARD_CSV_COLUMNS, rows),
  )
}
