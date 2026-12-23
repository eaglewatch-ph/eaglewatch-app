import { Suspense } from 'react'
import Link from 'next/link'
import { notFound } from 'next/navigation'
import { BackLink } from '@/components/nav/BackLink'
import { createClient } from '@/lib/supabase/server'
import { requireSaOrAdminPage } from '@/lib/auth'
import { getAdminAccess, canViewSection } from '@/lib/admin-rbac/access'
import { fetchAllRows } from '@/lib/dashboard/fetch-all-rows'
import { PhtDate } from '@/components/datetime/PhtDate'
import ExportCsvButton from '@/components/admin/queue-page/ExportCsvButton'
import { noUirWindow, type NoUirDayRow } from '@/lib/uir/queue-filters'
import { UIR_SECTIONS, type UirSectionDef, type UirSectionKey } from '@/lib/uir/sections'
import { loadSectionUirRequirement, resolveShortfallScope, parseHistoryMonth, shiftHistoryMonth, guardMonthCells } from '@/lib/uir/shortfall-scope'
import { coveredReadGroups, mergeShortfallByDay } from '@/lib/uir/coverage-scope'
import { shortfallRpcClient } from '@/lib/uir/shortfall-reader'
import MissedDaysMonthGrid from '@/components/uir/MissedDaysMonthGrid'
import { getRequestNow, getRequestTodayPHT } from '@/lib/datetime/request-now'
import { addDaysPHT, monthBoundsPHT, phtNowLocal } from '@/lib/datetime/pht'
import { DUTY_DAY_RULE_TEXT } from '@/lib/uir/duty-day-note'
import { Card, CardContent } from '@/components/ui/card'
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table'
import ReportStatusBadge from '@/components/reports/ReportStatusBadge'
import { cn } from '@/lib/utils'
import { WIDE_PAGE } from '@/lib/ui/page-width'
import { TAP_MD, TAP_SELECT_MD } from '@/lib/ui/tap-target'
import { BreadcrumbName } from '@/components/nav/breadcrumbs/BreadcrumbContext'
import { requireSectionViewPage } from '@/lib/admin-rbac/require'
import { GuardCoachingSection } from './GuardCoachingSection'
import { UUID_RE } from '@/lib/uuid'
import {
  HISTORY_LEAN_SELECT, HISTORY_PAGE_SIZE, HISTORY_ROW_SELECT, compareHistoryNewest, filterHistoryQuery, historyBaseQuery, historyHref,
  historyMonthOf, isFiledLateRow, leanMatches, loadDutyMoved, parseHistoryFilters, parseHistoryPage, resolveHistoryViewer, statusHistoryQuery,
  type HistoryLeanRow, type HistoryRow, type HistoryStatus,
} from './history-query'
import FiledLateChip from '@/components/uir/FiledLateChip'

export const metadata = { title: 'Guard UIR History' }


export const revalidate = 30

const MONTH_NAMES = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December']
const monthName = (month: string) => `${MONTH_NAMES[Number(month.slice(5, 7)) - 1]} ${month.slice(0, 4)}`
const LIST_FAILED_TEXT = "Couldn't load this guard's UIRs. Try again."
const GUARD_FAILED_TEXT = "Couldn't load this guard. Try again."
const CALENDAR_FAILED_TEXT = "Couldn't load this month's calendar. Try again."
const COVERAGE_FAILED_TEXT = "Couldn't check the sites you cover, so their UIRs may be missing from the totals and the table. Reload to try again."
const DUTY_DAY_FAILED_TEXT = "Couldn't check night-shift dates, so the month follows the incident date: a night-shift UIR written after midnight may be listed under the next month. Reload to try again."
const CALENDAR_LEGEND = '✓ 2+ UIRs at any site · 1 = one UIR · 0 = none · blank = no duty or not counted yet'

type CalendarState =
  | { kind: 'note'; text: string }
  | { kind: 'error' }
  | { kind: 'ready'; from: string; to: string; lastCountable: string; cells: ReturnType<typeof guardMonthCells>['cells']; shortDays: number; none: number; one: number }

/** The guard's month of missed UIR days, on the section's own scope, covered sites and ownership rule (see guardMonthCells). */
async function loadGuardCalendar(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  supabase: any, access: Awaited<ReturnType<typeof requireSaOrAdminPage>>, section: UirSectionDef, guardId: string, month: string, lastCountable: string,
): Promise<CalendarState> {
  // Decided from the section's clients, NOT the viewer's scope: an SA with no sites here must not read "UIRs aren't required".
  const req = await loadSectionUirRequirement(supabase, section)
  if (req.required.length === 0) return { kind: 'note', text: `UIRs aren't required for ${section.label}.` }
  const scope = await resolveShortfallScope(supabase, access, section)
  if (!scope.ok) return { kind: 'error' }
  if (scope.ownStoreIds.length + scope.ownDetIds.length + scope.coveredIds.length === 0) return { kind: 'note', text: `No ${section.label} sites in your scope.` }
  const bounds = monthBoundsPHT(month) // `to` is the first of the NEXT month
  const monthEnd = addDaysPHT(bounds.to, -1)
  const to = monthEnd < lastCountable ? monthEnd : lastCountable
  if (bounds.from > to) return { kind: 'ready', from: bounds.from, to: monthEnd, lastCountable, cells: new Map(), shortDays: 0, none: 0, one: 0 }
  // Counts a UIR filed at any site, also one the viewer's row security hides (see shortfallRpcClient).
  const shortfallDb = shortfallRpcClient(supabase, access)
  const read = async (storeIds: string[], detIds: string[], from: string, end: string): Promise<NoUirDayRow[]> => {
    const { data, error } = await shortfallDb.rpc('uir_shortfall_by_day', {
      p_store_ids: storeIds, p_detachment_ids: detIds, p_from: from, p_to: end, p_guard_id: guardId, ...scope.clientParams,
    })
    if (error) throw error
    return (data ?? []) as NoUirDayRow[]
  }
  try {
    const [own, ...covered] = await Promise.all([
      read(scope.ownStoreIds, scope.ownDetIds, bounds.from, to),
      ...coveredReadGroups(scope.covWindows, scope.coveredIds, bounds.from, to).map((g) => read([], g.detachmentIds, g.from, g.to)),
    ])
    const m = guardMonthCells(own, mergeShortfallByDay(covered))
    return { kind: 'ready', from: bounds.from, to: monthEnd, lastCountable, ...m }
  } catch (error) {
    console.error('[uir-history] guard calendar failed', { error })
    return { kind: 'error' }
  }
}

export default async function GuardUirHistoryPage({
  params,
  searchParams,
}: {
  params: Promise<{ guardId: string }>
  searchParams?: Promise<Record<string, string | string[] | undefined>>
}) {
  await requireSectionViewPage('reports-sa')
  const { guardId } = await params
  // A malformed id is a 404 before ANY query (it is interpolated into the scope filter and handed to the coaching read).
  if (!UUID_RE.test(guardId)) notFound()
  const access = await requireSaOrAdminPage()
  const supabase = await createClient()

  // The guard's name opens the HR profile only for a viewer who can open it: that page is admin + the human-resources section.
  const canOpenProfile = access.isAdmin && canViewSection(await getAdminAccess(), 'human-resources')

  // Fetch guard info, and (alongside, for latency) the sites the viewer covers for the table's scope and the UIRs whose duty
  // month differs from their incident month.
  const [{ data: guardData, error: guardError }, { viewer, coverageFailed }, { moved, failed: dutyFailed }] = await Promise.all([
    supabase
      .from('employees')
      .select('id, full_name, guard_code')
      .eq('id', guardId)
      .maybeSingle<{ id: string; full_name: string | null; guard_code: string | null }>(),
    resolveHistoryViewer(supabase, access, guardId),
    loadDutyMoved(supabase, guardId),
  ])
  if (guardError) {
    console.error('[uir-history] guard read failed', { guardId, code: guardError.code })
    return (
      <div className={cn(WIDE_PAGE, 'py-6 space-y-4')}>
        <BackLink href="/dashboard/reports/securityassistant/uir/compliance">Back to Compliance</BackLink>
        <p role="alert" className="text-sm text-danger-fg">{GUARD_FAILED_TEXT}</p>
      </div>
    )
  }
  if (!guardData) notFound()

  // Missed-days calendar: `section` (default McDonald's) and `month` (default: the month of the queue's default window, so on the 1st it opens
  // the month that just ended, never a blank new one).
  const sp = (await searchParams) ?? {}
  const one = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v)
  const rawSection = one(sp.section)
  const sectionKey: UirSectionKey = rawSection && Object.hasOwn(UIR_SECTIONS, rawSection) ? (rawSection as UirSectionKey) : 'mcdonalds'
  const section = UIR_SECTIONS[sectionKey]
  const defaultWindow = noUirWindow(undefined, undefined, getRequestTodayPHT(), Number(phtNowLocal(getRequestNow()).slice(11, 13)))
  const month = parseHistoryMonth(one(sp.month), defaultWindow.to) ?? defaultWindow.from.slice(0, 7)

  // Table filters (status / month / detachment) and page, all from the URL.
  const filters = parseHistoryFilters((k) => one(sp[k]))
  const requestedPage = parseHistoryPage(one(sp.page))
  const link = { section: sectionKey, month, status: filters.status, uirMonth: filters.month, det: filters.det }
  const calHref = (key: UirSectionKey, m: string) => historyHref(link, { section: key, month: m, page: requestedPage }, '')

  // Counts cover ALL of the guard's UIRs in the viewer's scope and the month / detachment filters, never just the visible page: one
  // head-only count per status bucket. "Filed late" is a Manila-day difference between two columns, which a filter cannot say, so it
  // (and the two pickers) come from one lean read of every in-scope UIR.
  const headCount = (status: HistoryStatus) =>
    statusHistoryQuery(filterHistoryQuery(historyBaseQuery(supabase, viewer, guardId, 'id', { count: 'exact', head: true }), filters, moved), status)
  const [totalRes, approvedRes, pendingRes, revisionRes, lean, calendar] = await Promise.all([
    headCount('all'), headCount('approved'), headCount('pending'), headCount('revision'),
    fetchAllRows<HistoryLeanRow>(
      () => historyBaseQuery(supabase, viewer, guardId, HISTORY_LEAN_SELECT).order('incident_date', { ascending: false }),
    ).catch((error: unknown) => {
      console.error('[uir-history] lean read failed', { guardId, error })
      return null
    }),
    loadGuardCalendar(supabase, access, section, guardId, month, defaultWindow.to),
  ])
  const countOf = (r: { count: number | null; error: { code?: string } | null }, bucket: string): number | null => {
    if (r.error || r.count === null || r.count === undefined) {
      console.error('[uir-history] count failed', { guardId, step: bucket, code: r.error?.code })
      return null
    }
    return r.count
  }
  const lateRows = lean ? lean.filter((r) => leanMatches(r, filters, moved) && isFiledLateRow(r)).sort(compareHistoryNewest) : null
  const counts: Record<HistoryStatus, number | null> = {
    all: countOf(totalRes, 'all'), approved: countOf(approvedRes, 'approved'), pending: countOf(pendingRes, 'pending'),
    revision: countOf(revisionRes, 'revision'), late: lateRows ? lateRows.length : null,
  }

  // The list. Its total is the chosen bucket's count, so the page is clamped BEFORE the range is read.
  const total = counts[filters.status]
  const totalPages = Math.max(1, Math.ceil((total ?? 0) / HISTORY_PAGE_SIZE))
  const page = Math.min(requestedPage, totalPages)
  const offset = (page - 1) * HISTORY_PAGE_SIZE
  let uirs: HistoryRow[] = []
  let listFailed = total === null
  if (total !== null && total > 0) {
    let listRes: { data: unknown; error: { code?: string } | null }
    if (filters.status === 'late') {
      const ids = (lateRows ?? []).slice(offset, offset + HISTORY_PAGE_SIZE).map((r) => r.id)
      listRes = await historyBaseQuery(supabase, viewer, guardId, HISTORY_ROW_SELECT).in('id', ids)
      const byId = new Map(((listRes.data ?? []) as HistoryRow[]).map((r) => [r.id, r]))
      listRes = { ...listRes, data: ids.flatMap((id) => (byId.has(id) ? [byId.get(id)] : [])) }
    } else {
      // Newest incident first; `id` is the unique tiebreak (two UIRs on one instant must not swap between pages).
      listRes = await statusHistoryQuery(filterHistoryQuery(historyBaseQuery(supabase, viewer, guardId, HISTORY_ROW_SELECT), filters, moved), filters.status)
        .order('incident_date', { ascending: false })
        .order('id', { ascending: false })
        .range(offset, offset + HISTORY_PAGE_SIZE - 1)
    }
    if (listRes.error) {
      console.error('[uir-history] list read failed', { guardId, code: listRes.error.code })
      listFailed = true
    } else {
      uirs = (listRes.data ?? []) as HistoryRow[]
    }
  }

  // Pickers: the months and detachments of the guard's in-scope UIRs (unfiltered, so a picker never narrows itself away).
  const monthOptions = Array.from(new Set([
    ...(lean ?? []).flatMap((r) => historyMonthOf(r, moved) ?? []),
    ...(filters.month ? [filters.month] : []),
  ])).sort().reverse()
  const detMap = new Map((lean ?? []).flatMap((r) => (r.detachment_id ? [[r.detachment_id, r.detachments?.name ?? 'Unnamed detachment'] as const] : [])))
  // Like the month picker: the active detachment stays an option even when the lean read failed or it has no in-scope rows.
  if (filters.det && !detMap.has(filters.det)) detMap.set(filters.det, 'Selected detachment')
  const detOptions = Array.from(detMap).sort((a, b) => a[1].localeCompare(b[1]))
  const filtersActive = filters.status !== 'all' || filters.month !== null || filters.det !== null

  const stats: { status: HistoryStatus; label: string; color: string }[] = [
    { status: 'all', label: 'Total UIRs', color: 'text-gray-900' },
    { status: 'approved', label: 'Approved', color: 'text-green-600' },
    { status: 'pending', label: 'Pending', color: 'text-gray-600' },
    { status: 'revision', label: 'For Revision / Rejected', color: 'text-amber-600' },
    { status: 'late', label: 'Filed late', color: 'text-orange-700' },
  ]

  const guardName = guardData.full_name ?? 'Unknown Guard'
  const guardCode = guardData.guard_code ?? null
  const exportPath = `/dashboard/reports/securityassistant/uir/guards/${guardId}/history/export`
  const tableCols = 8

  return (
    <div className={cn(WIDE_PAGE, 'py-6 space-y-6')}>
      <BreadcrumbName value={guardId} label={guardData.full_name} />
      {/* Header */}
      <div className="flex items-start justify-between gap-4">
        <div>
          <h1 className="text-2xl font-bold text-gray-900">
            {canOpenProfile ? (
              <Link href={`/dashboard/admin/human-resources/employees/${guardId}`} className={cn(TAP_MD, 'inline-flex items-center text-blue-700 hover:text-blue-900 hover:underline')}>
                {guardName}
              </Link>
            ) : guardName}
            {guardCode && (
              <span className="ml-2 text-base font-normal text-gray-500">({guardCode})</span>
            )}
          </h1>
          <p className="text-sm text-gray-500 mt-0.5">UIR submission history</p>
        </div>
        <BackLink href="/dashboard/reports/securityassistant/uir/compliance">Back to Compliance</BackLink>
      </div>

      {/* Above the cards: partial totals must not read as complete */}
      {coverageFailed && <p role="status" className="text-sm text-warning-fg">{COVERAGE_FAILED_TEXT}</p>}
      {dutyFailed && filters.month && <p role="status" className="text-sm text-warning-fg">{DUTY_DAY_FAILED_TEXT}</p>}

      {/* Summary stats: each card is also the status filter of the table below */}
      <nav aria-label="UIR status" className="grid grid-cols-2 sm:grid-cols-5 gap-3">
        {stats.map((s, i) => (
          <Link key={`${i}:${s.label}`} href={historyHref(link, { status: s.status })} aria-current={filters.status === s.status ? 'page' : undefined}
            className={cn(TAP_MD, 'block rounded-xl', filters.status === s.status && 'ring-2 ring-foreground')}>
            <Card>
              <CardContent className="p-4">
                <p className="text-xs text-gray-500">{s.label}</p>
                <p className={`text-3xl font-bold mt-1 ${s.color}`}>{counts[s.status] ?? '—'}</p>
              </CardContent>
            </Card>
          </Link>
        ))}
      </nav>

      {/* Missed UIR days: one guard, one month, in one client section */}
      <section aria-label="Missed UIR days" className="bg-white border border-gray-200 rounded-xl p-4 space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 className="text-sm font-semibold text-gray-900">All {section.label} sites, {monthName(month)}</h2>
          <nav aria-label="Section" className="flex flex-wrap gap-2 text-xs">
            {Object.values(UIR_SECTIONS).map((s) => (
              <Link key={s.key} href={calHref(s.key, month)} aria-current={s.key === sectionKey ? 'page' : undefined}
                className={cn(TAP_MD, 'inline-flex items-center rounded border px-2', s.key === sectionKey ? 'bg-gray-900 text-white border-gray-900' : 'text-blue-600 border-gray-300')}>
                {s.label}
              </Link>
            ))}
          </nav>
        </div>
        <Link href={historyHref(link, { uirMonth: month })} className={cn(TAP_MD, 'inline-flex items-center text-xs text-blue-600')}>
          Show {monthName(month)} UIRs in the table
        </Link>
        {calendar.kind === 'note' ? (
          <p className="text-sm text-gray-600">{calendar.text}</p>
        ) : calendar.kind === 'error' ? (
          <p role="alert" className="text-sm text-amber-800">{CALENDAR_FAILED_TEXT}</p>
        ) : (
          <>
            <div className="flex items-center gap-3 text-xs">
              <Link href={calHref(sectionKey, shiftHistoryMonth(month, -1))} className={cn(TAP_MD, 'inline-flex items-center text-blue-600')}>← Previous month</Link>
              {`${shiftHistoryMonth(month, 1)}-01` <= calendar.lastCountable ? (
                <Link href={calHref(sectionKey, shiftHistoryMonth(month, 1))} className={cn(TAP_MD, 'inline-flex items-center text-blue-600')}>Next month →</Link>
              ) : null}
            </div>
            <p className="text-sm text-gray-800">
              {calendar.shortDays === 0
                ? `No short days in ${monthName(month)}`
                : `${calendar.shortDays} short days in ${monthName(month)}: ${calendar.none} with none, ${calendar.one} with one`}
            </p>
            <MissedDaysMonthGrid from={calendar.from} to={calendar.to} lastCountable={calendar.lastCountable} days={calendar.cells} mode="guard"
              hrefFor={(d) => `/dashboard/reports/securityassistant/uir/guards/${guardId}/day/${d}`} />
            <p className="text-[11px] text-gray-500">{CALENDAR_LEGEND}. Covered-site days open view-only.</p>
          </>
        )}
      </section>

      {/* AI grammar coaching — staff only; renders nothing for an empty / denied result */}
      <Suspense fallback={null}>
        <GuardCoachingSection guardId={guardId} />
      </Suspense>

      {/* UIRs table */}
      <section id="uirs" aria-label="UIRs" className="space-y-3 scroll-mt-4">
        <div className="flex flex-wrap items-end justify-between gap-3">
          {/* A plain GET form: the status and the calendar's section / month ride along as hidden fields, the page is dropped. */}
          <form key={`${filters.month ?? ''}|${filters.det ?? ''}`} method="get" action={`/dashboard/reports/securityassistant/uir/guards/${guardId}/history#uirs`} aria-label="Filter UIRs" className="flex flex-wrap items-end gap-2">
            <input type="hidden" name="section" value={sectionKey} />
            <input type="hidden" name="month" value={month} />
            {filters.status !== 'all' && <input type="hidden" name="status" value={filters.status} />}
            <label className="flex flex-col gap-1 text-xs text-muted-foreground">
              Month
              <select name="uirMonth" defaultValue={filters.month ?? ''} className={cn(TAP_SELECT_MD, 'rounded-md border border-input bg-background px-2 text-sm text-foreground')}>
                <option value="">All months</option>
                {monthOptions.map((m) => <option key={m} value={m}>{monthName(m)}</option>)}
              </select>
            </label>
            <label className="flex flex-col gap-1 text-xs text-muted-foreground">
              Detachment
              <select name="det" defaultValue={filters.det ?? ''} className={cn(TAP_SELECT_MD, 'rounded-md border border-input bg-background px-2 text-sm text-foreground')}>
                <option value="">All detachments</option>
                {detOptions.map(([id, name]) => <option key={id} value={id}>{name}</option>)}
              </select>
            </label>
            <button type="submit" className={cn(TAP_MD, 'inline-flex items-center rounded-md bg-primary px-3 text-sm font-medium text-primary-foreground')}>Apply</button>
            {filtersActive && (
              <Link href={historyHref(link, { status: 'all', uirMonth: null, det: null })} className={cn(TAP_MD, 'inline-flex items-center text-sm text-blue-600')}>Clear filters</Link>
            )}
          </form>
          <Suspense fallback={null}>
            <ExportCsvButton exportPath={exportPath} />
          </Suspense>
        </div>

        {/* Why a UIR dated the 1st can sit under the month before: the month filter counts by duty day, as the calendar does */}
        {filters.month && !dutyFailed && <p className="text-xs text-muted-foreground">{DUTY_DAY_RULE_TEXT}</p>}

        {listFailed ? (
          <p role="alert" className="rounded-xl border bg-card p-4 text-sm text-danger-fg">{LIST_FAILED_TEXT}</p>
        ) : (
          <div className="bg-white border border-gray-200 rounded-xl overflow-x-auto">
            <Table>
              <TableHeader>
                <TableRow className="bg-gray-50 text-xs text-gray-600">
                  <TableHead className="font-medium">#</TableHead>
                  <TableHead className="font-medium">Incident Date</TableHead>
                  <TableHead className="font-medium">UIR Ref</TableHead>
                  <TableHead className="font-medium">Incident Type</TableHead>
                  <TableHead className="font-medium">Detachment</TableHead>
                  <TableHead className="font-medium">Risk</TableHead>
                  <TableHead className="font-medium">Status</TableHead>
                  <TableHead className="font-medium">View</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {uirs.length === 0 ? (
                  <TableRow>
                    <TableCell colSpan={tableCols} className="px-4 py-10 text-center text-sm text-gray-400">
                      {filtersActive ? 'No UIRs match these filters.' : 'No UIRs found for this guard.'}
                    </TableCell>
                  </TableRow>
                ) : (
                  uirs.map((u, i) => (
                    <TableRow key={u.id} className="hover:bg-gray-50">
                      <TableCell className="text-gray-400 text-xs">{offset + i + 1}</TableCell>
                      <TableCell className="text-gray-600 text-xs whitespace-nowrap">
                        {u.incident_date ? <PhtDate instant={u.incident_date} month="short" /> : '—'}
                        <FiledLateChip incidentAt={u.incident_date} filedAt={u.filed_at} createdAt={u.created_at} className="ml-1" />
                      </TableCell>
                      <TableCell className="text-gray-700 text-xs font-mono">
                        {u.uir_ref ?? '—'}
                      </TableCell>
                      <TableCell className="text-muted-foreground text-xs break-words">
                        {u.incident_type ?? '—'}
                      </TableCell>
                      <TableCell className="text-gray-600 text-xs">
                        {u.detachments?.name ?? u.stores?.name ?? '—'}
                      </TableCell>
                      <TableCell>
                        {u.risk_category ? (
                          <span className="text-xs capitalize text-gray-700">{u.risk_category}</span>
                        ) : (
                          <span className="text-gray-400 text-xs">—</span>
                        )}
                      </TableCell>
                      <TableCell>
                        {u.review_status ? (
                          <ReportStatusBadge value={u.review_status} />
                        ) : (
                          <span className="text-gray-400 text-xs">—</span>
                        )}
                      </TableCell>
                      <TableCell>
                        {/* Same shape as UirComplianceDashboard's View column and the same
                            answer: no card view at any width and a `<TableRow>` with no
                            handler, so this link is the only way into the UIR. `TAP_MD` +
                            the inline-box triple — 14.13 → 44px at 390, byte-identical at
                            1024 (`e2e/tap-targets/density-exemption-probe.mjs`). */}
                        <Link
                          href={`/dashboard/reports/securityassistant/uir/${u.id}`}
                          className={`text-xs text-blue-600 hover:text-blue-700 font-medium inline-flex items-center md:inline ${TAP_MD}`}
                        >
                          View →
                        </Link>
                      </TableCell>
                    </TableRow>
                  ))
                )}
              </TableBody>
            </Table>
          </div>
        )}

        {/* Pagination */}
        {!listFailed && total !== null && total > 0 && (
          <div className="flex items-center justify-between text-xs text-muted-foreground">
            <span>{`${offset + 1}–${Math.min(offset + HISTORY_PAGE_SIZE, total)} of ${total.toLocaleString()}`}</span>
            <div className="flex items-center gap-2">
              <Link
                href={historyHref(link, { page: page - 1 })}
                aria-disabled={page <= 1}
                className={cn(TAP_MD, `inline-flex items-center px-2 py-1 border rounded-md hover:bg-muted ${page <= 1 ? 'pointer-events-none opacity-40' : ''}`)}
              >
                ‹ Prev
              </Link>
              <span className="tabular-nums">Page {page} of {totalPages}</span>
              <Link
                href={historyHref(link, { page: page + 1 })}
                aria-disabled={page >= totalPages}
                className={cn(TAP_MD, `inline-flex items-center px-2 py-1 border rounded-md hover:bg-muted ${page >= totalPages ? 'pointer-events-none opacity-40' : ''}`)}
              >
                Next ›
              </Link>
            </div>
          </div>
        )}
      </section>
    </div>
  )
}
