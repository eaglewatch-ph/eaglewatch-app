// app/dashboard/admin/human-resources/experience/page.tsx
import Link from 'next/link'
import { requireAdmin } from '@/lib/auth'
import { createAdminClient } from '@/lib/supabase/admin'
import { cn } from '@/lib/utils'
import { WIDE_PAGE } from '@/lib/ui/page-width'
import { isPermanentOutStatus } from '@/lib/employee-statuses'
import { loadExperienceData } from '@/lib/experience/load'
import { loadDrainThresholds } from '@/lib/experience/drain-thresholds'
import { newHireShare, cohortChartRows, type HireCohort } from '@/lib/experience/cohorts'
import { bandCounts, yearsBand } from '@/lib/experience/experience'
import { monthEndDate, sixMonthsBack, snapshotBandCounts, type SnapshotFact } from '@/lib/experience/snapshot'
import { firstKnownMonth, stockSparklines, type StockSeriesRow } from '@/lib/experience/stock-series'
import { BAND_LABELS, DAYS_PER_YEAR, exitReasonLabel, exitSubReasonLabel, isNeverStartedExit, milestoneAwardKey } from '@/lib/experience/constants'
import { stockKpis, atRiskYears } from '@/lib/experience/stats'
import { gainedRows, lostRows, flowKpis, trendSeries, trailing12Months } from '@/lib/experience/flow'
import { clipTrendOutliers, monthTick } from '@/lib/experience/trend-clip'
import { exitTimingSeries } from '@/lib/experience/exit-timing'
import { earlyAttrition, earlyAttritionSeries, earlyAttritionByReason } from '@/lib/experience/early-attrition'
import {
  buildReturnStarts, boomerangKpi, boomerangSeries, boomerangByReason, boomerangBySubReason, classifyReturn,
  resolveReturnedFilter, filterByReturned, RETURNED_FILTER_LABELS,
} from '@/lib/experience/boomerang'
import { leaderboard, milestones, lostByReason, lostBySubReason, biggestLosers } from '@/lib/experience/selectors'
import { experienceWindow } from '@/lib/experience/window'
import { resolveUnitFilter, resolveUnitIds } from '@/lib/experience/unit-filter'
import { resolveReasonFilter, filterByReason } from '@/lib/experience/reason-filter'
import { resolveSubReasonFilter, filterBySubReason } from '@/lib/experience/subreason-filter'
import { subReasonConcentration, UNASSIGNED_BUCKET, NO_CLIENT_BUCKET } from '@/lib/experience/subreason-concentration'
import { resolveTenureFilter, filterByTenure, TENURE_FILTER_LABELS } from '@/lib/experience/tenure-filter'
import type { ExperienceScope } from '@/lib/experience/types'
import { ExperienceFilterBar } from './ExperienceFilterBar'
import { ExperienceKpis } from './ExperienceKpis'
import { ExperienceCharts } from './ExperienceCharts'
import { ExperienceTables } from './ExperienceTables'
import { MilestoneCard } from './MilestoneCard'
import { getRequestTodayPHT } from '@/lib/datetime/request-now'
import { PageHeading } from '@/components/ui/page-heading'
import { LoadFailedAlert } from '@/components/ui/load-failed-alert'
import { ExperienceReadError, readFailed } from '@/lib/experience/read-error'
import { missingPanelsNotice } from '@/lib/experience/panel-notice'
import { PanelNotice } from './PanelNotice'

export const metadata = { title: 'Experience' }


export const dynamic = 'force-dynamic'

const EXPERIENCE_PATH = '/dashboard/admin/human-resources/experience'

/**
 * Self-link that preserves every current param except the two paginators (a new
 * filter must land on page 1), with one mutation applied. Server component: all
 * of these are plain links, no client state.
 */
function withParams(
  params: Record<string, string | undefined>,
  mutate: (sp: URLSearchParams) => void,
): string {
  const sp = new URLSearchParams()
  for (const [k, v] of Object.entries(params)) {
    if (v && k !== 'gained_page' && k !== 'lost_page') sp.set(k, v)
  }
  mutate(sp)
  const qs = sp.toString()
  return qs ? `${EXPERIENCE_PATH}?${qs}` : EXPERIENCE_PATH
}

/** Clears one Lost-table filter. The Gained rows do not change, so their page stays. */
function clearLostHref(params: Record<string, string | undefined>, key: 'reason' | 'subreason' | 'tenure' | 'returned'): string {
  return withParams(params, sp => {
    sp.delete(key)
    if (params.gained_page) sp.set('gained_page', params.gained_page)
  })
}

/** Toggle href for the "Compare to 6 months ago" pill. */
function buildCompareHref(params: Record<string, string | undefined>, on: boolean): string {
  return withParams(params, sp => { if (on) sp.set('compare', '6m'); else sp.delete('compare') })
}

export default async function ExperiencePage({
  searchParams,
}: {
  searchParams: Promise<{
    detachment?: string; client?: string; scope?: string; preset?: string; from?: string; to?: string
    gained_page?: string; lost_page?: string; group?: string; compare?: string; reason?: string
    tenure?: string; returned?: string; subreason?: string
  }>
}) {
  await requireAdmin()
  const admin = createAdminClient()
  const params = await searchParams

  const scope: ExperienceScope = params.scope === 'all' ? 'all' : 'ew'
  const groupBy: 'det' | 'client' = params.group === 'client' ? 'client' : 'det'
  // Lost-table-only drill-down from the "Lost by exit reason" chart. An
  // unrecognised value resolves to null (= no filter), never an empty table.
  const reasonFilter = resolveReasonFilter(params.reason)
  // Lost-table-only drill-down from the "Early exits" KPI tile. Same posture as
  // `?reason=` above — unrecognised resolves to null, never an empty table.
  const tenureFilter = resolveTenureFilter(params.tenure)
  // Lost-table-only drill-down from the "Boomerang rate" KPI tile. Same posture.
  const returnedFilter = resolveReturnedFilter(params.returned)
  // Lost-table-only drill-down from the "Why they left" sub-reason breakdown.
  // Same posture as `?reason=` — unrecognised resolves to null, never an
  // empty table.
  const subReasonFilter = resolveSubReasonFilter(params.subreason)

  // "6 months ago vs now" comparison (?compare=6m): reconstruct the roster as
  // it actually stood — including guards who have since left — via the
  // snapshot RPC. Neither `comparing` nor `thenDate` depend on the main data
  // load (`data.today` is just `todayPHT()` — see lib/experience/load.ts), so
  // the snapshot RPC is kicked off in parallel with it below (zero added
  // latency when comparing; zero cost when not).
  const comparing = params.compare === '6m'
  const thenDate = comparing ? sixMonthsBack(getRequestTodayPHT()) : null

  // Current-month award rows (for the MilestoneCard pending-count badge) need
  // `data.today` to compute `monthStart` below, but the query itself doesn't
  // depend on the rest of `loadExperienceData`'s output — except we can't know
  // `data.today` until that load resolves. `todayPHT()` (used for `thenDate`
  // above) is the same "today" `loadExperienceData` derives internally, so
  // reuse it here to kick the award-rows query off in parallel too rather than
  // waterfalling a second round-trip after `data` resolves.
  const monthStart = `${getRequestTodayPHT().slice(0, 7)}-01`

  // Row-1 (stock) sparklines: the whole roster reconstructed at each of the
  // trailing 12 month-ends, in ONE call. Kicked off in parallel with the main
  // load — which is why it takes the unit filter as raw IDS (resolveUnitIds
  // needs only the URL params) instead of the resolved detachment set that
  // would first require `data.detToClient`. `monthEndDate` puts the current,
  // in-progress month's point on TODAY, so the last point equals the live
  // headline number above it rather than a future month-end.
  const sparkMonths = trailing12Months(getRequestTodayPHT())
  const { clientFilter: sparkClient, detFilter: sparkDet } = resolveUnitIds(params)

  const [data, snapRes, awardRowsRes, drainThresholds, cohortsRes, undatedPriorRes, outsideCountRes, stockSeriesRes] = await Promise.all([
    // Only an experience read error becomes the "Couldn't load" panel; anything else (a redirect, a bug) keeps propagating.
    loadExperienceData(admin).catch((e: unknown) => {
      if (e instanceof ExperienceReadError) return null
      throw e
    }),
    comparing
      ? (admin as any).rpc('get_experience_snapshot', { p_as_of: thenDate })
      : Promise.resolve(null),
    (admin as any)
      .from('experience_milestone_awards')
      .select('employee_id, milestone_years, anniversary_date')
      .gte('anniversary_date', monthStart),
    loadDrainThresholds(),
    (admin as any).rpc('get_guard_hire_cohorts'),
    (admin as any).rpc('get_undated_prior_stint_counts'),
    (admin as any)
      .from('employee_prior_employment')
      .select('id', { count: 'exact', head: true }),
    (admin as any).rpc('get_experience_stock_series', {
      p_months: sparkMonths.map(m => monthEndDate(m, getRequestTodayPHT())),
      p_detachment_id: sparkDet,
      p_client_id: sparkClient,
    }),
  ])

  if (!data) {
    // A short read must not look like real figures (0 years, no milestones, "Unknown" names).
    return (
      <div className={cn(WIDE_PAGE, 'py-6 space-y-6')}>
        <PageHeading title="Experience" />
        <LoadFailedAlert what="the experience figures" />
      </div>
    )
  }

  const win = experienceWindow(data.today, { from: params.from, to: params.to, preset: params.preset })

  // Unit filter: client wins over detachment when both are present (stale
  // URL; the filter bar never produces that state — setting one clears the
  // other). Client scope = every detachment mapped to that client; "No
  // client" dets are excluded from any client filter. In client GROUPING
  // mode the detachment select is hidden, so a stale detachment param is
  // ignored rather than silently narrowing the page. Shared with the CSV/PDF
  // export routes via lib/experience/unit-filter.ts.
  const { clientFilter, detFilter, inUnit } = resolveUnitFilter(
    { client: params.client, detachment: params.detachment, group: params.group },
    data.detToClient,
  )
  const facts = data.facts.filter(f => inUnit(f.det))
  // `get_guard_experience_facts()` returns every guard, including terminal-status
  // (resigned/dismissed/backout/awol_permanent/deceased) ones. Stock/distribution/
  // leaderboard/milestone/at-risk metrics must reflect the ACTIVE workforce only —
  // `factsById` (used by gainedRows/lostRows below) stays unfiltered since the
  // "lost" side legitimately needs terminal guards' facts.
  const activeFacts = facts.filter(f => !isPermanentOutStatus(f.st))

  const name = (id: string) => data.guardMeta.get(id)?.name ?? 'Unknown'
  const code = (id: string) => data.guardMeta.get(id)?.code ?? null
  const det = (id: string | null) => (id ? data.detNames.get(id) ?? 'Unknown' : 'Unassigned')
  const clientResolver = groupBy === 'client'
    ? {
        resolve: (detId: string | null) => {
          const c = detId ? data.detToClient.get(detId) : undefined
          return c ? { id: c.id, label: c.name } : null
        },
      }
    : undefined

  // Gained/lost episodes, optionally detachment-scoped by the guard's current detachment.
  const gainedEps = data.gainedEpisodes.filter(e => inUnit(data.factsById.get(e.employee_id)?.det ?? null))
  const lostEpsAll = data.lostEpisodes.filter(e => inUnit(e.detachment_id ?? data.factsById.get(e.employee_id)?.det ?? null))

  // Window-scoped drill-down rows.
  const gained = gainedRows(gainedEps, data.factsById, win, scope, data.today, name, code, det)
  const lost = lostRows(lostEpsAll, data.factsById, win, scope, name, code, det)

  // 12-month trend uses the FULL trailing-12-month episode sets (ignores the short window).
  const gained12 = gainedRows(gainedEps, data.factsById, { start: '0001-01-01', end: data.today }, scope, data.today, name, code, det)
  const lost12 = lostRows(lostEpsAll, data.factsById, { start: '0001-01-01', end: data.today }, scope, name, code, det)

  // Computations.
  const stock = stockKpis(activeFacts, scope)
  const flow = flowKpis(gained, lost)
  // Compare mode bands the "now" side EW-only to match the snapshot (spec §7:
  // outside experience has no reliable as-of encoding; mixing scopes would
  // fabricate band shifts). Non-compare mode keeps the user's scope.
  const bands = bandCounts(activeFacts, comparing ? 'ew' : scope)

  // Consume the snapshot RPC kicked off in parallel with the main load above.
  // EW-scope only: outside experience has no reliable as-of encoding date.
  let thenBands: import('@/lib/experience/types').BandCount[] | null = null
  if (comparing) {
    const snapRaw = snapRes?.data
    if (readFailed(snapRes)) {
      console.error('[experience] snapshot RPC failed', snapRes?.error)
      thenBands = null // panel degrades to the plain distribution + a notice
    } else {
      let snap = (snapRaw ?? []) as SnapshotFact[]
      snap = snap.filter(s => inUnit(s.det))
      thenBands = snapshotBandCounts(snap)
    }
  }

  // Median marker: the band stock.medianYears falls into (categorical axis —
  // the line snaps to band-center; the label carries the precise value).
  const medianBand = stock.counted > 0
    ? yearsBand(stock.medianYears * DAYS_PER_YEAR, 'known')
    : null

  const trend = trendSeries(gained12, lost12, data.today)
  // KPI sparklines share the trend chart's clipped view. The May-2026 backfill
  // spike no longer reaches here (undated exits are dropped at the loader), but
  // clipping is generic and still guards a future real mass-exit month.
  const sparkRows = clipTrendOutliers(trend).rows
  // Plotted value = the clipped one (keeps the line drawable); `actual` = the
  // raw figure, which is what every readout states — the same "draw clipped,
  // report raw" split the big chart uses for its bars, and what keeps a hovered
  // month agreeing with the `?type=trend` CSV the same dialog offers.
  const trendSpark = {
    gained: sparkRows.map((r, i) => ({ month: r.month, value: r.gained, actual: trend[i].gained })),
    lost: sparkRows.map((r, i) => ({ month: r.month, value: r.lost, actual: trend[i].lost })),
    net: sparkRows.map((r, i) => ({ month: r.month, value: r.net, actual: trend[i].net })),
  }
  // Row-1 stock sparklines. Degrades to null (tiles keep their headline
  // numbers, lose their sparklines) rather than failing the page — same
  // posture as the snapshot/cohort/award reads.
  if (readFailed(stockSeriesRes)) console.error('[experience] stock-series RPC failed', stockSeriesRes?.error)
  const stockSeriesRows = (readFailed(stockSeriesRes) ? [] : (stockSeriesRes?.data ?? [])) as StockSeriesRow[]
  const stockSpark = stockSeriesRows.length > 0
    ? (() => {
        const s = stockSparklines(stockSeriesRows, sparkMonths)
        // "12 mo · from Apr '26" when the status ledger doesn't reach back
        // the full window; plain "12 mo" once it does (from ~Apr 2027) or if
        // the whole series is blank (the caption then renders on nothing —
        // Tile gates it on the geometry, not on the prop).
        const atRiskFrom = firstKnownMonth(s.atRiskYears)
        // Carries only the UNIT filter — the series is trailing-12-month by
        // construction, so the page's date window and the Lost-table drills
        // (?reason=/?tenure=/…) say nothing about it, and passing them would
        // imply a scoping the CSV doesn't have.
        const qs = new URLSearchParams({ type: 'stock-series' })
        if (sparkDet) qs.set('detachment', sparkDet)
        if (sparkClient) qs.set('client', sparkClient)
        if (params.group === 'client') qs.set('group', 'client')
        return {
          ...s,
          atRiskCaption: atRiskFrom ? `12 mo · from ${monthTick(atRiskFrom)}` : '12 mo',
          exportHref: `${EXPERIENCE_PATH}/export?${qs.toString()}`,
          // Under "Include outside" the headline years include prior-employer
          // service but the reconstruction can't: employee_prior_employment
          // has no as-of encoding, so the RPC (like get_experience_snapshot
          // before it) is Eagle-Watch-only. Say so on the affected tiles.
          scopeNote: scope === 'all'
            ? 'These months count Eagle Watch service only — outside experience has no as-of history to reconstruct from.'
            : null,
        }
      })()
    : null

  const exitTiming = exitTimingSeries(lost12, data.today)
  // Early attrition is deliberately trailing-12-month, NOT window-scoped: over
  // the default 30-day window the ratio swings on a handful of exits, and the
  // question ("are we losing people we only just hired?") is a slow one. Same
  // call the exit-timing chart makes for the same reason. The tile's sublabel
  // states the basis and its drill sets the matching window, so the Lost table
  // it lands on shows exactly the rows the tile counted.
  const early = earlyAttrition(lost12)
  // The sparkline drops the IN-PROGRESS month (always the last bucket of
  // trailing12Months). The tiles beside it plot volumes, where a part-month
  // point reads correctly as "less so far"; this one plots a RATE, which does
  // not degrade gracefully — on 2026-08-07 the month-to-date was 9 of 15 exits
  // = 60%, against 24–51% across the eleven complete months, and being the
  // series max it would have set the y-scale and squashed the real trend.
  // The headline number still includes the current month: 15 extra exits
  // barely move a 946-exit denominator.
  const earlySpark = earlyAttritionSeries(lost12, data.today).slice(0, -1).map(p => ({ month: p.month, value: p.pct }))
  const earlyByReason = earlyAttritionByReason(lost12)
  // Boomerang rate — trailing-12-month like early attrition, for the same
  // reason (a slow question the 30-day window can't answer). The return
  // lookup uses the UNFILTERED gained episodes on purpose: the unit filter
  // narrows whose EXITS count, but a leaver who resurfaces at any other site
  // is still a boomerang. No slice on the sparkline — its unmatured tail is
  // null by construction (boomerangSeries says why).
  const returnStarts = buildReturnStarts(data.gainedEpisodes, data.today)
  const boomerang = boomerangKpi(lost12, returnStarts, data.today)
  const boomerangSpark = boomerangSeries(lost12, returnStarts, data.today).map(p => ({ month: p.month, value: p.pct }))
  const boomByReason = boomerangByReason(lost12, returnStarts, data.today)
  // Sub-reason splits: captured exits only. The breakdown table is
  // window-scoped like its host "Lost by exit reason" panel; the boomerang
  // split is trailing-12 like its host "Who comes back" panel.
  const boomBySubReason = boomerangBySubReason(lost12, returnStarts, data.today)
  const reasons = lostByReason(lost)
  const subReasons = lostBySubReason(lost)
  const subReasonCaptured = subReasons.reduce((s, r) => s + r.count, 0)
  const board = leaderboard(activeFacts, scope, det, 3, clientResolver).slice(0, 8)
  const losers = biggestLosers(lost, clientResolver).slice(0, 8)
  const mile = milestones(activeFacts, data.today, name, code, det)
  const risk = atRiskYears(activeFacts, scope)

  // Honesty caption + retention chart + new-hire share (all live-derived; a
  // failed read degrades its own segment, never the page).
  if (readFailed(cohortsRes)) console.error('[experience] hire-cohorts RPC failed', cohortsRes?.error)
  const cohortRows = cohortChartRows(((cohortsRes?.data ?? []) as HireCohort[]), data.today, 12)
  if (readFailed(undatedPriorRes)) console.error('[experience] undated-prior counts failed', undatedPriorRes?.error)
  const undatedPrior = (undatedPriorRes?.data?.[0] ?? null) as { stints: number; guards: number } | null
  if (readFailed(outsideCountRes)) console.error('[experience] outside count failed', outsideCountRes?.error)
  const outsideCount = readFailed(outsideCountRes) ? null : outsideCountRes?.count ?? 0
  const hireShare = newHireShare(activeFacts, data.today)

  // Pending-count badge on the MilestoneCard's "Awards worklist" link: current-
  // month milestones with no award row yet (any status — prepared/awarded/
  // skipped all count as "actioned", only a wholly-absent row is pending).
  // Degrade to 0 on a read error rather than failing the whole page.
  // overdueAwards piggybacks on the same pending set — a pending row IS
  // overdue once its anniversary is before today (see
  // lib/experience/selectors.ts:isOverdueMilestone) — so this costs nothing
  // extra: no new query, just one more filter over `mile` already in memory.
  let pendingAwards = 0
  let overdueAwards = 0
  if (readFailed(awardRowsRes)) {
    console.error('[experience] award-rows read failed', awardRowsRes?.error)
  } else {
    const awardRows = (awardRowsRes?.data ?? []) as
      { employee_id: string; milestone_years: number; anniversary_date: string }[]
    const awardSet = new Set(awardRows.map(a => milestoneAwardKey(a.employee_id, a.milestone_years, a.anniversary_date)))
    const pendingMile = mile.filter(r => !awardSet.has(milestoneAwardKey(r.id, r.milestoneYears, r.anniversaryDate)))
    pendingAwards = pendingMile.length
    overdueAwards = pendingMile.filter(r => r.anniversaryDate < data.today).length
  }

  // Which secondary reads came back with an error: named in one notice under the heading (each panel still degrades on its own).
  const panelNotice = missingPanelsNotice({
    snapshot: readFailed(snapRes),
    awardRows: readFailed(awardRowsRes),
    cohorts: readFailed(cohortsRes),
    undatedPrior: readFailed(undatedPriorRes),
    outsideCount: readFailed(outsideCountRes),
    stockSeries: readFailed(stockSeriesRes),
  }, comparing)

  const mileQs = new URLSearchParams()
  if (detFilter) mileQs.set('detachment', detFilter)
  if (clientFilter) mileQs.set('client', clientFilter)
  mileQs.set('type', 'milestone')
  const milestoneExportHref = `/dashboard/admin/human-resources/experience/export?${mileQs.toString()}`

  // `tier=temp_inactive` is the closest real facet on the Employees list
  // (lib/employees/tiers.ts EMPLOYEE_III_TEMP_INACTIVE_STATUSES) — a superset
  // of this tile's at-risk statuses (leave/AWOL-unverified/suspended) that
  // additionally includes reserve/floating/quarantine/lockdown/no-transport.
  // The list has no narrower multi-status facet; a made-up `status_group`
  // param would silently no-op (the list only reads tier/status/det/code/q).
  const atRiskHref = '/dashboard/admin/human-resources/employees/list?tier=temp_inactive'

  // Unique clients (from the det->client map) for the filter bar's client
  // select — ~91 rows, sorted by name.
  const clientOptions = [...new Map([...data.detToClient.values()].map(c => [c.id, c])).values()]
    .sort((a, b) => a.name.localeCompare(b.name))
  const clientName = (id: string) => clientOptions.find(c => c.id === id)?.name ?? null

  // Leaderboard drill: clicking a row re-scopes the whole page to that unit.
  // LeaderRow/LoserRow.detachmentId holds the GROUP id (client id in client
  // mode, det id otherwise). '__no_client__' (client mode) and
  // '__unassigned__' (det mode) are synthetic buckets from the selectors —
  // not filterable units, no link.
  const drillHref = (unitId: string): string | null => {
    if (unitId === '__no_client__' || unitId === '__unassigned__') return null
    const sp = new URLSearchParams()
    for (const [k, v] of Object.entries(params)) {
      if (!v || ['detachment', 'client', 'gained_page', 'lost_page'].includes(k)) continue
      sp.set(k, v)
    }
    sp.set(groupBy === 'client' ? 'client' : 'detachment', unitId)
    return `/dashboard/admin/human-resources/experience?${sp.toString()}`
  }
  // Hrefs are keyed by the chart's category label; when two units share a
  // label the lookup can't distinguish them — omit those hrefs entirely
  // (no link beats a wrong-page link).
  const dropDuplicateLabels = (rows: { label: string; href: string }[]): Record<string, string> => {
    const seen = new Map<string, number>()
    for (const r of rows) seen.set(r.label, (seen.get(r.label) ?? 0) + 1)
    return Object.fromEntries(rows.filter(r => seen.get(r.label) === 1).map(r => [r.label, r.href]))
  }
  // Reason drill-down (`?reason=`): clicking a "Lost by exit reason" bar narrows
  // the Lost TABLE only. The KPIs, the reason chart itself and the biggest-losers
  // board all keep reading the unfiltered `lost` — narrowing those would collapse
  // the chart you just clicked to a single bar and make the KPIs disagree with it.
  const reasonHrefs = Object.fromEntries(
    reasons.map(r => [exitReasonLabel(r.reason), withParams(params, sp => sp.set('reason', r.reason))]),
  )
  const clearReasonHref = clearLostHref(params, 'reason')
  // Sub-reason drill: same composition posture as `?reason=` (preserves the
  // sibling filters; the chart note + table chips name every active one).
  // Keyed by the CANONICAL sub-reason value — the panel renders its own labels.
  const subReasonHrefs = Object.fromEntries(
    subReasons.map(r => [r.subReason, withParams(params, sp => sp.set('subreason', r.subReason))]),
  )
  const clearSubReasonHref = clearLostHref(params, 'subreason')
  const subReasonLabel = subReasonFilter ? exitSubReasonLabel(subReasonFilter) : null
  // Window-scoped like its host panel — carry only the params that shape the
  // table (scope/unit/window), not the Lost-table drills.
  const subReasonQs = new URLSearchParams({ type: 'subreason' })
  if (scope === 'all') subReasonQs.set('scope', 'all')
  if (detFilter) subReasonQs.set('detachment', detFilter)
  if (clientFilter) subReasonQs.set('client', clientFilter)
  if (groupBy === 'client') subReasonQs.set('group', 'client')
  if (params.preset) subReasonQs.set('preset', params.preset)
  if (params.from) subReasonQs.set('from', params.from)
  if (params.to) subReasonQs.set('to', params.to)
  const subReasonExportHref = `/dashboard/admin/human-resources/experience/export?${subReasonQs.toString()}`
  // Concentration lens: only meaningful under an active `?subreason=` drill
  // ("where does PAY concentrate?"). Unit links re-scope the whole page to
  // that detachment/client — same semantics as the leaderboard drill, so they
  // drop any existing unit params and KEEP the sub-reason focus. Synthetic
  // buckets (unassigned / no-client) aren't filterable units → no link.
  const subReasonFocusRows = subReasonFilter ? filterBySubReason(lost, subReasonFilter) : []
  const focusUnitHref = (kind: 'detachment' | 'client', id: string): string | null => {
    if (id === UNASSIGNED_BUCKET || id === NO_CLIENT_BUCKET) return null
    return withParams(params, sp => {
      sp.delete('detachment')
      sp.delete('client')
      sp.set(kind, id)
    })
  }
  const subReasonFocus = subReasonFilter && subReasonFocusRows.length > 0
    ? (() => {
        const c = subReasonConcentration(subReasonFocusRows, data.detToClient)
        return {
          label: exitSubReasonLabel(subReasonFilter),
          byDetachment: c.byDetachment.map(r => ({ ...r, href: focusUnitHref('detachment', r.id) })),
          byClient: c.byClient.map(r => ({ ...r, href: focusUnitHref('client', r.id) })),
        }
      })()
    : null

  // Early-exits drill: narrows the Lost table AND widens the page window to the
  // trailing 12 months the tile is computed over. Without the window change the
  // table would show a 30-day slice under a 12-month headline — the exact
  // "row count silently disagrees with the KPI" trap `?reason=` avoids by being
  // window-scoped on both sides. `from`+`to` beat any preset (window.ts), and
  // the loader never holds episodes older than this start, so it is the widest
  // honest window the page has.
  const trailing12Start = `${trailing12Months(data.today)[0]}-01`
  /** Drill into one tenure bucket over the trailing-12 window the tile reports.
   *  Drops any live `?returned=` too: both call sites (the Early-exits tile
   *  links and the by-reason bars) report populations computed WITHOUT the
   *  boomerang filter, so a leftover from that tile's drill would land them on
   *  a table smaller than the count they assert — the same stale-sibling-param
   *  trap the `sp.delete('reason')` in earlyLinks exists for. */
  const tenureHref = (bucket: 'lt90' | 'd90_180', extra?: (sp: URLSearchParams) => void) =>
    withParams(params, sp => {
      sp.set('tenure', bucket)
      sp.delete('preset')
      sp.delete('returned')
      // Both call sites report populations computed WITHOUT the sub-reason
      // filter too — same stale-sibling-param trap as `returned` above.
      sp.delete('subreason')
      sp.set('from', trailing12Start)
      sp.set('to', data.today)
      extra?.(sp)
    })
  // One link per NON-EMPTY bucket — a link to a table you already know is
  // empty is worse than no link.
  //
  // These CLEAR `?reason=`, unlike the by-reason bars below which set it. The
  // tile reports the aggregate across every reason, so a reason drill left over
  // from that panel would make its own links unable to reach the population it
  // counts: "Under 90 days →" would resolve to the URL you are already on, and
  // "90–180 days →" would land on an empty table directly beneath a tile
  // asserting "122 more at 90–180 days" (prod back-outs have midEarly = 0).
  const earlyLinks = [
    early.early > 0 ? { label: TENURE_FILTER_LABELS.lt90, href: tenureHref('lt90', sp => sp.delete('reason')) } : null,
    early.midEarly > 0 ? { label: TENURE_FILTER_LABELS.d90_180, href: tenureHref('d90_180', sp => sp.delete('reason')) } : null,
  ].filter((l): l is { label: string; href: string } => l !== null)
  const clearTenureHref = clearLostHref(params, 'tenure')
  const tenureLabel = tenureFilter ? TENURE_FILTER_LABELS[tenureFilter] : null

  // Boomerang drill: same trailing-12 window widening as the early-exits drill
  // above, and it clears the OTHER Lost-table drills (reason + tenure) for the
  // same reason earlyLinks clears `?reason=` — the tile counts the aggregate,
  // and an inherited filter would land its links on a table that can't reach
  // the population the tile reports. One link per non-empty population:
  // "yes" rows = returned + recentReturned (a confirmed return counts whatever
  // the exit's age); "no" rows = matured non-returners only.
  const returnedHref = (bucket: 'yes' | 'no') =>
    withParams(params, sp => {
      sp.set('returned', bucket)
      sp.delete('preset')
      sp.delete('reason')
      sp.delete('tenure')
      sp.delete('subreason')
      sp.set('from', trailing12Start)
      sp.set('to', data.today)
    })
  const boomerangLinks = [
    boomerang.returned + boomerang.recentReturned > 0
      ? { label: RETURNED_FILTER_LABELS.yes, href: returnedHref('yes') } : null,
    boomerang.matured - boomerang.returned > 0
      ? { label: RETURNED_FILTER_LABELS.no, href: returnedHref('no') } : null,
  ].filter((l): l is { label: string; href: string } => l !== null)
  const clearReturnedHref = clearLostHref(params, 'returned')
  const returnedLabel = returnedFilter ? RETURNED_FILTER_LABELS[returnedFilter] : null

  // "Who comes back" panel rows: a reason with an observed return links to
  // those guards (reason ∩ returned=yes over the trailing-12 window the panel
  // reports; tenure cleared — the panel is tenure-agnostic). Keyed by the
  // CANONICAL reason value (the panel renders its own labels).
  const boomReasonHrefs = Object.fromEntries(
    boomByReason
      .filter(r => r.returned + r.recentReturned > 0)
      .map(r => [r.reason, withParams(params, sp => {
        sp.set('reason', r.reason)
        sp.set('returned', 'yes')
        sp.delete('tenure')
        sp.delete('preset')
        // The panel's per-reason counts ignore any live sub-reason drill —
        // an inherited one would land under-count (stale-sibling trap).
        sp.delete('subreason')
        sp.set('from', trailing12Start)
        sp.set('to', data.today)
      })]),
  )
  // "Who comes back, by sub-reason" rows: sub-reason ∩ returned=yes over the
  // trailing-12 window — the sub-reason sibling of boomReasonHrefs, with the
  // mirrored stale-param deletes (`reason` here, `subreason` there).
  const boomSubReasonHrefs = Object.fromEntries(
    boomBySubReason
      .filter(r => r.returned + r.recentReturned > 0)
      .map(r => [r.subReason, withParams(params, sp => {
        sp.set('subreason', r.subReason)
        sp.set('returned', 'yes')
        sp.delete('tenure')
        sp.delete('preset')
        sp.delete('reason')
        sp.set('from', trailing12Start)
        sp.set('to', data.today)
      })]),
  )
  const boomSubReasonQs = new URLSearchParams({ type: 'boomerang-subreason' })
  if (scope === 'all') boomSubReasonQs.set('scope', 'all')
  if (detFilter) boomSubReasonQs.set('detachment', detFilter)
  if (clientFilter) boomSubReasonQs.set('client', clientFilter)
  if (groupBy === 'client') boomSubReasonQs.set('group', 'client')
  const boomSubReasonExportHref = `/dashboard/admin/human-resources/experience/export?${boomSubReasonQs.toString()}`
  // Same params that shape the by-reason series, mirroring earlyReasonQs.
  const boomReasonQs = new URLSearchParams({ type: 'boomerang-reason' })
  if (scope === 'all') boomReasonQs.set('scope', 'all')
  if (detFilter) boomReasonQs.set('detachment', detFilter)
  if (clientFilter) boomReasonQs.set('client', clientFilter)
  if (groupBy === 'client') boomReasonQs.set('group', 'client')
  const boomReasonExportHref = `/dashboard/admin/human-resources/experience/export?${boomReasonQs.toString()}`

  // "Early exits by reason" bars: land on the Lost table filtered to BOTH that
  // reason and the under-90-day bucket — the composition the two drills were
  // built to support. Keyed by the chart's category LABEL, like reasonHrefs.
  const earlyReasonHrefs = Object.fromEntries(
    earlyByReason
      .filter(r => r.early > 0)
      .map(r => [exitReasonLabel(r.reason), tenureHref('lt90', sp => sp.set('reason', r.reason))]),
  )
  // Same params that shape the by-reason series (window presets don't — it is
  // always the trailing 12 months), mirroring the exit-timing export below.
  const earlyReasonQs = new URLSearchParams({ type: 'early-reason' })
  if (scope === 'all') earlyReasonQs.set('scope', 'all')
  if (detFilter) earlyReasonQs.set('detachment', detFilter)
  if (clientFilter) earlyReasonQs.set('client', clientFilter)
  if (groupBy === 'client') earlyReasonQs.set('group', 'client')
  const earlyReasonExportHref = `/dashboard/admin/human-resources/experience/export?${earlyReasonQs.toString()}`
  // All four drills compose: reason ∩ subreason ∩ tenure ∩ returned. Each row
  // is then stamped with its boomerang verdict — the same classifier the KPI,
  // the filter and the CSV use — for the table's "Returned ≤6 mo" column.
  const lostForTable = filterByReturned(
    filterByTenure(filterBySubReason(filterByReason(lost, reasonFilter), subReasonFilter), tenureFilter),
    returnedFilter, returnStarts, data.today,
  ).map(r => ({
    ...r,
    // Back-outs carry no return verdict (null → the column renders "—"): a
    // back-out never started, so a later stint is a first hire, not a return.
    returnInfo: isNeverStartedExit(r.reason) ? null : classifyReturn(r, returnStarts, data.today),
  }))

  // Exit-timing CSV: only the params that actually shape the series (the window
  // presets don't — the chart is always the trailing 12 months).
  const exitTimingQs = new URLSearchParams({ type: 'exit-timing' })
  if (scope === 'all') exitTimingQs.set('scope', 'all')
  if (detFilter) exitTimingQs.set('detachment', detFilter)
  if (clientFilter) exitTimingQs.set('client', clientFilter)
  if (groupBy === 'client') exitTimingQs.set('group', 'client')
  const exitTimingExportHref = `/dashboard/admin/human-resources/experience/export?${exitTimingQs.toString()}`
  // Monthly trend CSV, offered in the Net change / Gained / Lost dialogs. Same
  // params as the exit-timing export beside it and for the same reason — only
  // what actually shapes the series; the chart is always the trailing 12 months.
  const trendQs = new URLSearchParams({ type: 'trend' })
  if (scope === 'all') trendQs.set('scope', 'all')
  if (detFilter) trendQs.set('detachment', detFilter)
  if (clientFilter) trendQs.set('client', clientFilter)
  if (groupBy === 'client') trendQs.set('group', 'client')
  const trendExportHref = `/dashboard/admin/human-resources/experience/export?${trendQs.toString()}`

  const boardHrefs = dropDuplicateLabels(
    board.flatMap(l => { const h = drillHref(l.detachmentId); return h ? [{ label: l.detachment, href: h }] : [] }),
  )
  const loserHrefs = dropDuplicateLabels(
    losers.flatMap(l => { const h = drillHref(l.detachmentId); return h ? [{ label: l.detachment, href: h }] : [] }),
  )

  return (
    <div className={cn(WIDE_PAGE, 'py-6 space-y-6')}>
      <div className="space-y-3">
        <PageHeading
          title="Experience"
          caption={<>
            How much guard experience we hold, gain, and lose — {win.label},{' '}
            {scope === 'all' ? 'including outside experience' : 'within Eagle Watch'}
            {clientFilter ? ` — ${clientName(clientFilter) ?? 'client'}` : detFilter ? ` — ${data.detNames.get(detFilter) ?? 'detachment'}` : ''}.
          </>}
        />
        {panelNotice && <PanelNotice text={panelNotice} />}
      </div>

      <ExperienceFilterBar
        detachmentOptions={data.detachmentOptions}
        currentDetachment={detFilter}
        currentScope={scope}
        currentPreset={params.from && params.to ? 'custom' : (params.preset ?? '30d')}
        currentFrom={params.from ?? null}
        currentTo={params.to ?? null}
        currentGroup={groupBy}
        currentClient={clientFilter}
        clientOptions={clientOptions}
      />

      <ExperienceKpis
        stock={stock} flow={flow} atRiskYears={risk} atRiskHref={atRiskHref} trendSpark={trendSpark}
        stockSpark={stockSpark}
        hireShare={hireShare} todayYear={data.today.slice(0, 4)}
        early={early} earlySpark={earlySpark} earlyLinks={earlyLinks}
        boomerang={boomerang} boomerangSpark={boomerangSpark} boomerangLinks={boomerangLinks}
        monthlyExitExportHref={exitTimingExportHref}
        trendExportHref={trendExportHref}
      />
      <div className="space-y-0.5">
        <p className="text-xs text-muted-foreground">
          {scope === 'all' ? 'Eagle Watch + encoded outside experience' : 'Eagle Watch service only'}
          {undatedPrior && undatedPrior.stints > 0 && (
            <>
              {' · '}
              {/* tap-ok: inline prose link mid-sentence — 44px would break the paragraph */}
              <Link href="/dashboard/admin/human-resources/experience/backfill" className="text-link hover:underline">
                {undatedPrior.stints.toLocaleString('en-US')} earlier {undatedPrior.stints === 1 ? 'stint' : 'stints'} on{' '}
                {undatedPrior.guards.toLocaleString('en-US')} reapplied {undatedPrior.guards === 1 ? 'guard' : 'guards'} not yet dated
              </Link>
            </>
          )}
          {outsideCount !== null && (
            outsideCount === 0
              ? ' · outside experience not yet encoded'
              : ` · ${outsideCount.toLocaleString('en-US')} outside-experience records encoded`
          )}
        </p>
        <p className="text-xs text-muted-foreground">
          Drain alert thresholds: warn {drainThresholds.thresholds.warn} / danger {drainThresholds.thresholds.danger} net-yrs per 30 days
          {drainThresholds.source === 'manual'
            ? ' · manual override'
            : drainThresholds.source === 'auto' && drainThresholds.calibratedAt
              ? ` · auto-calibrated ${drainThresholds.calibratedAt.slice(0, 10)}`
              : ' · default calibration (auto-recalibrates monthly once ≥6 organic months exist)'}
          {' · '}
          {/* tap-ok: inline prose link mid-sentence — 44px would break the paragraph */}
          <Link href="/dashboard/admin/human-resources/experience/drain-calibration" className="text-link hover:underline">
            View / adjust
          </Link>
        </p>
      </div>

      <ExperienceCharts
        bands={bands}
        thenBands={thenBands}
        thenDate={thenDate}
        comparing={comparing}
        medianLabel={medianBand && !(comparing && scope === 'all') ? { x: BAND_LABELS[medianBand], label: `Median ${stock.medianYears.toFixed(1)} yrs` } : null}
        compareToggleHref={buildCompareHref(params, !comparing)}
        trend={trend}
        exitTiming={exitTiming}
        undatedExitCount={data.undatedExitCount}
        reasons={reasons}
        leaderboard={board}
        losers={losers}
        groupBy={groupBy}
        boardHrefs={boardHrefs}
        loserHrefs={loserHrefs}
        detFilter={detFilter}
        cohortRows={cohortRows}
        unitFiltered={Boolean(detFilter || clientFilter)}
        reasonHrefs={reasonHrefs}
        reasonFilter={reasonFilter ? exitReasonLabel(reasonFilter) : null}
        clearReasonHref={clearReasonHref}
        tenureFilter={tenureLabel}
        clearTenureHref={clearTenureHref}
        returnedFilter={returnedLabel}
        clearReturnedHref={clearReturnedHref}
        subReasonFilter={subReasonLabel}
        clearSubReasonHref={clearSubReasonHref}
        subReasons={subReasons}
        subReasonNotCaptured={lost.length - subReasonCaptured}
        subReasonHrefs={subReasonHrefs}
        subReasonExportHref={subReasonExportHref}
        subReasonFocus={subReasonFocus}
        exitTimingExportHref={exitTimingExportHref}
        earlyByReason={earlyByReason}
        earlyReasonHrefs={earlyReasonHrefs}
        earlyReasonExportHref={earlyReasonExportHref}
        earlyBackouts={early.backouts}
        boomerangBackouts={boomerang.backouts}
        boomerangByReason={boomByReason}
        boomerangReasonHrefs={boomReasonHrefs}
        boomerangReasonExportHref={boomReasonExportHref}
        boomerangBySubReason={boomBySubReason}
        boomerangSubReasonHrefs={boomSubReasonHrefs}
        boomerangSubReasonExportHref={boomSubReasonExportHref}
      />

      <MilestoneCard
        rows={mile}
        monthLabel={data.today.slice(0, 7)}
        exportHref={milestoneExportHref}
        worklistHref="/dashboard/admin/human-resources/experience/awards"
        pendingCount={pendingAwards}
        overdueCount={overdueAwards}
      />

      <ExperienceTables
        gained={gained}
        lost={lostForTable}
        gainedPage={Math.max(1, Number(params.gained_page ?? '1') || 1)}
        lostPage={Math.max(1, Number(params.lost_page ?? '1') || 1)}
        lostReasonLabel={reasonFilter ? exitReasonLabel(reasonFilter) : null}
        clearReasonHref={clearReasonHref}
        lostTenureLabel={tenureLabel}
        clearTenureHref={clearTenureHref}
        lostReturnedLabel={returnedLabel}
        clearReturnedHref={clearReturnedHref}
        lostSubReasonLabel={subReasonLabel}
        clearSubReasonHref={clearSubReasonHref}
      />
    </div>
  )
}
