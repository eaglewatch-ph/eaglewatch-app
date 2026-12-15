// app/dashboard/admin/human-resources/employees/[id]/appraisals/AppraisalForm.tsx
'use client'

import { useState, useTransition } from 'react'
import { createAppraisal } from './actions'
import { APPRAISAL_CRITERIA } from '@/lib/employee-profile/appraisals'
import { cn } from '@/lib/utils'
import { TAP_MD, TAP_SELECT_MD } from '@/lib/ui/tap-target'
import { Button } from '@/components/ui/button'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'
import { UNSAVED_EDITS_TOAST_TEXT, noteServerReached, useSafeRefresh } from '@/lib/ui/safe-refresh'
import { actionFailureText, maybeDoneText } from '@/lib/ui/failure-text'
import { isSignedOutRejection } from '@/lib/auth/signed-out'

const inputBaseCls = 'mt-0.5 block w-full rounded border border-input px-2 py-1 text-base md:text-sm'
const inputCls = cn(inputBaseCls, TAP_MD)
const selectCls = cn(inputBaseCls, TAP_SELECT_MD)
const labelCls = 'text-xs text-muted-foreground'

export default function AppraisalForm({ employeeId }: { employeeId: string }) {
  const safeRefresh = useSafeRefresh()
  const [pending, startTransition] = useTransition()
  const [error, setError] = useState<string | null>(null)
  const [success, setSuccess] = useState(false)

  return (
    <form
      // onSubmit (not action={...}) so a FAILED save keeps the typed values and the chosen file: React resets an
      // action-form's fields on submit, before the async action resolves. Reset the captured form only on ok.
      onSubmit={(e) => {
        e.preventDefault()
        const formEl = e.currentTarget
        const formData = new FormData(formEl)
        setError(null); setSuccess(false)
        formData.set('employee_id', employeeId)
        startTransition(async () => {
          let res: Awaited<ReturnType<typeof createAppraisal>>
          try {
            res = await createAppraisal(formData)
          } catch (e) {
            addBreadcrumbLazy('action.rejected', 'appraisal-form:save')
            // The call itself rejected (network drop, deploy, server crash). The save may have landed with only the reply lost, so re-read once.
            setError(actionFailureText(e, maybeDoneText('Save', 'saved')))
            // Inside the transition that locks the form: the lock holds until the probe decides.
            if (!isSignedOutRejection(e)) await safeRefresh({ message: UNSAVED_EDITS_TOAST_TEXT })
            return
          }
          // The server answered. A returned error revalidated nothing, so it runs the refresh an earlier rejected save may still owe; an ok revalidated.
          const refreshOwed = noteServerReached()
          if (res.ok) {
            setSuccess(true)
            formEl.reset()
            return
          }
          setError(res.error)
          if (refreshOwed) await safeRefresh({ message: UNSAVED_EDITS_TOAST_TEXT })
        })
      }}
      encType="multipart/form-data"
      className="rounded border border-border bg-card p-4"
    >
      {/* Locks every field while the save runs, so nothing typed meanwhile is lost to the reset. The FormData was read in onSubmit, before this goes disabled. */}
      <fieldset disabled={pending} className="m-0 min-w-0 space-y-3 border-0 p-0">
        <h3 className="text-sm font-medium text-foreground">Add appraisal</h3>

        <div className="grid grid-cols-2 gap-3">
          <label className={labelCls}>Period start *<input type="date" name="period_start" required className={inputCls} /></label>
          <label className={labelCls}>Period end *<input type="date" name="period_end" required className={inputCls} /></label>
        </div>

        <div className="grid grid-cols-2 gap-3">
          <label className={labelCls}>Appraiser<input name="appraiser_name" className={inputCls} /></label>
          <label className={labelCls}>Overall rating (1–5)<input type="number" name="overall_rating" min="1" max="5" step="0.1" className={inputCls} /></label>
        </div>

        <fieldset className="grid grid-cols-2 gap-2">
          <legend className="text-xs text-muted-foreground mb-1">Criteria (1–5)</legend>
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

        {error && <p className="text-xs text-danger-fg">{error}</p>}
        {success && <p className="text-xs text-success-fg">Saved.</p>}

        <Button type="submit" disabled={pending} className={TAP_MD}>
          {pending ? 'Saving…' : 'Save'}
        </Button>
      </fieldset>
    </form>
  )
}
