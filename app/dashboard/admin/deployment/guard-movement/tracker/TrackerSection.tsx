'use client'

import { Fragment, useState, useEffect, useMemo } from 'react'
import { useDisplayPrefs } from '@/components/settings/DisplayPrefsProvider'
import { densityPadY } from '@/lib/ui/density'
import { useTableState } from '../useTableState'
import { sortTrackerRows } from './sort'
import { Pagination, PlainTh, SortableTh } from '@/components/movements/TableControls'
import type { SortState } from '@/lib/movements/sort-state'
import Link from 'next/link'
import type { Row } from '../GuardMovementSection'
import { ReasonCell } from '@/components/movements/ReasonCell'
import { RolePill } from '@/components/movements/RolePill'
import { RemarksCell } from '@/components/movements/RemarksCell'
import { fmtDateRangeParts, isPrintableForReviewRow } from '@/lib/movements/format'
import MovementChip from '@/components/movements/MovementChip'
import SystemFiledBadge from '@/components/movements/SystemFiledBadge'
import type { ModalGuard } from '@/lib/movements/modal-guard'
import MovementViewSheet from '@/components/movements/MovementViewSheet'
import MovementMobileCardList, { newGuardsPrimary } from '@/components/movements/MovementMobileCardList'
import MovementDetailsBody from '@/components/movements/MovementDetailsBody'
import { REQUEST_TYPE_SHORT, showsAwolChip } from './bucket'
import { dateLines, daysSince, displayMovementType, fmtLongDate, hasNoRecord, isBulkSelectable, wasLine } from './row-display'
import { formatNoticeSequence } from '@/lib/awol/links'
import CoverageCell from '../CoverageCell'
import MovementRowActions from '@/components/movements/MovementRowActions'
import { PhoneNumber } from '@/components/PhoneNumber'
import { supervisorNowAt } from '@/lib/movements/supervisor-site'
import { isAutoFiledResignation, isSystemFiledImportReturn } from '@/lib/movements/system-filed'
import { SYSTEM_ACTOR_ID } from '@/lib/system-actor'
import type { MovementStatus } from '@/lib/movements/status-transitions'
import type { CardCols } from '@/lib/use-card-columns'
import type { BackfillTarget } from './backfill'
import { TAP_MD, TAP_ROW_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'
import { PhtDateTime } from '@/components/datetime/PhtDateTime'

const BASE = '/dashboard/admin/deployment/guard-movement'
const EMPLOYEES_BASE = '/dashboard/admin/human-resources/employees'

const TONE_TEXT: Record<string, string> = {
  green:  'text-green-700',
  amber:  'text-amber-700',
  orange: 'text-orange-700',
  red:    'text-red-700',
  violet: 'text-violet-700',
}

const PAGE_SIZE_OPTIONS = [10, 25, 50, 100, 250]

// Column width ratios (the px values only set the proportions; they are rendered as a percentage of
// the active total, so the table always fills its box). New Guards has no Coverage column, so it
// drops the 8th entry. They sum to the table's 1,036 px minimum (the content box at 1,366 px with the sidebar open is 1,038), so the Guard and Detachment columns keep room for a
// ~16-character word at the narrowest width (the table has no photo: the name link names the guard).
const COL_WIDTHS = [141, 189, 133, 115, 66, 77, 100, 96, 119]
const TABLE_MIN_WIDTH = 1036

function guardOf(r: Row): ModalGuard {
  return { id: r.guard_id, full_name: r.guard_name, guard_code: r.guard_code, guard_position: r.guard_position, detachment_id: r.detachment_id }
}

export default function TrackerSection({
  title,
  storageKey,
  rows,
  sort,
  onSort,
  expanded,
  tone,
  onChipClick,
  onQuickFile,
  tab,
  view = 'cards',
  columns = 2,
  overdueActions = false,
  canEdit = true,
  canActOnAutoFiledResignation = false,
  isSuperAdmin = false,
  emptyMessage = 'No guards in this category.',
  selectedIds,
  onToggleSelect,
  onSelectAll,
  onBackfill,
  onShowAll,
  hideHeader = false,
  selectMode = false,
  today,
}: {
  title: string
  /** Stable key for persisting this section's per-page choice in localStorage.
   *  Also used as the section's DOM id (`out-<storageKey>`) for card anchors. */
  storageKey: string
  rows: Row[]
  /** Active client-side sort (held in the tab content's React state). */
  sort: SortState
  /** Header-click handler — cycles the shared sort state. */
  onSort: (sortKey: string) => void
  expanded: boolean
  tone: 'green' | 'amber' | 'red' | 'orange' | 'violet'
  onChipClick?: (guard: ModalGuard, type: string) => void
  /** tracker only — called to open the quick-file modal for a guard from this section.
   *  Absent on non-tracker consumers → new menu items never appear. */
  onQuickFile?: (guard: ModalGuard, kind: 'movement' | 'request', prefillType?: string) => void
  /** Which tab context this section lives in — drives Actions menu item visibility. */
  tab: 'out-guards' | 'new-guards'
  /** Resolved view mode from useTableView — 'cards' (phones default) or 'table'. */
  view?: 'cards' | 'table'
  /** Number of desktop card columns (1/2/3). Forwarded to MovementMobileCardList. */
  columns?: CardCols
  /** Out Guards "Needs action" rows: show the nudge note under the action buttons. */
  overdueActions?: boolean
  /** Whether admin can edit movements — defaults to true. */
  canEdit?: boolean
  /** Whether the viewer may act on a Resignation the nightly run filed. Absent = no (fail closed). */
  canActOnAutoFiledResignation?: boolean
  /** Whether the current user is a super admin — drives the Delete action. */
  isSuperAdmin?: boolean
  /** Empty-state copy for this section (mobile + desktop). */
  emptyMessage?: string
  /** Guard ids currently selected for the bulk bar. */
  selectedIds?: Set<string>
  /** Toggle-select callback; present only when canEdit. Only called for bulk-selectable rows. */
  onToggleSelect?: (target: BackfillTarget) => void
  /** Select / clear every bulk-selectable row in this group (header checkbox). */
  onSelectAll?: (targets: BackfillTarget[], select: boolean) => void
  /** Open the File-missing-record dialog for one status-only row. */
  onBackfill?: (target: BackfillTarget) => void
  /** "Show all N" — Out Guards footer; replaces Expand All. */
  onShowAll?: () => void
  /** The Out Guards group header is rendered by the tab content, not here. */
  hideHeader?: boolean
  /** Phone cards only: show the bulk-select checkboxes (the table keeps its own). */
  selectMode?: boolean
  /** Today's PHT date (YYYY-MM-DD), server-computed. Never derive from the clock here. */
  today: string
}) {
  const { tableDensity } = useDisplayPrefs()
  const padY = densityPadY(tableDensity, 'py-2.5')

  // Per-section rows-per-page, persisted to localStorage (SSR-safe: 25 on the server, hydrated after mount).
  const [pageSize, setPageSize] = useState(25)
  useEffect(() => {
    try {
      const n = Number(localStorage.getItem(`gm:per-page:${storageKey}`))
      if (PAGE_SIZE_OPTIONS.includes(n)) setPageSize(n)
    } catch { /* localStorage unavailable — stay on default */ }
  }, [storageKey])
  function persistPageSize(n: number) {
    setPageSize(n)
    try { localStorage.setItem(`gm:per-page:${storageKey}`, String(n)) } catch { /* ignore */ }
  }

  // Sort the already-loaded rows in the browser; the server's default order stands until a header is clicked.
  const sortedRows = useMemo(() => sortTrackerRows(rows, sort), [rows, sort])

  const { displayed, page, setPage, totalPages } = useTableState(sortedRows, { pageSize, expanded })
  const headerColor = TONE_TEXT[tone] ?? 'text-gray-700'
  const isOut = tab === 'out-guards'

  const paginationEl = (
    <Pagination
      page={page}
      totalPages={totalPages}
      setPage={setPage}
      hidden={expanded}
      pageSize={pageSize}
      setPageSize={persistPageSize}
      totalRows={rows.length}
      pageSizeOptions={PAGE_SIZE_OPTIONS}
      showControlsOnSinglePage
    />
  )
  // Footer (Out Guards and New Guards): "Show all N" (replaces Expand All) above the per-page control; Pagination
  // already prints "Showing a–b of N".
  const footerEl = !expanded && displayed.length < rows.length && onShowAll ? (
    <div className="flex items-center justify-end border-t border-gray-200 px-3.5 py-2 text-sm text-gray-600">
      <button type="button" onClick={onShowAll} className={cn(TAP_MD, 'font-semibold text-blue-700 hover:underline')}>
        Show all {rows.length}
      </button>
    </div>
  ) : null

  const [expandedRowId, setExpandedRowId] = useState<string | null>(null)
  const showCoverage = isOut
  const widths = showCoverage ? COL_WIDTHS : COL_WIDTHS.filter((_, i) => i !== 7)
  const TABLE_COL_COUNT = widths.length
  const widthsTotal = widths.reduce((a, b) => a + b, 0)

  function backfillTargetFor(r: Row): BackfillTarget {
    return {
      guardId: r.guard_id,
      guardName: r.guard_name,
      guardCode: r.guard_code,
      detachmentId: r.detachment_id,
      detachmentName: r.detachment_name,
      movementType: r.movement_type,
      outSince: r.out_since ?? null,
      prefillEffectiveDate: r.backfill?.effectiveDate ?? null,
      prefillSource: r.backfill?.source ?? null,
    }
  }

  const selectable = onToggleSelect ? displayed.filter(isBulkSelectable) : []
  const allSelected = selectable.length > 0 && selectable.every((r) => selectedIds?.has(r.guard_id))

  return (
    <section id={`out-${storageKey}`} className="scroll-mt-4">
      {!hideHeader && (
        <div className="flex items-center gap-2 mb-2">
          <h2 className={`text-sm font-semibold uppercase tracking-wide ${headerColor}`}>{title}</h2>
          <span className="text-xs text-gray-400">({rows.length})</span>
        </div>
      )}

      {/* Cards — phones default to this view; paginated with the same state as the table. */}
      {view === 'cards' && (
        <div>
          <MovementMobileCardList
            rows={displayed}
            emptyMessage={emptyMessage}
            tab={tab}
            canEdit={canEdit}
            canActOnAutoFiledResignation={canActOnAutoFiledResignation}
            isSuperAdmin={isSuperAdmin}
            isOverdue={overdueActions}
            onChipClick={onChipClick}
            onQuickFile={onQuickFile}
            columns={columns}
            selectMode={selectMode}
            selectedIds={selectedIds}
            onToggleSelect={onToggleSelect}
            onBackfill={onBackfill}
            today={today}
          />
          {footerEl}
          {paginationEl}
        </div>
      )}

      {view === 'table' && (rows.length === 0 ? (
        <div className="bg-white border border-gray-200 rounded-lg px-4 py-3 text-sm text-gray-600">
          {emptyMessage}
        </div>
      ) : (
        <div className="bg-white border border-gray-200 rounded-lg overflow-x-auto">
          {/* table-fixed + colgroup (percent widths over the active columns) so every group lines up and
              the table fills its box at any width; it only scrolls sideways below ~1,036 px. No sticky columns. */}
          <table className="text-sm w-full table-fixed" style={{ minWidth: `${TABLE_MIN_WIDTH}px` }}>
            <colgroup>
              {widths.map((w, i) => <col key={i} style={{ width: `${(w / widthsTotal) * 100}%` }} />)}
            </colgroup>
            <thead className="bg-gray-50 border-b border-gray-200">
              <tr>
                <SortableTh normalCase
                  label="Movement"
                  sortKey="movement"
                  currentSort={sort}
                  onSort={onSort}
                  className="align-bottom"
                  leading={onToggleSelect && onSelectAll && selectable.length > 0 ? (
                    <label className={cn(TAP_MD, 'inline-flex items-center')}>
                      {/* tap-ok: native checkbox — the wrapping <label> carries TAP_MD and forwards the tap */}
                      <input
                        type="checkbox"
                        aria-label="Select all"
                        checked={allSelected}
                        onChange={() => onSelectAll(selectable.map(backfillTargetFor), !allSelected)}
                        className="h-3.5 w-3.5 rounded border-gray-300 text-blue-600 focus:ring-blue-500"
                      />
                    </label>
                  ) : undefined}
                />
                <SortableTh normalCase label="Guard"      sortKey="name"       currentSort={sort} onSort={onSort} />
                <SortableTh normalCase label="Detachment" sortKey="detachment" currentSort={sort} onSort={onSort} />
                <SortableTh normalCase label="Date"       sortKey="start_date" currentSort={sort} onSort={onSort} />
                <PlainTh normalCase label="Reason" />
                <PlainTh normalCase label="Remarks" />
                <PlainTh normalCase label="Submitted / edited by" />
                {showCoverage && <PlainTh normalCase label="Coverage" />}
                <PlainTh normalCase label="Actions" />
              </tr>
            </thead>
            <tbody className="divide-y divide-gray-100">
              {displayed.map((r) => {
                const noRecord = hasNoRecord(r)
                const isExpanded = !noRecord && expandedRowId === r.id
                const detailsId = `gm-row-details-${r.id}`
                const rowKey = r.guard_id || r.id
                const awolChip = showsAwolChip(r)
                const chipType = awolChip ? 'awol_unverified' : displayMovementType(r)
                const was = wasLine(r)
                const dl = dateLines(r, today)
                const bulk = !!onToggleSelect && isBulkSelectable(r)
                const guard = guardOf(r)
                // Nudge note under the buttons (overdue movement rows): count + latest date.
                const note = overdueActions && r.id
                  ? (r.last_nudge?.at
                      ? <>Nudged {r.last_nudge.count ?? 1}× · last <PhtDateTime value={r.last_nudge.at} preset="medium" /></>
                      : r.nudge_unavailable ? 'Nudge history unavailable' : 'Not yet nudged')
                  : null
                return (
                <Fragment key={rowKey}>
                <tr
                  className={cn(
                    TAP_ROW_MD,
                    'group hover:bg-gray-50 align-top',
                    noRecord ? '' : 'cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-blue-500',
                    isExpanded ? 'bg-blue-50/30' : '',
                    selectedIds?.has(r.guard_id) ? 'bg-blue-50' : ''
                  )}
                  tabIndex={noRecord ? undefined : 0}
                  onClick={(e) => {
                    if (noRecord) return
                    if ((e.target as HTMLElement).closest('button,a,input,textarea,[role="button"]')) return
                    setExpandedRowId(isExpanded ? null : r.id)
                  }}
                  onKeyDown={(e) => {
                    if (noRecord) return
                    if (e.key !== 'Enter' && e.key !== ' ') return
                    if ((e.target as HTMLElement).closest('button,a,input,textarea,[role="button"]')) return
                    e.preventDefault()
                    setExpandedRowId(isExpanded ? null : r.id)
                  }}
                  aria-expanded={noRecord ? undefined : isExpanded}
                >
                  {/* MOVEMENT — select checkbox (status-only without a pending report), chip, "was" line, badges. */}
                  <td className={`px-2 ${padY}`}>
                    <div className="flex items-start gap-2">
                      {bulk && (
                        <label className={cn(TAP_MD, 'mt-0.5 inline-flex items-center')}>
                          {/* tap-ok: native checkbox — the wrapping <label> carries TAP_MD and forwards the tap */}
                          <input
                            type="checkbox"
                            aria-label={`Select ${r.guard_name}`}
                            checked={selectedIds?.has(r.guard_id) ?? false}
                            onChange={() => onToggleSelect!(backfillTargetFor(r))}
                            className="h-3.5 w-3.5 rounded border-gray-300 text-blue-600 focus:ring-blue-500"
                          />
                        </label>
                      )}
                      <div className="min-w-0">
                        {onChipClick ? (
                          <button type="button" onClick={() => onChipClick(guard, chipType)} className={cn(TAP_MD, 'text-left hover:opacity-80')}>
                            <MovementChip type={chipType} />
                          </button>
                        ) : (
                          <MovementChip type={chipType} />
                        )}
                        {was && <div className="mt-1 text-xs text-gray-600">{was}</div>}
                        {noRecord && !r.pending_report && (
                          <div className="mt-1 inline-block rounded-md border border-amber-200 bg-amber-50 px-1.5 py-0.5 text-xs text-amber-800">No record on file</div>
                        )}
                        {noRecord && r.pending_report && (
                          <div className="mt-1 inline-block rounded-md border border-amber-200 bg-amber-50 px-1.5 py-0.5 text-xs text-amber-800">Report waiting for review</div>
                        )}
                        {!noRecord && r.pending_report && (
                          <div>
                            <Link href={`${BASE}/${r.pending_report.id}`} className={cn(TAP_MD, 'mt-1 inline-flex items-center rounded-md border border-amber-200 bg-amber-50 px-1.5 py-0.5 text-xs text-amber-800 hover:underline')}>
                              Report waiting for review
                            </Link>
                          </div>
                        )}
                        {r.open_awol_case && (
                          <div className="mt-1">
                            <Link href={r.open_awol_case.href} className={cn(TAP_MD, 'inline-flex items-center text-xs font-semibold text-violet-700 hover:underline')}>
                              AWOL case →{formatNoticeSequence(r.open_awol_case.sequence) ? ` ${formatNoticeSequence(r.open_awol_case.sequence)}` : ''}
                            </Link>
                          </div>
                        )}
                        {r.review_status === 'approved_back_to_duty' && (
                          <div className="mt-1">
                            <span className="inline-flex items-center rounded-full bg-blue-100 text-blue-800 px-1.5 py-0.5 text-[10px] font-medium">Cleared, waiting for assignment order</span>
                          </div>
                        )}
                        <SystemFiledBadge row={r} className="mt-1" />
                        {r.id && (
                          <div className="mt-1 flex items-center gap-2">
                            <MovementViewSheet row={r} canEdit={canEdit} canActOnAutoFiledResignation={canActOnAutoFiledResignation} />
                            {isPrintableForReviewRow(r) && (
                              <a href={`${BASE}/${r.id}/print`} target="_blank" rel="noopener noreferrer" className={cn(TAP_MD, 'inline-flex items-center md:inline text-[10px] text-blue-600 hover:underline')}>
                                Print
                              </a>
                            )}
                          </div>
                        )}
                      </div>
                    </div>
                  </td>
                  {/* GUARD — name, code · position, tap-to-call phone. */}
                  <td className={`px-1.5 ${padY}`}>
                    <div>
                      <div className="min-w-0">
                        {r.guard_id ? (
                          <Link href={`/dashboard/admin/human-resources/employees/${r.guard_id}`} className={cn(TAP_MD, 'block text-sm font-semibold text-blue-700 hover:text-blue-900 hover:underline leading-tight')}>
                            {r.guard_name}
                          </Link>
                        ) : (
                          <div className="text-sm font-semibold text-gray-900 leading-tight">{r.guard_name}</div>
                        )}
                        {(r.guard_code || r.guard_position) && (
                          <div className="mt-0.5 text-xs text-gray-600">{[r.guard_code, r.guard_position].filter(Boolean).join(' · ')}</div>
                        )}
                        {r.guard_contact_number && <div className="mt-0.5 text-xs"><PhoneNumber value={r.guard_contact_number} /></div>}
                        {r.origin_request && (
                          <Link href={`/dashboard/admin/deployment/guard-request/${r.origin_request.id}`} className={cn(TAP_MD, 'mt-1 inline-flex items-center text-xs text-blue-600 hover:underline')}>
                            from {REQUEST_TYPE_SHORT[r.origin_request.type] ?? 'request'} request →
                          </Link>
                        )}
                      </div>
                    </div>
                  </td>
                  {/* DETACHMENT — linked name + the supervisor to call. */}
                  <td className={`px-2 ${padY}`}>
                    {r.detachment_id ? (
                      <>
                        <Link href={`/dashboard/admin/clients/detachments/${r.detachment_id}`} className={cn(TAP_MD, 'block font-medium text-blue-700 underline decoration-blue-200 underline-offset-2 hover:text-blue-900')}>
                          {r.detachment_name}
                        </Link>
                        {isOut && (
                          <div className="mt-1 text-xs text-gray-600">
                            {r.supervisor_contact ? (
                              <>
                                <div>{r.supervisor_contact.name}{r.supervisor_contact.position && r.supervisor_contact.position !== 'Detachment Commander' ? ` · ${r.supervisor_contact.position}` : ''}</div>
                                <div className="flex flex-wrap items-center">
                                  {r.supervisor_contact.phoneUnavailable ? <span>Number unavailable</span> : <PhoneNumber value={r.supervisor_contact.phone} />}
                                </div>
                              </>
                            ) : r.supervisor_contact_unavailable ? 'Supervisor unavailable' : 'No supervisor assigned'}
                            {supervisorNowAt(r) && <div className="text-gray-500">now at {supervisorNowAt(r)}</div>}
                          </div>
                        )}
                      </>
                    ) : (
                      <>
                        <div className="text-gray-600">None assigned</div>
                        <Link href={`/dashboard/admin/human-resources/employees/${r.guard_id}`} className={cn(TAP_MD, 'inline-flex items-center text-xs font-semibold text-blue-700 hover:underline')}>
                          Assign post →
                        </Link>
                      </>
                    )}
                  </td>
                  {/* DATE — one format on every row. */}
                  <td className={`px-2 ${padY} leading-tight`}>
                    {isOut ? (
                      <>
                        <div className="whitespace-nowrap text-[15px] text-gray-900">{dl.date}</div>
                        <div className="mt-0.5 text-xs text-gray-600">{dl.outFor}</div>
                        {dl.overdue && <div className="mt-0.5 text-xs font-semibold text-red-700">{dl.overdue}</div>}
                        {dl.returns && <div className="mt-0.5 text-xs font-medium text-green-700">{dl.returns}</div>}
                        {dl.dueBack && (
                          <div className="mt-1">
                            <span className="inline-block rounded-full border border-green-200 bg-green-50 px-2 py-0.5 text-xs font-semibold text-green-800">{dl.dueBack}</span>
                          </div>
                        )}
                      </>
                    ) : (
                      // New Guards: the effective date marks an onboarding stage, not time off duty ("Out for N days" would be wrong).
                      (() => {
                        const { dateRange, dayLabel } = fmtDateRangeParts(r.effective_date, r.expected_return)
                        const n = daysSince(r.out_since ?? null, today)
                        return (
                          <>
                            <div className="whitespace-nowrap">{dateRange}</div>
                            {dayLabel && <div className="mt-0.5 whitespace-nowrap text-xs text-gray-600">({dayLabel})</div>}
                            {r.out_since && (
                              // The column is narrow (and Linux text is wider): the line wraps between "Since", the date and "· 3d", never inside the date.
                              <div className="mt-0.5 text-xs text-gray-600">
                                Since <span className="whitespace-nowrap">{fmtLongDate(r.out_since)}</span>
                                {n != null && <>{' '}<span className="whitespace-nowrap">· {n}d</span></>}
                              </div>
                            )}
                          </>
                        )
                      })()
                    )}
                  </td>
                  <td className={`px-2 ${padY}`}>
                    {noRecord ? <span className="text-gray-600">—</span> : <ReasonCell text={r.notes} />}
                  </td>
                  <td className={`px-2 ${padY}`}>
                    {r.id && canEdit ? (
                      <RemarksCell rowId={r.id} initial={r.reviewer_notes} fitColumn />
                    ) : r.reviewer_notes ? (
                      <ReasonCell text={r.reviewer_notes} />
                    ) : (
                      <span className="text-gray-600">—</span>
                    )}
                  </td>
                  <td className={`px-2 ${padY}`}>
                    {noRecord ? (
                      <span className="text-xs text-gray-600">{r.pending_report ? 'Report filed, not yet reviewed' : 'Nobody filed one'}</span>
                    ) : (
                      <div className="text-xs text-gray-700 space-y-1.5">
                        <div>
                          <div className="leading-tight"><PhtDateTime value={r.created_at} preset="medium" /></div>
                          <div className="mt-0.5 flex flex-wrap items-center gap-1.5">
                            <span className="text-[11px] text-gray-600">{r.supervisor_name}</span>
                            <RolePill name={r.supervisor_name} isAdmin={!!r.submitted_by_admin} isSystem={r.submitted_by === SYSTEM_ACTOR_ID} />
                          </div>
                        </div>
                        {r.updated_at && r.updated_at !== r.created_at && (
                          <div className="pt-1.5 border-t border-gray-100">
                            <div className="text-[10px] font-semibold text-gray-600 uppercase tracking-wide">Edited</div>
                            <div className="leading-tight"><PhtDateTime value={r.updated_at} preset="medium" /></div>
                            {r.edited_by_name && (
                              <div className="mt-0.5 flex flex-wrap items-center gap-1.5">
                                <span className="text-[11px] text-gray-600">{r.edited_by_name}</span>
                                <RolePill name={r.edited_by_name} isAdmin={!!r.edited_by_is_admin} isSystem={r.edited_by_id === SYSTEM_ACTOR_ID} />
                              </div>
                            )}
                          </div>
                        )}
                      </div>
                    )}
                  </td>
                  {showCoverage && (
                    <td className={`px-2 ${padY}`}>
                      <CoverageCell relievers={r.relievers} pooledWith={r.pooledWith} explainBlank hasDetachment={!!r.detachment_id} />
                    </td>
                  )}
                  {/* ACTIONS — one primary button + the "Action ···" menu (+ nudge note on overdue rows). */}
                  <td className={`px-2 ${padY}`} onClick={(e) => e.stopPropagation()}>
                    {noRecord ? (
                      <MovementRowActions
                        movementId=""
                        movementType={r.movement_type}
                        reviewStatus={r.review_status as MovementStatus}
                        tab={tab}
                        canEdit={canEdit}
                        isSuperAdmin={false}
                        statusOnly
                        onQuickFile={onQuickFile ? (kind) => onQuickFile(guard, kind) : undefined}
                        guardName={r.guard_name}
                        primary={isOut
                          ? (r.pending_report
                              ? { label: 'Open report', href: `${BASE}/${r.pending_report.id}` }
                              : onBackfill ? { label: 'File missing record', onClick: () => onBackfill(backfillTargetFor(r)) } : undefined)
                          : newGuardsPrimary(r, { basePath: BASE, guardProfileBase: EMPLOYEES_BASE, canEdit, viewerIsAdmin: true })}
                      />
                    ) : r.id ? (
                      <MovementRowActions
                        movementId={r.id}
                        movementType={r.movement_type}
                        reviewStatus={r.review_status as MovementStatus}
                        tab={tab}
                        isOverdue={overdueActions}
                        canEdit={canEdit}
                        isSuperAdmin={isSuperAdmin}
                        onFile={onChipClick ? (type) => onChipClick(guard, type) : undefined}
                        onQuickFile={onQuickFile ? (kind) => onQuickFile(guard, kind) : undefined}
                        guardName={r.guard_name}
                        guardCode={r.guard_code}
                        detachmentName={r.detachment_name}
                        startDate={r.effective_date}
                        expectedReturn={r.expected_return}
                        reason={r.notes}
                        submittedByName={r.supervisor_name}
                        submittedAt={r.created_at}
                        systemFiledImportReturn={isSystemFiledImportReturn(r)}
                        autoFiledResignation={isAutoFiledResignation(r)}
                        canActOnAutoFiledResignation={canActOnAutoFiledResignation}
                        primary={isOut && canEdit && onChipClick
                          ? { label: 'Mark returned', onClick: () => onChipClick(guard, 'assignment_order') }
                          : undefined}
                        note={note}
                        details={{ open: isExpanded, onToggle: () => setExpandedRowId(isExpanded ? null : r.id), controlsId: detailsId }}
                      />
                    ) : (
                      <span className="text-xs text-gray-600">—</span>
                    )}
                  </td>
                </tr>
                {isExpanded && (
                  <tr id={detailsId} className="bg-gray-50">
                    <td colSpan={TABLE_COL_COUNT} className="p-0">
                      <div className="border-l-2 border-l-blue-300 px-4 py-3">
                        <MovementDetailsBody row={r} showHeader={false} compact={true} showSubmitterReviewer={false} canEdit={canEdit} canActOnAutoFiledResignation={canActOnAutoFiledResignation} largeText />
                      </div>
                    </td>
                  </tr>
                )}
                </Fragment>
                )
              })}
            </tbody>
          </table>
          {footerEl}
          {paginationEl}
        </div>
      ))}
    </section>
  )
}
