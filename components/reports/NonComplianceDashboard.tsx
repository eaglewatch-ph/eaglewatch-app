'use client'

import { useUrlParams } from '@/lib/use-url-params'
import { useCallback, useEffect, useMemo, useRef, useState, useTransition, Fragment } from 'react'
import Link from 'next/link'
import {
  ATTENDANCE_LABELS,
  UIR_LABELS,
  UIR_LACKING_TOOLTIP,
  INSPECTION_LABELS,
  KIND_BADGE_CLASSES,
  type AttendanceKind,
  type UirKind,
  type InspectionKind,
} from '@/lib/deviations/labels'
import DeviationActionMenu from './DeviationActionMenu'
import { exportRowsToXlsx } from '@/lib/export-xlsx'
import PeriodFilterChips from '@/components/PeriodFilterChips'
import DeviationLoadBanner, { emptyTextFor } from '@/components/deviations/DeviationLoadBanner'
import type { DeviationLoadFailure } from '@/lib/deviations/load-error'
import { TAP_MD, TAP_SELECT_MD } from '@/lib/ui/tap-target'
import { addDaysPHT, diffDaysPHT } from '@/lib/datetime/pht'
import { failedText, actionFailureText } from '@/lib/ui/failure-text'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'
import {
  exportNonComplianceBatch,
  loadNonCompliancePage,
} from '@/app/dashboard/reports/securityassistant/_shared/noncompliance-actions'
import type {
  ExportRow,
  NcCategory,
  NcClientKind,
  NcCursor,
  NcLeader,
  NcSummary,
} from '@/lib/deviations/noncompliance-view'

export type DeviationActionRecord = {
  id: string
  actionType: 'reason' | 'for_discipline' | 'approved'
  reason: string | null
  submittedByName: string
  submittedAt: string
}

export type DeviationRow = {
  id: string
  /** Unique per row (`row_uid`): React key and paging identity. `id` is the legacy deviation key and may repeat (DS + NS). */
  rowUid?: string
  guardId: string | null
  guardName: string | null
  guardCode: string | null
  detachmentId: string
  detachmentName: string
  saId: string | null
  saName: string | null
  date: string
  /** HH:MM in Asia/Manila local — only set when the source row has a real timestamp. */
  time: string | null
  /** 'DS' / 'NS' — only set on attendance + UIR-lacking rows that have a duty shift. */
  shift: string | null
  detail?: string
  /** Row-level badge text that replaces the kind label (UIR lacking: "No UIR" / "1 of 2 UIRs"). */
  badgeLabel?: string
  href?: string
  /** Past actions taken on this row (most recent first). */
  actions?: DeviationActionRecord[]
}

export type { AttendanceKind, UirKind, InspectionKind }
export type AttendanceDeviation = DeviationRow & { kind: AttendanceKind }
export type UirDeviation = DeviationRow & { kind: UirKind }
export type InspectionDeviation = DeviationRow & { kind: InspectionKind }
/** A row of any of the three tables. */
export type KindedDeviationRow = DeviationRow & { kind: string }
/** One server page of a table plus the size of the whole (filtered) set. */
export type DeviationPage = { total: number; rows: KindedDeviationRow[] }

export type DutyStreakWarning = {
  guardId: string
  guardName: string
  guardCode: string | null
  detachmentId: string
  detachmentName: string
  saName: string | null
  currentStreak: number
  latestWorkDate: string
  shift: string | null
  /** Past actions on this warning row (deviation_key = `warning:duty:<guard>:<date>`). */
  actions?: DeviationActionRecord[]
}

interface Props {
  /** Which client's tables the page actions read. */
  clientKind: NcClientKind
  /** Totals, per-kind counts and leaderboards over the whole period (computed by the database). */
  summary: NcSummary
  /** Page 1 (10 rows, no kind pill) of each table, as rendered by the server. */
  pages: Record<NcCategory, DeviationPage>
  /** PHT date of the client's earliest deviation record: enables the "All" period chip. */
  allStart: string | null
  /** The `q` search param the server applied. */
  search: string
  dutyWarnings: DutyStreakWarning[]
  /** Stores with no saved shift times that have Starts in the period (Late start is not checked there); null / 0 = no note. */
  lateStartUncheckedStores?: number | null
  saOptions: { id: string; name: string }[]
  detachments: { id: string; name: string }[]
  isAdmin: boolean
  /** Shows the Approve… action. approveDeviation admits the admin tier (isAdminRole) or the
   *  supervisor role; unlike isAdmin (read scope: SA filter) it must not admit an SA who is
   *  neither. Required, with no default, so every caller has to decide. */
  canApprove: boolean
  /** Detachments whose rows get the Action menu (reason / For Discipline / Approve): the viewer's own-site WRITE scope, the same
   *  set the record_deviation_action RPC enforces. `null` = every detachment (admin tier). `[]` = none (also the fail-closed
   *  answer of a failed lookup). Independent of what the tables SHOW (read scope). Required, no default. */
  writableDetachmentIds: string[] | null
  currentSaFilter: string | null
  currentDetachment: string
  currentGuard: string
  periodStart: string
  periodEnd: string
  /**
   * Set when a read behind these lists failed (see loadNonComplianceData).
   * When `fatal`, every empty state below switches from "none found" to
   * "couldn't load" — the whole point of the fix: the blank McDonald's page
   * read as a perfect compliance record.
   */
  loadError?: DeviationLoadFailure | null
  // Server-computed (todayPHT()) — never derive from the device clock here,
  // or the server HTML and the device clock can disagree and fail hydration.
  today: string
}

/** The filter context a table needs to ask the server for another page (plain strings only). */
type PageFilters = {
  clientKind: NcClientKind
  saFilter?: string
  detachmentFilter?: string
  guardFilter?: string
  search: string
  periodStart: string
  periodEnd: string
}

/** May the viewer record an action on a row of this detachment? `null` = the admin tier (everywhere). */
function canRecordAt(writableDetachmentIds: string[] | null, detachmentId: string | null): boolean {
  if (writableDetachmentIds === null) return true
  return !!detachmentId && writableDetachmentIds.includes(detachmentId)
}

const SEARCH_DEBOUNCE_MS = 400
const NO_ROWS: DeviationPage = { total: 0, rows: [] }

export default function NonComplianceDashboard({
  clientKind,
  summary,
  pages,
  allStart,
  search,
  dutyWarnings,
  lateStartUncheckedStores = null,
  saOptions,
  detachments,
  isAdmin,
  canApprove,
  writableDetachmentIds,
  currentSaFilter,
  currentDetachment,
  currentGuard,
  periodStart,
  periodEnd,
  loadError = null,
  today,
}: Props) {
  const { writeParams } = useUrlParams()
  const [isPending, startTransition] = useTransition()

  // Search draft: what the user typed. It is NEVER re-synced from the `search` prop (the server render of an older
  // value lands while the user is still typing and would eat the newer characters). It is reset only explicitly (Clear)
  // or from the URL on history navigation (Back/Forward, below), where the user is not typing.
  // The debounce navigates only when the draft differs from the last value we navigated to.
  const [searchDraft, setSearchDraft] = useState(search)
  const lastQ = useRef(search.trim())

  // Back/Forward changes the URL (and so the server-rendered results) without the user typing: show that entry's q.
  // Setting lastQ first means the debounce sees draft === lastQ and does not navigate away from the entry.
  useEffect(() => {
    function onPopState() {
      const q = new URLSearchParams(window.location.search).get('q') ?? ''
      lastQ.current = q.trim()
      setSearchDraft(q)
    }
    window.addEventListener('popstate', onPopState)
    return () => window.removeEventListener('popstate', onPopState)
  }, [])

  // Local draft state for the custom date inputs so each keystroke doesn't
  // fire a server refetch. Commit on blur or Enter.
  const [draftStart, setDraftStart] = useState(periodStart)
  const [draftEnd, setDraftEnd] = useState(periodEnd)
  useEffect(() => { setDraftStart(periodStart) }, [periodStart])
  useEffect(() => { setDraftEnd(periodEnd) }, [periodEnd])

  const navigate = useCallback((updates: Record<string, string | null>, opts: { push: boolean } = { push: true }) => {
    startTransition(() => {
      writeParams((params) => {
        for (const [k, v] of Object.entries(updates)) {
          if (v === null || v === '') params.delete(k)
          else params.set(k, v)
        }
      }, opts)
    })
  }, [writeParams])

  useEffect(() => {
    const next = searchDraft.trim()
    if (next === lastQ.current) return
    const t = setTimeout(() => {
      lastQ.current = next
      // `q` is read by the server, so it navigates (replace: typing must not stack history entries).
      navigate({ q: next || null }, { push: false })
    }, SEARCH_DEBOUNCE_MS)
    return () => clearTimeout(t)
  }, [searchDraft, navigate])

  function setPreset(days: number) {
    const end = today
    navigate({ periodStart: addDaysPHT(end, -days), periodEnd: end })
  }

  // Detect active preset by comparing dates. `today` is server-computed
  // (todayPHT()) — never derive it from the device clock here, or the server
  // HTML and the device clock can disagree and fail hydration.
  const activePreset = useMemo(() => {
    if (periodEnd !== today) return null
    const days = diffDaysPHT(periodStart, today)
    if (days === 1) return '1d'
    if (days === 7) return '7d'
    if (days === 30) return '30d'
    return null
  }, [periodStart, periodEnd, today])

  const filters = useMemo<PageFilters>(() => ({
    clientKind,
    saFilter: currentSaFilter || undefined,
    detachmentFilter: currentDetachment || undefined,
    guardFilter: currentGuard || undefined,
    search,
    periodStart,
    periodEnd,
  }), [clientKind, currentSaFilter, currentDetachment, currentGuard, search, periodStart, periodEnd])

  const [topNAttendance, setTopNAttendance] = useState<number>(5)
  const [topNUir, setTopNUir] = useState<number>(5)
  const [topNInspection, setTopNInspection] = useState<number>(5)

  // Pills inside each leaderboard card double as filters for the table below.
  // null = no kind filter (default).
  const [attendanceKind, setAttendanceKind] = useState<AttendanceKind | null>(null)
  const [uirKind, setUirKind] = useState<UirKind | null>(null)
  const [inspectionKind, setInspectionKind] = useState<InspectionKind | null>(null)

  const boardOf = (category: NcCategory, kind: string | null) =>
    summary.leaders[category]?.[kind ?? '*'] ?? { guard_count: 0, top: [] }

  const uirSuffix = (k: UirKind | null) =>
    k === null ? 'with UIR deviations'
    : k === 'lacking' ? 'without UIR'
    : k === 'for_revision' ? 'with UIRs for revision'
    : 'with rejected UIRs'
  const attendanceSuffix = (k: AttendanceKind | null) =>
    k ? `with ${ATTENDANCE_LABELS[k].toLowerCase()}` : 'with attendance deviations'
  const inspectionSuffix = (k: InspectionKind | null) =>
    k ? `with ${INSPECTION_LABELS[k].toLowerCase()}` : 'with inspection deviations'

  return (
    <div className="p-3 sm:p-4 md:p-6 pb-24 sm:pb-6 space-y-4 md:space-y-6 relative">
      {/* Top progress bar — shows during any filter/URL navigation */}
      {isPending && (
        <div className="fixed top-0 left-0 right-0 h-0.5 bg-blue-600 z-50 animate-pulse" />
      )}

      {/* Load failure — sits above the filter bar so the suggested fix
          (a shorter period) is right next to the control that applies it. */}
      {loadError && (
        <DeviationLoadBanner failure={loadError} onShortenPeriod={() => setPreset(7)} />
      )}

      {/* Filter bar */}
      <div className={`bg-white border border-gray-200 rounded-xl p-3 sm:p-4 space-y-3 sm:space-y-4 transition-opacity ${isPending ? 'opacity-60' : ''}`}>
        <PeriodFilterChips
          periodStart={periodStart}
          periodEnd={periodEnd}
          isPending={isPending}
          allStart={allStart}
          onChange={(start, end) => {
            const updates: Record<string, string | null> = {}
            if (start !== periodStart) updates.periodStart = start
            if (end   !== periodEnd)   updates.periodEnd   = end
            if (Object.keys(updates).length) navigate(updates)
          }}
          today={today}
        />

        <div className="grid grid-cols-1 sm:grid-cols-2 md:grid-cols-3 gap-3">
          {isAdmin && (
            <select
              value={currentSaFilter ?? ''}
              onChange={(e) => navigate({ sa: e.target.value || null })}
              className={`${TAP_SELECT_MD} px-3 py-2 rounded-lg border border-gray-300 text-base md:text-sm`}
            >
              <option value="">All Security Assistants</option>
              {saOptions.map((s) => (
                <option key={s.id} value={s.id}>{s.name}</option>
              ))}
            </select>
          )}
          <select
            value={currentDetachment}
            onChange={(e) => navigate({ detachment: e.target.value || null })}
            className={`${TAP_SELECT_MD} px-3 py-2 rounded-lg border border-gray-300 text-base md:text-sm`}
          >
            <option value="">All Stores / Detachments</option>
            {detachments.map((d) => (
              <option key={d.id} value={d.id}>{d.name}</option>
            ))}
          </select>
          <input
            type="search"
            value={searchDraft}
            onChange={(e) => setSearchDraft(e.target.value)}
            placeholder="Search guard name or code…"
            className={`${TAP_MD} px-3 py-2 rounded-lg border border-gray-300 text-base md:text-sm`}
          />
        </div>

        {(currentSaFilter || currentDetachment || currentGuard || search || activePreset !== '30d') && (
          <button
            onClick={() => {
              setSearchDraft('')
              lastQ.current = ''
              navigate({ sa: null, detachment: null, guard: null, q: null, periodStart: null, periodEnd: null })
            }}
            className={`${TAP_MD} text-sm text-blue-600 hover:underline`}
          >
            Clear filters
          </button>
        )}
      </div>

      {/* Three side-by-side leaderboards */}
      <div className="grid grid-cols-1 lg:grid-cols-3 gap-4">
        <TopNGuardsCard
          titleSuffix={attendanceSuffix(attendanceKind)}
          unit="event"
          accent="rose"
          board={boardOf('attendance', attendanceKind)}
          n={topNAttendance}
          onChangeN={setTopNAttendance}
          emptyText={emptyTextFor(loadError, 'No attendance deviations in scope.')}
          kindFilter={attendanceKind}
          onKindFilterChange={setAttendanceKind}
          kindCounts={summary.kindCounts.attendance ?? {}}
          kindLabels={ATTENDANCE_LABELS}
        />
        <TopNGuardsCard
          titleSuffix={uirSuffix(uirKind)}
          unit="day"
          accent="amber"
          board={boardOf('uir', uirKind)}
          n={topNUir}
          onChangeN={setTopNUir}
          emptyText={emptyTextFor(loadError, 'No UIR shortfalls in scope.')}
          kindFilter={uirKind}
          onKindFilterChange={setUirKind}
          kindCounts={summary.kindCounts.uir ?? {}}
          kindLabels={UIR_LABELS}
        />
        <TopNGuardsCard
          titleSuffix={inspectionSuffix(inspectionKind)}
          unit="flag"
          accent="indigo"
          board={boardOf('inspection', inspectionKind)}
          n={topNInspection}
          onChangeN={setTopNInspection}
          emptyText={emptyTextFor(loadError, 'No inspection deviations in scope.')}
          kindFilter={inspectionKind}
          onKindFilterChange={setInspectionKind}
          kindCounts={summary.kindCounts.inspection ?? {}}
          kindLabels={INSPECTION_LABELS}
        />
      </div>

      {/* 7th-Day Duty Warning — guards on their 5th or 6th consecutive day */}
      <DutyStreakWarningPanel
        rows={dutyWarnings}
        clientKind={clientKind}
        canApprove={canApprove}
        writableDetachmentIds={writableDetachmentIds}
        emptyText={emptyTextFor(loadError, 'No guards approaching the 7th-day threshold.')}
      />

      {lateStartUncheckedStores != null && lateStartUncheckedStores > 0 && (
        <p data-testid="late-start-unchecked-note" className="text-sm text-muted-foreground">
          Late start isn&apos;t checked at {lateStartUncheckedStores} {lateStartUncheckedStores === 1 ? 'store' : 'stores'} with no saved shift times.{' '}
          <Link href={`/dashboard/reports/securityassistant/${clientKind}/soundoff`} className={`${TAP_MD} inline-flex items-center text-link hover:underline`}>
            Save them on the Sound-off tab
          </Link>
          , or ask an admin to.
        </p>
      )}

      <DeviationSection
        title="Attendance deviations"
        initialPage={pages.attendance}
        categoryTotal={summary.totals.attendance}
        labelMap={ATTENDANCE_LABELS}
        emptyText={emptyTextFor(loadError, 'No attendance deviations in scope.')}
        kindFilter={attendanceKind}
        onKindFilterChange={setAttendanceKind}
        category="attendance"
        canApprove={canApprove}
        writableDetachmentIds={writableDetachmentIds}
        filters={filters}
      />

      <DeviationSection
        title="UIR deviations"
        initialPage={pages.uir}
        categoryTotal={summary.totals.uir}
        labelMap={UIR_LABELS}
        emptyText={emptyTextFor(loadError, 'No UIR deviations in scope.')}
        kindFilter={uirKind}
        onKindFilterChange={setUirKind}
        category="uir"
        canApprove={canApprove}
        writableDetachmentIds={writableDetachmentIds}
        filters={filters}
      />

      <DeviationSection
        title="Inspection deviations"
        initialPage={pages.inspection}
        categoryTotal={summary.totals.inspection}
        labelMap={INSPECTION_LABELS}
        emptyText={emptyTextFor(loadError, 'No inspection deviations in scope.')}
        kindFilter={inspectionKind}
        onKindFilterChange={setInspectionKind}
        category="inspection"
        canApprove={canApprove}
        writableDetachmentIds={writableDetachmentIds}
        filters={filters}
      />
    </div>
  )
}

const PAGE_SIZE_OPTIONS = [5, 10, 25, 50, 100, 250] as const
const DEFAULT_PAGE_SIZE = 10
const MOBILE_PAGE_SIZE = 5

// Set the page size to 5 on mobile (≤640px) on first mount. Only swaps if the
// caller is still at DEFAULT_PAGE_SIZE so a user-selected size isn't overridden
// after, e.g., toggling between two viewports.
function useMobileDefaultPageSize(setPageSize: (updater: (cur: number) => number) => void) {
  useEffect(() => {
    if (typeof window === 'undefined') return
    if (window.matchMedia('(max-width: 640px)').matches) {
      setPageSize((cur) => (cur === DEFAULT_PAGE_SIZE ? MOBILE_PAGE_SIZE : cur))
    }
    // run once on mount
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])
}

function DutyStreakWarningPanel({
  rows,
  clientKind,
  canApprove,
  writableDetachmentIds,
  emptyText = 'No guards approaching the 7th-day threshold.',
}: { rows: DutyStreakWarning[]; clientKind: NcClientKind; canApprove: boolean; writableDetachmentIds: string[] | null; emptyText?: string }) {
  const [expanded, setExpanded] = useState(true)
  const [page, setPage] = useState(1)
  const [pageSize, setPageSize] = useState<number>(DEFAULT_PAGE_SIZE)
  useMobileDefaultPageSize(setPageSize)
  const [dayFilter, setDayFilter] = useState<5 | 6 | null>(null)
  const filteredRows = useMemo(
    () => (dayFilter ? rows.filter((r) => r.currentStreak === dayFilter) : rows),
    [rows, dayFilter],
  )
  const totalPages = Math.max(1, Math.ceil(filteredRows.length / pageSize))
  useEffect(() => {
    if (page > totalPages) setPage(totalPages)
  }, [page, totalPages])
  useEffect(() => { setPage(1) }, [dayFilter])
  const pageStart = (page - 1) * pageSize
  const visibleRows = filteredRows.slice(pageStart, pageStart + pageSize)
  const day6 = rows.filter((r) => r.currentStreak === 6).length
  const day5 = rows.filter((r) => r.currentStreak === 5).length
  return (
    <div className="bg-white border border-gray-200 rounded-xl overflow-hidden">
      <div className="flex items-center justify-between px-4 py-3 border-b border-gray-200 flex-wrap gap-2">
        <div className="flex items-center gap-3">
          <button
            onClick={() => setExpanded((v) => !v)}
            className={`${TAP_MD} text-gray-500 hover:text-gray-800`}
            aria-label={expanded ? 'Collapse' : 'Expand'}
          >
            {expanded ? '▾' : '▸'}
          </button>
          <h2 className="text-base font-semibold text-gray-900">7th-Day Duty Warning</h2>
          <span className="text-sm text-gray-500">
            {dayFilter ? `${filteredRows.length} of ${rows.length}` : rows.length}
          </span>
          {filteredRows.length > 0 && (
            <button
              onClick={() => exportRowsToXlsx(
                '7th-day-duty-warning',
                '7th-Day Duty Warning',
                ['Day', 'Last duty', 'Shift', 'Guard', 'Code', 'Detachment', 'SA'],
                filteredRows.map((r) => [
                  `Day ${r.currentStreak}`,
                  r.latestWorkDate,
                  r.shift ?? '',
                  r.guardName,
                  r.guardCode ?? '',
                  r.detachmentName,
                  r.saName ?? '',
                ]),
              )}
              className={`${TAP_MD} text-xs text-blue-600 hover:underline`}
            >
              Export Excel
            </button>
          )}
        </div>
        {rows.length > 0 && (
          <div className="flex items-center gap-1.5 flex-wrap text-xs">
            <button
              onClick={() => setDayFilter(null)}
              className={`${TAP_MD} font-medium px-2 py-0.5 rounded-full border transition ${
                dayFilter === null
                  ? 'bg-gray-900 text-white border-gray-900'
                  : 'bg-white text-gray-700 border-gray-300 hover:bg-gray-50'
              }`}
            >
              All
            </button>
            {day6 > 0 && (
              <button
                onClick={() => setDayFilter(dayFilter === 6 ? null : 6)}
                className={`${TAP_MD} font-medium px-2 py-0.5 rounded-full border transition bg-red-100 text-red-700 border-red-300 ${
                  dayFilter === 6 ? 'ring-2 ring-offset-1 ring-blue-500' : 'opacity-80 hover:opacity-100'
                }`}
              >
                6th day: {day6}
              </button>
            )}
            {day5 > 0 && (
              <button
                onClick={() => setDayFilter(dayFilter === 5 ? null : 5)}
                className={`${TAP_MD} font-medium px-2 py-0.5 rounded-full border transition bg-amber-100 text-amber-700 border-amber-300 ${
                  dayFilter === 5 ? 'ring-2 ring-offset-1 ring-blue-500' : 'opacity-80 hover:opacity-100'
                }`}
              >
                5th day: {day5}
              </button>
            )}
            {filteredRows.length > pageSize && (
              <button
                onClick={() => { setPageSize(filteredRows.length); setPage(1) }}
                className={`${TAP_MD} text-xs text-blue-600 hover:underline ml-1`}
              >
                View all ({filteredRows.length})
              </button>
            )}
            {pageSize > DEFAULT_PAGE_SIZE && filteredRows.length > DEFAULT_PAGE_SIZE && (
              <button
                onClick={() => setPageSize(DEFAULT_PAGE_SIZE)}
                className={`${TAP_MD} text-xs text-gray-500 hover:underline ml-1`}
              >
                Paginate
              </button>
            )}
          </div>
        )}
      </div>
      {expanded && (
        rows.length === 0 ? (
          <p className="px-4 py-6 text-sm text-gray-500">{emptyText}</p>
        ) : (
        <div className="overflow-x-auto overflow-auto overscroll-contain max-h-[70dvh]">
          <table className="text-sm table-fixed">
            <thead className="bg-gray-50 text-xs uppercase tracking-wider text-gray-600 sticky top-0 z-10 [&_th]:bg-gray-50 [&_th]:shadow-[inset_0_-1px_0_#e5e7eb]">
              <tr>
                <th className="px-2 sm:px-3 py-2 text-left w-44">Day</th>
                <th className="px-2 sm:px-3 py-2 text-left w-32">Last duty</th>
                <th className="px-2 sm:px-3 py-2 text-left w-56">Guard</th>
                <th className="hidden md:table-cell px-3 py-2 text-left w-80">Detachment</th>
                <th className="hidden lg:table-cell px-3 py-2 text-left w-44">SA</th>
                <th className="px-2 sm:px-3 py-2 text-left w-20">Detail</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-gray-100">
              {visibleRows.map((r) => {
                const urgent = r.currentStreak === 6
                const consecutiveHref = `/dashboard/employees/${r.guardId}/consecutive-duty?around=${r.latestWorkDate}`
                return (
                  <tr key={r.guardId} className="hover:bg-gray-50">
                    <td className="px-2 sm:px-3 py-2 whitespace-nowrap align-top">
                      <span className={`inline-flex text-xs font-semibold px-2 py-0.5 rounded-full border ${
                        urgent
                          ? 'bg-red-100 text-red-700 border-red-300'
                          : 'bg-amber-100 text-amber-700 border-amber-300'
                      }`}>
                        Day {r.currentStreak}
                      </span>
                    </td>
                    <td className="px-2 sm:px-3 py-2 whitespace-nowrap text-gray-700 align-top">
                      <div>{r.latestWorkDate}</div>
                      {r.shift && <div className="text-xs text-gray-500">{r.shift}</div>}
                    </td>
                    <td className="px-2 sm:px-3 py-2 align-top">
                      <Link
                        href={`/dashboard/employees/${r.guardId}/deviations`}
                        className={`${TAP_MD} inline-flex items-center md:inline font-medium text-gray-900 hover:underline`}
                      >
                        {r.guardName}
                      </Link>
                      {r.guardCode && <div className="text-xs text-gray-500">{r.guardCode}</div>}
                      <div className="md:hidden text-xs text-gray-500 mt-0.5">{r.detachmentName}</div>
                      {r.saName && <div className="lg:hidden text-xs text-gray-400">SA: {r.saName}</div>}
                    </td>
                    <td className="hidden md:table-cell px-3 py-2 text-gray-700 align-top">{r.detachmentName}</td>
                    <td className="hidden lg:table-cell px-3 py-2 whitespace-nowrap text-gray-700 align-top">{r.saName ?? '—'}</td>
                    <td className="px-2 sm:px-3 py-2 align-top">
                      <div className="flex flex-col items-start gap-1.5">
                        <Link href={consecutiveHref} className={`${TAP_MD} block text-xs font-medium text-blue-600 hover:text-blue-700 whitespace-nowrap`}>
                          View
                        </Link>
                        {canRecordAt(writableDetachmentIds, r.detachmentId) && (
                          <DeviationActionMenu
                            isAdmin={canApprove}
                            actions={r.actions}
                            payload={{
                              deviationKey: `warning:duty:${r.guardId}:${r.latestWorkDate}`,
                              guardId: r.guardId,
                              detachmentId: r.detachmentId,
                              // The latest work date in the key; the database re-derives the 5th/6th-day streak from it.
                              rowDate: r.latestWorkDate,
                              clientKind,
                            }}
                          />
                        )}
                      </div>
                    </td>
                  </tr>
                )
              })}
            </tbody>
          </table>
          <div className="flex flex-wrap items-center justify-between gap-2 px-4 py-2 bg-gray-50 border-t border-gray-200 text-xs text-gray-600">
            <div className="flex items-center gap-3">
              <span>
                {pageStart + 1}–{Math.min(pageStart + pageSize, filteredRows.length)} of {filteredRows.length}
              </span>
              <label className="flex items-center gap-1.5">
                <span>Rows per page:</span>
                <select
                  value={pageSize}
                  onChange={(e) => { setPageSize(Number(e.target.value)); setPage(1) }}
                  className={`${TAP_SELECT_MD} px-1.5 py-0.5 rounded border border-gray-300 bg-white`}
                >
                  {PAGE_SIZE_OPTIONS.map((n) => (
                    <option key={n} value={n}>{n}</option>
                  ))}
                </select>
              </label>
            </div>
            {totalPages > 1 && (
              <div className="flex items-center gap-1">
                <button onClick={() => setPage(1)} disabled={page === 1}
                  className={`${TAP_MD} px-2 py-1 rounded border border-gray-300 bg-white hover:bg-gray-100 disabled:opacity-40 disabled:cursor-not-allowed`}
                  aria-label="First page">«</button>
                <button onClick={() => setPage((p) => Math.max(1, p - 1))} disabled={page === 1}
                  className={`${TAP_MD} px-2 py-1 rounded border border-gray-300 bg-white hover:bg-gray-100 disabled:opacity-40 disabled:cursor-not-allowed`}
                  aria-label="Previous page">‹</button>
                <span className="px-2">Page {page} of {totalPages}</span>
                <button onClick={() => setPage((p) => Math.min(totalPages, p + 1))} disabled={page === totalPages}
                  className={`${TAP_MD} px-2 py-1 rounded border border-gray-300 bg-white hover:bg-gray-100 disabled:opacity-40 disabled:cursor-not-allowed`}
                  aria-label="Next page">›</button>
                <button onClick={() => setPage(totalPages)} disabled={page === totalPages}
                  className={`${TAP_MD} px-2 py-1 rounded border border-gray-300 bg-white hover:bg-gray-100 disabled:opacity-40 disabled:cursor-not-allowed`}
                  aria-label="Last page">»</button>
              </div>
            )}
          </div>
        </div>
        )
      )}
    </div>
  )
}


const ACCENT_CLASSES: Record<'rose' | 'amber' | 'indigo', { badge: string; count: string }> = {
  rose:   { badge: 'bg-rose-100 text-rose-700',     count: 'text-rose-700' },
  amber:  { badge: 'bg-amber-100 text-amber-700',   count: 'text-amber-700' },
  indigo: { badge: 'bg-indigo-100 text-indigo-700', count: 'text-indigo-700' },
}

function TopNGuardsCard<K extends string>({
  titleSuffix,
  unit,
  accent,
  board,
  n,
  onChangeN,
  emptyText,
  kindFilter,
  onKindFilterChange,
  kindCounts,
  kindLabels,
}: {
  titleSuffix: string
  unit: string
  accent: keyof typeof ACCENT_CLASSES
  /** The database's top-100 guards for the selected kind ('*' = all) and the distinct-guard count behind "of N". */
  board: { guard_count: number; top: NcLeader[] }
  n: number
  onChangeN: (n: number) => void
  emptyText: string
  kindFilter: K | null
  onKindFilterChange: (k: K | null) => void
  kindCounts: Record<string, number>
  kindLabels: Record<K, string>
}) {
  const visible = board.top.slice(0, Math.max(1, n))
  const accentCls = ACCENT_CLASSES[accent]
  const sortedKinds = (Object.entries(kindCounts) as [K, number][])
    .filter(([k, c]) => c > 0 || k === kindFilter)
    .sort((a, b) => b[1] - a[1])
  return (
    <div className="bg-white border border-gray-200 rounded-xl p-3 sm:p-4 flex flex-col">
      <div className="flex items-baseline justify-between gap-2 mb-2 flex-wrap">
        <h2 className="text-sm font-semibold text-gray-900 flex items-center gap-1.5 flex-wrap">
          <span>Top</span>
          <input
            type="number"
            min={1}
            max={100}
            value={n}
            onChange={(e) => {
              const v = Number(e.target.value)
              if (Number.isFinite(v) && v >= 1) onChangeN(Math.min(100, Math.floor(v)))
            }}
            className={`${TAP_MD} w-14 px-1.5 py-0.5 rounded border border-gray-300 text-base md:text-sm font-semibold`}
            aria-label={`Number of guards to show — ${titleSuffix}`}
          />
          <span>guards {titleSuffix}</span>
        </h2>
        {board.guard_count > 0 && (
          <span className="text-xs font-normal text-gray-500">of {board.guard_count}</span>
        )}
      </div>
      {sortedKinds.length > 0 && (
        <div className="flex items-center gap-1.5 flex-wrap mb-3 pb-3 border-b border-gray-100">
          <button
            onClick={() => onKindFilterChange(null)}
            className={`${TAP_MD} text-xs font-medium px-2 py-0.5 rounded-full border transition ${
              kindFilter === null
                ? 'bg-gray-900 text-white border-gray-900'
                : 'bg-white text-gray-700 border-gray-300 hover:bg-gray-50'
            }`}
          >
            All
          </button>
          {sortedKinds.map(([k, count]) => {
            const selected = kindFilter === k
            return (
              <button
                key={k}
                onClick={() => onKindFilterChange(selected ? null : k)}
                className={`${TAP_MD} text-xs font-medium px-2 py-0.5 rounded-full border transition ${
                  selected
                    ? `${KIND_BADGE_CLASSES[k] ?? 'bg-gray-100 text-gray-700 border-gray-300'} ring-2 ring-offset-1 ring-blue-500`
                    : `${KIND_BADGE_CLASSES[k] ?? 'bg-gray-100 text-gray-700 border-gray-300'} opacity-80 hover:opacity-100`
                }`}
                title={`${selected ? `Clear ${kindLabels[k]} filter` : `Filter to ${kindLabels[k]}`}${k === 'lacking' ? ` (${UIR_LACKING_TOOLTIP})` : ''}`}
              >
                {kindLabels[k]}: {count}
              </button>
            )
          })}
        </div>
      )}
      {visible.length === 0 ? (
        <p className="text-sm text-gray-500">{emptyText}</p>
      ) : (
        <ol className="space-y-1">
          {visible.map((g, i) => (
            <li key={g.guard_id}>
              <Link
                href={`/dashboard/employees/${g.guard_id}/deviations`}
                className={`${TAP_MD} flex items-center justify-between text-sm gap-3 -mx-2 px-2 py-1 rounded-lg hover:bg-gray-50 transition-colors`}
                title={`View all deviations for ${g.name ?? '(unknown)'}`}
              >
                <div className="flex items-center gap-2.5 min-w-0">
                  <span className={`inline-flex items-center justify-center w-6 h-6 rounded-full text-xs font-semibold flex-none ${accentCls.badge}`}>
                    {i + 1}
                  </span>
                  <div className="min-w-0">
                    <div className="font-medium text-gray-900 truncate">{g.name ?? '(unknown)'}</div>
                    <div className="text-xs text-gray-500 truncate">
                      {g.code ? `${g.code} · ` : ''}{g.det}
                    </div>
                  </div>
                </div>
                <span className={`text-sm font-semibold whitespace-nowrap ${accentCls.count}`}>
                  {g.count} {unit}{g.count !== 1 ? 's' : ''}
                </span>
              </Link>
            </li>
          ))}
        </ol>
      )}
    </div>
  )
}

/** "View all" is offered only up to the largest page size; bigger sets use Export. */
const VIEW_ALL_MAX = PAGE_SIZE_OPTIONS[PAGE_SIZE_OPTIONS.length - 1]
const sameCursor = (a: NcCursor | null, b: NcCursor) =>
  !!a && a.row_date === b.row_date && a.row_at === b.row_at && a.row_uid === b.row_uid

function DeviationSection<K extends string>({
  title,
  initialPage,
  categoryTotal,
  labelMap,
  emptyText,
  kindFilter,
  onKindFilterChange,
  category,
  canApprove,
  writableDetachmentIds,
  filters,
}: {
  title: string
  /** Page 1 (10 rows) as the server rendered it for the current filters. */
  initialPage: DeviationPage
  /** The table's whole set (no kind pill), for the "x of y" header. */
  categoryTotal: number
  labelMap: Record<K, string>
  emptyText: string
  kindFilter: K | null
  onKindFilterChange: (k: K | null) => void
  category: NcCategory
  canApprove: boolean
  writableDetachmentIds: string[] | null
  filters: PageFilters
}) {
  const [expanded, setExpanded] = useState(true)
  const [page, setPage] = useState(1)
  const [pageSize, setPageSize] = useState<number>(DEFAULT_PAGE_SIZE)
  useMobileDefaultPageSize(setPageSize)
  // The last answer of the page action (null while the table shows the server's page 1), with the scope (kind pill + filters) it
  // was loaded for: rows are only ever shown under the scope they belong to (#1758).
  const [fetched, setFetched] = useState<{ page: DeviationPage; scope: string } | null>(null)
  const [busy, setBusy] = useState(false)
  const [loadNotice, setLoadNotice] = useState<string | null>(null)
  const [notesMissing, setNotesMissing] = useState(false)
  const [exporting, setExporting] = useState<number | null>(null)
  const [exportError, setExportError] = useState<string | null>(null)
  const requestId = useRef(0)

  // A new kind pill starts at page 1 (adjusted while rendering so the fetch below never runs for a stale page).
  const [prevKind, setPrevKind] = useState(kindFilter)
  if (prevKind !== kindFilter) {
    setPrevKind(kindFilter)
    setPage(1)
  }

  // Page 1, no pill and a size the server's first 10 rows cover (5 on a phone, 10): shown straight from the server render,
  // no round-trip. Anything else is fetched.
  const isDefault = page === 1 && kindFilter === null && pageSize <= DEFAULT_PAGE_SIZE
  const initialView = useMemo<DeviationPage>(
    () => ({ total: initialPage.total, rows: initialPage.rows.slice(0, pageSize) }),
    [initialPage, pageSize],
  )
  // Another page or page size of the SAME scope keeps the previous rows (dimmed) while it loads; another kind pill or filter
  // never does. The server's page 1 belongs to the no-pill scope only.
  const scope = `${kindFilter ?? ''}|${JSON.stringify(filters)}`
  const fetchedHere = fetched && fetched.scope === scope ? fetched.page : null
  const basis = isDefault ? initialView : (fetchedHere ?? (kindFilter === null ? initialView : null))
  // No rows for this scope yet: loading, or (once the request failed) an empty state beside the retry notice.
  const awaiting = basis === null
  const view = basis ?? NO_ROWS
  const total = view.total

  // Fetch the current page whenever the request changes — and whenever fresh server props arrive (`initialPage` is a new
  // object after every server render, e.g. the revalidate behind a reason / for-discipline / approve), so a table that is not
  // on its default state shows the new action instead of the cached page. A response that is not the latest request is dropped.
  useEffect(() => {
    if (isDefault) {
      requestId.current += 1
      setFetched(null)
      setBusy(false)
      setLoadNotice(null)
      setNotesMissing(false)
      return
    }
    const id = ++requestId.current
    setBusy(true)
    setLoadNotice(null)
    loadNonCompliancePage({
      ...filters,
      category,
      kind: kindFilter,
      offset: (page - 1) * pageSize,
      limit: pageSize,
    })
      .then((res) => {
        if (id !== requestId.current) return
        setBusy(false)
        if ('error' in res) {
          setLoadNotice(res.error)
          return
        }
        setLoadNotice(null)
        setNotesMissing(!!res.data.actionsUnavailable)
        setFetched({ page: { total: res.data.total, rows: res.data.rows }, scope })
      })
      .catch((e) => {
        if (id !== requestId.current) return
        setBusy(false)
        addBreadcrumbLazy('action.rejected', 'noncompliance:page')
        setLoadNotice(actionFailureText(e, `Couldn't load this table — reload and try again.`))
      })
  }, [isDefault, page, pageSize, kindFilter, category, filters, initialPage, scope])

  const totalPages = Math.max(1, Math.ceil(total / pageSize))
  // The set shrank under the current page (another filter, or rows left): snap to the last page, which refetches.
  useEffect(() => {
    if (!busy && !awaiting && page > totalPages) setPage(totalPages)
  }, [busy, awaiting, page, totalPages])
  const pageStart = (page - 1) * pageSize

  async function exportExcel() {
    if (exporting !== null) return
    setExportError(null)
    setExporting(0)
    try {
      // Keyset batches: each starts strictly after the previous batch's last row, so a row that stays eligible is exported
      // exactly once even if others join or leave while this runs.
      const collected: ExportRow[] = []
      let after: NcCursor | null = null
      for (;;) {
        const res = await exportNonComplianceBatch({ ...filters, category, kind: kindFilter, after })
        if ('error' in res) throw new Error('export batch failed')
        collected.push(...res.data.rows)
        setExporting(collected.length)
        const next = res.data.next
        if (!next) break
        if (sameCursor(after, next)) throw new Error('export cursor did not advance')
        after = next
      }
      const headers = ['Date', 'Time', 'Shift', 'Type', 'Guard', 'Code', 'Detachment', 'SA', 'Detail']
      const data = collected.map((r) => [
        r.date,
        r.time ?? '',
        r.shift ?? '',
        r.badgeLabel ?? labelMap[r.kind as K] ?? r.kind,
        r.guardName ?? '',
        r.guardCode ?? '',
        r.detachmentName,
        r.saName ?? '',
        r.detail && r.detail !== 'View' ? r.detail : '',
      ])
      await exportRowsToXlsx(title.toLowerCase().replace(/\s+/g, '-'), title, headers, data)
    } catch (e) {
      addBreadcrumbLazy('action.rejected', 'noncompliance:export')
      setExportError(actionFailureText(e, failedText('Export')))
    } finally {
      setExporting(null)
    }
  }

  return (
    <div className="bg-white border border-gray-200 rounded-xl overflow-hidden">
      <div className="flex items-center justify-between px-4 py-3 border-b border-gray-200">
        <div className="flex items-center gap-3">
          <button
            onClick={() => setExpanded((v) => !v)}
            className={`${TAP_MD} text-gray-500 hover:text-gray-800`}
            aria-label={expanded ? 'Collapse' : 'Expand'}
          >
            {expanded ? '▾' : '▸'}
          </button>
          <h2 className="text-base font-semibold text-gray-900">{title}</h2>
          <span className="text-sm text-gray-500">
            {awaiting ? '…' : kindFilter ? `${total} of ${categoryTotal}` : total}
          </span>
          {kindFilter && (
            <span className={`text-xs font-medium px-2 py-0.5 rounded-full border ${KIND_BADGE_CLASSES[kindFilter] ?? 'bg-gray-100 text-gray-700 border-gray-300'}`}>
              Filtered: {labelMap[kindFilter]}
              <button
                onClick={() => onKindFilterChange(null)}
                className={`${TAP_MD} ml-1 text-current hover:underline`}
                aria-label="Clear filter"
              >
                ×
              </button>
            </span>
          )}
        </div>
        <div className="flex items-center gap-3">
          {total > pageSize && total <= VIEW_ALL_MAX && (
            <button
              onClick={() => { setPageSize(total); setPage(1) }}
              className={`${TAP_MD} text-xs text-blue-600 hover:underline`}
            >
              View all ({total})
            </button>
          )}
          {pageSize > DEFAULT_PAGE_SIZE && total > DEFAULT_PAGE_SIZE && (
            <button
              onClick={() => setPageSize(DEFAULT_PAGE_SIZE)}
              className={`${TAP_MD} text-xs text-gray-500 hover:underline`}
            >
              Paginate
            </button>
          )}
          {categoryTotal > 0 && (
            <button
              onClick={exportExcel}
              disabled={exporting !== null}
              className={`${TAP_MD} text-xs text-blue-600 hover:underline disabled:opacity-60 disabled:no-underline`}
            >
              {exporting !== null ? `Exporting ${exporting}…` : 'Export Excel'}
            </button>
          )}
        </div>
      </div>
      {exportError && (
        <p role="alert" className="px-4 py-2 text-sm text-amber-800 bg-amber-50 border-b border-amber-200">{exportError}</p>
      )}
      {loadNotice && (
        <p role="alert" className="px-4 py-2 text-sm text-amber-800 bg-amber-50 border-b border-amber-200">{loadNotice}</p>
      )}
      {notesMissing && !loadNotice && (
        <p role="status" className="px-4 py-2 text-sm text-amber-800 bg-amber-50 border-b border-amber-200">
          Some details are missing — the deviation notes didn&apos;t load. Reload to fill them in.
        </p>
      )}
      {expanded && (
        categoryTotal === 0 ? (
          <p className="px-4 py-6 text-sm text-gray-500">{emptyText}</p>
        ) : awaiting ? (
          <p role="status" aria-busy={busy || !loadNotice} className="px-4 py-6 text-sm text-gray-500">
            {busy || !loadNotice ? 'Loading…' : 'No rows to show — this table did not load.'}
          </p>
        ) : total === 0 && !busy ? (
          <p className="px-4 py-6 text-sm text-gray-500">No rows match the active filter.</p>
        ) : (
          <div
            aria-busy={busy}
            className={`overflow-x-auto overflow-auto overscroll-contain max-h-[70dvh] transition-opacity ${busy ? 'opacity-60' : ''}`}
          >
            <table className="text-sm table-fixed">
              <thead className="bg-gray-50 text-xs uppercase tracking-wider text-gray-600 sticky top-0 z-10 [&_th]:bg-gray-50 [&_th]:shadow-[inset_0_-1px_0_#e5e7eb]">
                <tr>
                  <th className="px-2 sm:px-3 py-2 text-left w-44">Type</th>
                  <th className="px-2 sm:px-3 py-2 text-left w-32">Date</th>
                  <th className="px-2 sm:px-3 py-2 text-left w-56">Guard</th>
                  <th className="hidden md:table-cell px-3 py-2 text-left w-80">Detachment</th>
                  <th className="hidden lg:table-cell px-3 py-2 text-left w-44">SA</th>
                  <th className="px-2 sm:px-3 py-2 text-left w-20">Detail</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-gray-100">
                {view.rows.map((r) => (
                  <tr key={r.rowUid ?? r.id} className="hover:bg-gray-50">
                    <td className="px-2 sm:px-3 py-2 whitespace-nowrap align-top">
                      <span className={`inline-flex text-xs font-medium px-2 py-0.5 rounded-full border ${KIND_BADGE_CLASSES[r.kind] ?? 'bg-gray-100 text-gray-700 border-gray-300'}`}>
                        {r.badgeLabel ?? labelMap[r.kind as K]}
                      </span>
                    </td>
                    <td className="px-2 sm:px-3 py-2 whitespace-nowrap text-gray-700 align-top">
                      <div>{r.date}</div>
                      {(r.time || r.shift) && (
                        <div className="text-xs text-gray-500">
                          {r.time}{r.time && r.shift ? ' · ' : ''}{r.shift}
                        </div>
                      )}
                    </td>
                    <td className="px-2 sm:px-3 py-2 align-top">
                      {r.guardName ? (
                        <Fragment>
                          {r.guardId ? (
                            <Link
                              href={`/dashboard/employees/${r.guardId}/deviations`}
                              className={`${TAP_MD} inline-flex items-center md:inline font-medium text-gray-900 hover:underline`}
                            >
                              {r.guardName}
                            </Link>
                          ) : (
                            <div className="font-medium text-gray-900">{r.guardName}</div>
                          )}
                          {r.guardCode && <div className="text-xs text-gray-500">{r.guardCode}</div>}
                          <div className="md:hidden text-xs text-gray-500 mt-0.5">{r.detachmentName}</div>
                          {r.saName && <div className="lg:hidden text-xs text-gray-400">SA: {r.saName}</div>}
                          {r.detail && (
                            <div className="sm:hidden text-xs text-gray-600 mt-0.5">
                              {r.href ? (
                                <Link href={r.href} className={`${TAP_MD} inline-flex items-center md:inline text-blue-600 hover:underline`}>
                                  {r.detail}
                                </Link>
                              ) : (
                                r.detail
                              )}
                            </div>
                          )}
                        </Fragment>
                      ) : (
                        <Fragment>
                          <span className="text-gray-400">—</span>
                          <div className="md:hidden text-xs text-gray-500 mt-0.5">{r.detachmentName}</div>
                          {r.detail && <div className="sm:hidden text-xs text-gray-600 mt-0.5">{r.detail}</div>}
                        </Fragment>
                      )}
                    </td>
                    <td className="hidden md:table-cell px-3 py-2 text-gray-700 align-top">{r.detachmentName}</td>
                    <td className="hidden lg:table-cell px-3 py-2 whitespace-nowrap text-gray-700 align-top">{r.saName ?? '—'}</td>
                    <td className="px-2 sm:px-3 py-2 text-gray-600 align-top">
                      <div className="flex flex-col items-start gap-1.5">
                        {r.href ? (
                          <Link
                            href={r.href}
                            className={`${TAP_MD} block text-xs font-medium text-blue-600 hover:text-blue-700 whitespace-nowrap`}
                            title={r.detail && r.detail !== 'View' ? r.detail : undefined}
                          >
                            View
                          </Link>
                        ) : (
                          <span className="text-xs text-gray-400">—</span>
                        )}
                        {canRecordAt(writableDetachmentIds, r.detachmentId) && (
                          <DeviationActionMenu
                            isAdmin={canApprove}
                            actions={r.actions}
                            payload={{
                              deviationKey: r.id,
                              guardId: r.guardId,
                              detachmentId: r.detachmentId,
                              rowDate: r.date,
                              clientKind: filters.clientKind,
                            }}
                          />
                        )}
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
            <div className="flex flex-wrap items-center justify-between gap-2 px-4 py-2 bg-gray-50 border-t border-gray-200 text-xs text-gray-600">
              <div className="flex items-center gap-3">
                <span>
                  {pageStart + 1}–{Math.min(pageStart + pageSize, total)} of {total}
                </span>
                <label className="flex items-center gap-1.5">
                  <span>Rows per page:</span>
                  <select
                    value={pageSize}
                    onChange={(e) => {
                      setPageSize(Number(e.target.value))
                      setPage(1)
                    }}
                    className={`${TAP_SELECT_MD} px-1.5 py-0.5 rounded border border-gray-300 bg-white`}
                  >
                    {PAGE_SIZE_OPTIONS.map((n) => (
                      <option key={n} value={n}>{n}</option>
                    ))}
                  </select>
                </label>
              </div>
              {totalPages > 1 && (
                <div className="flex items-center gap-1">
                  <button
                    onClick={() => setPage(1)}
                    disabled={page === 1}
                    className={`${TAP_MD} px-2 py-1 rounded border border-gray-300 bg-white hover:bg-gray-100 disabled:opacity-40 disabled:cursor-not-allowed`}
                    aria-label="First page"
                  >
                    «
                  </button>
                  <button
                    onClick={() => setPage((p) => Math.max(1, p - 1))}
                    disabled={page === 1}
                    className={`${TAP_MD} px-2 py-1 rounded border border-gray-300 bg-white hover:bg-gray-100 disabled:opacity-40 disabled:cursor-not-allowed`}
                    aria-label="Previous page"
                  >
                    ‹
                  </button>
                  <span className="px-2">
                    Page {page} of {totalPages}
                  </span>
                  <button
                    onClick={() => setPage((p) => Math.min(totalPages, p + 1))}
                    disabled={page === totalPages}
                    className={`${TAP_MD} px-2 py-1 rounded border border-gray-300 bg-white hover:bg-gray-100 disabled:opacity-40 disabled:cursor-not-allowed`}
                    aria-label="Next page"
                  >
                    ›
                  </button>
                  <button
                    onClick={() => setPage(totalPages)}
                    disabled={page === totalPages}
                    className={`${TAP_MD} px-2 py-1 rounded border border-gray-300 bg-white hover:bg-gray-100 disabled:opacity-40 disabled:cursor-not-allowed`}
                    aria-label="Last page"
                  >
                    »
                  </button>
                </div>
              )}
            </div>
          </div>
        )
      )}
    </div>
  )
}
