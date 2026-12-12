'use client'

// The "complete it with a reason" prompt of the expired-licence duty block (plan 2026-11-17-licence-duty-block, owner decision O8).
// Shown by the shared prompt owner (StoreClosedRevertDialog's `useStoreClosedPrompt`) ONLY when the server answered a movement / request
// action with `licenceBlocked` AND `canOverride` (a Deployment editor, decided in SQL): a posting or a reversal of a person whose security
// licence is expired or has no date. A non-editor never reaches this dialog: they read the fixed sentence as a toast, and in `report` mode
// the server never answers such a reply, so nothing is ever asked. The reason is required, 1-500 characters after trim (O5); the database
// re-checks the actor and the bounds, this only keeps the button honest.
import { useState, type ReactNode } from 'react'
import ConfirmActionDialog from '@/components/ConfirmActionDialog'
import { LICENCE_REASON_MAX } from '@/lib/movements/licence-gate'
import { TAP_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'

export const LICENCE_REASON_TITLE = 'Complete this with a reason?'
export const LICENCE_REASON_CONFIRM_LABEL = 'Complete with this reason'
export const LICENCE_REASON_PENDING_LABEL = 'Completing…'
export const LICENCE_REASON_LABEL = 'Reason for override'

export function LicenceReasonDialog({
  open, onOpenChange, message, pending, onConfirm, queued, settling = false, title = LICENCE_REASON_TITLE, confirmLabel = LICENCE_REASON_CONFIRM_LABEL,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  /** The server's fixed sentence (it names the licence state). */
  message: ReactNode
  pending?: boolean
  /** Called with the TRIMMED reason, only when it is 1-500 characters. */
  onConfirm: (reason: string) => void
  queued?: number
  settling?: boolean
  title?: string
  confirmLabel?: string
}) {
  const [reason, setReason] = useState('')
  const trimmed = reason.trim()
  const valid = trimmed.length > 0 && trimmed.length <= LICENCE_REASON_MAX
  return (
    <ConfirmActionDialog
      open={open}
      onOpenChange={onOpenChange}
      title={title}
      description={queued && queued > 1 ? (<>{message}<span className="mt-2 block text-xs text-muted-foreground">1 of {queued}</span></>) : message}
      confirmLabel={confirmLabel}
      pendingLabel={LICENCE_REASON_PENDING_LABEL}
      pending={pending}
      softDisabled={settling && !pending}
      confirmDisabled={!valid}
      ignoreKeyRepeat
      onConfirm={() => { if (valid) onConfirm(trimmed) }}
    >
      <label className="block text-sm font-medium" htmlFor="licence-override-reason">{LICENCE_REASON_LABEL}</label>
      <textarea
        id="licence-override-reason"
        className={cn(TAP_MD, 'mt-1 w-full rounded-md border px-2 py-1 text-base md:text-sm')}
        rows={3}
        maxLength={LICENCE_REASON_MAX + 100}
        value={reason}
        onChange={(e) => setReason(e.target.value)}
        aria-describedby="licence-override-reason-count"
      />
      <span id="licence-override-reason-count" className="text-xs text-muted-foreground">{trimmed.length}/{LICENCE_REASON_MAX}</span>
    </ConfirmActionDialog>
  )
}
