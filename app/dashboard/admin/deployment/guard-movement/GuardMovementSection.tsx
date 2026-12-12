'use client'

import Link from 'next/link'
import { useState } from 'react'
import { MOVEMENT_LABEL } from '@/lib/movements/labels'
import { TAP_MD, TAP_SELECT_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'
import type { ModalGuard } from '@/lib/movements/modal-guard'
import { useTableState } from './useTableState'
import { Pagination, PlainTh, SortableTh, type SortState } from '@/components/movements/TableControls'
import MovementViewSheet from '@/components/movements/MovementViewSheet'
import MovementChip from '@/components/movements/MovementChip'
import SystemFiledBadge from '@/components/movements/SystemFiledBadge'
import DeleteMovementButton from '@/components/movements/DeleteMovementButton'
import { RemarksCell } from '@/components/movements/RemarksCell'
import { RolePill } from '@/components/movements/RolePill'
import { ReasonCell } from '@/components/movements/ReasonCell'
import {
  STATUS_OPTS as _STATUS_OPTS,
  PRINTABLE_MOVEMENT_TYPES as _PRINTABLE_MOVEMENT_TYPES,
} from '@/lib/movements/labels'
import {
  fmtDate as _fmtDate,
  fmtDateRange as _fmtDateRange,
  isPrintableMovement as _isPrintableMovement,
  isPrintableForReview as _isPrintableForReview,
  isPrintableForReviewRow,
} from '@/lib/movements/format'
import { PhtDateTime } from '@/components/datetime/PhtDateTime'
import type { Row as _Row } from '@/lib/movements/types'

// ── Re-exports for backwards-compatibility ──────────────────────────────────
// Consumers (MovementViewSheet, MovementChip, records/*, tracker/*,
// new-guards/*, [id]/AdminEditPanel) import these names from this module.
// The canonical sources have moved to server-safe lib/movements/* modules;
// these re-exports keep their import paths working without changes.
// They can be removed once sibling routes migrate in a later batch.

/** @see lib/movements/types#Row */
export type Row = _Row

/** @see lib/movements/labels#STATUS_OPTS */
export const STATUS_OPTS = _STATUS_OPTS

/** @see lib/movements/labels#PRINTABLE_MOVEMENT_TYPES */
export const PRINTABLE_MOVEMENT_TYPES: ReadonlySet<string> = _PRINTABLE_MOVEMENT_TYPES

/** @see lib/movements/format#fmtDate */
export const fmtDate = _fmtDate

/** @see lib/movements/format#fmtDateRange */
export const fmtDateRange = _fmtDateRange

/** @see lib/movements/format#isPrintableMovement */
export const isPrintableMovement = _isPrintableMovement

/** @see lib/movements/format#isPrintableForReview */
export const isPrintableForReview = _isPrintableForReview

// ── Local aliases (used inside this file) ──────────────────────────────────
type ReviewStatus = 'pending' | 'acknowledged' | 'flagged'

// RolePill + ReasonCell moved to components/movements/RolePill.tsx and
// components/movements/ReasonCell.tsx (imported above) so shared movement
// components don't have to import this legacy section (and so this file
// doesn't create a circular import back into components/movements/*).

function StatusCell({ rowId, initial, onReview }: {
  rowId: string
  initial: string
  onReview: (rowId: string, next: ReviewStatus) => void
}) {
  const opt = STATUS_OPTS.find((o) => o.value === initial) ?? STATUS_OPTS[0]
  return (
    <div className="relative inline-block">
      <select
        value={initial}
        onChange={(e) => onReview(rowId, e.target.value as ReviewStatus)}
        className={cn(TAP_SELECT_MD, 'text-base md:text-xs rounded px-2 py-1 border-0 font-medium appearance-none pr-6 cursor-pointer', opt.cls)}
      >
        {STATUS_OPTS.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
      </select>
      <span className="pointer-events-none absolute right-1.5 top-1/2 -translate-y-1/2 text-[10px] opacity-60">▾</span>
    </div>
  )
}

// "Submitted / Edited by" — shows submission timestamp + role pill, plus
// the last edit (review) timestamp + reviewer pill if the row has been
// touched. Reviewed rows from a supervisor self-submit show the same
// person twice; that's intentional, it's an audit trail.
function SubmittedEditedCell({ row }: { row: Row }) {
  const submittedByLabel = row.supervisor_name || '—'
  const editedByLabel    = row.edited_by_name
  // EDITED uses updated_at + edited_by (set by updateMovementReport /
  // updateReviewerNotes). Don't conflate with reviewed_at — that fires
  // automatically on admin-direct submissions, which would make every
  // row look "edited" at submit time.
  const showEdited = !!row.updated_at && row.updated_at !== row.created_at
  return (
    <div className="text-xs text-gray-700 space-y-1.5 min-w-[220px]">
      <div>
        <div className="leading-tight whitespace-nowrap"><PhtDateTime value={row.created_at} preset="medium" /></div>
        <div className="flex items-center gap-1.5 mt-0.5">
          <span className="text-[11px] text-gray-600 line-clamp-1">{submittedByLabel}</span>
          <RolePill name={submittedByLabel} isAdmin={!!row.submitted_by_admin} />
        </div>
      </div>
      {showEdited && row.updated_at && (
        <div className="pt-1.5 border-t border-gray-100">
          <div className="text-[10px] font-semibold text-gray-400 uppercase tracking-wide">Edited</div>
          <div className="leading-tight whitespace-nowrap"><PhtDateTime value={row.updated_at} preset="medium" /></div>
          {editedByLabel && (
            <div className="flex items-center gap-1.5 mt-0.5">
              <span className="text-[11px] text-gray-600 line-clamp-1">{editedByLabel}</span>
              <RolePill name={editedByLabel} isAdmin={!!row.edited_by_is_admin} />
            </div>
          )}
        </div>
      )}
    </div>
  )
}

function PendingActions({ rowId, onReview }: {
  rowId: string
  onReview: (rowId: string, next: ReviewStatus) => void
}) {
  return (
    <div className="flex flex-col gap-1">
      <button
        onClick={() => onReview(rowId, 'acknowledged')}
        className={cn(TAP_MD, 'px-2.5 py-1 rounded text-xs font-medium text-white bg-green-600 hover:bg-green-700 whitespace-nowrap')}
      >
        Acknowledge
      </button>
      <button
        onClick={() => onReview(rowId, 'flagged')}
        className={cn(TAP_MD, 'px-2.5 py-1 rounded text-xs font-medium text-white bg-red-500 hover:bg-red-600 whitespace-nowrap')}
      >
        Flag
      </button>
    </div>
  )
}

const VARIANT_LABEL: Record<string, string> = {
  pending:      'Pending',
  flagged:      'Flagged',
  acknowledged: 'Acknowledged',
}

const VARIANT_HEADER_COLOR: Record<string, string> = {
  pending:      'text-amber-700',
  flagged:      'text-red-700',
  acknowledged: 'text-green-700',
}

const VARIANT_DESCRIPTION: Record<string, string> = {
  pending:      'Submitted by officers — will only update status after acknowledgement by admin.',
  flagged:      'For review due to invalid leave, errors or duplication.',
  acknowledged: 'Confirmed with updated status.',
}

export default function GuardMovementSection({
  variant,
  rows,
  detachments: _detachments,
  onChipClick,
  onReview,
  expanded,
  currentSort,
  isSuperAdmin,
}: {
  variant: 'pending' | 'flagged' | 'acknowledged'
  rows: Row[]
  detachments: { id: string; name: string }[]
  onChipClick: (guard: ModalGuard, type: string) => void
  onReview: (rowId: string, next: ReviewStatus) => void
  expanded: boolean
  currentSort: SortState
  isSuperAdmin: boolean
}) {
  const isPending = variant === 'pending'
  const label = VARIANT_LABEL[variant]
  const headerColor = VARIANT_HEADER_COLOR[variant]

  const { displayed, page, setPage, totalPages } = useTableState(rows, { pageSize: 10, expanded })
  const startIndex = expanded ? 0 : (page - 1) * 10

  return (
    <section>
      <div className="mb-2">
        <div className="flex items-center gap-2">
          <h2 className={`text-sm font-semibold uppercase tracking-wide ${headerColor}`}>{label}</h2>
          <span className="text-xs text-gray-400">({rows.length})</span>
        </div>
        <p className="text-xs text-gray-500 mt-0.5">{VARIANT_DESCRIPTION[variant]}</p>
      </div>

      {rows.length === 0 ? (
        <div className="bg-white border border-gray-200 rounded-lg px-4 py-3 text-sm text-gray-400">
          No {label.toLowerCase()} movements.
        </div>
      ) : (
        <>
        {/* Note: mobile MovementCard view removed in Task 5.9 (MovementCard deleted).
            This component is vestigial — the queue page now uses GuardMovementClient.
            The desktop table below is kept for reference only. */}
        <div className="bg-white border border-gray-200 rounded-lg overflow-x-auto">
          <table className="text-sm min-w-[960px]">
            <thead className="bg-gray-50 border-b border-gray-200">
              <tr>
                <PlainTh label="#" className="w-8" />
                <SortableTh label="MOVEMENT"   sortKey="movement"   currentSort={currentSort} />
                <PlainTh    label="GUARD" />
                <SortableTh label="DETACHMENT" sortKey="detachment" currentSort={currentSort} className="w-[180px]" />
                <SortableTh label="DATE"       sortKey="start_date" currentSort={currentSort} className="w-[170px]" />
                <PlainTh    label="REASON" />
                <PlainTh    label="REMARKS" />
                <PlainTh    label="SUBMITTED / EDITED BY" className="w-[240px]" />
                <PlainTh    label={isPending ? 'ACTIONS' : 'STATUS'} className="whitespace-nowrap w-[130px]" />
              </tr>
            </thead>
            <tbody className="divide-y divide-gray-100">
              {displayed.map((r, i) => (
                <tr key={r.id} className="hover:bg-gray-50 align-top">
                  <td className="px-3 py-2.5 text-xs text-gray-400 tabular-nums">{startIndex + i + 1}</td>
                  <td className="px-3 py-2.5">
                    <button
                      onClick={() => onChipClick(
                        { id: r.guard_id, full_name: r.guard_name, guard_code: r.guard_code, guard_position: r.guard_position, detachment_id: r.detachment_id },
                        r.movement_type
                      )}
                      className={cn(TAP_MD, 'hover:opacity-80')}
                    >
                      <MovementChip type={r.movement_type} />
                    </button>
                    <SystemFiledBadge row={r} className="mt-1" />
                    <div className="mt-1 flex items-start justify-between gap-2">
                      <div className="flex items-center gap-2">
                        <MovementViewSheet row={r} />
                        {isPrintableForReviewRow(r) && (
                          <a href={`/dashboard/admin/deployment/guard-movement/${r.id}/print`} target="_blank" rel="noopener noreferrer" className={cn(TAP_MD, 'inline-flex items-center md:inline text-[10px] text-blue-600 hover:underline')}>
                            Print
                          </a>
                        )}
                      </div>
                      <DeleteMovementButton
                        id={r.id}
                        guardName={r.guard_name}
                        movementLabel={MOVEMENT_LABEL[r.movement_type] ?? r.movement_type}
                        size="xs"
                        isSuperAdmin={isSuperAdmin}
                      />
                    </div>
                  </td>
                  <td className="px-3 py-2.5">
                    <div className="min-w-[150px] max-w-[200px]">
                      {(r.guard_code || r.guard_position) && (
                        <div className="text-[10px] text-gray-500 line-clamp-1">
                          {r.guard_code && <span className="font-mono text-gray-400">{r.guard_code}</span>}
                          {r.guard_code && r.guard_position && <span className="mx-1 text-gray-300">·</span>}
                          {r.guard_position && <span>{r.guard_position}</span>}
                        </div>
                      )}
                      <Link
                        href={`/dashboard/admin/human-resources/employees/${r.guard_id}`}
                        className={cn(TAP_MD, 'block text-sm font-medium text-blue-700 hover:text-blue-900 hover:underline line-clamp-2 leading-tight')}
                      >
                        {r.guard_name}
                      </Link>
                    </div>
                  </td>
                  <td className="px-3 py-2.5 text-sm text-gray-700 w-[180px]">
                    <div className="line-clamp-2 leading-tight break-words">{r.detachment_name}</div>
                  </td>
                  <td className="px-3 py-2.5 text-sm text-gray-900 w-[170px]">
                    <div className="line-clamp-2 leading-tight">{fmtDateRange(r.effective_date, r.expected_return)}</div>
                  </td>
                  <td className="px-3 py-2.5 max-w-[180px]">
                    <ReasonCell text={r.notes} />
                  </td>
                  <td className="px-3 py-2.5">
                    <RemarksCell rowId={r.id} initial={r.reviewer_notes} />
                  </td>
                  <td className="px-3 py-2.5 w-[200px]">
                    <SubmittedEditedCell row={r} />
                  </td>
                  <td className="px-3 py-2.5 w-[130px]">
                    {isPending ? (
                      <PendingActions rowId={r.id} onReview={onReview} />
                    ) : (
                      <StatusCell
                        rowId={r.id}
                        initial={r.review_status}
                        onReview={onReview}
                      />
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          <Pagination page={page} totalPages={totalPages} setPage={setPage} hidden={expanded} />
        </div>
        </>
      )}
    </section>
  )
}
