'use client'

// "Withdraw submission" — returns the SA's own pending submission to draft so
// they can edit and resubmit. Confirms in an AlertDialog (never window.confirm);
// the server action re-checks everything (owner only, pending + submitted only).

import { useState, useTransition } from 'react'
import { withdrawPayrollSubmission } from './actions'
import ConfirmActionDialog from '@/components/ConfirmActionDialog'
import { TAP_ALWAYS } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'

export default function WithdrawButton({ payrollDmcId }: { payrollDmcId: string }) {
  const [open, setOpen] = useState(false)
  const [msg, setMsg] = useState<string | null>(null)
  const [isPending, startTransition] = useTransition()

  function confirmWithdraw() {
    startTransition(async () => {
      const res = await withdrawPayrollSubmission({ payrollDmcId })
      if (res.error) setMsg(res.error)
      else setMsg(null)
      setOpen(false)
      // On success the action revalidates the page; it re-renders as a draft.
    })
  }

  return (
    <div className="flex flex-wrap items-center gap-3">
      <button
        type="button"
        onClick={() => { setMsg(null); setOpen(true) }}
        disabled={isPending}
        className={cn('text-sm rounded-lg px-4 py-2 font-medium border border-amber-300 bg-white text-amber-900 hover:bg-amber-50 disabled:opacity-50', TAP_ALWAYS)}
      >
        Withdraw submission
      </button>
      <span className="text-xs text-gray-600">
        Returns this payroll to draft so you can edit and resubmit.
      </span>
      {msg && <span role="alert" className="text-xs text-red-600">{msg}</span>}

      <ConfirmActionDialog
        open={open}
        onOpenChange={setOpen}
        title="Withdraw this submission?"
        description="It goes back to draft and leaves the admin's review queue. You can edit cells and submit again."
        confirmLabel="Withdraw"
        pendingLabel="Withdrawing…"
        pending={isPending}
        onConfirm={confirmWithdraw}
      />
    </div>
  )
}
