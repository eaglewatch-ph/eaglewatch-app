// app/dashboard/admin/human-resources/experience/net-change-totals/route.ts
import type { NextRequest } from 'next/server'
import { NextResponse } from 'next/server'
import { redirect } from 'next/navigation'
import { requireAdminSection } from '@/lib/admin-rbac/require'
import { createAdminClient } from '@/lib/supabase/admin'
import { loadExperienceData } from '@/lib/experience/load'
import { resolveUnitFilter } from '@/lib/experience/unit-filter'
import { trailing12Months } from '@/lib/experience/flow'
import { monthEndDate, priorMonthEndDate, type SnapshotFact } from '@/lib/experience/snapshot'
import { decomposeStockDelta, type StockMember } from '@/lib/experience/stock-decomposition'
import { daysToYears } from '@/lib/experience/experience'

export const dynamic = 'force-dynamic'
export const runtime = 'nodejs'

/**
 * "Total experience" reconstructed at each month-end, PLUS the three-way split
 * of how it moved from the month before — for the Net change and Total
 * experience expand dialogs (InteractiveSparkline.tsx). Fetched on demand when
 * one of those dialogs opens, NOT baked into the page load: each point calls
 * the same whole-roster `get_experience_snapshot` RPC the "Compare to 6 months
 * ago" toggle uses, and 13 of those is real DB work that most page views never
 * need.
 *
 * Thirteen, not twelve: the decomposition of the window's FIRST month needs the
 * month-end before it as a predecessor. The extra reading is one more call on
 * an already-parallel fan-out.
 *
 * The split (accrual / joined / left — see lib/experience/stock-decomposition.ts)
 * is computed here rather than in the browser because it needs the per-member
 * rows, and shipping ~23k of them to the client to sum three numbers per month
 * would be absurd; the client gets 12 small rows.
 *
 * Respects the page's current detachment/client filter (same resolveUnitFilter
 * the CSV export routes use). Does NOT support scope=all ("Include outside") —
 * the underlying RPC is EW-tenure only — so this is always the Eagle-Watch-only
 * total even when the page's scope toggle is set to "Include outside"; the
 * client names that caveat.
 */
export async function GET(req: NextRequest) {
  // Route handlers skip the HR layout's view gate — same explicit gate the
  // sibling CSV export route uses.
  const access = await requireAdminSection('human-resources')
  // requireAdminSection also admits a profile with admin_classifications but no admin role; the service-role read below needs the admin tier.
  if (!access.isAdmin) redirect('/dashboard')
  const admin = createAdminClient()
  const sp = req.nextUrl.searchParams

  const data = await loadExperienceData(admin)
  const { inUnit } = resolveUnitFilter(
    { client: sp.get('client'), detachment: sp.get('detachment'), group: sp.get('group') },
    data.detToClient,
  )

  const months = trailing12Months(data.today)
  // Index 0 is the predecessor reading; index i+1 is months[i].
  const asOfDates = [
    priorMonthEndDate(months[0], data.today),
    ...months.map(month => monthEndDate(month, data.today)),
  ]

  const rosters = await Promise.all(asOfDates.map(async (asOf) => {
    const { data: rows, error } = await (admin as any).rpc('get_experience_snapshot', { p_as_of: asOf })
    if (error) {
      console.error('[experience] net-change-totals snapshot RPC failed', asOf, error)
      return null
    }
    // Excludes unknown-tenure members — the same convention stockKpis() uses
    // for the live "Total experience" tile, so a hovered historical total and
    // today's headline number are comparable. Note this is also why a guard
    // whose tenure becomes known later reads as a "joiner" (documented on
    // decomposeStockDelta).
    return ((rows ?? []) as SnapshotFact[])
      .filter(f => !f.unk && inUnit(f.det))
      .map<StockMember>(f => ({ id: f.id, days: f.days }))
  }))

  const totals = months.map((month, i) => {
    const prev = rosters[i]
    const cur = rosters[i + 1]
    if (!cur) return { month, totalYears: null, delta: null }
    const totalYears = daysToYears(cur.reduce((sum, m) => sum + m.days, 0))
    // A failed predecessor reading costs this month its split but not its
    // total — the line still draws, only the breakdown goes quiet.
    const delta = prev ? decomposeStockDelta(prev, cur) : null
    return { month, totalYears, delta }
  })

  return NextResponse.json({ totals })
}
