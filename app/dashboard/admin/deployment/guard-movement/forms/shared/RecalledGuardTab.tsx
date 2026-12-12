'use client'

import type { RecalledGuardData } from './form-types'
import { FormField, FormGrid2, inputCls } from './FormShell'
import { cn } from '@/lib/utils'
import { TAP_MD } from '@/lib/ui/tap-target'

// Tab body: lets the supervisor capture which guard was recalled to fill the
// gap left by the primary AWOL/SL/EL guard. Stored as recalled_guard_data
// jsonb on the parent guard_movement_reports row. ALL fields optional —
// supervisor leaves the tab blank if no recall happened.

export default function RecalledGuardTab({
  value,
  onChange,
}: {
  value: RecalledGuardData
  onChange: (next: RecalledGuardData) => void
}) {
  const set = (k: keyof RecalledGuardData, v: any) => onChange({ ...value, [k]: v })

  return (
    <div className="space-y-3">
      <p className="text-xs text-gray-500 leading-snug">
        Optional. Fill out only if a guard was called in to cover for the primary guard.
      </p>

      <FormField label="Recalled Guard Name">
        <input
          type="text"
          value={value.guard_name ?? ''}
          onChange={(e) => set('guard_name', e.target.value)}
          placeholder="e.g. SG Forafo, Senoka"
          className={cn(inputCls(), TAP_MD)}
        />
      </FormField>

      <FormField label="Recalled By Supervisor">
        <input
          type="text"
          value={value.recalled_by_supervisor_id ?? ''}
          onChange={(e) => set('recalled_by_supervisor_id', e.target.value)}
          placeholder="e.g. SO Nopuzu, Vozuse"
          className={cn(inputCls(), TAP_MD)}
        />
      </FormField>

      <FormGrid2>
        <FormField label="Time Texted">
          <input
            type="text"
            value={value.time_texted ?? ''}
            onChange={(e) => set('time_texted', e.target.value)}
            placeholder="e.g. 0650hrs"
            className={cn(inputCls(), TAP_MD)}
          />
        </FormField>
        <FormField label="Time Called Supervisor">
          <input
            type="text"
            value={value.time_called_supv ?? ''}
            onChange={(e) => set('time_called_supv', e.target.value)}
            placeholder="e.g. 0650hrs"
            className={cn(inputCls(), TAP_MD)}
          />
        </FormField>
        <FormField label="Time Arrived">
          <input
            type="text"
            value={value.time_arrived ?? ''}
            onChange={(e) => set('time_arrived', e.target.value)}
            placeholder="e.g. 0714hrs"
            className={cn(inputCls(), TAP_MD)}
          />
        </FormField>
        <FormField label="No. of Hours Duty">
          <input
            type="text"
            value={value.no_of_hours_duty ?? ''}
            onChange={(e) => set('no_of_hours_duty', e.target.value)}
            placeholder="e.g. 12H"
            className={cn(inputCls(), TAP_MD)}
          />
        </FormField>
      </FormGrid2>

      <label className={cn(TAP_MD, 'flex items-center gap-2 text-sm text-gray-700')}>
        {/* tap-ok: native checkbox — the wrapping <label> above carries TAP_MD and forwards the tap */}
        <input
          type="checkbox"
          checked={Boolean(value.eligible_hazard_pay)}
          onChange={(e) => set('eligible_hazard_pay', e.target.checked)}
          className="h-4 w-4 rounded border-gray-300 text-blue-600"
        />
        Eligible for hazard pay
      </label>
    </div>
  )
}
