// A queued guard sound-off whose photo the server refuses as already used must end as a
// permanent failure carrying the message — never retried (it would be refused every time).
import 'fake-indexeddb/auto'
import { describe, it, expect, beforeEach, vi } from 'vitest'
import { runQueueOnce } from '@/lib/offline/run-queue'
import { enqueue, listQueue } from '@/lib/offline/queue'
import { registerQueueHandler, _clearHandlersForTests } from '@/lib/offline/queue-handlers'
import { makeSoundoffHandler } from '@/lib/offline/handlers/soundoff'
import { idbClear, _resetOfflineDBForTests, openOfflineDB } from '@/lib/offline/idb'

import { mockLocalUser } from './helpers/local-user'
vi.mock('@/lib/offline/local-session', async () => (await import('./helpers/local-user')).localSessionModule())

const REFUSAL = 'This photo was already used for an earlier sound-off — take a new photo.'
const upload = vi.fn(async () => ({ ok: true as const, url: 'https://x/p.jpg' }))

describe('guard-soundoff replay — reused photo refusal', () => {
  beforeEach(async () => {
    mockLocalUser('u1')
    _resetOfflineDBForTests(); await openOfflineDB(); await idbClear('queue'); _clearHandlersForTests()
  })

  it('is marked failed with the message and not replayed again', async () => {
    const submit = vi.fn(async () => ({ error: REFUSAL }))
    registerQueueHandler('guard-soundoff', makeSoundoffHandler(submit))
    await enqueue({
      id: 'a', formId: 'guard-soundoff', userId: 'u1', clientSubmissionId: 'cs1', kind: 'formdata',
      payload: [['type', 'start']], doneUrls: [{ field: 'photo_url', multiple: false, urls: ['https://x/p.jpg'] }],
      pendingPhotos: [], label: 'Guard sound-off',
    })
    await runQueueOnce({ upload })
    await runQueueOnce({ upload })
    expect(submit).toHaveBeenCalledTimes(1)
    expect(await listQueue()).toMatchObject([{ id: 'a', status: 'failed', lastError: REFUSAL }])
  })

  it('stays permanent when the refusal comes on the micro-shift re-file', async () => {
    let calls = 0
    const submit = vi.fn(async () => (++calls === 1
      ? { micro_shift: { id: 's', submitted_at: 'x', minutes: 0 } }
      : { error: REFUSAL }))
    const h = makeSoundoffHandler(submit)
    const res = await h({
      id: 'a', v: 1, formId: 'guard-soundoff', userId: 'u1', clientSubmissionId: 'cs1', kind: 'formdata',
      payload: [['type', 'end']], doneUrls: [{ field: 'photo_url', multiple: false, urls: ['https://x/p.jpg'] }],
      pendingPhotos: [], status: 'pending', attempts: 0, savedAt: 0, label: 'x',
    }, {})
    expect(res).toEqual({ ok: false, transient: false, error: REFUSAL })
  })
})
