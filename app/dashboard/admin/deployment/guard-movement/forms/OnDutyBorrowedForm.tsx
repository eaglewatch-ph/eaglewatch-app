'use client'

import { useState, useEffect, useTransition } from 'react'
import FormShell, { FormField, FormGrid2, inputCls } from './shared/FormShell'
import DetachmentField from './shared/DetachmentField'
import type { MovementFormProps } from './shared/form-types'
import { useControlledDraft } from '@/lib/forms/use-controlled-draft'
import { draftKey } from '@/lib/forms/draft-storage'
import RestoredDraftBanner from '@/components/forms/RestoredDraftBanner'
import { cn } from '@/lib/utils'
import { TAP_MD } from '@/lib/ui/tap-target'

import { useToday } from '@/lib/datetime/today-context'

export default function OnDutyBorrowedForm({ guard, detachments, audience, viewerIsAdmin, onClose, onSubmit, availableTypes, onTypeChange, initial, editingId, userId }: MovementFormProps) {
  const [pending, startTransition] = useTransition()
  const [error, setError] = useState<string | null>(null)

  const isEditing = !!editingId

  const [detachmentId, setDetachmentId] = useState(
    (initial?.detachment_id as string | undefined) ?? guard.detachment_id ?? '',
  )
  const [borrowedToId, setBorrowedToId] = useState(
    (initial?.borrowed_to_detachment_id as string | undefined) ?? '',
  )
  const today = useToday()
  const [startDate, setStartDate] = useState(
    (initial?.effective_date as string | undefined) ?? today,
  )
  const [endDate, setEndDate]     = useState((initial?.expected_return as string | undefined) ?? '')
  const [reason, setReason]       = useState((initial?.notes as string | undefined) ?? '')
  const [remarks, setRemarks]     = useState((initial?.reviewer_notes as string | undefined) ?? '')

  // ── Draft autosave (PWA PR4c) ────────────────────────────────────────────────
  const [draftDismissed, setDraftDismissed] = useState(false)
  const { restored, restoredAt, clear: clearDraft } = useControlledDraft(
    { reason, remarks },
    {
      storageKey: draftKey('mv-on_duty_borrowed', userId, guard.id),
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
    if (!detachmentId) { setError('Home detachment is required'); return }
    if (!borrowedToId) { setError('Borrowed-by detachment is required'); return }
    if (borrowedToId === detachmentId) { setError('Borrowed-by detachment must differ from home detachment'); return }
    if (!startDate)    { setError('Start date is required'); return }
    if (!endDate)      { setError('End date is required'); return }
    if (endDate < startDate) { setError('End date must be on or after start date'); return }

    const fd = new FormData()
    if (editingId) fd.set('id', editingId)
    fd.set('guardId',        guard.id)
    fd.set('detachmentId',   detachmentId)
    fd.set('movementType',   'on_duty_borrowed')
    fd.set('effectiveDate',  startDate)
    fd.set('expectedReturn', endDate)
    fd.set('notes',          reason)
    fd.set('reviewerNotes',  remarks)
    fd.set('borrowedToDetachmentId', borrowedToId)

    startTransition(async () => {
      const res = await onSubmit(fd)
      if (!res.ok) setError(res.error ?? 'Failed')
      else clearDraft()
    })
  }

  return (
    <FormShell
      movementType="on_duty_borrowed"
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
      audienceFootnote={isEditing
        ? 'Editing an existing On Duty (Borrowed) report. The status is unchanged — change it in the Review section below.'
        : (audience === 'admin' || viewerIsAdmin)
        ? "Admin submissions are auto-acknowledged and update the guard's status immediately."
        : 'Will be forwarded to admin for review. Guard status updates only after admin acknowledges the report.'}
      tabs={[
        {
          key: 'main',
          label: 'On Duty - Borrowed',
          body: (
            <div className="space-y-3">
              <DetachmentField detachments={detachments} value={detachmentId} onChange={setDetachmentId} label="Home Detachment" required />

              <DetachmentField detachments={detachments} value={borrowedToId} onChange={setBorrowedToId} label="Borrowed by Detachment" required />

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
