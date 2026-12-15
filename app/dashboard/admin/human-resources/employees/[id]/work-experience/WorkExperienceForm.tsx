// app/dashboard/admin/human-resources/employees/[id]/work-experience/WorkExperienceForm.tsx
'use client'

import { useState, useTransition } from 'react'
import { createWorkExperience } from './actions'
import { cn } from '@/lib/utils'
import { TAP_MD } from '@/lib/ui/tap-target'
import { Button } from '@/components/ui/button'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'
import { UNSAVED_EDITS_TOAST_TEXT, noteServerReached, useSafeRefresh } from '@/lib/ui/safe-refresh'
import { actionFailureText, maybeDoneText } from '@/lib/ui/failure-text'
import { isSignedOutRejection } from '@/lib/auth/signed-out'

const inputCls = cn('mt-0.5 block w-full rounded border border-input px-2 py-1 text-base md:text-sm', TAP_MD)
const labelCls = 'text-xs text-muted-foreground'

export default function WorkExperienceForm({ employeeId }: { employeeId: string }) {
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
        setError(null)
        setSuccess(false)
        formData.set('employee_id', employeeId)
        startTransition(async () => {
          let res: Awaited<ReturnType<typeof createWorkExperience>>
          try {
            res = await createWorkExperience(formData)
          } catch (e) {
            addBreadcrumbLazy('action.rejected', 'work-experience-form:save')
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
        <h3 className="text-sm font-medium text-foreground">Add work experience</h3>

        <div className="grid grid-cols-2 gap-3">
          <label className={labelCls}>Employer *<input name="employer_name" required className={inputCls} /></label>
          <label className={labelCls}>Position<input name="position_title" className={inputCls} /></label>
        </div>

        <label className={`${labelCls} block`}>Location<input name="location" className={inputCls} /></label>

        <div className="grid grid-cols-2 gap-3">
          <label className={labelCls}>Start date<input type="date" name="start_date" className={inputCls} /></label>
          <label className={labelCls}>End date (blank = current)<input type="date" name="end_date" className={inputCls} /></label>
        </div>

        <label className={cn(TAP_MD, 'flex items-center gap-2 text-xs text-muted-foreground')}>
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

        {error && <p className="text-xs text-danger-fg">{error}</p>}
        {success && <p className="text-xs text-success-fg">Saved.</p>}

        <Button type="submit" disabled={pending} className={TAP_MD}>
          {pending ? 'Saving…' : 'Save'}
        </Button>
      </fieldset>
    </form>
  )
}
