'use client'

// An approver's decision on days (or on an advance request): Approve and Reject go through ConfirmActionDialog (a mis-click is costly);
// Return and Reopen open a note form. A note of 10–1000 characters is needed for return / reject / reopen; approve needs none.
// Reopen takes approved / rejected days back to "for approval" and is for days only (an advance request cannot be reopened).
import { useState } from 'react'
import ConfirmActionDialog from '@/components/ConfirmActionDialog'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Button } from '@/components/ui/button'
import { Label } from '@/components/ui/label'
import { Textarea } from '@/components/ui/textarea'
import { decideAdvance, decideSevenDay } from '@/lib/seven-day/actions'
import { REASON_TEXT_MAX, REASON_TEXT_MIN, isValidReasonText, reasonTextLength } from '@/lib/seven-day/presets'
import type { SevenDayAdvance, SevenDayDay } from '@/lib/seven-day/types'
import { isNextRedirect } from '@/lib/offline/queue-handlers'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'
import { actionFailureText, maybeDoneText } from '@/lib/ui/failure-text'
import { isSignedOutRejection } from '@/lib/auth/signed-out'
import { UNSAVED_EDITS_TOAST_TEXT } from '@/lib/ui/safe-refresh'
import { TAP_MD } from '@/lib/ui/tap-target'
import type { WriteDone } from './helpers'
import { useWriteOutcome } from './use-write-outcome'

export type DecideOutcome = 'approved' | 'returned' | 'rejected' | 'reopen'
export type DecideTarget =
  | { kind: 'days'; days: SevenDayDay[]; guardName: string }
  | { kind: 'advance'; request: SevenDayAdvance }

const VERB: Record<DecideOutcome, { title: string; button: string; busy: string; done: string }> = {
  approved: { title: 'Approve', button: 'Approve', busy: 'Approving…', done: 'approved' },
  returned: { title: 'Return for more detail', button: 'Return', busy: 'Returning…', done: 'returned' },
  rejected: { title: 'Reject', button: 'Reject', busy: 'Rejecting…', done: 'rejected' },
  reopen: { title: 'Reopen', button: 'Reopen', busy: 'Reopening…', done: 'reopened' },
}

export function NoteField({ note, setNote, busy, label }: { note: string; setNote: (v: string) => void; busy: boolean; label: string }) {
  const len = reasonTextLength(note)
  const bad = len > 0 && !isValidReasonText(note)
  return (
    <div className="grid gap-1.5">
      <Label htmlFor="seven-day-note" className="text-sm">{label}</Label>
      <Textarea
        id="seven-day-note"
        value={note}
        onChange={(e) => setNote(e.target.value)}
        rows={3}
        maxLength={REASON_TEXT_MAX + 200}
        disabled={busy}
        aria-invalid={bad}
        aria-describedby="seven-day-note-count"
      />
      <p id="seven-day-note-count" className={`text-xs ${bad ? 'text-danger-fg' : 'text-muted-foreground'}`}>
        {len}/{REASON_TEXT_MAX} characters (at least {REASON_TEXT_MIN})
      </p>
    </div>
  )
}

export function DecideDialog({ target, outcome, onClose, onDone }: { target: DecideTarget; outcome: DecideOutcome; onClose: () => void; onDone: (done: WriteDone) => void }) {
  const { onReturnedError, safeRefresh } = useWriteOutcome()
  const [note, setNote] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const needsNote = outcome !== 'approved'
  const valid = !needsNote || isValidReasonText(note)
  const v = VERB[outcome]

  const subject = target.kind === 'days'
    ? `${target.days.length} ${target.days.length === 1 ? 'day' : 'days'} of ${target.guardName}`
    : `the advance request for ${target.request.guard_full_name ?? 'this guard'}`

  async function run() {
    if (busy || !valid) return
    setBusy(true); setError(null)
    try {
      if (target.kind === 'days') {
        const r = await decideSevenDay(target.days.map((d) => d.id), target.days.map((d) => d.version), outcome, needsNote ? note : null)
        if ('error' in r) return fail(r.error)
        onDone({ kind: 'days', rows: r.data })
      } else {
        if (outcome === 'reopen') return fail('Could not save. Try again.')
        const r = await decideAdvance(target.request.id, target.request.version, outcome, needsNote ? note : null)
        if ('error' in r) return fail(r.error)
        onDone({ kind: 'advance', row: r.data, guardId: target.request.guard_id })
      }
      onClose()
    } catch (e) {
      if (isNextRedirect(e)) return
      addBreadcrumbLazy('action.rejected', `seven-day:decide:${outcome}`)
      // The call rejected, so the decision may have landed: one probed refresh; the dialog stays open with the typed note.
      setError(actionFailureText(e, maybeDoneText(v.button, v.done)))
      setBusy(false)
      if (!isSignedOutRejection(e)) void safeRefresh({ message: UNSAVED_EDITS_TOAST_TEXT })
    }
  }

  function fail(message: string) {
    setBusy(false)
    if (onReturnedError(message)) onClose()
    else setError(message)
  }

  if (outcome === 'approved' || outcome === 'rejected') {
    return (
      <ConfirmActionDialog
        open
        onOpenChange={(o) => { if (!o) onClose() }}
        title={`${v.title} ${subject}?`}
        description={target.kind === 'advance'
          ? (outcome === 'approved' ? 'The advance request is approved.' : 'The advance request is rejected. An advance request cannot be reopened.')
          : (outcome === 'approved'
            ? 'The days count as justified.'
            : 'The days are marked for discipline. Another approver, not you, can reopen them with a note.')}
        confirmLabel={v.button}
        confirmVariant={outcome === 'rejected' ? 'destructive' : 'default'}
        pendingLabel={v.busy}
        pending={busy}
        confirmDisabled={!valid}
        onConfirm={run}
      >
        {outcome === 'rejected' && <NoteField note={note} setNote={setNote} busy={busy} label="Note (shown to the SA)" />}
        {error && <p role="alert" className="text-sm text-danger-fg break-words">{error}</p>}
      </ConfirmActionDialog>
    )
  }

  return (
    <Dialog open onOpenChange={(o) => { if (!o && !busy) onClose() }}>
      <DialogContent
        className="sm:max-w-md"
        onInteractOutside={(e) => { if (busy) e.preventDefault() }}
        onEscapeKeyDown={(e) => { if (busy) e.preventDefault() }}
      >
        <DialogHeader>
          <DialogTitle>{v.title}</DialogTitle>
          <DialogDescription className="break-words">
            {outcome === 'returned'
              ? `Send ${subject} back to the SA. Say what is missing.`
              : `Take ${subject} back to "For approval". Another approver, not the one who decided, can then decide again.`}
          </DialogDescription>
        </DialogHeader>
        <NoteField note={note} setNote={setNote} busy={busy} label={outcome === 'returned' ? 'Note (shown to the SA)' : 'Why reopen?'} />
        {error && <p role="alert" className="text-sm text-danger-fg break-words">{error}</p>}
        <DialogFooter>
          <Button type="button" variant="outline" className={TAP_MD} onClick={onClose} disabled={busy}>Cancel</Button>
          <Button type="button" className={TAP_MD} onClick={run} disabled={busy || !valid}>{busy ? v.busy : v.button}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
