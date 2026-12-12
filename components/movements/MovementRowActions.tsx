'use client'

import { Fragment } from 'react'
import Link from 'next/link'
import { GM_PARKED_NEEDS_REVIEW } from '@/lib/movements/bulk-runner'
import { movementReassigner } from '@/lib/movements/revert-reassign-announce'
import { noteServerReached, useSafeRefresh } from '@/lib/ui/safe-refresh'
import { useEffect, useRef, useState, useTransition } from 'react'
import { isTopFocusTrap, useFocusTrap } from '@/lib/use-focus-trap'
import { useResetTimer } from '@/lib/hooks/use-reset-timer'
import {
  MoreHorizontal,
  Copy,
  CheckCircle2,
  Trash2,
  CheckCheck,
  Flag,
  CircleAlert,
  Pencil,
  Bell,
  X,
  Undo2,
  RotateCcw,
  Handshake,
  FilePlus,
  ClipboardPlus,
  ArrowRightLeft,
  CalendarDays,
  ChevronDown,
  ChevronUp,
} from 'lucide-react'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { Button } from '@/components/ui/button'
import MovementStatusActions from '@/components/movements/MovementStatusActions'
import {
  getMovementRowActionItems,
  getQueueRowMainAction,
  isStackedRowTab,
  type MovementRowActionContext,
  type MovementActionGroup,
} from '@/lib/movements/row-actions-items'
import {
  acknowledgeMovement,
  approveBackToDutyMovement,
  confirmBorrowedMovement,
  flagMovement,
  withdrawMovement,
  cancelMovement,
  resubmitMovement,
  deleteMovementReport,
} from '@/app/dashboard/admin/deployment/guard-movement/actions'
import { toast } from 'sonner'
import type { MovementStatus } from '@/lib/movements/status-transitions'
import { nudgeOverdueSupervisor } from '@/app/dashboard/admin/deployment/guard-movement/tracker/nudge-actions'
import { MOVEMENT_LABEL } from '@/lib/movements/labels'
import { fmtDateRange } from '@/lib/movements/format'
import FlagWithReasonDialog from '@/components/admin/queue-page/FlagWithReasonDialog'
import ConfirmActionDialog from '@/components/ConfirmActionDialog'
import {
  announceFollowUp,
  announceConfirmedRestore,
  useStoreClosedPrompt,
  type RecordOnlyAnswer,
  type RestoreResult,
  type StoreClosedFailure,
} from '@/components/movements/StoreClosedRevertDialog'
import { isNextRedirect } from '@/lib/offline/queue-handlers'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'
import { actionFailureText, maybeDoneText } from '@/lib/ui/failure-text'
import { isSignedOutRejection } from '@/lib/auth/signed-out'
import type { StatusTone } from '@/components/admin/queue-page/tokens'
import {
  movementTransitionWarning,
  RBTD_DISCIPLINE_NOTE_WARNING,
} from '@/lib/movements/transition-warnings'
import { useQueueOptimistic } from '@/components/admin/queue-page/QueueOptimisticContext'
import TrainingEligibilityWarning from '@/components/training/TrainingEligibilityWarning'
import { cn } from '@/lib/utils'
import { TAP_ALWAYS, TAP_ICON_ALWAYS, TAP_MD } from '@/lib/ui/tap-target'
import { formatPhtDateTime } from '@/lib/datetime/pht-datetime'

// ─── Icon map ─────────────────────────────────────────────────────────────────

const ICON_MAP: Record<string, React.ComponentType<{ className?: string }>> = {
  acknowledge: CheckCheck,
  approve_btd: CheckCircle2,
  confirm_borrowed: Handshake,
  flag: Flag,
  back_to_pending: RotateCcw,
  reset_pending: RotateCcw,
  confirm_awol: CircleAlert,
  edit: Pencil,
  extend: CalendarDays,
  change_status: ArrowRightLeft,
  nudge: Bell,
  withdraw: Undo2,
  cancel: X,
  copy: Copy,
  delete: Trash2,
  file_movement: FilePlus,
  file_request: ClipboardPlus,
}

// ─── Props ────────────────────────────────────────────────────────────────────

export type MovementRowActionsProps = {
  movementId: string
  movementType: string
  reviewStatus: MovementStatus
  /** RBTD only — true when rbtd_is_discipline_case. Approve (Back to Duty)
   *  then collects a written note (the funnel rejects it without one). */
  isDisciplineCase?: boolean
  tab: 'queue' | 'out-guards' | 'new-guards' | 'records' | 'borrowed'
  isOverdue?: boolean
  /** borrowed tab only — true when the loan has already been returned.
   *  Suppresses Cancel in the Actions menu; Copy + Delete remain available. */
  isReturned?: boolean
  canEdit: boolean
  /** Queue only: the guard is already on duty (an approved back-to-duty request with nothing left to do). */
  guardAlreadyOnDuty?: boolean
  isSuperAdmin: boolean
  editHref?: string
  /** Base route for the default editHref (`${basePath}/${movementId}`) —
   *  only matters when editHref is omitted. Default is the admin GM base;
   *  irrelevant when viewerIsAdmin=false since Edit never renders then. */
  basePath?: string
  /** Portal supervisor view (Task 9) — when false, the Edit button never
   *  renders (even if canEdit is true) and the Actions ⋯ menu narrows to
   *  copy-details + quick-file only (via getMovementRowActionItems). Default
   *  true (today's admin behavior, no menu narrowing). */
  viewerIsAdmin?: boolean
  onFile?: (type: string) => void
  /** tracker only — called when the user picks "File movement…" or "File request…"
   *  from the Actions menu. Absent on every non-tracker consumer → items never appear. */
  onQuickFile?: (kind: 'movement' | 'request') => void
  /** Records: lets the Change status dialog show the training advisory for a return to duty. */
  guardId?: string | null
  // for copy text
  guardName?: string | null
  guardCode?: string | null
  detachmentName?: string | null
  startDate?: string | null
  expectedReturn?: string | null
  reason?: string | null
  submittedByName?: string | null
  submittedAt?: string | null
  /** True for a return the roster import filed (isSystemFiledImportReturn(row)): the menu drops every
   *  transition / withdraw / cancel / delete; Edit stays for notes and the effective date. */
  systemFiledImportReturn?: boolean
  /** True for a Resignation the nightly run filed (isAutoFiledResignation(row)): the menu keeps only Acknowledge, Cancel, Reset to pending, Edit
   *  and the read items; for a viewer who cannot act on it (`canActOnAutoFiledResignation` false) Edit and every write go too. */
  autoFiledResignation?: boolean
  canActOnAutoFiledResignation?: boolean
  /** Out Guards: a status-only row (no movement on file). The menu is only the two quick-file items. */
  statusOnly?: boolean
  /** Out Guards: the row's ONE primary button ("Mark returned" / "File missing record" / "Open report"),
   *  shown above the Action menu. Omit for a read-only viewer. A `href` renders a link, else `onClick` runs.
   *  The Queue derives its own (getQueueRowMainAction) and ignores this. */
  primary?: { label: string; onClick?: () => void; href?: string; disabled?: boolean; title?: string }
  /** Borrowed: opens the Extend return date dialog from the menu ("Extend return date…"). Omit when the loan is
   *  returned or the viewer cannot edit: the item is then absent. */
  onExtend?: () => void
  /** Out Guards: small note under the buttons (e.g. "Not yet nudged" / "Nudged 2× · last Nov 25"). Table layout only:
   *  the card layout shows it inside Details. */
  note?: React.ReactNode
  /** 'table' (default) stacks the buttons in a table cell; 'card' is the phone card's one-line button row (main fills,
   *  "Action ···" icon, Details). */
  variant?: 'table' | 'card'
  /** Renders a "Details ▾" toggle button. Omitted → no Details button. */
  details?: { open: boolean; onToggle: () => void; controlsId: string }
}

// ─── Component ────────────────────────────────────────────────────────────────

export default function MovementRowActions({
  movementId,
  movementType,
  reviewStatus,
  isDisciplineCase,
  tab,
  isOverdue,
  isReturned,
  canEdit: canEditProp,
  guardAlreadyOnDuty,
  isSuperAdmin,
  editHref,
  basePath = '/dashboard/admin/deployment/guard-movement',
  viewerIsAdmin = true,
  onFile,
  onQuickFile,
  onExtend,
  guardId,
  guardName,
  detachmentName,
  startDate,
  expectedReturn,
  reason,
  submittedByName,
  submittedAt,
  systemFiledImportReturn,
  autoFiledResignation,
  canActOnAutoFiledResignation,
  statusOnly,
  primary,
  note,
  variant = 'table',
  details,
}: MovementRowActionsProps) {
  // A viewer who may not act on an auto-filed Resignation (HR, medical, ...) gets the read-only menu and no Edit link, like a read-only classification.
  const canEdit = canEditProp && (!autoFiledResignation || canActOnAutoFiledResignation === true)
  const safeRefresh = useSafeRefresh()
  const [copied, setCopied] = useState(false)
  const flashTimer = useResetTimer()
  const [, startTransition] = useTransition()
  // Delete confirm. Static copy, so a single boolean. `deleting` is its OWN
  // transition (never the shared one above, which nudge / every other fallback
  // action also runs through) and is only used on the no-provider path: with a
  // provider, Confirm closes the dialog and the optimistic removal is the pending state.
  const [deleteOpen, setDeleteOpen] = useState(false)
  // Records' "Change status…" menu item: the existing status widget in a dialog.
  const [statusOpen, setStatusOpen] = useState(false)
  const [deleting, startDelete] = useTransition()
  // Reason dialog for Flag (warning copy for the acknowledged→flagged lateral)
  // and for discipline-case Approve (the funnel requires a written note).
  // Same FlagWithReasonDialog the queue shell + inline pill use.
  const [dialog, setDialog] = useState<{
    target: StatusTone
    optional: boolean
    minLength?: number
    placeholder?: string
    warningBody?: string
    commit: (reason?: string) => Promise<void>
  } | null>(null)

  const optimistic = useQueueOptimistic()
  // The closed-store refusal (nothing written) becomes one prompt / one long toast; see StoreClosedRevertDialog.
  const storeClosed = useStoreClosedPrompt()

  const resolvedEditHref = editHref ?? `${basePath}/${movementId}`

  // Build context and get items
  const baseCtx: MovementRowActionContext = {
    tab,
    reviewStatus,
    movementType,
    isOverdue,
    isReturned,
    isSuperAdmin,
    canQuickFile: !!onQuickFile,
    canExtend: !!onExtend,
    viewerIsAdmin,
    // Classification axis. Until now canEdit reached only the Edit link below,
    // so a read-only-deployment admin still saw the whole transition menu —
    // every item of which fails on click. getMovementRowActionItems narrows to
    // Copy details + File request for them (a request is ungated; a movement is not).
    canEdit,
    systemFiledImportReturn,
    guardAlreadyOnDuty,
    autoFiledResignation,
    statusOnly,
  }
  // Queue: the row's own main button (approve / acknowledge / confirm / close / file the Assignment Order). "File Assignment Order" is the
  // existing quick-file, so it needs the caller's `onFile`; without it (a read-only viewer never has one) there is no such button.
  const queueMain = getQueueRowMainAction(baseCtx)
  const queueMainShown = queueMain && (queueMain.key !== 'file_assignment_order' || !!onFile) ? queueMain : null
  const ctx: MovementRowActionContext = { ...baseCtx, mainActionShown: !!queueMainShown }
  const items = getMovementRowActionItems(ctx)
  // Every tab stacks ONE primary button over a labelled "Action ···" menu and a Details toggle; Edit lives in the menu.
  const stacked = isStackedRowTab(tab)
  const card = stacked && variant === 'card'
  const actionsLabel = `${guardName ?? 'Movement'} — ${MOVEMENT_LABEL[movementType] ?? movementType.replace(/_/g, ' ')} actions`

  // ── Action handlers ──────────────────────────────────────────────────────────

  // h34: every repaint here is the probe-then-refresh helper, never a bare router.refresh().
  function refresh() {
    void safeRefresh()
  }

  // Route a handler through the optimistic runner when available. `to` is the
  // target taxonomy id (null = remove, e.g. Delete). `thunk` is the existing
  // direct server-action call. `onSuccess` receives the RAW action result (so
  // callers can read extra fields like `revertedToPriorState`). Resolves when the
  // call has settled (the store-closed prompt keeps its Restoring… state until then).
  type RowResult = { ok?: boolean; error?: string; suppressErrorToast?: boolean }
  function runWithOptimism(
    to: string | null,
    thunk: () => Promise<RowResult>,
    onSuccess?: (raw: RowResult) => void,
  ): Promise<void> {
    if (optimistic) {
      let raw: RowResult = {}
      return optimistic
        .runOptimistic({ rowId: movementId, to }, async () => {
          raw = await thunk()
          // The provider (QueueOptimisticContext) owns everything after a returned result: noteServerReached(), the success refresh and the
          // owed / uncertain refresh after a returned error. Doing any of it here too would refresh twice per click.
          return raw
        })
        .then((r) => { if (r.ok) onSuccess?.(raw) })
    }
    return new Promise<void>((resolve) => {
      startTransition(async () => {
        try {
          const res = await thunk()
          // The action returned (ok or a returned error): the server answered, so a connection-lost toast / armed retry from an earlier
          // rejected attempt is stale. `owed`: that attempt may have committed and nothing has repainted since.
          const owed = noteServerReached()
          const ok = 'ok' in res ? !!res.ok : !('error' in res && res.error)
          if (!ok) {
            if (!res.suppressErrorToast) toast.error(('error' in res ? res.error : null) ?? 'Action failed.')
            if (owed) await safeRefresh() // a returned error revalidated nothing: run the owed recovery refresh, held inside the transition
            return
          }
          onSuccess?.(res)
          refresh()
        } catch (e) {
          if (isNextRedirect(e)) return // navigating away: no toast, no refresh
          // The call itself rejected (network drop, deploy, redacted server throw): the change may have landed. Fixed sentence (never the
          // exception text), one breadcrumb, one safe refresh so the row shows the truth.
          addBreadcrumbLazy('action.rejected', 'movements:row-action')
          toast.error(actionFailureText(e, maybeDoneText('That change', 'saved')))
          if (!isSignedOutRejection(e)) refresh()
        } finally {
          resolve()
        }
      })
    })
  }

  // A revert (or an apply the store-closed guard may refuse): the first call is the plain one; a `storeClosed` refusal
  // becomes the prompt (admin, revert) or a long toast, and the thunk returns the quiet failure so nothing else shows.
  // Confirm re-runs this whole flow with `confirmClosedStore: true` (optimistic move, refresh, onSuccess, toasts).
  // An answer the editor already gave rides every follow-up step: `licenceReason` (the reason this call carried) goes into the call itself, into the
  // Reassign closure and into the store-confirm retry, so the editor is never asked for it twice; the licence retry keeps `confirmed`.
  function runGuarded(
    to: string,
    call: (confirmClosedStore?: true, licenceOverrideReason?: string, cancelRecordOnly?: RecordOnlyAnswer) => Promise<RowResult & StoreClosedFailure & RestoreResult>,
    onSuccess?: (raw: RowResult) => void,
    confirmed = false,
    /** X2: the third choice of the prompt (revert AND move the guard to an open store); omitted for an apply. */
    from?: string,
    reasonForReassign?: string | null,
    /** The licence reason the editor already gave on an earlier step of this flow (the call carries it; the Reassign closure repeats it). */
    licenceReason?: string,
    /** The admin pressed "Cancel the record only" in the "guard has moved on" dialog (#1752): the call carries the server's own answer. */
    recordOnly?: RecordOnlyAnswer,
  ): Promise<void> {
    return runWithOptimism(
      to,
      async () => {
        const res = await call(confirmed ? true : undefined, licenceReason, recordOnly)
        if (res.ok) return res
        // A rejected reassign reaches the prompt runner (one breadcrumb, fixed text, one repaint); the success repaint goes through the prompt's
        // OWNER too: this row is already unmounted in the optimistic queue, and an unmounted useSafeRefresh drops its refresh.
        const reassign = from === undefined ? undefined : movementReassigner(movementId, from, to, reasonForReassign, storeClosed.refresh, { intercept: storeClosed.intercept, reason: licenceReason })
        // The licence retry re-runs the SAME call with the editor's reason and with the closed-store answer THIS call carried (never a new one).
        const licenceRetry = (lr: string) => runGuarded(to, call, onSuccess, confirmed, from, reasonForReassign, lr)
        // The record-only retry re-runs the SAME call (no closed-store answer: none was given) with the server's answer from the stop.
        const recordOnlyRetry = (answer: RecordOnlyAnswer) => runGuarded(to, call, onSuccess, confirmed, from, reasonForReassign, licenceReason, answer)
        return storeClosed.intercept(res, () => runGuarded(to, call, onSuccess, true, from, reasonForReassign, licenceReason), reassign, licenceRetry, undefined, recordOnlyRetry) ?? res
      },
      (raw) => {
        const result = raw as RestoreResult
        if (confirmed) announceConfirmedRestore(result)
        else announceFollowUp(result.followUp, result.restoredWithoutStore)
        onSuccess?.(raw)
      },
    )
  }

  // An acknowledge / flag / borrow the funnel parked behind an older twin (needs_review, nothing applied or flagged): say so.
  function announceIfParked(raw: RowResult) {
    if ((raw as { flaggedAsDuplicate?: boolean }).flaggedAsDuplicate) toast.warning(GM_PARKED_NEEDS_REVIEW)
  }

  function handleAcknowledge() {
    void runGuarded('acknowledged', () =>
      acknowledgeMovement({ id: movementId, note: null, fromStatus: reviewStatus }), announceIfParked)
  }

  function handleApproveBtd() {
    if (isDisciplineCase) {
      setDialog({
        target: 'approved_back_to_duty',
        optional: false,
        warningBody: RBTD_DISCIPLINE_NOTE_WARNING,
        commit: async (reason) => {
          runWithOptimism('approved_back_to_duty', () =>
            approveBackToDutyMovement({ id: movementId, fromStatus: reviewStatus, note: reason ?? null }))
        },
      })
      return
    }
    runWithOptimism('approved_back_to_duty', () =>
      approveBackToDutyMovement({ id: movementId, fromStatus: reviewStatus }))
  }

  function handleConfirmBorrowed() {
    runWithOptimism('borrowed', () =>
      confirmBorrowedMovement({ id: movementId, fromStatus: reviewStatus }), announceIfParked)
  }

  function handleFlag() {
    setDialog({
      target: 'flagged',
      optional: false,
      warningBody: movementTransitionWarning(reviewStatus, 'flagged'),
      commit: async (reason) => {
        if (!reason?.trim()) { toast.error('A reason is required to flag this movement.'); return }
        void runGuarded('flagged', () =>
          flagMovement({ id: movementId, reason: reason.trim(), fromStatus: reviewStatus }), announceIfParked)
      },
    })
  }

  function handleBackToPending() {
    void runGuarded(
      'pending',
      (confirmClosedStore, licenceOverrideReason, cancelRecordOnly) => resubmitMovement({ id: movementId, fromStatus: reviewStatus, confirmClosedStore, licenceOverrideReason, ...(cancelRecordOnly ? { cancelRecordOnly } : {}) }),
      (raw) => {
        // resubmitMovement returns { revertedToPriorState: boolean } on success;
        // narrow to read it (the runner's onSuccess sees the minimal shape).
        // `!revertedToPriorState` (not `=== false`) keeps the original legacy-row
        // behavior: warn when the prior status is missing OR explicitly false.
        const revertedToPriorState = (raw as { revertedToPriorState?: boolean }).revertedToPriorState
        // leftAsIs (the guard was already where the undo would put them) is terminal: no "not on file" warning.
        const leftAsIs = (raw as { leftAsIs?: unknown }).leftAsIs
        if (reviewStatus === 'acknowledged' && !leftAsIs && !revertedToPriorState) {
          toast.warning(
            "Moved back to pending, but the guard's prior status was not on file (legacy row). Set the guard's status manually if needed.",
            { duration: 8000 },
          )
        }
      },
      false,
      reviewStatus,
    )
  }

  function handleWithdraw() {
    // Required reason (min 3 chars, blocked inside the dialog): Escape / Cancel run nothing.
    setDialog({
      target: 'withdrawn',
      optional: false,
      minLength: 3,
      placeholder: 'Required — why you are withdrawing this report',
      commit: async (reason) => {
        void runGuarded('withdrawn', (confirmClosedStore, licenceOverrideReason, cancelRecordOnly) =>
          withdrawMovement({ id: movementId, reason: reason ?? '', confirmClosedStore, licenceOverrideReason, ...(cancelRecordOnly ? { cancelRecordOnly } : {}) }), undefined, false, reviewStatus, reason)
      },
    })
  }

  // "Close request (already on duty)": the existing Cancel with a fixed reason, no dialog; the server re-checks the guard is still on duty.
  function handleCloseOnDuty() {
    const reason = 'Guard already back on duty'
    void runGuarded('cancelled', (confirmClosedStore, licenceOverrideReason, cancelRecordOnly) =>
      cancelMovement({ id: movementId, fromStatus: reviewStatus, reason, closeIfGuardOnDuty: true, confirmClosedStore, licenceOverrideReason, ...(cancelRecordOnly ? { cancelRecordOnly } : {}) }), undefined, false, reviewStatus, reason)
  }

  function handleCancel() {
    // Optional reason: Escape / Cancel run nothing, Confirm with it blank cancels without one.
    setDialog({
      target: 'cancelled',
      optional: true,
      commit: async (reason) => {
        void runGuarded('cancelled', (confirmClosedStore, licenceOverrideReason, cancelRecordOnly) =>
          cancelMovement({ id: movementId, fromStatus: reviewStatus, reason, confirmClosedStore, licenceOverrideReason, ...(cancelRecordOnly ? { cancelRecordOnly } : {}) }), undefined, false, reviewStatus, reason)
      },
    })
  }

  function handleResetPending() {
    void runGuarded('pending', (confirmClosedStore, licenceOverrideReason, cancelRecordOnly) =>
      resubmitMovement({ id: movementId, fromStatus: 'needs_review', confirmClosedStore, licenceOverrideReason, ...(cancelRecordOnly ? { cancelRecordOnly } : {}) }), undefined, false, 'needs_review')
  }

  function handleConfirmAwol() {
    onFile?.('awol_confirmed')
  }

  function handleFileMovement() {
    onQuickFile?.('movement')
  }

  function handleFileRequest() {
    onQuickFile?.('request')
  }

  function handleNudge() {
    startTransition(async () => {
      try {
        const res = await nudgeOverdueSupervisor(movementId)
        // Returned (ok or an error): the server answered, so settle any connection-lost state an earlier rejected attempt left; `owed`: that
        // attempt may have committed and a returned error repainted nothing, so run its recovery refresh.
        const owed = noteServerReached()
        if ('error' in res) {
          toast.error(res.error)
          if (owed) await safeRefresh()
          return
        }
        refresh()
      } catch (e) {
        if (isNextRedirect(e)) return // navigating away — no toast
        // The call itself rejected (network drop, deploy, redacted server throw). The nudge
        // may have landed with only the response lost, so say so and repaint (throttle state).
        addBreadcrumbLazy('action.rejected', 'movements:nudge')
        toast.error(actionFailureText(e, 'Nudge failed — check your connection and try again. The supervisor may already have been notified.'))
        if (!isSignedOutRejection(e)) await safeRefresh() // inside the transition: held until the refresh is decided
      }
    })
  }

  async function handleCopy() {
    // Fixed, labelled format (owner-specified order):
    //   Type of Leave / Name / Detachment / Start-End (Days) / Reason /
    //   Submitted By - Date & Time
    const typeLabel = MOVEMENT_LABEL[movementType] ?? movementType.replace(/_/g, ' ')
    const dateRange =
      startDate || expectedReturn ? fmtDateRange(startDate ?? null, expectedReturn ?? null) : '—'
    const submitted = submittedByName
      ? `${submittedByName}${submittedAt ? ` - ${formatPhtDateTime(submittedAt, 'medium')}` : ''}`
      : submittedAt
        ? formatPhtDateTime(submittedAt, 'medium')
        : '—'
    const text = [
      `Type of Leave: ${typeLabel}`,
      `Name: ${guardName ?? '—'}`,
      `Detachment: ${detachmentName ?? '—'}`,
      `Start-End (Days): ${dateRange}`,
      `Reason: ${reason?.trim() ? reason.trim() : '—'}`,
      `Submitted By - Date & Time: ${submitted}`,
    ].join('\n')
    try {
      await navigator.clipboard.writeText(text)
      setCopied(true)
      flashTimer.after(() => setCopied(false), 2000)
    } catch {
      toast.error('Copy failed — your browser may not allow clipboard access')
    }
  }

  // The menu item only opens the confirm (state, like the Flag dialog above); the
  // dialog is rendered outside DropdownMenuContent so it survives the menu closing.
  function handleDelete() {
    setDeleteOpen(true)
  }

  function runDelete() {
    if (optimistic) {
      // Provider path: the row is removed optimistically and rolls back with its own
      // toast.error on failure (QueueOptimisticContext) — that is the single error
      // feedback, so close the dialog now and hand off exactly as before.
      setDeleteOpen(false)
      runWithOptimism(null, () => deleteMovementReport(movementId))
      return
    }
    // Fallback path (no provider): the row stays put, so keep the dialog open and
    // pending until the call settles.
    startDelete(async () => {
      try {
        const res = await deleteMovementReport(movementId)
        const owed = noteServerReached() // see runWithOptimism: the server answered; refresh when an earlier rejected attempt still owes one
        if (!res.ok) {
          toast.error(res.error ?? 'Action failed.')
          // An uncertain result (the response was lost; the delete may have committed) repaints once like a rejected call.
          if (owed || ('uncertain' in res && res.uncertain)) await safeRefresh() // held inside the transition: the confirm dialog stays locked until the refresh is decided
          return
        }
        toast.success('Movement report deleted')
        refresh()
      } catch (e) {
        if (isNextRedirect(e)) return
        addBreadcrumbLazy('action.rejected', 'movements:delete')
        // The call rejected, so the delete may have landed: refresh once so the list shows the truth.
        toast.error(actionFailureText(e, maybeDoneText('Delete', 'deleted')))
        if (!isSignedOutRejection(e)) await safeRefresh() // inside the transition: the confirm dialog stays locked until the refresh is decided
      } finally {
        setDeleteOpen(false)
      }
    })
  }

  // ── Click dispatcher ─────────────────────────────────────────────────────────

  function handleItemClick(key: string) {
    switch (key) {
      case 'acknowledge':        return handleAcknowledge()
      case 'approve_btd':        return handleApproveBtd()
      case 'confirm_borrowed':   return handleConfirmBorrowed()
      case 'flag':               return handleFlag()
      case 'back_to_pending': return handleBackToPending()
      case 'reset_pending':   return handleResetPending()
      case 'withdraw':      return handleWithdraw()
      case 'cancel':        return handleCancel()
      case 'close_on_duty': return handleCloseOnDuty()
      case 'confirm_awol':  return handleConfirmAwol()
      case 'nudge':         return handleNudge()
      case 'change_status': return setStatusOpen(true)
      case 'extend':        return onExtend?.()
      case 'copy':          return void handleCopy()
      case 'delete':        return handleDelete()
      case 'file_movement': return handleFileMovement()
      case 'file_request':  return handleFileRequest()
    }
  }

  // The main button: the caller's `primary` (Out Guards, New Guards, Records) or, on the Queue, the row's next step — the SAME handler the menu runs.
  const mainButton: MovementRowActionsProps['primary'] = queueMainShown
    ? { label: queueMainShown.label, onClick: () => (queueMainShown.key === 'file_assignment_order' ? onFile?.('assignment_order') : handleItemClick(queueMainShown.key)) }
    : tab === 'queue' ? undefined : primary

  // ── Separator logic ──────────────────────────────────────────────────────────

  // Determine which groups have items for separator insertion
  const groupOrder: MovementActionGroup[] = ['review', 'lifecycle', 'danger']
  const groupedItems = groupOrder.map((g) => items.filter((i) => i.group === g)).filter((g) => g.length > 0)

  // ── Render ───────────────────────────────────────────────────────────────────

  return (
    <div className={card ? 'flex items-center gap-2' : stacked ? 'flex flex-col items-stretch gap-1.5' : 'flex justify-end gap-1.5'}>
      {stacked && mainButton && (
        <Button
          variant="outline"
          size={card ? 'default' : 'sm'}
          asChild={!!mainButton.href && !mainButton.disabled}
          disabled={mainButton.disabled}
          title={mainButton.disabled ? mainButton.title : undefined}
          className={card
            ? cn('h-11 flex-1 whitespace-normal', TAP_ALWAYS)
            : cn('h-auto whitespace-normal text-left', TAP_MD, 'md:min-h-8')}
          {...(mainButton.href && !mainButton.disabled ? {} : { type: 'button' as const, onClick: mainButton.onClick })}
        >
          {mainButton.href && !mainButton.disabled ? <Link href={mainButton.href} className={cn('inline-flex w-full items-center justify-center', card ? TAP_ALWAYS : TAP_MD)}>{mainButton.label}</Link> : mainButton.label}
        </Button>
      )}
      {/* Edit is an admin-gated deep link (points into the full editor route)
          — gate on viewerIsAdmin too, not just canEdit, so a future caller
          that passes canEdit=true for a portal viewer can't accidentally
          surface it. */}
      {!stacked && canEdit && viewerIsAdmin && (
        <Link
          href={resolvedEditHref}
          className={cn('px-2 py-0.5 bg-blue-600 text-white rounded text-xs hover:bg-blue-700', TAP_MD, 'block')}
        >
          Edit
        </Link>
      )}

      {items.length > 0 && <DropdownMenu>
        <DropdownMenuTrigger asChild>
          {stacked ? (
            <Button
              type="button"
              variant="ghost"
              size={card ? 'icon' : 'sm'}
              aria-label={actionsLabel}
              className={card ? cn('size-11', TAP_ICON_ALWAYS) : cn(TAP_MD, 'md:min-h-8')}
            >
              {!card && 'Action'}
              <MoreHorizontal className={card ? 'size-5' : 'size-4'} />
            </Button>
          ) : (
            <button
              type="button"
              aria-label={actionsLabel}
              className={cn('px-2 py-0.5 bg-gray-100 text-gray-700 rounded text-xs hover:bg-gray-200 inline-flex items-center gap-1', TAP_MD)}
            >
              Action
              <MoreHorizontal className="w-3 h-3" />
            </button>
          )}
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="w-56">
          {groupedItems.map((group, groupIdx) => (
            <Fragment key={`group-${groupIdx}`}>
              {groupIdx > 0 && <DropdownMenuSeparator />}
              {group.map((item) => {
                const Icon = ICON_MAP[item.key]

                // Copy shows a "Copied!" flash
                if (item.key === 'copy') {
                  return (
                    <DropdownMenuItem key={item.key} onClick={() => handleItemClick(item.key)}>
                      {copied ? (
                        <>
                          <CheckCircle2 className="w-3.5 h-3.5 mr-2 text-green-600" />
                          Copied!
                        </>
                      ) : (
                        <>
                          {Icon && <Icon className="w-3.5 h-3.5 mr-2" />}
                          {item.label}
                        </>
                      )}
                    </DropdownMenuItem>
                  )
                }

                // Delete is red / danger
                if (item.kind === 'danger') {
                  return (
                    <DropdownMenuItem
                      key={item.key}
                      onClick={() => handleItemClick(item.key)}
                      className="text-red-600 focus:text-red-700 focus:bg-red-50"
                    >
                      {Icon && <Icon className="w-3.5 h-3.5 mr-2" />}
                      {item.label}
                    </DropdownMenuItem>
                  )
                }

                // Edit record: a link into the full editor (was the separate Edit button)
                if (item.key === 'edit') {
                  return (
                    <DropdownMenuItem key={item.key} asChild>
                      <Link href={resolvedEditHref} className={cn(TAP_MD, 'flex w-full items-center')}>
                        {Icon && <Icon className="w-3.5 h-3.5 mr-2" />}
                        {item.label}
                      </Link>
                    </DropdownMenuItem>
                  )
                }

                // Default item
                return (
                  <DropdownMenuItem key={item.key} onClick={() => handleItemClick(item.key)}>
                    {Icon && <Icon className="w-3.5 h-3.5 mr-2" />}
                    {item.label}
                  </DropdownMenuItem>
                )
              })}
            </Fragment>
          ))}
        </DropdownMenuContent>
      </DropdownMenu>}

      {stacked && details && (
        <Button
          type="button"
          variant={card ? 'outline' : 'ghost'}
          size={card ? 'default' : 'sm'}
          aria-expanded={details.open}
          aria-controls={details.controlsId}
          onClick={details.onToggle}
          className={card ? cn('h-11', TAP_ALWAYS) : cn(TAP_MD, 'md:min-h-8')}
        >
          Details
          {details.open ? <ChevronUp aria-hidden="true" /> : <ChevronDown aria-hidden="true" />}
        </Button>
      )}

      {stacked && !card && note && <div className="text-center text-xs text-gray-600">{note}</div>}

      {/* Records: the existing status widget, so every target, confirmation and discipline note behaves as before. */}
      {statusOpen && (
        <ChangeStatusDialog title={`Change status${guardName ? ` — ${guardName}` : ''}`} onClose={() => setStatusOpen(false)}>
          {/* The same advisory the Details panel shows above Change Status (MovementDetailsBody): approving is the decision it informs. */}
          {movementType === 'request_back_to_duty' && viewerIsAdmin && guardId && !['cancelled', 'withdrawn'].includes(reviewStatus) && (
            <TrainingEligibilityWarning guardId={guardId} guardName={guardName ?? ''} advisoryClause="the request can still be approved" />
          )}
          <MovementStatusActions
            rowId={movementId}
            status={reviewStatus}
            movementType={movementType}
            isDisciplineCase={isDisciplineCase}
            hideLabel
            onSettled={() => setStatusOpen(false)}
          />
        </ChangeStatusDialog>
      )}

      <FlagWithReasonDialog
        open={!!dialog}
        target={dialog?.target ?? null}
        optional={dialog?.optional ?? false}
        minLength={dialog?.minLength}
        placeholder={dialog?.placeholder}
        warningBody={dialog?.warningBody}
        onCancel={() => setDialog(null)}
        onConfirm={(reason) => {
          const commit = dialog?.commit
          setDialog(null)
          void commit?.(reason)
        }}
      />

      <ConfirmActionDialog
        open={deleteOpen}
        onOpenChange={setDeleteOpen}
        title="Delete this movement report?"
        description="This cannot be undone."
        confirmLabel="Delete"
        pendingLabel="Deleting…"
        pending={deleting}
        onConfirm={runDelete}
      />

      {storeClosed.dialog}
    </div>
  )
}

// ─── Records' "Change status…" dialog ───────────────────────────────────────────
// A hand-rolled modal (not the Radix ui/dialog) on purpose: the status widget opens its own hand-rolled
// FlagWithReasonDialog (a plain fixed overlay), which a Radix DialogContent's transform would trap inside its box.
// Focus trap, Escape (top layer only) and scroll lock follow FlagWithReasonDialog.

function ChangeStatusDialog({ title, onClose, children }: { title: string; onClose: () => void; children: React.ReactNode }) {
  const ref = useRef<HTMLDivElement>(null)
  useFocusTrap(true, ref)
  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      if (e.key === 'Escape' && isTopFocusTrap(ref.current)) onClose()
    }
    const prevOverflow = document.body.style.overflow
    document.body.style.overflow = 'hidden'
    document.addEventListener('keydown', onKey)
    return () => {
      document.body.style.overflow = prevOverflow
      document.removeEventListener('keydown', onKey)
    }
  }, [onClose])
  return (
    <div
      // tap-ok: full-screen dismiss backdrop (inset-0 is already the whole viewport); the dialog's own buttons are the targets.
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4"
      // A click in here must not reach the row/card behind it (React bubbles through the tree): it would toggle Details.
      onClick={(e) => { e.stopPropagation(); if (e.target === e.currentTarget) onClose() }}
    >
      <div ref={ref} role="dialog" aria-modal="true" aria-label={title} className="w-full max-w-md rounded-lg bg-white p-5 shadow-xl">
        <div className="flex items-start justify-between gap-3">
          <h3 className="text-base font-semibold text-gray-900">{title}</h3>
          <button type="button" onClick={onClose} aria-label="Close" className={cn('inline-flex items-center justify-center rounded px-2 text-gray-500 hover:bg-gray-100', TAP_ICON_ALWAYS)}>
            <X className="size-4" />
          </button>
        </div>
        <div className="mt-3">{children}</div>
      </div>
    </div>
  )
}
