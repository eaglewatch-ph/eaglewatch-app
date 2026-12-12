// app/dashboard/admin/human-resources/experience/export/route.ts
import type { NextRequest } from 'next/server'
import { redirect } from 'next/navigation'
import { requireAdminSection } from '@/lib/admin-rbac/require'
import { createAdminClient } from '@/lib/supabase/admin'
import { toCsv, csvResponse } from '@/lib/csv'
import { isPermanentOutStatus } from '@/lib/employee-statuses'
import { todayPHT } from '@/lib/datetime/pht'
import { isNeverStartedExit } from '@/lib/experience/constants'
import { loadExperienceData } from '@/lib/experience/load'
import { gainedRows, lostRows, trailing12Months } from '@/lib/experience/flow'
import { monthEndDate, priorMonthEndDate, type SnapshotFact } from '@/lib/experience/snapshot'
import { decomposeStockDelta, type StockDelta, type StockMember } from '@/lib/experience/stock-decomposition'
import { stockMonthlyRows, type StockSeriesRow } from '@/lib/experience/stock-series'
import { fetchAllRows } from '@/lib/dashboard/fetch-all-rows'
import { exitTimingSeries } from '@/lib/experience/exit-timing'
import { trendExportRows } from '@/lib/experience/trend-export'
import { earlyAttritionSeries, earlyAttritionByReason } from '@/lib/experience/early-attrition'
import {
  buildReturnStarts, boomerangSeries, boomerangByReason, boomerangBySubReason, classifyReturn,
  resolveReturnedFilter, filterByReturned,
} from '@/lib/experience/boomerang'
import { isOverdueMilestone, milestones, lostBySubReason } from '@/lib/experience/selectors'
import { experienceWindow } from '@/lib/experience/window'
import { resolveUnitFilter, resolveUnitIds } from '@/lib/experience/unit-filter'
import { resolveReasonFilter, filterByReason } from '@/lib/experience/reason-filter'
import { resolveSubReasonFilter, filterBySubReason } from '@/lib/experience/subreason-filter'
import { resolveTenureFilter, filterByTenure } from '@/lib/experience/tenure-filter'
import type { ExperienceScope, MilestoneAwardStatus } from '@/lib/experience/types'
import { loadAwardsWorklist } from '../awards/data'
import {
  GAINED_CSV_COLUMNS, LOST_CSV_COLUMNS, MILESTONE_CSV_COLUMNS, AWARDS_CSV_COLUMNS, EXIT_TIMING_CSV_COLUMNS,
  EARLY_REASON_CSV_COLUMNS, BOOMERANG_REASON_CSV_COLUMNS, SUBREASON_CSV_COLUMNS, BOOMERANG_SUBREASON_CSV_COLUMNS,
  GAINED_EXPORT_FILENAME, LOST_EXPORT_FILENAME, MILESTONE_EXPORT_FILENAME, AWARDS_EXPORT_FILENAME,
  EXIT_TIMING_EXPORT_FILENAME, EARLY_REASON_EXPORT_FILENAME, BOOMERANG_REASON_EXPORT_FILENAME,
  SUBREASON_EXPORT_FILENAME, BOOMERANG_SUBREASON_EXPORT_FILENAME,
  STOCK_SERIES_CSV_COLUMNS, STOCK_SERIES_EXPORT_FILENAME,
  TREND_CSV_COLUMNS, TREND_EXPORT_FILENAME,
  type LostRowWithReturn, type MonthlyExitProfileRow, type SubReasonCsvRow,
  type StockSeriesCsvRow,
} from '../export-columns'

export const dynamic = 'force-dynamic'
export const runtime = 'nodejs'

export async function GET(req: NextRequest) {
  // The page subtree is gated by requireAdminSection('human-resources') in the
  // HR layout.tsx — route handlers don't run layouts, so this route needs the
  // same gate explicitly (plain requireAdmin would let an HR-restricted admin
  // download the CSV).
  const access = await requireAdminSection('human-resources')
  // requireAdminSection also admits a profile with admin_classifications but no admin role; the service-role read below needs the admin tier.
  if (!access.isAdmin) redirect('/dashboard')
  const admin = createAdminClient()
  const sp = req.nextUrl.searchParams
  const typeParam = sp.get('type')
  const type = typeParam === 'lost' ? 'lost'
    : typeParam === 'milestone' ? 'milestone'
    : typeParam === 'awards' ? 'awards'
    : typeParam === 'exit-timing' ? 'exit-timing'
    : typeParam === 'early-reason' ? 'early-reason'
    : typeParam === 'boomerang-reason' ? 'boomerang-reason'
    : typeParam === 'subreason' ? 'subreason'
    : typeParam === 'boomerang-subreason' ? 'boomerang-subreason'
    : typeParam === 'stock-series' ? 'stock-series'
    : typeParam === 'trend' ? 'trend'
    : 'gained'

  // Like `awards` below, this branches BEFORE loadExperienceData: the whole
  // series is reconstructed inside the RPC, so this route's episode + fact
  // load would be pure waste here. Rows come out of the SAME stockSparklines
  // helper the page renders from, so the CSV and the sparklines can never
  // disagree — including on which cells are blank (see its header).
  //
  // The LEVELS come from that one RPC. The month-over-month SPLIT
  // (accrual/joined/left) cannot: it needs the per-member rows the aggregate
  // has already collapsed, so it fans out `get_experience_snapshot` over the
  // same 13 as-of dates net-change-totals/route.ts uses — the SAME reader and
  // the SAME decomposeStockDelta, so a downloaded row and the on-screen expand
  // dialog can never disagree about a month. All 14 reads fire together; the
  // unit filter is applied to the member rows afterwards, in JS, so resolving
  // a client to its detachments never waterfalls in front of them.
  if (type === 'stock-series') {
    const today = todayPHT()
    const months = trailing12Months(today)
    const { clientFilter: unitClient, detFilter: unitDet } = resolveUnitIds({
      client: sp.get('client'), detachment: sp.get('detachment'), group: sp.get('group'),
    })
    // Index 0 is the predecessor reading; index i+1 is months[i]. Thirteen, not
    // twelve: the window's first month needs the month-end before it to have a
    // movement at all.
    const asOfDates = [
      priorMonthEndDate(months[0], today),
      ...months.map(m => monthEndDate(m, today)),
    ]
    const [seriesRes, scopeDetIds, rosters] = await Promise.all([
      (admin as any).rpc('get_experience_stock_series', {
        p_months: months.map(m => monthEndDate(m, today)),
        p_detachment_id: unitDet,
        p_client_id: unitClient,
      }),
      // Mirrors the RPC's own `scope` CTE (and unit-filter.ts's inUnit): a
      // client filter is a detachment SET, and a member with no detachment
      // satisfies neither filter. Only fetched when a client is actually
      // selected.
      unitClient
        ? fetchAllRows<{ id: string }>(() => admin.from('detachments').select('id').eq('client_id', unitClient))
            .then(ds => new Set(ds.map(d => d.id)))
        : Promise.resolve(null),
      Promise.all(asOfDates.map(async (asOf) => {
        const { data: rows, error } = await (admin as any).rpc('get_experience_snapshot', { p_as_of: asOf })
        if (error) {
          // A failed reading costs the months on either side of it their split,
          // not their levels — the same degradation net-change-totals applies.
          console.error('[experience] stock-series export snapshot RPC failed', asOf, error)
          return null
        }
        return (rows ?? []) as SnapshotFact[]
      })),
    ])
    const { data: seriesRows, error } = seriesRes
    if (error) {
      console.error('[experience] stock-series export RPC failed', error)
      throw new Error('Could not build the monthly stock series')
    }
    const inUnit = (detId: string | null): boolean => {
      if (unitClient) return detId != null && (scopeDetIds?.has(detId) ?? false)
      if (unitDet) return detId === unitDet
      return true
    }
    // Excludes unknown-tenure members, the convention every "Total experience"
    // readout uses — which is also why a guard whose tenure merely becomes
    // known reads as a joiner (documented on decomposeStockDelta).
    const members = rosters.map(facts => facts == null ? null
      : facts.filter(f => !f.unk && inUnit(f.det)).map<StockMember>(f => ({ id: f.id, days: f.days })))
    const deltas = new Map<string, StockDelta | null>(months.map((month, i) => {
      const prev = members[i]
      const cur = members[i + 1]
      return [month, prev && cur ? decomposeStockDelta(prev, cur) : null]
    }))
    const rows = (seriesRows ?? []) as StockSeriesRow[]
    const csvRows: StockSeriesCsvRow[] = stockMonthlyRows(rows, months, today, deltas)
    return csvResponse(`${STOCK_SERIES_EXPORT_FILENAME}-${today}.csv`, toCsv(STOCK_SERIES_CSV_COLUMNS, csvRows))
  }

  // Awards branches off BEFORE the loadExperienceData() call below — it does
  // its own (single) load via loadAwardsWorklist, which wraps
  // loadExperienceData internally. Branching after that call would run the
  // heavy load twice per request.
  if (type === 'awards') {
    const wl = await loadAwardsWorklist(admin)
    const statusParam = sp.get('status')
    const statusFilter: MilestoneAwardStatus | 'all' =
      statusParam === 'pending' || statusParam === 'prepared' || statusParam === 'awarded' || statusParam === 'skipped'
        ? statusParam
        : 'all'
    const monthParam = sp.get('month')
    const monthFilter = monthParam && monthParam !== 'all' ? monthParam : null
    const tierParam = sp.get('tier')
    const tierFilter = tierParam && tierParam !== 'all' ? Number(tierParam) : null
    // Mirrors the client's on-screen search box (name/code/detachment,
    // case-insensitive substring) — otherwise the CSV silently ignores
    // whatever the admin had filtered down to on screen.
    const qParam = sp.get('q')
    const qFilter = qParam && qParam.trim() !== '' ? qParam.trim().toLowerCase() : null
    // Mirrors the client's "Overdue only" toggle — same reasoning as the
    // search mirror above: the CSV must reflect whatever the admin had
    // filtered down to on screen, not the unfiltered set.
    const overdueOnly = sp.get('overdue') === '1'
    // Mirrors the client's Roster facet (All / On roster / Exited) — same
    // reasoning as the search + overdue mirrors above.
    const rosterParam = sp.get('roster')
    const rosterFilter = rosterParam === 'exited' || rosterParam === 'active' ? rosterParam : null

    const rows = wl.rows.filter(r => {
      if (statusFilter !== 'all' && r.status !== statusFilter) return false
      if (monthFilter && r.monthKey !== monthFilter) return false
      if (tierFilter != null && r.milestoneYears !== tierFilter) return false
      if (qFilter) {
        const hay = `${r.name} ${r.code ?? ''} ${r.detachment}`.toLowerCase()
        if (!hay.includes(qFilter)) return false
      }
      if (overdueOnly && !isOverdueMilestone(r, wl.today)) return false
      if (rosterFilter === 'exited' && !r.exited) return false
      if (rosterFilter === 'active' && r.exited) return false
      return true
    })
    return csvResponse(`${AWARDS_EXPORT_FILENAME}-${wl.today}.csv`, toCsv(AWARDS_CSV_COLUMNS, rows))
  }

  const scope: ExperienceScope = sp.get('scope') === 'all' ? 'all' : 'ew'

  const data = await loadExperienceData(admin)
  const win = experienceWindow(data.today, { from: sp.get('from'), to: sp.get('to'), preset: sp.get('preset') })
  const { clientFilter, detFilter, inUnit } = resolveUnitFilter(
    { client: sp.get('client'), detachment: sp.get('detachment'), group: sp.get('group') },
    data.detToClient,
  )

  const name = (id: string) => data.guardMeta.get(id)?.name ?? 'Unknown'
  const code = (id: string) => data.guardMeta.get(id)?.code ?? null
  const det = (id: string | null) => (id ? data.detNames.get(id) ?? 'Unknown' : 'Unassigned')

  const stamp = data.today
  if (type === 'milestone') {
    // Milestones are current-calendar-month, not window-scoped — filter facts by
    // detachment and, like the page, restrict to the active workforce (facts
    // include terminal-status guards, which are never milestone-eligible).
    const facts = data.facts.filter(f => inUnit(f.det))
    const activeFacts = facts.filter(f => !isPermanentOutStatus(f.st))
    const rows = milestones(activeFacts, data.today, name, code, det)
    return csvResponse(`${MILESTONE_EXPORT_FILENAME}-${stamp}.csv`, toCsv(MILESTONE_CSV_COLUMNS, rows))
  }
  if (type === 'subreason') {
    // Window-scoped like its host "Lost by exit reason" panel (unlike the
    // trailing-12 by-reason exports below) — the breakdown table narrates the
    // same window the Lost KPI reports. Captured exits only, plus one
    // synthetic coverage row so the CSV reconciles with the on-screen count.
    const eps = data.lostEpisodes.filter(e => inUnit(e.detachment_id ?? data.factsById.get(e.employee_id)?.det ?? null))
    const lost = lostRows(eps, data.factsById, win, scope, name, code, det)
    const bySub = lostBySubReason(lost)
    const captured = bySub.reduce((s, r) => s + r.count, 0)
    const rows: SubReasonCsvRow[] = [...bySub]
    if (lost.length - captured > 0) {
      rows.push({ subReason: '', years: 0, count: lost.length - captured, isCoverageRow: true })
    }
    return csvResponse(`${SUBREASON_EXPORT_FILENAME}-${stamp}.csv`, toCsv(SUBREASON_CSV_COLUMNS, rows))
  }
  if (type === 'exit-timing' || type === 'early-reason' || type === 'boomerang-reason' || type === 'boomerang-subreason') {
    // Deliberately NOT window-scoped: these series are always the trailing 12
    // months (page.tsx builds `lost12` the same way), so a 30-day window would
    // export 11 empty months. Unit filter + scope still apply, matching what
    // the on-screen charts show.
    const eps = data.lostEpisodes.filter(e => inUnit(e.detachment_id ?? data.factsById.get(e.employee_id)?.det ?? null))
    const lost12 = lostRows(eps, data.factsById, { start: '0001-01-01', end: data.today }, scope, name, code, det)
    if (type === 'early-reason') {
      return csvResponse(
        `${EARLY_REASON_EXPORT_FILENAME}-${stamp}.csv`,
        toCsv(EARLY_REASON_CSV_COLUMNS, earlyAttritionByReason(lost12)),
      )
    }
    if (type === 'boomerang-reason') {
      const returnStarts = buildReturnStarts(data.gainedEpisodes, data.today)
      return csvResponse(
        `${BOOMERANG_REASON_EXPORT_FILENAME}-${stamp}.csv`,
        toCsv(BOOMERANG_REASON_CSV_COLUMNS, boomerangByReason(lost12, returnStarts, data.today)),
      )
    }
    if (type === 'boomerang-subreason') {
      const returnStarts = buildReturnStarts(data.gainedEpisodes, data.today)
      return csvResponse(
        `${BOOMERANG_SUBREASON_EXPORT_FILENAME}-${stamp}.csv`,
        toCsv(BOOMERANG_SUBREASON_CSV_COLUMNS, boomerangBySubReason(lost12, returnStarts, data.today)),
      )
    }
    // Zip the three monthly series into one table. All bucket over
    // trailing12Months(today), so they are the same length in the same order —
    // but keyed by `month` rather than by index so a future divergence fails
    // loudly at the lookup instead of silently pairing the wrong months.
    // The return lookup is deliberately UNFILTERED by unit — a leaver who
    // resurfaces at any other site is still a boomerang (page.tsx, same call).
    const early = new Map(earlyAttritionSeries(lost12, data.today).map(p => [p.month, p]))
    const returnStarts = buildReturnStarts(data.gainedEpisodes, data.today)
    const boom = new Map(boomerangSeries(lost12, returnStarts, data.today).map(p => [p.month, p]))
    const rows: MonthlyExitProfileRow[] = exitTimingSeries(lost12, data.today).map(t => {
      const e = early.get(t.month)
      const b = boom.get(t.month)
      return {
        ...t,
        early: e?.early ?? 0,
        midEarly: e?.midEarly ?? 0,
        dated: e?.dated ?? 0,
        earlyPct: e?.pct ?? null,
        maturedExits: b?.matured ?? 0,
        returned: b?.returned ?? 0,
        recentReturned: b?.recentReturned ?? 0,
        boomerangPct: b?.pct ?? null,
      }
    })
    return csvResponse(`${EXIT_TIMING_EXPORT_FILENAME}-${stamp}.csv`, toCsv(EXIT_TIMING_CSV_COLUMNS, rows))
  }
  if (type === 'trend') {
    // Deliberately NOT window-scoped, like the exit-timing family above: the
    // Gained-vs-Lost chart and the three tiles' sparklines are always the
    // trailing 12 months, so a 30-day window would export 11 empty rows.
    // Both sides are needed here (the other branches only load one).
    const gEps = data.gainedEpisodes.filter(e => inUnit(data.factsById.get(e.employee_id)?.det ?? null))
    const lEps = data.lostEpisodes.filter(e => inUnit(e.detachment_id ?? data.factsById.get(e.employee_id)?.det ?? null))
    const all = { start: '0001-01-01', end: data.today }
    return csvResponse(
      `${TREND_EXPORT_FILENAME}-${stamp}.csv`,
      toCsv(TREND_CSV_COLUMNS, trendExportRows(
        gainedRows(gEps, data.factsById, all, scope, data.today, name, code, det),
        lostRows(lEps, data.factsById, all, scope, name, code, det),
        data.today,
      )),
    )
  }
  if (type === 'lost') {
    const eps = data.lostEpisodes.filter(e => inUnit(e.detachment_id ?? data.factsById.get(e.employee_id)?.det ?? null))
    // Mirrors the page's `?reason=`, `?subreason=`, `?tenure=` and
    // `?returned=` drill-downs (which compose) so the CSV matches the rows the
    // admin was looking at when they clicked Export. Same order as page.tsx:
    // reason, subreason, tenure, returned. Return lookup unfiltered by unit,
    // like the page's.
    const returnStarts = buildReturnStarts(data.gainedEpisodes, data.today)
    const rows = filterByReturned(
      filterByTenure(
        filterBySubReason(
          filterByReason(
            lostRows(eps, data.factsById, win, scope, name, code, det),
            resolveReasonFilter(sp.get('reason')),
          ),
          resolveSubReasonFilter(sp.get('subreason')),
        ),
        resolveTenureFilter(sp.get('tenure')),
      ),
      resolveReturnedFilter(sp.get('returned')), returnStarts, data.today,
    )
    // Stamp each row's boomerang verdict with the same classifier the page
    // KPI and the filter above use — the CSV cell can't drift from either.
    // Back-outs get null (empty cells), mirroring the page's Lost table.
    const csvRows: LostRowWithReturn[] = rows.map(r => ({
      ...r,
      returnInfo: isNeverStartedExit(r.reason) ? null : classifyReturn(r, returnStarts, data.today),
    }))
    return csvResponse(`${LOST_EXPORT_FILENAME}-${stamp}.csv`, toCsv(LOST_CSV_COLUMNS, csvRows))
  }
  const eps = data.gainedEpisodes.filter(e => inUnit(data.factsById.get(e.employee_id)?.det ?? null))
  const rows = gainedRows(eps, data.factsById, win, scope, data.today, name, code, det)
  return csvResponse(`${GAINED_EXPORT_FILENAME}-${stamp}.csv`, toCsv(GAINED_CSV_COLUMNS, rows))
}
