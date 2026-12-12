'use client'

import { useState, useEffect, useTransition } from 'react'
import FormShell, { FormField, FormGrid2, inputCls } from './shared/FormShell'
import DetachmentField from './shared/DetachmentField'
import { daysInclusive, PATERNITY_LEAVE_MAX_DAYS } from './shared/form-validation'
import type { MovementFormProps } from './shared/form-types'
import EagerUploader from '@/components/reports/EagerUploader'
import ScreeningCriteria, { useScreeningCriteria } from './shared/ScreeningCriteria'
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

export default function PaternityLeaveForm({ guard, detachments, audience, viewerIsAdmin, onClose, onSubmit, availableTypes, onTypeChange, initial, editingId, userId }: MovementFormProps) {
  const [pending, startTransition] = useTransition()
  const [error, setError] = useState<string | null>(null)

  const isEditing = !!editingId

  const [detachmentId, setDetachmentId] = useState(
    (initial?.detachment_id as string | undefined) ?? guard.detachment_id ?? '',
  )
  const today = useToday()
  const [startDate, setStartDate] = useState(
    (initial?.effective_date as string | undefined) ?? today,
  )
  const [endDate, setEndDate]     = useState((initial?.expected_return as string | undefined) ?? '')
  const [reason, setReason]       = useState((initial?.notes as string | undefined) ?? '')
  const [certState, setCertState] = useState<{ url: string | null; pending: boolean; hasError: boolean }>({ url: null, pending: false, hasError: false })
  const existingMarriageCertHref = storedAttachmentHref(editingId, 'pl_marriage_cert_url', initial?.pl_marriage_cert_url)
  const [remarks, setRemarks]     = useState((initial?.reviewer_notes as string | undefined) ?? '')

  // Screening criteria (shared with EL/SL/Mat + RBTD). Paternity skips the
  // 3rd-day check-in, so the screening shows a 3-criterion variant.
  const screening = useScreeningCriteria({
    textedSupv: (initial?.scr_texted_supv as boolean | null | undefined) ?? null,
    textedAt: toDtLocal(initial?.scr_texted_at),
    textedPerson: (initial?.scr_texted_person as string | null | undefined) ?? '',
    calledSupv: (initial?.scr_called_supv as boolean | null | undefined) ?? null,
    calledAt: toDtLocal(initial?.scr_called_at),
    calledPerson: (initial?.scr_called_person as string | null | undefined) ?? '',
    proofPresented: (initial?.scr_proof_presented as boolean | null | undefined) ?? null,
  })

  const numDays = daysInclusive(startDate, endDate)
  const overCap = numDays > PATERNITY_LEAVE_MAX_DAYS

  // ── Draft autosave (PWA PR4c) ────────────────────────────────────────────────
  const [draftDismissed, setDraftDismissed] = useState(false)
  const { restored, restoredAt, clear: clearDraft } = useControlledDraft(
    { reason, remarks },
    {
      storageKey: draftKey('mv-on_paternity_leave', userId, guard.id),
      enabled: !!userId && !editingId,
    },
  )
  useEffect(() => {
    if (!restored) return
    if (typeof restored.reason === 'string') setReason(restored.reason)
    if (typeof restored.remarks === 'string') setRemarks(restored.remarks)
  }, [restored])
  function discardDraft() {
    clearDraft()
    setReason('')
    setRemarks('')
    setDraftDismissed(true)
  }
  // ── End draft autosave ──────────────────────────────────────────────────────

  function submit() {
    setError(null)
    if (!detachmentId) { setError('Detachment is required'); return }
    if (!startDate)    { setError('Start date is required'); return }
    if (!endDate)      { setError('End date is required'); return }
    if (endDate < startDate) { setError('End date must be on or after start date'); return }
    if (overCap)       { setError(`Paternity leave is capped at ${PATERNITY_LEAVE_MAX_DAYS} days by law.`); return }

    const fd = new FormData()
    if (editingId) fd.set('id', editingId)
    fd.set('guardId',        guard.id)
    fd.set('detachmentId',   detachmentId)
    fd.set('movementType',   'on_paternity_leave')
    fd.set('effectiveDate',  startDate)
    fd.set('expectedReturn', endDate)
    fd.set('notes',          reason)
    fd.set('reviewerNotes',  remarks)

    // Screening criteria → scr_* columns.
    fd.set('scr_texted_supv', String(screening.textedSupv))
    if (screening.textedAt) fd.set('scr_texted_at', screening.textedAt)
    fd.set('scr_texted_person', screening.textedPerson)
    fd.set('scr_called_supv', String(screening.calledSupv))
    if (screening.calledAt) fd.set('scr_called_at', screening.calledAt)
    fd.set('scr_called_person', screening.calledPerson)
    fd.set('scr_proof_presented', String(screening.proofPresented))

    startTransition(async () => {
      if (certState.pending || screening.attachmentsPending) { setError('An attachment is still uploading — wait, then submit.'); return }
      if (certState.hasError || screening.attachmentsHaveError) { setError('An attachment failed to upload — retry or remove it.'); return }
      if (certState.url) fd.set('pl_marriage_cert_url', certState.url)
      if (screening.textedAttachment.url) fd.set('scr_texted_attachment_url', screening.textedAttachment.url)
      if (screening.calledAttachment.url) fd.set('scr_called_attachment_url', screening.calledAttachment.url)
      if (screening.proofAttachment.url) fd.set('scr_proof_attachment_url', screening.proofAttachment.url)
      const res = await onSubmit(fd)
      if (!res.ok) setError(res.error ?? 'Failed')
      else clearDraft()
    })
  }

  return (
    <FormShell
      movementType="on_paternity_leave"
      banner={restoredAt !== null && !draftDismissed
        ? <RestoredDraftBanner savedAt={restoredAt} onDiscard={discardDraft} />
        : null}
      guardName={guard.full_name}
      guardSubtitle={[guard.guard_code, guard.guard_position].filter(Boolean).join(' · ') || undefined}
      pending={pending}
      errorMessage={error}
      onClose={onClose}
      onSubmit={submit}
      availableTypes={isEditing ? undefined : availableTypes}
      onTypeChange={onTypeChange}
      inline={isEditing}
      primaryLabel={isEditing ? 'Save Changes' : undefined}
      duplicateCheck={{ guardId: guard.id, effectiveDate: startDate, detachmentId }}
      canSubmit={!overCap && !certState.pending && !certState.hasError && !screening.attachmentsPending && !screening.attachmentsHaveError}
      audienceFootnote={isEditing
        ? 'Editing an existing Paternity Leave report. The status is unchanged — change it in the Review section below.'
        : (audience === 'admin' || viewerIsAdmin)
        ? `Paternity leave is capped at ${PATERNITY_LEAVE_MAX_DAYS} days by law.`
        : `Paternity leave is capped at ${PATERNITY_LEAVE_MAX_DAYS} days by law. Will be forwarded to admin for review.`}
      tabs={[
        {
          key: 'main',
          label: 'Paternity Leave',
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

              <FormField
                label="No. of Days"
                hint={overCap
                  ? <span className="text-red-600">⚠ Exceeds {PATERNITY_LEAVE_MAX_DAYS}-day legal cap</span>
                  : undefined}
              >
                <input
                  type="text"
                  value={numDays > 0 ? `${numDays} day${numDays === 1 ? '' : 's'}` : '—'}
                  readOnly
                  className={cn(inputCls(), TAP_MD, overCap ? 'bg-red-50 text-red-900' : 'bg-gray-50 text-gray-700')}
                />
              </FormField>

              <FormField label="Reason">
                <textarea rows={2} value={reason} onChange={(e) => setReason(e.target.value)} className={cn(inputCls(), TAP_MD, 'resize-none')} />
              </FormField>

              <FormField label="Marriage Certificate (attachment)">
                {existingMarriageCertHref && (
                  <div className="mb-2 text-xs text-gray-600">
                    Current:{' '}
                    {/* tap-ok: inline prose link mid-sentence ("Current: … — uploading a new file below will replace it.") — a 44px box would break the paragraph */}
                    <a
                      href={existingMarriageCertHref}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="text-blue-600 hover:underline"
                    >
                      view existing attachment
                    </a>
                    {' — uploading a new file below will replace it.'}
                  </div>
                )}
                <EagerUploader
                  name="pl_marriage_cert_url"
                  bucket="movement-documents"
                  folder="guard-movements/marriage_cert"
                  userId={userId}
                  accept=".pdf,.jpg,.jpeg,.png,image/*"
                  capture={undefined}
                  onStateChange={(s) => setCertState({ url: s.urls[0] ?? null, pending: s.pending, hasError: s.hasError })}
                />
              </FormField>

              <FormField label="Notes">
                <textarea rows={2} value={remarks} onChange={(e) => setRemarks(e.target.value)} className={cn(inputCls(), TAP_MD, 'resize-none')} />
              </FormField>
            </div>
          ),
        },
        {
          key: 'screening',
          label: 'PL Screening',
          body: (
            <ScreeningCriteria
              s={screening}
              config={{
                showThirdDay: false,
                showViolationBanner: false,
                guardId: guard.id,
                thirdDayParentMovementId: null,
                leaveType: 'paternity',
                thirdDayCount: null,
                leaveDurationDays: numDays,
                existingTextedAttachmentHref: storedAttachmentHref(editingId, 'scr_texted_attachment_url', initial?.scr_texted_attachment_url),
                existingCalledAttachmentHref: storedAttachmentHref(editingId, 'scr_called_attachment_url', initial?.scr_called_attachment_url),
                existingProofAttachmentHref: storedAttachmentHref(editingId, 'scr_proof_attachment_url', initial?.scr_proof_attachment_url),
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
      ]}
    />
  )
}
