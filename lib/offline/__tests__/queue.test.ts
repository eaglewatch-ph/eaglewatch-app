/**
 * @vitest-environment jsdom
 */
import 'fake-indexeddb/auto'
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import {
  QUEUE_VERSION, enqueue, listQueue, countPending, claimSending, completeSend,
  dequeue, clearFailed, subscribeQueueChange, STALE_MS, isWaiting, reclaimIfExpired,
  SENDING_LEASE_MS, isSendingLeaseExpired, sendingSince, nextLeaseExpiry,
  retryFailed, OfflineQueueError, _resetQueueRetryStreakForTests, noteSaveSucceeded, RETRY_STREAK_WINDOW_MS, type QueueItem,
} from '@/lib/offline/queue'
import type { LocalSession } from '@/lib/offline/local-session'
import { markSignedOutLatch, resetSignedOutLatchForTests } from '@/lib/offline/notices'
import { idbClear, idbPut, idbGetAll, _resetOfflineDBForTests, openOfflineDB } from '@/lib/offline/idb'
import { mockLocalUser } from './helpers/local-user'
import { setRowFailed, setRowAttempted } from './helpers/queue-rows'

vi.mock('@/lib/offline/local-session', async () => (await import('./helpers/local-user')).localSessionModule())

type NewItem = Omit<QueueItem, 'v' | 'status' | 'attempts' | 'savedAt'>

function baseItem(over: Partial<NewItem> = {}): NewItem {
  return {
    id: over.id ?? 'i1',
    formId: over.formId ?? 'guard-uir',
    userId: over.userId ?? 'u1',
    clientSubmissionId: over.clientSubmissionId ?? 'cs1',
    kind: over.kind ?? 'formdata',
    payload: over.payload ?? [['a', 'b']],
    doneUrls: over.doneUrls ?? [],
    pendingPhotos: over.pendingPhotos ?? [],
    label: over.label ?? 'UIR — Theft',
  }
}

describe('queue', () => {
  beforeEach(async () => {
    mockLocalUser('u1')
    _resetOfflineDBForTests()
    _resetQueueRetryStreakForTests()
    await openOfflineDB()
    await idbClear('queue')
  })

  it('exposes QUEUE_VERSION = 1', () => {
    expect(QUEUE_VERSION).toBe(1)
  })

  it('enqueue stamps v/status/attempts/savedAt and lists oldest-first', async () => {
    await enqueue(baseItem({ id: 'a' }))
    await enqueue(baseItem({ id: 'b' }))
    const rows = await listQueue()
    expect(rows.map((r) => r.id)).toEqual(['a', 'b'])
    expect(rows[0]).toMatchObject({ v: 1, status: 'pending', attempts: 0 })
    expect(typeof rows[0].savedAt).toBe('number')
  })

  it('enqueue after the browser closed the connection saves, not QUEUE_FULL (#1927)', async () => {
    const db = await openOfflineDB()
    db!.close() // dead connection, no event: only the failing transaction() reveals it
    await expect(enqueue(baseItem({ id: 'a' }))).resolves.toBeUndefined()
    expect((await listQueue()).map((r) => r.id)).toEqual(['a'])
  })

  it('countPending counts non-failed items', async () => {
    await enqueue(baseItem({ id: 'a' }))
    await enqueue(baseItem({ id: 'b' }))
    await setRowFailed('b', 'bad')
    expect(await countPending()).toBe(1)
  })

  it('a completed send with a note keeps the item as a quiet note: not waiting, photos dropped, error cleared', async () => {
    const photo = { field: 'photo_url', bucket: 'photos' as const, folder: 'soundoffs', name: 'p.jpg', blob: new Blob(['x']), multiple: false }
    await enqueue(baseItem({ id: 'a', pendingPhotos: [photo] as unknown as NewItem['pendingPhotos'] }))
    await enqueue(baseItem({ id: 'b' }))
    await setRowAttempted('a', 'Network — will retry.', 1)
    const claim = await claimSending('a', 2)
    expect(claim.kind).toBe('applied')
    expect(await completeSend('a', (claim as { token: string }).token, () => false, { kind: 'note', note: 'Day-off already filed for that day — this copy was not sent again.' })).toBe('applied')
    const a = (await listQueue()).find((r) => r.id === 'a')!
    expect(a).toMatchObject({ status: 'noted', note: 'Day-off already filed for that day — this copy was not sent again.', pendingPhotos: [] })
    expect(a.lastError).toBeUndefined()
    expect(isWaiting(a)).toBe(false)
    // 'noted' is neither waiting to send nor a failure.
    expect(await countPending()).toBe(1)
    await clearFailed()
    expect((await listQueue()).map((r) => r.id)).toEqual(['a', 'b'])
  })

  it('never turns an old note into a failure', async () => {
    await idbPut('queue', {
      ...baseItem({ id: 'a' }), v: 1, status: 'noted', note: 'n', attempts: 2,
      savedAt: Date.now() - STALE_MS - 1000, lastAttemptAt: Date.now() - 1000,
    })
    expect((await listQueue())[0].status).toBe('noted')
  })

  it('claimSending / a failed completion / dequeue mutate status', async () => {
    await enqueue(baseItem({ id: 'a' }))
    const claim = await claimSending('a', 1000)
    expect((await listQueue())[0].status).toBe('sending')
    expect(await completeSend('a', (claim as { token: string }).token, () => false, { kind: 'fail', error: 'nope' })).toBe('applied')
    expect((await listQueue())[0]).toMatchObject({ status: 'failed', lastError: 'nope' })
    await dequeue('a')
    expect(await listQueue()).toEqual([])
  })

  it('claimSending stamps the lease start; every way out of sending clears it', async () => {
    const stamped = async (id: string) => (await idbGetAll<QueueItem>('queue')).find((r) => r.id === id)!
    for (const outcome of [
      { kind: 'bump', error: 'x', at: 5 },
      { kind: 'fail', error: 'x' },
      { kind: 'note', note: 'n' },
      { kind: 'release' },
    ] as const) {
      await idbClear('queue')
      await enqueue(baseItem({ id: 'a' }))
      const claim = await claimSending('a', 777)
      expect(await stamped('a')).toMatchObject({ status: 'sending', sendingAt: 777 })
      expect(await completeSend('a', (claim as { token: string }).token, () => false, outcome)).toBe('applied')
      expect(await stamped('a')).toMatchObject({ sendingAt: undefined, sendToken: undefined })
    }
    await enqueue(baseItem({ id: 'b' }))
    await claimSending('b', 1)
    await dequeue('b')
    expect((await idbGetAll<QueueItem>('queue')).find((r) => r.id === 'b')).toBeUndefined()
  })

  it('isSendingLeaseExpired: only a sending row past the lease; legacy rows fall back to lastAttemptAt then savedAt', () => {
    const row = (over: Partial<QueueItem>) => ({ status: 'sending' as const, savedAt: 100, ...over })
    expect(SENDING_LEASE_MS).toBe(5 * 60 * 1000)
    expect(isSendingLeaseExpired(row({ sendingAt: 1000 }), 1000 + SENDING_LEASE_MS)).toBe(false)
    expect(isSendingLeaseExpired(row({ sendingAt: 1000 }), 1000 + SENDING_LEASE_MS + 1)).toBe(true)
    expect(sendingSince(row({ sendingAt: 1000, lastAttemptAt: 50 }))).toBe(1000)
    expect(sendingSince(row({ lastAttemptAt: 500 }))).toBe(500)
    expect(sendingSince(row({}))).toBe(100)
    expect(isSendingLeaseExpired({ status: 'pending', savedAt: 0 }, 10 * SENDING_LEASE_MS)).toBe(false)
  })

  it('a lease stamped ahead of the clock (clock corrected backwards) counts as expired', () => {
    const row = (over: Partial<QueueItem>) => ({ status: 'sending' as const, savedAt: 100, ...over })
    const now = 1_000_000
    expect(isSendingLeaseExpired(row({ sendingAt: now + 60_000 }), now)).toBe(true)
    expect(isSendingLeaseExpired(row({ sendingAt: now }), now)).toBe(false) // a send that began this instant is fresh
    expect(isSendingLeaseExpired(row({ lastAttemptAt: now + 1 }), now)).toBe(true) // legacy fallback too
  })

  it('nextLeaseExpiry: the earliest moment a still-fresh sending lease runs out, else null', () => {
    const row = (over: Partial<QueueItem>) => ({ status: 'sending' as const, savedAt: 100, ...over })
    const now = 1_000_000
    expect(nextLeaseExpiry([], now)).toBeNull()
    expect(nextLeaseExpiry([{ status: 'pending', savedAt: 1 }], now)).toBeNull()
    // already expired / stamped in the future: nothing left to wait for
    expect(nextLeaseExpiry([row({ sendingAt: now - SENDING_LEASE_MS - 1 }), row({ sendingAt: now + 5 })], now)).toBeNull()
    const a = row({ sendingAt: now - 1_000 })
    const b = row({ sendingAt: now - 10_000 })
    expect(nextLeaseExpiry([a, b], now)).toBe(now - 10_000 + SENDING_LEASE_MS + 1)
    // the instant it returns, that row is expired
    expect(isSendingLeaseExpired(b, now - 10_000 + SENDING_LEASE_MS + 1)).toBe(true)
  })

  it('a bump completion increments attempts, returns to pending, stamps lastAttemptAt', async () => {
    await enqueue(baseItem({ id: 'a' }))
    const claim = await claimSending('a', 1000)
    expect(await completeSend('a', (claim as { token: string }).token, () => false, { kind: 'bump', error: 'transient', at: 1234 })).toBe('applied')
    const it = (await listQueue())[0]
    expect(it).toMatchObject({ attempts: 1, status: 'pending', lastError: 'transient', lastAttemptAt: 1234 })
  })

  it('clearFailed removes only failed items', async () => {
    await enqueue(baseItem({ id: 'a' }))
    await enqueue(baseItem({ id: 'b' }))
    await setRowFailed('b', 'x')
    await clearFailed()
    expect((await listQueue()).map((r) => r.id)).toEqual(['a'])
  })

  it('surfaces a stale (>14d, attempted) item as failed without deleting it', async () => {
    // Seed an item enqueued >14 days ago that has been attempted.
    await idbPut('queue', {
      ...baseItem({ id: 'a' }), v: 1, status: 'pending', attempts: 1,
      savedAt: Date.now() - STALE_MS - 1000, lastAttemptAt: Date.now() - 1000,
    })
    const rows = await listQueue()
    expect(rows[0].status).toBe('failed')
    expect((await idbGetAll('queue')).length).toBe(1) // surfaced, not deleted
  })

  // #724: time blocked by the account does not count toward the 14 days, or a report held for a fortnight by the gate is
  // written off the day the office turns the login back on. Only a real block restarts the clock.
  it.each([
    ['an account block', 'This login is not active. Ask the office to turn it on. This report is still saved on this phone.', 'pending'],
    ['the account-unread answer', 'Could not check your account just now.', 'failed'],
    ['an ordinary refusal', 'Network — will retry.', 'failed'],
    // The guard UIR action returns the login gate's own body, not the queue wording.
    ['an account block the action returned itself', 'This login is not active. Ask the office to turn it on, then try again.', 'pending'],
    // The sound-off forms are dated by the server at replay: a late send would file a day-off or a duty under the wrong day.
    ['a block on a guard day-off or sound-off', 'Finish your required training first. This report is still saved on this phone.', 'failed', 'guard-soundoff'],
    ['a block on an SA day-off or sound-off', 'Finish your required training first. This report is still saved on this phone.', 'failed', 'sa-soundoff'],
    // Without visit dates the server dates an SP inspection at replay too.
    ['a block on an undated SP inspection', 'Finish your required training first. This report is still saved on this phone.', 'failed', 'sa-inspection-sp-mcdo'],
  ])('an old report last bumped yesterday by %s reads %s -> %s', async (_name, error, status, formId?: string) => {
    const day = 24 * 60 * 60 * 1000
    await idbPut('queue', { ...baseItem({ id: 'a', formId }), v: 1, status: 'pending', attempts: 0, savedAt: Date.now() - STALE_MS - day })
    const first = await claimSending('a', Date.now())
    expect(await completeSend('a', (first as { token: string }).token, () => false, { kind: 'bump', error, at: Date.now() - day })).toBe('applied')
    expect((await listQueue())[0].status).toBe(status)
    if (status !== 'pending') return
    // A later ordinary bump keeps the restarted clock.
    const again = await claimSending('a', Date.now())
    expect(await completeSend('a', (again as { token: string }).token, () => false, { kind: 'bump', error: 'Network — will retry.', at: Date.now() })).toBe('applied')
    expect((await listQueue())[0].status).toBe('pending')
  })

  // A row stored before `blockedAt` existed says it was account-blocked only through lastError and lastAttemptAt. It is read
  // as stale before any runner can send it, and a stale row cannot be sent again.
  it('an old report stored as account-blocked with no blockedAt still waits, also after an ordinary bump', async () => {
    const day = 24 * 60 * 60 * 1000
    await idbPut('queue', {
      ...baseItem({ id: 'a' }), v: 1, status: 'pending', attempts: 1, savedAt: Date.now() - STALE_MS - day,
      lastError: 'This login is not active. Ask the office to turn it on. This report is still saved on this phone.',
      lastAttemptAt: Date.now() - 2 * day,
    })
    expect((await listQueue())[0].status).toBe('pending')
    const claim = await claimSending('a', Date.now())
    expect(await completeSend('a', (claim as { token: string }).token, () => false, { kind: 'bump', error: 'Network — will retry.', at: Date.now() })).toBe('applied')
    expect((await listQueue())[0].status).toBe('pending')
  })

  // A send an older tab left in 'sending' goes back to 'pending' through the reclaim, which writes its own lastError.
  it('reclaiming an old account-blocked row stored as sending with no blockedAt keeps it waiting', async () => {
    const day = 24 * 60 * 60 * 1000
    const now = Date.now()
    await idbPut('queue', {
      ...baseItem({ id: 'a' }), v: 1, status: 'sending', attempts: 1, savedAt: now - STALE_MS - day,
      lastError: 'This login is not active. Ask the office to turn it on. This report is still saved on this phone.',
      lastAttemptAt: now - 2 * day, sendingAt: now - SENDING_LEASE_MS - 1000,
    })
    expect(await reclaimIfExpired('a', 'Sending was interrupted.', now, now)).toBe('applied')
    expect((await listQueue())[0].status).toBe('pending')
    expect((await listQueue())[0].blockedAt).toBe(now - 2 * day)
  })

  // #759: Retry writes the tap time, or the row it just revived is read as too old again at once.
  it('after Retry the 14 days run again from the tap (#759)', async () => {
    await idbPut('queue', { ...baseItem({ id: 'a' }), v: 1, status: 'failed', attempts: 1, savedAt: Date.now() - 2 * STALE_MS })
    const tapped = Date.now()
    vi.useFakeTimers({ toFake: ['Date'], now: tapped })
    try {
      expect(await retryFailed('a')).toBe('applied')
      vi.setSystemTime(tapped + STALE_MS - 1000)
      expect((await listQueue())[0].status).toBe('pending')
      vi.setSystemTime(tapped + STALE_MS + 1000)
      expect((await listQueue())[0].status).toBe('failed')
    } finally {
      vi.useRealTimers()
    }
  })

  // An old row mid-send also reads as failed: Retry must not take it from the tab sending it (a double send), but
  // must revive it once that tab's lease has run out.
  it('Retry never takes an old row from a live send, only from one whose lease ran out (#759)', async () => {
    const row = { ...baseItem({ id: 'a' }), v: 1, status: 'sending', attempts: 1, savedAt: Date.now() - 2 * STALE_MS, sendingAt: Date.now(), sendToken: 't' }
    await idbPut('queue', row)
    expect(await retryFailed('a')).toBe('lost')
    expect(await idbGetAll('queue')).toEqual([row])
    await idbPut('queue', { ...row, sendingAt: Date.now() - SENDING_LEASE_MS - 1000 })
    expect(await retryFailed('a')).toBe('applied')
  })

  // #759: the failed list can still show a row just after the phone changed account; Retry must not give it 14 more days.
  it("Retry does nothing to a row of an account that is not the one signed in (#759)", async () => {
    const row = { ...baseItem({ id: 'a' }), v: 1, status: 'failed', attempts: 1, savedAt: Date.now() - 2 * STALE_MS }
    await idbPut('queue', row)
    mockLocalUser('u2')
    expect(await retryFailed('a')).toBe('lost')
    expect(await idbGetAll('queue')).toEqual([row])
  })

  // #759: with no visit dates the server dates an SP inspection when it arrives: sent late, it is paid in the wrong period.
  it.each([
    ['sa-inspection-sp-mcdo', 'lost', [['a', 'b']]],
    ['sa-inspection-sp-ps', 'lost', [['a', 'b']]],
    ['sa-inspection-sp-mcdo', 'applied', [['visit_fields_v', '1']]],
    ['sa-inspection-sp-ps', 'applied', [['visit_fields_v', '1']]],
    ['sa-inspection-sp-mcdo', 'lost', [['visit_fields_v', '1'], ['visit_fields_v', '0']]],
  ] as Array<[string, string, Array<[string, string]>]>)('Retry on a %s over 14 days old answers %s for payload %j (#759)', async (formId, answer, payload) => {
    await idbPut('queue', { ...baseItem({ id: 'a', formId, payload }), v: 1, status: 'failed', attempts: 1, savedAt: Date.now() - STALE_MS - 1000 })
    expect(await retryFailed('a')).toBe(answer)
  })

  it('subscribeQueueChange fires on mutation', async () => {
    const cb = vi.fn()
    const off = subscribeQueueChange(cb)
    await enqueue(baseItem({ id: 'a' }))
    expect(cb).toHaveBeenCalled()
    off()
  })

  // A7 / AT11: a queue write is admitted only under the item's own account, read from the cookie now.
  describe('enqueue admission (NOT_SIGNED_IN_AS_OWNER)', () => {
    afterEach(() => resetSignedOutLatchForTests())
    const reasonOf = async (it: NewItem) => {
      const err = await enqueue(it).catch((e) => e)
      expect(err).toBeInstanceOf(OfflineQueueError)
      return (err as OfflineQueueError).reason
    }

    it.each([
      ['B', 'B' as string | LocalSession],
      ['unknown', { kind: 'unknown' } as LocalSession],
      ['signed-out', { kind: 'signed-out' } as LocalSession],
    ])('userId A while the cookie is %s throws NOT_SIGNED_IN_AS_OWNER and writes nothing; existing items unchanged', async (_name, cookie) => {
      mockLocalUser('A')
      await enqueue(baseItem({ id: 'keep', userId: 'A' }))
      const before = await idbGetAll('queue')
      mockLocalUser(cookie)
      expect(await reasonOf(baseItem({ id: 'new', userId: 'A' }))).toBe('NOT_SIGNED_IN_AS_OWNER')
      expect(await idbGetAll('queue')).toEqual(before)
    })

    it('a sign-out in progress for that user throws too', async () => {
      mockLocalUser('A')
      markSignedOutLatch('A', null, 'a1')
      expect(await reasonOf(baseItem({ userId: 'A' }))).toBe('NOT_SIGNED_IN_AS_OWNER')
      expect(await idbGetAll('queue')).toEqual([])
    })

    it('the matching user enqueues as before', async () => {
      mockLocalUser('A')
      await enqueue(baseItem({ id: 'ok', userId: 'A' }))
      expect((await listQueue()).map((r) => r.id)).toEqual(['ok'])
    })
  })
})

describe('enqueue names why a write failed (#1962)', () => {
  beforeEach(async () => {
    mockLocalUser('u1')
    _resetOfflineDBForTests()
    _resetQueueRetryStreakForTests()
    await openOfflineDB()
    await idbClear('queue')
  })
  afterEach(() => { vi.restoreAllMocks() })

  const reasonOf = async () => ((await enqueue(baseItem({ id: 'a' })).catch((e) => e)) as OfflineQueueError).reason

  it('a connection that stays dead through the one reopen is QUEUE_RETRY, not QUEUE_FULL or QUEUE_UNAVAILABLE: the write never started and nothing is blocked (#1983)', async () => {
    vi.spyOn(IDBDatabase.prototype, 'transaction').mockImplementation(() => { throw new DOMException('x', 'InvalidStateError') })
    expect(await reasonOf()).toBe('QUEUE_RETRY')
  })

  it('a reopen that fails once, after a connection was live in this tab, is QUEUE_RETRY and the next tap saves (#1983)', async () => {
    const db = await openOfflineDB()
    db!.close()
    vi.spyOn(indexedDB, 'open').mockImplementationOnce(() => { throw new DOMException('x', 'UnknownError') })
    expect(await reasonOf()).toBe('QUEUE_RETRY')
    await expect(enqueue(baseItem({ id: 'a' }))).resolves.toBeUndefined()
    expect((await listQueue()).map((r) => r.id)).toEqual(['a'])
  })

  it('the first open in the tab finding no database (site data blocked) is QUEUE_UNAVAILABLE (#1983)', async () => {
    _resetOfflineDBForTests()
    _resetQueueRetryStreakForTests()
    vi.spyOn(indexedDB, 'open').mockImplementation(() => { throw new DOMException('blocked', 'SecurityError') })
    expect(await reasonOf()).toBe('QUEUE_UNAVAILABLE')
  })

  it('IndexedDB being absent is QUEUE_UNAVAILABLE (#1983)', async () => {
    _resetOfflineDBForTests()
    _resetQueueRetryStreakForTests()
    vi.stubGlobal('indexedDB', undefined)
    try {
      expect(await reasonOf()).toBe('QUEUE_UNAVAILABLE')
    } finally {
      vi.unstubAllGlobals()
    }
  })

  // A transient fault that clears in one reopen would not be QUEUE_STUCK; this one fails the next open once, the way
  // the "second tap can save" test above does, so each call below is one more consecutive transient failure.
  const transientFailure = async () => {
    const db = await openOfflineDB()
    db!.close()
    vi.spyOn(indexedDB, 'open').mockImplementationOnce(() => { throw new DOMException('x', 'UnknownError') })
    return reasonOf()
  }

  describe('a fault that does not clear in this tab (#2022)', () => {
    it('the first transient failure is QUEUE_RETRY and the second in a row is QUEUE_STUCK, and it stays STUCK', async () => {
      expect(await transientFailure()).toBe('QUEUE_RETRY')
      expect(await transientFailure()).toBe('QUEUE_STUCK')
      expect(await transientFailure()).toBe('QUEUE_STUCK')
      expect(await listQueue()).toEqual([])
    })

    it('a connection that stays dead (every transaction throws) is STUCK on the second tap', async () => {
      vi.spyOn(IDBDatabase.prototype, 'transaction').mockImplementation(() => { throw new DOMException('x', 'InvalidStateError') })
      expect(await reasonOf()).toBe('QUEUE_RETRY')
      expect(await reasonOf()).toBe('QUEUE_STUCK')
    })

    it('a save that commits in between resets the count: the next transient failure is QUEUE_RETRY again', async () => {
      expect(await transientFailure()).toBe('QUEUE_RETRY')
      await expect(enqueue(baseItem({ id: 'ok' }))).resolves.toBeUndefined()
      expect(await transientFailure()).toBe('QUEUE_RETRY')
      expect(await transientFailure()).toBe('QUEUE_STUCK')
    })

    it('QUEUE_FULL in between resets the count: the write reached a live database, so the connection works', async () => {
      expect(await transientFailure()).toBe('QUEUE_RETRY')
      vi.spyOn(IDBDatabase.prototype, 'transaction').mockImplementationOnce(() => { throw new DOMException('x', 'QuotaExceededError') })
      expect(await reasonOf()).toBe('QUEUE_FULL')
      expect(await transientFailure()).toBe('QUEUE_RETRY')
    })

    it('NOT_SIGNED_IN_AS_OWNER touches no storage: it neither counts as a failure nor resets the count', async () => {
      expect(await transientFailure()).toBe('QUEUE_RETRY')
      const other = (await enqueue(baseItem({ id: 'x', userId: 'someone-else' })).catch((e) => e)) as OfflineQueueError
      expect(other.reason).toBe('NOT_SIGNED_IN_AS_OWNER')
      expect(await transientFailure()).toBe('QUEUE_STUCK')
    })

    it('noteSaveSucceeded (an online send that went through) resets the count: the next transient failure is QUEUE_RETRY again', async () => {
      expect(await transientFailure()).toBe('QUEUE_RETRY')
      noteSaveSucceeded()
      expect(await transientFailure()).toBe('QUEUE_RETRY')
      expect(await transientFailure()).toBe('QUEUE_STUCK')
    })

    describe('the count expires (a fresh one-off failure much later is not "the same fault again")', () => {
      afterEach(() => { vi.useRealTimers() })

      it('a transient failure after the window starts a fresh streak: QUEUE_RETRY', async () => {
        vi.useFakeTimers({ toFake: ['Date'] })
        expect(await transientFailure()).toBe('QUEUE_RETRY')
        vi.setSystemTime(Date.now() + RETRY_STREAK_WINDOW_MS + 1)
        expect(await transientFailure()).toBe('QUEUE_RETRY')
        expect(await transientFailure()).toBe('QUEUE_STUCK')
      })

      it('a transient failure within the window is still QUEUE_STUCK', async () => {
        vi.useFakeTimers({ toFake: ['Date'] })
        expect(await transientFailure()).toBe('QUEUE_RETRY')
        vi.setSystemTime(Date.now() + RETRY_STREAK_WINDOW_MS - 1)
        expect(await transientFailure()).toBe('QUEUE_STUCK')
      })

      it('the window runs from the LAST transient failure, so a fault that keeps coming back stays STUCK', async () => {
        vi.useFakeTimers({ toFake: ['Date'] })
        expect(await transientFailure()).toBe('QUEUE_RETRY')
        vi.setSystemTime(Date.now() + RETRY_STREAK_WINDOW_MS - 1)
        expect(await transientFailure()).toBe('QUEUE_STUCK')
        vi.setSystemTime(Date.now() + RETRY_STREAK_WINDOW_MS - 1)
        expect(await transientFailure()).toBe('QUEUE_STUCK')
      })
    })

    it('a NOT_SIGNED_IN_AS_OWNER first does not count toward the streak', async () => {
      const other = (await enqueue(baseItem({ id: 'x', userId: 'someone-else' })).catch((e) => e)) as OfflineQueueError
      expect(other.reason).toBe('NOT_SIGNED_IN_AS_OWNER')
      expect(await transientFailure()).toBe('QUEUE_RETRY')
    })
  })

  it('a transaction that cannot start for want of quota is QUEUE_FULL', async () => {
    vi.spyOn(IDBDatabase.prototype, 'transaction').mockImplementationOnce(() => { throw new DOMException('x', 'QuotaExceededError') })
    expect(await reasonOf()).toBe('QUEUE_FULL')
    expect(await listQueue()).toEqual([])
  })

  it('a write whose transaction aborts is QUEUE_FULL', async () => {
    vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementationOnce(function (this: IDBObjectStore) {
      this.transaction.abort()
      return {} as IDBRequest
    })
    expect(await reasonOf()).toBe('QUEUE_FULL')
    expect(await listQueue()).toEqual([])
  })
})
