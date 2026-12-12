'use client'

// components/offline/QueueNotedList.tsx
// Queued reports that replayed fine but saved nothing new, because the server
// already had them (a guard/SA day-off already filed for that day — see
// alreadyFiledNote in lib/offline/handlers/soundoff.ts). Before this the
// handler's ok-on-duplicate dequeued them silently. Quiet on purpose: neutral
// grey, never counted in "waiting to send", one Dismiss per note. Sibling of
// QueueFailedList on the offline hub, same live-refresh shape. Only the signed-in account's own
// notes show (Fable F2); another account's are not listed or counted, and `dequeueOwn` refuses them.

import { useEffect, useState } from 'react'
import { listQueue, subscribeQueueChange, dequeueOwn, type QueueItem } from '@/lib/offline/queue'
import { useQueueViewer } from '@/lib/offline/use-queue-viewer'
import { TAP_ALWAYS } from '@/lib/ui/tap-target'

export default function QueueNotedList({ className }: { className?: string }) {
  const viewer = useQueueViewer()
  const [rows, setRows] = useState<QueueItem[]>([])

  useEffect(() => {
    let cancelled = false
    const refresh = async () => {
      const all = await listQueue()
      if (!cancelled) setRows(all.filter((r) => r.status === 'noted'))
    }
    void refresh()
    const off = subscribeQueueChange(() => void refresh())
    return () => { cancelled = true; off() }
  }, [])

  const noted = viewer.ready ? rows.filter((r) => r.userId === viewer.userId) : []
  if (noted.length === 0) return null

  return (
    <div className={className}>
      <h2 className="text-sm font-semibold text-gray-900">Already filed</h2>
      <ul className="mt-2 space-y-2">
        {noted.map((it) => (
          <li key={it.id} className="rounded-lg border border-gray-200 bg-gray-50 p-3">
            <p className="text-sm font-medium text-gray-900">{it.label}</p>
            {it.note && <p className="mt-0.5 text-xs text-gray-600">{it.note}</p>}
            <div className="mt-2 flex gap-3">
              <button type="button" onClick={() => void dequeueOwn(it.id)} className={`text-xs font-medium text-gray-500 underline ${TAP_ALWAYS}`}>
                Dismiss
              </button>
            </div>
          </li>
        ))}
      </ul>
    </div>
  )
}
