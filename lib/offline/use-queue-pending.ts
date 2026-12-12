'use client'

// lib/offline/use-queue-pending.ts
//
// Live count of reports saved on this device and still waiting to send.
// Shared by QueuePendingBadge (which renders the pill) and the dashboard
// shell's top bar (which needs the same number to decide whether the bar has
// anything to show on desktop, where there is no hamburger to justify it).
//
// `subscribeQueueChange` is an in-process pub/sub over IndexedDB, so a second
// subscriber costs one extra local read on mount — no network, no channel.

import { useEffect, useState } from 'react'
import { isSendingLeaseExpired, isWaiting, listQueue, nextLeaseExpiry, subscribeQueueChange } from '@/lib/offline/queue'
import { useQueueViewer } from '@/lib/offline/use-queue-viewer'

export interface QueuePendingState {
  /** Items with status 'pending' or 'sending' — i.e. not yet given up on. */
  pending: number
  /** True while at least one item is mid-send. A 'sending' row whose lease has expired
   *  (its sender is gone) is waiting, not sending: it must not keep the spinner. */
  sending: boolean
  /** False until the first IndexedDB read resolves. Until then `pending` is
   *  "unknown", not zero (the account menu's Sign out must not treat it as zero). */
  loaded: boolean
}

type Row = Awaited<ReturnType<typeof listQueue>>[number]
// `undefined` = every item; `null` = none (no admitted user); a string = that user's items.
const mine = (rows: Row[], userId?: string | null) =>
  userId === undefined ? rows : userId === null ? [] : rows.filter((r) => r.userId === userId)

/** One fresh read of how many items are waiting (optionally one user's). */
export async function countWaiting(userId?: string): Promise<number> {
  return mine(await listQueue(), userId || undefined).filter(isWaiting).length
}

/** Pass `userId` to count only that user's items. On a shared phone the queue
 *  can hold another account's reports, and run-queue only ever replays the
 *  signed-in user's own (it filters on item.userId), so "you have N waiting"
 *  must not count them. `admittedOnly` (the pill and top bar) counts only the account the
 *  session cookie names right now, and nothing when no account is admitted (Fable F2). */
export function useQueuePending(opts: { userId?: string; admittedOnly?: boolean } = {}): QueuePendingState {
  const viewer = useQueueViewer()
  const userId = opts.admittedOnly ? viewer.userId : opts.userId || undefined
  const [state, setState] = useState<QueuePendingState>({ pending: 0, sending: false, loaded: false })

  useEffect(() => {
    let cancelled = false
    let leaseTimer: ReturnType<typeof setTimeout> | undefined
    const refresh = async () => {
      let rows: Row[] = []
      try {
        rows = mine(await listQueue(), userId)
      } catch {
        // IndexedDB unavailable: nothing can be queued on this device.
      }
      if (cancelled) return
      // Runs only after mount (post-await, in an effect), never during SSR/first
      // hydration, so reading the clock here is safe.
      const now = Date.now()
      setState({
        pending: rows.filter(isWaiting).length,
        sending: rows.some((r) => r.status === 'sending' && !isSendingLeaseExpired(r, now)),
        loaded: true,
      })
      // Nothing changes in the queue when a lease runs out: re-read then so the spinner stops.
      clearTimeout(leaseTimer)
      const expiry = nextLeaseExpiry(rows, now)
      leaseTimer = expiry == null ? undefined : setTimeout(() => void refresh(), Math.max(0, expiry - now))
    }
    void refresh()
    const off = subscribeQueueChange(() => void refresh())
    return () => { cancelled = true; clearTimeout(leaseTimer); off() }
  }, [userId])

  return opts.admittedOnly && !viewer.ready ? { pending: 0, sending: false, loaded: false } : state
}
