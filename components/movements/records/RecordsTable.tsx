'use client'

import { Fragment, useState } from 'react'
import Link from 'next/link'
import type { Row } from '@/app/dashboard/admin/deployment/guard-movement/GuardMovementSection'
import { fmtDateRangeParts, isPrintableForReviewRow } from '@/lib/movements/format'
import { trainingWarningTooltip } from '@/lib/movements/training-warning'
import { RolePill } from '@/components/movements/RolePill'
import { ReasonCell } from '@/components/movements/ReasonCell'
import { RemarksCell } from '@/components/movements/RemarksCell'
import MovementViewSheet from '@/components/movements/MovementViewSheet'
import MovementChip from '@/components/movements/MovementChip'
import SystemFiledBadge from '@/components/movements/SystemFiledBadge'
import MovementMobileCardList from '@/components/movements/MovementMobileCardList'
import MovementDetailsBody from '@/components/movements/MovementDetailsBody'
import MovementRowActions from '@/components/movements/MovementRowActions'
import { isAutoFiledResignation, isSystemFiledImportReturn } from '@/lib/movements/system-filed'
import { PlainTh, SortableTh, type SortState } from '@/components/movements/TableControls'
import MobileSort, { type MobileSortOption } from '@/components/tables/MobileSortSelect'
import { useUrlParams } from '@/lib/use-url-params'
import type { MovementStatus } from '@/lib/movements/status-transitions'
import { statusPill } from '@/components/admin/queue-page/tokens'
import ViewToggle from '@/components/ui/ViewToggle'
import { useListView } from '@/lib/use-table-view'
import { useCardColumns } from '@/lib/use-card-columns'
import CardColumnsControl from '@/components/admin/CardColumnsControl'
import { TAP_MD, TAP_ROW_MD } from '@/lib/ui/tap-target'
import { PhtDateTime } from '@/components/datetime/PhtDateTime'

// Column width ratios (px values only set proportions; rendered as a percentage of the total so the table
// fills its box). They sum to the table's 1,036 px minimum, so it fits the content box (1,038 px) at 1,366 px with the
// sidebar open and only scrolls sideways below that. Order: Movement, Guard, Detachment, Date, Reason,
// Remarks, Submitted / edited by, Status, Actions.
const COL_WIDTHS = [128, 151, 96, 134, 94, 75, 142, 104, 112]
const TABLE_MIN_WIDTH = 1036
const COL_WIDTHS_TOTAL = COL_WIDTHS.reduce((a, b) => a + b, 0)

/** The phone's Sort list: the same columns the table headers sort (the cards have no headers). Keys are the `?sort=` keys the headers write. */
const RECORDS_SORT_OPTIONS: MobileSortOption[] = [
  { key: 'movement', label: 'Movement', kind: 'text' }, { key: 'guard', label: 'Guard', kind: 'text' },
  { key: 'detachment', label: 'Detachment', kind: 'text' }, { key: 'start_date', label: 'Date', kind: 'date' },
  { key: 'reported', label: 'Submitted', kind: 'date' },
]

export default function RecordsTable({
  rows,
  currentSort,
  isSuperAdmin,
  canEdit,
  canActOnAutoFiledResignation = false,
  paramPrefix = '',
  basePath = '/dashboard/admin/deployment/guard-movement',
  viewStorageKey = 'gm:view:records',
  colsStorageKey = 'gm:cols:records',
  viewerIsAdmin = true,
  guardProfileBase = '/dashboard/admin/human-resources/employees',
  today,
}: {
  rows: Row[]
  currentSort: SortState
  isSuperAdmin: boolean
  canEdit: boolean
  /** Whether the viewer may act on a Resignation the nightly run filed (canActOnAutoFiledResignation). Absent = no (fail closed): the menu then offers such a row nothing to change. */
  canActOnAutoFiledResignation?: boolean
  /** URL param prefix for the sort key — `mv_` on the portal's Movements tab. */
  paramPrefix?: string
  /** Base route for the "View → print" deep link — portal-gated (viewerIsAdmin
   *  hides the link entirely, so this only matters for the admin default). */
  basePath?: string
  /** localStorage key for the Cards/Table toggle — separate keys keep the
   *  portal's Movements tab from colliding with the admin Records page. */
  viewStorageKey?: string
  /** localStorage key for the card-column-count control (paired with viewStorageKey). */
  colsStorageKey?: string
  /** Portal supervisors get a read-only view: no print link, reviewer_notes as
   *  plain text (no RemarksCell), and the row actions menu narrows to
   *  copy/quick-file only (threaded through MovementRowActions). Default true
   *  (today's admin behavior). */
  viewerIsAdmin?: boolean
  /** Base path for the guard-name profile link — role-adaptive so a
   *  supervisor's link lands on a portal-accessible profile route instead of
   *  the admin-gated one. null renders the name as plain text. */
  guardProfileBase?: string | null
  /** Today's PHT date (YYYY-MM-DD), server-computed via todayPHT() — forwarded
   *  to MovementMobileCardList's "Out since Nd" day count. Never derive from
   *  Date.now() here, or the server HTML and the device clock can disagree
   *  and fail hydration. */
  today: string
}) {
  const [expandedRowId, setExpandedRowId] = useState<string | null>(null)
  const TABLE_COL_COUNT = COL_WIDTHS.length

  // Phones always get cards without overwriting the saved desktop Cards / Table choice (useListView).
  const { view, setView, isPhone } = useListView(viewStorageKey)
  const [cols, setCols] = useCardColumns(colsStorageKey)
  // The card list's Sort writes the same URL param the table headers do (so the server orders the page).
  const { writeParams } = useUrlParams()
  const sortParam = `${paramPrefix}sort`
  const onSortPick = (next: SortState) => writeParams((sp) => {
    if (next) sp.set(sortParam, `${next.key}:${next.dir}`)
    else sp.delete(sortParam)
  })

  return (
    <>
      {/* Cards / Table toggle — desktop only; phones always show cards. */}
      {!isPhone && (
        <div className="flex items-center justify-end gap-2 mb-2">
          {view === 'cards' && <CardColumnsControl value={cols} onChange={setCols} />}
          <ViewToggle view={view} onChange={setView} />
        </div>
      )}

      {/* Card view — shown on all viewports when view === 'cards'.
          Records has no overdue sections or file-modal, so isOverdue=false, no onChipClick. */}
      {view === 'cards' && (
        <div className="mb-2 [&_select]:min-h-[44px]"><MobileSort options={RECORDS_SORT_OPTIONS} state={currentSort} setSort={onSortPick} /></div>
      )}
      {view === 'cards' ? (
        <MovementMobileCardList
          rows={rows}
          emptyMessage="No movement records match the current filters."
          tab="records"
          canEdit={canEdit}
          canActOnAutoFiledResignation={canActOnAutoFiledResignation}
          isSuperAdmin={isSuperAdmin}
          columns={cols}
          basePath={basePath}
          viewerIsAdmin={viewerIsAdmin}
          guardProfileBase={guardProfileBase}
          today={today}
        />
      ) : (
      <>
      {/* Desktop + mobile table view */}
      {rows.length === 0 ? (
        <div className="bg-white border border-gray-200 rounded-lg px-4 py-10 text-center text-sm text-gray-400">
          No movement records match the current filters.
        </div>
      ) : (
        <div className="bg-white border border-gray-200 rounded-lg overflow-auto max-h-[70dvh]">
      <table className="text-sm w-full table-fixed" style={{ minWidth: `${TABLE_MIN_WIDTH}px` }}>
        <colgroup>
          {COL_WIDTHS.map((w, i) => <col key={i} style={{ width: `${(w / COL_WIDTHS_TOTAL) * 100}%` }} />)}
        </colgroup>
        <thead className="sticky top-0 z-20 bg-gray-50 border-b border-gray-200">
          <tr>
            <SortableTh normalCase label="Movement" sortKey="movement" currentSort={currentSort} paramName={`${paramPrefix}sort`} />
            <SortableTh normalCase label="Guard" sortKey="guard" currentSort={currentSort} paramName={`${paramPrefix}sort`} />
            <SortableTh normalCase label="Detachment" sortKey="detachment" currentSort={currentSort} paramName={`${paramPrefix}sort`} />
            <SortableTh normalCase label="Date" sortKey="start_date" currentSort={currentSort} paramName={`${paramPrefix}sort`} />
            <PlainTh normalCase label="Reason" />
            <PlainTh normalCase label="Remarks" />
            <SortableTh normalCase label="Submitted / edited by" sortKey="reported" currentSort={currentSort} paramName={`${paramPrefix}sort`} />
            <PlainTh normalCase label="Status" />
            <PlainTh normalCase label="Actions" />
          </tr>
        </thead>
        <tbody className="divide-y divide-gray-100">
          {rows.map((r) => {
            const pill = statusPill(r.review_status)
            const isExpanded = expandedRowId === r.id
            const detailsId = `gm-row-details-${r.id}`
            const { dateRange, dayLabel } = fmtDateRangeParts(r.effective_date, r.expected_return)
            // A cross-month / cross-year range may wrap BETWEEN its two dates, never inside one.
            const [rangeFrom, rangeTo] = dateRange.split(' - ')
            return (
              <Fragment key={r.id}>
              <tr
                className={`group hover:bg-gray-50 align-top cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-blue-500 ${isExpanded ? 'bg-blue-50/30' : ''} ${TAP_ROW_MD}`}
                tabIndex={0}
                onClick={(e) => {
                  // Don't trigger expansion when the click hits a child
                  // interactive (View Sheet, action link, delete button).
                  if ((e.target as HTMLElement).closest('button,a,input,textarea,[role="button"]')) return
                  setExpandedRowId(isExpanded ? null : r.id)
                }}
                onKeyDown={(e) => {
                  if (e.key !== 'Enter' && e.key !== ' ') return
                  // Same interactive-child guard as onClick above.
                  if ((e.target as HTMLElement).closest('button,a,input,textarea,[role="button"]')) return
                  e.preventDefault()
                  setExpandedRowId(isExpanded ? null : r.id)
                }}
                aria-expanded={isExpanded}
              >
                <td className="px-1 py-2.5">
                  <MovementChip type={r.movement_type} />
                  <SystemFiledBadge row={r} className="mt-1" />
                  {r.id && (
                    <div className="mt-1 flex items-center gap-2">
                      <MovementViewSheet row={r} viewerIsAdmin={viewerIsAdmin} guardProfileBase={guardProfileBase} canEdit={canEdit} hideChangeStatus />
                      {viewerIsAdmin && isPrintableForReviewRow(r) && (
                        <a
                          href={`${basePath}/${r.id}/print`}
                          target="_blank"
                          rel="noopener noreferrer"
                          className={`text-[10px] text-blue-600 hover:underline ${TAP_MD} block`}
                        >
                          Print
                        </a>
                      )}
                    </div>
                  )}
                </td>

                <td className="px-1.5 py-2.5">
                  <div>
                    {(r.guard_code || r.guard_position) && (
                      <div className="text-xs text-gray-500">
                        {r.guard_code && <span className="font-mono text-gray-400">{r.guard_code}</span>}
                        {r.guard_code && r.guard_position && <span className="mx-1 text-gray-300">·</span>}
                        {r.guard_position && <span>{r.guard_position}</span>}
                      </div>
                    )}
                    {guardProfileBase ? (
                      <Link
                        href={`${guardProfileBase}/${r.guard_id}`}
                        className={`block text-sm font-medium text-blue-700 hover:text-blue-900 hover:underline leading-tight ${TAP_MD}`}
                      >
                        {r.guard_name}
                      </Link>
                    ) : (
                      <span className="block text-sm font-medium text-gray-900 leading-tight">{r.guard_name}</span>
                    )}
                  </div>
                </td>

                <td className="px-2 py-2.5 text-sm text-gray-700">
                  <div className="leading-tight">{r.detachment_name}</div>
                </td>

                <td className="px-2 py-2.5 text-sm text-gray-900">
                  <div className="leading-tight">
                    <span className="whitespace-nowrap">{rangeFrom}</span>
                    {rangeTo && <> <span className="whitespace-nowrap">– {rangeTo}</span></>}
                  </div>
                  {dayLabel && <div className="mt-0.5 whitespace-nowrap text-xs text-gray-600">({dayLabel})</div>}
                </td>

                <td className="px-2 py-2.5">
                  <ReasonCell text={r.notes} />
                  {(r.duplicate_of || r.training_warning) && (
                    <div className="mt-1 flex flex-wrap gap-1">
                      {r.duplicate_of && (
                        <span className="inline-flex items-center rounded-full bg-rose-100 text-rose-800 px-1.5 py-px text-[9px] font-semibold uppercase tracking-wide" title="Duplicate: matches another row on guard, type, date, and detachment.">
                          Duplicate
                        </span>
                      )}
                      {r.training_warning && (
                        <span
                          className="inline-flex items-center rounded-full bg-amber-100 text-amber-800 px-1.5 py-px text-[9px] font-semibold uppercase tracking-wide"
                          title={trainingWarningTooltip(r.training_warning)}
                        >
                          Training gap
                        </span>
                      )}
                    </div>
                  )}
                </td>

                <td className="px-2 py-2.5">
                  {/* RemarksCell (editable) only for an admin viewer who can
                      actually edit — gated on canEdit even for admins (this
                      was previously ungated, a real bug: a read-only admin
                      could still edit remarks). Every other combination
                      (portal supervisor, or admin without edit rights) gets
                      the same read-only truncate+popover treatment as the
                      Reason column. */}
                  {r.id && viewerIsAdmin && canEdit ? (
                    <RemarksCell rowId={r.id} initial={r.reviewer_notes} fitColumn />
                  ) : (
                    <ReasonCell text={r.reviewer_notes} />
                  )}
                </td>

                <td className="px-2 py-2.5">
                  <div className="text-xs text-gray-700 space-y-1.5">
                    <div>
                      {/* No nowrap: "Mar 28, 2026, 12:58 AM" is wider than this column at 1,366 px, so it wraps (balanced: date over time) instead of spilling. */}
                      <div className="leading-tight text-balance"><PhtDateTime value={r.created_at} preset="medium" /></div>
                      <div className="flex flex-wrap items-center gap-x-1.5 mt-0.5">
                        <span className="text-[11px] text-gray-600">{r.supervisor_name}</span>
                        <RolePill name={r.supervisor_name} isAdmin={!!r.submitted_by_admin} />
                      </div>
                    </div>
                    {r.updated_at && r.updated_at !== r.created_at && (
                      <div className="pt-1.5 border-t border-gray-100">
                        <div className="text-[10px] font-semibold text-gray-400 uppercase tracking-wide">Edited</div>
                        <div className="leading-tight text-balance"><PhtDateTime value={r.updated_at} preset="medium" /></div>
                        {r.edited_by_name && (
                          <div className="flex flex-wrap items-center gap-x-1.5 mt-0.5">
                            <span className="text-[11px] text-gray-600">{r.edited_by_name}</span>
                            <RolePill name={r.edited_by_name} isAdmin={!!r.edited_by_is_admin} />
                          </div>
                        )}
                      </div>
                    )}
                  </div>
                </td>

                <td className="px-2 py-2.5">
                  <span
                    className={`inline-flex max-w-full items-center whitespace-normal text-center rounded-full px-2 py-0.5 text-[11px] font-medium ${pill.cls}`}
                  >
                    {pill.label}
                  </span>
                </td>

                <td
                  className="px-2 py-2.5 text-right"
                  onClick={(e) => e.stopPropagation()}
                >
                  <MovementRowActions
                    tab="records"
                    movementId={r.id}
                    movementType={r.movement_type}
                    reviewStatus={r.review_status as MovementStatus}
                    canEdit={canEdit}
                    isSuperAdmin={isSuperAdmin}
                    basePath={basePath}
                    viewerIsAdmin={viewerIsAdmin}
                    guardId={r.guard_id}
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
                    isDisciplineCase={!!r.rbtd_is_discipline_case}
                    details={{ open: isExpanded, onToggle: () => setExpandedRowId(isExpanded ? null : r.id), controlsId: detailsId }}
                  />
                </td>
              </tr>
              {isExpanded && (
                <tr id={detailsId} className="bg-gray-50">
                  <td colSpan={TABLE_COL_COUNT} className="p-0">
                    <div className="border-l-2 border-l-blue-300 px-4 py-3">
                      <MovementDetailsBody
                        row={r}
                        showHeader={false}
                        compact={true}
                        showSubmitterReviewer={false}
                        viewerIsAdmin={viewerIsAdmin}
                        guardProfileBase={guardProfileBase}
                        canEdit={canEdit}
                        hideChangeStatus
                        showAoControlNo
                        largeText
                      />
                    </div>
                  </td>
                </tr>
              )}
              </Fragment>
            )
          })}
        </tbody>
      </table>
    </div>
      )}
      </>
      )}
    </>
  )
}
