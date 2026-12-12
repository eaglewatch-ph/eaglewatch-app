'use client'

// Auth-lock hang detector (client only).
//
// supabase-js `auth.getSession()` waits on a browser-wide auth lock. After a phone backgrounds the tab that lock can
// stay held forever, so getSession() NEVER settles: uploads stall at 0% (fixed in #1898 for uploads), and the realtime
// feeds froze before they could subscribe. This module is the one place that
//   1. time-boxes getSession() (`getSessionTimeBoxed`) so no caller waits on it forever, and
//   2. remembers that a hang was seen (`noteAuthLockHang`) so ONE banner can offer the real fix: a page reload
//      (components/auth/AuthLockHangBanner.tsx). A reload re-creates the supabase client and its lock.
//
// State is module-level and NEVER stored (hard rule h11): storage is the thing that misbehaves on the affected
// devices, and a reload clearing the flag is exactly the behaviour we want.

import { useSyncExternalStore } from 'react'
import type { Session, SupabaseClient } from '@supabase/supabase-js'
import { withTimeout } from '@/lib/with-timeout'
import { isOnline } from '@/lib/offline/use-online-status'
import { localSessionExpiresAt } from '@/lib/offline/session-cookie'

/** Where a hang was seen ('simulated': the dev-only `?simulate-auth-lock-hang=1` trigger in AuthLockHangBanner). A closed enum: it is only ever read by tests / future reporting, never free text (h14). */
export type AuthLockHangSource = 'upload' | 'realtime' | 'showcase' | 'visibility' | 'simulated'

/** How long a client getSession() may take before a caller gives up on it (uploads, realtime feeds, the background probe). */
export const GET_SESSION_TIMEOUT_MS = 8_000

// auth-js refreshes a token this close to its expiry (or past it) INSIDE getSession(), retrying with backoff for up to
// ~30 s when the network is down or slow (GoTrueClient EXPIRY_MARGIN_MS = 3 ticks of 30 s).
const TOKEN_REFRESH_MARGIN_MS = 90_000

/**
 * How long a getSession() that is waiting on a token refresh may stay pending while ONLINE before we SUSPECT a stuck lock.
 * It is a heuristic, not a hard limit: auth-js checks its ~30 s budget (AUTO_REFRESH_TICK_DURATION_MS *
 * AUTO_REFRESH_TICK_THRESHOLD, GoTrueClient `_callRefreshToken` retry loop) only to decide whether to START another retry
 * after a failed attempt; it does not abort a request in flight, and its clock starts after the lock is acquired. So a
 * healthy but slow refresh (a weak connection) can legitimately outlive it. Without a bound an expired cookie token plus
 * a held lock (the main case this module exists for) would be excused for ever, so past it we record a hang, and WITHDRAW
 * that record if the same getSession() settles afterwards (`noteAuthLockHang` returns the handle; see
 * `onLateHang` / `onTimeout`).
 */
export const REFRESH_BUDGET_MS = 30_000

export type TimeBoxedSession = { session: Session | null } | 'timeout' | 'slow' | 'threw' | 'aborted'

// True when the stored token is due for a refresh (inside the margin or expired). False when it is not, AND when the
// expiry cannot be read (then only the online check can excuse a timeout). Synchronous cookie read, no getSession.
function tokenDueForRefresh(): boolean {
  const expiresAtSec = localSessionExpiresAt()
  return expiresAtSec !== null && expiresAtSec * 1000 - Date.now() <= TOKEN_REFRESH_MARGIN_MS
}

const TIMED_OUT = 'getSession timed out'
const ABORTED = 'getSession aborted'

// Rejects with ABORTED when `signal` fires, so a caller that gave up (account switch, attempt end) does not sit out
// the whole time box. The listener is removed once the wait settles.
function untilAborted<T>(p: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return p
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(new Error(ABORTED))
    if (signal.aborted) { onAbort(); return }
    signal.addEventListener('abort', onAbort, { once: true })
    p.then(
      (v) => { signal.removeEventListener('abort', onAbort); resolve(v) },
      (e) => { signal.removeEventListener('abort', onAbort); reject(e) },
    )
  })
}

/**
 * `auth.getSession()` that cannot hang the caller. Never rejects.
 *  - `{ session }`  answered in time (`session` is null when nobody is signed in)
 *  - `'timeout'`    did not answer in time and nothing explains it: the lock is probably stuck (the call itself is left
 *                   pending). "In time" is `timeoutMs`, or REFRESH_BUDGET_MS while the stored token is due for a refresh
 *                   (auth-js refreshes it inside getSession) and the phone is online.
 *  - `'slow'`       did not answer in time, but the phone is offline (at the start or at the deadline), or (only with
 *                   `onLateHang`) a token refresh may still be in flight. NOT evidence of a stuck lock: callers may fall
 *                   back (server token, subscribe anyway) exactly as for 'timeout', but must not flag a hang, open the
 *                   upload skip window or report a hang tag.
 *  - `'threw'`      rejected (e.g. "Lock stolen")
 *  - `'aborted'`    `signal` fired first, or fired while the answer arrived: a late session must not start new work
 * It does not record a hang itself: the caller knows the `source` (and whether to open the upload skip window).
 *
 * `onLateHang` is for callers that cannot wait out the refresh budget (uploads must reach the server token at
 * `timeoutMs`; realtime feeds must subscribe). With a due token they get `'slow'` at `timeoutMs` and the SAME pending
 * getSession() keeps being watched: if it is still pending and online at REFRESH_BUDGET_MS after the start,
 * `onLateHang` runs ONCE (record the hang there, as for a 'timeout'). It never runs when this returns 'timeout' itself
 * (`onTimeout` does then), nor if getSession settles or the phone goes offline first. If it returns a function (the handle
 * from `noteAuthLockHang`, or anything that undoes the record) that function runs once when the same getSession() settles
 * later, either way: the call was only slow, so the hang is withdrawn.
 *
 * `onTimeout` is where a caller records the hang for a `'timeout'` answer, of either kind (the token was not due, or the
 * refresh budget has passed). It runs synchronously, once, just before this returns `'timeout'`. If it returns a function
 * (the handle from `noteAuthLockHang`, or anything that undoes the record) that function runs once when the SAME
 * getSession() settles later, either way: it answered, so the lock was only slow (a slow in-tab lock holder, a slow
 * refresh), not stuck, and the note is withdrawn. A call that never settles keeps its note: that is the real hang.
 * Together with `onLateHang` this is the one withdraw rule for every caller (a note is withdrawn when the getSession that
 * caused it settles).
 */
export async function getSessionTimeBoxed(
  supabase: { auth: Pick<SupabaseClient['auth'], 'getSession'> },
  { timeoutMs, signal, onLateHang, onTimeout }: {
    timeoutMs: number
    signal?: AbortSignal
    onLateHang?: () => (() => unknown) | void
    onTimeout?: () => (() => unknown) | void
  },
): Promise<TimeBoxedSession> {
  const offlineAtStart = !isOnline()
  const refreshDue = tokenDueForRefresh() // judged at the start, before the wait
  try {
    const pending = supabase.auth.getSession()
    // Run `fn` (a caller's record) now; if it hands back an undo, run that when the same call settles (either way).
    const withdrawOnSettle = (fn?: () => (() => unknown) | void) => {
      const withdraw = fn?.()
      if (typeof withdraw === 'function') pending.then(() => { withdraw() }, () => { withdraw() })
    }
    const timedOut = (): 'timeout' => { withdrawOnSettle(onTimeout); return 'timeout' }
    const raced = untilAborted(pending, signal)
    const answered = (r: { data: { session: Session | null } }): TimeBoxedSession => (signal?.aborted ? 'aborted' : { session: r.data.session })
    try {
      return answered(await withTimeout(raced, timeoutMs, TIMED_OUT))
    } catch (e) {
      if (!(e instanceof Error && e.message === TIMED_OUT)) throw e
    }
    // Timed out at `timeoutMs`.
    if (offlineAtStart || !isOnline()) return 'slow'
    if (!refreshDue) return timedOut()
    const rest = REFRESH_BUDGET_MS - timeoutMs
    if (onLateHang) {
      if (rest <= 0) return timedOut()
      // Watch the same call; its settling (either way) cancels the report.
      const timer = setTimeout(() => {
        if (!isOnline()) return
        // Still pending here (the timer is cleared when it settles): if it settles later the hang was a slow refresh.
        withdrawOnSettle(onLateHang)
      }, rest)
      const stop = () => clearTimeout(timer)
      pending.then(stop, stop)
      return 'slow'
    }
    if (rest > 0) {
      try {
        return answered(await withTimeout(raced, rest, TIMED_OUT))
      } catch (e) {
        if (!(e instanceof Error && e.message === TIMED_OUT)) throw e
      }
    }
    if (!isOnline()) return 'slow'
    return timedOut()
  } catch (e) {
    if (e instanceof Error && e.message === ABORTED) return 'aborted'
    return 'threw'
  }
}

// ── Observable "a hang was seen on this page load" flag ──────────────────────────────────────────────────────────
// A count of outstanding notes: the flag is up while any note is not withdrawn. Notes that are never withdrawn (a real
// stuck lock) keep it up until a reload, as before.
let outstanding = 0
let epoch = 0 // bumped by the test reset, so a handle from an earlier test cannot clear a later note
let lastSource: AuthLockHangSource | null = null
const listeners = new Set<() => void>()
const notify = () => listeners.forEach((l) => l())

/**
 * Record that getSession() hung on this page load. Notifies subscribers when the flag goes up. Returns this note's
 * `withdraw`: call it when the call it was recorded for turns out to have been merely slow. It undoes only THIS note
 * (idempotent), so a hang another caller recorded stays; it returns true when no note is left outstanding, i.e. the flag
 * is now down. Callers need no clean-up of their own on that: whatever else follows the flag (the reload banner, the upload
 * skip window, which closes itself when the flag falls, see upload-token-client.ts) reacts to the flag going down.
 */
export function noteAuthLockHang(source: AuthLockHangSource): () => boolean {
  lastSource = source
  outstanding++
  if (outstanding === 1) notify()
  const mine = epoch
  let withdrawn = false
  return () => {
    if (withdrawn || mine !== epoch) return outstanding === 0
    withdrawn = true
    outstanding--
    if (outstanding === 0) { lastSource = null; notify() }
    return outstanding === 0
  }
}

export function subscribeAuthLockHang(listener: () => void): () => void {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

export const getAuthLockHang = (): boolean => outstanding > 0
/** The source of the most recent note, or null. */
export const getAuthLockHangSource = (): AuthLockHangSource | null => lastSource

/** True once a getSession() hang was seen on this page load (false on the server and the first hydration render). */
export function useAuthLockHang(): boolean {
  return useSyncExternalStore(subscribeAuthLockHang, getAuthLockHang, () => false)
}

/** Test seam: forget the hang flag (a real page reload does this by itself). */
export function _resetAuthLockHangForTests(): void {
  outstanding = 0
  epoch++
  lastSource = null
  listeners.clear()
}
