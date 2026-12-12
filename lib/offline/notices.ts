// lib/offline/notices.ts
// The notices that travel between tabs (and inside one tab) for the
// offline foundation, plus the per-user sign-out latch.
//
// Notices are HINTS that make a gate or seeder react sooner. Nothing depends on
// one arriving: admission is always the cookie read (`localSessionUser`), and a
// missed notice only delays a close or a revoke until the next re-check.
//
// Transport (all best-effort, each in its own try/catch; nothing here throws):
//   - same tab: `CustomEvent('ew-offline')` on `window`, always;
//   - other tabs: `BroadcastChannel('ew-offline')` when it exists;
//   - fallback for the rest: a safe-storage write + remove, which fires `storage`
//     in the OTHER tabs (only a changed value fires it, hence the remove).
// A notice can therefore arrive more than once (a same-tab BroadcastChannel
// instance hears the sender's channel too), so every envelope carries an id and
// each subscription delivers an id once.

import { removeStorage, writeStorage } from '@/lib/safe-storage'
import type { LocalSession } from '@/lib/offline/local-session'
import { localSessionId } from '@/lib/offline/session-cookie'

export type Notice =
  // `sessionId`: the auth session the sender was signed in under (see markSignedOutLatch); absent when unreadable.
  // `attemptId`: this one sign-out attempt (R2-B1); a cancellation names the attempt it cancels.
  | { kind: 'signing-out'; userId: string; sessionId?: string; attemptId?: string }
  // That attempt failed: tabs that latched `userId` on its notice drop it, and let go once no attempt is left.
  | { kind: 'sign-out-cancelled'; userId: string; attemptId: string }
  | { kind: 'deny'; resource: string; etag: string }
  | { kind: 'revision'; resource: string; n: number }

export type NoticeKind = Notice['kind']

/**
 * What this build may SEND: a `signing-out` must name its attempt (so a failure can cancel exactly
 * it). `Notice` keeps the id optional only because the parser tolerates an older build's notice,
 * which a receiver treats as a sign-out nothing can cancel.
 */
export type OutgoingNotice =
  | Exclude<Notice, { kind: 'signing-out' }>
  | (Extract<Notice, { kind: 'signing-out' }> & { attemptId: string })

export const NOTICE_EVENT = 'ew-offline'
export const NOTICE_CHANNEL = 'ew-offline'
export const NOTICE_STORAGE_KEY = 'ew-offline-notice'

type Envelope = { id: string; notice: Notice }

let counter = 0
function newId(): string {
  counter += 1
  return `${Math.random().toString(36).slice(2)}-${counter}`
}

function parseNotice(value: unknown): Notice | null {
  if (typeof value !== 'object' || value === null) return null
  const v = value as Record<string, unknown>
  if (v.kind === 'signing-out' && typeof v.userId === 'string') {
    return {
      kind: 'signing-out',
      userId: v.userId,
      ...(typeof v.sessionId === 'string' && v.sessionId !== '' ? { sessionId: v.sessionId } : {}),
      ...(typeof v.attemptId === 'string' && v.attemptId !== '' ? { attemptId: v.attemptId } : {}),
    }
  }
  // A cancellation that names no attempt cancels nothing: it does not parse (fail closed).
  if (
    v.kind === 'sign-out-cancelled' &&
    typeof v.userId === 'string' &&
    typeof v.attemptId === 'string' &&
    v.attemptId !== ''
  ) {
    return { kind: 'sign-out-cancelled', userId: v.userId, attemptId: v.attemptId }
  }
  if (v.kind === 'deny' && typeof v.resource === 'string' && typeof v.etag === 'string') {
    return { kind: 'deny', resource: v.resource, etag: v.etag }
  }
  if (v.kind === 'revision' && typeof v.resource === 'string' && typeof v.n === 'number') {
    return { kind: 'revision', resource: v.resource, n: v.n }
  }
  return null
}

function parseEnvelope(value: unknown): Envelope | null {
  if (typeof value !== 'object' || value === null) return null
  const v = value as Record<string, unknown>
  if (typeof v.id !== 'string') return null
  const notice = parseNotice(v.notice)
  return notice ? { id: v.id, notice } : null
}

function hasWindow(): boolean {
  return typeof window !== 'undefined'
}

export function sendNotice(notice: OutgoingNotice): void {
  if (!hasWindow()) return
  const envelope: Envelope = { id: newId(), notice }
  try {
    window.dispatchEvent(new CustomEvent(NOTICE_EVENT, { detail: envelope }))
  } catch {
    /* no CustomEvent: nothing in this tab to tell */
  }
  try {
    if (typeof BroadcastChannel !== 'undefined') {
      const channel = new BroadcastChannel(NOTICE_CHANNEL)
      try {
        channel.postMessage(envelope)
      } finally {
        channel.close()
      }
    }
  } catch {
    /* construct/post can throw (blocked origin): the storage fallback still runs */
  }
  // Always also write the fallback: some browsers have no BroadcastChannel, and the
  // subscriber dedups by id. The write fires `storage` in other tabs only.
  if (writeStorage(NOTICE_STORAGE_KEY, JSON.stringify(envelope))) {
    removeStorage(NOTICE_STORAGE_KEY)
  }
}

const SEEN_CAP = 50

export function subscribeNotices(
  kinds: NoticeKind[],
  cb: (n: Notice) => void,
  filter?: { resource: string },
): () => void {
  if (!hasWindow()) return () => {}
  const seen: string[] = []

  const deliver = (envelope: Envelope | null) => {
    if (!envelope) return
    const n = envelope.notice
    if (!kinds.includes(n.kind)) return
    if (filter && (n.kind === 'deny' || n.kind === 'revision') && n.resource !== filter.resource) return
    if (seen.includes(envelope.id)) return
    seen.push(envelope.id)
    if (seen.length > SEEN_CAP) seen.shift()
    try {
      cb(n)
    } catch {
      /* a subscriber's failure must not stop the others */
    }
  }

  const onEvent = (e: Event) => deliver(parseEnvelope((e as CustomEvent).detail))
  const onStorage = (e: StorageEvent) => {
    if (e.key !== NOTICE_STORAGE_KEY || e.newValue === null) return
    try {
      deliver(parseEnvelope(JSON.parse(e.newValue)))
    } catch {
      /* malformed: ignore */
    }
  }
  window.addEventListener(NOTICE_EVENT, onEvent)
  window.addEventListener('storage', onStorage)

  let channel: BroadcastChannel | null = null
  try {
    if (typeof BroadcastChannel !== 'undefined') {
      channel = new BroadcastChannel(NOTICE_CHANNEL)
      channel.onmessage = (m: MessageEvent) => deliver(parseEnvelope(m.data))
    }
  } catch {
    channel = null
  }

  return () => {
    window.removeEventListener(NOTICE_EVENT, onEvent)
    window.removeEventListener('storage', onStorage)
    try {
      channel?.close()
    } catch {
      /* already closed */
    }
  }
}

// ── Sign-out latch (Fable F8) ────────────────────────────────────────────────
// Between "signing out started" and the cookie actually being cleared, the cookie
// still names the user, so a plain read would keep admitting them. This tab keeps ONE
// thing: the set of sign-out attempts it knows are outstanding, each a record
//   attemptKey -> { userId, sessionId | null }
// (`sessionId` = the auth session being signed out: the access token's `session_id` claim,
// null = it was unreadable). One rule governs the set (R6-B1), so no notice ordering can
// matter:
//   - a `signing-out` (this tab's own or a notice) only ADDS its record. It never clears,
//     replaces or rebinds another one: one that reuses a known attempt id keeps the existing
//     record (a null session wins; another user never rebinds it and adds nothing). An ID-less
//     one (only an older build sends it) is keyed by a Symbol, which no notice string can name;
//   - a `sign-out-cancelled` / a local release removes only the record of that attempt id (for
//     the user it names); an unknown or missing id is ignored;
//   - a COOKIE READ prunes: records for another user, or for a session that is readable on both
//     sides and differs from the cookie's, are gone (a signed-out cookie drops them all). A tab
//     that was not in front while the user signed out and back in thus lets go on its own (R1-F1).
//     Pruning is silent: the caller is mid-evaluation and acts on this very read;
//   - the user is latched while a record names them and (its session is null OR the cookie's
//     session is unreadable OR they are equal). FAIL CLOSED on anything unreadable: a wrongly held
//     latch costs a reload, a wrongly released one admits a user who is signing out.
// Memory only, one per tab (module state): it must not survive a reload, and a remount must NOT
// release it.

type SignOutRecord = { userId: string; sessionId: string | null }

const outstanding = new Map<string | symbol, SignOutRecord>()
// The attempt ids THIS tab started (markSignedOutLatch), as opposed to records another tab's notice added.
const ownAttempts = new Set<string>()
const latchListeners = new Set<() => void>()

function announceLatch() {
  for (const cb of Array.from(latchListeners)) {
    try {
      cb()
    } catch {
      /* ignore a listener's failure */
    }
  }
}

/** A fresh id for one sign-out attempt (carried on its `signing-out` and `sign-out-cancelled` notices). */
export function newSignOutAttemptId(): string {
  return `so-${newId()}`
}

function latch(userId: string, sessionId: string | null | undefined, attemptId: string | undefined): string | null {
  const bound = sessionId ?? localSessionId()
  // No attempt id: a Symbol key, which no notice string can name, so nothing can cancel the record
  // (fail closed).
  const key: string | symbol = attemptId ?? Symbol('idless-sign-out')
  const existing = outstanding.get(key)
  if (!existing) {
    outstanding.set(key, { userId, sessionId: bound })
    announceLatch()
    return bound
  }
  // A known attempt id again (every subscriber in a tab applies the same notice, or a forged
  // reuse): never replace or rebind. Another user's record stays as it is and this adds nothing;
  // the same user keeps the more closed of the two (a null session wins over a named one).
  if (existing.userId === userId && existing.sessionId !== null && bound === null) {
    existing.sessionId = null
    announceLatch()
  }
  return existing.sessionId
}

/**
 * Latch `userId` for a sign-out attempt this tab starts. `sessionId` is the session being signed
 * out (`null` = the one the cookie carries NOW); `attemptId` (required: no caller here may start an
 * attempt nobody can cancel) is the record's key. Returns the session id bound (`null` = none
 * readable, so the latch holds for any session of this user).
 */
export function markSignedOutLatch(userId: string, sessionId: string | null, attemptId: string): string | null {
  ownAttempts.add(attemptId)
  return latch(userId, sessionId, attemptId)
}

/** Remove the record of `attemptId` (for `userId` when given) and announce it; false when there was none. */
function settleAttempt(attemptId: string, userId?: string): boolean {
  const record = outstanding.get(attemptId)
  if (!record || (userId !== undefined && record.userId !== userId)) return false
  outstanding.delete(attemptId)
  ownAttempts.delete(attemptId)
  announceLatch()
  return true
}

/**
 * True while a sign-out THIS tab started is outstanding (not one another tab's notice added). The session-expiry guard
 * stays quiet then: the sign-out control navigates to /login itself, so "you are signed out" would only flash.
 */
export function isSigningOutHere(): boolean {
  for (const id of ownAttempts) if (outstanding.has(id)) return true
  return false
}

/**
 * Release after a failed sign-out. `attemptId` is the id `beforeSignOut` returned: only that
 * attempt's record is removed (`null` = nothing was latched, so nothing to do), and the user stays
 * latched while another attempt is still in flight. Broadcast so every OTHER tab that latched on the
 * attempt's `signing-out` notice lets go of it too (R1-B3). The argument is required: a missing
 * one must not read as "drop everything" (fail open). The wholesale drop is
 * resetSignedOutLatchForTests.
 */
export function releaseSignedOutLatch(attemptId: string | null): void {
  if (attemptId === null) return
  const userId = outstanding.get(attemptId)?.userId
  if (userId === undefined || !settleAttempt(attemptId)) return
  sendNotice({ kind: 'sign-out-cancelled', userId, attemptId })
}

/** Test seam: forget every outstanding attempt, announcing it so gates re-evaluate. */
export function resetSignedOutLatchForTests(): void {
  ownAttempts.clear()
  if (outstanding.size === 0) return
  outstanding.clear()
  announceLatch()
}

/**
 * Is the user this read names currently latched? `unknown` proves nothing, so it keeps every
 * record (and reports latched); `signed-out` drops them all. A `user` read first prunes the
 * records it outdates (another user; a different readable session), then is latched when a
 * record is left (see the rule above). The pruning is silent.
 */
export function isSignedOutLatched(session: LocalSession): boolean {
  if (outstanding.size === 0) return false
  if (session.kind === 'unknown') return true
  if (session.kind === 'signed-out') {
    outstanding.clear()
    return false
  }
  const now = localSessionId()
  for (const [key, r] of Array.from(outstanding)) {
    if (r.userId !== session.id || (r.sessionId !== null && now !== null && r.sessionId !== now)) {
      outstanding.delete(key)
    }
  }
  for (const r of outstanding.values()) {
    if (r.userId === session.id && (r.sessionId === null || now === null || r.sessionId === now)) return true
  }
  return false
}

/** Hear latch marks and explicit releases (a failed sign-out must reopen the gate). */
export function subscribeLatch(cb: () => void): () => void {
  latchListeners.add(cb)
  return () => {
    latchListeners.delete(cb)
  }
}

/**
 * What every tab does with a sign-out notice from any tab: add a record on `signing-out` (bound to
 * the sender's session when it named one; always, whatever the cookie says now: a stale one is
 * pruned at the next read), and on `sign-out-cancelled` remove that attempt's record, for the user
 * it names only. An id this tab never heard (or none) is ignored. The release is local and is NOT
 * re-broadcast (no ping-pong). Other kinds ignored.
 */
export function applySignOutNotice(n: Notice): void {
  if (n.kind === 'signing-out') {
    latch(n.userId, n.sessionId, n.attemptId) // tolerant of an ID-less notice: a record nothing can cancel
  } else if (n.kind === 'sign-out-cancelled' && typeof n.attemptId === 'string') {
    settleAttempt(n.attemptId, n.userId)
  }
}

/**
 * The sign-out entry points' wrapper (Task 11): latch the user, tell every tab, run
 * the action; if it rejects the latch is released (here and in every other tab) and the
 * error passes through.
 */
export async function latchDuringSignOut<T>(userId: string, action: () => Promise<T>): Promise<T> {
  const attemptId = newSignOutAttemptId()
  const sessionId = markSignedOutLatch(userId, null, attemptId)
  sendNotice({ kind: 'signing-out', userId, ...(sessionId ? { sessionId } : {}), attemptId })
  try {
    return await action()
  } catch (e) {
    releaseSignedOutLatch(attemptId)
    throw e
  }
}
