'use client'

import { useState, useEffect, useRef, useTransition } from 'react'
import FormShell, { FormField, FormGrid2, inputCls } from './shared/FormShell'
import DetachmentField from './shared/DetachmentField'
import RecalledGuardTab from './shared/RecalledGuardTab'
import ExtendedGuardTab from './shared/ExtendedGuardTab'
import type { MovementFormProps, RecalledGuardData, ExtendedGuardData } from './shared/form-types'
import ScreeningCriteria, { useScreeningCriteria, useThirdDayCount, type PendingThirdDayUpdate } from './shared/ScreeningCriteria'
import { filePendingThirdDayUpdates, thirdDayResultToast, pinFilerAccount, accountChangedSince } from './shared/file-pending-third-day'
import { useQuickFileToggle } from './shared/quick-file-toggle-context'
import { daysInclusive } from './shared/form-validation'
import { toast } from 'sonner'
import { useControlledDraft } from '@/lib/forms/use-controlled-draft'
import { draftKey } from '@/lib/forms/draft-storage'
import RestoredDraftBanner from '@/components/forms/RestoredDraftBanner'
import { cn } from '@/lib/utils'
import { TAP_MD } from '@/lib/ui/tap-target'

import { isoToPhtLocal } from '@/lib/datetime/pht'
import { useToday } from '@/lib/datetime/today-context'
import { storedAttachmentHref } from '@/lib/movements/attachment-ref'

// Stored instant → the PHT wall-clock an <input type="datetime-local"> wants.
// Thin wrapper over the canonical helper so the loose `unknown` shape the
// `initial` record hands us stays accepted at the call sites below.
const toDtLocal = (v: unknown): string => isoToPhtLocal(typeof v === 'string' ? v : null)

export default function EmergencyLeaveForm({ guard, detachments, audience, viewerIsAdmin, onClose, onSubmit, availableTypes, onTypeChange, initial, editingId, userId }: MovementFormProps) {
  const [pending, startTransition] = useTransition()
  const [error, setError] = useState<string | null>(null)

  const isEditing = !!editingId

  // Another account signed in under a kept quick-file panel: nothing may be sent (see QuickFileToggleValue.submitLocked).
  // The day-one 3rd-day updates go out AFTER onSubmit resolves, one by one, so the lock can land mid-way: read it live through
  // a ref, which the filing helper rechecks before every send (same pattern as FormShell / IasFormSheet). The ref only covers a
  // MOUNTED form: the quick-file wrapper closes (unmounts) the form before onSubmit's result returns, so the recheck also compares
  // the auth cookie with the account pinned at submit start (accountChangedSince).
  const submitLocked = !!useQuickFileToggle()?.submitLocked
  const submitLockedRef = useRef(submitLocked)
  useEffect(() => { submitLockedRef.current = submitLocked })

  const [detachmentId, setDetachmentId] = useState(
    (initial?.detachment_id as string | undefined) ?? guard.detachment_id ?? '',
  )
  const today = useToday()
  const [startDate, setStartDate] = useState(
    (initial?.effective_date as string | undefined) ?? today,
  )
  const [endDate, setEndDate]     = useState((initial?.expected_return as string | undefined) ?? '')
  const [reason, setReason] = useState((initial?.notes as string | undefined) ?? '')

  // Screening criteria (shared with SL/Pat/Mat + RBTD). Seeded from scr_* when
  // editing an existing leave.
  const screening = useScreeningCriteria({
    textedSupv: (initial?.scr_texted_supv as boolean | null | undefined) ?? null,
    textedAt: toDtLocal(initial?.scr_texted_at),
    textedPerson: (initial?.scr_texted_person as string | null | undefined) ?? '',
    calledSupv: (initial?.scr_called_supv as boolean | null | undefined) ?? null,
    calledAt: toDtLocal(initial?.scr_called_at),
    calledPerson: (initial?.scr_called_person as string | null | undefined) ?? '',
    proofPresented: (initial?.scr_proof_presented as boolean | null | undefined) ?? null,
  })
  const thirdDayCount = useThirdDayCount(editingId ?? null)
  const leaveDuration = startDate && endDate ? daysInclusive(startDate, endDate) : 0

  // Day-one 3rd-day updates: staged before the leave row exists (new filing
  // only). Filed against the new leave id once submitMovement returns it.
  const [pendingThirdDay, setPendingThirdDay] = useState<PendingThirdDayUpdate[]>([])

  const [recalled, setRecalled] = useState<RecalledGuardData>(
    (initial?.recalled_guard_data as RecalledGuardData | undefined) ?? {},
  )
  const [extended, setExtended] = useState<ExtendedGuardData>(
    (initial?.extended_guard_data as ExtendedGuardData | undefined) ?? {},
  )

  // ── Draft autosave (PWA PR4c) ────────────────────────────────────────────────
  const [draftDismissed, setDraftDismissed] = useState(false)
  const { restored, restoredAt, clear: clearDraft } = useControlledDraft(
    { reason },
    {
      storageKey: draftKey('mv-on_emergency_leave', userId, guard.id),
      enabled: !!userId && !editingId,
    },
  )
  useEffect(() => {
    if (!restored) return
    if (typeof restored.reason === 'string') setReason(restored.reason)
  }, [restored])
  function discardDraft() {
    clearDraft()
    setReason('')
    setDraftDismissed(true)
  }
  // ── End draft autosave ──────────────────────────────────────────────────────

  function submit() {
    setError(null)
    if (!detachmentId) { setError('Detachment is required'); return }
    if (!startDate)    { setError('Start date is required'); return }
    if (!endDate)      { setError('End date is required'); return }
    if (endDate < startDate) { setError('End date must be on or after start date'); return }

    const fd = new FormData()
    if (editingId) fd.set('id', editingId)
    fd.set('guardId',        guard.id)
    fd.set('detachmentId',   detachmentId)
    fd.set('movementType',   'on_emergency_leave')
    fd.set('effectiveDate',  startDate)
    fd.set('expectedReturn', endDate)
    fd.set('notes',          reason)

    // Screening criteria → scr_* columns.
    fd.set('scr_texted_supv', String(screening.textedSupv))
    if (screening.textedAt) fd.set('scr_texted_at', screening.textedAt)
    fd.set('scr_texted_person', screening.textedPerson)
    fd.set('scr_called_supv', String(screening.calledSupv))
    if (screening.calledAt) fd.set('scr_called_at', screening.calledAt)
    fd.set('scr_called_person', screening.calledPerson)
    fd.set('scr_proof_presented', String(screening.proofPresented))

    if (Object.keys(recalled).length > 0) fd.set('recalledGuardData', JSON.stringify(recalled))
    if (Object.keys(extended).length > 0) fd.set('extendedGuardData', JSON.stringify(extended))

    startTransition(async () => {
      if (screening.attachmentsPending) { setError('An attachment is still uploading — wait, then submit.'); return }
      if (screening.attachmentsHaveError) { setError('An attachment failed to upload — retry or remove it.'); return }
      if (screening.textedAttachment.url) fd.set('scr_texted_attachment_url', screening.textedAttachment.url)
      if (screening.calledAttachment.url) fd.set('scr_called_attachment_url', screening.calledAttachment.url)
      if (screening.proofAttachment.url) fd.set('scr_proof_attachment_url', screening.proofAttachment.url)
      const filerId = pinFilerAccount(userId)
      const res = await onSubmit(fd)
      if (!res.ok) { setError(res.error ?? 'Failed'); return }
      clearDraft()

      // Day-one 3rd-day updates: file each staged update against the new leave.
      // The modal has already closed (the wrapper closes on success), so result
      // feedback goes through the global toaster.
      if (pendingThirdDay.length > 0 && res.id && !res.isDuplicate) {
        const { filed, failed, skipped } = await filePendingThirdDayUpdates({
          pending: pendingThirdDay,
          guardId: guard.id,
          parentMovementId: res.id,
          leaveType: 'emergency',
          isLocked: () => submitLockedRef.current || accountChangedSince(filerId),
        })
        const outcome = thirdDayResultToast({ filed, failed, skipped }, pendingThirdDay.length)
        if (outcome?.kind === 'error') toast.error(outcome.message)
        else if (outcome) toast.success(outcome.message)
      } else if (pendingThirdDay.length > 0 && res.isDuplicate) {
        toast.message('Leave looks like a duplicate — the 3rd-day updates were not logged. Resolve the duplicate first, then add them from the leave record.')
      }
    })
  }

  return (
    <FormShell
      movementType="on_emergency_leave"
      banner={restoredAt !== null && !draftDismissed
        ? <RestoredDraftBanner savedAt={restoredAt} onDiscard={discardDraft} />
        : null}
      guardName={guard.full_name}
      guardSubtitle={[guard.guard_code, guard.guard_position].filter(Boolean).join(' · ') || undefined}
      pending={pending}
      canSubmit={!screening.attachmentsPending && !screening.attachmentsHaveError}
      errorMessage={error}
      onClose={onClose}
      onSubmit={submit}
      availableTypes={isEditing ? undefined : availableTypes}
      onTypeChange={onTypeChange}
      inline={isEditing}
      primaryLabel={isEditing ? 'Save Changes' : undefined}
      duplicateCheck={{ guardId: guard.id, effectiveDate: startDate, detachmentId }}
      audienceFootnote={isEditing
        ? 'Editing an existing Emergency Leave report. The status is unchanged — change it in the Review section below.'
        : (audience === 'admin' || viewerIsAdmin)
        ? "Admin submissions are auto-acknowledged and update the guard's status immediately."
        : 'Will be forwarded to admin for review. Guard status updates only after admin acknowledges the report.'}
      tabs={[
        {
          key: 'main',
          label: 'Leave Report',
          body: (
            <div className="space-y-3">
              <DetachmentField detachments={detachments} value={detachmentId} onChange={setDetachmentId} label="Detachment" required />

              <FormGrid2>
                <FormField label="Start Date" required>
                  <input type="date" value={startDate} onChange={(e) => setStartDate(e.target.value)} className={cn(inputCls(), TAP_MD)} />
                </FormField>
                <FormField label="End Date" required>
                  <input type="date" value={endDate} onChange={(e) => setEndDate(e.target.value)} className={cn(inputCls(), TAP_MD)} />
                </FormField>
              </FormGrid2>

              <FormField label="Why (Reason from guard)">
                <textarea
                  rows={4}
                  value={reason}
                  onChange={(e) => setReason(e.target.value)}
                  placeholder="e.g. Good evening po Ma'am & Sir. Hindi na po ako maka pasok dahil…"
                  className={cn(inputCls(), TAP_MD, 'resize-none')}
                />
              </FormField>
            </div>
          ),
        },
        {
          key: 'screening',
          label: 'EL Screening',
          body: (
            <ScreeningCriteria
              s={screening}
              config={{
                showThirdDay: true,
                showViolationBanner: false,
                guardId: guard.id,
                thirdDayParentMovementId: editingId ?? null,
                leaveType: 'emergency',
                thirdDayCount,
                leaveDurationDays: leaveDuration,
                flagMissingThirdDay: false,
                existingTextedAttachmentHref: storedAttachmentHref(editingId, 'scr_texted_attachment_url', initial?.scr_texted_attachment_url),
                existingCalledAttachmentHref: storedAttachmentHref(editingId, 'scr_called_attachment_url', initial?.scr_called_attachment_url),
                existingProofAttachmentHref: storedAttachmentHref(editingId, 'scr_proof_attachment_url', initial?.scr_proof_attachment_url),
                pendingThirdDay,
                onAddPendingThirdDay: (u) => setPendingThirdDay((prev) => [...prev, u]),
                onDeletePendingThirdDay: (i) => setPendingThirdDay((prev) => prev.filter((_, idx) => idx !== i)),
                userId,
                attachmentFolders: {
                  texted: 'guard-movements/scr_texted_attachment',
                  called: 'guard-movements/scr_called_attachment',
                  proof: 'guard-movements/scr_proof_attachment',
                },
              }}
            />
          ),
        },
        {
          key: 'recalled',
          label: 'Recalled Guard',
          body: <RecalledGuardTab value={recalled} onChange={setRecalled} />,
        },
        {
          key: 'extended',
          label: 'Extended (Outgoing)',
          body: <ExtendedGuardTab value={extended} onChange={setExtended} />,
        },
      ]}
    />
  )
}
