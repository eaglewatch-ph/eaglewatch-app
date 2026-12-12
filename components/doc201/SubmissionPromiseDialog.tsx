'use client'

// HR on a pending Renewals row: set / replace / clear the hard-copy promise that lives on the submission (doc201_set_submission_promise;
// a replacement mints a new promise id, the old one stays in the audit log). A date change keeps the promiser already on the row (the server reads it); a NEW promise is the guard's. `today` is the
// server's PHT day (prop, invariant #5): default today + 7, bounds today..today + 30. T9 places it on the Renewals row.

import { useEffect, useRef, useState } from 'react'
import { toast } from 'sonner'
import ConfirmActionDialog from '@/components/ConfirmActionDialog'
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription, DialogFooter } from '@/components/ui/dialog'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'
import { actionFailureText, maybeDoneText } from '@/lib/ui/failure-text'
import { isSignedOutRejection } from '@/lib/auth/signed-out'
import { noteServerReached, useSafeRefresh } from '@/lib/ui/safe-refresh'
import { setSubmissionPromise } from '@/lib/doc201/promise-actions'
import { defaultPromiseDate, promiseBounds, promiseDateMessage, promiseDateProblem } from '@/lib/doc201/promise-dates'

export type SubmissionPromiseTarget = {
  submissionId: string
  guardName: string
  docLabel: string
  /** The promise already on the submission (YYYY-MM-DD), or null. */
  currentPromisedBy: string | null
  /** 'guard' | 'supervisor' | 'hr' | null: who made the promise now on the row; the field label follows it, like the row's "(the guard)" suffix. */
  promiserRole?: string | null
}

/** The date field's label for the promise now on the row: the same people the row names ("(the guard)" / "(a supervisor)" / "(HR)"). */
export function promiseFieldLabel(role: string | null | undefined): string {
  if (role === 'supervisor') return 'Supervisor will hand in the original by'
  if (role === 'hr') return 'Original due by (set by HR on the guard\u2019s behalf)'
  return 'Guard will hand in the original by'
}

export default function SubmissionPromiseDialog({ target, today, onClose }: { target: SubmissionPromiseTarget | null; today: string; onClose: () => void }) {
  const safeRefresh = useSafeRefresh()
  // A failed save leaves the dialog open with the typed date / note, so the recovery refresh is owed to the CLOSE (fresh props must not wipe
  // the open form). `skipIf` is read live when the probe settles; the owed flag clears only when a refresh actually ran.
  const openRef = useRef(!!target)
  const owedRef = useRef(false)
  useEffect(() => {
    openRef.current = !!target
    if (target || !owedRef.current) return
    void safeRefresh({ skipIf: () => openRef.current, onRefreshed: () => { owedRef.current = false } })
  }, [target, safeRefresh])
  // The host may unmount this dialog while a refresh is still owed (a literal `open`, a parent that stops rendering it). This cleanup runs after
  // useSafeRefresh's own (declared earlier), so the call lands on the unmounted instance and is handed to the settler instead of being lost.
  useEffect(() => () => { if (owedRef.current) void safeRefresh() }, [safeRefresh])
  const [date, setDate] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [confirmClear, setConfirmClear] = useState(false)

  useEffect(() => {
    if (!target) return
    setDate(target.currentPromisedBy ?? defaultPromiseDate(today)); setError(null); setBusy(false); setConfirmClear(false)
  }, [target, today])

  const problem = promiseDateProblem(date, today)
  const bounds = promiseBounds(today)

  async function save(promisedBy: string | null) {
    if (!target || busy) return
    setBusy(true); setError(null)
    try {
      const res = await setSubmissionPromise({
        submissionId: target.submissionId, promisedBy,
        // A date change of an existing promise names no promiser: the server keeps the stored one (supervisor / HR stay accountable).
        // Only a NEW promise defaults to the guard.
        ...(promisedBy ? { ...(target.currentPromisedBy ? {} : { promiser: { role: 'guard' as const } }), promiseId: crypto.randomUUID() } : {}),
      })
      // The server answered (ok or a returned error): drop a stale connection-lost toast. An ok revalidated the pages, so only a returned error can owe a refresh.
      const refreshOwed = noteServerReached()
      if ('error' in res) {
        setError(res.error); setBusy(false)
        if (res.stale || res.uncertain) { void safeRefresh(); owedRef.current = false }   // nothing was revalidated on these paths: one repaint; busy is already clear, so nothing is awaited
        else if (refreshOwed) owedRef.current = true   // owed to the close
        return
      }
      owedRef.current = false   // the action revalidated, which covers a refresh an earlier rejected save owed
      toast.success(promisedBy ? 'Due date saved.' : 'Due date removed.')   // the action revalidated (h21): no refresh here
      setBusy(false); setConfirmClear(false); onClose()
    } catch (e) {
      addBreadcrumbLazy('action.rejected', 'doc201:set-submission-promise')
      setError(actionFailureText(e, maybeDoneText('Save', 'saved'))); setBusy(false)
      if (!isSignedOutRejection(e)) owedRef.current = true   // the write may have landed: repaint when the dialog closes (a signed-out rejection wrote nothing, and the repaint would redirect to /login)
    }
  }

  return (
    <>
      <Dialog open={!!target} onOpenChange={(o) => { if (!o && !busy) onClose() }}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>{target?.currentPromisedBy ? 'Change hard-copy due date' : 'Set hard-copy due date'}</DialogTitle>
            <DialogDescription>{target ? `${target.docLabel} — ${target.guardName}` : ''}</DialogDescription>
          </DialogHeader>
          <form onSubmit={(e) => { e.preventDefault(); if (!problem) void save(date) }} className="space-y-4">
            <div className="space-y-1.5">
              <Label htmlFor="sub-promise-date">{promiseFieldLabel(target?.promiserRole)}</Label>
              <Input
                id="sub-promise-date" type="date" required min={bounds.min} max={bounds.max} value={date} disabled={busy}
                onChange={(e) => setDate(e.target.value)} className="text-base sm:text-sm min-h-[44px] sm:min-h-0"
              />
              {problem && <p className="text-xs text-red-600" role="alert">{promiseDateMessage(problem)}</p>}
            </div>
            {error && <p className="text-sm text-red-600" role="alert">{error}</p>}
            <DialogFooter>
              {target?.currentPromisedBy && (
                <Button type="button" variant="outline" disabled={busy} onClick={() => setConfirmClear(true)}>Remove due date</Button>
              )}
              <Button type="button" variant="outline" disabled={busy} onClick={onClose}>Cancel</Button>
              <Button type="submit" disabled={busy || !!problem}>{busy ? 'Saving…' : 'Save due date'}</Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
      <ConfirmActionDialog
        open={confirmClear} onOpenChange={setConfirmClear} title="Remove the due date?" pending={busy} confirmLabel="Remove" pendingLabel="Removing…"
        description="The renewal stays pending; only the hard-copy due date is removed. The history keeps a record of it."
        onConfirm={() => void save(null)}
      />
    </>
  )
}
