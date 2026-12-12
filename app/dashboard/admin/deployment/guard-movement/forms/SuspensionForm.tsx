'use client'

import { useState, useEffect, useTransition } from 'react'
import FormShell, { FormField, FormGrid2, inputCls } from './shared/FormShell'
import DetachmentField from './shared/DetachmentField'
import { daysInclusive } from './shared/form-validation'
import type { MovementFormProps } from './shared/form-types'
import { useControlledDraft } from '@/lib/forms/use-controlled-draft'
import { draftKey } from '@/lib/forms/draft-storage'
import RestoredDraftBanner from '@/components/forms/RestoredDraftBanner'
import { cn } from '@/lib/utils'
import { TAP_MD, TAP_SELECT_MD } from '@/lib/ui/tap-target'

import { useToday } from '@/lib/datetime/today-context'

export default function SuspensionForm({ guard, detachments, audience, viewerIsAdmin, onClose, onSubmit, availableTypes, onTypeChange, initial, editingId, userId }: MovementFormProps) {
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
  const [deviation, setDeviation] = useState((initial?.susp_deviation as string | undefined) ?? '')
  const [returnAfter, setReturnAfter] = useState<'return' | 'do_not_return'>(
    initial?.susp_return_after === false ? 'do_not_return' : 'return',
  )
  const [remarks, setRemarks] = useState((initial?.notes as string | undefined) ?? '')

  const numDays = daysInclusive(startDate, endDate)

  // ── Draft autosave (PWA PR4c) ────────────────────────────────────────────────
  const [draftDismissed, setDraftDismissed] = useState(false)
  const { restored, restoredAt, clear: clearDraft } = useControlledDraft(
    { deviation, remarks },
    {
      storageKey: draftKey('mv-suspended', userId, guard.id),
      enabled: !!userId && !editingId,
    },
  )
  useEffect(() => {
    if (!restored) return
    if (typeof restored.deviation === 'string') setDeviation(restored.deviation)
    if (typeof restored.remarks === 'string') setRemarks(restored.remarks)
  }, [restored])
  function discardDraft() {
    clearDraft()
    setDeviation('')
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
    if (!deviation.trim()) { setError('Deviation is required'); return }

    const fd = new FormData()
    if (editingId) fd.set('id', editingId)
    fd.set('guardId',        guard.id)
    fd.set('detachmentId',   detachmentId)
    fd.set('movementType',   'suspended')
    fd.set('effectiveDate',  startDate)
    fd.set('expectedReturn', endDate)
    fd.set('suspDeviation',  deviation)
    fd.set('suspReturnAfter', returnAfter === 'return' ? '1' : '0')
    fd.set('notes',           remarks)

    startTransition(async () => {
      const res = await onSubmit(fd)
      if (!res.ok) setError(res.error ?? 'Failed')
      else clearDraft()
    })
  }

  return (
    <FormShell
      movementType="suspended"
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
        ? 'Editing an existing Suspension report. The status is unchanged — change it in the Review section below.'
        : (audience === 'admin' || viewerIsAdmin)
        ? "Admin submissions are auto-acknowledged and update the guard's status immediately."
        : 'Suspensions are admin-only — this form should not be reachable from the supervisor portal.'}
      tabs={[
        {
          key: 'main',
          label: 'Suspension',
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

              <FormField label="No. of Days">
                <input
                  type="text"
                  value={numDays > 0 ? `${numDays} day${numDays === 1 ? '' : 's'}` : '—'}
                  readOnly
                  className={cn(inputCls(), TAP_MD, 'bg-gray-50 text-gray-700')}
                />
              </FormField>

              <FormField label="Deviation" required>
                <textarea
                  rows={3}
                  value={deviation}
                  onChange={(e) => setDeviation(e.target.value)}
                  placeholder="e.g. Sleeping on post"
                  className={cn(inputCls(), TAP_MD, 'resize-none')}
                />
              </FormField>

              <FormField label="Return / Do Not Return" required>
                <select
                  value={returnAfter}
                  onChange={(e) => setReturnAfter(e.target.value as 'return' | 'do_not_return')}
                  className={cn(inputCls(), TAP_SELECT_MD)}
                >
                  <option value="return">Return after suspension</option>
                  <option value="do_not_return">Do not return</option>
                </select>
              </FormField>

              <FormField label="Notes">
                <textarea
                  rows={2}
                  value={remarks}
                  onChange={(e) => setRemarks(e.target.value)}
                  className={cn(inputCls(), TAP_MD, 'resize-none')}
                />
              </FormField>
            </div>
          ),
        },
      ]}
    />
  )
}
