// lib/offline/run-queue.ts
// The drain core (spec §4 diagram). Single-flight (module lock + a cross-tab
// Web Lock), oldest-first. A row left in 'sending' by a tab that went away is
// reclaimed once its lease (SENDING_LEASE_MS) expires. Retry on schedule: every
// call (drained or skipped) reports when the caller should look again (see
// recheckAfter: the earliest moment any waiting row of the signed-in account becomes
// eligible), so no waiting row is ever left with nobody scheduled to revisit it. Offline or online
// the answer is the same (QueueRunner's timer fires once and clears itself while offline). A queue read
// that FAILS (aborted transaction, request error) never reads as an empty queue: it prunes no per-tab
// memory and re-checks after LOCK_HELD_RECHECK_MS. So does a read that could not open the database at all: a failed open is retried on the next call, so it re-checks at the same slow pace.
// For each pending item belonging to the account the session cookie names (read now, per item, and
// again just before the handler: Fable F1) and past its backoff window: upload any stashed photo blobs via PR6's uploadWithProgress, inject
// the resulting URLs, then replay through the registered handler. On success
// dequeue + clear the form's PR4 draft (the guard isn't on the landing page
// when the queue drains, so FlashToast can't do it). The QueueRunner component
// is a thin shell over this.
//
// Ownership and order (queue.ts has the transactions; its header has the full rule):
//  - Fence. A row is sent only after claimSending commits status 'sending' + a fresh sendToken in one
//    transaction; every completion (completeSend: dequeue | note | bump | fail | release) is one
//    transaction that applies only while the stored row still carries that token. A stale result
//    ('lost': reclaimed, resent elsewhere, deleted) writes nothing and has no side effect: no draft is
//    cleared, no toast shown.
//  - Epoch. The cross-tab Web Lock is the other proof of exclusivity. Each drain that was GRANTED the lock
//    gets an epoch number (set inside the lock callback, cleared when it ends; the no-Locks fallback has
//    none). A claim that did not persist ('failed') is dispatched only under a granted lock AND only after a
//    successful fresh read shows the row still pending, past its backoff and not held by an older row of its
//    family (the lock proves nobody else sends, not that the row may go); otherwise it stays pending untouched.
//    The claim also judges the row as STORED (backoff via its isDue callback) and hands that row back: the attempt
//    sends it, not the snapshot read at the start of the pass. The completion accepts a TOKENLESS stored row only while that same epoch is current, so a late result
//    after the drain ended is never accepted, and a different stored token never is. Without a granted
//    lock an unpersisted claim is not dispatched this pass: the row waits LOCK_HELD_RECHECK_MS.
//  - Side effects (draft clear, 'already filed' toast) run when the completion answered 'applied', or
//    'failed' (the transaction did not commit, ownership unproven) while this drain's epoch is current.
//    Per-tab memory (attemptMemory) is dropped only after an applied terminal outcome or a successful
//    read showing the row left the waiting set (hard rule h11: storage may fail, behaviour may not).
//  - Deadlines. An upload that goes silent for UPLOAD_STALL_MS, or never gets a token (SESSION_TIMEOUT_MS), ends as a
//    transient failure (upload-photo-xhr.ts), and its token wait and transfer stop on this attempt's abort signal;
//    a big file that keeps progressing is never cut off. The handler is raced against HANDLER_TIMEOUT_MS (twice the 60 s
//    server action limit, app/dashboard/layout.tsx maxDuration). On timeout the row is LEFT 'sending' with its token (no
//    attempt, no bump): sendingAt was restamped just before the dispatch, so the 5-minute lease is the hold, successors
//    of its family are already held behind a 'sending' row, and after the lease the ordinary reclaim takes over. The drain
//    ENDS on the first timeout, and the abandoned call becomes a module-level gate: Next runs a tab's server actions one
//    at a time, so while it is unsettled this tab makes NO handler call (a drain only reclaims, then reports a
//    LOCK_HELD_RECHECK_MS re-check; no attempt is counted for the rows it did not send). When the abandoned call settles
//    the gate clears and its answer goes through the same fenced completion as any other: a late success completes the row
//    if the token is still ours, a reclaimed row is left alone, and an abandoned attempt never runs the side effects of
//    a transaction that did not commit.
//  - Server deadline. A transient answer may carry the server's own retry deadline (retryAfterMs, relative, capped at MAX_SERVER_RETRY_MS);
//    the row waits max(backoff, deadline) from lastAttemptAt, in the stored row AND this tab's attemptMemory (set before the write, so a
//    write that does not stick keeps it), and recheckAfter still looks at least every MAX_BACKOFF_MS. Any other write to the row clears it.
//  - Handler context. Each handler call gets ctx.isCurrent() (attempt not abandoned, the cookie still names the item's
//    owner, no sign-out, the attempt's claim still this tab's); a handler that would dispatch a second request asks first
//    (soundoff's quick_restart / micro_shift confirm is the only one).
//  - Photo checkpoints. Each photo is checkpointed on its row the moment it uploads (queue.ts checkpointPhoto: one fenced
//    transaction, which also restamps the lease), and uploadPending reuses a usable checkpoint instead of uploading
//    again, so a retry after a transient send failure uploads nothing that already went up and the URLs keep their
//    enqueue order. A checkpoint that did not stick (the write answered 'failed') is kept in uploadedMemory, by row and
//    photo index, with the same age rule; a checkpoint older than CHECKPOINT_MAX_AGE_MS, or dated ahead of the clock,
//    counts as not uploaded (the orphan cleanup could have deleted it). uploadedMemory follows attemptMemory: dropped
//    only after an applied terminal outcome or a successful read showing the row left the waiting set.
//  - Account switch. While uploads run the owner is watched (OWNER_WATCH_MS); when the cookie no longer names the item's
//    account the uploads are aborted and the row is handed back untouched (no attempt counted). Photos already
//    checkpointed stay checkpointed.
//  - Order. Rows of one ordered family (queue.ts orderingFamily) are claimed oldest first; a claim answers
//    'held' while an older row of the family waits, which counts no attempt. recheckAfter gives a held
//    row no time of its own: its predecessor's schedule is the one that matters.

import { contentTypeFor } from '@/lib/storage/photo-bucket-limits'
import { safeExtension } from '@/lib/storage/safe-extension'
import { retiredRefOutcome } from '@/lib/storage/retired-ref-error'
import { uploadWithProgress, checkLoginActive, type XhrUploadResult, type XhrUploadOpts } from '@/lib/storage/upload-photo-xhr'
import { clearDraftsByPrefix, DEFAULT_TTL_MS, readDraftData, removeDraft } from '@/lib/forms/draft-storage'
import { draftClearTargets } from './replay-draft-clear'
import {
  listQueueChecked, claimSending, completeSend, restampSending, checkpointPhoto, checkpointUsable, reclaimIfExpired, failIfPending, isHeldByFamily,
  isSendingLeaseExpired, nextLeaseExpiry, sendingSince, accountRefusedAt, SENDING_LEASE_MS,
  type QueueItem, type PendingPhoto, type SendOutcome, type CompleteAnswer,
} from './queue'
import { accountGateResult, getQueueHandler, type ReplayContext, type ReplayResult } from './queue-handlers'
import { LOGIN_NOT_ACTIVE_BODY } from '@/lib/auth/account-gate'
import { backoffMs, MAX_BACKOFF_MS, storedEligibleAt, waitMs } from './retry-schedule'
import { idbGet, idbPut } from './idb'
import { localSessionUser } from './local-session'
import { isSignedOutLatched } from './notices'
import { isRetiredForm, retiredFormMessage, UNKNOWN_FORM_MESSAGE } from './retired-forms'
import { logSlug } from '@/lib/monitoring/log-slug'

type UploadFn = (file: File, opts: Pick<XhrUploadOpts, 'path' | 'signal' | 'expectedUserId'> & { bucket: 'photos' | 'videos' | 'movement-documents' }) => Promise<XhrUploadResult>


export { SENDING_LEASE_MS }

/** A scheduled re-check is never sooner than this after the call that computed it (no tight loop). */
const RECHECK_FLOOR_MS = 1_000
/** A call skipped because ANOTHER TAB holds the drain lock looks again no sooner than this: the holder drains eligible rows itself, this tab only needs a slow look in case the holder dies. */
export const LOCK_HELD_RECHECK_MS = 30_000
/** A drain call re-runs reclaim+send at most this many times (the extra pass picks up a lease that expired mid-drain). */
const MAX_PASSES = 2

/**
 * How long the runner waits for one replay (server action) before it stops waiting. The server limit is 60 s
 * (app/dashboard/layout.tsx: maxDuration = 60); twice that leaves room for a slow link, and the handler payload is small
 * (photos are uploaded separately).
 */
export const HANDLER_TIMEOUT_MS = 120_000

/** While a row's uploads run, the signed-in account is looked at this often; a different one aborts the uploads. */
const OWNER_WATCH_MS = 500

/** Web Locks name that makes a drain single-flight across tabs. */
export const DRAIN_LOCK_NAME = 'ew-offline-queue-drain'

// True whether the row is later retried or aged out by the 14-day rule, so it never promises a retry.
const INTERRUPTED_MESSAGE = 'Sending was interrupted.'

// The retry timing lives in ./retry-schedule (pure, so the /offline hub can show it without importing this module); the runner's exports are unchanged.
export { backoffMs, storedEligibleAt }

export interface RunQueueDeps {
  /** Injectable upload transport (defaults to PR6's uploadWithProgress). */
  upload?: UploadFn
  /** Injectable login check (defaults to checkLoginActive). */
  checkLogin?: typeof checkLoginActive
  /** Injectable clock for backoff tests. */
  now?: () => number
  /** Called when a replay succeeded with a note (nothing new saved) — QueueRunner toasts it. */
  onNote?: (item: QueueItem, note: string) => void
  /** Test hook: replaces HANDLER_TIMEOUT_MS (a fake clock cannot drive the real timer: fake-indexeddb schedules on setTimeout). */
  handlerTimeoutMs?: number
  /** Test-only: stamp attempts/lastAttemptAt on one item before the run. */
  _seedAttempt?: { id: string; attempts: number; at: number }
}

/** What a drain call tells its caller. recheckAt (ms epoch) = drain again then; null = nothing to wait for (no signed-in account, or no waiting row). */
export interface RunQueueResult {
  /** False when the call was skipped (a drain is already running here, or another tab holds the drain lock). */
  ran: boolean
  recheckAt: number | null
}

let running = false

// Per-tab memory of the throttle (R6-F1). Every queue write goes through idbPut, which answers false
// (it does not throw) when the transaction aborts (quota, storage error), and the queue helpers ignore
// that. If the stamps never stick, the stored backoff would never apply and the runner would resend (or
// re-reclaim) once a second for as long as the tab is open. So the schedule is also kept here, and
// pendingEligibleAt takes whichever of the two says later (hard rule h11: no essential behaviour on storage).
/** Send attempts this tab made: row id -> attempts counted (like a 'bump' completion would) and when the last one ended. */
const attemptMemory = new Map<string, { attempts: number; at: number; retryAfterMs?: number }>()
/**
 * A rate-limit refusal holds the account's OTHER rows of the same form (#304): they would only be refused again by the same bucket: a wasted request
 * each, and every row's attempt count and backoff inflated for nothing. Key: userId + formId (one form = one action = one gate); value: when the refusal came and the server's
 * relative deadline. Memory only (after a reload one row re-learns it); ignored once the deadline has passed.
 */
const rateLimitHold = new Map<string, { at: number; ms: number }>()
const holdKey = (userId: string, formId: string) => `${userId}\u0000${formId}`
/** The end of the hold on this account's rows of this form, or t when none is running (a clock set backwards past the deadline's cap never extends it). */
function rateLimitHoldEnd(userId: string, formId: string, t: number): number {
  const key = holdKey(userId, formId)
  const h = rateLimitHold.get(key)
  if (!h) return t
  if (h.at > t || h.at + h.ms <= t) { rateLimitHold.delete(key); return t }
  return h.at + h.ms
}
/** When this tab last tried to reclaim an expired 'sending' row (whether or not the write stuck). */
const reclaimMemory = new Map<string, number>()
/** Rows whose 'already filed' note this tab already announced; the 'note' completion's write may not have stuck. */
const notedAnnounced = new Set<string>()

/**
 * The replay this tab stopped waiting for (timed out), until it settles. Next runs a tab's server actions one at a time, so
 * while it is unsettled a further handler call would only queue behind it: this tab makes none (see the header).
 */
let abandonedHandler: Promise<void> | null = null
/** The attempts whose handler call is in flight in this tab, by row id: ctx.isCurrent() requires its own attempt to be the live one. */
const liveAttempts = new Map<string, Attempt>()

/** Photos this tab uploaded whose checkpoint write did not stick: row id -> photo index -> where it went and when (same age rule as a stored checkpoint). */
const uploadedMemory = new Map<string, Map<number, { url: string; at: number }>>()

/** Rows this tab could not claim durably while holding no granted Web Lock: id -> when. Not dispatched; they wait LOCK_HELD_RECHECK_MS (memory only). */
const unclaimedMemory = new Map<string, number>()

// The exclusive-lock epoch of the drain now running: set inside the granted Web Lock callback, null otherwise
// (no lock held, or the Locks API is unavailable). An unpersisted claim is only ever trusted for this epoch.
let epochCounter = 0
let activeEpoch: number | null = null
function epochIsCurrent(epoch: number | null): boolean {
  return epoch !== null && epoch === activeEpoch
}

/** Test-only: forget the per-tab throttle state. */
export function _resetRunQueueMemoryForTests(): void {
  attemptMemory.clear(); rateLimitHold.clear(); reclaimMemory.clear(); notedAnnounced.clear(); unclaimedMemory.clear(); uploadedMemory.clear()
  abandonedHandler = null; liveAttempts.clear()
}
/** Test-only: how many rows the per-tab throttle state currently remembers. */
export function _runQueueMemorySizeForTests(): number {
  return attemptMemory.size + rateLimitHold.size + reclaimMemory.size + notedAnnounced.size + unclaimedMemory.size + uploadedMemory.size
}

/**
 * What one queue read found. `failed`: the read did not happen (aborted transaction, request error, storage
 * unavailable) and `rows` is [] only because of that.
 */
interface QueueRead { rows: QueueItem[]; failed: boolean }

/**
 * Read the queue and drop memory for rows that left it (bounded memory); a row that is failed/noted no longer waits for a retry.
 * A FAILED read prunes nothing: it would put every waiting row back on the 1 s floor (and repeat its note) after one bad read
 * (R7-B1). A successful read prunes, also of a genuinely empty queue: the checked read tells the two apart (#1880).
 */
async function readQueue(): Promise<QueueRead> {
  const res = await listQueueChecked()
  if (!res.ok) return { rows: [], failed: true }
  const rows = res.rows
  const byId = new Map(rows.map((r) => [r.id, r]))
  for (const id of [...attemptMemory.keys()]) {
    const st = byId.get(id)?.status
    if (st !== 'pending' && st !== 'sending') attemptMemory.delete(id)
  }
  for (const id of [...reclaimMemory.keys()]) {
    if (byId.get(id)?.status !== 'sending') reclaimMemory.delete(id)
  }
  for (const id of [...unclaimedMemory.keys()]) {
    const st = byId.get(id)?.status
    if (st !== 'pending' && st !== 'sending') unclaimedMemory.delete(id)
  }
  for (const id of [...uploadedMemory.keys()]) {
    const st = byId.get(id)?.status
    if (st !== 'pending' && st !== 'sending') uploadedMemory.delete(id)
  }
  for (const id of [...notedAnnounced]) if (!byId.has(id)) notedAnnounced.delete(id)
  return { rows, failed: false }
}

function recordAttempt(item: QueueItem, at: number): void {
  const prev = attemptMemory.get(item.id)
  attemptMemory.set(item.id, { attempts: Math.max(prev?.attempts ?? 0, item.attempts) + 1, at })
}

/** Fail a row that was never claimed (unknown shape / no handler), only while it is still pending in the store; once 'failed' is stored the row no longer waits for a retry, so a later Retry starts fresh. */
async function failPermanently(id: string, error: string): Promise<void> {
  if (await failIfPending(id, error)) { attemptMemory.delete(id); uploadedMemory.delete(id) }
}

/** One claimed (or under-lock) send: which row, the stored token proving it (null = the claim did not persist) and the drain's lock epoch. */
interface Attempt { item: QueueItem; token: string | null; epoch: number | null; abandoned: boolean }

/**
 * Finish an attempt through its fenced transaction. Memory follows the answer: the in-memory backoff stamp is
 * moved to the end of a bumped attempt; an attempt's memory is dropped only after an APPLIED terminal outcome
 * (a failed or lost write keeps it, so the throttle still holds). `effects`: may the caller clear the draft and
 * announce a note? Yes when applied, or when the transaction did not commit but this drain still holds the
 * exclusive lock (the write is retried on schedule; the row is ours). Never for a lost row, a late result, or an
 * abandoned (timed-out) attempt whose transaction did not commit: this is the one place that decides.
 */
async function finish(a: Attempt, outcome: SendOutcome): Promise<{ answer: CompleteAnswer; effects: boolean }> {
  if (outcome.kind === 'bump') {
    const m = attemptMemory.get(a.item.id)
    if (m) { m.at = outcome.at; m.retryAfterMs = outcome.retryAfterMs } // before the write: a write that does not stick keeps the deadline in memory (h11)
  }
  const answer = await completeSend(a.item.id, a.token, () => epochIsCurrent(a.epoch), outcome)
  if (answer === 'applied' && (outcome.kind === 'dequeue' || outcome.kind === 'note' || outcome.kind === 'fail')) {
    attemptMemory.delete(a.item.id)
    uploadedMemory.delete(a.item.id)
  }
  return { answer, effects: answer === 'applied' || (answer === 'failed' && !a.abandoned && epochIsCurrent(a.epoch)) }
}

/** True when this tab tried to reclaim the row within LOCK_HELD_RECHECK_MS (a clock set backwards does not hold it back). */
function reclaimTriedRecently(id: string, t: number): number | null {
  const tried = reclaimMemory.get(id)
  return tried !== undefined && t - tried >= 0 && t - tried < LOCK_HELD_RECHECK_MS ? tried : null
}

/** The account the session cookie names right now, or null (signed out, unreadable, or a sign-out under way): the only account whose rows this module may touch. */
function signedInOwner(): string | null {
  const session = localSessionUser()
  return session.kind === 'user' && !isSignedOutLatched(session) ? session.id : null
}

/** May this item be replayed right now? Only while the cookie, read now, names its owner and no sign-out is under way. */
function ownerSignedIn(item: Pick<QueueItem, 'userId'>): boolean {
  return signedInOwner() === item.userId
}

function blobToFile(p: PendingPhoto): File {
  // A type-less blob (some HEIC/PDF picks) would upload as octet-stream and hit the bucket's MIME allow-list; take the type from the file name instead.
  return new File([p.blob], p.name, { type: p.blob.type || contentTypeFor({ name: p.name }) })
}

type UploadResult =
  | { ok: true; urls: Record<string, string[]> }
  | { ok: false; permanentError?: string; /** the account changed: nothing more was uploaded */ stopped?: true; /** the row is no longer ours */ lost?: true; /** the login is not active: storage refused the upload (#724), or the check before it said so (#760) */ loginOff?: true }

/**
 * Upload the row's photos in order, skipping every photo that already uploaded (a usable stored checkpoint, or this
 * tab's own memory of one whose write did not stick), and checkpoint each new upload before the next starts.
 * A row an account gate refused before asks, once, whether the login is active before its first upload (#760).
 */
async function uploadPending(
  item: QueueItem, a: Attempt, upload: UploadFn, checkLogin: typeof checkLoginActive, now: () => number, signal: AbortSignal,
): Promise<UploadResult> {
  const urls: Record<string, string[]> = {}
  let askLogin = accountRefusedAt(item) !== undefined
  // Seed with the already-uploaded URLs the form captured before going offline.
  for (const g of item.doneUrls) (urls[g.field] ??= []).push(...g.urls)
  for (const [i, p] of item.pendingPhotos.entries()) {
    const t = now()
    const mem = uploadedMemory.get(item.id)?.get(i)
    const stored = checkpointUsable(p.uploadedAt, p.uploadedUrl, t) ? { url: p.uploadedUrl!, at: p.uploadedAt! } : null
    const kept = mem && checkpointUsable(mem.at, mem.url, t) ? mem : null
    const done = stored && kept ? (kept.at > stored.at ? kept : stored) : (stored ?? kept)
    if (done) { (urls[p.field] ??= []).push(done.url); continue }
    // The account can change between photos: stop before spending data on a row that is no longer this session's.
    if (!ownerSignedIn(item)) return { ok: false, stopped: true }
    // With the login off storage refuses only after the body is sent: ask first. No answer uploads as usual.
    if (askLogin) {
      askLogin = false
      if ((await checkLogin({ expectedUserId: item.userId, signal })) === 'inactive') return { ok: false, loginOff: true }
      if (!ownerSignedIn(item)) return { ok: false, stopped: true }
    }
    const path = `${p.folder}/${item.userId}/${now()}-${crypto.randomUUID()}.${safeExtension({ name: p.name, type: p.blob.type }, 'jpg')}`
    const res = await upload(blobToFile(p), { bucket: p.bucket, path, signal, expectedUserId: item.userId })
    // Storage refused the file for its size/type: the same blob never succeeds, so fail the item instead of retrying forever.
    // `accountMismatch` (the browser session / server token is another account's) is NOT a rejection: the row stays pending
    // and is retried with backoff; the owner watch above hands it back untouched when the cookie itself swaps accounts.
    // On photos / videos the insert policy for our paths is is_active_user() + the bucket, so a row-level-security refusal means the
    // login is not active. movement-documents' policy also checks role and path: its refusal stays a plain upload failure.
    if (!res.ok) {
      if (res.rejected) return { ok: false, permanentError: res.error }
      return res.denied && (p.bucket === 'photos' || p.bucket === 'videos') ? { ok: false, loginOff: true } : { ok: false }
    }
    const at = now()
    const answer = await checkpointPhoto(item.id, a.token, () => epochIsCurrent(a.epoch), i, { field: p.field, name: p.name, count: item.pendingPhotos.length }, res.url, at)
    if (answer === 'applied') uploadedMemory.get(item.id)?.delete(i)
    else {
      // Stored or not, this tab knows the photo is up: remember it so a retry does not upload it again (hard rule h11).
      const byIndex = uploadedMemory.get(item.id) ?? new Map<number, { url: string; at: number }>()
      byIndex.set(i, { url: res.url, at })
      uploadedMemory.set(item.id, byIndex)
      if (answer === 'lost') return { ok: false, lost: true }
    }
    ;(urls[p.field] ??= []).push(res.url)
  }
  return { ok: true, urls }
}

/**
 * Run `body` under the cross-tab drain lock so two tabs never drain at once.
 * `ifAvailable`: another tab already draining means this tab simply skips (`ran: false`).
 * The Locks API is an extra, never a requirement — absent or failing, the
 * caller's module lock alone still applies (hard rule h11).
 */
async function withDrainLock<T>(body: (epoch: number | null) => Promise<T>): Promise<{ ran: true; value: T } | { ran: false }> {
  let locks: LockManager | undefined
  try { locks = typeof navigator !== 'undefined' ? navigator.locks : undefined } catch { locks = undefined }
  if (!locks) return { ran: true, value: await body(null) }
  let entered = false
  let out: { ran: true; value: T } | { ran: false } = { ran: false }
  try {
    await locks.request(DRAIN_LOCK_NAME, { ifAvailable: true }, async (lock) => {
      entered = true
      if (!lock) return // another tab holds it and is draining
      // Granted: this drain is the exclusive one until the callback returns. The epoch number is the proof
      // an unpersisted claim relies on; it ends (activeEpoch cleared) the moment the lock is released.
      const epoch = ++epochCounter
      activeEpoch = epoch
      try { out = { ran: true, value: await body(epoch) } }
      finally { if (activeEpoch === epoch) activeEpoch = null }
    })
    return out
  } catch (e) {
    if (entered) throw e // the drain itself failed — not a Locks problem
  }
  return { ran: true, value: await body(null) } // Locks unusable: fall back to the module lock alone (no epoch: nothing proves exclusivity)
}

/**
 * Return the signed-in account's 'sending' rows whose sender is gone to 'pending'. Only rows
 * whose owner the cookie names right now (read per row) are touched: another account's rows,
 * or any row during a sign-out, are left exactly as they are.
 *
 * The first interruption of a never-completed row (attempts 0, no marker) is free: it
 * goes back without an attempt, so the 14-day stale rule (attempts > 0) cannot fail an
 * old row that was never actually resent, and this same pass sends it. A row that is
 * interrupted again (marker present) or already has attempts is counted, so a payload
 * that keeps killing the tab still ends at the 14-day rule instead of looping for free.
 * Either way the stamp is the interrupted send's start, not now: the backoff has long
 * passed, so the row can drain in this same pass. A stamp ahead of the clock (clock
 * corrected backwards) is clamped to just past the longest backoff, so lastAttemptAt is
 * never in the future and the row is eligible now rather than when the clock catches up.
 */
async function reclaimExpiredSending(userId: string, now: () => number): Promise<void> {
  const t = now()
  for (const r of (await readQueue()).rows) {
    if (r.userId !== userId || !isSendingLeaseExpired(r, t)) continue
    if (!ownerSignedIn(r)) break // the account changed under us: this and every later row stays as it is
    if (reclaimTriedRecently(r.id, t) !== null) continue // tried a moment ago and it did not stick: not again within 30 s
    reclaimMemory.set(r.id, t)
    // The transaction re-checks the CURRENT row's lease (a send restamped since our read is not reclaimed) and clears its token.
    await reclaimIfExpired(r.id, INTERRUPTED_MESSAGE, t, t - Math.max(SENDING_LEASE_MS, MAX_BACKOFF_MS) - 1)
  }
}

/** When this pending row may be sent: its backoff end, or t when it is eligible now. */
function pendingEligibleAt(item: QueueItem, t: number): number {
  const stored = storedEligibleAt(item, t)
  // The later of the stored schedule and this tab's own memory of its attempts (the stamp may not have stuck).
  const m = attemptMemory.get(item.id)
  const remembered = m && m.at <= t ? m.at + waitMs(m.attempts, m.retryAfterMs) : t
  // A claim this tab could not make durable (and held no granted lock for) waits the slow re-check interval.
  const u = unclaimedMemory.get(item.id)
  const unclaimed = u !== undefined && u <= t ? u + LOCK_HELD_RECHECK_MS : t
  return Math.max(stored, remembered, unclaimed, rateLimitHoldEnd(item.userId, item.formId, t))
}

/**
 * THE scheduling rule (retry on schedule). From a FRESH read of the rows, every drain call (ran or skipped, any trigger) reports the earliest moment any of this
 * signed-in account's waiting rows becomes eligible:
 *  - a 'sending' row with a fresh lease: when the lease runs out;
 *  - a 'sending' row already expired (not cleared by this call): now;
 *  - a 'pending' row: its backoff end (lastAttemptAt + backoffMs(attempts)), or now if eligible.
 * Floored at now + RECHECK_FLOOR_MS (LOCK_HELD_RECHECK_MS for a call skipped because another
 * tab holds the drain lock) and capped at now + MAX_BACKOFF_MS. No waiting row: null.
 * Offline is not special-cased here (#1879): the earliest due time is reported either way, QueueRunner's timer
 * fires once, finds the phone offline and clears itself, and the `online` event drains again. Backoff is the only throttle: a transient
 * failure is retried on the exponential schedule until it succeeds, fails permanently, or the
 * 14-day stale rule fails it. No signed-in account (userId null): null, nothing of this
 * session's is waiting.
 */
function recheckAfter(rows: QueueItem[], userId: string | null, t: number, floorMs: number = RECHECK_FLOOR_MS): number | null {
  if (userId === null) return null
  const mine = rows.filter((r) => r.userId === userId)
  let at: number | null = nextLeaseExpiry(mine, t)
  const take = (x: number) => { if (at === null || x < at) at = x }
  for (const r of mine) {
    if (isSendingLeaseExpired(r, t)) {
      // Already tried (and failed to clear) by this tab a moment ago: look again after the 30 s floor, not now.
      const tried = reclaimTriedRecently(r.id, t)
      take(tried !== null ? tried + LOCK_HELD_RECHECK_MS : t)
    } else if (r.status === 'pending' && !isHeldByFamily(r, mine)) take(pendingEligibleAt(r, t)) // a held row follows its predecessor's schedule, which is taken above
  }
  if (at === null) return null
  return Math.min(Math.max(at, t + floorMs), t + MAX_BACKOFF_MS)
}

/**
 * The re-check for one read. A successful read follows recheckAfter. A FAILED read (the database opened, the request
 * or transaction failed) says nothing about the rows, so it must not cancel the schedule (#1880): look again after the
 * slow LOCK_HELD_RECHECK_MS. So does a database that could not be opened: a failed open is not remembered
 * (#1954), so the next look retries it, and a null here would clear QueueRunner's only timer and leave the saved reports
 * unsent after a one-off failed reopen until an `online` flip, a manual Retry or a reload. A look is a few cheap failed opens (one per queue read).
 */
function recheckFor(read: QueueRead, userId: string | null, t: number, floorMs: number = RECHECK_FLOOR_MS): number | null {
  if (userId === null) return null
  if (read.failed) return t + LOCK_HELD_RECHECK_MS
  return recheckAfter(read.rows, userId, t, floorMs)
}

/**
 * Drain once. Always says when to look again (see recheckAfter), also when the call was
 * skipped (read-only): the caller keeps exactly one timer and replaces it with every result.
 */
export async function runQueueOnce(deps: RunQueueDeps): Promise<RunQueueResult> {
  const now = deps.now ?? (() => Date.now())
  // floorMs: 1 s for a same-tab skip (the running drain's own result replaces this one), 30 s when another tab holds the lock.
  const skipped = async (floorMs: number): Promise<RunQueueResult> => {
    try { return { ran: false, recheckAt: recheckFor(await readQueue(), signedInOwner(), now(), floorMs) } }
    catch { return { ran: false, recheckAt: null } }
  }
  if (running) return skipped(RECHECK_FLOOR_MS)
  running = true
  try {
    const res = await withDrainLock((epoch) => drain(deps, epoch))
    return res.ran ? { ran: true, recheckAt: res.value } : await skipped(LOCK_HELD_RECHECK_MS)
  } finally {
    running = false
  }
}

async function drain(deps: RunQueueDeps, epoch: number | null): Promise<number | null> {
  const now = deps.now ?? (() => Date.now())
  const upload = deps.upload ?? (uploadWithProgress as unknown as UploadFn)
  if (deps._seedAttempt) {
    const cur = await idbGet<QueueItem>('queue', deps._seedAttempt.id)
    if (cur) await idbPut('queue', { ...cur, attempts: deps._seedAttempt.attempts, lastAttemptAt: deps._seedAttempt.at })
  }
  // The drain's cohort is the cookie user's items; the cookie is re-read per pass and per item.
  const start = signedInOwner()
  if (start === null) return null
  const mine = async () => (await readQueue()).rows.filter((i) => i.userId === start)
  if (abandonedHandler) {
    // A replay this tab stopped waiting for has not settled: Next would queue any new server action behind it, so no handler
    // is called (and no row is claimed, so no attempt is counted). Reclaim still runs: when the abandoned row's lease runs out
    // it goes back to pending and the late answer is fenced out. The gate clearing is not an event anyone watches, so look again slowly.
    await reclaimExpiredSending(start, now)
    return recheckFor(await readQueue(), signedInOwner(), now(), LOCK_HELD_RECHECK_MS)
  }
  // A lease can run out WHILE the pass above is busy sending (a slow upload): reclaim happens only at
  // the start of a pass, so go once more rather than wait for the scheduled look (recheckAfter would
  // pick it up too, one second later). Bounded; items already handled in this call are not retried
  // by the extra pass. Rows made pending mid-drain (a Retry) are left to recheckAfter as well.
  const handled = new Set<string>()
  let pass = 0
  let timedOut = false
  do {
    await reclaimExpiredSending(start, now)
    timedOut = await sendPending(start, now, upload, handled, deps, epoch)
    pass++
  } while (!timedOut && pass < MAX_PASSES && ownerSignedIn({ userId: start }) && (await mine()).some((r) => isSendingLeaseExpired(r, now()) && reclaimTriedRecently(r.id, now()) === null))
  // A timed-out replay is still unsettled: report the slow re-check, not the 1 s floor (the gate holds every handler call until it settles).
  return recheckFor(await readQueue(), signedInOwner(), now(), abandonedHandler ? LOCK_HELD_RECHECK_MS : RECHECK_FLOOR_MS)
}

/** What a replay came to: the handler's answer, or what it threw. */
type Replay = { kind: 'result'; result: ReplayResult } | { kind: 'threw'; error: unknown }

/**
 * Apply a replay's answer through the fenced completion (also used for the LATE answer of an abandoned call).
 * Draft clear and the 'already filed' toast happen only when `finish` says the completion is ours.
 */
async function applyReplay(a: Attempt, replay: Replay, now: () => number, deps: RunQueueDeps): Promise<void> {
  const { item } = a
  const bump = (error: string, retryAfterMs?: number, at: number = now()) => finish(a, { kind: 'bump', error, at, retryAfterMs })
  if (replay.kind === 'threw') {
    // The photo this item saves was retired by the storage cleanup (EW410): the same item never succeeds, so keep it visible as
    // failed with the fixed text (never dropped silently). EW411 is a transient server-side condition: retry with the fixed retry text.
    const retired = retiredRefOutcome(replay.error)
    if (retired?.permanent) { await finish(a, { kind: 'fail', error: retired.text }); return }
    await bump(retired ? retired.text : replay.error instanceof Error ? replay.error.message : 'Replay error — will retry.')
    return
  }
  const result = replay.result
  if (result.ok) {
    // A note means the server already had it (e.g. that day-off was filed):
    // keep a 'noted' row for the hub instead of dropping it silently.
    const { effects } = await finish(a, result.note ? { kind: 'note', note: result.note } : { kind: 'dequeue' })
    if (!effects) return // a stale result (the row is no longer ours): it must not clear the draft or announce anything
    // Only the item's OWN account's draft (exact key, plus per-record variants): another account's
    // unsubmitted draft for the same form is not ours to clear (F13).
    // (Beyond 12 supervisor: only the replayed detachment's draft, nothing for an edit; see replay-draft-clear.ts.)
    // A draft expires after DEFAULT_TTL_MS: past that age the report's own is gone, so one found now is newer and unsent,
    // even when it holds the same text.
    if (now() - item.savedAt <= DEFAULT_TTL_MS) {
      const targets = draftClearTargets(item)
      if (item.draftCopy) {
        // A draft is the sent report's only while it still holds the data copied for the queued report (#776): changed data,
        // or a key made since, is a newer unsent one. Judged key by key; an autosave's new save time alone changes nothing.
        for (const [key, data] of Object.entries(readDraftData(targets.exact, targets.prefixes) ?? {})) {
          if (item.draftCopy[key] === data) removeDraft(key)
        }
      } else {
        // A row queued without the copy (by the older app).
        for (const key of targets.exact) removeDraft(key)
        for (const prefix of targets.prefixes) clearDraftsByPrefix(prefix)
      }
    }
    if (result.note && ownerSignedIn(item) && !notedAnnounced.has(item.id)) { notedAnnounced.add(item.id); deps.onNote?.(item, result.note) }
  } else if (result.transient) {
    // One refusal time for the row's stamp and the form's hold: a tab suspended during the write must not restart the hold's countdown at resume.
    const at = now()
    const { answer } = await bump(result.error, result.retryAfterMs, at)
    // Only an answer this tab still owns installs the hold ('lost' = a late answer for a row another tab took over); 'failed' (the write
    // did not stick) keeps it, as the in-memory fallback (h11).
    if (answer !== 'lost' && result.rateLimited && result.retryAfterMs !== undefined) rateLimitHold.set(holdKey(item.userId, item.formId), { at, ms: result.retryAfterMs })
  } else {
    await finish(a, { kind: 'fail', error: result.error })
  }
}

/** Send the signed-in account's due pending rows. Resolves true when a replay timed out: the drain must end (see the header). */
async function sendPending(
  userId: string, now: () => number, upload: UploadFn, handled: Set<string>, deps: RunQueueDeps, epoch: number | null,
): Promise<boolean> {
  const items = (await readQueue()).rows.filter(
    (i) => i.userId === userId && i.status === 'pending' && !handled.has(i.id),
  )
  for (const snapshot of items) {
    // `item` starts as the row read for this pass and becomes the row the claim stored (or a fresh read) before anything is sent.
    let item = snapshot
    // The account can change between items (impersonation start/stop, another window, a long photo
    // upload): stop at once and leave this and every later item pending and untouched.
    if (!ownerSignedIn(item)) break
    const t = now()
    if (pendingEligibleAt(item, t) > t) continue // still backing off; recheckAfter schedules its backoff end
    handled.add(item.id)
    const priorMemory = attemptMemory.get(item.id)
    recordAttempt(item, t)
    // Versioned safety: a runner that doesn't recognize the item shape must fail it, not mis-replay (App updated between enqueue and drain).
    if (item.v !== 1) { await failPermanently(item.id, 'App updated — please re-file.'); continue }

    // No handler = a retired or unknown form: fail it before touching the network, so its photos aren't uploaded for nothing.
    const handler = getQueueHandler(item.formId)
    if (!handler) {
      if (isRetiredForm(item.formId)) {
        await failPermanently(item.id, retiredFormMessage(item.formId))
      } else {
        console.warn('[offline] queue item has no replay handler', { kind: logSlug(item.formId) })
        await failPermanently(item.id, UNKNOWN_FORM_MESSAGE)
      }
      continue
    }

    // Claim: ONE transaction decides who sends (and, for an ordered family, whether an older row must go first).
    // The row is judged again inside the claim on what is STORED now (another tab may have checkpointed or bumped it since our read).
    const claimAt = now()
    const claim = await claimSending(item.id, claimAt, (stored) => storedEligibleAt(stored, claimAt) <= claimAt)
    const restoreMemory = () => { if (priorMemory) attemptMemory.set(item.id, priorMemory); else attemptMemory.delete(item.id) }
    if (claim.kind === 'held' || claim.kind === 'lost' || claim.kind === 'notDue') {
      // Not ours to send now (an older row of its family waits / another tab has it / it is backing off): nothing happened, no attempt counted.
      restoreMemory()
      continue
    }
    if (claim.kind === 'failed' && epoch === null) {
      // The claim did not commit and nothing else proves exclusivity (no granted Web Lock): another tab could be
      // sending this row, so do not dispatch it. It waits the slow re-check interval.
      restoreMemory()
      unclaimedMemory.set(item.id, now())
      continue
    }
    // The row this attempt works on: the one the claim stored, or (claim not committed, lock granted) a fresh checked read.
    let current: QueueItem
    if (claim.kind === 'applied') current = claim.row
    else {
      // A granted lock proves nobody else sends, not that the row is still pending, past its backoff, or free of an older
      // sound-off row: dispatch only on a successful fresh read that shows all three, else leave the row pending for the next pass.
      const fresh = await readQueue()
      const found = fresh.failed ? undefined : fresh.rows.find((r) => r.id === item.id)
      const tNow = now()
      if (!found || found.status !== 'pending' || storedEligibleAt(found, tNow) > tNow || isHeldByFamily(found, fresh.rows)) {
        restoreMemory()
        continue
      }
      current = found
    }
    unclaimedMemory.delete(item.id)
    if (current.attempts !== item.attempts) { restoreMemory(); recordAttempt(current, claimAt) }
    item = current
    // applied: the stored token proves ownership. failed under a granted lock: tokenless, valid while this epoch lasts.
    const attempt: Attempt = { item, token: claim.kind === 'applied' ? claim.token : null, epoch, abandoned: false }
    const bump = (error: string) => finish(attempt, { kind: 'bump', error, at: now() })

    // One abort signal per attempt: it reaches every upload of this row and is fired when the uploads are over, so no
    // request or session wait started for this attempt outlives it.
    const uploads = new AbortController()
    let ownerLeft = false
    const watch = setInterval(() => { if (!ownerSignedIn(item)) { ownerLeft = true; uploads.abort() } }, OWNER_WATCH_MS)
    let up: UploadResult
    let threw: { error: unknown } | null = null
    try {
      up = await uploadPending(item, attempt, upload, deps.checkLogin ?? checkLoginActive, now, uploads.signal)
    } catch (e) {
      up = { ok: false }
      threw = { error: e }
    } finally {
      clearInterval(watch)
      uploads.abort()
    }
    if (!up.ok && !up.permanentError && (up.stopped || ownerLeft || !ownerSignedIn(item))) {
      // The account changed while this row's photos went up: nothing was replayed. Hand the row back exactly as it was
      // (no attempt, no failure) and stop the drain; photos already checkpointed stay checkpointed.
      await finish(attempt, { kind: 'release' })
      if (priorMemory) attemptMemory.set(item.id, priorMemory); else attemptMemory.delete(item.id)
      break
    }
    if (!up.ok && up.lost) {
      // Another tab owns the row now: leave it alone, count nothing.
      if (priorMemory) attemptMemory.set(item.id, priorMemory); else attemptMemory.delete(item.id)
      continue
    }
    if (threw) { await bump(threw.error instanceof Error ? threw.error.message : 'Upload error — will retry.'); continue }
    if (!up.ok && up.permanentError) { await finish(attempt, { kind: 'fail', error: up.permanentError }); continue }
    if (!up.ok) {
      // The same answer the handler would get from the middleware for this account: same sentence, same 60 s wait.
      const gated = up.loginOff ? accountGateResult(new Error(LOGIN_NOT_ACTIVE_BODY)) : null
      if (gated) await applyReplay(attempt, { kind: 'result', result: gated }, now, deps)
      else await bump('Photo upload failed — will retry.')
      continue
    }

    // Restart the lease from the dispatch: a long upload may have left the claim's stamp minutes behind, and after a
    // handler timeout the lease (5 min) is the whole hold. A 'lost' answer means the row is no longer ours: do not dispatch.
    // A restamp that did not commit ('failed') proves nothing either: only a granted lock still vouches for the row, so without
    // one the claim is handed back (like an unpersisted claim above) and the row is not dispatched.
    if (attempt.token !== null) {
      const stamped = await restampSending(item.id, attempt.token, now())
      if (stamped === 'lost' || (stamped === 'failed' && !epochIsCurrent(attempt.epoch))) {
        if (stamped === 'failed') await finish(attempt, { kind: 'release' })
        if (priorMemory) attemptMemory.set(item.id, priorMemory); else attemptMemory.delete(item.id)
        continue
      }
    }

    // The replay server action files under the cookie sent at THIS moment, so check again right before it.
    if (!ownerSignedIn(item)) {
      // Nothing was replayed: hand the row back exactly as it was and forget the attempt we pre-recorded.
      await finish(attempt, { kind: 'release' })
      if (priorMemory) attemptMemory.set(item.id, priorMemory); else attemptMemory.delete(item.id)
      break
    }

    liveAttempts.set(item.id, attempt)
    const ctx: ReplayContext = {
      isCurrent: () => !attempt.abandoned && ownerSignedIn(item) && liveAttempts.get(item.id) === attempt && (attempt.token !== null || epochIsCurrent(attempt.epoch)),
    }
    const replay: Promise<Replay> = (async () => handler(item, up.urls, ctx))().then(
      (result): Replay => ({ kind: 'result', result }),
      (error): Replay => ({ kind: 'threw', error }),
    )
    let timer: ReturnType<typeof setTimeout> | undefined
    const first = await Promise.race([
      replay,
      new Promise<'timeout'>((resolve) => { timer = setTimeout(() => resolve('timeout'), deps.handlerTimeoutMs ?? HANDLER_TIMEOUT_MS) }),
    ])
    clearTimeout(timer)
    if (liveAttempts.get(item.id) === attempt) liveAttempts.delete(item.id)

    if (first === 'timeout') {
      // Stop waiting, not stop trusting: the row stays 'sending' under its token (no attempt, no bump) and the late answer
      // is applied through the same fence. This tab sends nothing else until the call settles (the gate).
      attempt.abandoned = true
      const gate: Promise<void> = replay.then(async (late) => {
        if (abandonedHandler === gate) abandonedHandler = null
        try { await applyReplay(attempt, late, now, deps) } catch { /* the completion could not run: the lease reclaim takes the row */ }
      })
      abandonedHandler = gate
      return true
    }
    await applyReplay(attempt, first, now, deps)
  }
  return false
}
