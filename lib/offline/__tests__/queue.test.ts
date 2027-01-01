/**
 * @vitest-environment jsdom
 */
import 'fake-indexeddb/auto'
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import {
  QUEUE_VERSION, enqueue, listQueue, countPending, claimSending, completeSend,
  dequeue, clearFailed, subscribeQueueChange, STALE_MS, isWaiting,
  SENDING_LEASE_MS, isSendingLeaseExpired, sendingSince, nextLeaseExpiry,
  OfflineQueueError, _resetQueueRetryStreakForTests, noteSaveSucceeded, RETRY_STREAK_WINDOW_MS, type QueueItem,
  confirmQueuedEnd, retryFailed,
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

// #761 / #789: a Start that was sent leaves the queue, so the End has to note which Start it follows at the moment it is saved.
describe('enqueue notes the Start queued before an End', () => {
  beforeEach(async () => {
    mockLocalUser('u1')
    _resetOfflineDBForTests()
    await idbClear('queue')
  })
  const clearQueue = () => idbClear('queue')
  let n = 0
  async function save(formId: string, type: string, over: Partial<NewItem> = {}) {
    const id = `q${++n}`
    const field = formId === 'sa-soundoff' ? 'entry_type' : 'type'
    await enqueue(baseItem({ id, formId, clientSubmissionId: `cs-${id}`, payload: [[field, type]], ...over }))
    await new Promise((r) => setTimeout(r, 2)) // a later savedAt for the next row
    return { id, cs: `cs-${id}` }
  }
  const noted = async (id: string) =>
    ((await listQueue()).find((r) => r.id === id)!.payload as Array<[string, string]>).find(([k]) => k === 'queued_start_submission')?.[1]

  // Catches: a genuine queued Start + End pair arriving with nothing to tell them apart from an unrelated Start, so the End is refused.
  it.each(['guard-soundoff', 'sa-soundoff'])('%s: the End carries the Start\'s submission id, also when that Start was refused', async (form) => {
    const start = await save(form, 'start')
    expect(await noted((await save(form, 'end')).id)).toBe(start.cs)
    await clearQueue()
    const stopped = await save(form, 'start')
    await setRowFailed(stopped.id, 'stopped')
    expect(await noted((await save(form, 'end')).id)).toBe(stopped.cs)
  })

  // Catches: an End claiming an older Start that is not the one it follows, or sent like an older app's, which skips the proof rule.
  it('notes an empty id when the newest row of the same account and family is not a Start', async () => {
    expect(await noted((await save('guard-soundoff', 'end')).id)).toBe('') // nothing queued
    await clearQueue()
    await save('guard-soundoff', 'start')
    await save('guard-soundoff', 'end')
    expect(await noted((await save('guard-soundoff', 'end')).id)).toBe('') // newest is an End
    await clearQueue()
    await save('sa-soundoff', 'start') // the other family
    mockLocalUser('u2')
    await save('guard-soundoff', 'start', { userId: 'u2' }) // another account on this phone
    mockLocalUser('u1')
    expect(await noted((await save('guard-soundoff', 'end')).id)).toBe('')
  })

  // Catches: a failed queue read passed off as "no queued Start", so a genuine Start + End pair loses its End; or the save blocked.
  it('saves the End without the field when the queue cannot be read', async () => {
    await save('guard-soundoff', 'start')
    vi.spyOn(IDBObjectStore.prototype, 'getAll').mockImplementationOnce(() => { throw new DOMException('x', 'UnknownError') })
    const end = await save('guard-soundoff', 'end')
    vi.restoreAllMocks()
    expect(await noted(end.id)).toBeUndefined()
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

describe('confirmQueuedEnd — "Yes, file it"', () => {
  const question = { id: 'st-1', submitted_at: '2026-10-01T00:00:00Z' }
  beforeEach(async () => {
    mockLocalUser('u1')
    _resetOfflineDBForTests()
    await idbClear('queue')
  })
  const row = async () => (await listQueue())[0]
  async function asked() {
    await enqueue(baseItem({ id: 'e', formId: 'sa-soundoff', payload: [['entry_type', 'end'], ['expected_start_id', 'old']] }))
    const claim = await claimSending('e', Date.now())
    await completeSend('e', (claim as { token: string }).token, () => true, { kind: 'fail', error: 'which duty?', confirmStart: question })
  }

  // Catches: "Yes" that does not name the Start (the server asks again for ever) or leaves the row failed (never sent).
  it('names the Start in the payload and makes the row pending, once', async () => {
    await asked()
    expect(await confirmQueuedEnd('e', 'st-1')).toBe('applied')
    expect(await row()).toMatchObject({ status: 'pending', lastAttemptAt: 0, payload: [['entry_type', 'end'], ['queued_start_submission', ''], ['expected_start_id', 'st-1']] })
    expect((await row()).confirmStart).toBeUndefined()
    expect(await confirmQueuedEnd('e', 'st-1')).toBe('lost') // another tab's stale button: the row is no longer failed
  })

  // Catches: one account answering for another's End, or a stale button answering a question the row no longer asks.
  it('writes nothing for another account, or for another question', async () => {
    await asked()
    const before = await row()
    expect(await confirmQueuedEnd('e', 'st-other')).toBe('lost')
    mockLocalUser('u2')
    expect(await confirmQueuedEnd('e', 'st-1')).toBe('lost')
    expect(await row()).toEqual(before)
  })

  // Catches: "Yes" or Retry after 14 days leaving the row on "Retrying…" for ever: never claimed, and Retry answers lost.
  it('keeps a row past the send limit failed as too old, with no question, on "Yes" and on Retry', async () => {
    await asked()
    await idbPut('queue', { ...(await row()), savedAt: Date.now() - STALE_MS - 1000 })
    const tooOld = { status: 'failed', lastError: 'Too old to send — please re-file.' }
    expect(await confirmQueuedEnd('e', 'st-1')).toBe('applied')
    expect(await row()).toMatchObject(tooOld)
    expect((await row()).confirmStart).toBeUndefined()
    expect(await retryFailed('e')).toBe('applied')
    expect(await row()).toMatchObject(tooOld)
  })

  // Catches: an old question staying on a row that was sent again, so "Yes" names a Start the server did not just ask about.
  it('drops the question on a retry', async () => {
    await asked()
    expect(await retryFailed('e')).toBe('applied')
    expect((await row()).confirmStart).toBeUndefined()
  })
})
