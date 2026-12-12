// app/dashboard/admin/human-resources/employees/[id]/work-experience/WorkExperienceForm.tsx
'use client'

import { useState, useTransition } from 'react'
import { createWorkExperience } from './actions'
import { cn } from '@/lib/utils'
import { TAP_MD } from '@/lib/ui/tap-target'

const inputCls = cn('mt-0.5 block w-full rounded border border-gray-300 px-2 py-1 text-base md:text-sm', TAP_MD)
const labelCls = 'text-xs text-gray-600'

export default function WorkExperienceForm({ employeeId }: { employeeId: string }) {
  const [pending, startTransition] = useTransition()
  const [error, setError] = useState<string | null>(null)
  const [success, setSuccess] = useState(false)

  return (
    <form
      action={(formData) => {
        setError(null)
        setSuccess(false)
        formData.set('employee_id', employeeId)
        startTransition(async () => {
          const res = await createWorkExperience(formData)
          if (res.ok) setSuccess(true)
          else setError(res.error)
        })
      }}
      encType="multipart/form-data"
      className="rounded border border-gray-200 bg-white p-4 space-y-3"
    >
      <h3 className="text-sm font-medium text-gray-700">Add work experience</h3>

      <div className="grid grid-cols-2 gap-3">
        <label className={labelCls}>Employer *<input name="employer_name" required className={inputCls} /></label>
        <label className={labelCls}>Position<input name="position_title" className={inputCls} /></label>
      </div>

      <label className={`${labelCls} block`}>Location<input name="location" className={inputCls} /></label>

      <div className="grid grid-cols-2 gap-3">
        <label className={labelCls}>Start date<input type="date" name="start_date" className={inputCls} /></label>
        <label className={labelCls}>End date (blank = current)<input type="date" name="end_date" className={inputCls} /></label>
      </div>

      <label className={cn(TAP_MD, 'flex items-center gap-2 text-xs text-gray-600')}>
        {/* tap-ok: native checkbox — the wrapping <label> above is the 44px-tall row and forwards the tap */}
        <input type="checkbox" name="is_security_related" className="h-4 w-4" />
        Security-industry experience (counts toward total security tenure)
      </label>

      <label className={`${labelCls} block`}>Reason for leaving<input name="reason_for_leaving" className={inputCls} /></label>
      <label className={`${labelCls} block`}>Responsibilities<textarea name="responsibilities" rows={3} className={inputCls} /></label>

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
