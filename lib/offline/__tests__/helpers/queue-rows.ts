// Test-only fixtures: put a stored queue row into a given state directly, for tests where the state is
// SETUP rather than the behaviour under test. They are deliberately not production writers (no ownership
// fence, no token); production code moves rows only through the fenced writers in lib/offline/queue.ts
// (claimSending, completeSend, retryFailed, reclaimIfExpired, failIfPending, restampSending).
import { idbGet, idbPut } from '@/lib/offline/idb'
import type { QueueItem } from '@/lib/offline/queue'

/** Merge `over` into the stored row `id` (no-op when it is gone), then announce a queue change like a real write does. */
async function setRow(id: string, over: (cur: QueueItem) => Partial<QueueItem>): Promise<void> {
  const cur = await idbGet<QueueItem>('queue', id)
  if (!cur) return
  await idbPut('queue', { ...cur, ...over(cur) })
  window.dispatchEvent(new Event('ew:queue-change')) // QUEUE_CHANGE_EVENT in lib/offline/queue.ts
}

/** A row mid-send whose lease started at `at`. */
export const setRowSending = (id: string, at: number) =>
  setRow(id, () => ({ status: 'sending', sendingAt: at }))

/** A row that failed with `error`. */
export const setRowFailed = (id: string, error: string) =>
  setRow(id, () => ({ status: 'failed', lastError: error, sendingAt: undefined, sendToken: undefined }))

/** A quiet 'already filed' note. */
export const setRowNoted = (id: string, note: string) =>
  setRow(id, () => ({ status: 'noted', note, lastError: undefined, pendingPhotos: [], sendingAt: undefined, sendToken: undefined }))

/** A pending row that has had one more counted attempt at `at`. */
export const setRowAttempted = (id: string, error: string, at: number, retryAfterMs?: number) =>
  setRow(id, (cur) => ({ attempts: cur.attempts + 1, status: 'pending', lastError: error, lastAttemptAt: at, retryAfterMs, sendingAt: undefined, sendToken: undefined }))
