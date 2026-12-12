'use client'
import { TAP_SM } from '@/lib/ui/tap-target'

// "Set last duty date" dialog for Review-tab cases with a null
// last_duty_date (typically backfilled / sweep-adopted with no DTR data).
// Clone of the AddressEditDialog pattern: re-seed on open, server action,
// onSaved refresh. Saving recomputes the hold state immediately.

import { useState, useTransition } from 'react'
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
  DialogFooter,
} from '@/components/ui/dialog'
import { updateCaseLastDutyDate } from '@/app/dashboard/admin/deployment/awol-notices/actions'
import { noteServerReached, useSafeRefresh } from '@/lib/ui/safe-refresh'
import { actionFailureText, maybeDoneText } from '@/lib/ui/failure-text'
import { isSignedOutRejection } from '@/lib/auth/signed-out'
import { isNextRedirect } from '@/lib/offline/queue-handlers'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'

export default function LastDutyDateDialog({
  open,
  onOpenChange,
  caseId,
  guardName,
  initial,
  max,
  onSaved,
}: {
  open: boolean
  onOpenChange: (v: boolean) => void
  caseId: string
  guardName: string
  /** Current last_duty_date ('YYYY-MM-DD') or '' when unset. */
  initial: string
  /** PHT today ('YYYY-MM-DD') — caps the picker; server-computed to avoid tz drift. */
  max?: string
  onSaved?: () => void
}) {
  const [date, setDate] = useState(initial)
  const [error, setError] = useState<string | null>(null)
  const [submitting, setSubmitting] = useState(false)
  const [, startTransition] = useTransition()
  const safeRefresh = useSafeRefresh()

  // Re-seed each time the dialog OPENS (not whenever `initial` changes) — the component stays mounted, so edits abandoned via Cancel would
  // otherwise reappear, but a recovery refresh after a rejected save (fresh props while still open) must not overwrite the picked date or the
  // "may already be saved" text.
  const [wasOpen, setWasOpen] = useState(open)
  if (open !== wasOpen) {
    setWasOpen(open)
    if (open) {
      setDate(initial)
      setError(null)
    }
  }

  function handleSubmit(e: React.FormEvent) {
    e.preventDefault()
    if (!date) {
      setError('Pick the guard’s last day on duty.')
      return
    }
    setError(null)
    setSubmitting(true)
    startTransition(async () => {
      let res: Awaited<ReturnType<typeof updateCaseLastDutyDate>>
      try {
        res = await updateCaseLastDutyDate({ caseId, lastDutyDate: date })
      } catch (e) {
        // As in AddressEditDialog: the dialog stays open with the picked date, fixed text, one breadcrumb, one probed refresh (none when signed out).
        setSubmitting(false)
        if (isNextRedirect(e)) return
        addBreadcrumbLazy('action.rejected', 'awol-last-duty:save')
        setError(actionFailureText(e, maybeDoneText('Save', 'saved')))
        if (!isSignedOutRejection(e)) void safeRefresh()
        return
      }
      setSubmitting(false)
      // The server answered; the action revalidates nothing, so onSaved below is the one repaint. A returned error runs only a refresh an
      // earlier rejected attempt left owed.
      const owed = noteServerReached()
      if (!res.ok) { setError(res.error); if (owed) void safeRefresh(); return }
      onOpenChange(false)
      ;(onSaved ?? (() => location.reload()))()
    })
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-sm">
        <DialogHeader>
          <DialogTitle>Set last duty date</DialogTitle>
          <DialogDescription>
            {guardName}. The hold state recomputes immediately — with a date the case
            becomes confirmable once the covering DMC is signed (or under warn-only).
          </DialogDescription>
        </DialogHeader>
        <form onSubmit={handleSubmit} className="space-y-3 pt-2">
          <div>
            <label className="block text-sm font-medium text-slate-700 mb-1">Last day on duty</label>
            <input
              type="date"
              value={date}
              max={max}
              onChange={(e) => setDate(e.target.value)}
              className={`w-full rounded-md border border-slate-300 bg-white px-3 py-2 text-base sm:text-sm focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-500 ${TAP_SM}`}
            />
          </div>
          {error && <p className="text-sm text-red-600">{error}</p>}
          <DialogFooter>
            <button
              type="button"
              onClick={() => onOpenChange(false)}
              className={`inline-flex items-center rounded-md border border-slate-300 px-3 py-1.5 text-sm text-slate-700 hover:bg-slate-50 ${TAP_SM}`}
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={submitting}
              className={`inline-flex items-center rounded-md bg-blue-600 px-3 py-1.5 text-sm font-medium text-white hover:bg-blue-700 disabled:opacity-50 ${TAP_SM}`}
            >
              {submitting ? 'Saving…' : 'Save date'}
            </button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}
