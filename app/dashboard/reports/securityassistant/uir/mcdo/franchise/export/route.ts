// CSV of the SA Franchise list (same filter as the page). Same rules as the page: the SESSION client is the only scope, and an admin-tier caller
// never reads here (one who can view reports-admin is redirected to the admin export with the same query before any read; any other is 403).
import { NextRequest, NextResponse } from 'next/server'
import { requireSaOrAdmin } from '@/lib/auth'
import { canViewSection, getAdminAccess } from '@/lib/admin-rbac/access'
import { requireSectionView } from '@/lib/admin-rbac/require'
import { csvResponse } from '@/lib/csv'
import { getRequestTodayPHT } from '@/lib/datetime/request-now'
import { createClient } from '@/lib/supabase/server'
import { buildFranchiseCsv } from '@/lib/mcdo-form/franchise-csv'
import { loadFranchiseAll, parseFranchiseFilter, searchParamsRecord } from '@/lib/mcdo-form/franchise-load'
import { MCDO_ADMIN_PATHS } from '@/lib/mcdo-form/routes'

export const dynamic = 'force-dynamic'

export async function GET(req: NextRequest) {
  let access
  try {
    access = await requireSaOrAdmin()
  } catch {
    return new Response('Forbidden', { status: 403 })
  }
  const view = await requireSectionView('reports-sa')
  if (!view.ok) return new Response('Forbidden', { status: 403 })
  if (access.isAdmin) {
    const adminAccess = await getAdminAccess()
    if (adminAccess && canViewSection(adminAccess, 'reports-admin')) {
      return NextResponse.redirect(new URL(`${MCDO_ADMIN_PATHS.franchise}/export${req.nextUrl.search}`, req.url))
    }
    return new Response('Forbidden', { status: 403 })
  }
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
