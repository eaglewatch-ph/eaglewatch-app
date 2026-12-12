'use client'

import type { ExtendedGuardData } from './form-types'
import { FormField, FormGrid2, inputCls } from './FormShell'
import { cn } from '@/lib/utils'
import { TAP_MD, TAP_SELECT_MD } from '@/lib/ui/tap-target'

// Tab body: outgoing guard who stayed past their regular duty to cover.
// Stored as extended_guard_data jsonb on the parent row.

export default function ExtendedGuardTab({
  value,
  onChange,
}: {
  value: ExtendedGuardData
  onChange: (next: ExtendedGuardData) => void
}) {
  const set = (k: keyof ExtendedGuardData, v: any) => onChange({ ...value, [k]: v })

  return (
    <div className="space-y-3">
      <p className="text-xs text-gray-500 leading-snug">
        Optional. Fill out only if an outgoing guard was extended past their regular shift to cover.
      </p>

      <FormField label="Outgoing Guard Name">
        <input
          type="text"
          value={value.guard_name ?? ''}
          onChange={(e) => set('guard_name', e.target.value)}
          placeholder="e.g. SG Sepuba, Dipule"
          className={cn(inputCls(), TAP_MD)}
        />
      </FormField>

      <FormGrid2>
        <FormField label="Shift">
          <select
            value={value.shift ?? ''}
            onChange={(e) => set('shift', e.target.value || undefined)}
            className={cn(inputCls(), TAP_SELECT_MD)}
          >
            <option value="">—</option>
            <option value="DS">Day Shift</option>
            <option value="NS">Night Shift</option>
          </select>
        </FormField>
        <FormField label="Post Assigned">
          <input
            type="text"
            value={value.post_assigned ?? ''}
            onChange={(e) => set('post_assigned', e.target.value)}
            placeholder="e.g. BPO 5 Roving Guard"
            className={cn(inputCls(), TAP_MD)}
          />
        </FormField>
        <FormField label="End Time of Regular Duty">
          <input
            type="text"
            value={value.end_time_regular_duty ?? ''}
            onChange={(e) => set('end_time_regular_duty', e.target.value)}
            placeholder="e.g. 0600hrs"
            className={cn(inputCls(), TAP_MD)}
          />
        </FormField>
        <FormField label="Time Out">
          <input
            type="text"
            value={value.time_out ?? ''}
            onChange={(e) => set('time_out', e.target.value)}
            placeholder="e.g. 1800hrs"
            className={cn(inputCls(), TAP_MD)}
          />
        </FormField>
        <FormField label="No. of Hours Extended">
          <input
            type="text"
            value={value.no_of_hours_extended ?? ''}
            onChange={(e) => set('no_of_hours_extended', e.target.value)}
            placeholder="e.g. 4H or N/A"
            className={cn(inputCls(), TAP_MD)}
          />
        </FormField>
      </FormGrid2>
    </div>
  )
}
