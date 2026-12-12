'use client'
import { useCallback, useEffect, useRef, useState } from 'react'
import { useSafeRefresh } from '@/lib/ui/safe-refresh'
import FileForGuardModal from '@/components/deployment/FileForGuardModal'
import ConfirmActionDialog from '@/components/ConfirmActionDialog'
import QuickFileGuardPicker from './QuickFileGuardPicker'
import QuickFileKindToggle from './QuickFileKindToggle'
import MovementPanel from './MovementPanel'
import RequestPanel from './RequestPanel'
import Doc201FilingCallout from './Doc201FilingCallout'
import { defaultMovementType } from '@/lib/quick-file/default-type'
import { DraftPauseContext } from '@/lib/forms/draft-pause-context'
import type { ModalGuard } from '@/lib/movements/modal-guard'
import type { QuickFileKind, QuickFileRequestInput } from './types'

export default function QuickFileModal({
  req: liveReq, userId, signedOut, onClose,
}: { req: QuickFileRequestInput | null; userId?: string; signedOut?: boolean; onClose: () => void }) {
  const safeRefresh = useSafeRefresh()
  const [guard, setGuard] = useState<ModalGuard | null>(null)
  const [pickedKind, setKind] = useState<QuickFileKind>('movement')
  // The id the mounted panel was opened under, latched at mount and never replaced while that panel stays mounted: it keys
  // the drafts the panel restores and writes, and its uploads are checked against the real token, so they refuse on their
  // own once the account behind the id is gone (sign-out) or replaced (another account signed in on this tab). The latch is
  // dropped whenever no panel is mounted (modal closed, or back at the guard picker), so the next panel takes the current
  // account's id. While the provider's id differs from the latch (signed out, or a different account) nothing may mount a
  // DIFFERENT form (kind toggle, type selectors; formSwitchLocked), so no new form ever opens under the old account's id.
  // While ANOTHER account is signed in (differentAccount) the kept panel also cannot send (submitLocked) and does not autosave
  // (DraftPauseContext): its entries would otherwise be filed by the new account, and text typed now would land in the first
  // account's draft. After a plain sign-out (no account) Submit and autosave stay available: the notice says to sign in again.
  const [knownUserId, setKnownUserId] = useState<string | undefined>(undefined)
  useEffect(() => {
    if (!liveReq || !guard) setKnownUserId(undefined)
    else if (userId) setKnownUserId((latched) => latched ?? userId)
  }, [liveReq, guard, userId])
  const panelUserId = knownUserId ?? userId
  const differentAccount = !!userId && !!knownUserId && userId !== knownUserId
  const formSwitchLocked = (!userId && !!signedOut && !!knownUserId) || differentAccount
  // The discard prompt's stored continuation reads the CURRENT lock through this ref, never the value its closure captured
  // when it was armed. Declared before the effects that read it.
  const formSwitchLockedRef = useRef(formSwitchLocked)
  useEffect(() => { formSwitchLockedRef.current = formSwitchLocked })

  // The request the mounted form was accepted under: the latest one APPLIED to it (set by the sync effect below). A request
  // that arrives while the lock is on is held back (heldReq) instead of applied, and the WHOLE modal keeps rendering from the
  // accepted request, whatever the held one carries (kind, lockKind, audience, detachments, callbacks, guard). It keeps
  // doing so after the lock lifts, until the held request is applied (clean form, or the user confirms the discard prompt)
  // or dropped (Cancel). A request that arrives while the lock is off is applied at once, as before.
  const acceptedReqRef = useRef<QuickFileRequestInput | null>(null)
  const [heldReq, setHeldReq] = useState<QuickFileRequestInput | null>(null)
  // A close from outside (liveReq null) always goes through.
  const req = liveReq && acceptedReqRef.current && (formSwitchLocked || liveReq === heldReq) ? acceptedReqRef.current : liveReq
  // A locked request is pinned to its own kind; the toggle is hidden and requestKind refuses a switch.
  const locked = !!req?.lockKind
  const kind: QuickFileKind = locked && req ? req.kind : pickedKind

  // Has the user typed into the active form since it mounted? Tracked via a
  // capture-phase change/input listener on the panel wrapper (below) so it's
  // form-agnostic — no per-form wiring across the ~12 typed forms. Used to warn
  // before the Movement⇄Request toggle throws away in-progress entries.
  const dirtyRef = useRef(false)
  const markDirty = () => { dirtyRef.current = true }

  // A new guard means a fresh form — clear any stale dirty flag (e.g. after
  // "Change guard" drops back to the picker and a different guard is chosen).
  useEffect(() => { dirtyRef.current = false }, [guard])

  // The discard prompt. The question + continuation live in their own state and
  // `discardOpen` drives the dialog separately, so closing never blanks the title
  // while Radix keeps the content mounted for its close animation; the next
  // prompt just overwrites them.
  const [discardOpen, setDiscardOpen] = useState(false)
  const [discard, setDiscard] = useState<{ question: string; proceed: () => void } | null>(null)

  // A surface closing the modal from outside (req → null) must not leave the
  // prompt armed for the next time it opens.
  useEffect(() => { if (!liveReq) setDiscardOpen(false) }, [liveReq])

  // Runs `proceed` — an action that throws away the current form — immediately
  // when clean, or after the user confirms in the dialog when dirty. Shared by
  // every "you'll lose your entries" exit: the Movement⇄Request toggle, "Change
  // guard", and closing (Cancel / Esc / backdrop). Each `proceed` resets the
  // dirty flag itself where the old code did; Cancel leaves it untouched.
  const guarded = useCallback((question: string, proceed: () => void) => {
    if (!dirtyRef.current) { proceed(); return }
    setDiscard({ question, proceed })
    setDiscardOpen(true)
  }, [])

  // Sync on (re)open. Reset dirty so a freshly-opened form never false-warns. A request that arrives while the form is locked
  // is not applied then (the kept form is never swapped for another guard/kind): it is held (heldReq). When the lock lifts
  // with the form still open (the same account signed in again), the held request is NOT applied silently: it goes through
  // the discard prompt, so a clean form takes it at once and a dirty one is replaced only if the user confirms. Cancel keeps
  // the current form and accepted request and drops the held request (marked synced, so it is not offered again). If the
  // form is closed meanwhile, the close drops the held request and the next open() brings its own.
  const syncedReqRef = useRef<QuickFileRequestInput | null>(null)
  useEffect(() => {
    if (!liveReq) {
      syncedReqRef.current = null
      acceptedReqRef.current = null
      setHeldReq(null)
      return
    }
    if (syncedReqRef.current === liveReq) return
    if (formSwitchLocked && acceptedReqRef.current) { setHeldReq(liveReq); return }
    const apply = () => {
      syncedReqRef.current = liveReq
      acceptedReqRef.current = liveReq
      setHeldReq(null)
      setGuard(liveReq.guard ?? null)
      setKind(liveReq.kind)
      dirtyRef.current = false
    }
    if (heldReq !== liveReq) { apply(); return }
    syncedReqRef.current = liveReq // offered once; a rerender never re-asks
    guarded('Discard your entries and open the new request?', () => {
      if (formSwitchLockedRef.current) { // locked again while the prompt was open: offer it again at the next lift
        if (syncedReqRef.current === liveReq) syncedReqRef.current = null
        return
      }
      if (syncedReqRef.current !== liveReq) return // a newer request was handled meanwhile
      apply()
    })
  }, [liveReq, formSwitchLocked, heldReq, guarded])

  // Toggle handler that guards against silently discarding in-progress entries.
  // No-op when the kind is unchanged; only prompts when the form is dirty.
  const requestKind = (next: QuickFileKind) => {
    if (locked || formSwitchLocked || next === kind) return
    guarded(`Discard your entries and switch to the ${next === 'request' ? 'Request' : 'Movement'} form?`, () => {
      if (formSwitchLockedRef.current) return // a sign-out was confirmed while this prompt was open
      dirtyRef.current = false
      setKind(next)
    })
  }

  if (!req) return null

  const audience = req.audience
  const viewerIsAdmin = audience === 'admin'
  const detachments = req.detachments
    ?? (guard?.detachment_id ? [{ id: guard.detachment_id, name: req.detachment?.label ?? '' }] : [])

  const handleSubmitted = (r: { ok: boolean; id?: string }) => {
    // The entries were just filed — not lost — so the close that follows a
    // successful submit must never trigger the discard prompt.
    dirtyRef.current = false
    req.onSubmitted?.(r)
    // The panel closes right after this call: a refresh still in flight when this modal unmounts is handed to the settler, so it is not lost.
    void safeRefresh()
  }

  // Close (Cancel / Esc / backdrop) guarded against discarding in-progress
  // entries. Panels route every close path through their `onClose` prop, so
  // wrapping it here covers them all uniformly.
  const guardedClose = () => guarded('Discard your entries and close?', () => onClose())

  // Rendered as a SIBLING of the panels (never inside one): every panel backdrop
  // closes only when e.target === e.currentTarget, and the panels' document Escape
  // listeners yield to an open Radix dialog, so Escape / Cancel / Tab in this
  // dialog touch only the dialog and the typed entries behind it survive.
  const discardDialog = (
    <ConfirmActionDialog
      open={discardOpen}
      onOpenChange={setDiscardOpen}
      title={discard?.question ?? ''}
      description="Your entries on this form will be lost."
      confirmLabel="Discard"
      onConfirm={() => {
        const p = discard
        setDiscardOpen(false)
        p?.proceed()
      }}
    />
  )

  // No guard yet → picker in the shared shell, with the toggle so the user can
  // pre-pick movement/request (status set follows `kind`).
  if (!guard) {
    return (
      <>
        <FileForGuardModal
          open
          onClose={onClose}
          title={kind === 'request' ? 'File a guard request' : 'File for guard'}
          subtitle={req.detachment ? req.detachment.label : 'Pick the guard, then the type.'}
        >
          <div className="px-5 py-4 space-y-1">
            {!locked && <QuickFileKindToggle kind={kind} onChange={setKind} />}
            <QuickFileGuardPicker scope={req.scope} kind={kind} audience={audience} onPick={setGuard} />
          </div>
        </FileForGuardModal>
        {discardDialog}
      </>
    )
  }

  // The panels' attachment uploads are checked against the signed-in account, so a panel is only mounted while an id is
  // known (the provider reads it from the session cookie first, then confirms with getUser()). A panel that is already
  // mounted when the id is cleared by a sign-out stays mounted (see knownUserId); every other case without an id, including
  // a new panel opened after the sign-out, lands here.
  if (!panelUserId) {
    return (
      <>
        <FileForGuardModal open onClose={onClose} title={kind === 'request' ? 'File a guard request' : 'File for guard'} subtitle={guard.full_name}>
          {signedOut
            ? <p role="status" className="px-5 py-6 text-sm text-gray-600">You are signed out. Sign in again, then reopen this form.</p>
            : <p role="status" className="px-5 py-6 text-sm text-gray-600">Confirming your sign-in… If this stays, reload the page.</p>}
        </FileForGuardModal>
        {discardDialog}
      </>
    )
  }

  const toggle = locked ? null : <QuickFileKindToggle kind={kind} onChange={requestKind} locked={formSwitchLocked} controlsPanel />
  // Allow re-picking only when the surface didn't hand us a fixed guard. Guard
  // the drop-back-to-picker against discarding in-progress entries too.
  const onChangeGuard = req.guard ? undefined : () => guarded('Discard your entries and change guard?', () => {
    dirtyRef.current = false
    setGuard(null)
  })

  // Built once here (not inside each panel) so both the movement and request
  // panels share the exact same lookup/instance for a given guard — mounted
  // unconditionally, it's safe: Doc201FilingCallout renders null while
  // loading, on any failure, and for a clean guard, so it never needs to be
  // wrapped in extra conditional logic here.
  const banner = (
    <Doc201FilingCallout
      guardId={guard.id}
      detachmentId={guard.detachment_id || null}
      viewerIsAdmin={viewerIsAdmin}
    />
  )

  // A panel kept open through a confirmed sign-out (or another account signing in) still holds the typed entries, and says what
  // it can still do (non-blocking, rides in the panel's banner slot). Signed out: Submit stays available, so they can sign in
  // again in another tab and then submit. Another account: nothing can be sent (Submit is locked, submitLocked) and what is
  // typed is no longer saved (draft autosave is paused, DraftPauseContext); the first account's saved draft is kept.
  const bannerWithNotice = formSwitchLocked ? (
    <>
      <p role="status" className="mx-5 mt-3 rounded-md border border-amber-300 bg-amber-50 px-3 py-2 text-sm text-amber-900">
        {differentAccount
          ? 'This phone is now signed in to a different account, so this form can’t be sent and what you type here isn’t saved. Sign back in to the first account to send it, or close this form to start again as the new account.'
          : 'You are signed out. Sign in again in another tab, then submit.'}
      </p>
      {banner}
    </>
  ) : banner

  const panel = kind === 'movement' ? (
    <MovementPanel
      guard={guard}
      audience={audience}
      viewerIsAdmin={viewerIsAdmin}
      detachments={detachments}
      initialType={defaultMovementType(req.prefillType, audience)}
      initial={req.prefillInitial}
      userId={panelUserId}
      onChangeGuard={onChangeGuard}
      onClose={guardedClose}
      onSubmitted={handleSubmitted}
      toggle={toggle}
      banner={bannerWithNotice}
      formSwitchLocked={formSwitchLocked}
      submitLocked={differentAccount}
    />
  ) : (
    <RequestPanel
      guard={guard}
      userId={panelUserId}
      detachmentLabel={req.detachment?.label}
      initialType={req.prefillRequestType}
      onChangeGuard={onChangeGuard}
      onClose={guardedClose}
      onSubmitted={handleSubmitted}
      toggle={toggle}
      banner={bannerWithNotice}
      formSwitchLocked={formSwitchLocked}
      submitLocked={differentAccount}
    />
  )

  // `display:contents` wrapper carries a capture-phase listener that flags the
  // form dirty on the first real edit (typing, dates, notes, photos — any
  // native change/input bubbling up). Generates no box, so the panels' own
  // fixed overlays are unaffected.
  return (
    <>
      <div className="contents" onChangeCapture={markDirty} onInputCapture={markDirty}>
        <DraftPauseContext.Provider value={differentAccount}>{panel}</DraftPauseContext.Provider>
      </div>
      {discardDialog}
    </>
  )
}
