// app/dashboard/admin/manhour/manpower-deviation/UndertimeExpandedPanel.tsx
//
// Inline expanded panel for an Undertime row. Same structure as
// ExtensionExpandedPanel; metadata fields show prescribed / actual /
// shortage hours as time ranges instead of bare durations.

'use client'

import { Info } from 'lucide-react'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import { formatHourAmPm } from '@/lib/deviation/format-time-range'
import ReadOnlyReviewBlock from './_shared/ReadOnlyReviewBlock'
import ApproveDenyButtons  from './_shared/ApproveDenyButtons'
import AuditApproveButton  from './_shared/AuditApproveButton'
import { reviewUndertime, auditApproveUndertime } from './duty-gaps-actions'
import type { UndertimeRow } from './undertime-config'

type Props = {
  row: UndertimeRow
  isAdmin: boolean
  /** Manhour-section edit right (classification axis), threaded down from
   *  page.tsx. Defaults to false so a missing prop fails closed — the pending
   *  row drops its Approve/Deny pair and the denied row drops the Audit &
   *  Approve override, leaving the panel a pure read surface. Distinct from
   *  `isAdmin`, which is the ROLE axis and is classification-blind. */
  canEdit?: boolean
}

function hrLabel(n: number): string {
  const rounded = Math.abs(n)
  const display = Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(1)
  return `${display} hour${rounded === 1 ? '' : 's'}`
}

function fullShiftLabel(shift: string): string {
  if (shift === 'DS') return 'Day Shift (DS)'
  if (shift === 'NS') return 'Night Shift (NS)'
  return '—'
}

function rangeLabel(startH: number | undefined, durationHours: number): string {
  if (startH == null) return hrLabel(durationHours)
  const endH = startH + durationHours
  return `${formatHourAmPm(startH)} - ${formatHourAmPm(endH)} (${hrLabel(durationHours)})`
}

export default function UndertimeExpandedPanel({ row, isAdmin, canEdit = false }: Props) {
  const start = row.shiftStartHours
  // The 'short' window is the missed slice at the END of the scheduled
  // shift: from (scheduledEnd - shortageHours) to scheduledEnd.
  const shortStart = start != null && row.scheduledEndHours != null
    ? row.scheduledEndHours - row.shortageHours
    : undefined
  const shortEnd = row.scheduledEndHours
  return (
    <div className="grid md:grid-cols-2 gap-4 p-4 bg-gray-50 border-t border-gray-200">
      {/* Left: metadata */}
      <dl className="text-sm space-y-1.5">
        <div className="flex flex-col md:flex-row"><dt className="md:w-44 text-gray-500 text-[11px] uppercase tracking-wider font-semibold md:text-sm md:normal-case md:tracking-normal md:font-normal">Reason</dt>          <dd className="flex-1">{row.reason ?? <em className="text-gray-400">—</em>}</dd></div>
        <div className="flex flex-col md:flex-row"><dt className="md:w-44 text-gray-500 text-[11px] uppercase tracking-wider font-semibold md:text-sm md:normal-case md:tracking-normal md:font-normal">Shift</dt>           <dd className="flex-1">{fullShiftLabel(row.shift)}</dd></div>
        <div className="flex flex-col md:flex-row"><dt className="md:w-44 text-gray-500 text-[11px] uppercase tracking-wider font-semibold md:text-sm md:normal-case md:tracking-normal md:font-normal">Prescribed Hours</dt> <dd className="flex-1">{rangeLabel(start, row.prescribedHours)}</dd></div>
        <div className="flex flex-col md:flex-row"><dt className="md:w-44 text-gray-500 text-[11px] uppercase tracking-wider font-semibold md:text-sm md:normal-case md:tracking-normal md:font-normal">Actual Hours</dt>     <dd className="flex-1">{rangeLabel(start, row.actualHours)}</dd></div>
        <div className="flex flex-col md:flex-row">
          <dt className="md:w-44 text-gray-500 text-[11px] uppercase tracking-wider font-semibold md:text-sm md:normal-case md:tracking-normal md:font-normal">Shortage</dt>
          <dd className="flex-1 text-red-700">
            {shortStart != null && shortEnd != null
              ? `${formatHourAmPm(shortStart)} - ${formatHourAmPm(shortEnd)} (${hrLabel(row.shortageHours)})`
              : `-${hrLabel(row.shortageHours)}`}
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
                Whether a relief guard arrived. When the relief came in early
                and let this guard leave, that's what produces the undertime.
              </TooltipContent>
            </Tooltip>
          </dt>
          <dd className="flex-1">{row.reliefArrived ? 'Arrived' : 'Did not arrive'}</dd>
        </div>
      </dl>

      {/* Right: review / audit */}
      <div className="space-y-3">
        {row.reviewStatus === 'pending' && canEdit && (
          <ApproveDenyButtons
            rowId={row.id}
            onApprove={async (id, note) => reviewUndertime(id, 'approved', note)}
            onDeny={   async (id, note) => reviewUndertime(id, 'denied',   note)}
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
                label={`Undertime for ${row.guardName} · ${row.workDate}`}
                onSubmit={auditApproveUndertime}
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
