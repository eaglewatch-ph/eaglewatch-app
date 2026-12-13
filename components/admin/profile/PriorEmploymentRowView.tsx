// components/admin/profile/PriorEmploymentRowView.tsx
// Read-only render of one employee_prior_employment row — shared by the
// profile card and the edit-form editor so the two surfaces can't drift.
'use client'

import { isCountable, type PriorEmploymentRow } from '@/lib/experience/prior'
import { fmtDate } from '@/lib/experience/format'
import { StatusChip } from '@/components/ui/status-chip'

export default function PriorEmploymentRowView({ row }: { row: PriorEmploymentRow }) {
  return (
    <>
      <div className="flex justify-between items-baseline gap-2 flex-wrap">
        <strong className="text-foreground break-words min-w-0">
          {row.employer_name}{row.position ? ` — ${row.position}` : ''}
        </strong>
        <span className="text-xs text-muted-foreground">{fmtDate(row.start_date)} → {fmtDate(row.end_date)}</span>
      </div>
      <div className="mt-1 flex items-center gap-2 flex-wrap">
        {row.is_security_role && (
          <StatusChip tone="success">Security role</StatusChip>
        )}
        {!isCountable(row) && (
          <span title="Missing a start or end date — not counted toward experience">
            <StatusChip tone="warning" icon="attention">Not counted</StatusChip>
          </span>
        )}
      </div>
      {row.notes && <p className="text-foreground mt-1 text-xs break-words">{row.notes}</p>}
    </>
  )
}
