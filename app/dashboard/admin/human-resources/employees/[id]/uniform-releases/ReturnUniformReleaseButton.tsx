// app/dashboard/admin/human-resources/employees/[id]/uniform-releases/ReturnUniformReleaseButton.tsx
'use client'

import { useState, useTransition } from 'react'
import { toast } from 'sonner'
import { returnUniformRelease } from './actions'
import { cn } from '@/lib/utils'
import { TAP_MD } from '@/lib/ui/tap-target'
import { useToday } from '@/lib/datetime/today-context'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'
import { noteServerReached, useSafeRefresh } from '@/lib/ui/safe-refresh'
import { actionFailureText, maybeDoneText } from '@/lib/ui/failure-text'
import { isSignedOutRejection } from '@/lib/auth/signed-out'

export default function ReturnUniformReleaseButton({ employeeId, id }: { employeeId: string; id: string }) {
  const [pending, startTransition] = useTransition()
  const safeRefresh = useSafeRefresh()
  const [open, setOpen] = useState(false)
  const today = useToday() // server-computed PHT day for the date default
  if (!open) {
    return <button type="button" onClick={() => setOpen(true)} className={cn('inline-flex items-center text-xs text-link hover:underline', TAP_MD)}>Mark returned</button>
  }
  return (
    <form
      className="inline-flex flex-wrap items-center gap-2 text-xs"
      // onSubmit (not action={...}) so a FAILED save keeps the typed date and condition: React resets an
      // action-form's fields on submit, before the async action resolves.
      onSubmit={(e) => {
        e.preventDefault()
        const fd = new FormData(e.currentTarget)
        fd.set('employee_id', employeeId); fd.set('id', id)
        startTransition(async () => {
          let res: Awaited<ReturnType<typeof returnUniformRelease>>
          try {
            res = await returnUniformRelease(fd)
          } catch (e) {
            addBreadcrumbLazy('action.rejected', 'uniform-release:return')
            // The write may have landed with only the reply lost: say so, then re-read once.
            toast.error(actionFailureText(e, maybeDoneText('Save', 'saved')))
            if (!isSignedOutRejection(e)) await safeRefresh()
            return
          }
          // The server answered: an ok revalidated; a returned error revalidated nothing and owes the refresh an earlier rejection left.
          const refreshOwed = noteServerReached()
          if (res.ok) { setOpen(false); return }
          toast.error(res.error)
          if (refreshOwed) await safeRefresh()
        })
      }}
    >
      <input type="date" name="returned_at" required defaultValue={today}
             className={cn('rounded border border-input px-1.5 py-0.5 text-base md:text-xs', TAP_MD)} />
      <input name="return_condition" placeholder="condition" className={cn('rounded border border-input px-1.5 py-0.5 text-base md:text-xs w-28', TAP_MD)} />
      <button type="submit" disabled={pending} className={cn('text-link hover:underline disabled:opacity-50', TAP_MD)}>{pending ? 'Saving…' : 'Save'}</button>
      <button type="button" onClick={() => setOpen(false)} className={cn('text-muted-foreground hover:underline', TAP_MD)}>Cancel</button>
    </form>
  )
}
