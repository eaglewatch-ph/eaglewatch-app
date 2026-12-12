'use client'
// "N AI suggestions haven't been reviewed — continue anyway?" for the UIR queue (3c, owner decision 5).
// Non-blocking by design: Continue always works; the host decides what Continue and Review do.
import { useEffect, useRef } from 'react'
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription,
  AlertDialogFooter, AlertDialogHeader, AlertDialogTitle,
} from '@/components/ui/alert-dialog'
import { TAP_ALWAYS } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'

export type UirAiNudge = { title: string; body: string; continueLabel: string; onContinue: () => void; onReview?: () => void }

export default function UirAiNudgeDialog({ nudge, onClose }: { nudge: UirAiNudge | null; onClose: () => void }) {
  // Continue is a Radix Action: our handler closes AND Radix then reports onOpenChange(false). Fire the host's onClose once per nudge.
  const closed = useRef(false)
  useEffect(() => { if (nudge) closed.current = false }, [nudge])
  const close = () => { if (closed.current) return; closed.current = true; onClose() }
  return (
    <AlertDialog open={nudge !== null} onOpenChange={(o) => { if (!o) close() }}>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>{nudge?.title}</AlertDialogTitle>
          <AlertDialogDescription>{nudge?.body}</AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel className={TAP_ALWAYS}>Cancel</AlertDialogCancel>
          {nudge?.onReview && (
            <button
              type="button"
              className={cn('inline-flex items-center rounded-md border border-amber-300 bg-white px-4 py-2 text-sm font-medium', TAP_ALWAYS)}
              onClick={() => { const review = nudge.onReview; close(); review?.() }}
            >
              Review suggestions
            </button>
          )}
          <AlertDialogAction className={TAP_ALWAYS} onClick={() => { const go = nudge?.onContinue; close(); go?.() }}>
            {nudge?.continueLabel}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  )
}
