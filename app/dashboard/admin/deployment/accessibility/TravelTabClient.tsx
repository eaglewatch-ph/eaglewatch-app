// app/dashboard/admin/deployment/accessibility/TravelTabClient.tsx
//
// The Accessibility "Travel grades" tab: the stats block, then three sections (Travel time doubtful, Graded, No grade yet), each a Panel holding a
// ResponsiveTable (phone cards + a table with the actions pinned right) and its server pager. All columns show; there is no column picker or
// Cards/Table switch. The page title, tabs and metric strip belong to page.tsx. The writes are the travel actions; every dialog is owned here.

'use client'

import { useCallback, useMemo, useRef, useState } from 'react'
import Link from 'next/link'
import { useSearchParams } from 'next/navigation'
import BulkSelectToggle from '@/components/admin/queue-page/BulkSelectToggle'
import { BulkSelectionProvider } from '@/components/admin/queue-page/BulkSelectionContext'
import ExportCsvButton from '@/components/admin/queue-page/ExportCsvButton'
import ResultSummary from '@/components/admin/queue-page/ResultSummary'
import { bulkSelectionIds, type BulkResult } from '@/components/admin/queue-page/bulk-selection'
import type { SectionPayload } from '@/components/admin/queue-page/types'
import ResponsiveTable from '@/components/cards/responsive-table'
import MobileSort from '@/components/tables/MobileSortSelect'
import ConfirmActionDialog from '@/components/ConfirmActionDialog'
import { TriangleAlert } from 'lucide-react'
import { Alert, AlertDescription } from '@/components/ui/alert'
import { Button } from '@/components/ui/button'
import { EmptyState } from '@/components/ui/empty-state'
import { TAP_MD } from '@/lib/ui/tap-target'
import { parseSort, type SortState } from '@/lib/queue-page/sort'
import { useUrlParams } from '@/lib/use-url-params'
import type { TravelRow } from '@/lib/accessibility/travel-loader'
import type { TravelTrend } from '@/lib/accessibility/travel-trend'
import type { TravelStats } from '@/lib/accessibility/travel-stats'
import { median } from '@/lib/accessibility/travel-stats'
import type { TravelGrade } from '@/lib/accessibility/travel-bands'
import { PRECISE_PRECISIONS } from '@/lib/accessibility/travel-verify'
import { TRAVEL_TAXONOMY } from '@/lib/accessibility/config'
import { TRAVEL_SORT_OPTIONS, TravelWorking, travelColumnsFor, workingId } from './travel-columns'
import TravelStatsBlock from './TravelStatsBlock'
import { acceptComputedGrade, askToReconfirm, geocodeTravelRow, geocodeUngraded, recomputeTravelRoute } from './travel-actions'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'
import { actionFailureText } from '@/lib/ui/failure-text'
import { profileHref } from './accessibility-columns'
import { BulkBar } from '@/components/admin/list/bulk'
import { FilterRow } from '@/components/admin/list/FilterRow'
import FindAllOnMapButton from '@/components/admin/list/FindAllOnMapButton'
import RowMenu, { type RowMenuItem } from '@/components/admin/list/RowMenu'
import SectionPager from '@/components/admin/list/SectionPager'
import SectionPanel from '@/components/admin/list/SectionPanel'
import { useRowRunner } from '@/components/admin/list/use-row-runner'

// NOTE: passed bare (no query string) to ExportCsvButton — that component reads the CURRENT browser URL via useSearchParams() and appends it itself
// (`${exportPath}?${qs}`). Pre-attaching our own `?tab=travel&...` here would double up into a malformed URL. Same bare-path convention as Overdue.
const EXPORT_PATH = '/dashboard/admin/deployment/accessibility/travel-export'
const PAGE_PARAMS = ['flagged_page', 'graded_page', 'ungraded_page'] as const
const FILTER_KEYS = ['q', 'grade', 'detachment', 'empStatus'] as const

/** The id the Grade distribution and leaderboard links jump to (the guard list below the stats). */
const TRAVEL_LIST_ANCHOR = 'travel-guard-list'

const guards = (n: number) => `${n} guard${n === 1 ? '' : 's'}`

type RowAct = { key: 'find' | 'accept' | 'reconfirm' | 'route'; label: string; busyLabel: string; disabledTitle?: string; go: () => void }

export default function TravelTabClient(props: {
  sections: SectionPayload<TravelRow>[]
  stats: TravelStats
  canEdit: boolean
  /** The viewer may open HR profiles: name links and the profile "Copy link" show only then. */
  canViewEmployees: boolean
  q: string
  activeGrade: string | null
  activeDetachment: string | null
  /** Detachment name resolved SERVER-SIDE from the full filtered row set —
   *  not from `visibleRows` (only the current page), which can miss it when
   *  every matching guard sits past page 1. Null when the filter matches
   *  zero travel rows (no name available from that source). */
  activeDetachmentName: string | null
  /** ?empStatus=<employees.status> — distinct from the section-status taxonomy. */
  activeEmpStatus: string | null
  grandTotal: number
  /** Rows in the CURRENT filter, for the peer benchmark. */
  allVisibleRows: TravelRow[]
  /** Last-30-day series for the Flagged and Coverage tile sparklines. */
  trend: TravelTrend
  /** Raw `?sort=key:dir`. The SERVER orders the full filtered set before
   *  paginating, so sorting spans every row — not just the visible page. */
  sortRaw: string | null
  /** employeeId -> earliest movement to their CURRENT detachment (VISIBLE/paged
   *  rows only). null = predates the movement log, not day-one tenure. */
  atSiteSince: Record<string, string | null>
  /** Bare YYYY-MM-DD "as of" date for tenure rendering (PHT today). */
  today: string
}) {
  const {
    sections, stats, canEdit, canViewEmployees, q, activeGrade, activeDetachment, activeDetachmentName, activeEmpStatus, grandTotal,
    allVisibleRows, trend, sortRaw, atSiteSince, today,
  } = props
  const sort: SortState = parseSort(sortRaw)
  // Every write goes through useUrlParams (useSearchParams lags a pending navigation, so a control used inside that window would drop an earlier
  // change) and restarts the sections at page 1: page 3 of the old order or filter is not page 3 of the new one.
  const { writeParams, hrefWith } = useUrlParams()
  const [bulkMode, setBulkMode] = useState(false)
  // The working a shared link names (?row=<id>) starts open. Nothing server-side reads `row`, so a toggle writes it shallow (no navigation, no refetch).
  const rowFromUrl = useSearchParams()?.get('row') ?? null
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(() => new Set(rowFromUrl ? [rowFromUrl] : []))
  const [acceptTarget, setAcceptTarget] = useState<TravelRow | null>(null)
  const [bulkConfirm, setBulkConfirm] = useState<{ accountIds: string[]; count: number; skipped: string[]; settle: (r: BulkResult) => void; started: { v: boolean } } | null>(null)
  const { busy, run, safeRefresh } = useRowRunner('travel-tab:action')
  const searchReset = useRef<(() => void) | null>(null)

  const visibleRows = useMemo(() => sections.flatMap((s) => s.rows), [sections])

  const write = useCallback((edit: (sp: URLSearchParams) => void) => {
    writeParams((sp) => { edit(sp); for (const k of PAGE_PARAMS) sp.delete(k) }, { push: true })
  }, [writeParams])
  const setParam = useCallback((key: string, value: string | null) => write((sp) => { if (value) sp.set(key, value); else sp.delete(key) }), [write])
  const onSort = useCallback((key: string) => {
    const dir = sort?.key !== key ? 'asc' : sort.dir === 'asc' ? 'desc' : null
    write((sp) => { if (dir) sp.set('sort', `${key}:${dir}`); else sp.delete('sort') })
  }, [sort, write])
  // The phone's Sort list picks a column and direction at once, through the same write and page reset as the headers.
  const onSortPick = useCallback((next: SortState) => {
    write((sp) => { if (next) sp.set('sort', `${next.key}:${next.dir}`); else sp.delete('sort') })
  }, [write])
  // The chips' X and Clear all clear their params in ONE write (two writes in a row would each start from the same stale query: #2592).
  const clearParams = useCallback((keys: readonly string[]) => write((sp) => { for (const k of keys) sp.delete(k) }), [write])

  // These links filter the guard list below the stats, which is off-screen from the cards: they end in the list's anchor so the page moves to it
  // (a filter change that leaves the page where it was reads as "nothing happened").
  const hrefForGrade = useCallback(
    (grade: TravelGrade) => `${hrefWith((sp) => { if (activeGrade === grade) sp.delete('grade'); else sp.set('grade', grade); for (const k of PAGE_PARAMS) sp.delete(k) })}#${TRAVEL_LIST_ANCHOR}`,
    [hrefWith, activeGrade],
  )
  const hrefForDetachment = useCallback(
    (id: string) => `${hrefWith((sp) => { if (activeDetachment === id) sp.delete('detachment'); else sp.set('detachment', id); for (const k of PAGE_PARAMS) sp.delete(k) })}#${TRAVEL_LIST_ANCHOR}`,
    [hrefWith, activeDetachment],
  )
  const addressFixHref = hrefWith((sp) => { sp.set('view', 'addresses'); for (const k of ['grade', 'empStatus', 'sort', ...PAGE_PARAMS]) sp.delete(k) })

  // --- peer benchmark: same city AND same detachment, self-reported only.
  const peerFor = useCallback((row: TravelRow) => {
    if (!row.city || !row.detachmentId) return null
    const peers = allVisibleRows.filter((p) =>
      p.id !== row.id
      && p.detachmentId === row.detachmentId
      && (p.city ?? '').toLowerCase() === row.city!.toLowerCase()
      && p.claimedMinutes !== null)
    return {
      cityPeerCount: peers.length,
      cityPeerMedianMinutes: median(peers.map((p) => p.claimedMinutes as number)),
    }
  }, [allVisibleRows])

  // --- row actions. The main action of a row is the first that fits: no home location → Find on map; the grade is doubtful → Accept grade…;
  // otherwise Ask to re-confirm. The rest (and Check road time) go in the "Action ···" menu. Only Accept grade asks first: it writes a grade.
  const actsFor = (r: TravelRow): RowAct[] => {
    const acts: RowAct[] = []
    if (!r.hasHomeCoords) acts.push({ key: 'find', label: 'Find on map', busyLabel: 'Finding…', go: () => void run(r.id, 'find', () => geocodeTravelRow(r.id)) })
    if (r.computedGrade && !r.overrideCurrent) acts.push({ key: 'accept', label: 'Accept grade…', busyLabel: 'Accepting…', go: () => setAcceptTarget(r) })
    acts.push({
      key: 'reconfirm', label: 'Ask to re-confirm', busyLabel: 'Asking…', go: () => void run(r.id, 'reconfirm', () => askToReconfirm(r.accountIds)),
      disabledTitle: r.accountIds.length === 0 ? 'This guard has no linked account' : undefined,
    })
    if (r.hasHomeCoords && PRECISE_PRECISIONS.has(r.homePrecision ?? '')) {
      acts.push({ key: 'route', label: 'Check road time', busyLabel: 'Checking…', go: () => void run(r.id, 'route', () => recomputeTravelRoute(r.id)) })
    }
    return acts
  }
  const mainActFor = (r: TravelRow, acts: RowAct[]): RowAct => (
    acts.find((a) => a.key === 'find')
    ?? (r.verification === 'flagged' ? acts.find((a) => a.key === 'accept') : undefined)
    ?? acts.find((a) => a.key === 'reconfirm')!
  )
  const rowBusy = (r: TravelRow) => Boolean(busy[r.id] || busy.bulk)
  const mainAction = (r: TravelRow) => {
    const main = mainActFor(r, actsFor(r))
    const who = r.guardName ?? r.guardCode ?? 'guard'
    return (
      <Button type="button" aria-label={`${main.label} for ${who}`} title={main.disabledTitle} disabled={rowBusy(r) || Boolean(main.disabledTitle)} onClick={main.go} className={TAP_MD}>
        {busy[r.id] === main.key ? main.busyLabel : main.label}
      </Button>
    )
  }
  const menu = (r: TravelRow) => {
    const acts = actsFor(r)
    const main = mainActFor(r, acts)
    const items: RowMenuItem[] = acts
      .filter((a) => a !== main && !a.disabledTitle)
      .map((a) => ({ key: a.key, label: a.label, onSelect: a.go }))
    if (canViewEmployees) items.push({ key: 'copy', label: 'Copy link', onSelect: () => { void import('@/components/CopyLinkButton').then((m) => m.copyAppLink(profileHref(r.id), 'Profile link')) } })
    return <RowMenu who={r.guardName ?? r.guardCode ?? 'guard'} items={items} disabled={rowBusy(r)} />
  }

  const bulkActions = canEdit ? [{
    label: 'Ask selected to re-confirm', tone: 'primary' as const, customConfirm: true,
    onBulk: async (sel: Parameters<typeof bulkSelectionIds>[0]): Promise<BulkResult> => {
      const ids = bulkSelectionIds(sel)
      if (!ids || ids.length === 0) return { ok: false, error: 'Nothing selected.' }
      const byRowId = new Map(visibleRows.map((row) => [row.id, row]))
      // Only a ticked guard on this page with a linked account gets the request: count those and name the rest, so the question never overstates.
      const reached = ids.filter((id) => (byRowId.get(id)?.accountIds.length ?? 0) > 0)
      const accountIds = reached.flatMap((id) => byRowId.get(id)!.accountIds)
      if (accountIds.length === 0) return { ok: false, error: 'None of the selected guards has a linked account.' }
      const skipped = ids.filter((id) => !reached.includes(id)).map((id) => {
        const row = byRowId.get(id)
        return row ? `${row.guardName ?? row.guardCode ?? 'a guard'} (no linked account)` : 'a guard on another page'
      })
      // The page owns the confirm: the bar waits here until the staff member answers.
      return new Promise<BulkResult>((resolve) => {
        let done = false
        const settle = (r: BulkResult) => { if (!done) { done = true; resolve(r) } }
        setBulkConfirm({ accountIds, count: reached.length, skipped, settle, started: { v: false } })
      })
    },
  }] : []

  const confirmBulk = useCallback(async () => {
    const c = bulkConfirm
    if (!c) return
    c.started.v = true // the dialog closing after a confirm is not a cancel
    setBulkConfirm(null)
    let r: Awaited<ReturnType<typeof askToReconfirm>>
    try {
      r = await askToReconfirm(c.accountIds)
    } catch (e) {
      addBreadcrumbLazy('action.rejected', 'travel-tab:ask-reconfirm')
      // The call itself rejected (network drop, deploy). The action only writes notifications, which the Travel tab never reads, so there is nothing to
      // repaint: just hand the bulk bar a short message instead of a rejection.
      c.settle({ ok: false, error: actionFailureText(e, 'Re-confirm request failed — check your connection and try again.') })
      return
    }
    if (!r.ok) { c.settle({ ok: false, error: r.error }); return }
    await safeRefresh()
    c.settle({ ok: true, applied: r.applied ?? 0 })
  }, [bulkConfirm, safeRefresh])

  const activeFilters = [
    ...(activeGrade ? [{ key: 'grade', label: `Grade ${activeGrade}`, clearHref: hrefWith((sp) => { sp.delete('grade') }), onClear: () => clearParams(['grade']) }] : []),
    ...(activeDetachment ? [{
      key: 'detachment', label: `Detachment: ${activeDetachmentName ?? 'selected'}`,
      clearHref: hrefWith((sp) => { sp.delete('detachment') }), onClear: () => clearParams(['detachment']),
    }] : []),
    ...(activeEmpStatus ? [{ key: 'empStatus', label: `Status: ${activeEmpStatus}`, clearHref: hrefWith((sp) => { sp.delete('empStatus') }), onClear: () => clearParams(['empStatus']) }] : []),
    ...(q ? [{ key: 'q', label: `Search: ${q}`, clearHref: hrefWith((sp) => { sp.delete('q') }), onClear: () => clearParams(['q']) }] : []),
  ]

  const working = (r: TravelRow) => <TravelWorking row={r} peer={peerFor(r)} atSiteSince={atSiteSince[r.id] ?? null} today={today} />
  const onToggle = (id: string) => {
    const opening = !expanded.has(id)
    setExpanded((prev) => { const next = new Set(prev); if (!next.delete(id)) next.add(id); return next })
    writeParams((sp) => { if (opening) sp.set('row', id); else if (sp.get('row') === id) sp.delete('row') }, { shallow: true })
  }
  const columns = travelColumnsFor({
    sort, onSort, canViewEmployees, bulk: bulkMode && canEdit,
    onStatusClick: (s) => setParam('empStatus', activeEmpStatus === s ? null : s),
    actions: canEdit ? { main: mainAction, menu } : undefined,
    expanded,
    onToggle,
    working,
  })

  return (
    <BulkSelectionProvider bulkMode={bulkMode && canEdit}>
      <div className="space-y-4">
        <TravelStatsBlock stats={stats} activeGrade={activeGrade} hrefForGrade={hrefForGrade} hrefForDetachment={hrefForDetachment} trend={trend} />
        <AddressFixBanner counts={stats.addressFixCounts} href={addressFixHref} />
        {/* The jump target of the grade / detachment links above: the filter chips and the guard list follow it. */}
        <div id={TRAVEL_LIST_ANCHOR} className="scroll-mt-4" />
        <div className="flex flex-wrap items-start justify-between gap-3">
          <FilterRow
            searchValue={q}
            searchPlaceholder="Search guard, code, detachment or city…"
            onSearchCommit={(v) => setParam('q', v.trim() || null)}
            searchResetRef={searchReset}
            detachmentId={activeDetachment}
            onDetachmentCommit={(id) => setParam('detachment', id)}
          />
          <div className="flex flex-wrap items-center gap-2">
            {canEdit && (
              <>
                <BulkSelectToggle bulkMode={bulkMode} onBulkModeChange={setBulkMode} variant="outline" />
                <FindAllOnMapButton
                  label="Find all missing homes on map"
                  busy={Boolean(busy.bulk)}
                  disabled={stats.addressFixCounts.never_geocoded === 0}
                  onConfirm={() => void run('bulk', 'bulk', () => geocodeUngraded())}
                />
              </>
            )}
            <ExportCsvButton exportPath={EXPORT_PATH} />
          </div>
        </div>
        <div className="[&_select]:min-h-[44px]"><MobileSort options={TRAVEL_SORT_OPTIONS} state={sort} setSort={onSortPick} /></div>
        <ResultSummary
          sectionTotals={sections.map((s) => s.totalRows)}
          activeFilters={activeFilters}
          clearAllHref={hrefWith((sp) => { for (const k of FILTER_KEYS) sp.delete(k) })}
          onClearAll={() => clearParams(FILTER_KEYS)}
          onBeforeClear={(key) => { if (key === 'q' || key === 'all') searchReset.current?.() }}
          noun="guard"
          grandTotal={grandTotal}
        />
        {sections.map((s) => {
          const taxonomy = TRAVEL_TAXONOMY.find((t) => t.id === s.taxonomy.id) ?? s.taxonomy
          return (
            <SectionPanel
              key={s.taxonomy.id}
              title={taxonomy.label}
              count={s.totalRows}
              definition={taxonomy.definition}
              tickRows={canEdit && taxonomy.selectable ? s.rows.map((r) => ({ id: r.id, kind: r.status })) : undefined}
            >
              <ResponsiveTable
                columns={columns}
                rows={s.rows}
                rowKey={(r) => r.id}
                cardVariant="list"
                cardDetails={{ open: (r) => expanded.has(r.id), onToggle: (r) => onToggle(r.id) }}
                rowPadClass="py-3"
                tableMinWidth="1500px"
                expandedRow={(r) => (expanded.has(r.id)
                  ? <div id={workingId(r.id)}>{working(r)}</div>
                  : null)}
                emptyState={activeFilters.length > 0
                  ? <EmptyState kind="no-match" message="No guards match these filters." onClearFilters={() => { searchReset.current?.(); clearParams(FILTER_KEYS) }} />
                  : <EmptyState kind="nothing-yet" message={taxonomy.emptyBody ?? 'Nobody in this section.'} />}
              />
              <SectionPager page={s.page} perPage={s.perPage} totalRows={s.totalRows} prevHref={s.prevHref} nextHref={s.nextHref} />
            </SectionPanel>
          )
        })}
      </div>
      <BulkBar actions={bulkActions} />
      <ConfirmActionDialog
        open={acceptTarget !== null}
        onOpenChange={(open) => { if (!open) setAcceptTarget(null) }}
        title={`Accept grade ${acceptTarget?.computedGrade ?? ''} for ${acceptTarget?.guardName ?? 'this guard'}?`}
        description="Saves the grade the map works out from the home address as this guard's admin-verified grade, in place of what the guard says. It stays until the address changes."
        confirmLabel="Accept grade"
        onConfirm={() => {
          const t = acceptTarget
          setAcceptTarget(null)
          // The letter the editor just read goes with the id: the action refuses if the grade it works out now is a different one.
          if (t?.computedGrade) { const shown = t.computedGrade; void run(t.id, 'accept', () => acceptComputedGrade(t.id, shown)) }
        }}
      />
      <ConfirmActionDialog
        open={bulkConfirm !== null}
        onOpenChange={(open) => { if (open) return; if (bulkConfirm && !bulkConfirm.started.v) bulkConfirm.settle({ ok: true, applied: 0, cancelled: true }); setBulkConfirm(null) }}
        title={`Ask ${bulkConfirm ? guards(bulkConfirm.count) : 'the selected guards'} to re-confirm?`}
        description={`Sends each of them a reminder to confirm their home address and travel time again.${bulkConfirm && bulkConfirm.skipped.length > 0 ? ` Left out: ${bulkConfirm.skipped.join(', ')}.` : ''}`}
        confirmLabel="Ask to re-confirm"
        onConfirm={() => void confirmBulk()}
      />
    </BulkSelectionProvider>
  )
}

/** Entry point into the address-fix worklist. Hidden when nothing is blocked. */
function AddressFixBanner({ counts, href }: { counts: TravelStats['addressFixCounts']; href: string }) {
  const total = Object.values(counts).reduce((a, b) => a + b, 0)
  if (total === 0) return null
  const free = counts.never_geocoded
  const hr = counts.no_city + counts.province_as_city + counts.unresolvable
  // `total` includes `dismissed` (a dismissed home genuinely still can't be road-routed) but the sentence otherwise only names free + hr: surface the
  // remainder explicitly so the numbers visibly sum to `total`.
  return (
    <Alert role="status" className="flex flex-wrap items-center gap-3 border-warning-border bg-warning-surface text-warning-fg-strong">
      <TriangleAlert aria-hidden="true" />
      <AlertDescription className="min-w-0 flex-1 break-words text-warning-fg-strong">
        <span className="font-semibold tabular-nums">{total.toLocaleString()}</span> home{total === 1 ? '' : 's'} can’t be road-routed:{' '}
        <span className="tabular-nums">{free.toLocaleString()}</span> free (just find them on the map),{' '}
        <span className="tabular-nums">{hr.toLocaleString()}</span> need an HR address fix
        {counts.dismissed > 0 ? <>, <span className="tabular-nums">{counts.dismissed.toLocaleString()}</span> marked can’t be fixed.</> : '.'}
      </AlertDescription>
      <Button asChild variant="outline" className={TAP_MD}>
        {/* tap-ok: the Button around it is the 44 px tap target and the link fills it */}
        <Link href={href}>Fix addresses →</Link>
      </Button>
    </Alert>
  )
}
