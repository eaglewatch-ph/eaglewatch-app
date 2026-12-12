// components/admin/profile/PriorEmploymentRowView.tsx
// Read-only render of one employee_prior_employment row — shared by the
// profile card and the edit-form editor so the two surfaces can't drift.
'use client'

import { isCountable, type PriorEmploymentRow } from '@/lib/experience/prior'
import { fmtDate } from '@/lib/experience/format'

export default function PriorEmploymentRowView({ row }: { row: PriorEmploymentRow }) {
  return (
    <>
      <div className="flex justify-between items-baseline gap-2">
        <strong className="text-gray-900">
          {row.employer_name}{row.position ? ` — ${row.position}` : ''}
        </strong>
        <span className="text-xs text-gray-500">{fmtDate(row.start_date)} → {fmtDate(row.end_date)}</span>
      </div>
      <div className="mt-1 flex items-center gap-2 flex-wrap">
        {row.is_security_role && (
          <span className="text-[11px] rounded-full bg-green-50 border border-green-200 text-green-700 px-1.5 py-0.5">Security role</span>
        )}
        {!isCountable(row) && (
          <span className="text-[11px] rounded-full bg-amber-50 border border-amber-200 text-amber-700 px-1.5 py-0.5"
                title="Missing a start or end date — not counted toward experience">
            Not counted
          </span>
        )}
      </div>
      {row.notes && <p className="text-gray-700 mt-1 text-xs">{row.notes}</p>}
    </>
  )
}
