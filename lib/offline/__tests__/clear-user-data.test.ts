/**
 * @vitest-environment jsdom
 */
import 'fake-indexeddb/auto'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { _resetOfflineDBForTests, idbClear, idbGet, idbGetAll, idbPut, openOfflineDB } from '@/lib/offline/idb'
import { registerOfflineResource, runOrderedSeed } from '@/lib/offline/ordered-seed'
import { SHELL_CACHE_NAME } from '@/lib/offline/cold-open-forms'
import type { LocalSession } from '@/lib/offline/local-session'

const state = vi.hoisted(() => ({ session: { kind: 'user', id: 'A' } as LocalSession }))
vi.mock('@/lib/offline/local-session', () => ({ localSessionUser: () => state.session }))

const filing = vi.hoisted(() => ({ reset: vi.fn() }))
vi.mock('@/components/reports/ai-grammar/filing-fetch', () => ({ resetFilingKindsCache: filing.reset }))

import { beforeSignOut, clearOfflineUserData, CLEAR_TIMEOUT_MS } from '@/lib/offline/clear-user-data'
import { isSignedOutLatched, resetSignedOutLatchForTests, subscribeNotices } from '@/lib/offline/notices'

const metaKeys = async () => (await idbGetAll<{ key: string }>('meta')).map((r) => r.key).sort()

async function seedEverything() {
  registerOfflineResource('thing')
  await idbPut('meta', { key: 'identity', value: { userId: 'A' }, etag: 'e1' })
  await idbPut('meta', { key: 'identitySyncedAt', value: 1 })
  await idbPut('meta', { key: 'seed:identity', value: { nextSeq: 3, appliedSeq: 2, revision: 1 } })
  await idbPut('meta', { key: 'thing', value: { userId: 'A' } })
  await idbPut('meta', { key: 'seed:thing', value: { nextSeq: 2, appliedSeq: 1, revision: 0 } })
  await idbPut('meta', { key: 'seed:unregistered', value: { nextSeq: 2, appliedSeq: 1, revision: 0 } })
  await idbPut('meta', { key: 'employeesOwner', value: 'A' })
  await idbPut('meta', { key: 'employeesSyncedAt', value: 5 })
  await idbPut('meta', { key: 'detachmentsSyncedAt', value: 7 })
  await idbPut('employees', { id: 'e1', full_name: 'Synthetic Guard' })
  await idbPut('detachments', { id: 'd1', name: 'Site 1' })
  await idbPut('queue', { id: 'q1', userId: 'A', status: 'pending' })
  window.localStorage.setItem('ew:draft:v1:uir:A', '{"x":1}')
}

const cacheDelete = vi.fn(async (_name: string) => true)

beforeEach(async () => {
  state.session = { kind: 'user', id: 'A' }
  filing.reset.mockReset()
  cacheDelete.mockReset()
  cacheDelete.mockResolvedValue(true)
  vi.stubGlobal('caches', { delete: cacheDelete })
  window.localStorage.clear()
  _resetOfflineDBForTests()
  await openOfflineDB()
  for (const s of ['meta', 'employees', 'detachments', 'queue'] as const) await idbClear(s)
})
afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
  resetSignedOutLatchForTests()
})

describe('clearOfflineUserData', () => {
  it('identity, shells, resource records and the roster are gone; queue items, drafts and shared detachments untouched', async () => {
    await seedEverything()
    await clearOfflineUserData()
    expect(await metaKeys()).toEqual(['detachmentsSyncedAt', 'seed:identity', 'seed:thing', 'seed:unregistered']) // the cursors stay, moved forward (next test)
    expect(await idbGetAll('employees')).toEqual([])
    expect(cacheDelete).toHaveBeenCalledWith(SHELL_CACHE_NAME)
    expect(SHELL_CACHE_NAME).toBe('offline-form-shells-v2')
    expect((await idbGetAll('queue')).length).toBe(1)
    expect((await idbGetAll('detachments')).length).toBe(1)
    expect(window.localStorage.getItem('ew:draft:v1:uir:A')).toBe('{"x":1}')
  })

  // #309. The cursor holds no user data: it is the refresh counter. Deleting it reset appliedSeq to 0, so a request started before the clear could commit after it.
  it('every seed:* cursor, registered or not, is moved past every seq issued so far (not deleted)', async () => {
    await seedEverything()
    await clearOfflineUserData()
    const cursors = await idbGetAll<{ key: string; value: { nextSeq: number; appliedSeq: number; revision: number } }>('meta')
    expect(cursors.filter((r) => r.key.startsWith('seed:'))).toEqual([
      { key: 'seed:identity', value: { nextSeq: 4, appliedSeq: 3, revision: 2 } },
      { key: 'seed:thing', value: { nextSeq: 3, appliedSeq: 2, revision: 1 } },
      { key: 'seed:unregistered', value: { nextSeq: 3, appliedSeq: 2, revision: 1 } },
    ])
  })

  // #309. Catches: sign-out, then an answer to a refresh started BEFORE it (seq 7) committing the old identity afterwards, and
  // the new account's own refreshes (seq 1, 2, ...) being refused as stale until they pass 7.
  it('an answer to a refresh started before the clear is refused; one started after it is applied', async () => {
    registerOfflineResource('thing')
    await idbPut('meta', { key: 'seed:thing', value: { nextSeq: 7, appliedSeq: 6, revision: 0 } })
    let release!: (v: { status: 200; payload: { userId: string; label: string }; etag: string }) => void
    const before = runOrderedSeed<{ userId: string; label: string }>('thing', { fetch: () => new Promise((r) => { release = r }) }) // takes seq 7
    await vi.waitFor(async () => expect((await idbGet<{ value: { nextSeq: number } }>('meta', 'seed:thing'))?.value.nextSeq).toBe(8))
    await clearOfflineUserData()
    release({ status: 200, payload: { userId: 'A', label: 'old identity' }, etag: 'e1' })
    expect(await before).not.toBe('applied')
    expect(await idbGet('meta', 'thing')).toBeUndefined()
    const after = await runOrderedSeed<{ userId: string; label: string }>('thing', { fetch: async () => ({ status: 200 as const, payload: { userId: 'A', label: 'fresh' }, etag: 'e2' }) })
    expect(after).toBe('applied')
    expect((await idbGet<{ value: { label: string } }>('meta', 'thing'))?.value.label).toBe('fresh')
  })

  it('resolves when every IndexedDB delete rejects and the cache delete throws (AT13)', async () => {
    await seedEverything()
    cacheDelete.mockRejectedValue(new Error('boom'))
    vi.spyOn(IDBObjectStore.prototype, 'clear').mockImplementation(() => { throw new Error('boom') })
    vi.spyOn(IDBObjectStore.prototype, 'delete').mockImplementation(() => { throw new Error('boom') })
    await expect(clearOfflineUserData()).resolves.toBeUndefined()
    vi.restoreAllMocks()
    expect((await idbGetAll('queue')).length).toBe(1)
  })

  it('retries once: a first failing cache delete is tried again', async () => {
    cacheDelete.mockRejectedValueOnce(new Error('first')).mockResolvedValue(true)
    await clearOfflineUserData()
    expect(cacheDelete).toHaveBeenCalledTimes(2)
  })

  it('resolves after the 500 ms cap when the work never settles (AT3)', async () => {
    vi.useFakeTimers()
    cacheDelete.mockReturnValue(new Promise(() => {}))
    let settled = false
    const p = clearOfflineUserData().then(() => { settled = true })
    await vi.advanceTimersByTimeAsync(CLEAR_TIMEOUT_MS - 1)
    expect(settled).toBe(false)
    await vi.advanceTimersByTimeAsync(2)
    await p
    expect(settled).toBe(true)
  })

  it('works with no CacheStorage at all', async () => {
    vi.stubGlobal('caches', undefined)
    await expect(clearOfflineUserData()).resolves.toBeUndefined()
  })

  // catches: a saved guide outliving sign-out because the /login document never imported the guide store that would register it
  it('the guide copy and its check stamp go even when only clear-user-data is imported; the queue stays', async () => {
    await idbPut('meta', { key: 'guide', value: { userId: 'A' }, etag: 'g1', seq: 4 })
    await idbPut('meta', { key: 'guide:checked', value: { userId: 'A', etag: 'g1', checkedAt: 1 } })
    await idbPut('queue', { id: 'q1', userId: 'A', status: 'pending' })
    vi.resetModules()
    const fresh = await import('@/lib/offline/clear-user-data')
    await fresh.clearOfflineUserData()
    expect(await metaKeys()).toEqual([])
    expect((await idbGetAll('queue')).length).toBe(1)
  })
})

describe('beforeSignOut', () => {
  it('latches the signed-in user, sends signing-out for them, drops the AI wording cache, then clears', async () => {
    await seedEverything()
    const heard: unknown[] = []
    const off = subscribeNotices(['signing-out'], (n) => heard.push(n))
    const order: string[] = []
    cacheDelete.mockImplementation(async () => { order.push(`cache(latched=${isSignedOutLatched({ kind: 'user', id: 'A' })},notice=${heard.length})`); return true })
    const attemptId = await beforeSignOut()
    off()
    expect(attemptId).toEqual(expect.any(String))
    expect(heard).toEqual([{ kind: 'signing-out', userId: 'A', attemptId }])
    expect(order[0]).toBe('cache(latched=true,notice=1)')
    expect(filing.reset).toHaveBeenCalledTimes(1)
    expect(await metaKeys()).toEqual(['detachmentsSyncedAt', 'seed:identity', 'seed:thing', 'seed:unregistered'])
  })

  it('with no readable user it still clears, but sends no notice and latches nobody', async () => {
    state.session = { kind: 'unknown' }
    await seedEverything()
    const heard: unknown[] = []
    const off = subscribeNotices(['signing-out'], (n) => heard.push(n))
    await expect(beforeSignOut()).resolves.toBeNull()
    off()
    expect(heard).toEqual([])
    expect(isSignedOutLatched({ kind: 'user', id: 'A' })).toBe(false)
    expect(await metaKeys()).toEqual(['detachmentsSyncedAt', 'seed:identity', 'seed:thing', 'seed:unregistered'])
    expect((await idbGet('meta', 'identity'))).toBeUndefined()
  })

  it('resolves even when the clear never settles', async () => {
    vi.useFakeTimers()
    cacheDelete.mockReturnValue(new Promise(() => {}))
    let done = false
    const p = beforeSignOut().then(() => { done = true })
    await vi.advanceTimersByTimeAsync(CLEAR_TIMEOUT_MS + 10)
    await p
    expect(done).toBe(true)
  })
})
