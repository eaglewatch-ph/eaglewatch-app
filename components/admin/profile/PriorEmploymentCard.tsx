// components/admin/profile/PriorEmploymentCard.tsx
// Display-only "Previous Employment (outside Eagle Watch)" card body for the
// guard profile's Employment tab (spec §4). CRUD lives on the edit form.
'use client'

import Link from 'next/link'
import { Pencil } from 'lucide-react'
import { outsideDaysFromRows, type PriorEmploymentRow } from '@/lib/experience/prior'
import { DAYS_PER_YEAR, OUTSIDE_YEARS_DISPLAY_MIN } from '@/lib/experience/constants'
import PriorEmploymentRowView from './PriorEmploymentRowView'
import { LoadFailedAlert } from '@/components/ui/load-failed-alert'
import { cn } from '@/lib/utils'
import { TAP_MD } from '@/lib/ui/tap-target'

export default function PriorEmploymentCard({
  rows, employeeId, canEdit,
}: {
  /** null = the read failed: an alert, never "No previous employment on file". */
  rows: PriorEmploymentRow[] | null
  employeeId: string
  canEdit: boolean
}) {
  if (rows === null) return <LoadFailedAlert what="the previous employment" />
  const outsideYears = outsideDaysFromRows(rows) / DAYS_PER_YEAR

  return (
    <div className="space-y-2">
      <div className="flex items-center justify-between gap-2 flex-wrap">
        {outsideYears >= OUTSIDE_YEARS_DISPLAY_MIN ? (
          <p className="text-xs text-muted-foreground">
            Counted outside experience: <strong className="text-foreground">+{outsideYears.toFixed(1)} yrs</strong>
          </p>
        ) : (
          <span />
        )}
        {canEdit && (
          <Link
            href={`/dashboard/admin/human-resources/employees/${employeeId}/edit#prior-employment`}
            className={cn('inline-flex items-center gap-1 text-xs text-link hover:underline', TAP_MD)}
          >
            <Pencil className="h-3 w-3" aria-hidden="true" />
            {rows.length > 0 ? 'Edit' : 'Add'}
          </Link>
        )}
      </div>

      {rows.length === 0 ? (
        <p className="text-sm text-muted-foreground">No previous employment on file.</p>
      ) : (
        <ul className="space-y-2">
          {rows.map((r) => (
            <li key={r.id} className="rounded border p-3 text-sm">
              <PriorEmploymentRowView row={r} />
            </li>
          ))}
        </ul>
      )}
      <p className="text-xs text-muted-foreground">
        Overlaps among these rows are merged; overlaps with Eagle Watch service are not clipped.
      </p>
    </div>
  )
}
