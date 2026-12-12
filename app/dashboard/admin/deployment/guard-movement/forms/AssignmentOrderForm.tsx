'use client'

import { useState, useEffect, useTransition } from 'react'
import FormShell, { FormField, FormGrid2, inputCls } from './shared/FormShell'
import DetachmentField from './shared/DetachmentField'
import type { MovementFormProps } from './shared/form-types'
import { createAOLikeMovement } from '../actions'
import { useControlledDraft } from '@/lib/forms/use-controlled-draft'
import { draftKey } from '@/lib/forms/draft-storage'
import RestoredDraftBanner from '@/components/forms/RestoredDraftBanner'
import RehireFlagWarning from '@/components/awol/RehireFlagWarning'
import TrainingEligibilityWarning from '@/components/training/TrainingEligibilityWarning'
import { cn } from '@/lib/utils'
import { TAP_MD, TAP_SELECT_MD } from '@/lib/ui/tap-target'

import { useToday } from '@/lib/datetime/today-context'

const PLACEMENT_HINT = 'Choose where the guard should be posted now'

// Used for assignment_order / for_interview / for_ojt — the registry wraps
// this with a fixed movementType and supplies the sensible label.
export default function AssignmentOrderForm({
  guard,
  detachments,
  audience,
  onClose,
  onSubmit,
  availableTypes,
  onTypeChange,
  movementType,
  initial,
  editingId,
  userId,
}: MovementFormProps & { movementType: 'assignment_order' | 'for_interview' | 'for_ojt' }) {
  const [pending, startTransition] = useTransition()
  const [error, setError] = useState<string | null>(null)

  const isEditing = !!editingId

  // Review-placement mode (#1907, opened from a loan return check): the guard's CURRENT detachment is not a decision, so the
  // destination starts blank and the form refuses to submit until the admin picks one. Ordinary Assignment Orders keep the default.
  const reviewPlacement = initial?.review_placement === true && !isEditing
  const [detachmentId, setDetachmentId] = useState(
    reviewPlacement ? '' : ((initial?.detachment_id as string | undefined) ?? guard.detachment_id ?? ''),
  )
  const today = useToday()
  const [reportDate, setReportDate] = useState(
    (initial?.effective_date as string | undefined) ?? today,
  )
  // ao_report_time is stored as "HH:MM" or "HH:MM:SS" — slice to HH:MM for the input.
  const [reportTime, setReportTime] = useState(
    ((initial?.ao_report_time as string | undefined) ?? '06:00').slice(0, 5),
  )
  const [shift, setShift] = useState<'DS' | 'NS'>(
    (initial?.ao_shift as 'DS' | 'NS' | undefined) ?? 'DS',
  )
  const [notes, setNotes] = useState((initial?.notes as string | undefined) ?? '')
  const [faKind,     setFaKind]     = useState((initial?.ao_firearm_kind as string | undefined) ?? '')
  const [faMakeCal,  setFaMakeCal]  = useState((initial?.ao_firearm_make_cal as string | undefined) ?? '')
  const [faSerial,   setFaSerial]   = useState((initial?.ao_firearm_serial as string | undefined) ?? '')
  const [faValidity, setFaValidity] = useState((initial?.ao_firearm_lic_validity as string | undefined) ?? '')

  // ── Draft autosave (PWA PR4c) ────────────────────────────────────────────────
  // formId includes movementType since this component handles 3 types (AO/interview/OJT).
  const [draftDismissed, setDraftDismissed] = useState(false)
  const { restored, restoredAt, clear: clearDraft } = useControlledDraft(
    { notes },
    {
      storageKey: draftKey(`mv-${movementType}`, userId, guard.id),
      enabled: !!userId && !editingId,
    },
  )
  useEffect(() => {
    if (!restored) return
    if (typeof restored.notes === 'string') setNotes(restored.notes)
  }, [restored])
  function discardDraft() {
    clearDraft()
    setNotes('')
    setDraftDismissed(true)
  }
  // ── End draft autosave ──────────────────────────────────────────────────────

  function submit(openPrint: boolean) {
    setError(null)
    if (!detachmentId) { setError(reviewPlacement ? PLACEMENT_HINT : 'Detachment is required'); return }
    if (!reportDate)   { setError('Report date is required'); return }
    if (!reportTime)   { setError('Time of duty is required'); return }
    if (!shift)        { setError('Shift is required'); return }

    if (isEditing) {
      // Edit path — update the existing row via updateMovementTypedFields.
      // ao_control_no is read-only (assigned at creation); we update report time,
      // shift, detachment, effective date, and notes only.
      const fd = new FormData()
      fd.set('id',            editingId)
      fd.set('guardId',       guard.id)
      fd.set('detachmentId',  detachmentId)
      fd.set('movementType',  movementType)
      fd.set('effectiveDate', reportDate)
      fd.set('aoReportTime',  reportTime)
      fd.set('aoShift',       shift)
      fd.set('notes',         notes)
      fd.set('aoFirearmKind',        faKind)
      fd.set('aoFirearmMakeCal',     faMakeCal)
      fd.set('aoFirearmSerial',      faSerial)
      fd.set('aoFirearmLicValidity', faValidity)
      startTransition(async () => {
        const res = await onSubmit(fd)
        if (!res.ok) setError(res.error ?? 'Failed')
        else clearDraft()
      })
      return
    }

    const fd = new FormData()
    fd.set('guardId',      guard.id)
    fd.set('detachmentId', detachmentId)
    fd.set('movementType', movementType)
    fd.set('reportDate',   reportDate)
    fd.set('reportTime',   reportTime)
    fd.set('shift',        shift)
    fd.set('soundedOff',   '0')     // typed form skips sounded-off; admin can edit later
    fd.set('remarks',      notes)   // createAOLikeMovement reads this key
    fd.set('aoFirearmKind',        faKind)
    fd.set('aoFirearmMakeCal',     faMakeCal)
    fd.set('aoFirearmSerial',      faSerial)
    fd.set('aoFirearmLicValidity', faValidity)

    startTransition(async () => {
      // Route through createAOLikeMovement so the row gets ao_report_time /
      // ao_shift / control_no like the admin's printable AO.
      const res = await createAOLikeMovement(fd)
      if (!res.ok) { setError(res.error ?? 'Failed'); return }
      clearDraft()
      // Hand back to the modal's onSubmit so it shows the toast / closes /
      // refreshes the parent. We synthesize a success result.
      const wrapped = await onSubmit(new FormData())
      // Open the print page only when the admin chose Save & Print.
      if (openPrint && audience === 'admin' && res.id) {
        window.open(`/dashboard/admin/deployment/guard-movement/${res.id}/print`, '_blank')
      }
      // If wrapped failed for some reason, keep the modal open with the error.
      if (!wrapped.ok) setError(wrapped.error ?? null)
    })
  }

  // Show control number as read-only info when editing.
  const controlNo = initial?.ao_control_no as string | undefined

  return (
    <FormShell
      movementType={movementType}
      banner={restoredAt !== null && !draftDismissed
        ? <RestoredDraftBanner savedAt={restoredAt} onDiscard={discardDraft} />
        : null}
      guardName={guard.full_name}
      guardSubtitle={[guard.guard_code, guard.guard_position].filter(Boolean).join(' \xb7 ') || undefined}
      pending={pending}
      errorMessage={error}
      onClose={onClose}
      primaryLabel={isEditing ? 'Save Changes' : 'Save'}
      onSubmit={() => submit(false)}
      onSecondarySubmit={(!isEditing && audience === 'admin') ? () => submit(true) : undefined}
      secondaryLabel="Save & Print"
      availableTypes={isEditing ? undefined : availableTypes}
      onTypeChange={onTypeChange}
      inline={isEditing}
      duplicateCheck={{ guardId: guard.id, effectiveDate: reportDate, detachmentId }}
      audienceFootnote={isEditing
        ? 'Editing an existing Assignment Order report. The status is unchanged — change it in the Review section below.'
        : movementType === 'assignment_order'
          ? "Save records the order and updates the guard's status. Save & Print also opens the printable Assignment Order."
          : movementType === 'for_interview'
            ? 'Save records the order. Save & Print also opens the printable Interview Order.'
            : 'Save records the order. Save & Print also opens the printable OJT Order.'
      }
      tabs={[
        {
          key: 'main',
          label: 'Order details',
          body: (
            <div className="space-y-3">
              <RehireFlagWarning guardId={guard.id} guardName={guard.full_name} />
              {movementType === 'assignment_order' && (
                <TrainingEligibilityWarning guardId={guard.id} guardName={guard.full_name} />
              )}

              {isEditing && controlNo && (
                <div className="rounded-md border border-gray-200 bg-gray-50 px-3 py-2 text-xs text-gray-700">
                  <span className="font-semibold">Control No:</span>{' '}{controlNo}
                  {' '}(read-only — assigned at creation)
                </div>
              )}

              <DetachmentField
                detachments={detachments}
                value={detachmentId}
                onChange={setDetachmentId}
                label="Detachment"
                required
                reviewStatus={isEditing ? ((initial?.review_status as string | undefined) ?? null) : null}
              />
              {reviewPlacement && !detachmentId && <p className="-mt-2 text-xs text-amber-700">{PLACEMENT_HINT}</p>}

              <FormGrid2>
                <FormField label="Report Date" required>
                  <input type="date" value={reportDate} onChange={(e) => setReportDate(e.target.value)} className={cn(inputCls(), TAP_MD)} />
                </FormField>
                <FormField label="Time of Duty" required>
                  <input type="time" value={reportTime} onChange={(e) => setReportTime(e.target.value)} className={cn(inputCls(), TAP_MD)} />
                </FormField>
              </FormGrid2>

              <FormField label="Shift" required>
                <select value={shift} onChange={(e) => setShift(e.target.value as 'DS' | 'NS')} className={cn(inputCls(), TAP_SELECT_MD)}>
                  <option value="DS">Day Shift</option>
                  <option value="NS">Night Shift</option>
                </select>
              </FormField>

              <FormField label="Notes">
                <textarea
                  rows={3}
                  value={notes}
                  onChange={(e) => setNotes(e.target.value)}
                  className={cn(inputCls(), TAP_MD, 'resize-none')}
                />
              </FormField>

              <details className="rounded-md border border-gray-200 bg-gray-50 px-3 py-2">
                <summary className="cursor-pointer text-xs font-medium text-gray-700 select-none">
                  Firearm details (armed posts only)
                </summary>
                <p className="mt-1 text-[11px] text-gray-500">
                  Leave blank for unarmed posts — the Duty Detail Order shows dashes.
                </p>
                <div className="mt-2 grid grid-cols-2 gap-2">
                  <FormField label="Kind">
                    <input type="text" value={faKind} onChange={(e) => setFaKind(e.target.value)} className={cn(inputCls(), TAP_MD)} />
                  </FormField>
                  <FormField label="Make / Cal">
                    <input type="text" value={faMakeCal} onChange={(e) => setFaMakeCal(e.target.value)} className={cn(inputCls(), TAP_MD)} />
                  </FormField>
                  <FormField label="FAs Serial #">
                    <input type="text" value={faSerial} onChange={(e) => setFaSerial(e.target.value)} className={cn(inputCls(), TAP_MD)} />
                  </FormField>
                  <FormField label="FAs Lic. Validity">
                    <input type="text" value={faValidity} onChange={(e) => setFaValidity(e.target.value)} className={cn(inputCls(), TAP_MD)} />
                  </FormField>
                </div>
              </details>
            </div>
          ),
        },
      ]}
    />
  )
}
