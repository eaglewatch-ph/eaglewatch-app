'use client'

import { useState, useEffect, useTransition } from 'react'
import FormShell, { FormField, FormGrid2, inputCls } from './shared/FormShell'
import DetachmentField from './shared/DetachmentField'
import type { MovementFormProps } from './shared/form-types'
import EagerUploader from '@/components/reports/EagerUploader'
import { useControlledDraft } from '@/lib/forms/use-controlled-draft'
import { draftKey } from '@/lib/forms/draft-storage'
import RestoredDraftBanner from '@/components/forms/RestoredDraftBanner'
import { cn } from '@/lib/utils'
import { TAP_MD } from '@/lib/ui/tap-target'

import { useToday } from '@/lib/datetime/today-context'
import { storedAttachmentHref } from '@/lib/movements/attachment-ref'

export default function TrainingLeaveForm({ guard, detachments, audience, viewerIsAdmin, onClose, onSubmit, availableTypes, onTypeChange, initial, editingId, userId }: MovementFormProps) {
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
  const [courseType, setCourseType] = useState((initial?.tl_course_type as string | undefined) ?? '')
  const [trainingSchool, setTrainingSchool] = useState((initial?.tl_training_school as string | undefined) ?? '')
  const [remarks, setRemarks] = useState((initial?.reviewer_notes as string | undefined) ?? '')
  const [fileState, setFileState] = useState<{ url: string | null; pending: boolean; hasError: boolean }>({ url: null, pending: false, hasError: false })
  const existingAttachmentHref = storedAttachmentHref(editingId, 'tl_attachment_url', initial?.tl_attachment_url)

  // ── Draft autosave (PWA PR4c) ────────────────────────────────────────────────
  // courseType is a free-text input with default '' — included in snapshot.
  const [draftDismissed, setDraftDismissed] = useState(false)
  const { restored, restoredAt, clear: clearDraft } = useControlledDraft(
    { reason, trainingSchool, courseType, remarks },
    {
      storageKey: draftKey('mv-on_training_leave', userId, guard.id),
      enabled: !!userId && !editingId,
    },
  )
  useEffect(() => {
    if (!restored) return
    if (typeof restored.reason === 'string') setReason(restored.reason)
    if (typeof restored.trainingSchool === 'string') setTrainingSchool(restored.trainingSchool)
    if (typeof restored.courseType === 'string') setCourseType(restored.courseType)
    if (typeof restored.remarks === 'string') setRemarks(restored.remarks)
  }, [restored])
  function discardDraft() {
    clearDraft()
    setReason('')
    setTrainingSchool('')
    setCourseType('')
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

    const fd = new FormData()
    if (editingId) fd.set('id', editingId)
    fd.set('guardId',        guard.id)
    fd.set('detachmentId',   detachmentId)
    fd.set('movementType',   'on_training_leave')
    fd.set('effectiveDate',  startDate)
    fd.set('expectedReturn', endDate)
    fd.set('notes',          reason)
    fd.set('tlCourseType',   courseType)
    fd.set('tlTrainingSchool', trainingSchool)
    fd.set('reviewerNotes',  remarks)

    if (fileState.pending) { setError('Attachment is still uploading — wait, then submit.'); return }
    if (fileState.hasError) { setError('Attachment failed to upload — retry or remove it.'); return }
    if (fileState.url) fd.set('tl_attachment_url', fileState.url)

    startTransition(async () => {
      const res = await onSubmit(fd)
      if (!res.ok) setError(res.error ?? 'Failed')
      else clearDraft()
    })
  }

  return (
    <FormShell
      movementType="on_training_leave"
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
      canSubmit={!fileState.pending && !fileState.hasError}
      duplicateCheck={{ guardId: guard.id, effectiveDate: startDate, detachmentId }}
      audienceFootnote={isEditing
        ? 'Editing an existing Training Leave report. The status is unchanged — change it in the Review section below.'
        : (audience === 'admin' || viewerIsAdmin)
        ? "Admin submissions are auto-acknowledged and update the guard's status immediately."
        : 'Will be forwarded to admin for review. Guard status updates only after admin acknowledges the report.'}
      tabs={[
        {
          key: 'main',
          label: 'Training Leave',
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

              <FormField label="Reason">
                <textarea rows={2} value={reason} onChange={(e) => setReason(e.target.value)} className={cn(inputCls(), TAP_MD, 'resize-none')} />
              </FormField>

              <FormField label="Course Type">
                <input type="text" value={courseType} onChange={(e) => setCourseType(e.target.value)} placeholder="e.g. Re-training, Specialized" className={cn(inputCls(), TAP_MD)} />
              </FormField>

              <FormField label="Training School">
                <input type="text" value={trainingSchool} onChange={(e) => setTrainingSchool(e.target.value)} placeholder="e.g. PSTC, NPTI" className={cn(inputCls(), TAP_MD)} />
              </FormField>

              <FormField label="Attachment">
                {existingAttachmentHref && (
                  <div className="mb-2 text-xs text-gray-600">
                    Current:{' '}
                    {/* tap-ok: inline prose link mid-sentence ("Current: … — uploading a new file below will replace it.") — a 44px box would break the paragraph */}
                    <a
                      href={existingAttachmentHref}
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
                  name="tl_attachment_url"
                  bucket="movement-documents"
                  folder="guard-movements/tl_attachment"
                  userId={userId}
                  accept=".pdf,.jpg,.jpeg,.png,image/*"
                  capture={undefined}
                  onStateChange={(s) => setFileState({ url: s.urls[0] ?? null, pending: s.pending, hasError: s.hasError })}
                />
              </FormField>

              <FormField label="Notes">
                <textarea rows={2} value={remarks} onChange={(e) => setRemarks(e.target.value)} className={cn(inputCls(), TAP_MD, 'resize-none')} />
              </FormField>
            </div>
          ),
        },
      ]}
    />
  )
}
