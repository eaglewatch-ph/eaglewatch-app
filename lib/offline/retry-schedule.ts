// lib/offline/retry-schedule.ts
//
// The queue's retry timing as pure functions: no I/O, no module state. Split out of run-queue.ts so a surface that only needs to SAY when a row may retry
// (components/offline/QueuePendingList on the precached /offline page, which has no runner) does not pull the drain core and its upload transport into its
// bundle. run-queue.ts re-exports backoffMs / storedEligibleAt, so the runner and this list apply one rule.

import type { QueueItem } from './queue'
import { MAX_SERVER_RETRY_MS } from './queue-handlers'

export const BASE_BACKOFF_MS = 2000
export const MAX_BACKOFF_MS = 5 * 60 * 1000

export function backoffMs(attempts: number): number {
  return Math.min(BASE_BACKOFF_MS * 2 ** attempts, MAX_BACKOFF_MS)
}

/** How long a row waits after an attempt: the backoff curve, or the server's own retry deadline when that is longer (a non-finite value counts as none; capped like the handler's). */
export function waitMs(attempts: number, retryAfterMs?: number): number {
  const server = typeof retryAfterMs === 'number' && Number.isFinite(retryAfterMs) ? Math.min(retryAfterMs, MAX_SERVER_RETRY_MS) : 0
  return Math.max(backoffMs(attempts), server)
}

/** The backoff end the STORED row itself sets (t when it sets none). A lastAttemptAt ahead of the clock counts as elapsed, so a corrected-backwards clock never holds a row back. */
export function storedEligibleAt(item: QueueItem, t: number): number {
  const since = item.lastAttemptAt ? t - item.lastAttemptAt : Infinity
  const wait = waitMs(item.attempts, item.retryAfterMs)
  return item.attempts > 0 && since >= 0 && since < wait ? item.lastAttemptAt! + wait : t
}
