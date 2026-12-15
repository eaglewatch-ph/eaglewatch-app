// app/dashboard/admin/human-resources/employees/[id]/appraisals/AppraisalRowActions.tsx
'use client'

import { useTransition } from 'react'
import { toast } from 'sonner'
import { acknowledgeAppraisal, deleteAppraisal } from './actions'
import ConfirmDeleteButton from '../_shared/ConfirmDeleteButton'
import { cn } from '@/lib/utils'
import { TAP_MD } from '@/lib/ui/tap-target'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'
import { noteServerReached, useSafeRefresh } from '@/lib/ui/safe-refresh'
import { actionFailureText, maybeDoneText } from '@/lib/ui/failure-text'
import { isSignedOutRejection } from '@/lib/auth/signed-out'

export default function AppraisalRowActions({
  employeeId, id, acknowledged,
}: { employeeId: string; id: string; acknowledged: boolean }) {
  const [pending, startTransition] = useTransition()
  const safeRefresh = useSafeRefresh()
  const form = () => { const fd = new FormData(); fd.set('employee_id', employeeId); fd.set('id', id); return fd }
  const acknowledge = () =>
    startTransition(async () => {
      let res: Awaited<ReturnType<typeof acknowledgeAppraisal>>
      try {
        res = await acknowledgeAppraisal(form())
      } catch (e) {
        addBreadcrumbLazy('action.rejected', 'appraisal:acknowledge')
        // The write may have landed with only the reply lost: say so, then re-read once.
        toast.error(actionFailureText(e, maybeDoneText('Acknowledge', 'acknowledged')))
        if (!isSignedOutRejection(e)) await safeRefresh()
        return
      }
      // The server answered: an ok revalidated; a returned error revalidated nothing and owes the refresh an earlier rejection left.
      const refreshOwed = noteServerReached()
      if (!res.ok) {
        toast.error(res.error)
        if (refreshOwed) await safeRefresh()
      }
    })
  return (
    <span className="inline-flex flex-wrap items-center gap-2 text-xs">
      {!acknowledged && (
        <button type="button" disabled={pending} onClick={acknowledge}
                className={cn('inline-flex items-center text-link hover:underline disabled:opacity-50', TAP_MD)}>Mark acknowledged</button>
      )}
      <ConfirmDeleteButton what="this appraisal" disabled={pending} action={() => deleteAppraisal(form())} />
    </span>
  )
}
