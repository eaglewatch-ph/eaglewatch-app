// app/dashboard/admin/manhour/manpower-deviation/_shared/ApproveDenyButtons.tsx
//
// Per-row Approve/Deny controls inside an expanded panel. Built on shadcn
// primitives so the iOS auto-zoom guard (text-base md:text-sm on Textarea),
// focus-visible rings, disabled styling, and aria-invalid signalling all
// flow from the design system rather than ad-hoc Tailwind.
//
// Two paths, same as AuditApproveButton:
//  - With a QueueOptimisticProvider above (the queue shell, which also wraps UrgentDetailSheet on the stream pages): the decision runs
//    through the shared optimistic runner, so the row moves to its Approved / Denied section instantly; the runner owns router.refresh() on
//    success, the failure toast and the rollback. A local `busy` flag disables both buttons from click until the runner resolves (it
//    resolves when refresh is CALLED, not when it settles), and a failure also shows the inline error. A successful run also marks the row
//    `settled` (below): the detail sheet's row is client state a refresh never replaces, so without it the buttons would re-enable on a
//    decided row (the inline expanded panel just unmounts once the row moves). Inside UrgentDetailSheet the sheet's own copy of the row is
//    re-read too (useDetailRefetch): 'decided' after a success, 'stale' when the server says someone else already reviewed the row (the
//    runner has then already repainted the page, so the sheet shows the true status instead of live buttons).
//  - Without a provider (AllStreamsDashboard): await the action, then the probed safe refresh (lib/ui/safe-refresh) on success. `busy` keeps
//    the buttons disabled meanwhile, but safeRefresh() resolves when router.refresh() is ISSUED, not when the fresh render commits. So a
//    successful review marks the row `settled` (keyed by rowId) on either path: both buttons stay disabled and the final decision shows,
//    whatever the refresh does, so a second click can never submit another review on the still-pending row. A returned `stale: true` error
//    (someone else already reviewed the row) shows the message and repaints through the probe even when no refresh was owed.

'use client'

import { useRef, useState } from 'react'
import { CircleAlert } from 'lucide-react'
import { toast } from 'sonner'
import { Alert, AlertDescription } from '@/components/ui/alert'
import { Button } from '@/components/ui/button'
import { Textarea } from '@/components/ui/textarea'
import { useQueueOptimistic } from '@/components/admin/queue-page/QueueOptimisticContext'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'
import { actionFailureText, maybeDoneText } from '@/lib/ui/failure-text'
import { noteServerReached, useSafeRefresh } from '@/lib/ui/safe-refresh'
import { isNextRedirect } from '@/lib/offline/queue-handlers'
import { isSignedOutRejection } from '@/lib/auth/signed-out'
import { useDetailRefetch } from './detail-refetch'

// `stale: true`: the row on screen is out of date (someone else already reviewed it); nothing was written.
type ReviewResult = { error?: string; stale?: true }

type Props = {
  rowId: string
  onApprove: (id: string, note: string) => Promise<ReviewResult>
  onDeny:    (id: string, note: string) => Promise<ReviewResult>
}

export default function ApproveDenyButtons({ rowId, onApprove, onDeny }: Props) {
  const [note, setNote] = useState('')
  const [error, setError] = useState<string | null>(null)
  const safeRefresh = useSafeRefresh()
  const optimistic = useQueueOptimistic()
  const detailRefetch = useDetailRefetch()
  // Row busy state (h21: never one transition around write + refresh): disables both buttons from click until the action has returned and its
  // probed refresh has been issued, on the optimistic path (until the runner resolves) and on the fallback path alike.
  const [busy, setBusy] = useState(false)
  // Set after a successful review (either path); keyed by rowId so it never leaks onto another row if this instance is reused.
  const [settled, setSettled] = useState<{ rowId: string; decision: 'approved' | 'denied' } | null>(null)
  const isSettled = settled?.rowId === rowId
  const textareaRef = useRef<HTMLTextAreaElement | null>(null)

  function submit(decision: 'approved' | 'denied') {
    if (decision === 'denied' && !note.trim()) {
      setError('A reason is required when denying.')
      // Move focus back to the textarea so the user can type immediately.
      textareaRef.current?.focus()
      return
    }
    if (isSettled) return
    setError(null)
    const act = decision === 'approved' ? onApprove : onDeny
    if (optimistic) {
      setBusy(true)
      void optimistic
        .runOptimistic({ rowId, to: decision }, () => act(rowId, note))
        .then((r) => {
          if (r.ok) {
            // Settled like the fallback path: the sheet's row never updates from a refresh, so the buttons must not come back.
            setSettled({ rowId, decision })
            detailRefetch?.('decided')
          } else {
            // The runner already toasted and rolled the row back; keep the
            // inline error + refocus consistent with the fallback path.
            setError(r.error)
            textareaRef.current?.focus()
            // Stale: the runner already repainted the page; the sheet re-reads its own copy of the row.
            if (r.stale) detailRefetch?.('stale')
          }
        })
        .finally(() => setBusy(false))
      return
    }
    setBusy(true)
    void (async () => {
      let result: ReviewResult
      try {
        result = decision === 'approved' ? await onApprove(rowId, note) : await onDeny(rowId, note)
      } catch (e) {
        if (isNextRedirect(e)) return
        addBreadcrumbLazy('action.rejected', 'manpower-deviation:approve-deny')
        // Rejected (network drop, deploy): the review may have landed with only the response lost. Fixed text, then one probed refresh while the
        // buttons stay disabled (busy).
        setError(actionFailureText(e, maybeDoneText(decision === 'approved' ? 'Approve' : 'Deny', decision)))
        if (!isSignedOutRejection(e)) await safeRefresh()
        return
      }
      // The server answered: a returned error revalidates nothing, so run a refresh an earlier rejected call left owed.
      const refreshOwed = noteServerReached()
      if (result.error) {
        setError(result.error)
        textareaRef.current?.focus()
        // Stale: someone else already decided this row, so repaint (and re-read the sheet's copy) even when nothing was owed.
        if (result.stale) {
          // No sheet to hold the notice (none around, or it ignored a late call because it was closed): the repaint below drops this (now
          // decided) row from the pending-only list and takes the inline error with it, so the message must outlive the row (same toast as the
          // optimistic runner).
          if (!detailRefetch?.('stale')) toast.error(result.error, { duration: 5000 })
        }
        if (result.stale || refreshOwed) await safeRefresh()
        return
      }
      // Settled before the refresh: the buttons never come back on this row, even while the refreshed render is still in flight.
      setSettled({ rowId, decision })
      detailRefetch?.('decided')
      // The review actions no longer revalidatePath (one render per click), so this panel refreshes itself, through the probe (never a bare
      // router.refresh(): h34), after the action has returned.
      await safeRefresh()
    })().finally(() => setBusy(false))
  }

  return (
    <div className="space-y-2">
      <Textarea
        ref={textareaRef}
        value={note}
        onChange={(e) => setNote(e.target.value)}
        placeholder="Reviewer note (required for Deny; optional for Approve)"
        rows={2}
        aria-invalid={!!error}
      />
      {error && (
        <Alert variant="destructive" className="py-2">
          <CircleAlert />
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      )}
      {isSettled && (
        <p role="status" className="text-sm text-muted-foreground">
          {settled?.decision === 'approved' ? 'Approved' : 'Denied'}
        </p>
      )}
      <div className="flex gap-3">
        <Button
          type="button"
          variant="success"
          onClick={() => submit('approved')}
          disabled={busy || isSettled}
          // min-h-[44px] keeps the touch target at the 44pt mobile minimum.
          className="min-h-[44px]"
        >
          Approve
        </Button>
        <Button
          type="button"
          variant="destructive"
          onClick={() => submit('denied')}
          disabled={busy || isSettled}
          className="min-h-[44px]"
        >
          Deny
        </Button>
      </div>
    </div>
  )
}
