'use client'

import { useState, useEffect, useTransition } from 'react'
import FormShell, { FormField, FormGrid2, inputCls } from './shared/FormShell'
import DetachmentField from './shared/DetachmentField'
import ProfileFacts from './shared/ProfileFacts'
import { daysInclusive } from './shared/form-validation'
import type { MovementFormProps } from './shared/form-types'
import EagerUploader from '@/components/reports/EagerUploader'
import { useControlledDraft } from '@/lib/forms/use-controlled-draft'
import { draftKey } from '@/lib/forms/draft-storage'
import RestoredDraftBanner from '@/components/forms/RestoredDraftBanner'
import { cn } from '@/lib/utils'
import { TAP_MD } from '@/lib/ui/tap-target'

import { useToday } from '@/lib/datetime/today-context'
import { storedAttachmentHref } from '@/lib/movements/attachment-ref'

export default function VacationLeaveForm({ guard, detachments, audience, viewerIsAdmin, onClose, onSubmit, availableTypes, onTypeChange, initial, editingId, userId }: MovementFormProps) {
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
  const [location, setLocation]   = useState((initial?.vl_location_during_leave as string | undefined) ?? '')
  const [fileState, setFileState] = useState<{ url: string | null; pending: boolean; hasError: boolean }>({ url: null, pending: false, hasError: false })
  const existingProofTicketHref = storedAttachmentHref(editingId, 'vl_proof_ticket_url', initial?.vl_proof_ticket_url)
  const [remarks, setRemarks]     = useState((initial?.reviewer_notes as string | undefined) ?? '')

  const numDays = daysInclusive(startDate, endDate)

  // ── Draft autosave (PWA PR4c) ────────────────────────────────────────────────
  const [draftDismissed, setDraftDismissed] = useState(false)
  const { restored, restoredAt, clear: clearDraft } = useControlledDraft(
    { reason, location, remarks },
    {
      storageKey: draftKey('mv-on_vacation_leave', userId, guard.id),
      enabled: !!userId && !editingId,
    },
  )
  useEffect(() => {
    if (!restored) return
    if (typeof restored.reason === 'string') setReason(restored.reason)
    if (typeof restored.location === 'string') setLocation(restored.location)
    if (typeof restored.remarks === 'string') setRemarks(restored.remarks)
  }, [restored])
  function discardDraft() {
    clearDraft()
    setReason('')
    setLocation('')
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
    fd.set('movementType',   'on_vacation_leave')
    fd.set('effectiveDate',  startDate)
    fd.set('expectedReturn', endDate)
    fd.set('notes',          reason)
    fd.set('vlLocationDuringLeave', location)
    fd.set('reviewerNotes',  remarks)

    if (fileState.pending) { setError('Attachment is still uploading — wait, then submit.'); return }
    if (fileState.hasError) { setError('Attachment failed to upload — retry or remove it.'); return }
    if (fileState.url) fd.set('vl_proof_ticket_url', fileState.url)

    startTransition(async () => {
      const res = await onSubmit(fd)
      if (!res.ok) setError(res.error ?? 'Failed')
      else clearDraft()
    })
  }

  return (
    <FormShell
      movementType="on_vacation_leave"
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
        ? 'Editing an existing Vacation Leave report. The status is unchanged — change it in the Review section below.'
        : (audience === 'admin' || viewerIsAdmin)
        ? "Admin submissions are auto-acknowledged and update the guard's status immediately."
        : 'Will be forwarded to admin for review. Guard status updates only after admin acknowledges the report.'}
      tabs={[
        {
          key: 'main',
          label: 'Vacation Leave',
          body: (
            <div className="space-y-3">
              <ProfileFacts guardId={guard.id} />

              <DetachmentField detachments={detachments} value={detachmentId} onChange={setDetachmentId} label="Detachment" required />

              <FormGrid2>
                <FormField label="Start Date" required>
                  <input type="date" value={startDate} onChange={(e) => setStartDate(e.target.value)} className={cn(inputCls(), TAP_MD)} />
                </FormField>
                <FormField label="End Date" required>
                  <input type="date" value={endDate} onChange={(e) => setEndDate(e.target.value)} className={cn(inputCls(), TAP_MD)} />
                </FormField>
              </FormGrid2>

              <FormField label="No. of Days">
                <input
                  type="text"
                  value={numDays > 0 ? `${numDays} day${numDays === 1 ? '' : 's'}` : '—'}
                  readOnly
                  className={cn(inputCls(), TAP_MD, 'bg-gray-50 text-gray-700')}
                />
              </FormField>

              <FormField label="Reason">
                <textarea rows={2} value={reason} onChange={(e) => setReason(e.target.value)} className={cn(inputCls(), TAP_MD, 'resize-none')} />
              </FormField>

              <FormField label="Location During Leave">
                <input type="text" value={location} onChange={(e) => setLocation(e.target.value)} placeholder="e.g. Province, City, Hotel" className={cn(inputCls(), TAP_MD)} />
              </FormField>

              <FormField label="Proof Ticket (Outgoing/Return)">
                {existingProofTicketHref && (
                  <div className="mb-2 text-xs text-gray-600">
                    Current:{' '}
                    {/* tap-ok: inline prose link mid-sentence ("Current: … — uploading a new file below will replace it.") — a 44px box would break the paragraph */}
                    <a
                      href={existingProofTicketHref}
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
                  name="vl_proof_ticket_url"
                  bucket="movement-documents"
                  folder="guard-movements/proof_ticket"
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
