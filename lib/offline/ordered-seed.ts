// lib/offline/ordered-seed.ts
// Ordered, per-resource seeding of per-user data into the `meta` store (spec A4).
//
// Why this exists: a seed answer that arrives late must never overwrite what a newer
// answer, another user, or a sign-out has since decided. Each resource keeps its own
// cursor `meta['seed:<resource>'] = { nextSeq, appliedSeq, revision }` (nothing is
// shared between resources), a request takes `seq = nextSeq++` when it STARTS, and the
// commit applies only if the local user read NOW is still the one it started under,
// the tab is not sign-out-latched, the payload names that user, and `seq > appliedSeq`.
//
// The commit is ONE `meta` transaction whose request callback re-reads the cookie and
// issues the puts with no await in between: a cookie flip cannot slip between the read
// and the writes (Fable F4). A record that still slips in for a user who then signs out
// is inert: nothing admits it without that user's cookie.
//
// Opt-in extension (a resource that sets none of it behaves exactly as above):
// - A definitive denial is an ordered answer too (`{ status: 'denied' }` + `onDenied`): one transaction advances the
//   cursor and deletes the row (if absent or this user's) and the listed stamp keys, so a late denial cannot erase a
//   newer copy and a denial beats an older in-flight save even on an empty phone.
// - `fence: true` makes a newer decision whose write FAILS (a denial, or any 200; retried once in place first, because a
//   failed write cannot show which row survived) raise a sequence fence in safe-storage (one key per raised seq, readers take the max, so no write can lower it) and in memory: every commit with
//   `seq <= fence` is refused and a row with `seq <= fence` is not admitted. The fence only ever rises (never removed:
//   a read-then-remove could erase a fence another tab just raised); a commit with a higher seq stamps its row with that
//   seq, which is what makes the row readable again. A request with `fence` or `onDenied` (and any denial answer) is also
//   bound to the browser session its fetch was sent under: after a sign-out and sign-in as the same account, an answer
//   from before the reset is refused even though a cursor that started over (a wiped database; sign-out itself now advances it) would let its seq through. A missing session id at
//   either end refuses a 200/304 (fail closed); a denial still commits, since refusing it would leave a revoked copy readable.
// Accepted residual: between the failed retry and `raiseFence` (no Web Locks, e.g. a tab frozen at that instant) an older
// in-flight request can still commit. The window is milliseconds, the commit is by the same authorized user, and the next
// check replaces or fences it.

import { idbGet, idbMetaTransaction } from '@/lib/offline/idb'
import { localSessionUser } from '@/lib/offline/local-session'
import { isSignedOutLatched, sendNotice } from '@/lib/offline/notices'
import { localSessionId } from '@/lib/offline/session-cookie'
import { readStorage, removeStorage, writeStorage } from '@/lib/safe-storage'

export type SeedCursor = { nextSeq: number; appliedSeq: number; revision: number }

export type SeedAnswer<T> =
  | { status: 200; payload: { userId: string } & T; etag?: string }
  | { status: 304 }
  | { status: 'denied' }

export type SeedRequest<T> = {
  fetch: (signal: AbortSignal, storedEtag?: string) => Promise<SeedAnswer<T>>
  /**
   * Runs INSIDE the commit transaction, on the row stored there (never on a read taken earlier: the lock is only an optimisation, so
   * another request may have committed since). Returns the payload to store, plus meta keys deleted in that same transaction.
   * Skipped for a 304 and for a commit the ordered rules refuse.
   */
  merge?: (
    fresh: { userId: string } & T,
    stored: DataRow['value'] | undefined,
  ) => { payload: { userId: string } & T; deleteMetaKeys?: string[] }
  /** How long the fetch may take once it holds the lock (default SEED_FETCH_TIMEOUT_MS). */
  timeoutMs?: number
  /** Meta keys deleted, in the same transaction as the row, when a `denied` answer commits. */
  onDenied?: { deleteMetaKeys: string[] }
  /** Opt in to the failed-decision fence and to `seq` on the stored row (see the header). */
  fence?: boolean
}

/**
 * The longest one seed fetch may hold the cross-tab lock. Past it the signal aborts and the wait is abandoned
 * even if the fetch ignores the signal, so a hung request can never stall this account's seeds in other tabs.
 */
export const SEED_FETCH_TIMEOUT_MS = 30_000

// 'denied' | 'stale' | 'failed' are returned only for denial answers ('failed' also for a fenced 200 that could not be written).
export type SeedResult = 'applied' | 'renewed' | 'skipped' | 'denied' | 'stale' | 'failed'

type DataRow = { key: string; value: { userId?: unknown } & Record<string, unknown>; etag?: string; seq?: number }

export const seedCursorKey = (resource: string): string => `seed:${resource}`

// Resources `clearOfflineUserData` (Task 11) wipes. `identity` registers at module load.
const registered = new Set<string>()

export function registerOfflineResource(name: string): void {
  registered.add(name)
}

export function registeredOfflineResources(): string[] {
  return Array.from(registered)
}

export function readCursor(row: { value?: Partial<SeedCursor> } | undefined): SeedCursor {
  const v = row?.value
  const int = (n: unknown, d: number) => (typeof n === 'number' && Number.isInteger(n) && n >= 0 ? n : d)
  return { nextSeq: int(v?.nextSeq, 1), appliedSeq: int(v?.appliedSeq, 0), revision: int(v?.revision, 0) }
}

/** The cursor that refuses every seq issued so far (late answers lose) while the next request still gets a seq above it. Shared by the deletes that revoke a record and by the sign-out clear. */
export function revokedCursor(cursor: SeedCursor): SeedCursor {
  return { nextSeq: cursor.nextSeq + 1, appliedSeq: cursor.nextSeq, revision: cursor.revision + 1 }
}

// One controller per resource in this tab: a new request aborts the previous fetch.
const inFlight = new Map<string, AbortController>()

async function singleFlight<R>(resource: string, user: string, work: () => Promise<R>): Promise<R> {
  // Across tabs where Web Locks exist; an optimisation only, the commit rules never depend on it. Named per account:
  // the lock is origin-wide, so a request held for A (a slow network, a tab left mid-seed) must never queue B's seed
  // behind it (e2e scenario 5). Accounts need no mutual ordering here: the commit's cookie and seq rules provide it.
  try {
    const locks = typeof navigator !== 'undefined' ? navigator.locks : undefined
    if (locks && typeof locks.request === 'function') {
      return (await locks.request(`ew-seed:${resource}:${user}`, work)) as R
    }
  } catch {
    /* a locks failure must not stop seeding: fall through to a plain run */
  }
  return work()
}

/** Settles with `p`, or rejects as soon as `signal` aborts, whether or not the work behind `p` honours it. */
function untilAborted<T>(p: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(new Error('aborted'))
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(new Error('aborted'))
    signal.addEventListener('abort', onAbort, { once: true })
    p.then(
      (v) => {
        signal.removeEventListener('abort', onAbort)
        resolve(v)
      },
      (e: unknown) => {
        signal.removeEventListener('abort', onAbort)
        reject(e)
      },
    )
  })
}

// ── Failed-decision fence (only raised for `fence: true` requests) ───────────────────────
const fenceMemory = new Map<string, number>() // this tab's mirror: an unreadable localStorage must not read as "no fence"
const fencePrefix = (resource: string): string => `ew-offline-fence:${resource}:`

// The stored fence is one key per raised seq (`ew-offline-fence:<resource>:<seq>`) and readers take the max: a tab with a
// lagging view of localStorage can add a lower key but can never overwrite a higher one.
function storedFenceKeys(resource: string): Array<{ key: string; seq: number }> {
  const out: Array<{ key: string; seq: number }> = []
  try {
    const prefix = fencePrefix(resource)
    const area = window.localStorage
    for (let i = 0; i < area.length; i++) {
      const key = area.key(i)
      if (key === null || !key.startsWith(prefix)) continue
      const rest = key.slice(prefix.length)
      if (/^[1-9]\d*$/.test(rest)) out.push({ key, seq: Number(rest) })
    }
  } catch {
    /* storage denied: only the memory mirror is left */
  }
  return out
}

// A fence once observed stays in this tab's mirror: a later storage or enumeration error must not make it forget it.
function readFence(resource: string): number {
  const seen = fenceMemory.get(resource) ?? 0
  const value = storedFenceKeys(resource).reduce((m, k) => Math.max(m, k.seq), seen)
  if (value > seen) fenceMemory.set(resource, value)
  return value
}

// Memory always, storage best effort for the other tabs. Keys below the new value are pruned (the max is unchanged).
function raiseFence(resource: string, seq: number): void {
  const value = Math.max(seq, readFence(resource))
  fenceMemory.set(resource, value)
  if (!writeStorage(`${fencePrefix(resource)}${value}`, '1')) return
  for (const k of storedFenceKeys(resource)) if (k.seq < value) removeStorage(k.key)
}

export function clearFence(resource: string): void {
  fenceMemory.delete(resource)
  for (const k of storedFenceKeys(resource)) removeStorage(k.key)
}

type Started = { seq: number; storedEtag: string | undefined }

/** Take `seq = max(nextSeq, appliedSeq + 1, fence + 1)` (then `nextSeq = seq + 1`) and the stored record's etag R0 (only this user's) in one transaction. */
function start(resource: string, u0: string): Promise<Started | undefined> {
  const fence = readFence(resource)
  return idbMetaTransaction<Started>((store, done) => {
    const cursorReq = store.get(seedCursorKey(resource))
    const dataReq = store.get(resource)
    dataReq.onsuccess = () => {
      const cursor = readCursor(cursorReq.result)
      const stored = dataReq.result as DataRow | undefined
      const seq = Math.max(cursor.nextSeq, cursor.appliedSeq + 1, fence + 1)
      store.put({ key: seedCursorKey(resource), value: { ...cursor, nextSeq: seq + 1 } })
      const mine = stored && stored.value?.userId === u0 && typeof stored.etag === 'string'
      done({ seq, storedEtag: mine ? stored.etag : undefined })
    }
  })
}

/**
 * Still the user the request started under, not latched and, for a session-bound request, still the browser session its
 * fetch was sent under. 'other' = proven not the same; 'unproven' = the user is right but a missing session id at either end
 * cannot prove the session: that refuses a 200/304, while a denial is let through ('same').
 */
function sameSession(u0: string, bind: { sessionId0: string | null; denial: boolean } | null): 'same' | 'other' | 'unproven' {
  const session = localSessionUser()
  if (session.kind !== 'user' || session.id !== u0) return 'other'
  if (isSignedOutLatched(session)) return 'other'
  if (bind === null) return 'same'
  const now = localSessionId()
  if (bind.sessionId0 === null || now === null) return bind.denial ? 'same' : 'unproven'
  return now === bind.sessionId0 ? 'same' : 'other'
}

/** The binding for this answer, or null when the request opted into none of fence / onDenied and the answer is not a denial. */
function bindingFor<T>(request: SeedRequest<T>, answer: SeedAnswer<T>, sessionId0: string | null) {
  const denial = answer.status === 'denied'
  return request.fence === true || request.onDenied !== undefined || denial ? { sessionId0, denial } : null
}

// 'stale' = the ordered rules refused this answer (the transaction itself ran); an aborted transaction is `undefined`.
type Commit = {
  result: 'applied' | 'renewed' | 'denied' | 'stale'
  revision: number
  changed: boolean
  hadFence: boolean
  unproven?: boolean // refused only because a session id was missing
}
const STALE: Commit = { result: 'stale', revision: 0, changed: false, hadFence: false }
const UNPROVEN: Commit = { ...STALE, unproven: true }

function commit<T>(
  resource: string,
  u0: string,
  seq: number,
  r0: string | undefined,
  answer: SeedAnswer<T>,
  request: SeedRequest<T>,
  sessionId0: string | null,
): Promise<Commit | undefined> {
  return idbMetaTransaction<Commit>((store, done) => {
    const cursorReq = store.get(seedCursorKey(resource))
    const dataReq = store.get(resource)
    // Requests on one store fire in order, so by the time `dataReq` answers both reads
    // are in. Everything from the cookie read to the puts below is synchronous (F4).
    dataReq.onsuccess = () => {
      const same = sameSession(u0, bindingFor(request, answer, sessionId0))
      if (same !== 'same') return done(same === 'unproven' ? UNPROVEN : STALE)
      const cursor = readCursor(cursorReq.result)
      const fence = readFence(resource)
      if (!(seq > cursor.appliedSeq) || !(seq > fence)) return done(STALE)
      const stored = dataReq.result as DataRow | undefined
      const hadFence = fence > 0
      // A row that already carries a seq keeps it current: a fence raised LATER (by a slower fenced decision with a lower seq) compares against the row's seq,
      // so an unfenced renewal or save that left the old seq in place would be hidden by a fence it is newer than. Callers that never fence never stamp one.
      const stamps = request.fence === true || hadFence || typeof stored?.seq === 'number'

      if (answer.status === 'denied') {
        const deletes = !stored || stored.value?.userId === u0 // another user's copy and stamps are left alone
        const deletedRow = deletes && stored !== undefined
        if (deletedRow) store.delete(resource)
        if (deletes) for (const key of request.onDenied?.deleteMetaKeys ?? []) store.delete(key)
        const revision = deletedRow ? cursor.revision + 1 : cursor.revision
        store.put({ key: seedCursorKey(resource), value: { ...cursor, appliedSeq: seq, revision } })
        done({ result: 'denied', revision, changed: deletedRow, hadFence })
        return
      }

      if (answer.status === 304) {
        if (!stored || r0 === undefined || stored.etag !== r0 || stored.value?.userId !== u0) return done(STALE)
        if (stamps) store.put({ ...stored, seq }) // the newer revalidation is what a fence is compared with
        store.put({ key: seedCursorKey(resource), value: { ...cursor, appliedSeq: seq } })
        done({ result: 'renewed', revision: cursor.revision, changed: false, hadFence })
        return
      }

      if (answer.payload.userId !== u0) return done(STALE)
      const merged = request.merge ? request.merge(answer.payload, stored?.value) : { payload: answer.payload }
      if (merged.payload.userId !== u0) return done(STALE)
      const changed =
        stored?.etag !== undefined && answer.etag !== undefined
          ? stored.etag !== answer.etag
          : JSON.stringify(stored?.value) !== JSON.stringify(merged.payload)
      const revision = changed ? cursor.revision + 1 : cursor.revision
      store.put({ key: resource, value: merged.payload, etag: answer.etag, ...(stamps ? { seq } : {}) })
      for (const key of merged.deleteMetaKeys ?? []) store.delete(key)
      store.put({ key: seedCursorKey(resource), value: { ...cursor, appliedSeq: seq, revision } })
      done({ result: 'applied', revision, changed, hadFence })
    }
  })
}

export async function runOrderedSeed<T>(resource: string, request: SeedRequest<T>): Promise<SeedResult> {
  const first = localSessionUser()
  if (first.kind !== 'user' || isSignedOutLatched(first)) return 'skipped'
  const u0 = first.id

  inFlight.get(resource)?.abort()
  const controller = new AbortController()
  inFlight.set(resource, controller)

  try {
    return await singleFlight(resource, u0, async (): Promise<SeedResult> => {
      if (controller.signal.aborted) return 'skipped' // superseded while queued on the lock
      // The session this fetch is sent under: read inside the lock, before AND after the seq is taken. If it changed in
      // between, the seq belongs to the old session's cursor and must not be bound to the new one.
      const sessionBefore = localSessionId()
      const started = await start(resource, u0)
      if (!started) return 'skipped'
      const sessionId0 = localSessionId()
      if (sessionId0 !== sessionBefore) return 'skipped'
      // The clock starts once the lock is held: time spent queued behind another tab is not charged to this fetch.
      const timer = setTimeout(() => controller.abort(), request.timeoutMs ?? SEED_FETCH_TIMEOUT_MS)
      let answer: SeedAnswer<T>
      try {
        answer = await untilAborted(request.fetch(controller.signal, started.storedEtag), controller.signal)
      } finally {
        clearTimeout(timer)
      }
      // An answer that arrived is committed under the rules below; superseded or timed-out requests never get here.
      // Late answers from OTHER tabs are what the `seq > appliedSeq` rule orders.
      const run = () => commit(resource, u0, started.seq, started.storedEtag, answer, request, sessionId0)
      let committed = await run()
      // A DECISION whose write failed (any denial; with `fence`, any 200 too: the row left on disk is unknown) is retried once
      // in place with the same seq. If that fails as well the caller gets 'failed' (it can fall back to `revokeOfflineResource`)
      // and, with `fence`, the fence keeps older content unreadable.
      const decision = answer.status === 'denied' || (request.fence === true && answer.status === 200)
      // Fail closed: nothing proves what the stored row is now, so older content must not stay readable.
      const failClosed = (): SeedResult => {
        if (request.fence) {
          raiseFence(resource, started.seq)
          sendNotice({ kind: 'deny', resource, etag: started.storedEtag ?? 'fence' })
        }
        return 'failed'
      }
      if (!committed && decision) committed = await run()
      if (!committed) {
        if (!decision) return 'skipped'
        // The commit's own session checks never ran: a request for another user or session must not fence this one's row.
        if (sameSession(u0, bindingFor(request, answer, sessionId0)) === 'other') {
          return answer.status === 'denied' ? 'stale' : 'skipped'
        }
        return failClosed()
      }
      if (committed.result === 'stale') {
        // A fenced 200 refused only for a missing session id is not "the old row is still right": fence it like a failed decision.
        if (committed.unproven && request.fence === true && answer.status === 200) {
          // The callback's own check is older than this await: re-check before publishing a resource-wide fence.
          if (sameSession(u0, bindingFor(request, answer, sessionId0)) === 'other') return 'skipped'
          return failClosed()
        }
        return answer.status === 'denied' ? 'stale' : 'skipped'
      }
      if (committed.result !== 'denied') clearDeniedEtags(resource) // a later successful commit (200 or 304) lifts the denial
      // Readers a fence closed re-read: the fence itself stays (it only rises), the new row's seq clears it.
      if (committed.changed || committed.hadFence) sendNotice({ kind: 'revision', resource, n: committed.revision })
      return committed.result
    })
  } catch {
    return 'skipped' // aborted, offline, or a non-OK answer: the prior record stays as it was
  } finally {
    if (inFlight.get(resource) === controller) inFlight.delete(resource)
  }
}

// ── Denial and revocation (spec A4, "fail closed in memory first") ────────────────────
// A reader admits a record only if its etag is not denied, in memory OR in safe-storage
// (a second store, independent of IndexedDB). The denial is lifted only when a later
// commit for the resource succeeds. Nothing here touches another resource.

const denied = new Map<string, Set<string>>()
const denyKey = (resource: string): string => `ew-offline-deny:${resource}`

export function isEtagDenied(resource: string, etag: string | undefined): boolean {
  if (etag === undefined) return false
  if (denied.get(resource)?.has(etag)) return true
  return readStorage(denyKey(resource)) === etag
}

function clearDeniedEtags(resource: string): void {
  denied.delete(resource)
  removeStorage(denyKey(resource))
}

/** The stored record for a resource, or null when absent or its etag is denied. */
export async function readAdmittedRecord<T>(resource: string): Promise<{ value: T; etag?: string } | null> {
  const row = await idbGet<{ key: string; value: T; etag?: string; seq?: number }>('meta', resource)
  if (!row) return null
  if (isEtagDenied(resource, row.etag)) return null
  const fence = readFence(resource)
  if (fence > 0 && !(typeof row.seq === 'number' && row.seq > fence)) return null // an older commit that landed first
  return { value: row.value, etag: row.etag }
}

/** Delete the record and move the cursor past every seq issued so far (late answers then lose). */
async function deleteRecord(resource: string): Promise<boolean> {
  const done = await idbMetaTransaction<true>((store, finish) => {
    const cursorReq = store.get(seedCursorKey(resource))
    cursorReq.onsuccess = () => {
      const cursor = readCursor(cursorReq.result)
      store.delete(resource)
      store.put({
        key: seedCursorKey(resource),
        value: revokedCursor(cursor),
      })
      finish(true)
    }
  })
  return done === true
}

export async function revokeOfflineResource(resource: string, deniedEtag: string): Promise<void> {
  // 1. memory + notice first: mounted readers close whatever happens next.
  let set = denied.get(resource)
  if (!set) denied.set(resource, (set = new Set()))
  set.add(deniedEtag)
  sendNotice({ kind: 'deny', resource, etag: deniedEtag })
  // 2. best effort second store.
  writeStorage(denyKey(resource), deniedEtag)
  // 3. delete the record; one retry; a failure is tolerated (the denial still holds).
  if (await deleteRecord(resource)) return
  await deleteRecord(resource)
}
