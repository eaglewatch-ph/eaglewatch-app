'use client'

// The SA's "Submit for approval" control: the open-duty hint, the button, and the AlertDialog confirm. onConfirm runs the submit.
// The button is enabled while idle (the server decides and explains an open-duty refusal) unless the period has not reached its
// last day for the SA's own submission (`opensOn`): then it is disabled with a neutral hint. That gate is UX only; the action is the
// real one. The confirm names the period and the lock, because a submitted period refuses new sound-offs and inspections.

import { useId, useState } from 'react'
import ConfirmActionDialog from '@/components/ConfirmActionDialog'
import { TAP_ALWAYS } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'
import { formatShortDatePHT } from '@/lib/datetime/pht'
import OnDutyNowPill from '@/components/sa-payroll/OnDutyNowPill'

export default function SubmitForApproval({
  openDutyCount, onDutyNowAt = null, opensOn, periodStart, periodEnd, isPending, onConfirm,
}: {
  openDutyCount: number
  onDutyNowAt?: string | null
  /** The day Submit opens (the period's last day) when the SA cannot submit yet, else null. */
  opensOn: string | null
  periodStart: string
  periodEnd: string
  isPending: boolean
  onConfirm: () => void
}) {
  const [open, setOpen] = useState(false)
  const hintId = useId()
  return (
    <div className="flex items-center justify-end gap-3">
      {openDutyCount > 0 && (
        <span className="text-xs text-red-600">
          {openDutyCount} incomplete {openDutyCount === 1 ? 'duty' : 'duties'} — Submit will be refused until each has a Start and an End.
        </span>
      )}
      {onDutyNowAt && (
        <OnDutyNowPill at={onDutyNowAt} />
      )}
      {opensOn && (
        <span id={hintId} className="text-xs text-gray-600">
          You can submit from {formatShortDatePHT(opensOn)}, after your last duty in this period. Submit once per cutoff, not after each duty.
        </span>
      )}
      <button
        onClick={() => setOpen(true)}
        disabled={isPending || !!opensOn}
        aria-describedby={opensOn ? hintId : undefined}
        className={cn('text-sm rounded-lg px-4 py-2 font-medium bg-blue-600 text-white hover:bg-blue-700 disabled:opacity-50', TAP_ALWAYS)}
      >
        Submit for approval
      </button>
      <ConfirmActionDialog
        open={open && !opensOn}
        onOpenChange={setOpen}
        title="Submit for approval?"
        description={`Submit this DMC for ${formatShortDatePHT(periodStart)} – ${formatShortDatePHT(periodEnd)} for approval? After submitting, you can't edit cells, and no new sound-offs or inspections can be filed for any day in this period unless the submission is withdrawn or sent back.`}
        confirmLabel="Submit"
        onConfirm={() => { setOpen(false); onConfirm() }}
      />
    </div>
  )
}
