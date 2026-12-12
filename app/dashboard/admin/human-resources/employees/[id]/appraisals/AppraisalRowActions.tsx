// app/dashboard/admin/human-resources/employees/[id]/appraisals/AppraisalRowActions.tsx
'use client'

import { useState, useTransition } from 'react'
import { toast } from 'sonner'
import { acknowledgeAppraisal, deleteAppraisal } from './actions'
import { cn } from '@/lib/utils'
import { TAP_MD } from '@/lib/ui/tap-target'

export default function AppraisalRowActions({
  employeeId, id, acknowledged,
}: { employeeId: string; id: string; acknowledged: boolean }) {
  const [pending, startTransition] = useTransition()
  const [confirming, setConfirming] = useState(false)
  const run = (fn: (fd: FormData) => Promise<{ ok: true } | { ok: false; error: string }>) =>
    startTransition(async () => {
      const fd = new FormData(); fd.set('employee_id', employeeId); fd.set('id', id)
      const res = await fn(fd)
      if (!res.ok) toast.error(res.error)
      setConfirming(false)
    })
  return (
    <span className="inline-flex items-center gap-3 text-xs">
      {!acknowledged && (
        <button type="button" disabled={pending} onClick={() => run(acknowledgeAppraisal)}
                className={cn('inline-flex items-center text-green-700 hover:underline disabled:opacity-50', TAP_MD)}>Mark acknowledged</button>
      )}
      {!confirming
        ? <button type="button" onClick={() => setConfirming(true)} className={cn('inline-flex items-center text-red-600 hover:underline', TAP_MD)}>Delete</button>
        : <>
            <span className="text-gray-600">Sure?</span>
            <button type="button" disabled={pending} onClick={() => run(deleteAppraisal)} className={cn('inline-flex items-center text-red-600 hover:underline disabled:opacity-50', TAP_MD)}>Yes</button>
            <button type="button" onClick={() => setConfirming(false)} className={cn('inline-flex items-center text-gray-500 hover:underline', TAP_MD)}>No</button>
          </>}
    </span>
  )
}
