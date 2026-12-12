'use client'

import React, { useState } from 'react'
import Link from 'next/link'
import { InspectionLiveLinkChip } from '@/app/dashboard/reports/securityassistant/inspection/InspectionLiveLinkChip'
import { TAP_MD, TAP_ICON_MD, TAP_SELECT_MD } from '@/lib/ui/tap-target'
import { INSPECTION_DETAIL_BASE } from '@/lib/soundoff/soundoff-inspection-routes'
import { inspectionInstant } from '@/lib/inspections/inspection-instant'
import { phtDateOf } from '@/lib/datetime/pht'

export interface InspectionRow {
  id: string
  sa_id: string
  store_id: string | null
  inspection_ref: string | null
  submitted_at: string
  /** SP tables only (generated column): the visit start for a dated row, else submitted_at. Absent on DET rows.
   *  Period filters, recency views and the table's "Visit date" read it via inspectionInstant(); submitted_at is the filing time. */
  inspected_at?: string | null
  overall_score: number | null
  guard_name: string | null
  travel_time_mins: number | null
  time_spent_mins: number | null
  submitted_by: string | null
  stores: { name: string } | null
  security_assistants: { full_name: string } | null
}

const PAGE_SIZE_OPTIONS = [10, 25, 50, 100] as const
const DEFAULT_PAGE_SIZE = 10

const DATE_FORMAT: Intl.DateTimeFormatOptions = { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'Asia/Manila' }

/** The visit date, plus the filing date only when it falls on a different PHT day. */
function rowDates(r: InspectionRow): { visit: string; filed: string | null } {
  const visitIso = inspectionInstant(r)
  return {
    visit: new Date(visitIso).toLocaleDateString('en-PH', DATE_FORMAT),
    filed: phtDateOf(visitIso) !== phtDateOf(r.submitted_at) ? new Date(r.submitted_at).toLocaleDateString('en-PH', DATE_FORMAT) : null,
  }
}

function scoreColor(v: number | null): string {
  if (v == null) return 'text-gray-400'
  if (v >= 7) return 'text-green-700 bg-green-50'
  if (v >= 4) return 'text-amber-700 bg-amber-50'
  return 'text-red-700 bg-red-50'
}

interface PropsBase {
  /** URL prefix for the view link: the client's DETAIL base (not its list), e.g.
   *  INSPECTION_DETAIL_BASE.mcdo. The row's id is appended; defaults to McDo. */
  viewUrlPrefix?: string
}

interface Props extends PropsBase {
  rows: InspectionRow[]
  isElevated: boolean
  view: 'cards' | 'table'
  /** When true, renders row checkboxes. Selection is controlled by the parent. */
  selectable?: boolean
  /** When provided, a row is only selectable (checkbox shown) when this returns true. */
  isRowSelectable?: (row: InspectionRow) => boolean
  /** Controlled: is this row selected? */
  isSelected?: (id: string) => boolean
  /** Controlled: toggle a single row. Captures shiftKey for range-select. */
  onToggle?: (id: string, opts?: { shift?: boolean }) => void
  /** Controlled: toggle all rows on the current page. */
  onTogglePage?: (ids: string[], checked: boolean) => void
  /** Set of inspection ids with a live public share link — shows the chip next to View. */
  liveShareIds?: Set<string>
}

export default function InspectionTable({
  rows,
  isElevated,
  view,
  viewUrlPrefix = INSPECTION_DETAIL_BASE.mcdo,
  selectable = false,
  isRowSelectable,
  isSelected,
  onToggle,
  onTogglePage,
  liveShareIds,
}: Props) {
  const [page, setPage] = useState(0)
  const [pageSize, setPageSize] = useState<number>(DEFAULT_PAGE_SIZE)
  const totalPages = Math.max(1, Math.ceil(rows.length / pageSize))
  const safePage = Math.min(page, totalPages - 1)
  const slice = rows.slice(safePage * pageSize, (safePage + 1) * pageSize)

  // Compute header checkbox state from only the SELECTABLE rows on the visible page.
  const selectablePageRows = slice.filter((r) => isRowSelectable ? isRowSelectable(r) : true)
  const selectablePageIds = selectablePageRows.map((r) => r.id)
  const allSelectableSelected = selectablePageIds.length > 0 && selectablePageIds.every((id) => isSelected?.(id) ?? false)
  const someSelectableSelected = !allSelectableSelected && selectablePageIds.some((id) => isSelected?.(id) ?? false)

  const colCount = isElevated ? 7 : 6

  const pagination = (
    <div className="flex flex-wrap items-center justify-between gap-3 px-4 py-3 border-t border-gray-100 bg-gray-50 text-xs text-gray-500">
      <p>
        {rows.length === 0 ? '0' : `${safePage * pageSize + 1}–${Math.min((safePage + 1) * pageSize, rows.length)}`} of {rows.length}
      </p>
      <div className="flex items-center gap-2">
        <label>Rows per page</label>
        <select
          value={pageSize}
          onChange={(e) => { setPageSize(Number(e.target.value)); setPage(0) }}
          className={`${TAP_SELECT_MD} border border-gray-300 rounded-md px-2 py-1 focus:outline-none focus:ring-2 focus:ring-blue-500`}
        >
          {PAGE_SIZE_OPTIONS.map((n) => (<option key={n} value={n}>{n}</option>))}
        </select>
        <button
          onClick={() => setPage((p) => Math.max(0, p - 1))}
          disabled={safePage === 0}
          className={`${TAP_MD} px-2.5 py-1 border border-gray-300 rounded-md disabled:opacity-40 hover:bg-white transition-colors`}
        >
          ‹ Prev
        </button>
        <span className="tabular-nums">Page {safePage + 1} of {totalPages}</span>
        <button
          onClick={() => setPage((p) => Math.min(totalPages - 1, p + 1))}
          disabled={safePage >= totalPages - 1}
          className={`${TAP_MD} px-2.5 py-1 border border-gray-300 rounded-md disabled:opacity-40 hover:bg-white transition-colors`}
        >
          Next ›
        </button>
      </div>
    </div>
  )

  if (view === 'cards') {
    return (
      <div className="bg-white rounded-xl border border-gray-200">
        <div className="p-3">
          {slice.length > 0 ? (
            <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-3 gap-3">
              {slice.map((r, i) => {
                const rowSelectable = selectable && (isRowSelectable ? isRowSelectable(r) : true)
                return (
                <InspectionCard
                  key={r.id}
                  r={r}
                  index={safePage * pageSize + i + 1}
                  isElevated={isElevated}
                  viewUrlPrefix={viewUrlPrefix}
                  selectable={rowSelectable}
                  selected={rowSelectable ? (isSelected?.(r.id) ?? false) : false}
                  onToggle={rowSelectable ? (e) => onToggle?.(r.id, { shift: e?.shiftKey }) : undefined}
                  isLive={liveShareIds?.has(r.id) ?? false}
                />
                )
              })}
            </div>
          ) : (
            <div className="rounded-lg border border-dashed border-gray-200 bg-white px-4 py-10 text-center text-sm text-gray-400">
              No inspections found.
            </div>
          )}
        </div>
        {pagination}
      </div>
    )
  }

  return (
    <div className="bg-white rounded-xl border border-gray-200">
      <div className="overflow-x-auto overflow-auto overscroll-contain max-h-[70dvh]">
      <table className="w-full text-sm min-w-[720px]">
        <thead className="bg-gray-50 border-b border-gray-200 sticky top-0 z-10 [&_th]:bg-gray-50 [&_th]:shadow-[inset_0_-1px_0_#e5e7eb]">
          <tr>
            {selectable && (
              <th className="px-3 py-3 w-8">
                <label className={`${TAP_ICON_MD} inline-flex items-center justify-center`}>
                  {/* tap-ok: native checkbox — the wrapping <label> above carries TAP_ICON_MD and forwards the tap */}
                  <input
                    type="checkbox"
                    aria-label="Select all on this page"
                    aria-checked={allSelectableSelected ? 'true' : someSelectableSelected ? 'mixed' : 'false'}
                    ref={(el) => { if (el) el.indeterminate = !allSelectableSelected && someSelectableSelected }}
                    checked={allSelectableSelected}
                    onChange={(e) => onTogglePage?.(selectablePageIds, e.target.checked)}
                    className="h-4 w-4 rounded border-gray-300 text-blue-600 focus:ring-blue-500 align-middle"
                  />
                </label>
              </th>
            )}
            <th className="text-center px-3 py-3 font-medium text-gray-400 w-10">#</th>
            <th className="text-left px-4 py-3 font-medium text-gray-600">Ref</th>
            <th className="text-left px-4 py-3 font-medium text-gray-600">Visit date</th>
            <th className="text-left px-4 py-3 font-medium text-gray-600">Store</th>
            <th className="text-left px-4 py-3 font-medium text-gray-600">Guard</th>
            {isElevated && <th className="text-left px-4 py-3 font-medium text-gray-600">SA</th>}
            <th className="text-center px-4 py-3 font-medium text-gray-600">Score</th>
            <th className="text-right px-4 py-3 font-medium text-gray-600">View</th>
          </tr>
        </thead>
        <tbody className="divide-y divide-gray-100">
          {slice.map((r, i) => {
            const dates = rowDates(r)
            const rowSelectable = selectable && (isRowSelectable ? isRowSelectable(r) : true)
            const checked = rowSelectable ? (isSelected?.(r.id) ?? false) : false
            return (
              <tr key={r.id} className={`hover:bg-gray-50 ${checked ? 'bg-blue-50/40' : ''}`}>
                {selectable && (
                  rowSelectable ? (
                    <td className="px-3 py-3" onClick={(e) => e.stopPropagation()}>
                      <label className={`${TAP_ICON_MD} inline-flex items-center justify-center`}>
                        {/* tap-ok: native checkbox — the wrapping <label> above carries TAP_ICON_MD and forwards the tap; the parent <td> already stops propagation */}
                        <input
                          type="checkbox"
                          aria-label={`Select inspection ${r.inspection_ref ?? r.id}`}
                          checked={checked}
                          onClick={(e) => onToggle?.(r.id, { shift: (e as React.MouseEvent).shiftKey })}
                          onChange={() => { /* handled in onClick to capture shiftKey */ }}
                          className="h-4 w-4 rounded border-gray-300 text-blue-600 focus:ring-blue-500 align-middle"
                        />
                      </label>
                    </td>
                  ) : (
                    <td className="px-3 py-3" />
                  )
                )}
                <td className="px-3 py-3 text-center text-xs text-gray-400 font-medium">
                  {safePage * pageSize + i + 1}
                </td>
                <td className="px-4 py-3">
                  <span className="text-xs font-mono text-gray-500">{r.inspection_ref ?? '—'}</span>
                </td>
                <td className="px-4 py-3 text-gray-900 whitespace-nowrap">
                  {dates.visit}
                  {dates.filed && <span className="block text-xs text-gray-500">Filed {dates.filed}</span>}
                </td>
                <td className="px-4 py-3 text-gray-600">{r.stores?.name ?? '—'}</td>
                <td className="px-4 py-3 text-gray-600">{r.guard_name ?? '—'}</td>
                {isElevated && (
                  <td className="px-4 py-3 text-gray-600">{r.security_assistants?.full_name ?? '—'}</td>
                )}
                <td className="px-4 py-3 text-center">
                  {r.overall_score != null ? (
                    <span className={`inline-block text-xs font-bold px-2 py-0.5 rounded-full ${scoreColor(r.overall_score)}`}>
                      {r.overall_score.toFixed(1)}
                    </span>
                  ) : <span className="text-gray-400">—</span>}
                </td>
                <td className="px-4 py-3 text-right">
                  <div className="inline-flex items-center gap-1.5 justify-end">
                    {(liveShareIds?.has(r.id)) && <InspectionLiveLinkChip />}
                    <Link href={`${viewUrlPrefix}/${r.id}`}
                      className={`${TAP_MD} block text-xs text-blue-600 hover:underline font-medium`}>View →</Link>
                  </div>
                </td>
              </tr>
            )
          })}
          {rows.length === 0 && (
            <tr>
              <td colSpan={colCount + 2 + (selectable ? 1 : 0)} className="px-4 py-10 text-center text-gray-400">
                No inspections found.
              </td>
            </tr>
          )}
        </tbody>
      </table>
      </div>

      {pagination}
    </div>
  )
}

// ---------- Card view (mobile-first; also used on desktop when toggled) ----------
// Mirrors the table columns (Ref, Visit date, Store, Guard, [SA], Score) as a stacked
// card so a phone never needs to scroll a wide table sideways. Same pagination
// drives both views.

function InspectionCard({ r, index, isElevated, viewUrlPrefix, selectable, selected, onToggle, isLive = false }: {
  r: InspectionRow; index: number; isElevated: boolean; viewUrlPrefix: string
  selectable?: boolean; selected?: boolean; onToggle?: (e?: React.MouseEvent) => void
  isLive?: boolean
}) {
  const dates = rowDates(r)
  const cardClass = `${TAP_MD} group flex flex-col rounded-lg border bg-white shadow-sm transition-colors hover:border-blue-300 hover:bg-blue-50/30 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500 ${selected ? 'border-blue-400 ring-1 ring-blue-300' : 'border-gray-200'} ${selectable ? 'p-3 pl-8' : 'p-3'}`
  const inner = (
    <>
      <div className="flex items-center justify-between gap-2">
        <span className="text-xs font-mono text-gray-500 truncate">{r.inspection_ref ?? '—'}</span>
        {r.overall_score != null ? (
          <span className={`text-[11px] font-bold px-2 py-0.5 rounded-full whitespace-nowrap ${scoreColor(r.overall_score)}`}>
            {r.overall_score.toFixed(1)}
          </span>
        ) : (
          <span className="text-[11px] font-bold px-2 py-0.5 rounded-full bg-gray-50 text-gray-400 whitespace-nowrap">—</span>
        )}
      </div>
      <p className="mt-1 text-sm font-semibold text-gray-900 leading-tight">
        {r.stores?.name ?? '—'}
      </p>
      <div className="mt-1.5 space-y-0.5 text-[11px]">
        <CardField label="Visit date" value={dates.visit} />
        {dates.filed && <CardField label="Filed" value={dates.filed} />}
        <CardField label="Guard" value={r.guard_name ?? '—'} />
        {isElevated && <CardField label="SA" value={r.security_assistants?.full_name ?? '—'} />}
      </div>
      <div className="mt-2 flex items-center justify-between border-t border-gray-100 pt-1.5">
        <span className="text-[10px] text-gray-400 tabular-nums">#{index}</span>
        <div className="flex items-center gap-1.5">
          {isLive && <InspectionLiveLinkChip />}
          <span className="text-[11px] font-medium text-gray-400 group-hover:text-blue-600 transition-colors">View →</span>
        </div>
      </div>
    </>
  )
  const card = <Link href={`${viewUrlPrefix}/${r.id}`} className={cardClass}>{inner}</Link>
  if (!selectable) return card
  return (
    <div className="relative">
      <label
        className={`${TAP_ICON_MD} absolute left-2 top-3 z-10 inline-flex items-center justify-center`}
        onClick={(e) => e.stopPropagation()}
      >
        {/* tap-ok: card checkbox over a clickable card — the wrapping <label> is a real 44x44 box and forwards the tap; it covers the card's top-left corner, so in select mode that corner selects instead of opening (intended on a phone, prior art #1004) */}
        <input
          type="checkbox"
          aria-label={`Select inspection ${r.inspection_ref ?? r.id}`}
          checked={!!selected}
          onClick={(e) => { e.stopPropagation(); onToggle?.(e) }}
          onChange={() => { /* handled in onClick to capture shiftKey */ }}
          className="h-4 w-4 rounded border-gray-300 text-blue-600 focus:ring-blue-500"
        />
      </label>
      {card}
    </div>
  )
}

function CardField({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex items-baseline gap-1 min-w-0">
      <span className="text-gray-400 shrink-0">{label}</span>
      <span className="text-gray-700 truncate">{value}</span>
    </div>
  )
}
