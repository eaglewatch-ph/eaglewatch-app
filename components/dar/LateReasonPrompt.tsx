'use client'
// components/dar/LateReasonPrompt.tsx
//
// Soft-block confirmation dialog shown when the submitter tries to submit
// past the deadline. Captures a required free-text reason and forwards it
// to the submit action via the lateReason field on SaveInput.

import { useState } from 'react'
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog'
import { Label } from '@/components/ui/label'
import { TAP_ALWAYS } from '@/lib/ui/tap-target'

type Props = {
  open: boolean
  minutesLate: number
  onCancel: () => void
  onConfirm: (reason: string) => void
}

export function LateReasonPrompt({ open, minutesLate, onCancel, onConfirm }: Props) {
  const [reason, setReason] = useState('')
  const lateText = (() => {
    const h = Math.floor(minutesLate / 60)
    const m = minutesLate % 60
    return h > 0 ? `${h}h ${m}m` : `${m} min`
  })()

  function handleConfirm() {
    const trimmed = reason.trim()
    if (!trimmed) return
    onConfirm(trimmed)
    setReason('')
  }

  return (
    <AlertDialog open={open} onOpenChange={(o) => { if (!o) { onCancel(); setReason('') } }}>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>Submit past deadline?</AlertDialogTitle>
          <AlertDialogDescription>
            You're submitting {lateText} after the deadline. The submission will be
            recorded as late and a reason is required. Admins are notified.
          </AlertDialogDescription>
        </AlertDialogHeader>
        <div className="space-y-2 py-2">
          <Label htmlFor="late-reason">Reason for late submission</Label>
          <textarea
            id="late-reason"
            value={reason}
            onChange={(e) => setReason(e.target.value)}
            placeholder="e.g., power outage at site, lost connectivity until 11pm"
            className="min-h-[80px] w-full resize-none rounded-md border border-input bg-background px-3 py-2 text-base md:text-sm placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
            autoFocus
          />
        </div>
        <AlertDialogFooter>
          <AlertDialogCancel className={TAP_ALWAYS} onClick={() => { onCancel(); setReason('') }}>Cancel</AlertDialogCancel>
          <AlertDialogAction className={TAP_ALWAYS} onClick={handleConfirm} disabled={!reason.trim()}>
            Submit late
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  )
}
