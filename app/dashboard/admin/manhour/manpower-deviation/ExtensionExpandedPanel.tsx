// app/dashboard/admin/manhour/manpower-deviation/ExtensionExpandedPanel.tsx
//
// Inline expanded panel for an Extension row. Renders distinct content
// based on r.reviewStatus:
//   pending           → metadata + ApproveDenyButtons
//   approved          → metadata + ReadOnlyReviewBlock
//   denied            → metadata + ReadOnlyReviewBlock + (AuditApproveButton if admin)
//   audited_approved  → metadata + two ReadOnlyReviewBlocks (denial + override)

'use client'

import { Info } from 'lucide-react'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import { formatHourAmPm } from '@/lib/deviation/format-time-range'
import ReadOnlyReviewBlock from './_shared/ReadOnlyReviewBlock'
import ApproveDenyButtons  from './_shared/ApproveDenyButtons'
import AuditApproveButton  from './_shared/AuditApproveButton'
import { reviewExtension, auditApproveExtension } from './duty-gaps-actions'
import type { ExtensionRow } from './extension-config'

type Props = {
  row: ExtensionRow
  isAdmin: boolean
  /** Manhour-section edit right (classification axis), threaded down from
   *  page.tsx. Defaults to false so a missing prop fails closed — the pending
   *  row drops its Approve/Deny pair and the denied row drops the Audit &
   *  Approve override, leaving the panel a pure read surface. Distinct from
   *  `isAdmin`, which is the ROLE axis and is classification-blind. */
  canEdit?: boolean
}

function hrLabel(n: number, base: string = 'hour'): string {
  const rounded = Math.abs(n)
  const display = Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(1)
  return `${display} ${base}${rounded === 1 ? '' : 's'}`
}

function fullShiftLabel(shift: string): string {
  if (shift === 'DS') return 'Day Shift (DS)'
  if (shift === 'NS') return 'Night Shift (NS)'
  return '—'
}

/** "7:00AM - 7:00PM (12 hours)" or just the duration if shift times are unknown. */
function rangeLabel(startH: number | undefined, durationHours: number): string {
  if (startH == null) return hrLabel(durationHours)
  const endH = startH + durationHours
  return `${formatHourAmPm(startH)} - ${formatHourAmPm(endH)} (${hrLabel(durationHours)})`
}

export default function ExtensionExpandedPanel({ row, isAdmin, canEdit = false }: Props) {
  // Actual hours starts at the shift start and runs through the actual end
  // (scheduled end + extension). For the Variance / "Extension" row we
  // show just the extra-time slice.
  const start = row.shiftStartHours
  return (
    <div className="grid md:grid-cols-2 gap-4 p-4 bg-gray-50 border-t border-gray-200">
      {/* Left: metadata */}
      <dl className="text-sm space-y-1.5">
        <div className="flex flex-col md:flex-row"><dt className="md:w-44 text-gray-500 text-[11px] uppercase tracking-wider font-semibold md:text-sm md:normal-case md:tracking-normal md:font-normal">Reason</dt>          <dd className="flex-1">{row.reason ?? <em className="text-gray-400">—</em>}</dd></div>
        <div className="flex flex-col md:flex-row"><dt className="md:w-44 text-gray-500 text-[11px] uppercase tracking-wider font-semibold md:text-sm md:normal-case md:tracking-normal md:font-normal">Shift</dt>           <dd className="flex-1">{fullShiftLabel(row.shift)}</dd></div>
        <div className="flex flex-col md:flex-row"><dt className="md:w-44 text-gray-500 text-[11px] uppercase tracking-wider font-semibold md:text-sm md:normal-case md:tracking-normal md:font-normal">Prescribed Hours</dt> <dd className="flex-1">{rangeLabel(start, row.prescribedHours)}</dd></div>
        <div className="flex flex-col md:flex-row"><dt className="md:w-44 text-gray-500 text-[11px] uppercase tracking-wider font-semibold md:text-sm md:normal-case md:tracking-normal md:font-normal">Actual Hours</dt>     <dd className="flex-1">{rangeLabel(start, row.actualHours)}</dd></div>
        <div className="flex flex-col md:flex-row">
          <dt className="md:w-44 text-gray-500 text-[11px] uppercase tracking-wider font-semibold md:text-sm md:normal-case md:tracking-normal md:font-normal">Extension</dt>
          <dd className="flex-1 text-amber-700">
            +{rangeLabel(start != null ? start + row.prescribedHours : undefined, row.extensionHours)}
          </dd>
        </div>
        <div className="flex flex-col md:flex-row md:items-center">
          <dt className="md:w-44 text-gray-500 text-[11px] uppercase tracking-wider font-semibold md:text-sm md:normal-case md:tracking-normal md:font-normal inline-flex items-center gap-1">
            Relief
            <Tooltip>
              <TooltipTrigger asChild>
                <Info className="size-3.5 text-gray-400 cursor-help" />
              </TooltipTrigger>
              <TooltipContent>
                Whether the next guard arrived to take over at the scheduled
                end. When known, shows their name.
              </TooltipContent>
            </Tooltip>
          </dt>
          <dd className="flex-1">
            {row.reliefArrived
              ? (row.reliefGuardName ?? <span className="text-emerald-700">Arrived</span>)
              : <span className="text-amber-700">No relief — guard stayed</span>}
          </dd>
        </div>
      </dl>

      {/* Right: review / audit */}
      <div className="space-y-3">
        {row.reviewStatus === 'pending' && canEdit && (
          <ApproveDenyButtons
            rowId={row.id}
            onApprove={async (id, note) => reviewExtension(id, 'approved', note)}
            onDeny={   async (id, note) => reviewExtension(id, 'denied',   note)}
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
                label={`Extension for ${row.guardName} · ${row.workDate}`}
                onSubmit={auditApproveExtension}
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
