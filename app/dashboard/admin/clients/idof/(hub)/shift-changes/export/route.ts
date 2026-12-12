// app/dashboard/admin/clients/idof/(hub)/shift-changes/export/route.ts
//
// CSV of the Shift-time changes page, same filters as the page (from, to, client, by, q, review) but ALL matching rows
// (up to the page's 5,000-row scan cap, with a final note row when capped). READ axis (canViewSection), like
// [id]/posts/export/route.ts - it is a report, not a write.
import { NextRequest } from 'next/server'
import { requireAdmin } from '@/lib/auth'
import { getAdminAccess, canViewSection } from '@/lib/admin-rbac/access'
import { createClient } from '@/lib/supabase/server'
import { csvResponse } from '@/lib/csv'
import { todayPHT } from '@/lib/datetime/pht'
import { parseShiftFeedFilters } from '@/lib/shift-audit/shift-change-feed'
import { buildShiftChangesCsv } from '@/lib/shift-audit/shift-change-csv'
import { loadShiftChangeFeed } from '../load-shift-changes'

export const dynamic = 'force-dynamic'

export async function GET(req: NextRequest) {
  await requireAdmin()
  const access = await getAdminAccess()
  if (!canViewSection(access, 'clients')) return new Response('Forbidden', { status: 403 })

  const today = todayPHT()
  const filters = parseShiftFeedFilters(Object.fromEntries(req.nextUrl.searchParams), today)
  let feed
  try {
    feed = await loadShiftChangeFeed(await createClient(), filters)
  } catch (e) {
    console.error('[shift-changes] export failed', { error: e })
    return new Response('Export failed — try again.', { status: 500 })
  }
  return csvResponse(`shift-time-changes-${today}.csv`, buildShiftChangesCsv(feed.rows, feed.truncated))
}
