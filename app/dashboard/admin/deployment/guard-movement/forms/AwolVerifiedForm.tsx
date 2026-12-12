'use client'

import { useState, useEffect, useTransition } from 'react'
import FormShell, { FormField, inputCls } from './shared/FormShell'
import DetachmentField from './shared/DetachmentField'
import RecalledGuardTab from './shared/RecalledGuardTab'
import ExtendedGuardTab from './shared/ExtendedGuardTab'
import type { MovementFormProps, RecalledGuardData, ExtendedGuardData } from './shared/form-types'
import EagerUploader from '@/components/reports/EagerUploader'
import ExitSubReasonSelect from '@/components/movements/ExitSubReasonSelect'
import { useControlledDraft } from '@/lib/forms/use-controlled-draft'
import { draftKey } from '@/lib/forms/draft-storage'
import RestoredDraftBanner from '@/components/forms/RestoredDraftBanner'
import { cn } from '@/lib/utils'
import { TAP_MD, TAP_SELECT_MD } from '@/lib/ui/tap-target'

import { useToday } from '@/lib/datetime/today-context'
import { storedAttachmentHref } from '@/lib/movements/attachment-ref'

export default function AwolVerifiedForm({ guard, detachments, audience, viewerIsAdmin, onClose, onSubmit, availableTypes, onTypeChange, initial, editingId, userId }: MovementFormProps) {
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
  const [shift, setShift] = useState<'DS' | 'NS'>(
    (initial?.shift as 'DS' | 'NS' | undefined) ?? 'DS',
  )
  const [reason, setReason] = useState((initial?.notes as string | undefined) ?? '')
  const [exitSubReason, setExitSubReason] = useState((initial?.exit_sub_reason as string | undefined) ?? '')
  const [supervisorRemarks, setSupervisorRemarks] = useState((initial?.reviewer_notes as string | undefined) ?? '')
  const [fileState, setFileState] = useState<{ url: string | null; pending: boolean; hasError: boolean }>({ url: null, pending: false, hasError: false })
  const existingAttachmentHref = storedAttachmentHref(editingId, 'awol_attachment_url', initial?.awol_attachment_url)

  const [recalled, setRecalled] = useState<RecalledGuardData>(
    (initial?.recalled_guard_data as RecalledGuardData | undefined) ?? {},
  )
  const [extended, setExtended] = useState<ExtendedGuardData>(
    (initial?.extended_guard_data as ExtendedGuardData | undefined) ?? {},
  )

  // ── Draft autosave (PWA PR4c) ────────────────────────────────────────────────
  const [draftDismissed, setDraftDismissed] = useState(false)
  const { restored, restoredAt, clear: clearDraft } = useControlledDraft(
    { reason, supervisorRemarks, exitSubReason },
    {
      storageKey: draftKey('mv-awol_confirmed', userId, guard.id),
      enabled: !!userId && !editingId,
    },
  )
  useEffect(() => {
    if (!restored) return
    if (typeof restored.reason === 'string') setReason(restored.reason)
    if (typeof restored.supervisorRemarks === 'string') setSupervisorRemarks(restored.supervisorRemarks)
    if (typeof restored.exitSubReason === 'string') setExitSubReason(restored.exitSubReason)
  }, [restored])
  function discardDraft() {
    clearDraft()
    setReason('')
    setSupervisorRemarks('')
    setExitSubReason('')
    setDraftDismissed(true)
  }
  // ── End draft autosave ──────────────────────────────────────────────────────

  function submit() {
    setError(null)
    if (!detachmentId) { setError('Detachment is required'); return }
    if (!startDate)    { setError('Start date is required'); return }

    const fd = new FormData()
    if (editingId) fd.set('id', editingId)
    fd.set('guardId',        guard.id)
    fd.set('detachmentId',   detachmentId)
    fd.set('movementType',   'awol_confirmed')
    fd.set('effectiveDate',  startDate)
    fd.set('shift',          shift)
    fd.set('notes',          reason)
    fd.set('reviewerNotes',  supervisorRemarks)
    // Always sent (not gated on truthiness) so clearing it in edit mode
    // writes NULL via updateMovementTypedFields' nullable-text coercion.
    fd.set('exitSubReason',  exitSubReason)
    if (Object.keys(recalled).length > 0) fd.set('recalledGuardData', JSON.stringify(recalled))
    if (Object.keys(extended).length > 0) fd.set('extendedGuardData', JSON.stringify(extended))

    if (fileState.pending) { setError('Attachment is still uploading — wait, then submit.'); return }
    if (fileState.hasError) { setError('Attachment failed to upload — retry or remove it.'); return }
    if (fileState.url) fd.set('awol_attachment_url', fileState.url)

    startTransition(async () => {
      const res = await onSubmit(fd)
      if (!res.ok) setError(res.error ?? 'Failed')
      else clearDraft()
    })
  }

  return (
    <FormShell
      movementType="awol_confirmed"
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
        ? 'Editing an existing AWOL (Verified) report. The status is unchanged — change it in the Review section below.'
        : (audience === 'admin' || viewerIsAdmin)
        ? "Admin submissions are auto-acknowledged and update the guard's status immediately."
        : 'Will be forwarded to admin for review. Guard status updates only after admin acknowledges the report.'}
      tabs={[
        {
          key: 'main',
          label: 'AWOL details',
          body: (
            <div className="space-y-3">
              <DetachmentField detachments={detachments} value={detachmentId} onChange={setDetachmentId} label="Detachment" required />

              <FormField label="Start Date" required>
                <input type="date" value={startDate} onChange={(e) => setStartDate(e.target.value)} className={cn(inputCls(), TAP_MD)} />
              </FormField>

              <FormField label="Shift" required>
                <select
                  value={shift}
                  onChange={(e) => setShift(e.target.value as 'DS' | 'NS')}
                  className={cn(inputCls(), TAP_SELECT_MD)}
                >
                  <option value="DS">Day Shift</option>
                  <option value="NS">Night Shift</option>
                </select>
              </FormField>

              <FormField label="Reason">
                <textarea
                  rows={3}
                  value={reason}
                  onChange={(e) => setReason(e.target.value)}
                  placeholder="e.g. At around 0601 hours SG Bakelo informed thru text message that he cannot report to his schedule duty…"
                  className={cn(inputCls(), TAP_MD, 'resize-none')}
                />
              </FormField>

              {/* The reason the guard GAVE, if any surfaced at confirmation —
                  carried onto the awol_permanent movement if the case
                  escalates, which is what feeds the Experience analytics. */}
              <ExitSubReasonSelect value={exitSubReason} onChange={setExitSubReason} />

              <FormField label="Supervisor Notes">
                <textarea
                  rows={2}
                  value={supervisorRemarks}
                  onChange={(e) => setSupervisorRemarks(e.target.value)}
                  className={cn(inputCls(), TAP_MD, 'resize-none')}
                />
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
                  name="awol_attachment_url"
                  bucket="movement-documents"
                  folder="guard-movements/awol_attachment"
                  userId={userId}
                  accept=".pdf,.jpg,.jpeg,.png,image/*"
                  capture={undefined}
                  onStateChange={(s) => setFileState({ url: s.urls[0] ?? null, pending: s.pending, hasError: s.hasError })}
                />
              </FormField>
            </div>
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
