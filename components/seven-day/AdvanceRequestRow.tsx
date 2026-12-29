'use client'

// One open advance request (a guard's expected day 7), with Resubmit (SA, when returned) and Approve / Return / Reject (approver, never on their
// own request). Used by the tab's "Coming up" panel and by the approvals list.
import type { ReactNode } from 'react'
import { Button } from '@/components/ui/button'
import { StatusChip } from '@/components/ui/status-chip'
import { PhtDate } from '@/components/datetime/PhtDate'
import { reasonWords } from '@/lib/seven-day/presets'
import type { SevenDayRights } from '@/lib/seven-day/rights'
import type { SevenDayAdvance } from '@/lib/seven-day/types'
import { TAP_MD } from '@/lib/ui/tap-target'
import { ADVANCE_STATUS_LABELS, isOwnSubmission } from './helpers'
import type { DecideOutcome } from './DecideDialog'

export function AdvanceRequestRow({ request: a, rights, viewerId, chip, onResubmit, onDecide }: {
  request: SevenDayAdvance
  rights: SevenDayRights
  viewerId: string
  /** Shown after the guard's name (the approvals list names the client). */
  chip?: ReactNode
  /** Absent where nothing can be returned to an SA (the approvals list shows only requests for approval). */
  onResubmit?: (request: SevenDayAdvance) => void
  onDecide: (request: SevenDayAdvance, outcome: Exclude<DecideOutcome, 'reopen'>) => void
}) {
  const own = isOwnSubmission(a, viewerId)
  return (
    <li className="flex flex-wrap items-center gap-x-3 gap-y-1 rounded-md border p-2 text-sm">
      <span className="font-medium break-words">{a.guard_full_name ?? '—'}</span>
      {chip}
      <span className="text-muted-foreground">day 7 expected <PhtDate ymd={a.expected_date} /></span>
      <StatusChip tone={a.status === 'approved' ? 'success' : a.status === 'rejected' ? 'danger' : 'warning'}>{ADVANCE_STATUS_LABELS[a.status]}</StatusChip>
      {a.current_submission && <span className="text-muted-foreground break-words">{reasonWords(a.current_submission.reason_preset, a.current_submission.reason_text)}</span>}
      {a.status === 'returned' && a.current_decision?.note && <span className="break-words">Returned: {a.current_decision.note}</span>}
      <span className="ml-auto flex flex-wrap gap-2">
        {onResubmit && rights.canSubmit && a.status === 'returned' && <Button type="button" className={TAP_MD} onClick={() => onResubmit(a)}>Resubmit</Button>}
        {rights.canDecide && a.status === 'for_approval' && !own && (
          <>
            <Button type="button" variant="success" className={TAP_MD} onClick={() => onDecide(a, 'approved')}>Approve</Button>
            <Button type="button" variant="outline" className={TAP_MD} onClick={() => onDecide(a, 'returned')}>Return</Button>
            <Button type="button" variant="destructive" className={TAP_MD} onClick={() => onDecide(a, 'rejected')}>Reject</Button>
          </>
        )}
      </span>
    </li>
  )
}
