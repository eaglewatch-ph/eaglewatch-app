'use client'

// components/quick-file/MovementPanel.tsx
//
// Renders the movement form body once a guard is already selected.
// The guard picker is owned by QuickFileModal — this panel always receives a
// confirmed guard and routes submit by audience (admin vs supervisor).
//
// Three form branches are carried verbatim from NewMovementModal.tsx:
//   1. Typed-registry form   — per-type rich form (most movements)
//   2. Legacy AO body         — Assignment-Order family (admin-only)
//   3. Generic body           — effective date / expected return / notes / photos

import { useEffect, useRef, useState, useTransition } from 'react'
import { noteServerReached, useSafeRefresh, UNSAVED_EDITS_TOAST_TEXT } from '@/lib/ui/safe-refresh'
import { actionFailureText } from '@/lib/ui/failure-text'
import { isSignedOutRejection } from '@/lib/auth/signed-out'
import { toast } from 'sonner'
import { adminSubmitMovement, createAOLikeMovement } from '@/app/dashboard/admin/deployment/guard-movement/actions'
import { submitGuardMovement } from '@/app/dashboard/supervisors-portal/roster/movement-actions'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { MovementSwatch } from '@/lib/movement-swatch'
import { createClient } from '@/lib/supabase/client'
import EagerUploader from '@/components/reports/EagerUploader'
import { MOVEMENT_FORM_REGISTRY } from '@/lib/movements/form-registry'
import DuplicateMovementWarning from '@/lib/movements/DuplicateMovementWarning'
import TrainingEligibilityWarning from '@/components/training/TrainingEligibilityWarning'
import DetachmentPicker from '@/components/pickers/DetachmentPicker'
import FileForGuardModal from '@/components/deployment/FileForGuardModal'
import { ChangeGuardContext } from '@/app/dashboard/admin/deployment/guard-movement/forms/shared/change-guard-context'
import { GuardHeaderContext } from '@/app/dashboard/admin/deployment/guard-movement/forms/shared/guard-header-context'
import { QuickFileToggleContext } from '@/app/dashboard/admin/deployment/guard-movement/forms/shared/quick-file-toggle-context'
import { MOVEMENT_LABEL, EXIT_SUB_REASON_FILING_TYPES } from '@/lib/movements/labels'
import ExitSubReasonSelect from '@/components/movements/ExitSubReasonSelect'
import { LicenceReasonDialog } from '@/components/movements/LicenceReasonDialog'
import { licenceBlockMessage, type LicenceBlockedState } from '@/lib/movements/licence-gate'
import { availableMovementTypes } from '@/lib/quick-file/available-types'
import { EMPLOYEE_ACTIVE_WORKFORCE_STATUSES } from '@/lib/employee-statuses'
import { QUICK_FILE_PANEL_ID, QUICK_FILE_TAB_ID } from './QuickFileKindToggle'
import type { ModalGuard } from '@/lib/movements/modal-guard'
import { cn } from '@/lib/utils'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'
import { useToday } from '@/lib/datetime/today-context'
import { TAP_MD, TAP_ALWAYS, TAP_SELECT_ALWAYS } from '@/lib/ui/tap-target'

type SicOption = { id: string; full_name: string; position: string }

export type MovementPanelProps = {
  guard: ModalGuard
  audience: 'admin' | 'supervisor'
  /** True when the filer is actually an admin (RBAC), even in supervisor portal */
  viewerIsAdmin: boolean
  detachments: { id: string; name: string }[]
  /** from defaultMovementType(prefillType) */
  initialType: string
  /** Additional prefill values for the typed form (e.g. borrowed-to
   *  detachment + date range for an on_duty_borrowed deep-link). Passed
   *  straight through as `MovementFormProps.initial` — create-mode only,
   *  no `editingId` accompanies it. */
  initial?: Record<string, unknown> | null
  userId: string
  /** Back to picker — QuickFileModal sets selectedGuard=null. Omitted when the
   *  surface handed a fixed guard (no "Change guard" affordance then). */
  onChangeGuard?: () => void
  onClose: () => void
  onSubmitted: (r: { ok: boolean; id?: string }) => void
  /** <QuickFileKindToggle/> rendered at top of body */
  toggle: React.ReactNode
  /** The 201 lapsed-file callout (<Doc201FilingCallout/>), built once by
   *  QuickFileModal. Threaded the same way as `toggle`: passed directly to
   *  the generic/AO branch below, and via QuickFileToggleContext to the
   *  typed-form branch (FormShell doesn't accept it as a prop — it reads
   *  the shared context, same as it does for `toggle`). */
  banner?: React.ReactNode
  /** The panel is kept open through a confirmed sign-out: every control that would mount a different form is disabled and
   *  the type setter ignores a switch (a new form would key its drafts on the old account's id). */
  formSwitchLocked?: boolean
  /** Another account is signed in on this phone: nothing may be sent from this panel. Every submit button is disabled and
   *  every submit path (typed form, AO-like, generic) refuses. Not set for a plain sign-out. */
  submitLocked?: boolean
}

// Shown when a filing action REJECTS (network drop / deploy) — the write may already have
// landed, so the panel also repaints (see the catch blocks below).
const FILING_REJECTED_MESSAGE = 'Filing failed — check your connection and try again.'

// A submit reached the panel while another account is signed in on this phone (the buttons are disabled, so this is only a
// backstop for a submit invoked some other way): nothing is sent.
const SUBMIT_LOCKED_MESSAGE = 'This phone is signed in to a different account, so this form can’t be sent.'

// The expired-licence duty block (plan 2026-11-17-licence-duty-block): what an admin filing reply may carry besides ok / error.
type LicenceReply = {
  ok: boolean
  error?: string
  licenceBlocked?: { state: LicenceBlockedState; date: string | null; canOverride: boolean }
  licenceWarning?: { state: LicenceBlockedState; date: string | null }
  licenceHeld?: { state: LicenceBlockedState; date: string | null }
}

// Report mode (O4): the filing went through, so the warning is a toast beside the success one, never a box.
// Enforce mode, supervisor filing (design 3b): the filing was held for an admin's review, never refused.
function announceLicenceWarning(res: LicenceReply) {
  if (!res.ok) return
  if (res.licenceHeld) {
    toast.warning(`${licenceBlockMessage(res.licenceHeld.state, res.licenceHeld.date)} — sent to an admin for review.`, { duration: 8000 })
    return
  }
  if (!res.licenceWarning) return
  toast.warning(`${licenceBlockMessage(res.licenceWarning.state, res.licenceWarning.date)} — filed anyway (report mode).`, { duration: 8000 })
}

// The AO family — admin-only; reuses the printable AO-style form.
const AO_LIKE_TYPES = new Set(['assignment_order', 'for_interview', 'for_ojt'])

// Admin keeps its existing printable AO flow (sounded-off, SIC, control
// number generation) — let those types fall through to the legacy branch
// even though the registry has entries for them.
const ADMIN_USES_LEGACY_AO = AO_LIKE_TYPES

export default function MovementPanel({
  guard,
  audience,
  viewerIsAdmin,
  detachments,
  initialType,
  initial,
  userId,
  onChangeGuard,
  onClose,
  onSubmitted,
  toggle,
  banner,
  formSwitchLocked = false,
  submitLocked = false,
}: MovementPanelProps) {
  const [pending, startTransition] = useTransition()
  const [error, setError] = useState<string | null>(null)
  const safeRefresh = useSafeRefresh()

  // The licence reason box (a Deployment editor's answer to an expired-licence refusal). A submit path awaits askLicenceReason(); the
  // promise settles with the trimmed reason (Confirm) or null (Cancel / Escape), so a typed form's own post-success steps (draft clear,
  // staged updates) still run on the retried result, exactly as on a first-try success.
  const [licenceAsk, setLicenceAsk] = useState<{ message: string; settle: (reason: string | null) => void } | null>(null)
  const askLicenceReason = (message: string) => new Promise<string | null>((resolve) => setLicenceAsk({ message, settle: resolve }))
  const closeLicenceAsk = (reason: string | null) => { licenceAsk?.settle(reason); setLicenceAsk(null) }
  // A licence refusal the filer may override: ask for the reason, then re-submit a copy of the SAME form data with it (never without the
  // box's Confirm). Anything else, a refusal nobody may override included, comes back untouched and is shown as an error as before.
  // Only the admin action forwards the key, so a supervisor-portal filing never opens the box.
  async function retryAfterLicenceBox<R extends LicenceReply>(res: R, fd: FormData, call: (fd: FormData) => Promise<R>): Promise<R> {
    if (audience !== 'admin' || res.ok || !res.licenceBlocked?.canOverride) return res
    const reason = await askLicenceReason(res.error ?? '')
    if (reason === null) return res
    if (submitLockedRef.current) return { ...res, error: SUBMIT_LOCKED_MESSAGE } // another account signed in while the box was open
    const again = new FormData()
    for (const [k, v] of fd.entries()) again.append(k, v)
    again.set('licenceOverrideReason', reason)
    return call(again)
  }
  const licenceDialog = licenceAsk ? (
    <LicenceReasonDialog
      open
      onOpenChange={(o) => { if (!o) closeLicenceAsk(null) }}
      message={licenceAsk.message}
      onConfirm={(reason) => closeLicenceAsk(reason)}
    />
  ) : null

  // Server-computed PHT day — a render-time clock read here seeded the date
  // fields below off the UTC day (a day behind before 08:00 PHT) and could
  // disagree between SSR and hydration.
  const today = useToday()

  const [movementType, setMovementType] = useState(initialType || 'on_sick_leave')
  // Read through a ref: an open Select list or a stored callback must see the lock as it is NOW, not as it was when armed.
  const formSwitchLockedRef = useRef(formSwitchLocked)
  useEffect(() => { formSwitchLockedRef.current = formSwitchLocked })
  const setType = (t: string) => { if (!formSwitchLockedRef.current) setMovementType(t) }
  // Same, for the submit lock: a stored callback (a submit the form captured before the lock) must see it as it is NOW.
  const submitLockedRef = useRef(submitLocked)
  useEffect(() => { submitLockedRef.current = submitLocked })
  const [detachmentId, setDetId]    = useState(guard.detachment_id ?? '')
  const [effectiveDate, setEffDate] = useState(today)
  const [expectedReturn, setExpRet] = useState('')
  const [notes, setNotes]           = useState('')
  const [exitSubReason, setExitSubReason] = useState('')
  const [desirable, setDesirable] = useState(false)
  const [mayReapply, setMayReapply] = useState(false)
  const [photoState, setPhotoState] = useState<{ pending: boolean; hasError: boolean; urls: string[] }>({ pending: false, hasError: false, urls: [] })

  // Assignment Order-only fields
  const [reportTime, setReportTime]           = useState('06:00')
  const [shift, setShift]                     = useState<'DS' | 'NS'>('DS')
  const [soundedOff, setSoundedOff]           = useState(false)
  const [soundedOffDate, setSoundedOffDate]   = useState(today)
  const [soundedOffTime, setSoundedOffTime]   = useState('06:00')
  const [sicId, setSicId]                     = useState('')

  // SIC dropdown source — loaded on open
  const [sicOptions, setSicOptions] = useState<SicOption[]>([])

  const isAOLike = AO_LIKE_TYPES.has(movementType)
  const aoLikeTitle =
    movementType === 'for_interview' ? 'Add Interview Order' :
    movementType === 'for_ojt'        ? 'Add OJT Order' :
                                        'Add Assignment Order'

  // Fetch SIC employee list the first time an AO-like type is selected (cache across opens)
  useEffect(() => {
    if (!isAOLike || sicOptions.length > 0) return
    let cancelled = false
    const supabase = createClient()
    ;(supabase as any)
      .from('employees')
      .select('id, full_name, position')
      // SIC must be a current employee — exclude the terminal/inactive statuses
      // (CLAUDE.md invariant #9: operational dropdowns hide inactive entries).
      .in('status', [...EMPLOYEE_ACTIVE_WORKFORCE_STATUSES])
      .order('full_name')
      .then(({ data }: { data: any }) => {
        if (cancelled) return
        setSicOptions(((data ?? []) as any[]).map((e: any) => ({
          id: e.id, full_name: e.full_name ?? '(unnamed)', position: e.position ?? '',
        })))
      })
    return () => { cancelled = true }
  }, [isAOLike, sicOptions.length])

  // Available movement types filtered by audience
  const availableTypes = availableMovementTypes(audience)

  // If the selected movement type has a registered per-type form and isn't in
  // the legacy AO branch, render the typed form instead of the generic body.
  const TypedForm = MOVEMENT_FORM_REGISTRY[movementType]
  if (TypedForm && !ADMIN_USES_LEGACY_AO.has(movementType)) {
    return (
      // Providing the contexts lets FormShell render the guard avatar + a
      // "Change" link on the header — dropping back to the picker — and the
      // Movement⇄Request tablist at the top of the body (so it's present on
      // typed forms too, matching the generic / AO / request branches).
      <>
      <QuickFileToggleContext.Provider
        value={{
          node: toggle,
          panelProps: {
            id: QUICK_FILE_PANEL_ID,
            ...(toggle ? { role: 'tabpanel' as const, 'aria-labelledby': QUICK_FILE_TAB_ID.movement } : {}),
          },
          doc201Banner: banner,
          formSwitchLocked,
          submitLocked,
        }}
      >
      <ChangeGuardContext.Provider value={onChangeGuard ?? null}>
        <GuardHeaderContext.Provider value={{ id: guard.id, photoUrl: guard.photo_url }}>
          <TypedForm
            guard={guard}
            detachments={detachments}
            audience={audience}
            viewerIsAdmin={viewerIsAdmin}
            userId={userId}
            initial={initial}
            onClose={onClose}
            onSubmit={async (fd) => {
              if (submitLockedRef.current) return { ok: false, error: SUBMIT_LOCKED_MESSAGE }
              // The try wraps ONLY the action await — a throw in the success handlers
              // below (toast / onSubmitted / onClose) is not a failed filing and must not
              // read "Filing failed" or refresh again.
              let res: Awaited<ReturnType<typeof adminSubmitMovement>>
              try {
                res = audience === 'admin'
                  ? await adminSubmitMovement(fd)
                  : await submitGuardMovement(fd)
                res = await retryAfterLicenceBox(res as LicenceReply, fd, (f) => adminSubmitMovement(f) as Promise<LicenceReply>) as typeof res
              } catch (e) {
                addBreadcrumbLazy('action.rejected', 'quick-file:typed')
                // The action rejected (network/deploy) — the filing may already have landed, and
                // onSubmitted (QuickFileModal's repaint owner) never ran. Repaint once here and
                // hand the form an error result for its own error slot; stay open, no success.
                // Awaited: the form's own submit lock holds until the refresh is decided; the typed entries stay on screen.
                if (!isSignedOutRejection(e)) await safeRefresh({ message: UNSAVED_EDITS_TOAST_TEXT })
                return { ok: false, error: actionFailureText(e, FILING_REJECTED_MESSAGE) }
              }
              // The server answered: an ok repaints through onSubmitted (QuickFileModal); a returned error wrote nothing, so only a refresh an earlier rejected filing owed runs.
              const owed = noteServerReached()
              if (res.ok) {
                toast.success('Guard movement filed.')
                announceLicenceWarning(res as LicenceReply)
                onSubmitted({ ok: true, id: (res as any).id })
                onClose()
              } else if (owed) {
                await safeRefresh({ message: UNSAVED_EDITS_TOAST_TEXT })
              }
              return res
            }}
            availableTypes={availableTypes}
            onTypeChange={(t) => setType(t)}
          />
        </GuardHeaderContext.Provider>
      </ChangeGuardContext.Provider>
      </QuickFileToggleContext.Provider>
      {licenceDialog}
      </>
    )
  }

  // ── Legacy AO submit (admin-only; AO family unreachable for supervisors) ──

  function submitAOLike(andPrint: boolean) {
    if (submitLockedRef.current) { setError(SUBMIT_LOCKED_MESSAGE); return }
    if (!detachmentId)   { setError('Detachment is required'); return }
    if (!effectiveDate)  { setError('Report date is required'); return }
    if (!reportTime)     { setError('Report time is required'); return }
    if (soundedOff && (!soundedOffDate || !soundedOffTime)) {
      setError('Sounded-off date and time are required when the checkbox is on')
      return
    }
    const fd = new FormData()
    fd.set('guardId',         guard.id)
    fd.set('detachmentId',    detachmentId)
    fd.set('movementType',    movementType)
    fd.set('reportDate',      effectiveDate)
    fd.set('reportTime',      reportTime)
    fd.set('shift',           shift)
    fd.set('soundedOff',      soundedOff ? '1' : '0')
    if (soundedOff) {
      fd.set('soundedOffAt', `${soundedOffDate}T${soundedOffTime}:00`)
    }
    if (sicId) fd.set('sicId', sicId)
    fd.set('remarks',         notes)
    startTransition(async () => {
      // AO family is admin-only; guard defensively anyway
      if (audience !== 'admin') { setError('AO filing is admin-only'); return }
      // try wraps ONLY the action await (see the typed onSubmit above).
      let res: Awaited<ReturnType<typeof createAOLikeMovement>>
      try {
        res = await createAOLikeMovement(fd)
        res = await retryAfterLicenceBox(res as LicenceReply, fd, (f) => createAOLikeMovement(f) as Promise<LicenceReply>) as typeof res
      } catch (e) {
        addBreadcrumbLazy('action.rejected', 'quick-file:ao-like')
        // Rejected (network/deploy) after a possible write: onSubmitted never ran, so repaint
        // once here; stay open, no success. The transition ends normally, re-enabling the buttons.
        setError(actionFailureText(e, FILING_REJECTED_MESSAGE))
        if (!isSignedOutRejection(e)) await safeRefresh({ message: UNSAVED_EDITS_TOAST_TEXT }) // inside the transition: the buttons stay locked until it is decided
        return
      }
      // The server answered: an ok repaints through onSubmitted (QuickFileModal); a returned error wrote nothing, so only a refresh an earlier rejected filing owed runs.
      const owed = noteServerReached()
      if (!res.ok) { setError(res.error ?? 'Failed'); if (owed) await safeRefresh({ message: UNSAVED_EDITS_TOAST_TEXT }); return }
      toast.success('Guard movement filed.')
      announceLicenceWarning(res as LicenceReply)
      onSubmitted({ ok: true, id: res.id })
      onClose()
      if (andPrint && res.id) {
        window.open(`/dashboard/admin/deployment/guard-movement/${res.id}/print`, '_blank')
      }
    })
  }

  // ── Generic submit (non-AO, no typed form registered) ──

  function submitGeneric() {
    if (submitLockedRef.current) { setError(SUBMIT_LOCKED_MESSAGE); return }
    setError(null)
    const fd = new FormData()
    fd.set('guardId',        guard.id)
    fd.set('detachmentId',   detachmentId)
    fd.set('movementType',   movementType)
    fd.set('effectiveDate',  effectiveDate)
    fd.set('expectedReturn', expectedReturn)
    fd.set('notes',          notes)
    // Only send for types whose filing form shows the select — a stale value
    // left from a previous type pick must not ride along on, say, a leave.
    if (EXIT_SUB_REASON_FILING_TYPES.has(movementType) && exitSubReason) {
      fd.set('exitSubReason', exitSubReason)
    }
    // Desirable? — resignations only, always sent (unticked = undesirable;
    // the server coerces to a real boolean so the answer is never NULL).
    if (movementType === 'resigned') {
      fd.set('desirable', desirable ? 'true' : 'false')
    }
    // May re-apply? — dismissals only, same always-sent coercion rule
    // (unticked = blacklisted).
    if (movementType === 'dismissed') {
      fd.set('mayReapply', mayReapply ? 'true' : 'false')
    }
    if (photoState.pending)  { setError('Photos are still uploading — wait a moment.'); return }
    if (photoState.hasError) { setError('A photo failed to upload — retry or remove it.'); return }
    if (photoState.urls.length) fd.set('photo_urls', JSON.stringify(photoState.urls))
    startTransition(async () => {
      // try wraps ONLY the action await (see the typed onSubmit above).
      let res: Awaited<ReturnType<typeof adminSubmitMovement>>
      try {
        res = audience === 'admin'
          ? await adminSubmitMovement(fd)
          : await submitGuardMovement(fd)
        res = await retryAfterLicenceBox(res as LicenceReply, fd, (f) => adminSubmitMovement(f) as Promise<LicenceReply>) as typeof res
      } catch (e) {
        addBreadcrumbLazy('action.rejected', 'quick-file:generic')
        // Rejected (network/deploy) after a possible write: onSubmitted never ran, so repaint
        // once here; stay open, no success. The transition ends normally, re-enabling Submit.
        setError(actionFailureText(e, FILING_REJECTED_MESSAGE))
        if (!isSignedOutRejection(e)) await safeRefresh({ message: UNSAVED_EDITS_TOAST_TEXT }) // inside the transition: Submit stays locked until it is decided
        return
      }
      // The server answered: an ok repaints through onSubmitted (QuickFileModal); a returned error wrote nothing, so only a refresh an earlier rejected filing owed runs.
      const owed = noteServerReached()
      if (!res.ok) { setError(res.error ?? 'Failed'); if (owed) await safeRefresh({ message: UNSAVED_EDITS_TOAST_TEXT }); return }
      toast.success('Guard movement filed.')
      announceLicenceWarning(res as LicenceReply)
      onSubmitted({ ok: true, id: (res as any).id })
      onClose()
    })
  }

  function submit() {
    if (submitLockedRef.current) { setError(SUBMIT_LOCKED_MESSAGE); return }
    setError(null)
    if (isAOLike) submitAOLike(true)
    else          submitGeneric()
  }

  function submitSaveOnly() {
    if (submitLockedRef.current) { setError(SUBMIT_LOCKED_MESSAGE); return }
    setError(null)
    submitAOLike(false)
  }

  const canSubmit = isAOLike
    ? Boolean(guard.id && detachmentId && effectiveDate && reportTime)
    : Boolean(guard.id && detachmentId && effectiveDate) && !photoState.pending && !photoState.hasError

  return (
    <>
    <FileForGuardModal
      open={true}
      onClose={onClose}
      title={isAOLike ? aoLikeTitle : 'Guard Movement'}
      subtitle={
        <>{guard.full_name}{(guard.guard_code || guard.guard_position) ? ` · ${[guard.guard_code, guard.guard_position].filter(Boolean).join(' · ')}` : ''}</>
      }
    >
        {/* Body — the active tabpanel for the Movement⇄Request toggle. */}
        <div
          id={QUICK_FILE_PANEL_ID}
          role={toggle ? 'tabpanel' : undefined}
          aria-labelledby={toggle ? QUICK_FILE_TAB_ID.movement : undefined}
          className="px-5 py-4 space-y-4"
        >
          {/* Kind toggle (Movement vs Request) — rendered by the orchestrator */}
          {toggle}

          {/* 201 lapsed-file callout — rendered by the orchestrator */}
          {banner}

          {/* Change guard — drop back to the picker without cancel/reopen.
              Only shown when the guard wasn't handed to us fixed. */}
          {onChangeGuard && (
            <button
              type="button"
              onClick={onChangeGuard}
              className={`text-xs font-medium text-blue-600 hover:text-blue-700 hover:underline ${TAP_ALWAYS}`}
            >
              ← Change guard
            </button>
          )}

          {/* Movement type */}
          <div>
            <label className="block text-xs font-medium text-gray-500 uppercase tracking-wide mb-1">
              Movement Type <span className="text-red-500">*</span>
            </label>
            <Select value={movementType} onValueChange={setType} disabled={formSwitchLocked}>
              <SelectTrigger className={cn(TAP_MD, 'w-full')} aria-disabled={formSwitchLocked || undefined}>
                <SelectValue>
                  <span className="flex items-center gap-2">
                    <MovementSwatch value={movementType} size="md" />
                    {MOVEMENT_LABEL[movementType] ?? movementType}
                  </span>
                </SelectValue>
              </SelectTrigger>
              <SelectContent>
                {availableTypes.map(({ value: v, label: l }) => (
                  <SelectItem key={v} value={v}>
                    <span className="flex items-center gap-2">
                      <MovementSwatch value={v} size="md" />
                      {l}
                    </span>
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>

          {/* Detachment */}
          <div>
            <label className="block text-xs font-medium text-gray-500 uppercase tracking-wide mb-1">
              Detachment {isAOLike && <span className="text-red-500">*</span>}
            </label>
            <DetachmentPicker
              name="_detachment_picker"
              defaultValue={detachmentId}
              defaultLabel={detachments.find((d) => d.id === detachmentId)?.name ?? ''}
              placeholder="Search detachment by name…"
              onChange={(d) => setDetId(d?.id ?? '')}
              recentKey="movement"
            />
          </div>

          {isAOLike ? (
            <>
              {/* Report Date + Time */}
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="block text-xs font-medium text-gray-500 uppercase tracking-wide mb-1">
                    Report Date <span className="text-red-500">*</span>
                  </label>
                  <input
                    type="date"
                    value={effectiveDate}
                    onChange={(e) => setEffDate(e.target.value)}
                    className={`w-full rounded border-gray-300 text-base md:text-sm ${TAP_ALWAYS}`}
                  />
                </div>
                <div>
                  <label className="block text-xs font-medium text-gray-500 uppercase tracking-wide mb-1">
                    Report Time <span className="text-red-500">*</span>
                  </label>
                  <input
                    type="time"
                    value={reportTime}
                    onChange={(e) => setReportTime(e.target.value)}
                    className={`w-full rounded border-gray-300 text-base md:text-sm ${TAP_ALWAYS}`}
                  />
                </div>
              </div>

              {/* Shift */}
              <div>
                <label className="block text-xs font-medium text-gray-500 uppercase tracking-wide mb-1">
                  Shift <span className="text-red-500">*</span>
                </label>
                <select
                  value={shift}
                  onChange={(e) => setShift(e.target.value as 'DS' | 'NS')}
                  className={`w-full rounded border-gray-300 text-base md:text-sm ${TAP_SELECT_ALWAYS}`}
                >
                  <option value="DS">Day Shift</option>
                  <option value="NS">Night Shift</option>
                </select>
              </div>

              {/* Sounded Off */}
              <div>
                <label className={`inline-flex items-center gap-2 text-sm text-gray-800 ${TAP_ALWAYS}`}>
                  <input
                    type="checkbox"
                    checked={soundedOff}
                    onChange={(e) => setSoundedOff(e.target.checked)}
                    // tap-ok: checkbox — the wrapping label above is the real target, sized to 44px there
                    className="h-4 w-4 rounded border-gray-300 text-blue-600"
                  />
                  Sounded Off
                </label>
                {soundedOff && (
                  <div className="grid grid-cols-2 gap-3 mt-2">
                    <div>
                      <label className="block text-xs font-medium text-gray-500 uppercase tracking-wide mb-1">
                        Sounded Off Date
                      </label>
                      <input
                        type="date"
                        value={soundedOffDate}
                        onChange={(e) => setSoundedOffDate(e.target.value)}
                        className={`w-full rounded border-gray-300 text-base md:text-sm ${TAP_ALWAYS}`}
                      />
                    </div>
                    <div>
                      <label className="block text-xs font-medium text-gray-500 uppercase tracking-wide mb-1">
                        Sounded Off Time
                      </label>
                      <input
                        type="time"
                        value={soundedOffTime}
                        onChange={(e) => setSoundedOffTime(e.target.value)}
                        className={`w-full rounded border-gray-300 text-base md:text-sm ${TAP_ALWAYS}`}
                      />
                    </div>
                  </div>
                )}
              </div>

              {/* SIC */}
              <div>
                <label className="block text-xs font-medium text-gray-500 uppercase tracking-wide mb-1">
                  SIC (Supervisor in Charge)
                </label>
                <select
                  value={sicId}
                  onChange={(e) => setSicId(e.target.value)}
                  className={`w-full rounded border-gray-300 text-base md:text-sm ${TAP_SELECT_ALWAYS}`}
                >
                  <option value="">— none —</option>
                  {sicOptions.map((s) => (
                    <option key={s.id} value={s.id}>
                      {s.full_name}{s.position ? ` — ${s.position}` : ''}
                    </option>
                  ))}
                </select>
              </div>

              {/* Remarks */}
              <div>
                <label className="block text-xs font-medium text-gray-500 uppercase tracking-wide mb-1">Remarks</label>
                <textarea
                  rows={3}
                  value={notes}
                  onChange={(e) => setNotes(e.target.value)}
                  className={`w-full rounded border-gray-300 text-base md:text-sm resize-none ${TAP_ALWAYS}`}
                />
              </div>
            </>
          ) : (
            <>
              {/* Dates */}
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="block text-xs font-medium text-gray-500 uppercase tracking-wide mb-1">
                    Effective Date <span className="text-red-500">*</span>
                  </label>
                  <input
                    type="date"
                    value={effectiveDate}
                    onChange={(e) => setEffDate(e.target.value)}
                    className={`w-full rounded border-gray-300 text-base md:text-sm ${TAP_ALWAYS}`}
                  />
                </div>
                <div>
                  <label className="block text-xs font-medium text-gray-500 uppercase tracking-wide mb-1">Expected Return</label>
                  <input
                    type="date"
                    value={expectedReturn}
                    onChange={(e) => setExpRet(e.target.value)}
                    className={`w-full rounded border-gray-300 text-base md:text-sm ${TAP_ALWAYS}`}
                  />
                </div>
              </div>

              {/* Exit sub-reason — terminal exits only (resigned / dismissed /
                  backout). Optional; the WHY behind the exit, for the
                  Experience page's Lost-by-reason analytics. */}
              {EXIT_SUB_REASON_FILING_TYPES.has(movementType) && (
                <ExitSubReasonSelect value={exitSubReason} onChange={setExitSubReason} />
              )}

              {/* Desirable? — resignations only. Plain binary: unticked files
                  as undesirable. Feeds the Deployment Statistics split. */}
              {movementType === 'resigned' && (
                <label className={`flex items-start gap-2 text-sm text-gray-700 ${TAP_ALWAYS}`}>
                  <input
                    type="checkbox"
                    checked={desirable}
                    onChange={(e) => setDesirable(e.target.checked)}
                    // tap-ok: checkbox — the wrapping label above is the real target, sized to 44px there
                    className="mt-0.5 rounded border-gray-300"
                  />
                  <span>
                    Desirable resignation?
                    <span className="block text-xs text-gray-500">
                      Leave unticked for an undesirable exit — the answer is recorded either way.
                    </span>
                  </span>
                </label>
              )}

              {/* May re-apply? — dismissals only. Plain binary: unticked files
                  as blacklisted. Feeds the Deployment Statistics split. */}
              {movementType === 'dismissed' && (
                <label className={`flex items-start gap-2 text-sm text-gray-700 ${TAP_ALWAYS}`}>
                  <input
                    type="checkbox"
                    checked={mayReapply}
                    onChange={(e) => setMayReapply(e.target.checked)}
                    // tap-ok: checkbox — the wrapping label above is the real target, sized to 44px there
                    className="mt-0.5 rounded border-gray-300"
                  />
                  <span>
                    May re-apply?
                    <span className="block text-xs text-gray-500">
                      Leave unticked for a blacklisted dismissal — the answer is recorded either way.
                    </span>
                  </span>
                </label>
              )}

              {/* Notes */}
              <div>
                <label className="block text-xs font-medium text-gray-500 uppercase tracking-wide mb-1">Notes</label>
                <textarea
                  rows={3}
                  value={notes}
                  onChange={(e) => setNotes(e.target.value)}
                  className={`w-full rounded border-gray-300 text-base md:text-sm resize-none ${TAP_ALWAYS}`}
                />
              </div>

              {/* Photos */}
              <div>
                <EagerUploader
                  name="photo_urls" multiple
                  bucket="movement-documents"
                  folder="guard-movements/photo" userId={userId}
                  accept="image/*" capture={undefined}
                  label="Photos (optional)"
                  onStateChange={setPhotoState}
                />
              </div>
            </>
          )}

          {/* Advisory training gap — the legacy AO branch bypasses the
              registry's AssignmentOrderForm (the panel's other mount point),
              so mount it here directly. assignment_order only: interview/OJT
              orders aren't deployments and don't get the server-side stamp. */}
          {movementType === 'assignment_order' && (
            <TrainingEligibilityWarning guardId={guard.id} guardName={guard.full_name} />
          )}

          <DuplicateMovementWarning
            guardId={guard.id}
            movementType={movementType}
            effectiveDate={effectiveDate}
            detachmentId={detachmentId}
          />

          {error && <p className="text-sm text-red-600">{error}</p>}
        </div>

        {/* Footer */}
        <div className="px-5 py-4 border-t border-gray-100 flex items-center justify-between gap-3">
          <p className="text-xs text-gray-400 flex-1">
            {isAOLike
              ? `Saving will create a printable ${aoLikeTitle.replace('Add ', '')} and update the guard's status.`
              : audience === 'admin'
                ? 'Admin submissions are auto-acknowledged and update the guard’s status immediately.'
                : 'This movement will be forwarded to admin for review.'}
          </p>
          <div className="flex items-center gap-2 shrink-0">
            <button
              onClick={onClose}
              disabled={pending}
              className={`px-4 py-1.5 rounded text-sm text-gray-600 hover:bg-gray-100 disabled:opacity-50 ${TAP_ALWAYS}`}
            >
              Cancel
            </button>
            {isAOLike && (
              <button
                onClick={submitSaveOnly}
                disabled={pending || !canSubmit || submitLocked}
                aria-disabled={submitLocked || undefined}
                className={`px-4 py-1.5 rounded text-sm font-medium text-blue-700 border border-blue-200 bg-white hover:bg-blue-50 disabled:opacity-50 ${TAP_ALWAYS}`}
              >
                {pending ? 'Saving…' : 'Save'}
              </button>
            )}
            <button
              onClick={submit}
              disabled={pending || !canSubmit || submitLocked}
              aria-disabled={submitLocked || undefined}
              className={`px-4 py-1.5 rounded text-sm font-medium text-white bg-blue-600 hover:bg-blue-700 disabled:opacity-50 ${TAP_ALWAYS}`}
            >
              {pending ? 'Saving…' : (!isAOLike && photoState.pending) ? 'Finishing photo upload…' : (isAOLike ? 'Save & Print' : 'Submit')}
            </button>
          </div>
        </div>
    </FileForGuardModal>
    {licenceDialog}
    </>
  )
}
