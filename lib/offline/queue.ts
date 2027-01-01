// lib/offline/queue.ts
// The durable offline-submit queue (spec §4.2). Single chokepoint over the
// IndexedDB `queue` store — mirrors the role lib/forms/draft-storage.ts plays
// for localStorage drafts, but the queue can hold photo Blobs so it must live
// in IDB. Versioned envelope (`v`) so a future shape change can be detected.
// Cross-tab + same-tab change reactivity via BroadcastChannel + a window event
// (IDB has no `storage` event, unlike PR4's localStorage drafts).
//
// Ownership of a send (the fence). Two tabs can drain the same queue (the Web Lock is an extra, not a
// requirement: hard rule h11), so the right to send a row is a stored fact, decided in ONE readwrite
// transaction: claimSending re-reads the row, requires status 'pending', checks the ordered-family
// barrier (below) and writes status 'sending' + sendingAt + a fresh sendToken. Every later change from
// the send path (completeSend: dequeue | note | bump | fail | release) is one transaction too and
// applies only while the stored row is still ours (status 'sending' and the same sendToken); otherwise it
// answers 'lost' and writes nothing (the row was reclaimed by lease expiry, possibly resent by another
// tab, or deleted). reclaimIfExpired re-checks the CURRENT row's lease inside its transaction and clears
// the token, so a lease that was just restamped is never reclaimed. A 'sending' row without a token (an
// older tab wrote it) is reclaimed by lease expiry exactly as before.
//
// Photo checkpoints. Each photo is checkpointed IN PLACE on pendingPhotos[i] ({ uploadedUrl, uploadedAt }) the moment
// it uploads, in one fenced transaction (checkpointPhoto: same ownership proof as a completion, plus the photo list
// unchanged at that index), so a retry reuses the URL instead of uploading again and the URL order per field stays the
// enqueue order. The same transaction restamps sendingAt: a long run of uploads keeps its lease alive without a timer.
// Rows written before checkpoints have none: not uploaded.
//
// Ordered families. A guard's End of Duty is permanently refused by the server unless its Start of Duty
// is already filed (app/dashboard/reports/guard/soundoff/actions.ts), so two rows of one family must go
// in order: orderingFamily('guard-soundoff') = 'guard-duty', ('sa-soundoff') = 'sa-duty'; everything else
// (guard-arrival writes deployment_soundoffs, a different table) is independent. A row is HELD while an
// OLDER (savedAt, then id) row of the same account and family is waiting (pending or sending). The check
// runs inside the claim transaction, so it holds across tabs. A predecessor releases its successors only
// by leaving the waiting set: dequeued, noted, or failed (a permanent refusal, the 14-day stale rule, or
// a Discard). There is deliberately no time-based valve: sending the End before its Start is filed is
// refused for good, so holding it loses nothing and keeps it retryable.

import { isAccountBlockQueueText } from '@/lib/auth/account-gate'
import { VISIT_FIELDS_VERSION } from '@/lib/sa-inspections/visit-span'
import { idbGetAll, idbGetAllChecked, idbGet, idbPutChecked, idbDelete, idbTransaction } from './idb'
import { localSessionUser } from './local-session'
import { isSignedOutLatched } from './notices'

export const QUEUE_VERSION = 1

/** A queue item older than this AND already attempted is surfaced as failed, not retried forever. */
export const STALE_MS = 14 * 24 * 60 * 60 * 1000 // 14 days

/** Shown for a report the server dates on arrival that the 14-day rule failed. Filing it again could date it today, so it never suggests that. */
export const TOO_OLD_MESSAGE = 'This waited more than 14 days, so it can no longer be sent. Tell the office about it, then tap Discard.'

/**
 * How long a row may sit in 'sending' before we assume the tab that claimed it
 * is gone (closed, phone asleep, crashed) and reclaim it. Longer than the
 * longest backoff and any realistic upload, so a live send is never reclaimed;
 * a send that did reach the server is deduped by clientSubmissionId.
 */
export const SENDING_LEASE_MS = 5 * 60 * 1000 // 5 minutes

/**
 * A checkpointed URL older than this (or dated ahead of the clock) is not trusted: the photo uploads again from the kept
 * blob. The nightly orphan cleanup deletes an uploaded photo no record references after 8 days
 * (supabase/migrations/20261009103000_orphan_cleanup_grace_8_days.sql), and a queued row references nothing until it is
 * filed, so a checkpoint must expire with margin before that.
 */
export const CHECKPOINT_MAX_AGE_MS = 5 * 24 * 60 * 60 * 1000 // 5 days

/** Is this photo's uploaded URL still safe to send at `now`? Not when it is missing, in the future, or older than CHECKPOINT_MAX_AGE_MS. */
export function checkpointUsable(at: number | undefined, url: string | undefined, now: number): boolean {
  return !!url && typeof at === 'number' && at <= now && now - at < CHECKPOINT_MAX_AGE_MS
}


// 'noted' = replayed fine but nothing new was saved (e.g. that day-off was
// already filed); kept only so the hub can say so until the user dismisses it.
export type QueueStatus = 'pending' | 'sending' | 'failed' | 'noted'

export interface PendingPhoto {
  field: string                 // form field the URL lands in ('photo_urls' | 'photo_url' | ...)
  multiple: boolean             // append into a JSON array field vs set a scalar field
  bucket: 'photos' | 'videos' | 'movement-documents'
  folder: string                // storage folder ('uir', 'deployment-soundoffs', ...)
  name: string
  blob: Blob                    // already compressed (PhotoInput compresses on select)
  uploadedUrl?: string          // checkpoint: where this photo already uploaded (checkpointPhoto); the blob is kept, so an expired checkpoint can upload again
  uploadedAt?: number           // Date.now() of that upload; see checkpointUsable
}

export interface DoneUrlGroup {
  field: string
  multiple: boolean
  urls: string[]
}

export interface QueueItem {
  id: string                    // crypto.randomUUID()
  v: 1
  formId: string                // dispatch key into the handler registry (§4.4)
  userId: string
  clientSubmissionId: string    // idempotency key sent to the server
  kind: 'formdata' | 'object'   // how `payload` is shaped
  payload: Array<[string, string]> | Record<string, unknown>
  doneUrls: DoneUrlGroup[]      // photos already uploaded before going offline
  pendingPhotos: PendingPhoto[] // photos to upload on reconnect
  status: QueueStatus
  attempts: number
  lastError?: string
  lastAttemptAt?: number        // Date.now() of the last replay attempt — drives backoff
  retryAfterMs?: number         // the server's own retry deadline from the last bump, counted from lastAttemptAt (relative, so clock skew cannot matter; #2491). Cleared by every write that does not carry one
  sendingAt?: number            // Date.now() when status became 'sending' — the lease start; absent on rows written before leases
  sendToken?: string            // random per claim (claimSending); only the holder's completeSend applies. Absent on rows written by older tabs
  savedAt: number               // Date.now() at enqueue
  blockedAt?: number            // when an account gate last refused this row (#724): the 14-day rule counts from here, not savedAt (server-dated rows excepted, see applyStale)
  retriedAt?: number            // when the user last tapped Retry (#759): the 14-day rule counts from here too (server-dated rows excepted, see applyStale)
  label: string                 // human summary for the pending/failed list
  note?: string                 // status 'noted' only: what the hub tells the user
  draftCopy?: Record<string, string> // the page's draft data at Submit, by storage key (#776): a good send clears a key only while it still holds this. Absent only on the older app's rows
}

// ── change reactivity ───────────────────────────────────────────────────────
const QUEUE_CHANGE_EVENT = 'ew:queue-change'
const CHANNEL_NAME = 'ew-queue'

let channel: BroadcastChannel | null = null
function getChannel(): BroadcastChannel | null {
  if (channel) return channel
  if (typeof BroadcastChannel === 'undefined') return null
  try { channel = new BroadcastChannel(CHANNEL_NAME) } catch { channel = null }
  return channel
}

function emitQueueChange(): void {
  if (typeof window !== 'undefined') {
    try { window.dispatchEvent(new Event(QUEUE_CHANGE_EVENT)) } catch { /* ignore */ }
  }
  try { getChannel()?.postMessage('change') } catch { /* ignore */ }
}

export function subscribeQueueChange(cb: () => void): () => void {
  if (typeof window === 'undefined') return () => {}
  const onWin = () => cb()
  window.addEventListener(QUEUE_CHANGE_EVENT, onWin)
  const ch = getChannel()
  const onMsg = () => cb()
  ch?.addEventListener('message', onMsg)
  return () => {
    window.removeEventListener(QUEUE_CHANGE_EVENT, onWin)
    ch?.removeEventListener('message', onMsg)
  }
}

// ── CRUD + lifecycle ────────────────────────────────────────────────────────
/** Still owed a send: counts toward "waiting to send". Failed and noted items do not. */
export function isWaiting(item: Pick<QueueItem, 'status'>): boolean {
  return item.status === 'pending' || item.status === 'sending'
}

/** When the current/last send began: the lease stamp, else (older rows) the last attempt, else enqueue time. */
export function sendingSince(item: Pick<QueueItem, 'sendingAt' | 'lastAttemptAt' | 'savedAt'>): number {
  return item.sendingAt ?? item.lastAttemptAt ?? item.savedAt
}

/**
 * A 'sending' row nobody has touched for longer than the lease: its sender is presumed gone.
 * A stamp later than `now` means the device clock was corrected backwards since the send
 * began; the lease would otherwise outlast the correction, so it counts as expired too.
 */
export function isSendingLeaseExpired(
  item: Pick<QueueItem, 'status' | 'sendingAt' | 'lastAttemptAt' | 'savedAt'>, now: number,
): boolean {
  if (item.status !== 'sending') return false
  const since = sendingSince(item)
  return since > now || now - since > SENDING_LEASE_MS
}

/**
 * The first moment (ms epoch) at which the earliest still-fresh 'sending' lease in `items`
 * is expired, or null if there is none. Callers schedule one re-check for then: nothing else
 * looks at a skipped 'sending' row again during a session.
 */
export function nextLeaseExpiry(
  items: ReadonlyArray<Pick<QueueItem, 'status' | 'sendingAt' | 'lastAttemptAt' | 'savedAt'>>, now: number,
): number | null {
  let next: number | null = null
  for (const it of items) {
    if (it.status !== 'sending' || isSendingLeaseExpired(it, now)) continue
    const at = sendingSince(it) + SENDING_LEASE_MS + 1
    if (next === null || at < next) next = at
  }
  return next
}

/** When an account gate last refused this row. A row stored before `blockedAt` existed says so in `lastError` + `lastAttemptAt`. */
export function accountRefusedAt(item: QueueItem): number | undefined {
  if (item.blockedAt !== undefined) return item.blockedAt
  return item.lastError !== undefined && isAccountBlockQueueText(item.lastError) ? item.lastAttemptAt : undefined
}

/**
 * The server dates this row when it arrives: a sound-off or day-off (the ordered families), or an SP inspection without the
 * visit-date marker (readVisitFields' `versioned`), which payroll then credits by its submit time. The last marker wins, as in
 * the replay.
 */
function serverDatesOnArrival(item: Pick<QueueItem, 'formId' | 'payload'>): boolean {
  if (orderingFamily(item.formId) !== null) return true
  if (item.formId !== 'sa-inspection-sp-mcdo' && item.formId !== 'sa-inspection-sp-ps') return false
  return !(Array.isArray(item.payload) && item.payload.filter(([k]) => k === 'visit_fields_v').pop()?.[1] === VISIT_FIELDS_VERSION)
}

/**
 * A server-dated row saved more than STALE_MS ago. A late send would file it under the wrong day or payroll period: its 14 days
 * never restart, and Retry is not offered or applied.
 */
export function isTooOldToSend(item: Pick<QueueItem, 'formId' | 'payload' | 'savedAt'>, now: number): boolean {
  return serverDatesOnArrival(item) && now - item.savedAt > STALE_MS
}

/**
 * The 14-day rule: a waiting row that has been tried reads as too old once STALE_MS has gone by since it was saved. Time blocked
 * by the account does not count, and Retry starts the 14 days again: they run from the latest of savedAt, the last refusal by an
 * account gate (accountRefusedAt) and the last Retry (retriedAt). A stamp ahead of the clock is ignored, or a device clock set
 * back would keep the row for good. Server-dated rows never restart (isTooOldToSend).
 */
function applyStale(item: QueueItem): QueueItem {
  const now = Date.now()
  const serverDated = serverDatesOnArrival(item)
  const restarts = serverDated ? [] : [accountRefusedAt(item), item.retriedAt]
  const since = Math.max(item.savedAt, ...restarts.filter((t): t is number => t !== undefined && t <= now))
  if (isWaiting(item) && item.attempts > 0 && now - since > STALE_MS) {
    return { ...item, status: 'failed', lastError: serverDated ? TOO_OLD_MESSAGE : item.lastError ?? 'Too old to send — please re-file.' }
  }
  return item
}

/**
 * Why a save into the queue failed. These are NOT the same fault and must not
 * be worded the same way to the guard:
 *
 *   • `QUEUE_UNAVAILABLE` — there is no database to write to, and none was ever open
 *     in this tab. The origin has site data blocked (the #1168 condition, see
 *     components/SiteDataBlockedBanner), or IndexedDB is otherwise absent. Nothing about
 *     the phone's free space is wrong; a browser setting has to change. Telling this
 *     guard "storage full" sends them off to delete photos, which cannot possibly help.
 *   • `QUEUE_RETRY` — the save failed transiently and a second tap can succeed: a
 *     connection that was live in this tab died and its one reopen found no database
 *     (or found a dead one). Nothing is blocked and nothing is full, so neither of the
 *     other two pieces of advice applies (#1983); the report is still in the form.
 *   • `QUEUE_STUCK` — the SECOND (and every later) consecutive `QUEUE_RETRY` in this tab (#2022). Some transient-looking
 *     faults never clear until the page is reloaded (a VersionError after another tab or a deploy upgraded the
 *     database, a backing store that stays lost), so "try again" would loop forever. The copy must not tell the guard
 *     to reload: offline, that can drop photos not yet in the draft; it says to keep the page open and send with signal.
 *   • `NOT_SIGNED_IN_AS_OWNER` — the item names account A but the session cookie, read
 *     now, does not name A (another account, signed out, unreadable, or A is signing
 *     out). Nothing is written: the replay would file it under whoever is signed in then.
 *   • `QUEUE_FULL` — the database opened and the write still failed: quota
 *     exhausted (spec §9), or the transaction aborted. Free space is the lead.
 *
 * `idbPutChecked` reports which one it was (lib/offline/idb.ts never throws; it
 * answers committed / failed with a reason / unavailable), and `enqueue` maps
 * that directly.
 */
export type OfflineQueueFailure = 'QUEUE_UNAVAILABLE' | 'QUEUE_RETRY' | 'QUEUE_STUCK' | 'QUEUE_FULL' | 'NOT_SIGNED_IN_AS_OWNER'

/**
 * Consecutive transient (`QUEUE_RETRY`) outcomes of enqueue in this tab: "the same fault again" (#2022). Tab-load state like
 * `everConnected` in idb.ts: a reload clears it. It lives here, not there, because it counts enqueue's outcomes. Rules:
 *   • reset by a committed write, QUEUE_FULL (the write reached a live database, so the connection works) and
 *     QUEUE_UNAVAILABLE; NOT_SIGNED_IN_AS_OWNER leaves it alone (decided before any storage is touched, so it says nothing
 *     about the connection);
 *   • reset by `noteSaveSucceeded`, which submitWithOfflineFallback calls when an ONLINE send confirms a save (NEXT_REDIRECT or
 *     the callback's `{ saved: true }`; a normal return is also the validation path, so it does not count). That path never
 *     calls enqueue, so without this a stale count would survive a recovered connection;
 *   • expired: a transient failure more than RETRY_STREAK_WINDOW_MS after the previous one starts a fresh streak. A tab can
 *     live for days (installed PWA, client-side navigation, a sign-out with no reload), and an unrelated one-off failure
 *     much later must get "try again" on its first tap, not "keep this page open".
 */
let transientStreak = 0
let lastTransientAt = 0

/**
 * How long after one transient failure the next still counts as the same fault. A guard retrying a stuck save taps again
 * within seconds to a minute or two; 5 minutes also covers a slow walk to a spot with signal, and is short enough that an
 * unrelated failure on a later report is not blamed on this one.
 */
export const RETRY_STREAK_WINDOW_MS = 5 * 60_000

/** Forget the streak: a save went through, so whatever failed before is not "the same fault again" (#2022). */
export function noteSaveSucceeded(): void {
  transientStreak = 0
  lastTransientAt = 0
}

/** Test-only: forget the streak (queue.ts keeps it, so idb's reset cannot). */
export function _resetQueueRetryStreakForTests(): void {
  noteSaveSucceeded()
}

/** One more transient failure: the first is `QUEUE_RETRY`, every consecutive one after it `QUEUE_STUCK` (#2022). */
function transientFailure(): OfflineQueueError {
  const now = Date.now()
  if (transientStreak > 0 && now - lastTransientAt > RETRY_STREAK_WINDOW_MS) transientStreak = 0
  lastTransientAt = now
  transientStreak += 1
  return new OfflineQueueError(transientStreak >= 2 ? 'QUEUE_STUCK' : 'QUEUE_RETRY')
}

export class OfflineQueueError extends Error {
  /** Named `reason`, not `cause`: `Error.cause` is a built-in with other semantics. */
  readonly reason: OfflineQueueFailure
  constructor(reason: OfflineQueueFailure) {
    super(reason)
    this.name = 'OfflineQueueError'
    this.reason = reason
  }
}

export async function enqueue(
  item: Omit<QueueItem, 'v' | 'status' | 'attempts' | 'savedAt'>,
): Promise<void> {
  // A7: admitted only under the item's own account, read from the cookie NOW. Checked first, before any storage.
  const session = localSessionUser()
  if (session.kind !== 'user' || session.id !== item.userId || isSignedOutLatched(session)) {
    throw new OfflineQueueError('NOT_SIGNED_IN_AS_OWNER')
  }
  const full: QueueItem = {
    ...item,
    v: QUEUE_VERSION,
    status: 'pending',
    attempts: 0,
    savedAt: Date.now(),
  }
  // The write reports its own outcome; nothing is inferred from a later open (#1962). Three different faults:
  // no database ever opened in this tab (blocked storage: a setting must change) is QUEUE_UNAVAILABLE; a dead
  // connection whose one reopen found none after one had been live, or that stayed dead through that reopen (the
  // write never started), is transient and a second tap can save: QUEUE_RETRY (#1983), and QUEUE_STUCK from the second one in a row on (#2022); only a write that reached a
  // live database and still failed (quota, an abort) is "full".
  const outcome = await idbPutChecked('queue', full)
  if (outcome.status === 'unavailable') {
    if (outcome.hadConnection) throw transientFailure()
    noteSaveSucceeded()
    throw new OfflineQueueError('QUEUE_UNAVAILABLE')
  }
  if (outcome.status === 'failed' && outcome.reason === 'connection') throw transientFailure()
  noteSaveSucceeded()
  if (outcome.status === 'failed') throw new OfflineQueueError('QUEUE_FULL')
  emitQueueChange()
}

export async function listQueue(): Promise<QueueItem[]> {
  const rows = await idbGetAll<QueueItem>('queue')
  return rows.map(applyStale).sort((a, b) => a.savedAt - b.savedAt)
}

/** listQueue, but a failed read (aborted transaction, request error, storage unavailable) is reported instead of passing as an empty queue. */
export async function listQueueChecked(): Promise<{ ok: true; rows: QueueItem[] } | { ok: false; unavailable: boolean }> {
  const res = await idbGetAllChecked<QueueItem>('queue')
  return res.ok ? { ok: true, rows: res.rows.map(applyStale).sort((a, b) => a.savedAt - b.savedAt) } : res
}

export async function countPending(): Promise<number> {
  return (await listQueue()).filter(isWaiting).length
}

/**
 * Fail a row the runner never claimed (unknown shape, retired or unknown form) in ONE transaction that applies only while
 * the stored row is still 'pending'; any other state (another tab claimed it, it was already settled or removed) writes nothing.
 * Resolves true when the 'failed' status was stored.
 */
export async function failIfPending(id: string, error: string): Promise<boolean> {
  const res = await idbTransaction<'applied' | 'lost'>(['queue'], (tx, done) => {
    const store = tx.objectStore('queue')
    const get = store.get(id)
    get.onsuccess = () => {
      const cur = get.result as QueueItem | undefined
      if (!cur || cur.status !== 'pending') { done('lost'); return }
      store.put({ ...cur, status: 'failed', lastError: error, sendingAt: undefined, sendToken: undefined })
      done('applied')
    }
  })
  if (res === 'applied') emitQueueChange()
  return res === 'applied'
}

// ── ownership transactions (the fence; see the header) ───────────────────────
/** Rows of one family must be sent in order; null = independent. */
export function orderingFamily(formId: string): 'guard-duty' | 'sa-duty' | null {
  if (formId === 'guard-soundoff') return 'guard-duty'
  if (formId === 'sa-soundoff') return 'sa-duty'
  return null
}

function isOlder(a: Pick<QueueItem, 'savedAt' | 'id'>, b: Pick<QueueItem, 'savedAt' | 'id'>): boolean {
  return a.savedAt < b.savedAt || (a.savedAt === b.savedAt && a.id < b.id)
}

/**
 * Is `row` held back by an OLDER row of its ordered family (same account) that is still waiting? A
 * predecessor the 14-day rule has already failed (applyStale) no longer waits. Used inside the claim
 * transaction (stored rows) and by the scheduler (the rows it just read).
 */
export function isHeldByFamily(row: QueueItem, all: ReadonlyArray<QueueItem>): boolean {
  const family = orderingFamily(row.formId)
  if (family === null) return false
  return all.some((o) =>
    o.id !== row.id && o.userId === row.userId && orderingFamily(o.formId) === family &&
    isOlder(o, row) && isWaiting(applyStale(o)))
}

/**
 * Answer of a claim: applied (the new token and the row exactly as stored by the claim: send THIS row, not an earlier read),
 * held (an older family row waits), notDue (the stored row is still backing off; nothing written), lost (not pending any
 * more / gone), failed (the transaction did not commit).
 */
export type ClaimResult = { kind: 'applied'; token: string; row: QueueItem } | { kind: 'held' } | { kind: 'notDue' } | { kind: 'lost' } | { kind: 'failed' }

/**
 * pending -> sending in ONE transaction: re-read, require 'pending', require the stored row to be due (`isDue`, judged on the
 * row as stored now, so a backoff another tab just set is honoured), evaluate the family barrier, stamp sendingAt + a new sendToken.
 */
export async function claimSending(id: string, at: number, isDue?: (stored: QueueItem) => boolean): Promise<ClaimResult> {
  const token = crypto.randomUUID()
  const res = await idbTransaction<ClaimResult>(['queue'], (tx, done) => {
    const store = tx.objectStore('queue')
    const get = store.get(id)
    get.onsuccess = () => {
      const cur = get.result as QueueItem | undefined
      if (!cur || cur.status !== 'pending' || applyStale(cur).status !== 'pending') { done({ kind: 'lost' }); return }
      if (isDue && !isDue(cur)) { done({ kind: 'notDue' }); return }
      const write = () => {
        const row: QueueItem = { ...cur, status: 'sending', sendingAt: at, sendToken: token }
        store.put(row)
        done({ kind: 'applied', token, row })
      }
      if (orderingFamily(cur.formId) === null) { write(); return }
      const all = store.getAll()
      all.onsuccess = () => {
        if (isHeldByFamily(cur, (all.result ?? []) as QueueItem[])) done({ kind: 'held' })
        else write()
      }
    }
  })
  if (res?.kind === 'applied') emitQueueChange()
  return res ?? { kind: 'failed' }
}

/** What a finished attempt does to its row. */
export type SendOutcome =
  | { kind: 'dequeue' }
  | { kind: 'note'; note: string }
  | { kind: 'bump'; error: string; at: number; retryAfterMs?: number }
  | { kind: 'fail'; error: string }
  | { kind: 'release' }

/** applied: stored. lost: the row is no longer ours (nothing written). failed: the transaction did not commit, so ownership is unproven. */
export type CompleteAnswer = 'applied' | 'lost' | 'failed'

/**
 * Finish a send in ONE transaction, only while the stored row is still ours:
 *  - `token` set: status 'sending' and the same sendToken;
 *  - `token` null (the claim did not persist): a row with NO token that is pending|sending, and only while
 *    `epochCurrent()` says the drain that holds the exclusive lock is still running. It is evaluated inside
 *    the transaction, so a late result after the drain ended is refused. A different stored token is never ours.
 */
export async function completeSend(
  id: string, token: string | null, epochCurrent: () => boolean, outcome: SendOutcome,
): Promise<CompleteAnswer> {
  const res = await idbTransaction<'applied' | 'lost'>(['queue'], (tx, done) => {
    const store = tx.objectStore('queue')
    const get = store.get(id)
    get.onsuccess = () => {
      const cur = get.result as QueueItem | undefined
      const ours = !!cur && (token !== null
        ? cur.status === 'sending' && cur.sendToken === token
        : cur.sendToken === undefined && isWaiting(cur) && epochCurrent())
      if (!cur || !ours) { done('lost'); return }
      switch (outcome.kind) {
        case 'dequeue': store.delete(id); break
        case 'note':
          store.put({ ...cur, status: 'noted', note: outcome.note, lastError: undefined, pendingPhotos: [], sendingAt: undefined, sendToken: undefined })
          break
        case 'bump':
          store.put({ ...cur, attempts: cur.attempts + 1, status: 'pending', lastError: outcome.error, lastAttemptAt: outcome.at, retryAfterMs: outcome.retryAfterMs, sendingAt: undefined, sendToken: undefined,
            // Otherwise keep the earlier refusal: the new lastError would hide the one an older row only has there.
            blockedAt: isAccountBlockQueueText(outcome.error) ? outcome.at : accountRefusedAt(cur) })
          break
        case 'fail':
          store.put({ ...cur, status: 'failed', lastError: outcome.error, sendingAt: undefined, sendToken: undefined })
          break
        case 'release':
          store.put({ ...cur, status: 'pending', sendingAt: undefined, sendToken: undefined })
          break
      }
      done('applied')
    }
  })
  if (res === 'applied') emitQueueChange()
  return res ?? 'failed'
}

/**
 * Restart the lease of a row this attempt claimed (status 'sending', same sendToken), in one transaction. The runner
 * stamps just before it dispatches the handler, so the lease (5 min) is counted from the dispatch and not from a claim
 * that a slow upload may have left minutes behind. 'lost' = the row is no longer ours: nothing is written and the
 * caller must not dispatch.
 */
export async function restampSending(id: string, token: string, at: number): Promise<CompleteAnswer> {
  const res = await idbTransaction<'applied' | 'lost'>(['queue'], (tx, done) => {
    const store = tx.objectStore('queue')
    const get = store.get(id)
    get.onsuccess = () => {
      const cur = get.result as QueueItem | undefined
      if (!cur || cur.status !== 'sending' || cur.sendToken !== token) { done('lost'); return }
      store.put({ ...cur, sendingAt: at })
      done('applied')
    }
  })
  return res ?? 'failed'
}

/**
 * Checkpoint one uploaded photo on the row in ONE transaction: the row must still be ours (same rule as completeSend) AND
 * pendingPhotos must still have `expect.count` entries with the same field and name at `index` (it is written only at
 * enqueue and cleared by a note, so a mismatch means the row is not the one we uploaded for). Applies
 * { uploadedUrl, uploadedAt } to that entry and restamps sendingAt (a row still 'sending'). 'lost' writes nothing.
 */
export async function checkpointPhoto(
  id: string, token: string | null, epochCurrent: () => boolean,
  index: number, expect: { field: string; name: string; count: number }, url: string, at: number,
): Promise<CompleteAnswer> {
  const res = await idbTransaction<'applied' | 'lost'>(['queue'], (tx, done) => {
    const store = tx.objectStore('queue')
    const get = store.get(id)
    get.onsuccess = () => {
      const cur = get.result as QueueItem | undefined
      const ours = !!cur && (token !== null
        ? cur.status === 'sending' && cur.sendToken === token
        : cur.sendToken === undefined && isWaiting(cur) && epochCurrent())
      const p = cur?.pendingPhotos[index]
      if (!cur || !ours || cur.pendingPhotos.length !== expect.count || !p || p.name !== expect.name || p.field !== expect.field) { done('lost'); return }
      const pendingPhotos = cur.pendingPhotos.map((x, i) => (i === index ? { ...x, uploadedUrl: url, uploadedAt: at } : x))
      store.put({ ...cur, pendingPhotos, ...(cur.status === 'sending' ? { sendingAt: at } : {}) })
      done('applied')
    }
  })
  return res ?? 'failed'
}

/**
 * Return a 'sending' row whose lease has run out to 'pending', judged on the CURRENT stored row inside the
 * transaction (a lease restamped since the caller read it is not reclaimed) and clearing sendToken. The first
 * interruption of a never-completed row (attempts 0, no lastAttemptAt) is free; any other counts an attempt.
 * `stampCeiling`: the stamp is the send's start, but never later than this (a clock corrected backwards).
 */
export async function reclaimIfExpired(id: string, error: string, now: number, stampCeiling: number): Promise<CompleteAnswer> {
  const res = await idbTransaction<'applied' | 'lost'>(['queue'], (tx, done) => {
    const store = tx.objectStore('queue')
    const get = store.get(id)
    get.onsuccess = () => {
      const cur = get.result as QueueItem | undefined
      if (!cur || !isSendingLeaseExpired(cur, now)) { done('lost'); return }
      const first = cur.attempts === 0 && cur.lastAttemptAt === undefined
      store.put({
        ...cur, status: 'pending', lastError: error, lastAttemptAt: Math.min(sendingSince(cur), stampCeiling),
        attempts: first ? cur.attempts : cur.attempts + 1, retryAfterMs: undefined, sendingAt: undefined, sendToken: undefined,
        blockedAt: accountRefusedAt(cur), // read from the row as stored: the new lastError and lastAttemptAt would hide an older row's refusal
      })
      done('applied')
    }
  })
  if (res === 'applied') emitQueueChange()
  return res ?? 'failed'
}

/**
 * Failed -> pending for the user's Retry, in one transaction that applies only while the stored row reads as failed (stored
 * 'failed', or too old by applyStale). A live claim is never overwritten, and a row too old to send (isTooOldToSend) or not
 * the signed-in account's (read now, as in dequeueOwn) is not touched. Same fields as a counted attempt with lastAttemptAt 0
 * (never inside a backoff window), plus retriedAt.
 */
export async function retryFailed(id: string): Promise<CompleteAnswer> {
  const res = await idbTransaction<'applied' | 'lost'>(['queue'], (tx, done) => {
    const store = tx.objectStore('queue')
    const get = store.get(id)
    get.onsuccess = () => {
      const cur = get.result as QueueItem | undefined
      const now = Date.now()
      // An old row mid-send reads as failed too: it is only ours once its sender's lease has run out.
      const live = cur?.status === 'sending' && !isSendingLeaseExpired(cur, now)
      if (!cur || live || applyStale(cur).status !== 'failed' || isTooOldToSend(cur, now)) { done('lost'); return }
      // The list filters by owner on a delayed read: the account may have changed since the row was shown.
      const session = localSessionUser()
      if (session.kind !== 'user' || session.id !== cur.userId || isSignedOutLatched(session)) { done('lost'); return }
      store.put({ ...cur, attempts: cur.attempts + 1, status: 'pending', lastError: 'Retrying…', lastAttemptAt: 0, retriedAt: now, retryAfterMs: undefined, sendingAt: undefined, sendToken: undefined,
        // 'Retrying…' replaces the lastError an older row's refusal is only recorded in (#760 reads it).
        blockedAt: accountRefusedAt(cur) })
      done('applied')
    }
  })
  if (res === 'applied') emitQueueChange()
  return res ?? 'failed'
}

export async function dequeue(id: string): Promise<void> {
  await idbDelete('queue', id)
  emitQueueChange()
}

/**
 * The UI's delete (Discard / Dismiss): refuses, deleting nothing, unless the item's own account is
 * the one the session cookie names right now (read after the item is) and is not signing out. The
 * hub must never delete another account's report (A0; "never delete queue items"). Returns whether
 * the item was deleted.
 */
export async function dequeueOwn(id: string): Promise<boolean> {
  const cur = await idbGet<QueueItem>('queue', id)
  if (!cur) return false
  const session = localSessionUser()
  if (session.kind !== 'user' || session.id !== cur.userId || isSignedOutLatched(session)) return false
  await idbDelete('queue', id)
  emitQueueChange()
  return true
}

export async function clearFailed(): Promise<void> {
  const rows = await listQueue()
  for (const r of rows) if (r.status === 'failed') await idbDelete('queue', r.id)
  emitQueueChange()
}
