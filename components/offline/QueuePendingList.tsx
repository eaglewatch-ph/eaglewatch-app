// components/offline/QueuePendingList.tsx
'use client'

// Lists the reports saved on this phone that are still waiting to send
// (status 'pending' or 'sending') — the offline hub's "what's queued" section
// (spec §5.1). Read-only: failed items are surfaced separately by
// QueueFailedList with Retry/Discard. Live via subscribeQueueChange; renders
// null when nothing is waiting (so the hub hides the section when empty).
//
// Only the signed-in account's own reports are listed (Fable F2): another account's reports
// collapse to one counted line with no label (the hub opens for anyone, signed out included).

import { useEffect, useState } from 'react'
import AnotherAccountLine from '@/components/offline/AnotherAccountLine'
import { isSendingLeaseExpired, isWaiting, listQueue, nextLeaseExpiry, subscribeQueueChange, type QueueItem } from '@/lib/offline/queue'
import { storedEligibleAt } from '@/lib/offline/retry-schedule'
import { formatSavedAgo } from '@/lib/offline/relative-time'
import { useQueueViewer } from '@/lib/offline/use-queue-viewer'

/** When the server's own retry deadline holds this row until, if that is still ahead of `now` (else undefined: a plain wait needs no explanation). Uses the runner's own stored-eligibility rule, so the time shown is when it really may retry (the later of backoff and the deadline; a clock corrected backwards counts as elapsed). */
function serverHoldEnd(it: QueueItem, now: number): number | undefined {
  if (it.status !== 'pending' || !it.lastError || !it.lastAttemptAt) return undefined
  if (typeof it.retryAfterMs !== 'number' || !Number.isFinite(it.retryAfterMs) || it.retryAfterMs <= 0) return undefined
  const end = storedEligibleAt(it, now)
  return end > now ? end : undefined
}

export default function QueuePendingList({ className }: { className?: string }) {
  const viewer = useQueueViewer()
  const [rows, setRows] = useState<QueueItem[] | null>(null)

  useEffect(() => {
    let cancelled = false
    let leaseTimer: ReturnType<typeof setTimeout> | undefined
    const refresh = async () => {
      const all = await listQueue()
      if (cancelled) return
      const waiting = all.filter(isWaiting)
      setRows(waiting)
      // Nothing changes in the queue when a lease runs out or a server hold ends: re-read at the earliest of them so "Sending…" turns into "Waiting to send" and a finished hold's reason goes away.
      clearTimeout(leaseTimer)
      const now = Date.now() // inside an effect callback (post-mount), not render
      const ends = [nextLeaseExpiry(waiting, now), ...waiting.map((r) => serverHoldEnd(r, now))].filter((e): e is number => e != null)
      const expiry = ends.length === 0 ? null : Math.min(...ends)
      leaseTimer = expiry == null ? undefined : setTimeout(() => void refresh(), Math.max(0, expiry - now))
    }
    void refresh()
    const off = subscribeQueueChange(() => void refresh())
    return () => { cancelled = true; clearTimeout(leaseTimer); off() }
  }, [])

  if (!viewer.ready || rows === null) return null
  const pending = rows.filter((r) => r.userId === viewer.userId)
  const otherCount = rows.length - pending.length
  if (rows.length === 0) return null

  // pending only ever renders post-mount (populated by the IndexedDB read in
  // the effect above) — never during SSR/first hydration pass — so reading the
  // clock here is safe.
  const now = Date.now()

  return (
    <div className={className}>
      {pending.length > 0 && (
        <>
          <h2 className="text-sm font-semibold text-gray-900">Saved on this phone</h2>
          <p className="mt-0.5 text-xs text-gray-500">
            These send automatically when you&rsquo;re back online.
          </p>
          <ul className="mt-2 space-y-2">
            {pending.map((it) => (
              <li key={it.id} className="rounded-lg border border-amber-200 bg-amber-50 p-3">
                <div className="flex items-start justify-between gap-3">
                  <p className="text-sm font-medium text-gray-900">{it.label}</p>
                  {/* An expired 'sending' lease means the sender is gone (tab closed mid-send);
                      the next drain reclaims the row, so don't spin forever. */}
                  {it.status === 'sending' && !isSendingLeaseExpired(it, now) ? (
                    <span className="inline-flex shrink-0 items-center gap-1 text-xs font-medium text-amber-700">
                      <svg className="h-3 w-3 animate-spin" viewBox="0 0 24 24" fill="none" aria-hidden>
                        <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4" />
                        <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8v4a4 4 0 00-4 4H4z" />
                      </svg>
                      Sending…
                    </span>
                  ) : (
                    <span className="shrink-0 text-xs font-medium text-amber-700">Waiting to send</span>
                  )}
                </div>
                <p className="mt-0.5 text-xs text-gray-500">saved {formatSavedAgo(it.savedAt, now)}</p>
                {(() => {
                  const holdEnd = serverHoldEnd(it, now)
                  const at = holdEnd === undefined ? '' : new Date(holdEnd).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }) // tz-ok: rows render only after the IndexedDB read (never SSR), and the phone's own clock time is what the SA needs
                  return holdEnd === undefined ? null : (
                    // The row's lastError is the server's own readable text (see the handlers), the same text the failed list shows.
                    <p className="mt-0.5 text-xs text-amber-700">
                      {it.lastError} Retrying automatically after {at}.
                    </p>
                  )
                })()}
              </li>
            ))}
          </ul>
        </>
      )}
      <AnotherAccountLine count={otherCount} />
    </div>
  )
}
