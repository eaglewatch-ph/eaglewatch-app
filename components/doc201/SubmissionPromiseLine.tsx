'use client'

// The hard-copy line of a PENDING Renewals row: "Hard copy promised by Nov 12" (red once the day has passed), or "Original with a
// supervisor since Nov 10", plus, for HR, the control that opens SubmissionPromiseDialog to set / change the promise. Plain-data props
// only (invariant: nothing but strings cross the RSC boundary); `today` is the server's PHT day, never read from the device clock.

import { useState } from 'react'
import SubmissionPromiseDialog from '@/components/doc201/SubmissionPromiseDialog'
import { formatShortDatePHT } from '@/lib/datetime/pht'
import { TAP_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'

export type SubmissionPromiseInfo = {
  submissionId: string
  guardName: string
  docLabel: string
  /** YYYY-MM-DD the guard said the original would arrive by; null = no promise on the row. */
  promisedBy: string | null
  /** 'will_submit' | 'collected' (a supervisor already holds the original); null when there is no promise. */
  kind: string | null
  collectedOn: string | null
  /** 'guard' | 'supervisor' | 'hr' | null */
  promiserRole: string | null
}

const WHO: Record<string, string> = { guard: 'the guard', supervisor: 'a supervisor', hr: 'HR' }

export default function SubmissionPromiseLine({ info, today, canEdit }: { info: SubmissionPromiseInfo; today: string; canEdit: boolean }) {
  const [open, setOpen] = useState(false)
  const collected = info.kind === 'collected'
  const overdue = !collected && !!info.promisedBy && info.promisedBy < today
  const who = info.promiserRole ? WHO[info.promiserRole] : null

  if (!info.promisedBy && !canEdit) return null
  return (
    // The Submitted cell is whitespace-nowrap; without this the promise sentence stretched it and pushed Scan / Actions off-screen at 1280.
    <div className="max-w-[14rem] whitespace-normal break-words text-[11px] leading-tight" data-testid="submission-promise-line">
      {collected ? (
        <span className="text-emerald-700">Original with a supervisor{info.collectedOn ? ` since ${formatShortDatePHT(info.collectedOn)}` : ''}</span>
      ) : info.promisedBy ? (
        <span className={overdue ? 'font-semibold text-red-700' : 'text-amber-800'} data-overdue={overdue ? 'true' : 'false'}>
          Hard copy due {formatShortDatePHT(info.promisedBy)}{overdue ? ' — past due date' : ''}{who ? ` (${who})` : ''}
        </span>
      ) : (
        <span className="text-gray-500">No hard-copy due date</span>
      )}
      {canEdit && (
        <>
          {' '}
          <button
            type="button" onClick={() => setOpen(true)}
            className={cn(TAP_MD, 'inline-flex items-center font-medium text-blue-700 hover:underline')}
            aria-label={`${info.promisedBy ? 'Change' : 'Set'} hard-copy due date for ${info.guardName} ${info.docLabel}`}
          >
            {info.promisedBy ? 'Change due date' : 'Set due date'}
          </button>
          <SubmissionPromiseDialog
            target={open ? { submissionId: info.submissionId, guardName: info.guardName, docLabel: info.docLabel, currentPromisedBy: info.promisedBy, promiserRole: info.promiserRole } : null}
            today={today}
            onClose={() => setOpen(false)}
          />
        </>
      )}
    </div>
  )
}
