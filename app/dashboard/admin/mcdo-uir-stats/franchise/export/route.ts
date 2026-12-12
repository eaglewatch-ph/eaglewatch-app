// CSV of the admin Franchise tab (same filter as the tab). Admin tier with the reports-admin view; the SESSION client reads (the admin row arm of
// the policy), so this is the only admin-wide export path. No row logging.
import { NextRequest } from 'next/server'
import { requireAdmin } from '@/lib/auth'
import { canViewSection, getAdminAccess } from '@/lib/admin-rbac/access'
import { csvResponse } from '@/lib/csv'
import { getRequestTodayPHT } from '@/lib/datetime/request-now'
import { createClient } from '@/lib/supabase/server'
import { buildFranchiseCsv } from '@/lib/mcdo-form/franchise-csv'
import { loadFranchiseAll, parseFranchiseFilter, searchParamsRecord } from '@/lib/mcdo-form/franchise-load'

export const dynamic = 'force-dynamic'

export async function GET(req: NextRequest) {
  try {
    await requireAdmin()
  } catch {
    return new Response('Forbidden', { status: 403 })
  }
  const access = await getAdminAccess()
  if (!access || !access.isAdmin || !canViewSection(access, 'reports-admin')) return new Response('Forbidden', { status: 403 })
  const parsed = parseFranchiseFilter(searchParamsRecord(req.nextUrl.searchParams))
  if (!parsed.ok) return new Response('That filter is not valid.', { status: 400 })
  let rows
  try {
    rows = await loadFranchiseAll(await createClient(), parsed.filter)
  } catch (e) {
    console.error('[mcdo-franchise] export failed', { error: e })
    return new Response('Export failed — try again.', { status: 500 })
  }
  return csvResponse(`mcdo-franchise-${getRequestTodayPHT()}.csv`, buildFranchiseCsv(rows))
}
