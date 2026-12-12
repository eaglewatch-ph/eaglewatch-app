/**
 * @vitest-environment jsdom
 */
// lib/offline/__tests__/notices.test.ts
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// The session the auth cookie carries NOW (the access token's session_id claim). null = unreadable.
const sid = vi.hoisted(() => ({ current: null as string | null }))
vi.mock('@/lib/offline/session-cookie', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/offline/session-cookie')>()),
  localSessionId: () => sid.current,
}))
import {
  applySignOutNotice,
  isSignedOutLatched,
  isSigningOutHere,
  latchDuringSignOut,
  markSignedOutLatch,
  NOTICE_STORAGE_KEY,
  releaseSignedOutLatch,
  resetSignedOutLatchForTests,
  sendNotice,
  subscribeLatch,
  subscribeNotices,
  type Notice,
} from '@/lib/offline/notices'

const deny: Notice = { kind: 'deny', resource: 'identity', etag: 'e1' }
const revision: Notice = { kind: 'revision', resource: 'identity', n: 3 }
const signingOut = { kind: 'signing-out', userId: 'u-a', attemptId: 'a1' } as const

const unsubs: Array<() => void> = []
function sub(...args: Parameters<typeof subscribeNotices>) {
  const u = subscribeNotices(...args)
  unsubs.push(u)
  return u
}

beforeEach(() => {
  sid.current = null
  resetSignedOutLatchForTests()
})
afterEach(() => {
  while (unsubs.length) unsubs.pop()!()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  resetSignedOutLatchForTests()
})

describe('notices', () => {
  it('delivers each kind only to subscribers of that kind', () => {
    const gate = vi.fn()
    const seeder = vi.fn()
    sub(['signing-out'], gate)
    sub(['deny', 'revision'], seeder)
    sendNotice(signingOut)
    sendNotice(deny)
    sendNotice(revision)
    expect(gate.mock.calls.map((c) => c[0])).toEqual([signingOut])
    expect(seeder.mock.calls.map((c) => c[0])).toEqual([deny, revision])
  })

  it('a deny for resource X never reaches a subscriber filtered to Y', () => {
    const y = vi.fn()
    const x = vi.fn()
    sub(['deny', 'revision'], y, { resource: 'employees' })
    sub(['deny', 'revision'], x, { resource: 'identity' })
    sendNotice(deny)
    sendNotice(revision)
    expect(y).not.toHaveBeenCalled()
    expect(x).toHaveBeenCalledTimes(2)
  })

  it('a resource filter never drops signing-out', () => {
    const cb = vi.fn()
    sub(['signing-out', 'deny'], cb, { resource: 'employees' })
    sendNotice(signingOut)
    expect(cb).toHaveBeenCalledTimes(1)
  })

  it('delivers once per notice even though same-tab, BroadcastChannel and storage can all carry it', () => {
    const cb = vi.fn()
    sub(['deny'], cb)
    sendNotice(deny)
    // another tab's copy of the same envelope arriving by the storage fallback
    const raw = JSON.stringify({ id: 'x-1', notice: deny })
    window.dispatchEvent(new StorageEvent('storage', { key: NOTICE_STORAGE_KEY, newValue: raw }))
    window.dispatchEvent(new StorageEvent('storage', { key: NOTICE_STORAGE_KEY, newValue: raw }))
    expect(cb).toHaveBeenCalledTimes(2) // our own send + one foreign envelope, not three
  })

  it('works with no BroadcastChannel (storage event fallback)', () => {
    vi.stubGlobal('BroadcastChannel', undefined)
    const cb = vi.fn()
    sub(['deny'], cb)
    const raw = JSON.stringify({ id: 'other-tab-1', notice: deny })
    window.dispatchEvent(new StorageEvent('storage', { key: NOTICE_STORAGE_KEY, newValue: raw }))
    expect(cb).toHaveBeenCalledWith(deny)
    // and sending triggers the storage write that other tabs listen to
    const setItem = vi.spyOn(Storage.prototype, 'setItem')
    sendNotice(deny)
    expect(setItem).toHaveBeenCalledWith(NOTICE_STORAGE_KEY, expect.any(String))
  })

  it('ignores storage events for other keys, removals and malformed envelopes', () => {
    const cb = vi.fn()
    sub(['deny', 'signing-out', 'revision'], cb)
    const fire = (key: string | null, newValue: string | null) =>
      window.dispatchEvent(new StorageEvent('storage', { key, newValue }))
    fire('something-else', JSON.stringify({ id: 'a', notice: deny }))
    fire(NOTICE_STORAGE_KEY, null)
    fire(NOTICE_STORAGE_KEY, '{not json')
    fire(NOTICE_STORAGE_KEY, JSON.stringify({ id: 'b', notice: { kind: 'bogus' } }))
    fire(NOTICE_STORAGE_KEY, JSON.stringify({ id: 'c', notice: { kind: 'deny', resource: 1, etag: 'x' } }))
    expect(cb).not.toHaveBeenCalled()
  })

  it('works with storage blocked (same-tab still delivers)', () => {
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('SecurityError')
    })
    const cb = vi.fn()
    sub(['deny'], cb)
    expect(() => sendNotice(deny)).not.toThrow()
    expect(cb).toHaveBeenCalledWith(deny)
  })

  it('sendNotice never throws when BroadcastChannel and storage both throw', () => {
    vi.stubGlobal(
      'BroadcastChannel',
      class {
        constructor() {
          throw new Error('no channels here')
        }
      },
    )
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('SecurityError')
    })
    const cb = vi.fn()
    sub(['revision'], cb)
    expect(() => sendNotice(revision)).not.toThrow()
    expect(cb).toHaveBeenCalledWith(revision)
  })

  it('unsubscribe stops delivery', () => {
    const cb = vi.fn()
    const off = sub(['deny'], cb)
    off()
    sendNotice(deny)
    expect(cb).not.toHaveBeenCalled()
  })
})

describe('sign-out latch (per user, memory only)', () => {
  it('latch is memory-only: set after signing-out, released explicitly', () => {
    expect(isSignedOutLatched({ kind: 'user', id: 'u-a' })).toBe(false)
    markSignedOutLatch('u-a', null, 'a1')
    expect(isSignedOutLatched({ kind: 'user', id: 'u-a' })).toBe(true)
    expect(isSignedOutLatched({ kind: 'user', id: 'u-a' })).toBe(true) // reads do not consume it
    resetSignedOutLatchForTests()
    expect(isSignedOutLatched({ kind: 'user', id: 'u-a' })).toBe(false)
    expect(window.localStorage.length).toBe(0)
    expect(window.sessionStorage.length).toBe(0)
  })

  it('latched for A does not latch B', () => {
    markSignedOutLatch('u-a', null, 'a1')
    expect(isSignedOutLatched({ kind: 'user', id: 'u-b' })).toBe(false)
    // and observing B released it: A is no longer latched
    expect(isSignedOutLatched({ kind: 'user', id: 'u-a' })).toBe(false)
  })

  it('latch released once the cookie reads signed-out', () => {
    markSignedOutLatch('u-a', null, 'a1')
    expect(isSignedOutLatched({ kind: 'signed-out' })).toBe(false)
    expect(isSignedOutLatched({ kind: 'user', id: 'u-a' })).toBe(false) // signing back in as A is a new session
  })

  it('an unknown read keeps the latch (it proves nothing)', () => {
    markSignedOutLatch('u-a', null, 'a1')
    expect(isSignedOutLatched({ kind: 'unknown' })).toBe(true)
    expect(isSignedOutLatched({ kind: 'user', id: 'u-a' })).toBe(true)
  })

  it('latch released when the sign-out action rejects', async () => {
    const seen: Notice[] = []
    sub(['signing-out'], (n) => seen.push(n))
    const failure = new Error('lie-fi')
    await expect(
      latchDuringSignOut('u-a', async () => {
        expect(isSignedOutLatched({ kind: 'user', id: 'u-a' })).toBe(true)
        throw failure
      }),
    ).rejects.toBe(failure)
    expect(isSignedOutLatched({ kind: 'user', id: 'u-a' })).toBe(false)
    expect(seen).toEqual([{ kind: 'signing-out', userId: 'u-a', attemptId: expect.any(String) }])
  })

  it('latchDuringSignOut keeps the latch when the action succeeds', async () => {
    await expect(latchDuringSignOut('u-a', async () => 'ok')).resolves.toBe('ok')
    expect(isSignedOutLatched({ kind: 'user', id: 'u-a' })).toBe(true)
  })

  it('subscribeLatch hears marks and explicit releases, not silent read-releases', () => {
    const cb = vi.fn()
    const off = subscribeLatch(cb)
    markSignedOutLatch('u-a', null, 'a1')
    expect(cb).toHaveBeenCalledTimes(1)
    resetSignedOutLatchForTests()
    expect(cb).toHaveBeenCalledTimes(2)
    resetSignedOutLatchForTests() // nothing latched: nothing to announce
    expect(cb).toHaveBeenCalledTimes(2)
    markSignedOutLatch('u-a', null, 'a1')
    isSignedOutLatched({ kind: 'signed-out' })
    expect(cb).toHaveBeenCalledTimes(3)
    off()
  })
})

describe('sign-out latch is bound to the session, not just the user (R1-F1)', () => {
  it('same user, new session releases the latch', () => {
    sid.current = 's1'
    markSignedOutLatch('u-a', null, 'a1')
    expect(isSignedOutLatched({ kind: 'user', id: 'u-a' })).toBe(true)
    sid.current = 's2' // signed out and back in as the same account in another tab
    expect(isSignedOutLatched({ kind: 'user', id: 'u-a' })).toBe(false)
    sid.current = 's1'
    expect(isSignedOutLatched({ kind: 'user', id: 'u-a' })).toBe(false) // released for good
  })

  it('the same session after a token refresh stays latched', () => {
    sid.current = 's1'
    markSignedOutLatch('u-a', null, 'a1')
    expect(isSignedOutLatched({ kind: 'user', id: 'u-a' })).toBe(true)
    expect(isSignedOutLatched({ kind: 'user', id: 'u-a' })).toBe(true)
  })

  it('a session id carried by the notice binds the latch (the receiver may read the cookie late)', () => {
    sid.current = 's2'
    markSignedOutLatch('u-a', 's1', 'a1')
    expect(isSignedOutLatched({ kind: 'user', id: 'u-a' })).toBe(false)
  })

  it('fails closed: no readable session id at latch time keeps the latch whatever the cookie says later', () => {
    sid.current = null
    markSignedOutLatch('u-a', null, 'a1')
    sid.current = 's2'
    expect(isSignedOutLatched({ kind: 'user', id: 'u-a' })).toBe(true)
  })

  it('fails closed: a latched session whose id becomes unreadable stays latched', () => {
    sid.current = 's1'
    markSignedOutLatch('u-a', null, 'a1')
    sid.current = null
    expect(isSignedOutLatched({ kind: 'user', id: 'u-a' })).toBe(true)
  })

  it('a late signing-out notice for an OLDER session neither clears the current latch nor rebinds it (R5-B1)', () => {
    sid.current = 's2'
    markSignedOutLatch('u-a', null, 'b') // attempt B, session s2, in flight
    // The delayed notice of an earlier sign-out of the same account (session s1) arrives now.
    applySignOutNotice({ kind: 'signing-out', userId: 'u-a', sessionId: 's1', attemptId: 'a-old' })
    expect(isSignedOutLatched({ kind: 'user', id: 'u-a' })).toBe(true)
    // B is still outstanding: cancelling the stale attempt must not release, cancelling B does.
    applySignOutNotice({ kind: 'sign-out-cancelled', userId: 'u-a', attemptId: 'a-old' })
    expect(isSignedOutLatched({ kind: 'user', id: 'u-a' })).toBe(true)
    releaseSignedOutLatch('b')
    expect(isSignedOutLatched({ kind: 'user', id: 'u-a' })).toBe(false)
  })

  it('a signing-out notice for an older session holds nothing once the cookie is read (R5-B1)', () => {
    sid.current = 's2'
    applySignOutNotice({ kind: 'signing-out', userId: 'u-a', sessionId: 's1', attemptId: 'a-old' })
    expect(isSignedOutLatched({ kind: 'user', id: 'u-a' })).toBe(false) // pruned by that very read
    sid.current = 's1'
    expect(isSignedOutLatched({ kind: 'user', id: 'u-a' })).toBe(false) // and gone for good
  })

  it('a notice naming another session still latches when the cookie session is unreadable (fail closed)', () => {
    sid.current = null
    applySignOutNotice({ kind: 'signing-out', userId: 'u-a', sessionId: 's1', attemptId: 'a1' })
    expect(isSignedOutLatched({ kind: 'user', id: 'u-a' })).toBe(true)
  })

  it('R6-B1: a notice for another session, heard while the cookie is unreadable, does not release an outstanding attempt', () => {
    sid.current = 's2'
    markSignedOutLatch('u-a', null, 'b') // attempt B for (u-a, s2)
    sid.current = null // torn cookie rewrite
    applySignOutNotice({ kind: 'signing-out', userId: 'u-a', sessionId: 's1', attemptId: 'a-old' })
    sid.current = 's2' // readable again
    expect(isSignedOutLatched({ kind: 'user', id: 'u-a' })).toBe(true)
    expect(isSignedOutLatched({ kind: 'user', id: 'u-a' })).toBe(true)
    releaseSignedOutLatch('b')
    expect(isSignedOutLatched({ kind: 'user', id: 'u-a' })).toBe(false)
  })

  it('R6-B1: a notice naming another user, heard while the cookie is unreadable, does not release an outstanding attempt', () => {
    sid.current = 's2'
    markSignedOutLatch('u-a', null, 'b')
    sid.current = null
    applySignOutNotice({ kind: 'signing-out', userId: 'u-c', sessionId: 's9', attemptId: 'c1' })
    sid.current = 's2'
    expect(isSignedOutLatched({ kind: 'user', id: 'u-a' })).toBe(true)
    releaseSignedOutLatch('b')
    expect(isSignedOutLatched({ kind: 'user', id: 'u-a' })).toBe(false)
  })

  it('R6-B1: the cookie unreadable and a latch held for another user: the incoming sign-out is latched too', () => {
    sid.current = null
    markSignedOutLatch('u-a', null, 'b')
    applySignOutNotice({ kind: 'signing-out', userId: 'u-c', attemptId: 'c1' })
    expect(isSignedOutLatched({ kind: 'unknown' })).toBe(true)
    // The cookie then names C: C's own sign-out holds, and cancelling it releases C.
    expect(isSignedOutLatched({ kind: 'user', id: 'u-c' })).toBe(true)
    applySignOutNotice({ kind: 'sign-out-cancelled', userId: 'u-c', attemptId: 'c1' })
    expect(isSignedOutLatched({ kind: 'user', id: 'u-c' })).toBe(false)
  })

  it('the sign-out wrapper announces its session id on the signing-out notice', async () => {
    sid.current = 's1'
    const seen: Notice[] = []
    sub(['signing-out'], (n) => seen.push(n))
    await latchDuringSignOut('u-a', async () => 'ok')
    expect(seen).toEqual([{ kind: 'signing-out', userId: 'u-a', sessionId: 's1', attemptId: expect.any(String) }])
  })
})

describe('a failed sign-out releases the latch in OTHER tabs too (R1-B3), per attempt (R2-B1)', () => {
  it('latchDuringSignOut broadcasts a sign-out-cancelled notice, with the same attempt id, when the action rejects', async () => {
    const seen: Notice[] = []
    sub(['signing-out', 'sign-out-cancelled'], (n) => seen.push(n))
    await latchDuringSignOut('u-a', async () => {
      throw new Error('lie-fi')
    }).catch(() => undefined)
    expect(seen).toEqual([
      { kind: 'signing-out', userId: 'u-a', attemptId: expect.any(String) },
      { kind: 'sign-out-cancelled', userId: 'u-a', attemptId: expect.any(String) },
    ])
    expect((seen[1] as { attemptId: string }).attemptId).toBe((seen[0] as { attemptId: string }).attemptId)
  })

  it("releaseSignedOutLatch(attemptId) (the callers' catch path) broadcasts it, once, only when that attempt is outstanding", () => {
    const seen: Notice[] = []
    sub(['sign-out-cancelled'], (n) => seen.push(n))
    releaseSignedOutLatch('a1') // nothing latched: nothing to tell
    releaseSignedOutLatch(null) // beforeSignOut latched nobody
    expect(seen).toEqual([])
    markSignedOutLatch('u-a', null, 'a1')
    releaseSignedOutLatch('a1')
    releaseSignedOutLatch('a1')
    expect(seen).toEqual([{ kind: 'sign-out-cancelled', userId: 'u-a', attemptId: 'a1' }])
    expect(isSignedOutLatched({ kind: 'user', id: 'u-a' })).toBe(false)
  })

  it('two overlapping attempts in one tab: the first failing keeps the latch here and in a receiving tab; the second releases both', () => {
    const seen: Notice[] = []
    sub(['sign-out-cancelled'], (n) => seen.push(n))
    markSignedOutLatch('u-a', null, 'a1')
    markSignedOutLatch('u-a', null, 'a2')
    releaseSignedOutLatch('a1')
    expect(isSignedOutLatched({ kind: 'user', id: 'u-a' })).toBe(true)
    // What a receiving tab does with the same traffic (same module here, so replay it on a fresh latch).
    resetSignedOutLatchForTests()
    applySignOutNotice({ kind: 'signing-out', userId: 'u-a', attemptId: 'a1' })
    applySignOutNotice({ kind: 'signing-out', userId: 'u-a', attemptId: 'a2' })
    applySignOutNotice({ kind: 'sign-out-cancelled', userId: 'u-a', attemptId: 'a1' })
    expect(isSignedOutLatched({ kind: 'user', id: 'u-a' })).toBe(true)
    applySignOutNotice({ kind: 'sign-out-cancelled', userId: 'u-a', attemptId: 'a2' })
    expect(isSignedOutLatched({ kind: 'user', id: 'u-a' })).toBe(false)
  })

  it('the local release of the last outstanding attempt drops the latch', () => {
    markSignedOutLatch('u-a', null, 'a1')
    markSignedOutLatch('u-a', null, 'a2')
    releaseSignedOutLatch('a1')
    expect(isSignedOutLatched({ kind: 'user', id: 'u-a' })).toBe(true)
    releaseSignedOutLatch('a2')
    expect(isSignedOutLatched({ kind: 'user', id: 'u-a' })).toBe(false)
  })

  it('a receiving tab applies signing-out then its cancellation: latched, then released', () => {
    applySignOutNotice({ kind: 'signing-out', userId: 'u-a', attemptId: 'a1' })
    expect(isSignedOutLatched({ kind: 'user', id: 'u-a' })).toBe(true)
    applySignOutNotice({ kind: 'sign-out-cancelled', userId: 'u-a', attemptId: 'a1' })
    expect(isSignedOutLatched({ kind: 'user', id: 'u-a' })).toBe(false)
  })

  it('a cancellation with an unknown or missing attempt id is ignored (fail closed)', () => {
    applySignOutNotice({ kind: 'signing-out', userId: 'u-a', attemptId: 'a1' })
    applySignOutNotice({ kind: 'sign-out-cancelled', userId: 'u-a', attemptId: 'other' })
    expect(isSignedOutLatched({ kind: 'user', id: 'u-a' })).toBe(true)
    applySignOutNotice({ kind: 'sign-out-cancelled', userId: 'u-a' } as unknown as Notice)
    expect(isSignedOutLatched({ kind: 'user', id: 'u-a' })).toBe(true)
  })

  it('a signing-out notice with no attempt id latches but nothing can cancel it', () => {
    applySignOutNotice({ kind: 'signing-out', userId: 'u-a' })
    applySignOutNotice({ kind: 'sign-out-cancelled', userId: 'u-a', attemptId: 'a1' })
    expect(isSignedOutLatched({ kind: 'user', id: 'u-a' })).toBe(true)
  })

  it('R7-F2: the same notice applied twice (two subscribers) leaves one record, with the session it first bound', () => {
    const n = { kind: 'signing-out', userId: 'u-a', attemptId: 'a1' } as const
    sid.current = 's1'
    applySignOutNotice(n) // first delivery binds s1
    sid.current = 's2'
    applySignOutNotice(n) // a later delivery must not rebind it to s2
    sid.current = 's1'
    expect(isSignedOutLatched({ kind: 'user', id: 'u-a' })).toBe(true)
    sid.current = 's2'
    expect(isSignedOutLatched({ kind: 'user', id: 'u-a' })).toBe(false) // still the s1 record, outdated
  })

  it('R7-F2: a null session wins: a later delivery never narrows an unreadable-session record', () => {
    const n = { kind: 'signing-out', userId: 'u-a', attemptId: 'a1' } as const
    sid.current = null
    applySignOutNotice(n) // unreadable: holds for any session of this user
    sid.current = 's1'
    applySignOutNotice(n)
    sid.current = 's2'
    expect(isSignedOutLatched({ kind: 'user', id: 'u-a' })).toBe(true)
    applySignOutNotice({ kind: 'sign-out-cancelled', userId: 'u-a', attemptId: 'a1' }) // one record: one cancel clears it
    expect(isSignedOutLatched({ kind: 'user', id: 'u-a' })).toBe(false)
  })

  it('R7-F2: a later null session closes a record that named one', () => {
    sid.current = 's1'
    markSignedOutLatch('u-a', null, 'a1') // bound to s1
    sid.current = null
    applySignOutNotice({ kind: 'signing-out', userId: 'u-a', attemptId: 'a1' }) // unreadable now: closes to null
    sid.current = 's2'
    expect(isSignedOutLatched({ kind: 'user', id: 'u-a' })).toBe(true)
  })

  it('R7-F2: a signing-out reusing an attempt id with another user does not rebind or release the original', () => {
    sid.current = 's1'
    markSignedOutLatch('u-a', null, 'a1')
    applySignOutNotice({ kind: 'signing-out', userId: 'u-b', sessionId: 's1', attemptId: 'a1' })
    expect(isSignedOutLatched({ kind: 'user', id: 'u-a' })).toBe(true)
    applySignOutNotice({ kind: 'sign-out-cancelled', userId: 'u-b', attemptId: 'a1' }) // u-b has no record
    expect(isSignedOutLatched({ kind: 'user', id: 'u-a' })).toBe(true)
    applySignOutNotice({ kind: 'sign-out-cancelled', userId: 'u-a', attemptId: 'a1' })
    expect(isSignedOutLatched({ kind: 'user', id: 'u-a' })).toBe(false)
  })

  it('R7-F2: no notice string can name an ID-less record (idless-N or any other id)', () => {
    applySignOutNotice({ kind: 'signing-out', userId: 'u-a' })
    applySignOutNotice({ kind: 'signing-out', userId: 'u-a' })
    // (the counter is module state that earlier tests advanced, so sweep a wide range)
    const guesses = Array.from({ length: 300 }, (_, i) => `idless-${i}`)
    for (const id of [...guesses, 'idless', 'undefined', '']) {
      applySignOutNotice({ kind: 'sign-out-cancelled', userId: 'u-a', attemptId: id })
      releaseSignedOutLatch(id)
    }
    expect(isSignedOutLatched({ kind: 'user', id: 'u-a' })).toBe(true)
  })

  it('an ID-less signing-out stays latched when a later attempt for the same session is cancelled (this tab and a receiving tab)', () => {
    sid.current = 's1'
    // This tab: an ID-less sign-out (an older build's tab) in flight, then attempt a1 for the same session fails.
    applySignOutNotice({ kind: 'signing-out', userId: 'u-a', sessionId: 's1' })
    markSignedOutLatch('u-a', 's1', 'a1')
    releaseSignedOutLatch('a1')
    expect(isSignedOutLatched({ kind: 'user', id: 'u-a' })).toBe(true)
    // A receiving tab hears the same traffic.
    resetSignedOutLatchForTests()
    applySignOutNotice({ kind: 'signing-out', userId: 'u-a', sessionId: 's1' })
    applySignOutNotice({ kind: 'signing-out', userId: 'u-a', sessionId: 's1', attemptId: 'a1' })
    applySignOutNotice({ kind: 'sign-out-cancelled', userId: 'u-a', attemptId: 'a1' })
    expect(isSignedOutLatched({ kind: 'user', id: 'u-a' })).toBe(true)
    // Only a session change clears the marker.
    sid.current = 's2'
    expect(isSignedOutLatched({ kind: 'user', id: 'u-a' })).toBe(false)
  })

  it('releaseSignedOutLatch with an unknown attempt id does not drop the latch', () => {
    markSignedOutLatch('u-a', null, 'a1')
    releaseSignedOutLatch('nope')
    expect(isSignedOutLatched({ kind: 'user', id: 'u-a' })).toBe(true)
    resetSignedOutLatchForTests()
    expect(isSignedOutLatched({ kind: 'user', id: 'u-a' })).toBe(false)
  })

  it("a cancellation for another user never releases this tab's latch", () => {
    applySignOutNotice({ kind: 'signing-out', userId: 'u-a', attemptId: 'a1' })
    applySignOutNotice({ kind: 'sign-out-cancelled', userId: 'u-b', attemptId: 'a1' })
    expect(isSignedOutLatched({ kind: 'user', id: 'u-a' })).toBe(true)
  })

  it('a latch dropped by a read forgets its attempts: a later latch is not held by a stale id', () => {
    markSignedOutLatch('u-a', null, 'a1')
    expect(isSignedOutLatched({ kind: 'signed-out' })).toBe(false)
    markSignedOutLatch('u-a', null, 'a2')
    releaseSignedOutLatch('a2')
    expect(isSignedOutLatched({ kind: 'user', id: 'u-a' })).toBe(false)
  })

  it('a received cancellation does not echo another one (no ping-pong between tabs)', () => {
    const seen: Notice[] = []
    applySignOutNotice({ kind: 'signing-out', userId: 'u-a', attemptId: 'a1' })
    sub(['sign-out-cancelled'], (n) => seen.push(n))
    applySignOutNotice({ kind: 'sign-out-cancelled', userId: 'u-a', attemptId: 'a1' })
    expect(seen).toEqual([])
  })
  it('isSigningOutHere is true only for a sign-out THIS tab started, until it settles', () => {
    expect(isSigningOutHere()).toBe(false)
    applySignOutNotice({ kind: 'signing-out', userId: 'u-a', attemptId: 'other-tab' })
    expect(isSigningOutHere()).toBe(false) // another tab's sign-out is not ours
    markSignedOutLatch('u-a', null, 'mine')
    expect(isSigningOutHere()).toBe(true)
    releaseSignedOutLatch('mine')
    expect(isSigningOutHere()).toBe(false)
  })
})
