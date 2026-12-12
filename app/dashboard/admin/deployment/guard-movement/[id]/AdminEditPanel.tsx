'use client'

import { useState, useTransition } from 'react'
import Link from 'next/link'
import { noteServerReached, useSafeRefresh, UNSAVED_EDITS_TOAST_TEXT } from '@/lib/ui/safe-refresh'
import { actionFailureText } from '@/lib/ui/failure-text'
import { isSignedOutRejection } from '@/lib/auth/signed-out'
import { updateMovementReport, updateMovementTypedFields } from '../actions'
import { MOVEMENT_LABEL, EXIT_SUB_REASON_MOVEMENT_TYPES } from '@/lib/movements/labels'
import ExitSubReasonSelect from '@/components/movements/ExitSubReasonSelect'
import { RolePill } from '@/components/movements/RolePill'
import { STATUS_LABELS } from '@/lib/employees'
import type { EmployeeStatus } from '@/types/master-lists'
import { MOVEMENT_FORM_REGISTRY } from '@/lib/movements/form-registry'
import { movementAttachmentHref } from '@/lib/movements/attachment-ref'
import DisciplineCasePill from '@/components/movements/DisciplineCasePill'
import FlagWithReasonDialog from '@/components/admin/queue-page/FlagWithReasonDialog'
import type { StatusTone } from '@/components/admin/queue-page/tokens'
import { dispatchMovementTransition } from '../transition-dispatch'
import { useStoreClosedPrompt, type RecordOnlyAnswer } from '@/components/movements/StoreClosedRevertDialog'
import { movementReassigner } from '@/lib/movements/revert-reassign-announce'
import { adminStatusSelectOptions, statusChangeReasonPolicy } from './status-select-options'
import { TAP_MD, TAP_SELECT_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'
import { useResetTimer } from '@/lib/hooks/use-reset-timer'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'
import { formatPhtDateTime } from '@/lib/datetime/pht-datetime'
import { PhtDateTime } from '@/components/datetime/PhtDateTime'
import { AUTO_FILED_RESIGNATION_ACTOR_REFUSAL, AUTO_FILED_RESIGNATION_LOCKED_REFUSAL, SYSTEM_FILED_IMPORT_RETURN_REFUSAL } from '@/lib/movements/system-filed'

type AuditTrail = {
  submittedAt: string
  submittedByName: string
  submittedByIsAdmin: boolean
  reviewedAt: string | null
  reviewedByName: string | null
  reviewedByIsAdmin: boolean
  editedAt: string | null
  editedByName: string | null
  editedByIsAdmin: boolean
}

type InitialReport = {
  movement_type: string
  detachment_id: string | null
  effective_date: string | null
  expected_return: string | null
  notes: string | null
  reviewer_notes: string | null
  review_status: string
  applied_to_status: boolean | null
  reviewed_at?: string | null
  withdrawn_at?: string | null
  withdrawn_by?: string | null
  withdrawn_reason?: string | null
  rbtd_is_discipline_case?: boolean | null
  rbtd_violation_count?: number | null
  rbtd_ias_record_id?: string | null
  rbtd_guard_explanation_url?: string | null
  rbtd_eligible_hazard_pay?: boolean | null
  rbtd_atd_attachment_url?: string | null
  rbtd_return_to_office_at?: string | null
  rbtd_recommendation?: 'back_to_duty' | 'do_not_return' | null
}

type GuardMeta = {
  full_name: string | null
  guard_code: string | null
  position: string | null
  status: string | null
}

const SAVE_REJECTED = 'Save failed — check your connection and try again.'
const STATUS_REJECTED = 'Status change failed — check your connection and try again.'

// Movement types that have a per-type form supporting edit mode.
const TYPED_EDIT_ENABLED = new Set<string>([
  'on_sick_leave',
  'on_vacation_leave',
  'on_emergency_leave',
  'on_paternity_leave',
  'on_maternity_leave',
  'on_training_leave',
  'awol_confirmed',
  'under_investigation',
  'suspended',
  'on_duty_borrowed',
  'request_back_to_duty',
  'assignment_order',
  'for_interview',
  'for_ojt',
])

export default function AdminEditPanel({
  id,
  initial,
  fullRow,
  detachments,
  guardMeta,
  guardId,
  supervisorName,
  createdAt,
  audit,
  canEditSectionC,
  forceReadOnly,
  importReturn,
  autoFiledResignation,
  canActOnAutoFiledResignation,
  userId,
}: {
  id: string
  initial: InitialReport
  /** Full row snapshot (every column) used as `initial` for the matching
   *  typed form when one exists for this movement_type. */
  fullRow?: Record<string, unknown>
  /** status / end_date feed the X3 "Closed" chip on a pending Assignment Order (the typed form reads them). */
  detachments: { id: string; name: string; status?: string | null; end_date?: string | null }[]
  guardMeta: GuardMeta
  /** UUID of the guard — used for building the AO suggestion link. */
  guardId?: string
  supervisorName: string
  createdAt: string
  audit: AuditTrail
  /** Whether the current user has discipline-staff authority to fill Section C
   *  of the IAS form in the RBTD typed form. Derived from getAdminAccess() by
   *  the parent server component ([id]/page.tsx). */
  canEditSectionC?: boolean
  /** Viewer's classification is read-only for Deployment — render everything
   *  disabled regardless of row status. Affordance only; the server actions
   *  (updateMovementReport / updateMovementTypedFields) enforce. */
  forceReadOnly?: boolean
  /** The row is a return the roster import filed (isSystemFiledImportReturn): its status, type and detachment are
   *  never changed from the app (the server and a DB trigger refuse), so the panel offers none of them. UI side only. */
  importReturn?: boolean
  /** The row is a Resignation the nightly run filed (isAutoFiledResignation): its type is never changeable, its status moves are only Acknowledge /
   *  Cancel / Reset to pending, and the whole panel is read-only for a viewer who may not act on it (`canActOnAutoFiledResignation` false). UI
   *  side only: the row guard and the actions refuse the rest. */
  autoFiledResignation?: boolean
  canActOnAutoFiledResignation?: boolean
  /** The signed-in admin's id: the typed forms' attachment uploads are filed under it and checked against it. */
  userId: string
}) {
  const safeRefresh = useSafeRefresh()
  // Edits stay on screen through every recovery refresh below, so the connection-lost toast says so.
  const unsavedRefresh = { message: UNSAVED_EDITS_TOAST_TEXT }
  const [movementType,   setMovementType]   = useState(initial.movement_type)
  const [detachmentId,   setDetachmentId]   = useState(initial.detachment_id ?? '')
  const [effectiveDate,  setEffectiveDate]  = useState(initial.effective_date ?? '')
  const [expectedReturn, setExpectedReturn] = useState(initial.expected_return ?? '')
  const [notes,          setNotes]          = useState(initial.notes ?? '')
  const [reviewerNotes,  setReviewerNotes]  = useState(initial.reviewer_notes ?? '')
  const [status,         setStatus]         = useState(initial.review_status)

  const initialStatus = initial.review_status
  // A restore / reassign changes the saved status server-side and the page refreshes, so the new status arrives as a prop, but the
  // one-time useState above would keep the old pick and the next Save would start a change back to it. Adopt the new saved status
  // (state-from-props, adjusted during render, as BillingBatchesTable does; no key, which would drop the other unsaved edits). An
  // unchanged saved status leaves the admin's pending pick alone.
  const [seenStatus, setSeenStatus] = useState(initialStatus)
  if (initialStatus !== seenStatus) {
    setSeenStatus(initialStatus)
    setStatus(initialStatus)
  }

  const isAcknowledged = initial.review_status === 'acknowledged'
  const isWithdrawn    = initial.review_status === 'withdrawn'
  const locked         = !!importReturn
  const autoLocked     = !!autoFiledResignation && !canActOnAutoFiledResignation
  const readOnly       = isAcknowledged || isWithdrawn || !!forceReadOnly || locked || autoLocked

  const [pending, startTransition] = useTransition()
  const [message, setMessage] = useState<{ text: string; tone: 'ok' | 'err' } | null>(null)
  // ONE clear timer for the message: every new message cancels the pending clear, so an earlier "Saved" timeout
  // can never wipe a newer (or persistent) message, and the timer dies with the component.
  const flash = useResetTimer()
  // A closed-store refusal of the status change opens one prompt (admin revert) or a long toast, never the inline error.
  const storeClosed = useStoreClosedPrompt()
  // X2: the prompt's third choice (revert AND move the guard to an open store) for this panel's status change.
  // `licenceReason` is the reason the editor already gave on an earlier step, so the Reassign never asks for it again.
  const reassignFor = (target: string, reason?: string, licenceReason?: string) =>
    movementReassigner(id, initialStatus, target, reason, storeClosed.refresh, { intercept: storeClosed.intercept, reason: licenceReason })
  const [statusDialog, setStatusDialog] = useState<{
    target: string
    optional: boolean
    warningBody?: string
  } | null>(null)

  const statusOptions = adminStatusSelectOptions(initial.movement_type, initial.review_status, !!autoFiledResignation)
  const isDisciplineCase =
    initial.movement_type === 'request_back_to_duty' &&
    initial.rbtd_is_discipline_case === true

  // The typed assignment-order / borrowed forms carry their own type + detachment fields and Save button, so a roster-import
  // return never uses them: it gets the (disabled) basic fields instead.
  const useTypedForm = TYPED_EDIT_ENABLED.has(initial.movement_type) && !!fullRow && !locked
  const TypedForm = useTypedForm ? MOVEMENT_FORM_REGISTRY[initial.movement_type] : null

  // Exit sub-reason (resigned / dismissed / backout / awol_permanent) — its
  // own section with its own save, deliberately editable on ACKNOWLEDGED
  // rows (which freeze the fields above): the sub-reason is retro-captured
  // metadata from the exit interview and touches no status machinery. VOID
  // rows (withdrawn/cancelled) stay read-only — the movement never counts,
  // and an edit would still propagate onto whatever episode it once closed.
  // Keyed on the row's CURRENT type, not the unsaved type select. Types with
  // a typed edit form (awol_confirmed) carry the select INSIDE that form —
  // skip the standalone section there or the page shows two editors for one
  // column.
  const isExitSubReasonType = EXIT_SUB_REASON_MOVEMENT_TYPES.has(initial.movement_type)
    && !TYPED_EDIT_ENABLED.has(initial.movement_type)
  const exitSubReasonVoid = initial.review_status === 'withdrawn' || initial.review_status === 'cancelled'
  const initialExitSubReason = String((fullRow as { exit_sub_reason?: unknown } | undefined)?.exit_sub_reason ?? '')
  const [exitSubReason, setExitSubReason] = useState(initialExitSubReason)

  // Desirable? — resignations only, same retro-editable semantics as the
  // sub-reason. Tri-state initial: null = the row predates the checkbox and
  // was never answered; saving the section always records a real answer
  // (unticked = undesirable, per the owner's binary ruling).
  const isResignation = initial.movement_type === 'resigned'
  const initialDesirable =
    ((fullRow as { desirable?: boolean | null } | undefined)?.desirable ?? null) as boolean | null
  const [desirable, setDesirable] = useState<boolean>(initialDesirable === true)

  // May re-apply? — dismissals only, the dismissal mirror of Desirable?
  // (unticked = blacklisted). Same tri-state initial + coerce-on-save rules.
  const isDismissal = initial.movement_type === 'dismissed'
  const initialMayReapply =
    ((fullRow as { may_reapply?: boolean | null } | undefined)?.may_reapply ?? null) as boolean | null
  const [mayReapply, setMayReapply] = useState<boolean>(initialMayReapply === true)

  const exitDetailsChanged =
    exitSubReason !== initialExitSubReason ||
    (isResignation && (initialDesirable === null || desirable !== initialDesirable)) ||
    (isDismissal && (initialMayReapply === null || mayReapply !== initialMayReapply))

  function saveExitSubReason() {
    startTransition(async () => {
      const fd = new FormData()
      fd.set('id', id)
      fd.set('exitSubReason', exitSubReason)
      // Always send an explicit answer for resignations/dismissals so a
      // legacy NULL is coerced to true/false on save
      // (updateMovementTypedFields expects '1'/'0').
      if (isResignation) fd.set('desirable', desirable ? '1' : '0')
      if (isDismissal) fd.set('mayReapply', mayReapply ? '1' : '0')
      try {
        const res = await updateMovementTypedFields(fd)
        // The server answered: an ok repaints below; a returned error wrote nothing, so only a refresh an earlier rejected save owed runs.
        const owed = noteServerReached()
        if (res.ok) {
          setMessage({ text: isResignation || isDismissal ? 'Exit details saved' : 'Exit sub-reason saved', tone: 'ok' })
          // The save landed: the default toast wording (not "your changes are still here"); awaited so Save stays locked until it is decided.
          await safeRefresh()
        } else {
          setMessage({ text: res.error ?? 'Save failed', tone: 'err' })
          // An uncertain result (a lost response) may have committed: repaint once like a rejection.
          if (owed || res.uncertain) await safeRefresh(unsavedRefresh)
        }
      } catch (e) {
        addBreadcrumbLazy('action.rejected', 'gm-edit:typed-fields')
        // Rejected (network drop / deploy / crash) — the write may have landed: repaint once (inside the transition, so Save stays locked until it is decided).
        setMessage({ text: actionFailureText(e, SAVE_REJECTED), tone: 'err' })
        // A signed-out note is the only instruction (sign in again in a new tab): it stays, with no re-read and no auto-clear.
        if (isSignedOutRejection(e)) { flash.cancel(); return }
        await safeRefresh(unsavedRefresh)
      }
      flash.after(() => setMessage(null), 3000)
    })
  }

  async function handleTypedSubmit(fd: FormData): Promise<{ ok: boolean; error?: string }> {
    fd.set('id', id)
    let res: { ok: boolean; error?: string; uncertain?: true }
    try {
      res = await updateMovementTypedFields(fd)
    } catch (e) {
      addBreadcrumbLazy('action.rejected', 'gm-edit:typed-submit')
      // Rejected (network drop / deploy / crash) — the write may have landed: repaint once.
      const rejected = actionFailureText(e, SAVE_REJECTED)
      setMessage({ text: rejected, tone: 'err' })
      // A signed-out note is the only instruction (sign in again in a new tab): it stays, with no re-read and no auto-clear.
      if (isSignedOutRejection(e)) flash.cancel()
      else {
        void safeRefresh(unsavedRefresh)
        flash.after(() => setMessage(null), 3000)
      }
      return { ok: false, error: rejected }
    }
    // The server answered: an ok repaints below; a returned error wrote nothing, so only a refresh an earlier rejected save owed runs.
    const owed = noteServerReached()
    if (res.ok) {
      setMessage({ text: 'Saved', tone: 'ok' })
      // updateMovementTypedFields no longer revalidates — repaint here (one render per click).
      void safeRefresh()
    } else {
      setMessage({ text: res.error ?? 'Save failed', tone: 'err' })
      if (owed || res.uncertain) void safeRefresh(unsavedRefresh)
    }
    flash.after(() => setMessage(null), 3000)
    return res
  }

  // The two field-save payloads. Typed forms manage their own movement-field
  // save via the typed form's own button — for those rows this persists just
  // the review section's reviewer notes (still a non-status edit); non-typed
  // rows send the full updateMovementReport payload.
  function buildFieldFormData(): FormData {
    const fd = new FormData()
    fd.set('id', id)
    if (!useTypedForm) {
      fd.set('movement_type', movementType)
      fd.set('detachment_id', detachmentId)
      fd.set('effective_date', effectiveDate)
    } else {
      fd.set('movement_type', initial.movement_type)
      fd.set('detachment_id', detachmentId)
      fd.set('effective_date', effectiveDate || initial.effective_date || '')
    }
    fd.set('expected_return', expectedReturn)
    fd.set('notes', notes)
    fd.set('reviewer_notes', reviewerNotes)
    return fd
  }

  function save() {
    startTransition(async () => {
      // Field edits first. updateMovementReport no longer revalidates, so once it
      // has committed, this click repaints exactly once — whatever the status
      // step does (ok, refused, thrown, or waiting on the reason dialog).
      let res1: Awaited<ReturnType<typeof updateMovementReport>>
      // True once the status step rejected: the finally below then repaints through the safe refresh instead of a bare one.
      let statusRejected = false
      // True when that rejection was the signed-out 401: a session-less re-read would redirect to /login and lose the form, so none runs.
      let signedOut = false
      try {
        res1 = await updateMovementReport(buildFieldFormData())
      } catch (e) {
        addBreadcrumbLazy('action.rejected', 'gm-edit:report-fields')
        // Rejected (network drop / deploy / crash) — the field edits may have landed:
        // repaint once, skip the status step.
        flash.cancel()
        setMessage({ text: actionFailureText(e, SAVE_REJECTED), tone: 'err' })
        if (!isSignedOutRejection(e)) await safeRefresh(unsavedRefresh)
        return
      }
      // The server answered. An ok repaints in the finally below (whatever the status step does); a returned error wrote nothing, so only a refresh an earlier rejected save owed runs.
      const owed = noteServerReached()
      if (!res1.ok) {
        flash.cancel()
        if (owed || res1.uncertain) await safeRefresh(unsavedRefresh)
        setMessage({ text: res1.error ?? (useTypedForm ? 'Reviewer notes save failed' : 'Save failed'), tone: 'err' })
        return
      }
      try {
        if (status !== initialStatus) {
          const policy = statusChangeReasonPolicy(
            initial.movement_type, isDisciplineCase, initialStatus, status,
          )
          if (policy.mode !== 'none') {
            // Field edits are already saved above; the status change waits for
            // the reason/confirmation dialog. Committing or cancelling the
            // dialog finishes (or skips) the status leg.
            flash.cancel()
            setMessage({ text: 'Fields saved — confirm the status change', tone: 'ok' })
            setStatusDialog({
              target: status,
              optional: policy.mode === 'optional',
              warningBody: policy.warning,
            })
            return
          }
          const res2 = await dispatchMovementTransition(id, initialStatus, status)
          noteServerReached() // the finally repaint covers any refresh still owed
          if (!res2.ok) {
            flash.cancel()
            if (storeClosed.intercept(res2, () => confirmStatusRestore(status), reassignFor(status), (lr) => confirmStatusRestore(status, undefined, { licenceReason: lr, confirmClosed: false }), undefined, (answer) => confirmStatusRestore(status, undefined, { confirmClosed: false, cancelRecordOnly: answer }))) { setMessage(null); setStatus(initialStatus); return }
            setMessage({ text: res2.error ?? 'Status update failed', tone: 'err' })
            return
          }
        }
        setMessage({ text: 'Saved', tone: 'ok' })
        flash.after(() => setMessage(null), 3000)
      } catch (e) {
        addBreadcrumbLazy('action.rejected', 'gm-edit:save-status')
        statusRejected = true
        signedOut = isSignedOutRejection(e)
        flash.cancel()
        setMessage({ text: actionFailureText(e, STATUS_REJECTED), tone: 'err' })
      } finally {
        // The field edits above committed (an ok res1), so this repaints after every outcome of the status step.
        // Both go through the safe refresh, awaited inside the transition (Save stays locked until decided). A rejection keeps the unsaved-edits
        // toast wording; otherwise the field save landed, so the default one.
        // A signed-out rejection skips the repaint altogether (the note stays, nothing typed is lost).
        if (statusRejected) { if (!signedOut) await safeRefresh(unsavedRefresh) }
        else await safeRefresh()
      }
    })
  }

  // The admin confirmed "Restore without a store": re-dispatch the same status change with the flag, then repaint.
  // A licence retry (the editor's reason) keeps the closed-store answer the failed call carried: this panel's first call never confirmed one.
  // A re-dispatch that fails goes back through the prompt, so an answer the editor gave is kept and never asked twice.
  async function confirmStatusRestore(target: string, reason?: string, opts?: { licenceReason?: string; confirmClosed?: boolean; cancelRecordOnly?: RecordOnlyAnswer }) {
    const r = await dispatchMovementTransition(id, initialStatus, target, reason, opts?.confirmClosed === false ? undefined : true, opts?.licenceReason, opts?.cancelRecordOnly)
    // The server answered: an ok repaints below; a returned error needs the owed refresh itself.
    const owed = noteServerReached()
    if (!r.ok) {
      if (storeClosed.intercept(
        r,
        () => confirmStatusRestore(target, reason, { licenceReason: opts?.licenceReason }),
        reassignFor(target, reason, opts?.licenceReason),
        (lr) => confirmStatusRestore(target, reason, { licenceReason: lr, confirmClosed: opts?.confirmClosed }),
        undefined,
        (answer) => confirmStatusRestore(target, reason, { licenceReason: opts?.licenceReason, confirmClosed: opts?.confirmClosed, cancelRecordOnly: answer }),
      )) {
        setMessage(null); setStatus(initialStatus)
        if (owed) void safeRefresh(unsavedRefresh)
        return
      }
      setMessage({ text: r.error || 'Status update failed', tone: 'err' })
      if (owed) void safeRefresh(unsavedRefresh)
      return
    }
    setMessage({ text: 'Saved', tone: 'ok' })
    flash.after(() => setMessage(null), 3000)
    void safeRefresh()
  }

  return (
    <div className="bg-white border border-gray-200 rounded-lg divide-y divide-gray-100">
      {/* Read-only status banners */}
      {isAcknowledged && (
        <div className="px-5 py-3 rounded-t-lg border-b border-gray-200 bg-gray-50 text-sm text-gray-700">
          RBTD acknowledged{initial.reviewed_at ? ` on ${formatPhtDateTime(new Date(initial.reviewed_at), 'medium')}` : ''}. Fields are read-only.
        </div>
      )}
      {locked && (
        <div className="px-5 py-3 rounded-t-lg border-b border-indigo-200 bg-indigo-50 text-sm text-indigo-900">
          {SYSTEM_FILED_IMPORT_RETURN_REFUSAL}
        </div>
      )}
      {autoFiledResignation && (
        <div className="px-5 py-3 rounded-t-lg border-b border-indigo-200 bg-indigo-50 text-sm text-indigo-900">
          {autoLocked ? AUTO_FILED_RESIGNATION_ACTOR_REFUSAL : AUTO_FILED_RESIGNATION_LOCKED_REFUSAL}
        </div>
      )}
      {isWithdrawn && (
        <div className="px-5 py-3 rounded-t-lg border-b border-amber-200 bg-amber-50 text-sm text-amber-800">
          Withdrawn{initial.withdrawn_at ? ` on ${formatPhtDateTime(new Date(initial.withdrawn_at), 'medium')}` : ''}.
          {initial.withdrawn_reason && <> Reason: {initial.withdrawn_reason}.</>}
        </div>
      )}

      {/* Read-only guard info */}
      <div className="px-5 py-4 grid grid-cols-2 sm:grid-cols-3 gap-x-6 gap-y-4">
        <ReadOnly label="Guard" value={guardMeta.full_name ?? '—'} />
        <ReadOnly label="Guard Code" value={guardMeta.guard_code ?? '—'} />
        <ReadOnly label="Position" value={guardMeta.position ?? '—'} />
        <ReadOnly
          label="Current Status"
          value={
            guardMeta.status
              ? (STATUS_LABELS[guardMeta.status as EmployeeStatus] ?? guardMeta.status.replace(/_/g, ' '))
              : '—'
          }
        />
        <ReadOnly label="Submitted By" value={supervisorName} />
        <ReadOnly label="Submitted" value={formatPhtDateTime(createdAt, 'medium')} />
      </div>
      {initial.movement_type === 'request_back_to_duty' && initial.rbtd_is_discipline_case && (
        <div className="px-5 py-3 border-t border-gray-100">
          <DisciplineCasePill reason={`${initial.rbtd_violation_count ?? 0} violation(s)`} />
        </div>
      )}

      {/* Editable movement fields. Two branches:
          (a) Typed forms (currently SickLeaveForm) — render the same form
              the user uses to file, pre-filled with the existing row.
              The form's own submit calls updateMovementTypedFields.
          (b) Basic editor — for movement types without an edit-enabled
              typed form. Same shape as before.
          When readOnly (acknowledged or withdrawn) both branches render
          but all inputs are disabled + the Save button is hidden. */}
      {useTypedForm && TypedForm && fullRow ? (
        <div className="px-5 py-4">
          <TypedForm
            guard={{
              id:             String(fullRow.guard_id ?? ''),
              full_name:      guardMeta.full_name ?? '',
              guard_code:     guardMeta.guard_code ?? '',
              guard_position: guardMeta.position ?? '',
              detachment_id:  initial.detachment_id ?? '',
            }}
            detachments={detachments}
            audience="admin"
            onClose={() => { /* no-op — admin edit is in-place, no modal */ }}
            onSubmit={handleTypedSubmit}
            initial={fullRow}
            editingId={id}
            userId={userId}
            canEditSectionC={canEditSectionC}
          />
        </div>
      ) : (
        <>
          <div className={`px-5 py-4 grid grid-cols-1 sm:grid-cols-2 gap-x-6 gap-y-4${readOnly ? ' opacity-60 pointer-events-none' : ''}`}>
            <EditField label="Movement Type">
              <select
                value={movementType}
                onChange={(e) => setMovementType(e.target.value)}
                disabled={readOnly || !!autoFiledResignation}
                className={cn(TAP_SELECT_MD, 'mt-1 block w-full rounded border-gray-300 text-base md:text-sm')}
              >
                {Object.entries(MOVEMENT_LABEL).map(([v, l]) => (
                  <option key={v} value={v}>{l}</option>
                ))}
              </select>
            </EditField>
            <EditField label="Detachment">
              <select
                value={detachmentId}
                onChange={(e) => setDetachmentId(e.target.value)}
                disabled={readOnly}
                className={cn(TAP_SELECT_MD, 'mt-1 block w-full rounded border-gray-300 text-base md:text-sm')}
              >
                <option value="">—</option>
                {detachments.map((d) => (
                  <option key={d.id} value={d.id}>{d.name}</option>
                ))}
              </select>
            </EditField>
            <EditField label="Effective Date">
              <input
                type="date"
                value={effectiveDate}
                onChange={(e) => setEffectiveDate(e.target.value)}
                disabled={readOnly}
                className={cn(TAP_MD, 'mt-1 block w-full rounded border-gray-300 text-base md:text-sm')}
              />
            </EditField>
            <EditField label="Expected Return">
              <input
                type="date"
                value={expectedReturn}
                onChange={(e) => setExpectedReturn(e.target.value)}
                disabled={readOnly}
                className={cn(TAP_MD, 'mt-1 block w-full rounded border-gray-300 text-base md:text-sm')}
              />
            </EditField>
          </div>

          <div className={`px-5 py-4${readOnly ? ' opacity-60 pointer-events-none' : ''}`}>
            <EditField label="Reason / Notes">
              <textarea
                value={notes}
                onChange={(e) => setNotes(e.target.value)}
                rows={4}
                disabled={readOnly}
                className={cn(TAP_MD, 'mt-1 block w-full rounded border-gray-300 text-base md:text-sm')}
              />
            </EditField>
          </div>
        </>
      )}

      {/* Exit sub-reason — editable even on acknowledged rows (see the
          isExitSubReasonType note above); only the RBAC read-only gate
          disables it. Server enforcement: updateMovementTypedFields. */}
      {isExitSubReasonType && (
        <div className="px-5 py-4 space-y-2">
          <ExitSubReasonSelect
            value={exitSubReason}
            onChange={setExitSubReason}
            disabled={!!forceReadOnly || exitSubReasonVoid || pending}
          />
          {isResignation && (
            <label className={cn(TAP_MD, 'flex items-start gap-2 text-sm text-gray-700')}>
              {/* tap-ok: native checkbox — the wrapping <label> above carries TAP_MD and forwards the tap */}
              <input
                type="checkbox"
                checked={desirable}
                onChange={(e) => setDesirable(e.target.checked)}
                disabled={!!forceReadOnly || exitSubReasonVoid || pending}
                className="mt-0.5 rounded border-gray-300"
              />
              <span>
                Desirable resignation?
                <span className="block text-xs text-gray-500">
                  {initialDesirable === null
                    ? 'Not yet answered — saving records the answer (unticked = undesirable).'
                    : 'Unticked = undesirable.'}
                </span>
              </span>
            </label>
          )}
          {isDismissal && (
            <label className={cn(TAP_MD, 'flex items-start gap-2 text-sm text-gray-700')}>
              {/* tap-ok: native checkbox — the wrapping <label> above carries TAP_MD and forwards the tap */}
              <input
                type="checkbox"
                checked={mayReapply}
                onChange={(e) => setMayReapply(e.target.checked)}
                disabled={!!forceReadOnly || exitSubReasonVoid || pending}
                className="mt-0.5 rounded border-gray-300"
              />
              <span>
                May re-apply?
                <span className="block text-xs text-gray-500">
                  {initialMayReapply === null
                    ? 'Not yet answered — saving records the answer (unticked = blacklisted).'
                    : 'Unticked = blacklisted.'}
                </span>
              </span>
            </label>
          )}
          {!forceReadOnly && !autoLocked && !exitSubReasonVoid && (
            <button
              onClick={saveExitSubReason}
              disabled={pending || !exitDetailsChanged}
              className={cn(TAP_MD, 'px-3 py-1.5 rounded text-sm font-medium text-blue-700 border border-blue-200 bg-white hover:bg-blue-50 disabled:opacity-50')}
            >
              {pending ? 'Saving…' : isResignation || isDismissal ? 'Save exit details' : 'Save sub-reason'}
            </button>
          )}
        </div>
      )}

      {/* Review block */}
      <div className="px-5 py-4 space-y-3 bg-gray-50">
        <h3 className="text-xs font-semibold uppercase text-gray-500 tracking-wide">Review</h3>
        {locked ? (
          // A roster-import return keeps its status: no select, so no status change is offered at all.
          <ReadOnly label="Status" value={statusOptions[0]?.label ?? initial.review_status} />
        ) : (
          <EditField label="Status">
            <select
              value={status}
              onChange={(e) => setStatus(e.target.value)}
              disabled={readOnly}
              className={cn(TAP_SELECT_MD, 'mt-1 block w-full rounded border-gray-300 text-base md:text-sm disabled:opacity-60')}
            >
              {statusOptions.map((o) => (
                <option key={o.value} value={o.value}>{o.label}</option>
              ))}
            </select>
          </EditField>
        )}
        <EditField label="Reviewer Notes">
          <textarea
            value={reviewerNotes}
            onChange={(e) => setReviewerNotes(e.target.value)}
            rows={3}
            disabled={readOnly}
            className={cn(TAP_MD, 'mt-1 block w-full rounded border-gray-300 text-base md:text-sm disabled:opacity-60')}
          />
        </EditField>
        {initial.applied_to_status && (
          <p className="text-[11px] text-gray-500">
            Status already applied to guard. Changing movement type here does not re-apply it — transition review status to Acknowledged to re-apply.
          </p>
        )}

        {/* Audit trail — submitter / reviewer / editor with role pills. */}
        <div className="pt-3 mt-3 border-t border-gray-200 grid grid-cols-1 sm:grid-cols-3 gap-x-6 gap-y-3">
          <AuditField
            label="Submitted By"
            name={audit.submittedByName}
            timestamp={audit.submittedAt}
            isAdmin={audit.submittedByIsAdmin}
          />
          {audit.reviewedAt && audit.reviewedByName && (
            <AuditField
              label="Reviewed By"
              name={audit.reviewedByName}
              timestamp={audit.reviewedAt}
              isAdmin={audit.reviewedByIsAdmin}
            />
          )}
          {audit.editedAt && audit.editedByName && (
            <AuditField
              label="Edited By"
              name={audit.editedByName}
              timestamp={audit.editedAt}
              isAdmin={audit.editedByIsAdmin}
            />
          )}
        </div>
      </div>

      {(() => {
        const hasDisciplineEndorsement =
          initial.movement_type === 'request_back_to_duty' && (
            Boolean(initial.rbtd_ias_record_id) ||
            Boolean(initial.rbtd_guard_explanation_url) ||
            Boolean(initial.rbtd_eligible_hazard_pay) ||
            Boolean(initial.rbtd_return_to_office_at)
          )
        return hasDisciplineEndorsement ? (
          <div className="px-5 py-4 space-y-2">
            <h3 className="text-sm font-semibold uppercase tracking-wider text-gray-700">
              Discipline Endorsement
            </h3>
            <div className="space-y-1.5 text-sm">
              {initial.rbtd_ias_record_id && (
                <p>
                  <strong>IAS:</strong>{' '}
                  <span className="text-xs text-gray-500">
                    Record {initial.rbtd_ias_record_id}
                  </span>
                </p>
              )}
              {initial.rbtd_guard_explanation_url && (
                <p>
                  <strong>Guard&apos;s Explanation:</strong>{' '}
                  {/* tap-ok: inline prose link mid-sentence — a 44px box would break the paragraph */}
                  <a href={movementAttachmentHref(id, 'rbtd_guard_explanation_url')} target="_blank" rel="noopener noreferrer" className="text-blue-600 hover:underline">
                    View attachment
                  </a>
                </p>
              )}
              {initial.rbtd_eligible_hazard_pay && (
                <p>
                  <strong>Hazard Pay:</strong> Eligible
                  {initial.rbtd_atd_attachment_url && (
                    <>
                      {' — ATD: '}
                      {/* tap-ok: inline prose link mid-sentence — a 44px box would break the paragraph */}
                      <a href={movementAttachmentHref(id, 'rbtd_atd_attachment_url')} target="_blank" rel="noopener noreferrer" className="text-blue-600 hover:underline">
                        View
                      </a>
                    </>
                  )}
                </p>
              )}
              {initial.rbtd_return_to_office_at && (
                <p>
                  <strong>Recommended Return to Office:</strong>{' '}
                  <PhtDateTime value={new Date(initial.rbtd_return_to_office_at)} preset="numeric" />
                </p>
              )}
            </div>
          </div>
        ) : null
      })()}

      {/* Next step callout — AO suggestion for acknowledged back-to-duty */}
      {initial.movement_type === 'request_back_to_duty' &&
       initial.review_status === 'acknowledged' &&
       initial.rbtd_recommendation === 'back_to_duty' && (
        <div className="px-5 py-4">
          <div className="rounded border border-emerald-200 bg-emerald-50 p-3">
            <p className="text-sm font-semibold text-emerald-900">Next step: Issue Assignment Order</p>
            {initial.rbtd_return_to_office_at && (
              <p className="text-xs text-emerald-800 mt-1">
                Supervisor recommended return: <PhtDateTime value={new Date(initial.rbtd_return_to_office_at)} preset="numeric" />
              </p>
            )}
            {!forceReadOnly && (
              <Link
                href={
                  `/dashboard/admin/deployment/guard-movement` +
                  `?new=${guardId ?? String(fullRow?.guard_id ?? '')}` +
                  `&type=assignment_order` +
                  (initial.detachment_id ? `&det=${initial.detachment_id}` : '')
                }
                className={cn(TAP_MD, 'mt-2 inline-block rounded bg-emerald-600 px-3 py-1.5 text-sm font-semibold text-white hover:bg-emerald-700')}
              >
                Create Assignment Order →
              </Link>
            )}
          </div>
        </div>
      )}

      {!readOnly && (
        <div className="px-5 py-4 flex items-center gap-3">
          <button
            onClick={save}
            disabled={pending}
            className={cn(TAP_MD, 'text-sm px-4 py-1.5 rounded text-white bg-blue-600 hover:bg-blue-700 disabled:opacity-50 font-medium')}
          >
            {pending ? 'Saving…' : 'Save Changes'}
          </button>
          {message && (
            <span className={`text-xs ${message.tone === 'ok' ? 'text-green-700' : 'text-red-700'}`}>
              {message.text}
            </span>
          )}
        </div>
      )}

      {storeClosed.dialog}

      <FlagWithReasonDialog
        open={!!statusDialog}
        target={(statusDialog?.target ?? null) as StatusTone | null}
        optional={statusDialog?.optional ?? false}
        warningBody={statusDialog?.warningBody}
        onCancel={() => {
          setStatusDialog(null)
          setStatus(initialStatus)
          flash.cancel()
          setMessage(null) // clear the "confirm the status change" prompt — the change was abandoned
        }}
        onConfirm={async (reason) => {
          const target = statusDialog?.target
          setStatusDialog(null)
          if (!target) return
          let r: Awaited<ReturnType<typeof dispatchMovementTransition>>
          try {
            r = await dispatchMovementTransition(id, initialStatus, target, reason)
          } catch (e) {
            addBreadcrumbLazy('action.rejected', 'gm-edit:status-transition')
            // Rejected (network drop / deploy / crash) — the transition may have landed:
            // repaint once. (Without the catch FlagWithReasonDialog's submit would
            // surface an unhandled rejection and show nothing.)
            flash.cancel()
            setMessage({ text: actionFailureText(e, STATUS_REJECTED), tone: 'err' })
            setStatus(initialStatus)
            if (!isSignedOutRejection(e)) void safeRefresh(unsavedRefresh)
            return
          }
          // The server answered: an ok repaints below; a returned error needs the owed refresh itself (before the early returns).
          const owed = noteServerReached()
          if (!r.ok) {
            flash.cancel()
            if (owed) void safeRefresh(unsavedRefresh)
            if (storeClosed.intercept(r, () => confirmStatusRestore(target, reason), reassignFor(target, reason), (lr) => confirmStatusRestore(target, reason, { licenceReason: lr, confirmClosed: false }), undefined, (answer) => confirmStatusRestore(target, reason, { confirmClosed: false, cancelRecordOnly: answer }))) { setMessage(null); setStatus(initialStatus); return }
            setMessage({ text: r.error ?? 'Status update failed', tone: 'err' })
            setStatus(initialStatus)
            return
          }
          setMessage({ text: 'Saved', tone: 'ok' })
          flash.after(() => setMessage(null), 3000)
          void safeRefresh()
        }}
      />
    </div>
  )
}

function ReadOnly({ label, value }: { label: string; value: string }) {
  return (
    <div>
      <div className="text-xs font-medium text-gray-500 uppercase tracking-wide mb-0.5">{label}</div>
      <div className="text-sm text-gray-900">{value}</div>
    </div>
  )
}

function EditField({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <label className="block text-sm">
      <span className="text-xs font-medium text-gray-500 uppercase tracking-wide">{label}</span>
      {children}
    </label>
  )
}

function AuditField({ label, name, timestamp, isAdmin }: {
  label: string
  name: string
  timestamp: string
  isAdmin: boolean
}) {
  return (
    <div>
      <div className="text-xs font-medium text-gray-500 uppercase tracking-wide mb-0.5">{label}</div>
      <div className="flex items-center flex-wrap gap-1.5 text-sm text-gray-900">
        <span>{name}</span>
        <RolePill name={name} isAdmin={isAdmin} />
      </div>
      <div className="text-[11px] text-gray-500 mt-0.5"><PhtDateTime value={timestamp} preset="medium" /></div>
    </div>
  )
}
