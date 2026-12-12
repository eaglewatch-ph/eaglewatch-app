'use client'

// components/movements/MovementStatusActions.tsx
//
// Inline status-change widget — coloured action buttons keyed off the row's
// current review_status, DERIVED from the canonical TYPE-AWARE
// movementManualTargets (lib/movements/transitions-data.ts) so per-type rules
// (RBTD approve-swap, loan confirm-swap, restricted targets) all live in one
// place and the widget can never drift from the state machine. Labels come from
// the shared movementTransitionActionLabel — one label source (OOS#4). Renders
// nothing when the row is terminal (no targets and can't withdraw). Used on the
// View Sheet (via MovementDetailsBody), the inline ExpandedPanel, AND the Open
// Full Editor detail page.
//
// Dispatch flows through the existing per-row actions so every transition still
// goes through transitionMovement's optimistic lock + audit log + employees.status
// sync. Each dispatch threads the row's current status as `fromStatus` so the
// lock matches — required for the acknowledged ↔ flagged laterals and the
// acknowledged → pending undo (otherwise the action would default to 'pending'
// and the lock would fail).
//
// Per-type rules are centrally enforced: an RBTD never acknowledges (it offers
// "Approve (Back to Duty)"), an On Duty – Borrowed never acknowledges (it offers
// "Confirm Borrowed"). Discipline-case RBTDs open an inline note prompt so the
// admin records a 1-sentence rationale that lands in reviewer_notes.

import { useState } from 'react'
import { toast } from 'sonner'
import {
  acknowledgeMovement,
  approveBackToDutyMovement,
  confirmBorrowedMovement,
  flagMovement,
  cancelMovement,
  resubmitMovement,
  withdrawMovement,
} from '@/app/dashboard/admin/deployment/guard-movement/actions'
import { GM_PARKED_NEEDS_REVIEW } from '@/lib/movements/bulk-runner'
import { autoFiledResignationTargets } from '@/lib/movements/system-filed'
import {
  movementManualTargets,
  movementTransitionActionLabel,
  type MovementStatus,
} from '@/lib/movements/transitions-data'
import FlagWithReasonDialog from '@/components/admin/queue-page/FlagWithReasonDialog'
import {
  announceFollowUp,
  announceConfirmedRestore,
  useStoreClosedPrompt,
  type RecordOnlyAnswer,
} from '@/components/movements/StoreClosedRevertDialog'
import { movementReassigner } from '@/lib/movements/revert-reassign-announce'
import { movementTransitionWarning } from '@/lib/movements/transition-warnings'
import { isNextRedirect } from '@/lib/offline/queue-handlers'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'
import { actionFailureText, maybeDoneText } from '@/lib/ui/failure-text'
import { isSignedOutRejection } from '@/lib/auth/signed-out'
import { noteServerReached, useSafeRefresh } from '@/lib/ui/safe-refresh'
import { cn } from '@/lib/utils'
import { TAP_MD } from '@/lib/ui/tap-target'

// The targets this widget renders as buttons. Withdraw stays a separate
// button (own inline prompt); automatic-only edges (back_to_duty and its
// reversal) are already excluded by movementManualTargets.
type WidgetTarget = 'acknowledged' | 'approved_back_to_duty' | 'borrowed' | 'pending' | 'flagged' | 'cancelled'

// Display order — primary "advance" actions first, terminal Cancel last.
const ORDER: WidgetTarget[] = ['acknowledged', 'approved_back_to_duty', 'borrowed', 'pending', 'flagged', 'cancelled']

const TONE: Record<WidgetTarget, string> = {
  acknowledged:          'bg-emerald-600 hover:bg-emerald-700 text-white',
  approved_back_to_duty: 'bg-blue-600 hover:bg-blue-700 text-white',
  borrowed:              'bg-sky-600 hover:bg-sky-700 text-white',
  pending:               'bg-slate-200 hover:bg-slate-300 text-slate-800',
  flagged:               'bg-amber-600 hover:bg-amber-700 text-white',
  cancelled:             'bg-gray-200 hover:bg-gray-300 text-gray-800',
}

const DONE_MSG: Record<WidgetTarget, string> = {
  acknowledged:          'Movement acknowledged.',
  approved_back_to_duty: 'Return approved.',
  borrowed:              'Loan confirmed — guard moved to the borrowing detachment.',
  pending:               'Moved back to pending.',
  flagged:               'Movement flagged.',
  cancelled:             'Movement cancelled.',
}

export default function MovementStatusActions({
  rowId,
  status,
  movementType,
  isDisciplineCase,
  autoFiledResignation = false,
  hideLabel = false,
  onSettled,
}: {
  rowId: string
  status: MovementStatus | string
  movementType?: string
  isDisciplineCase?: boolean
  /** A Resignation the nightly run filed (isAutoFiledResignation) shown to a viewer who may act on it: only Acknowledge, Cancel and (from needs
   *  review) Reset to pending exist; no Flag, Undo or Withdraw (the row guard refuses them). The caller hides the widget for a viewer who may not act. */
  autoFiledResignation?: boolean
  /** When true, suppress the internal "Change status" sub-label. Pass this
   *  when the parent already renders a SectionHeader so the label doesn't
   *  appear twice. Default false (the standalone full-editor page keeps it). */
  hideLabel?: boolean
  /** Called once a change has finished (done or failed with its toast), so a host dialog can close. NOT called while a
   *  follow-up prompt (closed-store, licence, discipline note, withdraw reason) is still waiting on the editor. */
  onSettled?: () => void
}) {
  const safeRefresh = useSafeRefresh()
  const [busy, setBusy] = useState(false)
  // A closed-store refusal opens one prompt (admin revert) or a long toast; Confirm re-runs the same dispatch.
  const storeClosed = useStoreClosedPrompt()
  const [showNotePrompt, setShowNotePrompt] = useState(false)
  const [note, setNote] = useState('')
  const [showWithdrawPrompt, setShowWithdrawPrompt] = useState(false)
  const [withdrawReason, setWithdrawReason] = useState('')
  const [withdrawError, setWithdrawError] = useState<string | null>(null)
  // Back-to-Pending confirmation (acknowledged → pending reverts the guard's
  // applied status) — same FlagWithReasonDialog + warning copy the queue
  // shell uses, so the widget can't silently undo an acknowledgment.
  const [showPendingDialog, setShowPendingDialog] = useState(false)

  const from = status as MovementStatus

  // Derive actionable targets from the canonical TYPE-AWARE map (Batch B) —
  // the per-type rules (RBTD approve-swap, loan confirm-swap, restricted
  // targets) all live in lib/movements/transitions-data.ts now. ORDER narrows
  // to the targets this widget renders as buttons (withdrawn is the separate
  // Withdraw button below).
  const manualAll = movementManualTargets(movementType ?? null, from)
  const manual = autoFiledResignation ? manualAll.filter((t) => autoFiledResignationTargets(from, true).includes(t)) : manualAll
  const targets = ORDER.filter((t) => (manual as readonly string[]).includes(t))

  const canWithdraw = (manual as readonly string[]).includes('withdrawn')

  if (targets.length === 0 && !canWithdraw) return null

  // Discipline-case RBTD approval requires a written note for the audit trail.
  const approveRequiresNote = movementType === 'request_back_to_duty' && isDisciplineCase === true

  // h34. The action returned (ok or a returned error): the server answered, so a connection-lost toast / armed retry from an earlier rejected
  // attempt is stale; `owed` = that attempt may have committed and nothing has repainted since, which a returned error (it revalidated nothing)
  // must repaint itself. An ok result repaints on its own path.
  function answered(ok: boolean) {
    const owed = noteServerReached()
    if (owed && !ok) void safeRefresh()
  }
  // A REJECTED call (network drop, deploy, crash) may have landed: the fixed sentence (never the exception text), one breadcrumb, one safe refresh.
  // A NEXT_REDIRECT is navigation, not a failure.
  function rejected(e: unknown, site: string, verb: string, done: string, show: (msg: string) => void) {
    if (isNextRedirect(e)) return
    addBreadcrumbLazy('action.rejected', site)
    show(actionFailureText(e, maybeDoneText(verb, done)))
    if (!isSignedOutRejection(e)) void safeRefresh()
  }

  async function doDispatch(to: WidgetTarget, reason: string | null, confirmClosedStore?: true, licenceOverrideReason?: string, cancelRecordOnly?: RecordOnlyAnswer) {
    const recordOnly = cancelRecordOnly ? { cancelRecordOnly } : {}
    setBusy(true)
    let asking = false // a closed-store / licence prompt took over: the change is not finished
    try {
      const r =
        to === 'acknowledged'          ? await acknowledgeMovement({ id: rowId, note: null, fromStatus: from, licenceOverrideReason }) :
        to === 'approved_back_to_duty' ? await approveBackToDutyMovement({ id: rowId, fromStatus: from }) :
        to === 'borrowed'              ? await confirmBorrowedMovement({ id: rowId, fromStatus: from, licenceOverrideReason }) :
        to === 'flagged'               ? await flagMovement({ id: rowId, reason: reason ?? null, fromStatus: from, licenceOverrideReason }) :
        to === 'pending'               ? await resubmitMovement({ id: rowId, fromStatus: from, reason: reason ?? undefined, confirmClosedStore, licenceOverrideReason, ...recordOnly }) :
                                         await cancelMovement({ id: rowId, fromStatus: from, reason: reason ?? undefined, confirmClosedStore, licenceOverrideReason, ...recordOnly })
      answered(r.ok)
      if (!r.ok) {
        // The licence retry keeps the closed-store answer THIS call carried (never confirms a store the editor was not asked about).
        if (storeClosed.intercept(r, () => doDispatch(to, reason, true, licenceOverrideReason), movementReassigner(rowId, from, to, reason, storeClosed.refresh, { intercept: storeClosed.intercept, reason: licenceOverrideReason }), (lr) => doDispatch(to, reason, confirmClosedStore, lr), undefined, (answer) => doDispatch(to, reason, confirmClosedStore, licenceOverrideReason, answer))) { asking = true; return }
        toast.error(r.error)
        return
      }
      // Legacy-row warning: a row acknowledged before the prior_status snapshot
      // column existed can't auto-revert employees.status on move-to-pending.
      // leftAsIs (the guard was already where the undo would put them) is terminal: no "not on file" warning.
      if (to === 'pending' && from === 'acknowledged' && 'revertedToPriorState' in r && !('leftAsIs' in r && r.leftAsIs) && !r.revertedToPriorState) {
        toast.warning(
          "Moved back to pending, but the guard's prior status was not on file (legacy row). Set the guard's status manually if needed.",
          { duration: 8000 },
        )
      }
      // Parked behind an older twin (acknowledge / flag / borrow of a pending report): nothing was applied or flagged, so no success line.
      if ('flaggedAsDuplicate' in r && r.flaggedAsDuplicate) { toast.warning(GM_PARKED_NEEDS_REVIEW); void safeRefresh(); return }
      const restored = r as { followUp?: string; restoredWithoutStore?: boolean }
      if (confirmClosedStore) announceConfirmedRestore(restored, DONE_MSG[to])
      else { toast.success(DONE_MSG[to]); announceFollowUp(restored.followUp, restored.restoredWithoutStore) }
      void safeRefresh()
    } catch (e) {
      rejected(e, 'movements:status-actions', 'That change', 'saved', (msg) => toast.error(msg))
    } finally {
      setBusy(false)
      if (!asking) onSettled?.()
    }
  }

  async function dispatch(to: WidgetTarget) {
    // Discipline-case RBTD approve: show inline note prompt on first click.
    if (to === 'approved_back_to_duty' && approveRequiresNote && !showNotePrompt) {
      setShowNotePrompt(true)
      return
    }

    // Back to Pending from acknowledged reverts the guard's applied status,
    // and from approved_back_to_duty it undoes the RBTD approval — confirm
    // both through the dialog (shared warning copy + optional audit note)
    // instead of firing one-click. The queue pill confirms the same way.
    if (to === 'pending' && (from === 'acknowledged' || from === 'approved_back_to_duty')) {
      setShowPendingDialog(true)
      return
    }

    let reason: string | null = null
    if (to === 'flagged') {
      reason = window.prompt('Reason for flagging?')
      if (reason === null) return
      if (!reason.trim()) { toast.error('Flag requires a non-empty reason.'); return }
    } else if (to === 'cancelled') {
      reason = window.prompt('Reason for cancelling (optional):')
      if (reason === null) return
    }

    await doDispatch(to, reason)
  }

  async function submitApproveWithNote() {
    setBusy(true)
    try {
      const r = await approveBackToDutyMovement({ id: rowId, fromStatus: from, note: note.trim() })
      answered(r.ok)
      if (!r.ok) { toast.error(r.error); return }
      toast.success('Return approved.')
      setShowNotePrompt(false)
      setNote('')
      void safeRefresh()
      onSettled?.()
    } catch (e) {
      rejected(e, 'movements:status-actions-approve', 'Approve', 'approved', (msg) => toast.error(msg))
    } finally {
      setBusy(false)
    }
  }

  async function submitWithdraw(confirmClosedStore?: true, licenceOverrideReason?: string, cancelRecordOnly?: RecordOnlyAnswer) {
    setWithdrawError(null)
    setBusy(true)
    try {
      const r = await withdrawMovement({ id: rowId, reason: withdrawReason.trim(), confirmClosedStore, licenceOverrideReason, ...(cancelRecordOnly ? { cancelRecordOnly } : {}) })
      answered(r.ok)
      if (!r.ok) {
        const reassign = movementReassigner(rowId, from, 'withdrawn', withdrawReason.trim(), () => {
          setShowWithdrawPrompt(false)
          setWithdrawReason('')
          storeClosed.refresh()
        }, { intercept: storeClosed.intercept, reason: licenceOverrideReason })
        if (storeClosed.intercept(r, () => submitWithdraw(true, licenceOverrideReason), reassign, (lr) => submitWithdraw(confirmClosedStore, lr), undefined, (answer) => submitWithdraw(confirmClosedStore, licenceOverrideReason, answer))) return
        setWithdrawError(r.error)
        return
      }
      if (confirmClosedStore) announceConfirmedRestore(r, 'Movement withdrawn.')
      else { toast.success('Movement withdrawn.'); announceFollowUp(r.followUp, r.restoredWithoutStore) }
      setShowWithdrawPrompt(false)
      setWithdrawReason('')
      void safeRefresh()
      onSettled?.() // a failure stays open: its message is inline in the prompt
    } catch (e) {
      rejected(e, 'movements:status-actions-withdraw', 'Withdraw', 'withdrawn', setWithdrawError)
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className={hideLabel ? '' : 'border-t border-gray-100 pt-3'}>
      {!hideLabel && (
        <p className="text-[11px] font-medium text-gray-500 uppercase tracking-wider mb-2">Change status</p>
      )}
      <div className="flex flex-wrap gap-2">
        {targets.map((t) => (
          <button
            key={t}
            type="button"
            disabled={busy}
            onClick={() => dispatch(t)}
            className={cn('text-sm px-3 py-1.5 rounded-md font-medium disabled:opacity-50', TONE[t], TAP_MD)}
          >
            {movementTransitionActionLabel(from, t)}
          </button>
        ))}
        {canWithdraw && (
          <button
            type="button"
            disabled={busy}
            onClick={() => { setShowWithdrawPrompt(true); setWithdrawError(null) }}
            className={cn('text-sm px-3 py-1.5 rounded-md font-medium disabled:opacity-50 border border-gray-400 text-gray-700 bg-white hover:bg-gray-50', TAP_MD)}
          >
            Withdraw
          </button>
        )}
      </div>

      {showNotePrompt && (
        <div className="mt-2 rounded border border-amber-200 bg-amber-50 p-2">
          <p className="text-xs font-medium text-amber-800 mb-1">
            Discipline-case return — please add a note for the audit trail.
          </p>
          <textarea
            rows={2}
            value={note}
            onChange={(e) => setNote(e.target.value)}
            placeholder="e.g. Reviewed with supervisor; suspension to be served on next rotation."
            className={cn('w-full rounded border border-gray-300 px-2 py-1 text-base md:text-sm resize-none', TAP_MD)}
          />
          <div className="mt-1.5 flex gap-2 justify-end">
            <button
              type="button"
              onClick={() => { setShowNotePrompt(false); setNote('') }}
              className={cn('text-xs px-2.5 py-1 rounded border border-gray-300 text-gray-600 hover:bg-gray-100', TAP_MD)}
            >
              Cancel
            </button>
            <button
              type="button"
              disabled={note.trim().length < 3 || busy}
              onClick={submitApproveWithNote}
              className={cn('text-xs px-2.5 py-1 rounded bg-blue-600 text-white font-medium hover:bg-blue-700 disabled:opacity-40', TAP_MD)}
            >
              Approve (Back to Duty)
            </button>
          </div>
        </div>
      )}

      <FlagWithReasonDialog
        open={showPendingDialog}
        target="pending"
        optional
        warningBody={movementTransitionWarning(from, 'pending')}
        onCancel={() => setShowPendingDialog(false)}
        onConfirm={async (reason) => {
          setShowPendingDialog(false)
          await doDispatch('pending', reason ?? null)
        }}
      />

      {storeClosed.dialog}

      {showWithdrawPrompt && (
        <div className="mt-2 rounded border border-gray-300 bg-gray-50 p-2">
          <p className="text-xs font-medium text-gray-700 mb-1">
            Withdraw this movement — please add a reason for the audit trail.
          </p>
          <textarea
            rows={2}
            value={withdrawReason}
            onChange={(e) => setWithdrawReason(e.target.value)}
            placeholder="e.g. Filed in error; correct guard / date is X."
            className={cn('w-full rounded border border-gray-300 px-2 py-1 text-base md:text-sm resize-none', TAP_MD)}
          />
          {withdrawError && <p className="text-xs text-red-700 mt-1">{withdrawError}</p>}
          <div className="mt-1.5 flex gap-2 justify-end">
            <button
              type="button"
              onClick={() => { setShowWithdrawPrompt(false); setWithdrawReason(''); setWithdrawError(null) }}
              className={cn('text-xs px-2.5 py-1 rounded border border-gray-300 text-gray-600 hover:bg-gray-100', TAP_MD)}
            >
              Cancel
            </button>
            <button
              type="button"
              disabled={withdrawReason.trim().length < 3 || busy}
              onClick={() => { void submitWithdraw() }}
              className={cn('text-xs px-2.5 py-1 rounded bg-gray-700 text-white font-medium hover:bg-gray-800 disabled:opacity-40', TAP_MD)}
            >
              Withdraw
            </button>
          </div>
        </div>
      )}
    </div>
  )
}
