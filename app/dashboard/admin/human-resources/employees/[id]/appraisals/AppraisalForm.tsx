// app/dashboard/admin/human-resources/employees/[id]/appraisals/AppraisalForm.tsx
'use client'

import { useState, useTransition } from 'react'
import { createAppraisal } from './actions'
import { APPRAISAL_CRITERIA } from '@/lib/employee-profile/appraisals'
import { cn } from '@/lib/utils'
import { TAP_MD, TAP_SELECT_MD } from '@/lib/ui/tap-target'

const inputBaseCls = 'mt-0.5 block w-full rounded border border-gray-300 px-2 py-1 text-base md:text-sm'
const inputCls = cn(inputBaseCls, TAP_MD)
const selectCls = cn(inputBaseCls, TAP_SELECT_MD)
const labelCls = 'text-xs text-gray-600'

export default function AppraisalForm({ employeeId }: { employeeId: string }) {
  const [pending, startTransition] = useTransition()
  const [error, setError] = useState<string | null>(null)
  const [success, setSuccess] = useState(false)

  return (
    <form
      action={(formData) => {
        setError(null); setSuccess(false)
        formData.set('employee_id', employeeId)
        startTransition(async () => {
          const res = await createAppraisal(formData)
          if (res.ok) setSuccess(true); else setError(res.error)
        })
      }}
      encType="multipart/form-data"
      className="rounded border border-gray-200 bg-white p-4 space-y-3"
    >
      <h3 className="text-sm font-medium text-gray-700">Add appraisal</h3>

      <div className="grid grid-cols-2 gap-3">
        <label className={labelCls}>Period start *<input type="date" name="period_start" required className={inputCls} /></label>
        <label className={labelCls}>Period end *<input type="date" name="period_end" required className={inputCls} /></label>
      </div>

      <div className="grid grid-cols-2 gap-3">
        <label className={labelCls}>Appraiser<input name="appraiser_name" className={inputCls} /></label>
        <label className={labelCls}>Overall rating (1–5)<input type="number" name="overall_rating" min="1" max="5" step="0.1" className={inputCls} /></label>
      </div>

      <fieldset className="grid grid-cols-2 gap-2">
        <legend className="text-xs text-gray-600 mb-1">Criteria (1–5)</legend>
        {APPRAISAL_CRITERIA.map((c) => (
          <label key={c} className={labelCls}>
            {c.charAt(0).toUpperCase() + c.slice(1)}
            <select name={`crit_${c}`} defaultValue="" className={selectCls}>
              <option value="">—</option>
              {[1, 2, 3, 4, 5].map((n) => <option key={n} value={n}>{n}</option>)}
            </select>
          </label>
        ))}
      </fieldset>

      <label className={`${labelCls} block`}>Strengths<textarea name="strengths" rows={2} className={inputCls} /></label>
      <label className={`${labelCls} block`}>Areas for improvement<textarea name="areas_for_improvement" rows={2} className={inputCls} /></label>

      <label className={`${labelCls} block`}>
        Recommendation
        <select name="recommendation" defaultValue="" className={selectCls}>
          <option value="">—</option>
          <option value="retain">Retain</option>
          <option value="promote">Promote</option>
          <option value="retrain">Retrain</option>
          <option value="separate">Separate</option>
        </select>
      </label>

      <label className={`${labelCls} block`}>
        Attachment (PDF, JPG, PNG, ≤5 MB)
        <input type="file" name="attachment" accept="application/pdf,image/jpeg,image/png,image/webp" className={cn('mt-0.5 block w-full text-sm', TAP_MD)} />
      </label>

      {error && <p className="text-xs text-red-600">{error}</p>}
      {success && <p className="text-xs text-green-700">Saved.</p>}

      <button type="submit" disabled={pending}
              className={cn('rounded bg-gray-900 px-3 py-1.5 text-xs font-medium text-white hover:bg-gray-800 disabled:opacity-50', TAP_MD)}>
        {pending ? 'Saving…' : 'Save'}
      </button>
    </form>
  )
}
