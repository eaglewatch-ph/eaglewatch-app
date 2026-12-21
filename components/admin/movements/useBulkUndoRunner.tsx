'use client'

// One undo runner for the four bulk-movement undo surfaces (closed-store-active-guards, guards-terminated-detachment, misfiled-guards, the employees
// list). It runs the surface's undo server action and owns the failure handling those surfaces each hand-wrote (fixed text, `action.rejected`
// breadcrumb, one safe refresh, h34), plus the closed-store refusal: when some guards could not go back because the old store has closed, the toast says
// "N undone, M kept because the old store has closed" with an **Undo without a store** action. That action opens a ConfirmActionDialog; only its confirm
// calls `undoWithoutStore` (the server action that sends p_unassign_if_store_closed = true) with the token of ONLY the refused movements.
// The parent keeps its single useSafeRefresh and passes `refresh` (success repaint) and `safeRefresh` (recovery) in: this hook mounts neither.
import { useRef, useState, type ReactNode } from 'react'
import { toast } from 'sonner'
import ConfirmActionDialog from '@/components/ConfirmActionDialog'
import { LicenceReasonDialog } from '@/components/movements/LicenceReasonDialog'
import { licenceBulkSkippedMessage } from '@/lib/movements/licence-gate'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'
import { noteServerReached } from '@/lib/ui/safe-refresh'
import { actionFailureText } from '@/lib/ui/failure-text'
import { isSignedOutRejection } from '@/lib/auth/signed-out'
import { BULK_UNDO_BUSY_MESSAGE, BULK_UNDO_FAILED_MESSAGE, undoKeptClosedMessage, undoMovedOnGuardLines, undoMovedOnMessage, undoWithoutStoreResult, type BulkUndoOutcome } from '@/lib/employees/bulk-movements'

type Props = {
  /** Breadcrumb key, e.g. 'anomalies-closed-store:undo'. */
  breadcrumbKey: string
  /** The surface's undo action. Its optional second argument is ONE batch-level licence override reason (a Deployment editor re-running the rows an
   *  earlier call skipped because the person's licence is expired and the undo cannot be proven); the database decides per row whether it counts. */
  undo: (token: string, licenceOverrideReason?: string) => Promise<BulkUndoOutcome>
  /** Server action that re-runs the rows API with the unassign flag for the given (refused-only) token. The optional reason is the batch licence
   *  override reason, sent only for rows that needed BOTH answers (their store closed and their licence refused): the licence step must keep the flag. */
  undoWithoutStore: (token: string, licenceOverrideReason?: string) => Promise<BulkUndoOutcome>
  /** Toast for a clean undo; omit for none. */
  successText?: string
  /** Fixed text for a REJECTED action (the write may have committed). */
  rejectedText: string
  refresh: () => void
  safeRefresh: () => unknown
}

export function useBulkUndoRunner({ breadcrumbKey, undo, undoWithoutStore, successText, rejectedText, refresh, safeRefresh }: Props): {
  runUndo: (token: string) => Promise<void>
  dialog: ReactNode
} {
  const [pending, setPending] = useState<{ token: string; count: number } | null>(null)
  // The rows skipped as `licence_blocked` (nothing written for them): re-run with ONE reason, only after the user asks to.
  // `withoutStore`: the rows came out of "Undo without a store", so the reason retry keeps that flag (the plain undo would be refused as store_closed again).
  const [licencePending, setLicencePending] = useState<{ token: string; count: number; withoutStore: boolean } | null>(null)
  const [busy, setBusy] = useState(false)
  const inFlight = useRef(false)

  /** Runs `call`; returns 'ok' | 'refused' (a returned failure, text shown) | 'rejected' (the action threw). */
  async function settle(call: () => Promise<BulkUndoOutcome>, onOk: (u: BulkUndoOutcome) => void): Promise<{ kind: 'ok' | 'refused' | 'rejected'; error?: string }> {
    try {
      const u = await call()
      // The action returned (ok or a returned error): the server answered, so a connection-lost toast / armed retry from an earlier rejected
      // undo is stale (h34). `owed`: that rejected undo may have committed and nothing has repainted since.
      const owed = noteServerReached()
      if (u.ok) { onOk(u); return { kind: 'ok' } }
      toast.error(u.error ?? 'Undo failed')
      // The RPC refused (a guard changed mid-call, or any other failure): the fixed text says "reload", so repaint once, safely.
      if (u.error === BULK_UNDO_FAILED_MESSAGE) {
        addBreadcrumbLazy('action.rejected', breadcrumbKey)
        void safeRefresh()
      } else if (owed) {
        void safeRefresh() // a returned error revalidated nothing: run the owed recovery refresh
      }
      return { kind: 'refused', error: u.error }
    } catch (e) {
      addBreadcrumbLazy('action.rejected', breadcrumbKey)
      toast.error(actionFailureText(e, rejectedText))
      if (!isSignedOutRejection(e)) void safeRefresh()
      return { kind: 'rejected' }
    }
  }

  /** Offers the skipped licence rows (the database returns them independently of the closed-store rows, so a mixed batch gets both toasts). */
  function offerLicence(u: BulkUndoOutcome, withoutStore: boolean): boolean {
    if (!u.licenceBlocked || u.licenceBlocked.count === 0) return false
    // The batch did not abort: the rest was undone, these rows are untouched. The action is offered to everyone and decided in the database
    // (a reason from anyone but a Deployment editor is refused there and the rows stay skipped).
    const blocked = u.licenceBlocked
    toast.warning(licenceBulkSkippedMessage(u.undone ?? 0, blocked.count), {
      duration: 20000,
      action: { label: 'Undo with a reason', onClick: () => setLicencePending({ token: blocked.token, count: blocked.count, withoutStore }) },
    })
    return true
  }

  function offerClosedStore(u: BulkUndoOutcome): boolean {
    if (!u.keptClosed || u.keptClosed.count === 0) return false
    const kept = u.keptClosed
    toast.warning(undoKeptClosedMessage(u.undone ?? 0, kept.count), {
      duration: 20000,
      action: { label: 'Undo without a store', onClick: () => setPending({ token: kept.token, count: kept.count }) },
    })
    return true
  }

  /** #1752: guards who moved on since the movement, or whose record was edited, are never undone in bulk: say so (no action: one at a time). */
  function offerMovedOn(u: BulkUndoOutcome): boolean {
    if (!u.keptMovedOn || u.keptMovedOn === 0) return false
    // #251: when the server named the skipped guards, list each with its own advice under the summary.
    const lines = u.keptGuards?.length ? undoMovedOnGuardLines(u.keptGuards, u.keptMovedOn) : []
    toast.warning(undoMovedOnMessage(u.undone ?? 0, u.keptMovedOn, u.keptReasons), {
      duration: 20000,
      ...(lines.length > 0 ? { description: <ul className="space-y-0.5">{lines.map((l, i) => <li key={i}>{l}</li>)}</ul> } : {}),
    })
    return true
  }

  async function runUndo(token: string) {
    await settle(() => undo(token), (u) => {
      const licence = offerLicence(u, false)
      const closed = offerClosedStore(u)
      const movedOn = offerMovedOn(u)
      if (!licence && !closed && !movedOn && successText) toast.success(successText)
      refresh()
    })
  }

  async function confirmWithoutStore() {
    if (inFlight.current || !pending) return // a double click submits once
    inFlight.current = true
    setBusy(true)
    const { token } = pending
    try {
      const r = await settle(() => undoWithoutStore(token), (u) => {
        // Only `unassigned` guards are store-less; the rest of `undone` went back to a reopened store, and nothing undone is no success (R1-F4).
        const r = undoWithoutStoreResult(u)
        if (r.tone === 'success') toast.success(r.text, { duration: 8000 })
        else toast.info(r.text, { duration: 8000 })
        offerLicence(u, true) // a row that needed both answers: the licence refusal comes next, and its retry keeps the unassign flag
        offerMovedOn(u) // the guard moved on while the confirm was open: still never undone
        refresh()
      })
      // A busy store changed nothing: leave the dialog open so the admin can try again. Everything else is settled (done, or the page was refreshed).
      if (!(r.kind === 'refused' && r.error === BULK_UNDO_BUSY_MESSAGE)) setPending(null)
    } finally {
      inFlight.current = false
      setBusy(false)
    }
  }

  async function confirmWithLicenceReason(reason: string) {
    if (inFlight.current || !licencePending) return
    inFlight.current = true
    setBusy(true)
    const { token, withoutStore } = licencePending
    try {
      const r = await settle(() => (withoutStore ? undoWithoutStore(token, reason) : undo(token, reason)), (u) => {
        const left = u.licenceBlocked?.count ?? 0
        const movedOn = offerMovedOn(u)
        if (left > 0) toast.warning(`${u.undone ?? 0} undone, ${left} still left as they are: only a Deployment editor can complete them with a reason.`, { duration: 12000 })
        else if (!(movedOn && (u.undone ?? 0) === 0)) toast.success(`${u.undone ?? 0} undone with your reason.`, { duration: 8000 })
        offerClosedStore(u) // rows the licence retry newly met a closed store on (the closed-store answer was not asked yet)
        refresh()
      })
      // A returned error keeps the box open so the reason is not lost; a done or rejected call is settled (the page was repainted).
      if (r.kind !== 'refused') setLicencePending(null)
    } finally {
      inFlight.current = false
      setBusy(false)
    }
  }

  const count = pending?.count ?? 0
  const dialog = licencePending ? (
    <LicenceReasonDialog
      open
      onOpenChange={(next) => { if (!next && !inFlight.current) setLicencePending(null) }}
      message={`${licencePending.count} undo${licencePending.count === 1 ? '' : 's'} could not be proven because the person's security licence is expired or has no date. A Deployment editor can complete ${licencePending.count === 1 ? 'it' : 'them'} with one reason; it is recorded for each.`}
      pending={busy}
      onConfirm={(reason) => { void confirmWithLicenceReason(reason) }}
      title="Undo with a reason?"
      confirmLabel="Undo with this reason"
    />
  ) : (
    <ConfirmActionDialog
      open={pending !== null}
      onOpenChange={(next) => { if (!next && !inFlight.current) setPending(null) }}
      title="Undo without a store?"
      description={
        <>
          {count} guard{count === 1 ? '' : 's'} could not go back because their old store has closed. Undoing without a store restores their previous status
          but leaves them with <strong>no store</strong>, so you will need to assign each one a new store afterwards.
        </>
      }
      confirmLabel="Undo without a store"
      pendingLabel="Undoing…"
      pending={busy}
      onConfirm={() => { void confirmWithoutStore() }}
    />
  )

  return { runUndo, dialog }
}
