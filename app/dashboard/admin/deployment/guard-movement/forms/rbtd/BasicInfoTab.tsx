'use client'

import { FormField, FormGrid2, inputCls } from '../shared/FormShell'
import DetachmentField from '../shared/DetachmentField'
import type { ActiveLeave } from './types'
import { Checkbox } from '@/components/ui/checkbox'
import InlineFieldError from '@/components/forms/InlineFieldError'
import { TAP_MD, TAP_SELECT_MD, TAP_SLOP_FIXED_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'

// Tab 1 of the Request Back to Duty form. Pure presentational — all state
// + setters come from the parent (RequestBackToDutyForm). Mechanical
// extraction from the parent file; no behavior change.
export default function BasicInfoTab({
  // Parent-managed form state
  detachmentId,
  setDetachmentId,
  detachments,
  dutyCountBefore,
  setDutyCountBefore,
  slEl30dCount,
  sameTypeCount30d,
  sameTypeLabel,
  requestDate,
  setRequestDate,
  recommendation,
  setRecommendation,
  reason,
  setReason,
  // Derived banners — computed in parent, displayed here
  activeLeave,
  thirdDayCount,
  uniformPpeOk,
  setUniformPpeOk,
  groomingOk,
  setGroomingOk,
  // Autofill error state + retry
  autofillErrors,
  refetchAutofills,
}: {
  detachmentId: string
  setDetachmentId: (v: string) => void
  detachments: { id: string; name: string }[]
  dutyCountBefore: string
  setDutyCountBefore: (v: string) => void
  slEl30dCount: number | null
  sameTypeCount30d: number
  sameTypeLabel: string
  requestDate: string
  setRequestDate: (v: string) => void
  recommendation: 'back_to_duty' | 'do_not_return'
  setRecommendation: (v: 'back_to_duty' | 'do_not_return') => void
  reason: string
  setReason: (v: string) => void
  activeLeave: ActiveLeave
  thirdDayCount: number | null
  uniformPpeOk: boolean
  setUniformPpeOk: (v: boolean) => void
  groomingOk: boolean
  setGroomingOk: (v: boolean) => void
  autofillErrors: { dutyCount?: string | null; sameType?: string | null; slEl?: string | null }
  refetchAutofills: () => void
}) {
  return (
    <div className="space-y-3">
      {activeLeave === null && thirdDayCount !== null && (
        <div className="rounded-md border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-800">
          No active SL / EL / Paternity / Maternity leave found for this guard.
        </div>
      )}

      <DetachmentField detachments={detachments} value={detachmentId} onChange={setDetachmentId} label="Detachment" required />

      <FormField label="No. of Duty Before Leave">
        <input type="text" value={dutyCountBefore} onChange={(e) => setDutyCountBefore(e.target.value)} placeholder="e.g. 1 DAY" className={cn(inputCls(), TAP_MD)} />
        <InlineFieldError message={autofillErrors.dutyCount} onRetry={refetchAutofills} />
      </FormField>

      <div className="grid grid-cols-2 gap-3">
        <div>
          <label className="text-xs font-medium text-gray-600">SL+EL past 30 days</label>
          <div className="mt-1 rounded border border-gray-200 bg-gray-50 px-3 py-1.5 text-sm text-gray-500">
            {slEl30dCount ?? '…'} <span className="text-xs">· auto</span>
          </div>
          <InlineFieldError message={autofillErrors.slEl} onRetry={refetchAutofills} />
        </div>
        <div>
          <label className="text-xs font-medium text-gray-600">
            {sameTypeLabel}
          </label>
          <div className="mt-1 rounded border border-gray-200 bg-gray-50 px-3 py-1.5 text-sm text-gray-500">
            {sameTypeCount30d} <span className="text-xs">· auto</span>
          </div>
          <InlineFieldError message={autofillErrors.sameType} onRetry={refetchAutofills} />
        </div>
      </div>

      <FormGrid2>
        <FormField label="Date Requested" required>
          <input type="date" value={requestDate} onChange={(e) => setRequestDate(e.target.value)} className={cn(inputCls(), TAP_MD)} />
        </FormField>
        <FormField label="Recommendation" required>
          <select value={recommendation} onChange={(e) => setRecommendation(e.target.value as 'back_to_duty' | 'do_not_return')} className={cn(inputCls(), TAP_SELECT_MD)}>
            <option value="back_to_duty">Back to Duty</option>
            <option value="do_not_return">Do Not Return</option>
          </select>
        </FormField>
      </FormGrid2>

      <div className="space-y-2 pt-3 border-t border-gray-100">
        <p className="text-xs font-semibold uppercase tracking-wider text-gray-500">
          Return-to-Work Readiness
        </p>
        {/* The label IS the 44px target — a hit slop on the 16px glyph would
            overlap its neighbour at this `space-y-2` (tap-target.ts trap 5). */}
        <label className={cn(TAP_MD, 'flex items-center gap-2 text-sm')}>
          <Checkbox
            className={TAP_SLOP_FIXED_MD}
            checked={uniformPpeOk}
            onCheckedChange={(v) => setUniformPpeOk(v === true)}
          />
          Complete uniform &amp; PPE
        </label>
        <label className={cn(TAP_MD, 'flex items-center gap-2 text-sm')}>
          <Checkbox
            className={TAP_SLOP_FIXED_MD}
            checked={groomingOk}
            onCheckedChange={(v) => setGroomingOk(v === true)}
          />
          Proper haircut and facial hair
        </label>
      </div>

      <FormField label="Remarks">
        <textarea rows={3} value={reason} onChange={(e) => setReason(e.target.value)} className={cn(inputCls(), TAP_MD, 'resize-none')} />
      </FormField>
    </div>
  )
}
