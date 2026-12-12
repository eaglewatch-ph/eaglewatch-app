'use client'

import { useState, useTransition } from 'react'
import { reviewReport } from '../../(hub)/augmentation/actions'
import { TAP_MD, TAP_SELECT_MD } from '@/lib/ui/tap-target'
import { useResetTimer } from '@/lib/hooks/use-reset-timer'
import { cn } from '@/lib/utils'

export default function ReviewPanel({
  id, currentStatus, currentNotes,
}: {
  id: string
  currentStatus: string
  currentNotes: string
}) {
  const [isPending, startTransition] = useTransition()
  const [status, setStatus] = useState(currentStatus)
  const [notes, setNotes] = useState(currentNotes)
  const [message, setMessage] = useState<string | null>(null)
  const flash = useResetTimer()

  function submit() {
    const fd = new FormData()
    fd.set('id', id); fd.set('status', status); fd.set('notes', notes)
    startTransition(async () => {
      const res = await reviewReport(fd)
      if (res.ok) setMessage('Saved')
      else setMessage(res.error ?? 'Failed')
      flash.after(() => setMessage(null), 3000)
    })
  }

  return (
    <div className="bg-white border border-gray-200 rounded-lg p-4 space-y-3">
      <h2 className="text-sm font-semibold text-gray-700 uppercase tracking-wide">Review</h2>
      <label className="block text-sm">
        <span className="text-gray-700">Status</span>
        <select value={status} onChange={(e) => setStatus(e.target.value)} className={cn(TAP_SELECT_MD, 'mt-1 block w-full rounded border-gray-300 text-base md:text-sm')}>
          <option value="pending">Pending</option>
          <option value="acknowledged">Acknowledged</option>
          <option value="flagged">Flagged</option>
        </select>
      </label>
      <label className="block text-sm">
        <span className="text-gray-700">Reviewer notes</span>
        <textarea value={notes} onChange={(e) => setNotes(e.target.value)} rows={3} className={cn(TAP_MD, 'mt-1 block w-full rounded border-gray-300 text-base md:text-sm')} />
      </label>
      <div className="flex items-center gap-3">
        <button onClick={submit} disabled={isPending} className={cn(TAP_MD, 'text-sm px-4 py-1.5 rounded text-white bg-blue-600 hover:bg-blue-700 disabled:opacity-50')}>
          {isPending ? 'Saving…' : 'Save review'}
        </button>
        {message && <span className="text-xs text-gray-600">{message}</span>}
      </div>
    </div>
  )
}
