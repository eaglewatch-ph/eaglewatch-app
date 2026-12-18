// lib/offline/clear-user-data.ts
//
// Hygiene for a shared phone: remove the per-user offline data a signed-out (or
// swapped) account left behind. It is NEVER the thing that keeps data private:
// admission (A0) is the session cookie read now, so every reader already closes on
// a mismatch whether or not this ran. That is why it is capped and best-effort:
// sign-out is never blocked by a storage failure.
//
// Removes: the identity record and its sync stamp, the Guard Guide copy and its check stamp, every registered resource record,
// the `employees` roster with its owner/sync stamps, and the v2
// form-shell cache. Every `seed:*` cursor is moved past every issued seq, not deleted: a deleted cursor restarts at 0 and would
// accept the answer to a request started before the clear (it holds counters only, no user data). Never touches `queue` (reports waiting to send stay on the phone and
// send at their author's next sign-in), drafts, or the shared `detachments` store.

import { idbClear, idbMetaTransaction } from '@/lib/offline/idb'
import { SHELL_CACHE_NAME } from '@/lib/offline/cold-open-forms'
import { GUIDE_CHECKED_KEY, GUIDE_RESOURCE } from '@/lib/offline/constants'
import { EMPLOYEES_OWNER_META_KEY, EMPLOYEES_SYNCED_META_KEY } from '@/lib/offline/employees-owner'
import { IDENTITY_META_KEY, IDENTITY_SYNCED_META_KEY } from '@/lib/offline/identity'
import { localSessionUser } from '@/lib/offline/local-session'
import { markSignedOutLatch, newSignOutAttemptId, sendNotice } from '@/lib/offline/notices'
import { readCursor, registeredOfflineResources, revokedCursor } from '@/lib/offline/ordered-seed'
import { resetFilingKindsCache } from '@/components/reports/ai-grammar/filing-fetch'

/** The clear may delay sign-out by at most this long. */
export const CLEAR_TIMEOUT_MS = 500

const SEED_PREFIX = 'seed:'

async function clearMetaKeys(): Promise<boolean> {
  const named = new Set<string>([
    IDENTITY_META_KEY,
    IDENTITY_SYNCED_META_KEY,
    EMPLOYEES_OWNER_META_KEY,
    EMPLOYEES_SYNCED_META_KEY,
    GUIDE_RESOURCE, // named, not registered: a fresh /login document never imports the guide store
    GUIDE_CHECKED_KEY,
    ...registeredOfflineResources(),
  ])
  const done = await idbMetaTransaction<true>((store, finish) => {
    const req = store.getAllKeys()
    req.onsuccess = () => {
      const cursorKeys: string[] = []
      for (const key of req.result) {
        if (typeof key !== 'string') continue
        if (key.startsWith(SEED_PREFIX)) cursorKeys.push(key)
        else if (named.has(key)) store.delete(key)
      }
      if (cursorKeys.length === 0) return finish(true)
      // The cursor holds no user data: advance it in this same transaction (what deleting a record does), never delete it.
      let left = cursorKeys.length
      for (const key of cursorKeys) {
        const get = store.get(key)
        get.onsuccess = () => {
          store.put({ key, value: revokedCursor(readCursor(get.result)) })
          if (--left === 0) finish(true)
        }
      }
    }
  })
  return done === true
}

async function deleteShellCache(): Promise<boolean> {
  try {
    if (typeof caches === 'undefined') return true
    await caches.delete(SHELL_CACHE_NAME)
    return true
  } catch {
    return false
  }
}

async function clearOnce(): Promise<boolean> {
  // Independent steps: one failing must not skip the others.
  const results = await Promise.all([
    clearMetaKeys().catch(() => false),
    idbClear('employees').catch(() => false),
    deleteShellCache(),
  ])
  return results.every(Boolean)
}

async function clearWithRetry(): Promise<void> {
  if (await clearOnce()) return
  await clearOnce()
}

/** Best-effort, capped at CLEAR_TIMEOUT_MS, one retry, resolves regardless. */
export async function clearOfflineUserData(): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const cap = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, CLEAR_TIMEOUT_MS)
  })
  try {
    await Promise.race([clearWithRetry().catch(() => {}), cap])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

/**
 * Everything a sign-out entry point does before it calls `signOutAction`: latch the user
 * (so nothing reseeds them while the cookie still names them), tell every tab, drop the AI
 * wording switch cache (per tab, not per user), then clear. Resolves regardless, with this
 * sign-out attempt's id (`null` when no user was latched). The caller passes it to
 * `releaseSignedOutLatch` if the action then rejects (F8): only that attempt is released.
 */
export async function beforeSignOut(): Promise<string | null> {
  let attemptId: string | null = null
  const session = localSessionUser()
  if (session.kind === 'user') {
    attemptId = newSignOutAttemptId()
    const sessionId = markSignedOutLatch(session.id, null, attemptId) // bound to this session: a later sign-in releases it
    sendNotice({ kind: 'signing-out', userId: session.id, ...(sessionId ? { sessionId } : {}), attemptId })
  }
  try {
    resetFilingKindsCache()
  } catch {
    /* never block sign-out */
  }
  await clearOfflineUserData()
  return attemptId
}
