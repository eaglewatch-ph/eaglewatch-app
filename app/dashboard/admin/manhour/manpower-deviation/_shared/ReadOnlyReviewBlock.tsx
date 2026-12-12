// app/dashboard/admin/manhour/manpower-deviation/_shared/ReadOnlyReviewBlock.tsx
//
// Renders a past review/audit decision inside an expanded panel. Used by
// all 3 stream expanded panels for the approved / denied / audited_approved
// states. Single-purpose presentational component — no state, no actions.

'use client'

import StatusPill from '@/components/admin/queue-page/StatusPill'
import { PhtDateTime } from '@/components/datetime/PhtDateTime'

type Props = {
  decision: 'approved' | 'denied' | 'audited_approved'
  note: string | null
  reviewedAt: string | null   // ISO timestamp
  reviewedBy: string | null   // display name
  /** Optional sublabel — e.g. "Original denial" or "Audit override" — used
   *  when rendering both the denial AND the override on an audited_approved row. */
  sublabel?: string
}

export default function ReadOnlyReviewBlock({ decision, note, reviewedAt, reviewedBy, sublabel }: Props) {
  const tone =
    decision === 'approved' ? 'approved' :
    decision === 'denied'   ? 'cancelled' :
                              'info'
  const label =
    decision === 'approved' ? 'Approved' :
    decision === 'denied'   ? 'Denied' :
                              'Audited & Approved'
  return (
    <div className="border rounded-md p-3 bg-white space-y-1.5 text-sm">
      <div className="flex items-center gap-2">
        <StatusPill tone={tone} label={label} />
        {sublabel && <span className="text-xs text-gray-500">{sublabel}</span>}
      </div>
      <div className="text-gray-700">
        <span className="text-gray-500">Note:</span> {note?.trim() ? note : <em className="text-gray-400">—</em>}
      </div>
      <div className="text-xs text-gray-500">
        by {reviewedBy ?? 'Unknown'} · <PhtDateTime value={reviewedAt} preset="medium" />
      </div>
    </div>
  )
}
