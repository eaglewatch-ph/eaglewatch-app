/**
 * @vitest-environment jsdom
 */
import 'fake-indexeddb/auto'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { dequeueOwn, enqueue, listQueue, type QueueItem } from '@/lib/offline/queue'
import { idbClear, idbPut, _resetOfflineDBForTests, openOfflineDB } from '@/lib/offline/idb'
import { markSignedOutLatch, resetSignedOutLatchForTests } from '@/lib/offline/notices'
import { mockLocalUser } from './helpers/local-user'

vi.mock('@/lib/offline/local-session', async () => (await import('./helpers/local-user')).localSessionModule())

const stored = (id: string, userId: string): QueueItem => ({
  id, v: 1, formId: 'guard-uir', userId, clientSubmissionId: `cs-${id}`, kind: 'formdata',
  payload: [['a', 'b']], doneUrls: [], pendingPhotos: [], status: 'failed', attempts: 1,
  lastError: 'x', savedAt: 1, label: 'UIR — Theft',
})

beforeEach(async () => {
  resetSignedOutLatchForTests()
  mockLocalUser('A')
  _resetOfflineDBForTests()
  await openOfflineDB()
  await idbClear('queue')
})

describe('dequeueOwn', () => {
  it('deletes the admitted user\'s own item', async () => {
    await idbPut('queue', stored('mine', 'A'))
    expect(await dequeueOwn('mine')).toBe(true)
    expect(await listQueue()).toEqual([])
  })

  it('dequeueOwn of another account\'s item deletes nothing', async () => {
    await idbPut('queue', stored('theirs', 'A'))
    mockLocalUser('B')
    expect(await dequeueOwn('theirs')).toBe(false)
    expect((await listQueue()).map((r) => r.id)).toEqual(['theirs'])
  })

  it('deletes nothing when the cookie is unknown or signed out', async () => {
    await idbPut('queue', stored('x', 'A'))
    mockLocalUser({ kind: 'unknown' })
    expect(await dequeueOwn('x')).toBe(false)
    mockLocalUser({ kind: 'signed-out' })
    expect(await dequeueOwn('x')).toBe(false)
    expect(await listQueue()).toHaveLength(1)
  })

  it('deletes nothing while that user is signing out (latched)', async () => {
    await idbPut('queue', stored('x', 'A'))
    markSignedOutLatch('A', null, 'a1')
    expect(await dequeueOwn('x')).toBe(false)
    expect(await listQueue()).toHaveLength(1)
  })

  it('an unknown id is a quiet false', async () => {
    expect(await dequeueOwn('nope')).toBe(false)
    void enqueue
  })
})
