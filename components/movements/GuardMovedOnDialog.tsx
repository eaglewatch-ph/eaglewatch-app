'use client'

// "Guard has moved on" (#1752): a revert (cancel / withdraw / back to pending) was stopped because the guard is no longer where the movement
// put them, so putting them back would overwrite what happened since. Nothing was changed. The body is the server's own sentence (it names the
// guard, where they are now and where the cancel would have put them). An admin may choose "Cancel the record only" (the record is cancelled,
// the guard is left exactly as they are); everyone else, and an admin where the server does not offer it, can only read it and close.
// Same dialog primitive, Escape / focus handling and busy state as StoreClosedRevertDialog, whose prompt queue owns this dialog.

import type { ReactNode } from 'react'
import ConfirmActionDialog from '@/components/ConfirmActionDialog'

export const GUARD_MOVED_ON_TITLE = 'Guard has moved on'
export const RECORD_ONLY_LABEL = 'Cancel the record only'
export const RECORD_ONLY_PENDING_LABEL = 'Cancelling…'
/** A withdrawal words its record-only choice as a withdrawal (R1-B11); the cancel labels above stay the default. */
export const WITHDRAW_RECORD_ONLY_LABEL = 'Withdraw the record only'
export const WITHDRAW_RECORD_ONLY_PENDING_LABEL = 'Withdrawing…'
export const KEEP_IT_LABEL = 'Keep it'

export function GuardMovedOnDialog({
  open, onOpenChange, message, canCancelRecordOnly, pending, onConfirm, queued, settling = false, toStatus,
}: {
  open: boolean
  /** Escape, outside click and the dismiss button ("Keep it" / "Close") call this with false: nothing runs. */
  onOpenChange: (open: boolean) => void
  /** The server's sentence (`error` of the refusal). */
  message: ReactNode
  /** Offer "Cancel the record only" (the server's `guardMovedOn.canCancelRecordOnly`). Without it the dialog only informs. */
  canCancelRecordOnly: boolean
  pending?: boolean
  /** "Cancel the record only" was pressed (never called without `canCancelRecordOnly`). */
  onConfirm: () => void
  /** How many prompts wait in the queue (this one included). A "1 of N" cue shows when more than one does. */
  queued?: number
  /** Both buttons are aria-disabled while the prompt has just replaced another (see StoreClosedRevertDialog). */
  settling?: boolean
  /** The transition the admin asked for; 'withdrawn' words the record-only button as a withdrawal, anything else as a cancel. */
  toStatus?: string
}) {
  const withdrawing = toStatus === 'withdrawn'
  return (
    <ConfirmActionDialog
      open={open}
      onOpenChange={onOpenChange}
      title={GUARD_MOVED_ON_TITLE}
      description={queued && queued > 1 ? (<>{message}<span className="mt-2 block text-xs text-muted-foreground">1 of {queued}</span></>) : message}
      confirmLabel={canCancelRecordOnly ? (withdrawing ? WITHDRAW_RECORD_ONLY_LABEL : RECORD_ONLY_LABEL) : 'OK'}
      pendingLabel={withdrawing ? WITHDRAW_RECORD_ONLY_PENDING_LABEL : RECORD_ONLY_PENDING_LABEL}
      cancelLabel={KEEP_IT_LABEL}
      hideCancel={!canCancelRecordOnly}
      pending={pending}
      softDisabled={settling && !pending}
      ignoreKeyRepeat
      onConfirm={canCancelRecordOnly ? onConfirm : () => onOpenChange(false)}
    />
  )
}
