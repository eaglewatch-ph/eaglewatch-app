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
import { TAP_MD, TAP_SELECT_MD } from '@/lib/ui/tap-target'

import { useToday } from '@/lib/datetime/today-context'
import { storedAttachmentHref } from '@/lib/movements/attachment-ref'

export default function UnderInvestigationForm({ guard, detachments, audience, viewerIsAdmin, onClose, onSubmit, availableTypes, onTypeChange, initial, editingId, userId }: MovementFormProps) {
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
  const [shift, setShift] = useState<'DS' | 'NS'>(
    (initial?.shift as 'DS' | 'NS' | undefined) ?? 'DS',
  )
  const [deviation, setDeviation] = useState((initial?.ui_deviation as string | undefined) ?? '')
  const [recommendedReturn, setRecommendedReturn] = useState((initial?.ui_recommended_return_date as string | undefined) ?? '')
  const [supervisorRemarks, setSupervisorRemarks] = useState((initial?.reviewer_notes as string | undefined) ?? '')
  const existingExplanationHref = storedAttachmentHref(editingId, 'ui_explanation_url', initial?.ui_explanation_url)
  const existingIasHref = storedAttachmentHref(editingId, 'ui_ias_url', initial?.ui_ias_url)
  const existingOthersHref = storedAttachmentHref(editingId, 'ui_others_url', initial?.ui_others_url)

  const empty = { url: null as string | null, pending: false, hasError: false }
  const [explState, setExplState] = useState(empty)
  const [iasState, setIasState]   = useState(empty)
  const [othersState, setOthersState] = useState(empty)

  // ── Draft autosave (PWA PR4c) ────────────────────────────────────────────────
  const [draftDismissed, setDraftDismissed] = useState(false)
  const { restored, restoredAt, clear: clearDraft } = useControlledDraft(
    { deviation, supervisorRemarks },
    {
      storageKey: draftKey('mv-under_investigation', userId, guard.id),
      enabled: !!userId && !editingId,
    },
  )
  useEffect(() => {
    if (!restored) return
    if (typeof restored.deviation === 'string') setDeviation(restored.deviation)
    if (typeof restored.supervisorRemarks === 'string') setSupervisorRemarks(restored.supervisorRemarks)
  }, [restored])
  function discardDraft() {
    clearDraft()
    setDeviation('')
    setSupervisorRemarks('')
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
    fd.set('movementType',   'under_investigation')
    fd.set('effectiveDate',  startDate)
    fd.set('expectedReturn', endDate)
    fd.set('shift',          shift)
    fd.set('uiDeviation',    deviation)
    if (recommendedReturn) fd.set('uiRecommendedReturnDate', recommendedReturn)
    fd.set('reviewerNotes',  supervisorRemarks)

    startTransition(async () => {
      const slots = [explState, iasState, othersState]
      if (slots.some((s) => s.pending)) { setError('An attachment is still uploading — wait, then submit.'); return }
      if (slots.some((s) => s.hasError)) { setError('An attachment failed to upload — retry or remove it.'); return }
      if (explState.url)   fd.set('ui_explanation_url', explState.url)
      if (iasState.url)    fd.set('ui_ias_url', iasState.url)
      if (othersState.url) fd.set('ui_others_url', othersState.url)
      const res = await onSubmit(fd)
      if (!res.ok) setError(res.error ?? 'Failed')
      else clearDraft()
    })
  }

  return (
    <FormShell
      movementType="under_investigation"
      banner={restoredAt !== null && !draftDismissed
        ? <RestoredDraftBanner savedAt={restoredAt} onDiscard={discardDraft} />
        : null}
      guardName={guard.full_name}
      guardSubtitle={[guard.guard_code, guard.guard_position].filter(Boolean).join(' · ') || undefined}
      pending={pending}
      canSubmit={![explState, iasState, othersState].some((s) => s.pending || s.hasError)}
      errorMessage={error}
      onClose={onClose}
      onSubmit={submit}
      availableTypes={isEditing ? undefined : availableTypes}
      onTypeChange={onTypeChange}
      inline={isEditing}
      primaryLabel={isEditing ? 'Save Changes' : undefined}
      duplicateCheck={{ guardId: guard.id, effectiveDate: startDate, detachmentId }}
      audienceFootnote={isEditing
        ? 'Editing an existing Under Investigation report. The status is unchanged — change it in the Review section below.'
        : (audience === 'admin' || viewerIsAdmin)
        ? "Admin submissions are auto-acknowledged and update the guard's status immediately."
        : 'Will be forwarded to admin for review. Guard status updates only after admin acknowledges the report.'}
      tabs={[
        {
          key: 'main',
          label: 'Investigation',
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

              <FormField label="Shift" required>
                <select value={shift} onChange={(e) => setShift(e.target.value as 'DS' | 'NS')} className={cn(inputCls(), TAP_SELECT_MD)}>
                  <option value="DS">Day Shift</option>
                  <option value="NS">Night Shift</option>
                </select>
              </FormField>

              <FormField label="Deviation">
                <textarea
                  rows={3}
                  value={deviation}
                  onChange={(e) => setDeviation(e.target.value)}
                  placeholder="e.g. Sleeping on post"
                  className={cn(inputCls(), TAP_MD, 'resize-none')}
                />
              </FormField>

              <FormField label="Date Recommended for Return to Office">
                <input
                  type="date"
                  value={recommendedReturn}
                  onChange={(e) => setRecommendedReturn(e.target.value)}
                  className={cn(inputCls(), TAP_MD)}
                />
              </FormField>

              <FormField label="Supervisor Notes">
                <textarea
                  rows={2}
                  value={supervisorRemarks}
                  onChange={(e) => setSupervisorRemarks(e.target.value)}
                  className={cn(inputCls(), TAP_MD, 'resize-none')}
                />
              </FormField>

              <FormField label="Explanation (attachment)">
                {existingExplanationHref && (
                  <div className="mb-2 text-xs text-gray-600">
                    Current:{' '}
                    {/* tap-ok: inline prose link mid-sentence ("Current: … — uploading a new file below will replace it.") — a 44px box would break the paragraph */}
                    <a href={existingExplanationHref} target="_blank" rel="noopener noreferrer" className="text-blue-600 hover:underline">
                      view existing attachment
                    </a>
                    {' — uploading a new file below will replace it.'}
                  </div>
                )}
                <EagerUploader name="ui_explanation_url" bucket="movement-documents" folder="guard-movements/ui_explanation" userId={userId} accept=".pdf,.jpg,.jpeg,.png,image/*" capture={undefined} onStateChange={(s) => setExplState({ url: s.urls[0] ?? null, pending: s.pending, hasError: s.hasError })} />
              </FormField>

              <FormField label="IAS (attachment)">
                {existingIasHref && (
                  <div className="mb-2 text-xs text-gray-600">
                    Current:{' '}
                    {/* tap-ok: inline prose link mid-sentence ("Current: … — uploading a new file below will replace it.") — a 44px box would break the paragraph */}
                    <a href={existingIasHref} target="_blank" rel="noopener noreferrer" className="text-blue-600 hover:underline">
                      view existing attachment
                    </a>
                    {' — uploading a new file below will replace it.'}
                  </div>
                )}
                <EagerUploader name="ui_ias_url" bucket="movement-documents" folder="guard-movements/ui_ias" userId={userId} accept=".pdf,.jpg,.jpeg,.png,image/*" capture={undefined} onStateChange={(s) => setIasState({ url: s.urls[0] ?? null, pending: s.pending, hasError: s.hasError })} />
              </FormField>

              <FormField label="Others (attachment)">
                {existingOthersHref && (
                  <div className="mb-2 text-xs text-gray-600">
                    Current:{' '}
                    {/* tap-ok: inline prose link mid-sentence ("Current: … — uploading a new file below will replace it.") — a 44px box would break the paragraph */}
                    <a href={existingOthersHref} target="_blank" rel="noopener noreferrer" className="text-blue-600 hover:underline">
                      view existing attachment
                    </a>
                    {' — uploading a new file below will replace it.'}
                  </div>
                )}
                <EagerUploader name="ui_others_url" bucket="movement-documents" folder="guard-movements/ui_others" userId={userId} accept=".pdf,.jpg,.jpeg,.png,image/*" capture={undefined} onStateChange={(s) => setOthersState({ url: s.urls[0] ?? null, pending: s.pending, hasError: s.hasError })} />
              </FormField>
            </div>
          ),
        },
      ]}
    />
  )
}
