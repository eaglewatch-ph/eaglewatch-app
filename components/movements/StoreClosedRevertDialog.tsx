'use client'

// The "put the guard back without a store?" prompt shared by every surface that can undo a movement or a
// Guard Request onto a store that has since closed (plan 2026-11-11-revert-closed-store-guard, A6/A7).
//
// The server refuses the undo first (nothing written) and returns `storeClosed`. This module turns that
// refusal into ONE message: an admin on a revert (`canConfirm`) gets this dialog; anyone else, and every
// apply (acknowledge / flag), gets a long error toast. Confirm re-runs the original action with
// `confirmClosedStore: true`; Escape / Cancel run nothing.

import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from 'react'
import ReassignStorePicker, { REASSIGN_CONFIRM_LABEL, REASSIGN_DESCRIPTION, REASSIGN_LABEL, REASSIGN_PENDING_LABEL, REASSIGN_TITLE } from './ReassignStorePicker'
import { toast } from 'sonner'
import ConfirmActionDialog from '@/components/ConfirmActionDialog'
import { isNextRedirect } from '@/lib/offline/queue-handlers'
import { actionFailureText, maybeDoneText } from '@/lib/ui/failure-text'
import { isSignedOutRejection } from '@/lib/auth/signed-out'
import { useSafeRefresh } from '@/lib/ui/safe-refresh'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'
import { announceRevertReassignRejected } from '@/lib/guard-requests/revert-reassign-announce'
import { canOfferReassign, type StoreClosedInfo } from '@/lib/movements/closed-store'
import type { LicenceBlocked } from '@/lib/movements/licence-gate'
import { LicenceReasonDialog } from './LicenceReasonDialog'
import { GuardMovedOnDialog } from './GuardMovedOnDialog'
import type { GuardMovedOnInfo } from '@/lib/movements/status-transitions'

export type { StoreClosedInfo }

/** The "Active guards with no store" Anomalies rule: where a guard restored without a store is found again. */
export const ACTIVE_GUARDS_NO_STORE_HREF = '/dashboard/admin/anomalies/active-guards-no-store'

/** The failure shape every revert action shares. `error` is the ready sentence (names the guard; UI only, never logged). */
export type StoreClosedFailure = { ok?: boolean; error?: string; storeClosed?: StoreClosedInfo; licenceBlocked?: LicenceBlocked; guardMovedOn?: GuardMovedOnInfo }

/** The answer an admin gives to the "guard has moved on" stop (#1752): re-call the action with this as `cancelRecordOnly`. */
export type RecordOnlyAnswer = { status: string; detachmentId: string | null }

/** What a wrapped thunk returns once the prompt (or the long toast) owns the message: the optimistic runner shows
 *  nothing, rolls the move back and does not refresh. Exactly one message reaches the user. */
export const QUIET_FAILURE = { ok: false as const, error: '' as const, suppressErrorToast: true as const }
export type QuietFailure = typeof QUIET_FAILURE

const LONG_TOAST_MS = 10000

/** How long a prompt that became the head through a queue advance (the previous one was confirmed or dismissed) ignores input
 *  (R4-B1 / R4-F1). A repeated Enter / Escape or an impatient second click aimed at the previous prompt would otherwise dismiss or
 *  confirm this one unread. A first open has no such window. The window only covers input that arrives soon after the advance: a key
 *  still HELD past it is stopped by the dialog's `ignoreKeyRepeat` (auto-repeat keydowns, `event.repeat`, never act; R5-B1), so only a
 *  fresh key press can. */
export const QUEUE_ADVANCE_SETTLE_MS = 500

/** The prompt's copy, shared by StoreClosedRevertDialog and the Guard Request dialog that morphs into it. */
export const STORE_CLOSED_TITLE = 'Put the guard back without a store?'
export const STORE_CLOSED_CONFIRM_LABEL = 'Restore without a store'
export const STORE_CLOSED_PENDING_LABEL = 'Restoring…'

/** What a successful revert hands back besides `ok`: a warning to toast, and the SERVER's own observation that the guard was left
 *  without a store (never inferred from the fact that the client sent `confirmClosedStore`). */
export type RestoreResult = { followUp?: string; restoredWithoutStore?: boolean }

/** Warning toast for a result's `followUp`. The link to the list of guards that have no store rides along ONLY when the server said
 *  the follow-up is about a store-less guard (`restoredWithoutStore`); a warning about anything else (a record that could not be
 *  restored, a linked request not reversed) gets no such link. */
export function announceFollowUp(followUp: string | undefined | null, restoredWithoutStore?: boolean): void {
  if (!followUp) return
  toast.warning(followUp, {
    duration: 8000,
    ...(restoredWithoutStore
      ? { action: { label: 'Open the list', onClick: () => { window.location.assign(ACTIVE_GUARDS_NO_STORE_HREF) } } }
      : {}),
  })
}

/** A refusal nobody can confirm (apply, non-admin, bulk): the sentence as one long error toast. */
export function announceStoreClosedRefusal(message: string | undefined | null): void {
  if (message) toast.error(message, { duration: LONG_TOAST_MS })
}

/**
 * After a confirmed retry (the admin pressed "Restore without a store"): the success toast, then the follow-up warning. What the
 * toast says depends on what the SERVER did: "Guard restored without a store." only when it reports `restoredWithoutStore` (the store
 * was still closed at the lock); otherwise `successMessage` (the caller's normal success text, when it has one), because the store may
 * have reopened in the meantime and the guard went back onto it, or the restore may have been left undone (the follow-up says so).
 */
export function announceConfirmedRestore(result: RestoreResult, successMessage?: string): void {
  if (result.restoredWithoutStore) toast.success('Guard restored without a store.')
  else if (successMessage) toast.success(successMessage)
  announceFollowUp(result.followUp, result.restoredWithoutStore)
}

type Prompt = {
  id: number; message: string; guardName: string | null; run: () => Promise<unknown> | unknown
  /** The expired-licence duty block (O8): this prompt asks a Deployment editor for a reason, and `run` of this entry is called with it. Such an entry
   *  carries no store-closed confirm: its closure re-runs the action with the SAME closed-store answer the failed call had (never a new one). */
  licence?: { run: (reason: string) => Promise<unknown> | unknown; /** The retry is a Reassign: a rejection gets the reassign wording (R1-B3). */ reassign?: boolean }
  /** The third choice (X2: every Guard Request and Guard Movement revert): revert AND move the guard to the picked open store. Absent = no third button
   *  (an apply, or a transition that is not a revert). */
  reassign?: (detachmentId: string) => Promise<unknown> | unknown
  /** The "guard has moved on" stop (#1752): its dialog (GuardMovedOnDialog) replaces the store-closed one. `canConfirm`: `run` cancels the record only;
   *  false = the dialog only informs. */
  movedOn?: { canConfirm: boolean; toStatus: string }
  /** True from the moment this prompt became the head through a queue advance until QUEUE_ADVANCE_SETTLE_MS has passed. */
  settling?: boolean
}

export function StoreClosedRevertDialog({
  open, onOpenChange, message, pending, onConfirm, onReassign, queued, settling = false,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  message: ReactNode
  pending?: boolean
  onConfirm: () => void
  /** Offers "Reassign to an open store": the dialog gets a second step with an open-store picker, and confirming it calls this with the
   *  picked store's id. Omit for a prompt that is not a revert. */
  onReassign?: (detachmentId: string) => void
  /** How many prompts wait in the queue (this one included). A "1 of N" cue shows when more than one does. */
  queued?: number
  /** Both buttons are aria-disabled (still focusable, so focus stays inside the modal; activation and Escape ignored) without the "Restoring…" label: the prompt has just replaced another. */
  settling?: boolean
}) {
  // The step lives here, so a prompt (keyed per queue entry) always opens on the first choice.
  const [step, setStep] = useState<'choose' | 'reassign'>('choose')
  const [picked, setPicked] = useState('')
  if (onReassign && step === 'reassign') {
    return (
      <ConfirmActionDialog
        open={open}
        onOpenChange={onOpenChange}
        title={REASSIGN_TITLE}
        description={REASSIGN_DESCRIPTION}
        confirmLabel={REASSIGN_CONFIRM_LABEL}
        pendingLabel={REASSIGN_PENDING_LABEL}
        pending={pending}
        softDisabled={settling && !pending}
        confirmDisabled={!picked}
        ignoreKeyRepeat
        hasDropdown
        secondary={{ label: 'Back', onSelect: () => { setStep('choose'); setPicked('') } }}
        onConfirm={() => { if (picked) onReassign(picked) }}
      >
        <ReassignStorePicker onPick={setPicked} />
      </ConfirmActionDialog>
    )
  }
  return (
    <ConfirmActionDialog
      open={open}
      onOpenChange={onOpenChange}
      title={STORE_CLOSED_TITLE}
      description={queued && queued > 1 ? (<>{message}<span className="mt-2 block text-xs text-muted-foreground">1 of {queued}</span></>) : message}
      confirmLabel={STORE_CLOSED_CONFIRM_LABEL}
      pendingLabel={STORE_CLOSED_PENDING_LABEL}
      pending={pending}
      softDisabled={settling && !pending}
      ignoreKeyRepeat
      secondary={onReassign ? { label: REASSIGN_LABEL, onSelect: () => setStep('reassign') } : undefined}
      onConfirm={onConfirm}
    />
  )
}

export type StoreClosedPromptApi = {
  intercept: (
    result: StoreClosedFailure | null | undefined,
    confirm: () => Promise<unknown> | unknown,
    /** Optional third choice (every revert): called with the picked open store's id. */
    reassign?: (detachmentId: string) => Promise<unknown> | unknown,
    /** The retry of a licence refusal (`result.licenceBlocked.canOverride`): re-run the action with the reason AND with the closed-store answer the failed
     *  call itself carried. Absent = a licence refusal is a toast only. */
    licenceConfirm?: (reason: string) => Promise<unknown> | unknown,
    /** The licence retry re-runs a Reassign (not a plain restore): a rejected retry is worded like the reassign choice itself. */
    licenceIsReassign?: boolean,
    /** The "guard has moved on" stop (`result.guardMovedOn`): re-run the action with `cancelRecordOnly` set to the answer. Absent = the stop is read-only. */
    recordOnlyConfirm?: (answer: RecordOnlyAnswer) => Promise<unknown> | unknown,
  ) => QuietFailure | null
  /** The OWNER's repaint (its `useSafeRefresh`, which survives the row unmounting). A surface passes it as the reassign closure's
   *  `onDone` instead of its own `useSafeRefresh`: a row of an optimistic queue is already unmounted when the reassign settles, and an
   *  unmounted instance drops its refresh. */
  refresh: () => void
  dialog: ReactNode
}

/**
 * A surviving owner for the prompt. Rows of an optimistic queue (Guard Movement) are pulled out of their section the moment an
 * action starts, so the row component that called `intercept` is unmounted before the store-closed refusal arrives; state set on it
 * would be lost and the admin would see neither the prompt nor a toast. The queue's client component owns ONE prompt
 * (`useStoreClosedPrompt()` there, rendering `dialog` itself) and publishes it through this provider; every
 * `useStoreClosedPrompt()` call below it then routes to that owner (and returns `dialog: null`, so no second dialog mounts).
 */
const StoreClosedPromptContext = createContext<StoreClosedPromptApi | null>(null)
export function StoreClosedPromptProvider({ value, children }: { value: StoreClosedPromptApi; children: ReactNode }) {
  return <StoreClosedPromptContext.Provider value={value}>{children}</StoreClosedPromptContext.Provider>
}

/**
 * `intercept(result, confirm)` is called with a failed action result. When the result carries `storeClosed` it takes the
 * result over and returns QUIET_FAILURE (the caller returns that instead of the real failure, so nothing else toasts);
 * otherwise it returns null and the caller carries on. `confirm` re-runs the whole original action with
 * `confirmClosedStore: true` (including the success toast, refresh and `announceRestoredWithoutStore`) and is only
 * called when an admin presses "Restore without a store". Render `dialog` once in the component.
 */
export function useStoreClosedPrompt(): StoreClosedPromptApi {
  const shared = useContext(StoreClosedPromptContext)
  const own = useOwnStoreClosedPrompt()
  return shared ? { intercept: shared.intercept, refresh: shared.refresh, dialog: null } : own
}

function useOwnStoreClosedPrompt(): StoreClosedPromptApi {
  // A FIFO queue, never one slot: refusals from different rows can overlap (a second cancel while the first is open or being
  // retried). The dialog always shows the head and Confirm runs the head's OWN closure, so it can never restore another guard, and a
  // refusal that arrives meanwhile waits its turn instead of replacing the open prompt or being cleared when the retry ends (R2-F1).
  const [queue, setQueue] = useState<Prompt[]>([])
  const safeRefresh = useSafeRefresh()
  const refresh = useCallback(() => { void safeRefresh() }, [safeRefresh])
  const [pending, setPending] = useState(false)
  const inflight = useRef(false)
  const nextId = useRef(0)
  const prompt = queue[0] ?? null
  const settling = prompt?.settling === true
  const settlingId = settling ? prompt.id : null

  // Removes one prompt by identity and marks the one that takes its place as settling, in the SAME update: there is no render where
  // the next prompt is live and enabled.
  const removeAndAdvance = useCallback((id: number) => {
    setQueue((q) => {
      const rest = q.filter((p) => p.id !== id)
      return rest.length > 0 && q[0]?.id === id ? [{ ...rest[0], settling: true }, ...rest.slice(1)] : rest
    })
  }, [])

  useEffect(() => {
    if (settlingId === null) return
    const t = setTimeout(() => {
      setQueue((q) => q.map((p) => (p.id === settlingId ? { ...p, settling: false } : p)))
    }, QUEUE_ADVANCE_SETTLE_MS)
    return () => clearTimeout(t)
  }, [settlingId])

  const intercept = useCallback((
    result: StoreClosedFailure | null | undefined,
    confirm: () => Promise<unknown> | unknown,
    reassign?: (detachmentId: string) => Promise<unknown> | unknown,
    licenceConfirm?: (reason: string) => Promise<unknown> | unknown,
    licenceIsReassign?: boolean,
    recordOnlyConfirm?: (answer: RecordOnlyAnswer) => Promise<unknown> | unknown,
  ): QuietFailure | null => {
    const lic = result?.licenceBlocked
    if (lic) {
      const text = result?.error ?? ''
      if (!lic.canOverride || !licenceConfirm) {
        // A non-editor (or a caller with no retry): the fixed sentence, no box.
        announceStoreClosedRefusal(text)
        return QUIET_FAILURE
      }
      const entry: Prompt = { id: nextId.current++, message: text, guardName: null, run: () => undefined, licence: { run: licenceConfirm, reassign: licenceIsReassign } }
      setQueue((q) => [...q, entry])
      return QUIET_FAILURE
    }
    const moved = result?.guardMovedOn
    if (moved) {
      // Nothing was changed. An admin the server allows (canCancelRecordOnly) and a caller that can retry get the choice; anyone else reads the sentence.
      const answer = { status: moved.currentStatus, detachmentId: moved.currentDetachmentId }
      const canConfirm = moved.canCancelRecordOnly === true && recordOnlyConfirm !== undefined
      const entry: Prompt = {
        id: nextId.current++, message: result?.error ?? '', guardName: moved.guardName,
        run: () => (canConfirm ? recordOnlyConfirm?.(answer) : undefined), movedOn: { canConfirm, toStatus: moved.toStatus },
      }
      setQueue((q) => [...q, entry])
      return QUIET_FAILURE
    }
    const info = result?.storeClosed
    if (!info) return null
    const message = result?.error ?? ''
    if (!info.canConfirm) {
      announceStoreClosedRefusal(message)
      return QUIET_FAILURE
    }
    // R1-F3: no third button when the undo restores a status an Assignment Order cannot take (suspended, a leave ...): the choice would put them On Duty.
    const entry: Prompt = { id: nextId.current++, message, guardName: info.guardName, run: confirm, reassign: canOfferReassign(info) ? reassign : undefined }
    setQueue((q) => [...q, entry])
    return QUIET_FAILURE
  }, [])

  // One runner for both choices: the same in-flight latch (a double click runs once), the same failure text, the same queue advance.
  // A rejected choice (network drop / deploy / crash) may have committed, so it gets ONE breadcrumb, the fixed text and ONE repaint, here
  // and only here (the choice's closure rethrows it): this owner survives the row unmounting, so the repaint is never dropped.
  // The reassign choice words its rejection with the reassign toast (the guard may be without a store AND the reassignment not made);
  // the plain restore keeps the restore text.
  const runChoice = useCallback(async (call: (entry: Prompt) => Promise<unknown> | unknown, isReassign = false) => {
    if (!prompt || prompt.settling || inflight.current) return
    const entry = prompt
    inflight.current = true
    setPending(true)
    try {
      await call(entry)
    } catch (e) {
      if (!isNextRedirect(e)) {
        addBreadcrumbLazy('action.rejected', 'movements:store-closed-restore')
        // A signed-out rejection wrote nothing: the signed-out note (both choices), and no repaint (it would redirect to /login).
        const signedOut = isSignedOutRejection(e)
        if (isReassign) announceRevertReassignRejected(e)
        else toast.error(actionFailureText(e, entry.movedOn ? maybeDoneText(entry.movedOn.toStatus === 'withdrawn' ? 'Withdrawing the record' : 'Cancelling the record', entry.movedOn.toStatus === 'withdrawn' ? 'withdrawn' : 'cancelled') : maybeDoneText('Restoring the guard', 'restored')), { duration: 5000 })
        if (!signedOut) refresh()
      }
    } finally {
      inflight.current = false
      setPending(false)
      removeAndAdvance(entry.id) // only THIS prompt; the next queued one (if any) is shown now, settling
    }
  }, [prompt, removeAndAdvance, refresh])
  const onConfirm = useCallback(() => runChoice((entry) => entry.run()), [runChoice])
  const onReassign = prompt?.reassign
    ? (detachmentId: string) => { void runChoice((entry) => entry.reassign?.(detachmentId), true) }
    : undefined

  // Dismiss removes the head BY IDENTITY (never q.slice(1): a late second Cancel must not drop the next prompt unread). The refusal
  // already returned QUIET_FAILURE, so say that nothing was restored.
  const dismiss = useCallback((entry: Prompt) => {
    if (inflight.current || entry.settling) return
    removeAndAdvance(entry.id)
    if (entry.movedOn && !entry.movedOn.canConfirm) return // an information-only stop: the sentence was the message
    toast.info(entry.licence || entry.movedOn ? 'Nothing was changed.' : `${entry.guardName ?? 'The guard'} was not put back. Their status and store were left as they are.`, { duration: 5000 })
  }, [removeAndAdvance])

  // The queue-advance input boundary (R3-F1, R4-B1, R4-F1): a prompt that replaces another is a fresh mount (keyed per entry, so no
  // state or handler of the previous one survives) and, for QUEUE_ADVANCE_SETTLE_MS, shows both buttons aria-disabled (focusable, so Radix
  // still lands focus on Cancel inside the modal) and ignores Escape / outside click (`settling`; onConfirm and dismiss refuse too).
  // Input aimed at the previous prompt (a held Enter, a second click) therefore lands on an inert control, not on this prompt. Once the window has passed the buttons work as on a first open.
  const dialog = prompt?.licence ? (
    <LicenceReasonDialog
      key={prompt.id}
      open
      onOpenChange={(o) => { if (!o) dismiss(prompt) }}
      message={prompt.message}
      pending={pending}
      onConfirm={(reason) => { void runChoice((entry) => entry.licence?.run(reason), prompt.licence?.reassign === true) }}
      queued={queue.length}
      settling={settling}
    />
  ) : prompt?.movedOn ? (
    <GuardMovedOnDialog
      key={prompt.id}
      open
      onOpenChange={(o) => { if (!o) dismiss(prompt) }}
      message={prompt.message}
      canCancelRecordOnly={prompt.movedOn.canConfirm}
      toStatus={prompt.movedOn.toStatus}
      pending={pending}
      onConfirm={() => { void onConfirm() }}
      queued={queue.length}
      settling={settling}
    />
  ) : (
    <StoreClosedRevertDialog
      key={prompt?.id ?? 'closed'}
      open={prompt !== null}
      onOpenChange={(o) => { if (!o && prompt) dismiss(prompt) }}
      message={prompt?.message ?? ''}
      pending={pending}
      onConfirm={() => { void onConfirm() }}
      onReassign={onReassign}
      queued={queue.length}
      settling={settling}
    />
  )

  return { intercept, refresh, dialog }
}
