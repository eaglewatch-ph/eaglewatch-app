'use client'
import { useState } from 'react'
import { AlertTriangle } from 'lucide-react'
import { voidIas, unvoidIas } from '@/lib/ias/correction-actions'
import {
  Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle,
} from '@/components/ui/dialog'
import { Button } from '@/components/ui/button'
import { Label } from '@/components/ui/label'
import { Textarea } from '@/components/ui/textarea'
import { isNextRedirect } from '@/lib/offline/queue-handlers'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'
import { maybeDoneText, actionFailureText } from '@/lib/ui/failure-text'
import { isSignedOutRejection } from '@/lib/auth/signed-out'
import { UNSAVED_EDITS_TOAST_TEXT, noteServerReached, useSafeRefresh } from '@/lib/ui/safe-refresh'

type Props = {
  iasId: string
  blotter: string | null
  mode: 'void' | 'unvoid'
  relatedWarning?: string | null   // e.g. "This guard has disciplinary records issued from this IAS."
  onClose: () => void
}

export function VoidIasDialog({ iasId, blotter, mode, relatedWarning, onClose }: Props) {
  const safeRefresh = useSafeRefresh()
  const [reason, setReason] = useState('')
  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [successWarning, setSuccessWarning] = useState<string | null>(null)

  async function submit() {
    if (!reason.trim()) { setError('A reason is required.'); return }
    setSubmitting(true); setError(null)
    try {
      const r = mode === 'void'
        ? await voidIas({ iasId, reason })
        : await unvoidIas({ iasId, reason })
      // The server answered: a returned refusal revalidates nothing, so a refresh an earlier rejected attempt left owed runs here (the ok path repaints below).
      const owed = noteServerReached()
      if (!r.ok) {
        setError(r.error); setSubmitting(false)
        if (owed) void safeRefresh({ message: UNSAVED_EDITS_TOAST_TEXT })
        return
      }
      await safeRefresh() // the action revalidates nothing; awaited so the dialog stays locked until the refreshed IAS is decided
      if (r.warning) { setSuccessWarning(r.warning); setSubmitting(false); return }
      onClose()
    } catch (e) {
      if (isNextRedirect(e)) return // navigation in progress — no message
      addBreadcrumbLazy('action.rejected', mode === 'void' ? 'ias:void' : 'ias:unvoid')
      // The call rejected, so the change may have landed: refresh once so the page behind shows the truth.
      setError(actionFailureText(e, mode === 'void' ? maybeDoneText('Void', 'voided') : maybeDoneText('Restore', 'restored')))
      setSubmitting(false)
      // One probed refresh; the dialog stays open with the typed reason, hence the "your changes are still here" wording when the server is down.
      if (!isSignedOutRejection(e)) void safeRefresh({ message: UNSAVED_EDITS_TOAST_TEXT })
    }
  }

  // Radix drives Escape / backdrop-click / scroll-lock / focus-trap / return-focus.
  // Block dismissal while a request is in flight (preserves the submitting lock).
  return (
    <Dialog open onOpenChange={(o) => { if (!o && !submitting) onClose() }}>
      <DialogContent
        className="sm:max-w-md"
        onInteractOutside={(e) => { if (submitting) e.preventDefault() }}
        onEscapeKeyDown={(e) => { if (submitting) e.preventDefault() }}
      >
        <DialogHeader>
          <DialogTitle>
            {mode === 'void' ? 'Void IAS' : 'Un-void IAS'}{blotter ? ` — ${blotter}` : ''}
          </DialogTitle>
          {successWarning ? (
            <DialogDescription>{mode === 'void' ? 'IAS voided.' : 'IAS restored.'}</DialogDescription>
          ) : (
            <DialogDescription>
              {mode === 'void'
                ? 'This cancels the disciplinary record (reversible) and re-opens its source flag for re-filing.'
                : 'This restores the IAS to active. It does not rebuild the source flag.'}
            </DialogDescription>
          )}
        </DialogHeader>

        {successWarning ? (
          <>
            <p className="flex items-start gap-2 rounded-lg bg-amber-50 px-3 py-2 text-xs text-amber-800 ring-1 ring-amber-200">
              <AlertTriangle className="mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
              <span>{successWarning}</span>
            </p>
            <DialogFooter>
              <Button type="button" onClick={onClose}>Done</Button>
            </DialogFooter>
          </>
        ) : (
          <>
            {mode === 'void' && relatedWarning && (
              <p className="flex items-start gap-2 rounded-lg bg-amber-50 px-3 py-2 text-xs text-amber-800 ring-1 ring-amber-200">
                <AlertTriangle className="mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
                <span>{relatedWarning}</span>
              </p>
            )}
            <div className="grid gap-1.5">
              <Label htmlFor="void-reason" className="text-xs">
                Reason <span className="text-rose-600">*</span>
              </Label>
              <Textarea
                id="void-reason"
                value={reason}
                onChange={(e) => setReason(e.target.value)}
                rows={3}
                required
                aria-required="true"
                aria-invalid={!!error}
                disabled={submitting}
                autoFocus
              />
              {error && <p role="alert" className="text-xs text-rose-600">{error}</p>}
            </div>
            <DialogFooter>
              <Button type="button" variant="ghost" onClick={onClose} disabled={submitting}>Cancel</Button>
              <Button
                type="button"
                variant={mode === 'void' ? 'destructive' : 'default'}
                onClick={submit}
                disabled={submitting}
              >
                {submitting ? 'Working…' : mode === 'void' ? 'Void IAS' : 'Un-void IAS'}
              </Button>
            </DialogFooter>
          </>
        )}
      </DialogContent>
    </Dialog>
  )
}
