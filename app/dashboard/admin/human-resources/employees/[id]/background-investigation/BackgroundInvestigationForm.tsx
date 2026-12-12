// app/dashboard/admin/human-resources/employees/[id]/background-investigation/BackgroundInvestigationForm.tsx
'use client'

import { useState, useTransition } from 'react'
import { createBackgroundInvestigation } from './actions'
import { cn } from '@/lib/utils'
import { TAP_MD, TAP_SELECT_MD } from '@/lib/ui/tap-target'

const fieldBase = 'mt-0.5 block w-full rounded border border-gray-300 px-2 py-1 text-base md:text-sm'
const inputCls = cn(fieldBase, TAP_MD)
const selectCls = cn(fieldBase, TAP_SELECT_MD)
const labelCls = 'text-xs text-gray-600'

export default function BackgroundInvestigationForm({ employeeId }: { employeeId: string }) {
  const [pending, startTransition] = useTransition()
  const [error, setError] = useState<string | null>(null)
  const [success, setSuccess] = useState(false)

  return (
    <form
      action={(formData) => {
        setError(null); setSuccess(false)
        formData.set('employee_id', employeeId)
        startTransition(async () => {
          const res = await createBackgroundInvestigation(formData)
          if (res.ok) setSuccess(true); else setError(res.error)
        })
      }}
      encType="multipart/form-data"
      className="rounded border border-gray-200 bg-white p-4 space-y-3"
    >
      <h3 className="text-sm font-medium text-gray-700">Add background investigation</h3>

      <div className="grid grid-cols-3 gap-3">
        <label className={labelCls}>NBI clearance date<input type="date" name="nbi_clearance_date" className={inputCls} /></label>
        <label className={labelCls}>NBI number<input name="nbi_clearance_number" className={inputCls} /></label>
        <label className={labelCls}>NBI expiry<input type="date" name="nbi_expiry_date" className={inputCls} /></label>
      </div>
      <div className="grid grid-cols-3 gap-3">
        <label className={labelCls}>Police clearance date<input type="date" name="police_clearance_date" className={inputCls} /></label>
        <label className={labelCls}>Police number<input name="police_clearance_number" className={inputCls} /></label>
        <label className={labelCls}>Barangay clearance date<input type="date" name="barangay_clearance_date" className={inputCls} /></label>
      </div>
      <div className="grid grid-cols-2 gap-3">
        <label className={labelCls}>Drug test date<input type="date" name="drug_test_date" className={inputCls} /></label>
        <label className={labelCls}>Drug test result<input name="drug_test_result" className={inputCls} /></label>
      </div>

      <label className={cn(TAP_MD, 'flex items-center gap-2 text-xs text-gray-600')}>
        {/* tap-ok: native checkbox — the wrapping <label> above is the 44px-tall row and forwards the tap */}
        <input type="checkbox" name="neighborhood_check_done" className="h-4 w-4" /> Neighborhood check done
      </label>
      <label className={`${labelCls} block`}>Neighborhood findings<textarea name="neighborhood_findings" rows={2} className={inputCls} /></label>

      <label className={`${labelCls} block`}>
        Character references (one per line: <code>Name | Relationship | Contact</code>)
        <textarea name="character_references" rows={3} className={inputCls} placeholder="Ana Cruz | Former supervisor | 0917..." />
      </label>

      <div className="grid grid-cols-2 gap-3">
        <label className={labelCls}>Conducted by<input name="conducted_by" className={inputCls} /></label>
        <label className={labelCls}>
          Overall status
          <select name="overall_status" defaultValue="pending" className={selectCls}>
            <option value="pending">Pending</option>
            <option value="in_progress">In progress</option>
            <option value="cleared">Cleared</option>
            <option value="flagged">Flagged</option>
          </select>
        </label>
      </div>
      <div className="grid grid-cols-2 gap-3">
        <label className={labelCls}>Completed at<input type="date" name="completed_at" className={inputCls} /></label>
      </div>
      <label className={`${labelCls} block`}>Findings summary<textarea name="findings_summary" rows={2} className={inputCls} /></label>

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
