/**
 * @vitest-environment jsdom
 */
import 'fake-indexeddb/auto'
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'

vi.mock('@/lib/offline/local-session', async () => (await import('./helpers/local-user')).localSessionModule())
vi.mock('@/lib/offline/queued-toast', () => ({ showQueuedToast: vi.fn(), showSentToast: vi.fn() }))

import { mockLocalUser } from './helpers/local-user'
import { submitWithOfflineFallback } from '@/lib/offline/submit-with-offline-fallback'
import { listQueue, enqueue, OfflineQueueError, _resetQueueRetryStreakForTests } from '@/lib/offline/queue'
import { idbClear, _resetOfflineDBForTests, openOfflineDB } from '@/lib/offline/idb'
import { showQueuedToast } from '@/lib/offline/queued-toast'
import { SignedOutError } from '@/lib/offline/signed-out-error'
import { SIGNED_OUT_BODY, SIGNED_OUT_DIGEST } from '@/lib/auth/signed-out'
import { clearDraftsByPrefix, DRAFT_PREFIX, draftKey, readDraft, writeDraft } from '@/lib/forms/draft-storage'

function setOnLine(v: boolean) {
  Object.defineProperty(navigator, 'onLine', { configurable: true, value: v })
}

function buildItem() {
  return {
    formId: 'guard-uir', userId: 'u1', kind: 'formdata' as const,
    payload: [['a', 'b']] as Array<[string, string]>,
    doneUrls: [], pendingPhotos: [], label: 'UIR',
  }
}

describe('submitWithOfflineFallback', () => {
  beforeEach(async () => {
    mockLocalUser('u1')
    _resetOfflineDBForTests(); await openOfflineDB(); await idbClear('queue')
    setOnLine(true); vi.clearAllMocks()
    clearDraftsByPrefix(DRAFT_PREFIX) // also forgets what "this page" wrote in the test before
    _resetQueueRetryStreakForTests()
  })

  // #776: without the copy on the row, sending a report cannot tell its own draft from a newer half-typed one.
  it('offline: the queued row keeps a copy of the form\'s draft and its sub-keys', async () => {
    window.localStorage.clear(); setOnLine(false)
    const main = draftKey('guard-uir', 'u1')
    writeDraft(main, { who_text: 'x' }, Date.now())
    writeDraft(`${main}:photos`, { urls: ['p'] }, Date.now())
    writeDraft(draftKey('guard-uir', 'u2'), { who_text: 'not mine' }, Date.now())
    // Restored after a reload and never written again (photo and native drafts): the read is all this page has of it.
    window.localStorage.setItem(`${main}:videos`, JSON.stringify({ v: 1, savedAt: Date.now(), data: { urls: ['v'] } }))
    readDraft(`${main}:videos`)
    await submitWithOfflineFallback({
      formId: 'guard-uir', userId: 'u1', clientSubmissionId: 'cs-1', online: vi.fn(), buildQueueItem: buildItem,
      hasPendingUpload: false, hasUploadError: false,
    })
    expect((await listQueue())[0].draftCopy).toEqual({
      [main]: '{"who_text":"x"}', [`${main}:photos`]: '{"urls":["p"]}', [`${main}:videos`]: '{"urls":["v"]}',
    })
  })

  // #776 / h11: blocked storage must cost the copy, never the report. The row still carries an (empty) copy: a row without one
  // is read as the older app's and clears the whole draft family when sent.
  it('offline: a draft that cannot be read still queues the report, with an empty copy', async () => {
    setOnLine(false)
    const spy = vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => { throw new DOMException('denied', 'SecurityError') })
    try {
      const r = await submitWithOfflineFallback({
        formId: 'guard-uir', userId: 'u1', clientSubmissionId: 'cs-1', online: vi.fn(), buildQueueItem: buildItem,
        hasPendingUpload: false, hasUploadError: false,
      })
      expect(r).toEqual({ queued: true })
    } finally { spy.mockRestore() }
    const [row] = await listQueue()
    expect(row.payload).toEqual([['a', 'b']])
    expect(row.draftCopy).toEqual({})
  })

  it('online: runs the online submit and does not queue', async () => {
    const online = vi.fn().mockResolvedValue(undefined)
    const r = await submitWithOfflineFallback({
      formId: 'guard-uir', userId: 'u1', clientSubmissionId: 'cs-1', online, buildQueueItem: buildItem,
      hasPendingUpload: false, hasUploadError: false,
    })
    expect(r).toEqual({ queued: false })
    expect(online).toHaveBeenCalledOnce()
    expect(await listQueue()).toEqual([])
  })

  it('online + NEXT_REDIRECT: rethrows so Next can navigate', async () => {
    const online = vi.fn().mockRejectedValue({ digest: 'NEXT_REDIRECT;replace;/x;307;' })
    await expect(submitWithOfflineFallback({
      formId: 'guard-uir', userId: 'u1', clientSubmissionId: 'cs-1', online, buildQueueItem: buildItem,
      hasPendingUpload: false, hasUploadError: false,
    })).rejects.toMatchObject({ digest: expect.stringContaining('NEXT_REDIRECT') })
    expect(await listQueue()).toEqual([])
  })

  // #2034: an action with no user calls redirect('/login') BEFORE it writes anything, so that redirect is not a save.
  it('online + redirect to /login: throws SignedOutError (not the redirect), nothing queued', async () => {
    const online = vi.fn().mockRejectedValue({ digest: 'NEXT_REDIRECT;replace;/login;307;' })
    const err = await submitWithOfflineFallback({
      formId: 'guard-uir', userId: 'u1', clientSubmissionId: 'cs-1', online, buildQueueItem: buildItem,
      hasPendingUpload: false, hasUploadError: false,
    }).catch((e) => e)
    expect(err).toBeInstanceOf(SignedOutError)
    expect(err.digest).toBeUndefined()
    expect(await listQueue()).toEqual([])
    expect(showQueuedToast).not.toHaveBeenCalled()
  })

  it('online + the action\'s signed-out Error (digest path): SignedOutError, nothing queued', async () => {
    const online = vi.fn().mockRejectedValue(Object.assign(new Error('redacted'), { digest: SIGNED_OUT_DIGEST }))
    const err = await submitWithOfflineFallback({
      formId: 'guard-uir', userId: 'u1', clientSubmissionId: 'cs-1', online, buildQueueItem: buildItem,
      hasPendingUpload: false, hasUploadError: false,
    }).catch((e) => e)
    expect(err).toBeInstanceOf(SignedOutError)
    expect(await listQueue()).toEqual([])
    expect(showQueuedToast).not.toHaveBeenCalled()
  })

  it('online + the middleware\'s 401 text/plain (Error carrying the body): SignedOutError, nothing queued', async () => {
    const online = vi.fn().mockRejectedValue(new Error(SIGNED_OUT_BODY))
    await expect(submitWithOfflineFallback({
      formId: 'guard-uir', userId: 'u1', clientSubmissionId: 'cs-1', online, buildQueueItem: buildItem,
      hasPendingUpload: false, hasUploadError: false,
    })).rejects.toBeInstanceOf(SignedOutError)
    expect(await listQueue()).toEqual([])
  })

  it('online + redirect to /login?next=…: also SignedOutError', async () => {
    const online = vi.fn().mockRejectedValue({ digest: 'NEXT_REDIRECT;push;/login?next=%2Fdashboard;307;' })
    await expect(submitWithOfflineFallback({
      formId: 'guard-uir', userId: 'u1', clientSubmissionId: 'cs-1', online, buildQueueItem: buildItem,
      hasPendingUpload: false, hasUploadError: false,
    })).rejects.toBeInstanceOf(SignedOutError)
  })

  it('online + network TypeError mid-flight: enqueues with the threaded clientSubmissionId', async () => {
    const online = vi.fn().mockRejectedValue(new TypeError('Failed to fetch'))
    const r = await submitWithOfflineFallback({
      formId: 'guard-uir', userId: 'u1', clientSubmissionId: 'cs-1', online, buildQueueItem: buildItem,
      hasPendingUpload: false, hasUploadError: false,
    })
    expect(r.queued).toBe(true)
    const rows = await listQueue()
    expect(rows.length).toBe(1)
    expect(rows[0]).toMatchObject({ formId: 'guard-uir', userId: 'u1', status: 'pending' })
    expect(rows[0].clientSubmissionId).toBe('cs-1')   // threaded, not freshly minted
    expect(showQueuedToast).toHaveBeenCalled()
  })

  it('online + non-network throw: rethrows, does not queue', async () => {
    const online = vi.fn().mockRejectedValue(new Error('validation failed'))
    await expect(submitWithOfflineFallback({
      formId: 'guard-uir', userId: 'u1', clientSubmissionId: 'cs-1', online, buildQueueItem: buildItem,
      hasPendingUpload: false, hasUploadError: false,
    })).rejects.toThrow('validation failed')
    expect(await listQueue()).toEqual([])
  })

  it('offline: skips the network, enqueues, returns queued', async () => {
    setOnLine(false)
    const online = vi.fn()
    const r = await submitWithOfflineFallback({
      formId: 'guard-uir', userId: 'u1', clientSubmissionId: 'cs-1', online, buildQueueItem: buildItem,
      hasPendingUpload: false, hasUploadError: false,
    })
    expect(r.queued).toBe(true)
    expect(online).not.toHaveBeenCalled()
    expect((await listQueue()).length).toBe(1)
  })

  it('online + pending upload: blocks (does not submit or queue)', async () => {
    const online = vi.fn()
    const r = await submitWithOfflineFallback({
      formId: 'guard-uir', userId: 'u1', clientSubmissionId: 'cs-1', online, buildQueueItem: buildItem,
      hasPendingUpload: true, hasUploadError: false,
    })
    expect(r).toEqual({ queued: false, blocked: true })
    expect(online).not.toHaveBeenCalled()
  })

  // #776: a Submit that is refused sends nothing, so it has even less claim on the slot another tab has written since.
  it('online + pending upload: the block leaves another tab\'s draft alone', async () => {
    const main = draftKey('guard-uir', 'u1')
    writeDraft(main, { who_text: 'this tab' }, Date.now())
    window.localStorage.setItem(main, JSON.stringify({ v: 1, savedAt: Date.now(), data: { who_text: 'other tab' } }))
    const r = await submitWithOfflineFallback({
      formId: 'guard-uir', userId: 'u1', clientSubmissionId: 'cs-1', online: vi.fn(), buildQueueItem: buildItem,
      flushDraft: (atSubmit?: boolean) => { writeDraft(main, { who_text: 'this tab, last word' }, Date.now(), atSubmit) },
      hasPendingUpload: true, hasUploadError: false,
    })
    expect(r).toEqual({ queued: false, blocked: true })
    expect(window.localStorage.getItem(main)).toContain('other tab')
  })

  // #776: the fields stay editable after Submit, and another tab may save to the shared slot meanwhile. The flushes around
  // storing the report keep this tab's edit only while the slot is still this page's.
  it.each([
    ['another tab saves while the report is being stored', false, true, 'other tab'],
    ['another tab saves while the dropped send is pending', true, true, 'other tab'],
    ['no other tab saves', false, false, 'typed since'],
  ])('an edit waiting after Submit, %s', async (_label, onLine, otherTab, kept) => {
    setOnLine(onLine)
    const main = draftKey('guard-uir', 'u1')
    let waiting: string | null = 'at submit'
    const flushDraft = (atSubmit?: boolean) => {
      if (waiting !== null) writeDraft(main, { who_text: waiting }, Date.now(), atSubmit)
      waiting = null
    }
    const meanwhile = () => {
      waiting = 'typed since'
      if (otherTab) window.localStorage.setItem(main, JSON.stringify({ v: 1, savedAt: Date.now(), data: { who_text: 'other tab' } }))
    }
    const queued = submitWithOfflineFallback({
      formId: 'guard-uir', userId: 'u1', clientSubmissionId: 'cs-1', buildQueueItem: buildItem, flushDraft,
      online: async () => { meanwhile(); throw new TypeError('Failed to fetch') },
      hasPendingUpload: false, hasUploadError: false,
    })
    if (!onLine) meanwhile()
    expect(await queued).toEqual({ queued: true })
    expect(window.localStorage.getItem(main)).toContain(kept)
  })

  it('offline ignores hasUploadError (an offline photo "errors" — stash its blob anyway)', async () => {
    setOnLine(false)
    const online = vi.fn()
    const r = await submitWithOfflineFallback({
      formId: 'guard-uir', userId: 'u1', clientSubmissionId: 'cs-1', online, buildQueueItem: buildItem,
      hasPendingUpload: false, hasUploadError: true,
    })
    expect(r.queued).toBe(true)
    expect((await listQueue()).length).toBe(1)
  })

  // #2022 review R1-F1: the retry streak means "the same fault again". An online send that went through proves the phone
  // is working, so it must not leave a stale count that turns a later one-off failure's FIRST tap into QUEUE_STUCK.
  describe('an online send that CONFIRMS it saved resets the transient-failure streak', () => {
    afterEach(() => { vi.restoreAllMocks() })

    const item = () => ({ ...buildItem(), id: 'a', clientSubmissionId: 'cs-1' })
    // One transient enqueue failure: a connection that was live dies and its one reopen fails.
    const transientEnqueue = async () => {
      const db = await openOfflineDB()
      db!.close()
      vi.spyOn(indexedDB, 'open').mockImplementationOnce(() => { throw new DOMException('x', 'UnknownError') })
      return ((await enqueue(item()).catch((e) => e)) as OfflineQueueError).reason
    }
    const submit = (online: () => Promise<void | { saved: true }>) => submitWithOfflineFallback({
      formId: 'guard-uir', userId: 'u1', clientSubmissionId: 'cs-1', online, buildQueueItem: buildItem,
      hasPendingUpload: false, hasUploadError: false,
    })

    it('online callback returns { saved: true }: the next transient failure is QUEUE_RETRY, not STUCK', async () => {
      expect(await transientEnqueue()).toBe('QUEUE_RETRY')
      await submit(vi.fn().mockResolvedValue({ saved: true }))
      expect(await transientEnqueue()).toBe('QUEUE_RETRY')
    })

    it('online success (NEXT_REDIRECT): the next transient failure is QUEUE_RETRY, not STUCK', async () => {
      expect(await transientEnqueue()).toBe('QUEUE_RETRY')
      await expect(submit(vi.fn().mockRejectedValue({ digest: 'NEXT_REDIRECT;replace;/x;307;' }))).rejects.toBeDefined()
      expect(await transientEnqueue()).toBe('QUEUE_RETRY')
    })

    // Most callers show a validation / rate-limit / duplicate error and RETURN normally: nothing was saved.
    // #2034: a redirect to /login saved nothing, so it must not look like a working phone.
    it('online redirect to /login (signed out): does NOT reset the streak', async () => {
      expect(await transientEnqueue()).toBe('QUEUE_RETRY')
      await expect(submit(vi.fn().mockRejectedValue({ digest: 'NEXT_REDIRECT;replace;/login;307;' }))).rejects.toBeInstanceOf(SignedOutError)
      expect(await transientEnqueue()).toBe('QUEUE_STUCK')
    })

    it('online callback resolves normally with no signal (validation error shown, nothing saved): does NOT reset', async () => {
      expect(await transientEnqueue()).toBe('QUEUE_RETRY')
      await expect(submit(vi.fn().mockResolvedValue(undefined))).resolves.toEqual({ queued: false })
      expect(await transientEnqueue()).toBe('QUEUE_STUCK')
    })

    it('online callback throws a validation error: does NOT reset either', async () => {
      expect(await transientEnqueue()).toBe('QUEUE_RETRY')
      await expect(submit(vi.fn().mockRejectedValue(new Error('validation failed')))).rejects.toThrow('validation failed')
      expect(await transientEnqueue()).toBe('QUEUE_STUCK')
    })
  })
  // #2080: a photo whose error a retry will not fix (too large, wrong type, a rejection, a different account) must never ride
  // the queue: replay would reject it and fail the WHOLE report after the guard was told it was saved.
  it.each([['online', true], ['offline', false]])('%s + an unsendable photo: blocked, nothing queued, the online submit never runs', async (_label, onLine) => {
    setOnLine(onLine)
    const online = vi.fn().mockResolvedValue(undefined)
    const r = await submitWithOfflineFallback({
      formId: 'guard-uir', userId: 'u1', clientSubmissionId: 'cs-1', online, buildQueueItem: buildItem,
      hasPendingUpload: false, hasUploadError: true, hasUnsendablePhoto: true,
    })
    expect(r).toEqual({ queued: false, blocked: true })
    expect(online).not.toHaveBeenCalled()
    expect(await listQueue()).toEqual([])
    expect(showQueuedToast).not.toHaveBeenCalled()
  })

  it('offline + a transient photo error (hasUnsendablePhoto false): still queued', async () => {
    setOnLine(false)
    const r = await submitWithOfflineFallback({
      formId: 'guard-uir', userId: 'u1', clientSubmissionId: 'cs-1', online: vi.fn(), buildQueueItem: buildItem,
      hasPendingUpload: false, hasUploadError: true, hasUnsendablePhoto: false,
    })
    expect(r).toEqual({ queued: true })
    expect(await listQueue()).toHaveLength(1)
  })
})
