'use client'

// components/offline/QueueFailedList.tsx
// Surfaces permanently-failed queue items for human action (spec §4.6, §8) —
// the only place a failed submit is shown. Retry returns the item to pending
// and fires `ew-queue-retry` so the mounted QueueRunner drains it (no Retry for a
// sound-off, day-off or undated inspection over 14 days old); Discard deletes it (only the signed-in
// account's own; `dequeueOwn` refuses any other). Another account's failed reports
// collapse to one counted line, no label or error text (Fable F2).

import { useEffect, useState } from 'react'
import AnotherAccountLine from '@/components/offline/AnotherAccountLine'
import {
  listQueue, subscribeQueueChange, dequeueOwn, retryFailed, isTooOldToSend, TOO_OLD_MESSAGE, type QueueItem,
} from '@/lib/offline/queue'
import { useQueueViewer } from '@/lib/offline/use-queue-viewer'
import { QUEUE_RETRY_EVENT } from '@/lib/offline/constants'
import { isRetiredForm, retiredFormMessage } from '@/lib/offline/retired-forms'
import { TAP_ALWAYS } from '@/lib/ui/tap-target'

export default function QueueFailedList({ className }: { className?: string }) {
  const viewer = useQueueViewer()
  const [rows, setRows] = useState<Array<QueueItem & { tooOld: boolean }> | null>(null)
  const [rereads, setRereads] = useState(0)

  useEffect(() => {
    let cancelled = false
    const refresh = async () => {
      const all = await listQueue()
      const now = Date.now()
      if (!cancelled) setRows(all.filter((r) => r.status === 'failed').map((r) => ({ ...r, tooOld: isTooOldToSend(r, now) })))
    }
    void refresh()
    const off = subscribeQueueChange(() => void refresh())
    return () => { cancelled = true; off() }
  }, [rereads])

  if (!viewer.ready || rows === null || rows.length === 0) return null
  const failed = rows.filter((r) => r.userId === viewer.userId)
  const otherCount = rows.length - failed.length

  const retry = async (id: string) => {
    // One transaction, applies only while the stored row still reads as failed (never overwrites a claim); lastAttemptAt 0 → never
    // inside the backoff window. Not applied = the list is out of date (or the row aged out while shown): read it again.
    if ((await retryFailed(id)) !== 'applied') setRereads((n) => n + 1)
    if (typeof window !== 'undefined') window.dispatchEvent(new Event(QUEUE_RETRY_EVENT))
  }

  return (
    <div className={className}>
      {failed.length > 0 && <h2 className="text-sm font-semibold text-gray-900">Couldn't send</h2>}
      <ul className="mt-2 space-y-2">
        {failed.map((it) => (
          <li key={it.id} className="rounded-lg border border-red-200 bg-red-50 p-3">
            <p className="text-sm font-medium text-gray-900">{it.label}</p>
            {/* A retired item can reach this list another way (stale >14 days, or failed by the old handler), so derive its text here rather than trust the stored error. */}
            {(() => {
              const message = isRetiredForm(it.formId) ? retiredFormMessage(it.formId) : it.lastError
              return message ? <p className="mt-0.5 text-xs text-red-600">{message}</p> : null
            })()}
            {it.tooOld && it.lastError !== TOO_OLD_MESSAGE && <p className="mt-0.5 text-xs text-red-600">{TOO_OLD_MESSAGE}</p>}
            <div className="mt-2 flex gap-3">
              {/* A retired form can only loop back to the same failure — Discard is the one way out. */}
              {!isRetiredForm(it.formId) && !it.tooOld && (
                <button type="button" onClick={() => void retry(it.id)} className={`text-xs font-medium text-blue-600 underline ${TAP_ALWAYS}`}>
                  Retry
                </button>
              )}
              <button type="button" onClick={() => void dequeueOwn(it.id)} className={`text-xs font-medium text-gray-500 underline ${TAP_ALWAYS}`}>
                Discard
              </button>
            </div>
          </li>
        ))}
      </ul>
      <AnotherAccountLine count={otherCount} variant="failed" />
    </div>
  )
}
