// app/dashboard/admin/manhour/manpower-deviation/UnmannedExpandedPanel.tsx
//
// Inline expanded panel for an Unmanned row (post-level, not guard-level).
// Same structure as ExtensionExpandedPanel; metadata shows expected vs actual
// headcount + the gap delta.

'use client'

import ReadOnlyReviewBlock from './_shared/ReadOnlyReviewBlock'
import ApproveDenyButtons  from './_shared/ApproveDenyButtons'
import AuditApproveButton  from './_shared/AuditApproveButton'
import { reviewUnmanned, auditApproveUnmanned } from './duty-gaps-actions'
import type { UnmannedRow } from './unmanned-config'

type Props = {
  row: UnmannedRow
  isAdmin: boolean
  /** Manhour-section edit right (classification axis), threaded down from
   *  page.tsx. Defaults to false so a missing prop fails closed — the pending
   *  row drops its Approve/Deny pair and the denied row drops the Audit &
   *  Approve override, leaving the panel a pure read surface. Distinct from
   *  `isAdmin`, which is the ROLE axis and is classification-blind. */
  canEdit?: boolean
}

export default function UnmannedExpandedPanel({ row, isAdmin, canEdit = false }: Props) {
  const gap = row.expectedCount - row.actualCount
  const label = `Unmanned ${row.detachmentName} · ${row.shift} · ${row.workDate}`

  return (
    <div className="grid md:grid-cols-2 gap-4 p-4 bg-gray-50 border-t border-gray-200">
      {/* Left: metadata */}
      <dl className="text-sm space-y-1.5">
        <div className="flex flex-col md:flex-row"><dt className="md:w-40 text-gray-500 text-[11px] uppercase tracking-wider font-semibold md:text-sm md:normal-case md:tracking-normal md:font-normal">Client</dt>             <dd className="flex-1">{row.clientName || <em className="text-gray-400">—</em>}</dd></div>
        <div className="flex flex-col md:flex-row"><dt className="md:w-40 text-gray-500 text-[11px] uppercase tracking-wider font-semibold md:text-sm md:normal-case md:tracking-normal md:font-normal">Shift</dt>              <dd className="flex-1">{row.shift}</dd></div>
        <div className="flex flex-col md:flex-row"><dt className="md:w-40 text-gray-500 text-[11px] uppercase tracking-wider font-semibold md:text-sm md:normal-case md:tracking-normal md:font-normal">Expected headcount</dt> <dd className="flex-1">{row.expectedCount}</dd></div>
        <div className="flex flex-col md:flex-row"><dt className="md:w-40 text-gray-500 text-[11px] uppercase tracking-wider font-semibold md:text-sm md:normal-case md:tracking-normal md:font-normal">Actual headcount</dt>   <dd className="flex-1">{row.actualCount}</dd></div>
        <div className="flex flex-col md:flex-row"><dt className="md:w-40 text-gray-500 text-[11px] uppercase tracking-wider font-semibold md:text-sm md:normal-case md:tracking-normal md:font-normal">Gap</dt>                <dd className="flex-1 text-red-700">-{gap}</dd></div>
      </dl>

      {/* Right: review / audit */}
      <div className="space-y-3">
        {row.reviewStatus === 'pending' && canEdit && (
          <ApproveDenyButtons
            rowId={row.id}
            onApprove={async (id, note) => reviewUnmanned(id, 'approved', note)}
            onDeny={   async (id, note) => reviewUnmanned(id, 'denied',   note)}
          />
        )}

        {row.reviewStatus === 'pending' && !canEdit && (
          <p className="text-xs text-gray-500 italic">
            Read-only access for your classification — you can review the detail but not decide this row.
          </p>
        )}

        {row.reviewStatus === 'approved' && (
          <ReadOnlyReviewBlock
            decision="approved"
            note={row.reviewerNotes}
            reviewedAt={row.reviewedAt}
            reviewedBy={row.reviewerName}
          />
        )}

        {row.reviewStatus === 'denied' && (
          <>
            <ReadOnlyReviewBlock
              decision="denied"
              note={row.reviewerNotes}
              reviewedAt={row.reviewedAt}
              reviewedBy={row.reviewerName}
            />
            {isAdmin && canEdit && (
              <AuditApproveButton
                rowId={row.id}
                label={label}
                onSubmit={auditApproveUnmanned}
              />
            )}
          </>
        )}

        {row.reviewStatus === 'audited_approved' && (
          <>
            <ReadOnlyReviewBlock
              decision="denied"
              note={row.reviewerNotes}
              reviewedAt={row.reviewedAt}
              reviewedBy={row.reviewerName}
              sublabel="Original denial"
            />
            <ReadOnlyReviewBlock
              decision="audited_approved"
              note={row.auditNotes}
              reviewedAt={row.auditedAt}
              reviewedBy={row.auditedByName}
              sublabel="Audit override"
            />
          </>
        )}
      </div>
    </div>
  )
}
