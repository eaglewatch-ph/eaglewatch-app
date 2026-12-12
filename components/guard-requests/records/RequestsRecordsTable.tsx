'use client'

// components/guard-requests/records/RequestsRecordsTable.tsx
//
// Records-style table for the portal's Requests tab (Task 6) — the requests
// sibling of components/movements/records/RecordsTable.tsx, structurally
// mirroring it closely: same Cards/Table toggle (useTableView / useCardColumns
// with dedicated 'smr:view:requests' / 'smr:cols:requests' storage keys so this
// table's preference never collides with the movements Records table sharing
// the page), same row-expansion chevron pattern, same #req-row-<id> /
// #req-card-<id> element-id contract the moved GuardRequestHighlighter scrolls
// to, same empty-state copy convention.
//
// Column order per the plan: #, Guard, Type, [Detachment], Start → End,
// Status, Co-guards, Submitted, Actions.

import { Fragment, useState } from 'react'
import Link from 'next/link'
import type { RequestRecordsRow } from '@/lib/guard-requests/records-query'
import type { CoguardVoteCounts } from '@/lib/guard-requests/queries'
import { REQUEST_TYPE_LABEL } from '@/lib/guard-requests/types'
import { fmtDateRangeParts } from '@/lib/movements/format'
import { RolePill } from '@/components/movements/RolePill'
import EmployeeStatusPill from '@/components/status/EmployeeStatusPill'
import StatusPill from '@/components/admin/queue-page/StatusPill'
import GuardThumbnail from '@/components/admin/queue-page/GuardThumbnail'
import CoguardsRowWidget from '@/components/guard-requests/forms/shared/CoguardsRowWidget'
import GuardRequestExpandedPanel from '@/app/dashboard/admin/deployment/guard-request/GuardRequestExpandedPanel'
import GuardRequestHighlighter from './GuardRequestHighlighter'
import RequestsRecordsRowActions from './RequestsRecordsRowActions'
import { PlainTh, SortableTh, type SortState } from '@/components/movements/TableControls'
import ViewToggle from '@/components/ui/ViewToggle'
import { useTableView } from '@/lib/use-table-view'
import { useCardColumns, CARD_GRID_CLASS, type CardCols } from '@/lib/use-card-columns'
import CardColumnsControl from '@/components/admin/CardColumnsControl'
import { CardField, CardFields } from '@/components/cards/CardFields'
import { cn } from '@/lib/utils'
import { TAP_MD, TAP_ROW_MD } from '@/lib/ui/tap-target'
import { PhtDateTime } from '@/components/datetime/PhtDateTime'

const ZERO_COUNTS: CoguardVoteCounts = { agree: 0, disagree: 0, no_response: 0, total: 0 }

function isCoguardRequest(type: RequestRecordsRow['request_type']): boolean {
  return type === 'swap_day_off' || type === 'consecutive_day_off'
}

type Props = {
  rows: RequestRecordsRow[]
  voteCounts: Record<string, CoguardVoteCounts>
  startIndex: number
  currentSort: SortState
  /** URL param prefix — `rq_` on the portal's Requests tab. Feeds
   *  SortableTh's paramName so this table's sort never collides with the
   *  sibling mv_-prefixed Movements table sharing the URL. */
  paramPrefix: string
  /** True for an admin viewer — enables the transitions dropdown, the admin
   *  detail "View →", and the expanded panel's admin-only links. False
   *  (portal supervisor) narrows to cancel-own/revise-own + copy. */
  viewerIsAdmin: boolean
  /** Viewer's auth.users id — owner check for the supervisor row actions
   *  (isOwner = filing_supervisor_id === currentUserId). */
  currentUserId: string
  /** Combined/multi-detachment mode — shows the Detachment column. Mirrors
   *  the portal Movements tab's showDetachment convention. */
  showDetachment: boolean
  /** Base path for guard-name profile links — role-adaptive: the portal's
   *  limited guard profile for supervisors vs the admin employees page. */
  guardProfileBase: string
  /** ?req= deep-link target. Self-contained: the table seeds its expanded
   *  row from it (the detail panel opens on load) AND mounts
   *  GuardRequestHighlighter itself (scroll + ring-flash) — Task 9's page
   *  must NOT mount the highlighter separately. */
  highlightReqId?: string | null
}

export default function RequestsRecordsTable({
  rows,
  voteCounts,
  startIndex,
  currentSort,
  paramPrefix,
  viewerIsAdmin,
  currentUserId,
  showDetachment,
  guardProfileBase,
  highlightReqId,
}: Props) {
  // Seeded from the ?req= deep-link so the target row lands with its detail
  // panel already open; the self-mounted highlighter below scrolls to and
  // ring-flashes the same row (#req-row-<id> / #req-card-<id>).
  const [expandedRowId, setExpandedRowId] = useState<string | null>(highlightReqId ?? null)
  const TABLE_COL_COUNT = showDetachment ? 9 : 8

  // Shared Cards / Table toggle — SSR-safe via useTableView. Dedicated
  // 'requests' storage keys so this table's preference is independent of the
  // sibling Movements Records table's 'gm:view:records' / 'smr:...' keys on
  // the same portal page (Task 9).
  const [view, setView] = useTableView('smr:view:requests')
  const [cols, setCols] = useCardColumns('smr:cols:requests')

  return (
    <>
      {/* Self-mounted ?req= highlighter — scrolls to + ring-flashes the
          deep-linked row/card. Lives here (not on the page) so the table is
          self-contained; see the highlightReqId prop doc. */}
      {highlightReqId && <GuardRequestHighlighter reqId={highlightReqId} />}

      {/* Cards / Table toggle — shared ViewToggle, visible on all viewports. */}
      <div className="flex items-center justify-end gap-2 mb-2">
        {view === 'cards' && <CardColumnsControl value={cols} onChange={setCols} />}
        <ViewToggle view={view} onChange={setView} />
      </div>

      {view === 'cards' ? (
        <RequestsCardList
          rows={rows}
          voteCounts={voteCounts}
          columns={cols}
          viewerIsAdmin={viewerIsAdmin}
          currentUserId={currentUserId}
          showDetachment={showDetachment}
          guardProfileBase={guardProfileBase}
          highlightReqId={highlightReqId}
        />
      ) : (
        <>
          {rows.length === 0 ? (
            <div className="bg-white border border-gray-200 rounded-lg px-4 py-10 text-center text-sm text-gray-400">
              No guard requests match the current filters.
            </div>
          ) : (
            <div className="bg-white border border-gray-200 rounded-lg overflow-auto max-h-[70dvh]">
              <table className={`text-sm w-full table-fixed ${showDetachment ? 'min-w-[1560px]' : 'min-w-[1380px]'}`}>
                <thead className="sticky top-0 z-20 bg-gray-50 border-b border-gray-200">
                  <tr>
                    <PlainTh label="#" className="w-10 sticky left-0 z-30 bg-gray-50" />
                    <SortableTh
                      label="GUARD"
                      sortKey="guard"
                      currentSort={currentSort}
                      paramName={`${paramPrefix}sort`}
                      className="w-[210px] sticky left-10 z-30 bg-gray-50 shadow-[2px_0_4px_-2px_rgba(0,0,0,0.12)]"
                    />
                    <SortableTh label="TYPE" sortKey="type" currentSort={currentSort} paramName={`${paramPrefix}sort`} className="w-[150px]" />
                    {showDetachment && (
                      <SortableTh label="DETACHMENT" sortKey="detachment" currentSort={currentSort} paramName={`${paramPrefix}sort`} className="w-[180px]" />
                    )}
                    <SortableTh label="START → END" sortKey="date" currentSort={currentSort} paramName={`${paramPrefix}sort`} className="w-[170px]" />
                    <PlainTh label="STATUS" className="w-[120px]" />
                    <PlainTh label="CO-GUARDS" className="w-[150px]" />
                    <PlainTh label="SUBMITTED" className="w-[220px]" />
                    <PlainTh label="ACTIONS" className="text-right w-[140px]" />
                  </tr>
                </thead>
                <tbody className="divide-y divide-gray-100">
                  {rows.map((r, i) => {
                    const isExpanded = expandedRowId === r.id
                    const frozenBg = isExpanded ? 'bg-blue-50/30' : 'bg-white group-hover:bg-gray-50'
                    const coguardType = isCoguardRequest(r.request_type)
                    const { dateRange, dayLabel } = fmtDateRangeParts(r.start_date, r.end_date)
                    return (
                      <Fragment key={r.id}>
                        <tr
                          id={`req-row-${r.id}`}
                          className={cn(
                            `group hover:bg-gray-50 align-top cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-blue-500 ${isExpanded ? 'bg-blue-50/30' : ''}`,
                            TAP_ROW_MD
                          )}
                          tabIndex={0}
                          onClick={(e) => {
                            // Don't trigger expansion when the click hits a
                            // child interactive (guard link, actions menu).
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
                          <td className={`px-3 py-2.5 text-xs text-gray-400 tabular-nums sticky left-0 z-10 ${frozenBg}`}>
                            {startIndex + i + 1}
                          </td>

                          <td className={`px-3 py-2.5 sticky left-10 z-10 ${frozenBg} shadow-[2px_0_4px_-2px_rgba(0,0,0,0.12)]`}>
                            <div className="flex items-start gap-2 min-w-[180px] max-w-[210px]">
                              <GuardThumbnail
                                id={r.guard_id}
                                fullName={r.guard_full_name}
                                photoUrl={r.guard_photo_url}
                                size={32}
                                className="mt-0.5 flex-shrink-0"
                              />
                              <div className="min-w-0 flex-1">
                                {(r.guard_code || r.guard_position) && (
                                  <div className="text-[10px] text-gray-500 line-clamp-1">
                                    {r.guard_code && <span className="font-mono text-gray-400">{r.guard_code}</span>}
                                    {r.guard_code && r.guard_position && <span className="mx-1 text-gray-300">·</span>}
                                    {r.guard_position && <span>{r.guard_position}</span>}
                                  </div>
                                )}
                                <Link
                                  href={`${guardProfileBase}/${r.guard_id}`}
                                  className={cn(
                                    'block text-sm font-medium text-blue-700 hover:text-blue-900 hover:underline line-clamp-2 leading-tight',
                                    TAP_MD
                                  )}
                                >
                                  {r.guard_full_name}
                                </Link>
                              </div>
                            </div>
                          </td>

                          <td className="px-3 py-2.5">
                            <EmployeeStatusPill status={r.request_type} label={REQUEST_TYPE_LABEL[r.request_type]} />
                          </td>

                          {showDetachment && (
                            <td className="px-3 py-2.5 text-sm text-gray-700">
                              <div className="line-clamp-2 leading-tight break-words">{r.detachment_name ?? '—'}</div>
                            </td>
                          )}

                          <td className="px-3 py-2.5 text-sm text-gray-900">
                            <div className="leading-tight">
                              <div className="whitespace-nowrap">{dateRange}</div>
                              {dayLabel && <div className="text-xs text-gray-500 mt-0.5 whitespace-nowrap">({dayLabel})</div>}
                            </div>
                          </td>

                          <td className="px-3 py-2.5">
                            <StatusPill tone={r.status} block />
                          </td>

                          <td className="px-3 py-2.5">
                            {coguardType ? (
                              <CoguardsRowWidget requestId={r.id} counts={voteCounts[r.id] ?? ZERO_COUNTS} />
                            ) : (
                              <span className="text-gray-300">—</span>
                            )}
                          </td>

                          <td className="px-3 py-2.5">
                            <div className="text-xs text-gray-700 space-y-1.5">
                              <div>
                                <div className="leading-tight whitespace-nowrap"><PhtDateTime value={r.filed_at} preset="medium" /></div>
                                <div className="flex items-center gap-1.5 mt-0.5">
                                  <span className="text-[11px] text-gray-600 line-clamp-1">{r.submitted_by_name}</span>
                                  <RolePill name={r.submitted_by_name} isAdmin={!!r.submitted_by_admin} />
                                </div>
                              </div>
                              {r.updated_at && r.updated_at !== r.filed_at && (
                                <div className="pt-1.5 border-t border-gray-100">
                                  <div className="text-[10px] font-semibold text-gray-400 uppercase tracking-wide">Edited</div>
                                  <div className="leading-tight whitespace-nowrap"><PhtDateTime value={r.updated_at} preset="medium" /></div>
                                  {r.edited_by_name && (
                                    <div className="flex items-center gap-1.5 mt-0.5">
                                      <span className="text-[11px] text-gray-600 line-clamp-1">{r.edited_by_name}</span>
                                      <RolePill name={r.edited_by_name} isAdmin={!!r.edited_by_is_admin} />
                                    </div>
                                  )}
                                </div>
                              )}
                            </div>
                          </td>

                          <td className="px-3 py-2.5 text-right" onClick={(e) => e.stopPropagation()}>
                            <RequestsRecordsRowActions row={r} viewerIsAdmin={viewerIsAdmin} currentUserId={currentUserId} />
                          </td>
                        </tr>
                        {isExpanded && (
                          <tr className="bg-gray-50">
                            <td colSpan={TABLE_COL_COUNT} className="p-0">
                              <div className="border-l-2 border-l-blue-300">
                                <GuardRequestExpandedPanel row={r} viewerIsAdmin={viewerIsAdmin} guardProfileBase={guardProfileBase} />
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

// ── Card view ────────────────────────────────────────────────────────────

function RequestsCardList({
  rows,
  voteCounts,
  columns,
  viewerIsAdmin,
  currentUserId,
  showDetachment,
  guardProfileBase,
  highlightReqId,
}: {
  rows: RequestRecordsRow[]
  voteCounts: Record<string, CoguardVoteCounts>
  columns: CardCols
  viewerIsAdmin: boolean
  currentUserId: string
  showDetachment: boolean
  guardProfileBase: string
  highlightReqId?: string | null
}) {
  if (rows.length === 0) {
    return (
      <div className="bg-white border border-gray-200 rounded-lg px-4 py-10 text-center text-sm text-gray-400">
        No guard requests match the current filters.
      </div>
    )
  }
  return (
    <div className={`grid grid-cols-1 ${CARD_GRID_CLASS[columns]} items-start gap-2`}>
      {rows.map((r) => (
        <RequestCard
          key={r.id}
          row={r}
          voteCounts={voteCounts}
          viewerIsAdmin={viewerIsAdmin}
          currentUserId={currentUserId}
          showDetachment={showDetachment}
          guardProfileBase={guardProfileBase}
          highlightReqId={highlightReqId}
        />
      ))}
    </div>
  )
}

function RequestCard({
  row,
  voteCounts,
  viewerIsAdmin,
  currentUserId,
  showDetachment,
  guardProfileBase,
  highlightReqId,
}: {
  row: RequestRecordsRow
  voteCounts: Record<string, CoguardVoteCounts>
  viewerIsAdmin: boolean
  currentUserId: string
  showDetachment: boolean
  guardProfileBase: string
  highlightReqId?: string | null
}) {
  // Seeded from the ?req= deep-link — phones default to cards view, the
  // primary notification-deep-link context, so the target card must open
  // its detail panel on load just like the table row does.
  const [expanded, setExpanded] = useState(row.id === highlightReqId)
  const coguardType = isCoguardRequest(row.request_type)
  const { dateRange, dayLabel } = fmtDateRangeParts(row.start_date, row.end_date)

  return (
    <div id={`req-card-${row.id}`} className="rounded-lg border border-gray-200 bg-white p-3 space-y-2 shadow-sm">
      <div
        role="button"
        tabIndex={0}
        aria-expanded={expanded}
        onClick={(e) => {
          // Only toggle when the click's nearest interactive ancestor IS this
          // wrapper itself — a nested link/button/actions-menu click bails
          // (mirrors MovementMobileCardList's card-tap-to-expand guard).
          if ((e.target as HTMLElement).closest('button,a,input,textarea,[role="button"]') !== e.currentTarget) return
          setExpanded((v) => !v)
        }}
        onKeyDown={(e) => {
          if (e.target !== e.currentTarget) return
          if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); setExpanded((v) => !v) }
        }}
        className={cn(
          'flex items-start gap-2.5 cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500 focus-visible:ring-offset-2 rounded',
          TAP_MD
        )}
      >
        <GuardThumbnail id={row.guard_id} fullName={row.guard_full_name} photoUrl={row.guard_photo_url} size={36} className="flex-shrink-0" />
        <div className="flex-1 min-w-0 space-y-1.5">
          <div className="flex flex-wrap items-center gap-1.5">
            <StatusPill tone={row.status} />
            <EmployeeStatusPill status={row.request_type} label={REQUEST_TYPE_LABEL[row.request_type]} />
          </div>
          <div className="text-sm font-normal text-gray-900 leading-snug">
            {row.guard_code && <span className="font-mono text-gray-500">{row.guard_code} · </span>}
            <Link
              href={`${guardProfileBase}/${row.guard_id}`}
              className={cn(
                'font-semibold text-blue-700 hover:text-blue-900 hover:underline',
                TAP_MD,
                'inline-flex items-center md:inline'
              )}
              onClick={(e) => e.stopPropagation()}
            >
              {row.guard_full_name}
            </Link>
          </div>
          {showDetachment && (
            <div className="text-sm font-normal text-gray-700 leading-snug">{row.detachment_name ?? '—'}</div>
          )}
          <CardFields className="text-xs">
            <CardField label="Dates" valueClassName="text-gray-800 tabular-nums">
              {dateRange}
              {dayLabel && <span className="text-gray-500 ml-1">({dayLabel})</span>}
            </CardField>
            <CardField label="Submitted" valueClassName="text-gray-800 tabular-nums">
              <PhtDateTime value={row.filed_at} preset="medium" />
            </CardField>
            {coguardType && (
              <CardField label="Co-guards">
                <CoguardsRowWidget requestId={row.id} counts={voteCounts[row.id] ?? ZERO_COUNTS} />
              </CardField>
            )}
          </CardFields>
        </div>
      </div>

      <div className="pt-1" onClick={(e) => e.stopPropagation()}>
        <RequestsRecordsRowActions row={row} viewerIsAdmin={viewerIsAdmin} currentUserId={currentUserId} />
      </div>

      {expanded && (
        <div className="border-t border-gray-100 -mx-3 -mb-3 mt-2">
          <GuardRequestExpandedPanel row={row} viewerIsAdmin={viewerIsAdmin} guardProfileBase={guardProfileBase} />
        </div>
      )}
    </div>
  )
}
