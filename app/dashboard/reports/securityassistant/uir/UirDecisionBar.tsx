'use client'

import { useEffect, useState, useTransition } from 'react'
import { approveUirAction, reviseUirAction, rejectUirAction } from './actions'
import { Textarea } from '@/components/ui/textarea'
import { focusAiPanel } from '@/components/reports/ai-grammar/focus-ai-panel'
import { useAiNudgeCount, useAiNudgeFields } from '@/components/reports/ai-grammar/useAiNudgeCount'
import { nudgeTextWithFields } from '@/components/reports/ai-grammar/uir-pending-tally'
import { useSafeRefresh } from '@/lib/ui/safe-refresh'
import { TAP_ALWAYS } from '@/lib/ui/tap-target'
import McdoApproveFields, { applyMcdoChoice, initialMcdoChoice, type McdoApproveChoice } from '@/components/reports/McdoApproveFields'
import type { ApprovePreview } from '@/lib/mcdo-form/approve-preview'

type ReviewStatus = 'pending' | 'for_revision' | 'rejected' | 'approved'
type Decision = { kind: 'approve' } | { kind: 'revise'; notes: string } | { kind: 'reject'; reason: string }

/**
 * Slim review-decision bar surfaced near the top of the UIR detail page so a
 * reviewer can Approve / Send for Revision / Reject without scrolling past the
 * full edit form (which stays below as <UirReviewForm/>). Only renders while the
 * UIR is still actionable (pending / for_revision).
 *
 * Reject captures the server-required rejection reason inline (the previous
 * bottom-of-form Reject button had no reason field, so it always errored with
 * "Rejection reason is required."); Send for Revision captures an optional note.
 * Mirrors the dashboard flow in UirApprovalClient (startTransition + manual
 * FormData → server action → safeRefresh once the path revalidates).
 *
 * Nudge (3c, owner decision 5): while undecided AI suggestions exist for a PENDING UIR, Approve / Send for Revision /
 * Reject ask once ("N AI grammar suggestions … continue anyway?") before acting; Continue runs the decision the
 * confirmation was raised for. It never blocks — no suggestions (or a failed count) means the decision runs at once.
 */
export default function UirDecisionBar({
  uirId,
  reviewStatus,
  canEdit = false,
  aiReviewHint = false,
  mcdoPreview = null,
}: {
  uirId: string
  reviewStatus: ReviewStatus
  /** Classification axis, computed server-side and threaded down — never re-derive in a child. Defaults false so an unthreaded caller fails closed. */
  canEdit?: boolean
  /** The AI-grammar audience hint (server-computed). A network hint, never a gate: it only lets the unreviewed-suggestions nudge appear. */
  aiReviewHint?: boolean
  /** The McDo part of the approve step (server-loaded; null for any other client's UIR). */
  mcdoPreview?: ApprovePreview | null
}) {
  const safeRefresh = useSafeRefresh()
  const [isPending, startTransition] = useTransition()
  const [mode, setMode] = useState<null | 'revise' | 'reject'>(null)
  const [note, setNote] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [mcdoChoice, setMcdoChoice] = useState<McdoApproveChoice>(() => initialMcdoChoice(mcdoPreview))
  // The audience hint AND the report being pending: the count is reset to 0 the moment either stops being true,
  // so a for_revision UIR (whose bar is still actionable but whose panel is gone) never nudges (Codex review 1, #3).
  const aiCount = useAiNudgeCount(aiReviewHint && reviewStatus === 'pending')
  const aiFields = useAiNudgeFields(aiReviewHint && reviewStatus === 'pending')   // the fields the suggestions are on (U4); [] ⇒ the unnamed sentence
  // The pending confirmation IS the decision it was raised for (Codex review 1, #2): Continue executes THIS object and
  // nothing else — never the current mode or the current textarea. Cleared on every mode change, note edit, eligibility
  // change and when nothing is left to confirm.
  const [aiGate, setAiGate] = useState<Decision | null>(null)
  const aiNone = aiCount === 0
  // The reset runs AFTER the render in which reviewStatus / the count changed, so that one render can still hold a stale
  // aiGate. Harmless: the confirmation below only renders while `aiCount > 0`, and Continue acts on the stored decision.
  useEffect(() => { setAiGate(null) }, [reviewStatus, aiNone])

  // Approved / rejected UIRs are terminal here — no decision to make.
  if (reviewStatus === 'approved' || reviewStatus === 'rejected') return null
  // This bar is entirely Approve/Revise/Reject — nothing to show read-only.
  if (!canEdit) return null

  function reset() {
    setMode(null)
    setNote('')
    setError(null)
    setAiGate(null)
  }

  function run(action: typeof approveUirAction, fd: FormData) {
    setError(null)
    startTransition(async () => {
      const result = await action(uirId, {}, fd)
      if (result?.error) {
        setError(result.error)
        return
      }
      reset()
      await safeRefresh({ startTransition })
    })
  }

  function execute(d: Decision) {
    if (d.kind === 'approve') {
      const fd = new FormData()
      applyMcdoChoice(fd, mcdoChoice)
      run(approveUirAction, fd)
      return
    }
    const fd = new FormData()
    if (d.kind === 'revise') { fd.set('reviewer_notes', d.notes); run(reviseUirAction, fd) }
    else { fd.set('rejection_reason', d.reason); run(rejectUirAction, fd) }
  }
  /** Ask once when undecided AI suggestions exist; otherwise act now. */
  function decide(d: Decision) {
    if (aiCount > 0) { setAiGate(d); return }
    setAiGate(null)
    execute(d)
  }
  function approve() { decide({ kind: 'approve' }) }
  function confirmRevise() { decide({ kind: 'revise', notes: note.trim() }) }
  function confirmReject() {
    const reason = note.trim()
    if (!reason) { setAiGate(null); return }      // validation failure: nothing to confirm, nothing left pending
    decide({ kind: 'reject', reason })
  }
  function continueAnyway() {
    const d = aiGate
    setAiGate(null)
    if (d) execute(d)
  }

  function open(next: 'revise' | 'reject') {
    setMode(next)
    setNote('')
    setError(null)
    setAiGate(null)
  }

  return (
    <div className="bg-white border border-gray-200 rounded-xl p-4 space-y-3">
      <p className="text-sm font-semibold text-gray-700">Review decision</p>

      {error && (
        <p className="text-xs text-red-600 bg-red-50 border border-red-200 rounded-lg px-3 py-2">{error}</p>
      )}

      {aiGate && aiCount > 0 && (
        <div role="alert" className="space-y-2 rounded-md border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-900">
          <p>
            {aiFields.length > 0
              ? nudgeTextWithFields(aiCount, aiFields)
              : `${aiCount} AI grammar suggestion${aiCount === 1 ? '' : 's'} on this report ${aiCount === 1 ? "hasn't" : "haven't"} been reviewed — continue anyway?`}
          </p>
          <div className="flex flex-wrap gap-2">
            <button type="button" className={`rounded-md border border-amber-300 bg-white px-3 py-1.5 text-xs font-medium ${TAP_ALWAYS}`}
              onClick={() => {
                setAiGate(null)
                // Scroll + focus AFTER the alert above the panel is gone (see focusAiPanel).
                focusAiPanel()
              }}>
              Review suggestions
            </button>
            <button type="button" className={`rounded-md bg-amber-700 px-3 py-1.5 text-xs font-medium text-white ${TAP_ALWAYS}`} onClick={continueAnyway}>
              Continue anyway
            </button>
          </div>
        </div>
      )}

      {mcdoPreview && (
        // Kept mounted (just hidden) while the revise / reject notes are open, so the SA's pick survives switching modes.
        <div hidden={mode !== null}>
          <McdoApproveFields preview={mcdoPreview} onChange={setMcdoChoice} disabled={isPending} />
        </div>
      )}

      {mode === null && (
        <div className="flex gap-3 flex-wrap">
          <button type="button" onClick={approve} disabled={isPending}
            className={`inline-flex items-center bg-green-600 text-white rounded-md px-4 py-2 text-sm font-medium hover:bg-green-700 disabled:opacity-50 ${TAP_ALWAYS}`}>
            {isPending ? 'Working…' : 'Approve'}
          </button>
          <button type="button" onClick={() => open('revise')} disabled={isPending}
            className={`inline-flex items-center bg-gray-800 text-white rounded-md px-4 py-2 text-sm font-medium hover:bg-gray-900 disabled:opacity-50 ${TAP_ALWAYS}`}>
            Send for Revision
          </button>
          <button type="button" onClick={() => open('reject')} disabled={isPending}
            className={`inline-flex items-center bg-red-600 text-white rounded-md px-4 py-2 text-sm font-medium hover:bg-red-700 disabled:opacity-50 ${TAP_ALWAYS}`}>
            Reject
          </button>
        </div>
      )}

      {mode === 'revise' && (
        <div className="space-y-2">
          <label className="block text-xs font-medium text-gray-500 uppercase tracking-wide">
            Notes for the guard <span className="text-gray-400 normal-case">(optional)</span>
          </label>
          <Textarea value={note} onChange={(e) => { setNote(e.target.value); setAiGate(null) }} rows={3}
            placeholder="What needs to be revised?" />
          <div className="flex gap-2">
            <button type="button" onClick={confirmRevise} disabled={isPending}
              className={`inline-flex items-center bg-gray-800 text-white rounded-md px-4 py-2 text-sm font-medium hover:bg-gray-900 disabled:opacity-50 ${TAP_ALWAYS}`}>
              {isPending ? 'Saving…' : 'Send for Revision'}
            </button>
            <button type="button" onClick={reset} disabled={isPending}
              className={`inline-flex items-center px-4 py-2 text-sm text-gray-600 rounded-md hover:bg-gray-100 disabled:opacity-50 ${TAP_ALWAYS}`}>
              Cancel
            </button>
          </div>
        </div>
      )}

      {mode === 'reject' && (
        <div className="space-y-2">
          <label className="block text-xs font-medium text-gray-500 uppercase tracking-wide">
            Reason for rejection <span className="text-red-500 normal-case">(required — shown to the guard)</span>
          </label>
          <Textarea value={note} onChange={(e) => { setNote(e.target.value); setAiGate(null) }} rows={3}
            placeholder="Explain why this UIR is rejected…" />
          <div className="flex gap-2">
            <button type="button" onClick={confirmReject} disabled={isPending || note.trim() === ''}
              className={`inline-flex items-center bg-red-600 text-white rounded-md px-4 py-2 text-sm font-medium hover:bg-red-700 disabled:opacity-50 ${TAP_ALWAYS}`}>
              {isPending ? 'Rejecting…' : 'Confirm rejection'}
            </button>
            <button type="button" onClick={reset} disabled={isPending}
              className={`inline-flex items-center px-4 py-2 text-sm text-gray-600 rounded-md hover:bg-gray-100 disabled:opacity-50 ${TAP_ALWAYS}`}>
              Cancel
            </button>
          </div>
        </div>
      )}
    </div>
  )
}
