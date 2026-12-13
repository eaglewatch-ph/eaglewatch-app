// app/dashboard/admin/human-resources/employees/[id]/appraisals/AppraisalRowActions.tsx
'use client'

import { useTransition } from 'react'
import { toast } from 'sonner'
import { acknowledgeAppraisal, deleteAppraisal } from './actions'
import ConfirmDeleteButton from '../_shared/ConfirmDeleteButton'
import { cn } from '@/lib/utils'
import { TAP_MD } from '@/lib/ui/tap-target'

export default function AppraisalRowActions({
  employeeId, id, acknowledged,
}: { employeeId: string; id: string; acknowledged: boolean }) {
  const [pending, startTransition] = useTransition()
  const form = () => { const fd = new FormData(); fd.set('employee_id', employeeId); fd.set('id', id); return fd }
  const acknowledge = () =>
    startTransition(async () => {
      const res = await acknowledgeAppraisal(form())
      if (!res.ok) toast.error(res.error)
    })
  return (
    <span className="inline-flex items-center gap-3 text-xs">
      {!acknowledged && (
        <button type="button" disabled={pending} onClick={acknowledge}
                className={cn('inline-flex items-center text-green-700 hover:underline disabled:opacity-50', TAP_MD)}>Mark acknowledged</button>
      )}
      <ConfirmDeleteButton what="this appraisal" disabled={pending} action={() => deleteAppraisal(form())} />
    </span>
  )
}
