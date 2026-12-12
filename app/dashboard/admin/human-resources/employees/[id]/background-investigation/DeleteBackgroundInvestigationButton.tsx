// app/dashboard/admin/human-resources/employees/[id]/background-investigation/DeleteBackgroundInvestigationButton.tsx
'use client'

import { useState, useTransition } from 'react'
import { toast } from 'sonner'
import { deleteBackgroundInvestigation } from './actions'
import { cn } from '@/lib/utils'
import { TAP_MD } from '@/lib/ui/tap-target'

export default function DeleteBackgroundInvestigationButton({ employeeId, id }: { employeeId: string; id: string }) {
  const [pending, startTransition] = useTransition()
  const [confirming, setConfirming] = useState(false)
  if (!confirming) {
    return <button type="button" onClick={() => setConfirming(true)} className={cn('text-xs text-red-600 hover:underline', TAP_MD)}>Delete</button>
  }
  return (
    <span className="inline-flex items-center gap-2 text-xs">
      <span className="text-gray-600">Sure?</span>
      <button type="button" disabled={pending}
        onClick={() => startTransition(async () => {
          const fd = new FormData(); fd.set('employee_id', employeeId); fd.set('id', id)
          const res = await deleteBackgroundInvestigation(fd)
          if (!res.ok) { toast.error(res.error); setConfirming(false) }
        })}
        className={cn('text-red-600 hover:underline disabled:opacity-50', TAP_MD)}>{pending ? 'Deleting…' : 'Yes'}</button>
      <button type="button" onClick={() => setConfirming(false)} className={cn('text-gray-500 hover:underline', TAP_MD)}>No</button>
    </span>
  )
}
