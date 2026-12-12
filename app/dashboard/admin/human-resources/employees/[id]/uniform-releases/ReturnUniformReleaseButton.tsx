// app/dashboard/admin/human-resources/employees/[id]/uniform-releases/ReturnUniformReleaseButton.tsx
'use client'

import { useState, useTransition } from 'react'
import { toast } from 'sonner'
import { returnUniformRelease } from './actions'
import { cn } from '@/lib/utils'
import { TAP_MD } from '@/lib/ui/tap-target'
import { useToday } from '@/lib/datetime/today-context'

export default function ReturnUniformReleaseButton({ employeeId, id }: { employeeId: string; id: string }) {
  const [pending, startTransition] = useTransition()
  const [open, setOpen] = useState(false)
  const today = useToday() // server-computed PHT day for the date default
  if (!open) {
    return <button type="button" onClick={() => setOpen(true)} className={cn('text-xs text-blue-600 hover:underline', TAP_MD)}>Mark returned</button>
  }
  return (
    <form
      className="inline-flex items-center gap-2 text-xs"
      action={(fd) => {
        fd.set('employee_id', employeeId); fd.set('id', id)
        startTransition(async () => {
          const res = await returnUniformRelease(fd)
          if (res.ok) { setOpen(false) } else { toast.error(res.error) }
        })
      }}
    >
      <input type="date" name="returned_at" required defaultValue={today}
             className={cn('rounded border border-gray-300 px-1.5 py-0.5 text-base md:text-xs', TAP_MD)} />
      <input name="return_condition" placeholder="condition" className={cn('rounded border border-gray-300 px-1.5 py-0.5 text-base md:text-xs w-28', TAP_MD)} />
      <button type="submit" disabled={pending} className={cn('text-blue-600 hover:underline disabled:opacity-50', TAP_MD)}>{pending ? 'Saving…' : 'Save'}</button>
      <button type="button" onClick={() => setOpen(false)} className={cn('text-gray-500 hover:underline', TAP_MD)}>Cancel</button>
    </form>
  )
}
