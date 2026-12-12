/**
 * @vitest-environment jsdom
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, renderHook } from '@testing-library/react'

type Res = { ok: true; url: string } | { ok: false; error: string; stalled?: true; sessionTimeout?: true; accountMismatch?: true; missingUserId?: true; network?: true }
const { uploadWithProgress, uploadPhotoDirect, addBreadcrumbLazy, reportUploadRecovery } = vi.hoisted(() => ({
  uploadWithProgress: vi.fn(), uploadPhotoDirect: vi.fn(), addBreadcrumbLazy: vi.fn(), reportUploadRecovery: vi.fn(),
}))

vi.mock('@/lib/storage/upload-photo-xhr', () => ({ uploadWithProgress, MISSING_USER_ID_MESSAGE: 'missing' }))
vi.mock('@/lib/monitoring/sentry-lazy', () => ({ addBreadcrumbLazy }))
vi.mock('@/lib/monitoring/report-upload-recovery', () => ({ reportUploadRecovery }))
vi.mock('@/lib/storage/upload-photo', () => ({ uploadPhotoDirect }))
vi.mock('@/lib/compress-image', () => ({ compressImage: vi.fn(async (f: File) => f) }))

import { AUTO_RETRY_SETTLE_MS, ITEM_WATCHDOG_MS, MAX_AUTO_RETRIES, TIMED_RETRY_DELAYS_MS, useEagerUploads } from '@/lib/storage/use-eager-uploads'

const file = new File([new Uint8Array(10)], 'p.jpg', { type: 'image/jpeg' })
const OK: Res = { ok: true, url: 'https://cdn/new.jpg' }
const SESSION: Res = { ok: false, error: 'session', sessionTimeout: true }
const STALLED: Res = { ok: false, error: 'stalled', stalled: true }
const NETWORK: Res = { ok: false, error: 'Could not upload — check your connection and try again.', network: true }

function setup() {
  return renderHook(() => useEagerUploads({ bucket: 'photos', folder: 'sp', userId: 'u1', skipCompression: true }))
}

function setOnline(v: boolean) {
  Object.defineProperty(navigator, 'onLine', { configurable: true, get: () => v })
}
function setVisibility(v: 'visible' | 'hidden') {
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => v })
}
const fireOnline = () => window.dispatchEvent(new Event('online'))
const fireVisibility = () => document.dispatchEvent(new Event('visibilitychange'))

// Add a file whose first upload resolves with `first`; returns once the tile shows its failure.
async function failedTile(first: Res) {
  uploadWithProgress.mockResolvedValueOnce(first)
  const hook = setup()
  await act(async () => { hook.result.current.addFiles([file]) })
  await act(async () => { await vi.advanceTimersByTimeAsync(0) })
  expect(hook.result.current.items[0].status).toBe('error')
  return hook
}
const settle = async () => { await act(async () => { await vi.advanceTimersByTimeAsync(AUTO_RETRY_SETTLE_MS) }) }

// An upload that stays in flight until the test resolves it; returns once the tile is 'uploading'.
async function inFlightTile() {
  let resolve!: (r: Res) => void
  uploadWithProgress.mockReturnValueOnce(new Promise<Res>((r) => { resolve = r }))
  const hook = setup()
  await act(async () => { hook.result.current.addFiles([file]) })
  await act(async () => { await vi.advanceTimersByTimeAsync(0) })
  expect(hook.result.current.items[0].status).toBe('uploading')
  return { ...hook, resolve }
}

beforeEach(() => {
  vi.useFakeTimers()
  uploadWithProgress.mockReset()
  uploadPhotoDirect.mockReset()
  addBreadcrumbLazy.mockReset()
  reportUploadRecovery.mockReset()
  URL.createObjectURL = vi.fn(() => 'blob:x')
  URL.revokeObjectURL = vi.fn()
  setOnline(true)
  setVisibility('visible')
})
afterEach(() => {
  cleanup()
  vi.useRealTimers()
})

describe('useEagerUploads auto-retry on reconnect', () => {
  it('session error + online: one retry after the settle delay, ends done, reports started + ok', async () => {
    const { result } = await failedTile(SESSION)
    expect(result.current.items[0].errorCode).toBe('session')
    uploadWithProgress.mockResolvedValueOnce(OK)
    await act(async () => { fireOnline() })
    await act(async () => { await vi.advanceTimersByTimeAsync(AUTO_RETRY_SETTLE_MS - 1) })
    expect(uploadWithProgress).toHaveBeenCalledTimes(1)
    await act(async () => { await vi.advanceTimersByTimeAsync(1) })
    await act(async () => { await vi.advanceTimersByTimeAsync(0) })
    expect(uploadWithProgress).toHaveBeenCalledTimes(2)
    expect(result.current.items[0]).toMatchObject({ status: 'done', url: 'https://cdn/new.jpg' })
    expect(reportUploadRecovery).toHaveBeenCalledWith('auto_retry_started', 'u1')
    expect(reportUploadRecovery).toHaveBeenCalledWith('auto_retry_ok', 'u1')
    expect(addBreadcrumbLazy).toHaveBeenCalledWith('upload.retry', 'auto:online')
    // The retry carries the same account guard as the Retry button.
    expect(uploadWithProgress.mock.calls[1][1]).toMatchObject({ expectedUserId: 'u1' })
  })

  it('stalled error + visible while online retries; breadcrumb is auto:visible', async () => {
    const { result } = await failedTile(STALLED)
    uploadWithProgress.mockResolvedValueOnce(OK)
    await act(async () => { fireVisibility() })
    await settle()
    expect(uploadWithProgress).toHaveBeenCalledTimes(2)
    expect(result.current.items[0].status).toBe('done')
    expect(addBreadcrumbLazy).toHaveBeenCalledWith('upload.retry', 'auto:visible')
  })

  it('does not retry when the page is hidden, or when visible but offline', async () => {
    await failedTile(STALLED)
    setVisibility('hidden')
    await act(async () => { fireVisibility() })
    await settle()
    expect(uploadWithProgress).toHaveBeenCalledTimes(1)
    setVisibility('visible')
    setOnline(false)
    await act(async () => { fireVisibility() })
    await settle()
    expect(uploadWithProgress).toHaveBeenCalledTimes(1)
    expect(reportUploadRecovery).not.toHaveBeenCalledWith('auto_retry_started')
  })

  it('does not retry if the phone went offline again during the settle delay', async () => {
    await failedTile(SESSION)
    await act(async () => { fireOnline() })
    setOnline(false)
    await settle()
    expect(uploadWithProgress).toHaveBeenCalledTimes(1)
  })

  it.each([
    ['account', { ok: false, error: 'acct', accountMismatch: true } as Res],
    ['signin', { ok: false, error: 'signin', missingUserId: true } as Res],
    ['http-status', { ok: false, error: 'Upload failed (500). Check your connection and try again.' } as Res],
    ['rejected', { ok: false, error: 'File is too large (5.0 MB, max 4 MB).' } as Res],
  ])('never auto-retries a %s failure', async (_n, res) => {
    const { result } = await failedTile(res)
    await act(async () => { fireOnline(); fireVisibility() })
    await settle()
    expect(uploadWithProgress).toHaveBeenCalledTimes(1)
    expect(result.current.items[0].status).toBe('error')
    expect(reportUploadRecovery).not.toHaveBeenCalledWith('auto_retry_started')
  })

  it('network error (connection lost) + online: one retry after the settle delay, ends done', async () => {
    const { result } = await failedTile(NETWORK)
    expect(result.current.items[0]).toMatchObject({ status: 'error', errorCode: 'network' })
    expect(result.current.items[0].autoRetryExhausted).toBeUndefined()
    uploadWithProgress.mockResolvedValueOnce(OK)
    await act(async () => { fireOnline() })
    await settle()
    await act(async () => { await vi.advanceTimersByTimeAsync(0) })
    expect(uploadWithProgress).toHaveBeenCalledTimes(2)
    expect(result.current.items[0]).toMatchObject({ status: 'done', url: 'https://cdn/new.jpg' })
    expect(reportUploadRecovery).toHaveBeenCalledWith('auto_retry_started', 'u1')
    expect(reportUploadRecovery).toHaveBeenCalledWith('auto_retry_ok', 'u1')
    expect(uploadWithProgress.mock.calls[1][1]).toMatchObject({ expectedUserId: 'u1' })
  })

  it('network errors respect the cap and then report exhausted; manual retry still works', async () => {
    const { result } = await failedTile(NETWORK)
    for (let i = 0; i < MAX_AUTO_RETRIES; i++) {
      uploadWithProgress.mockResolvedValueOnce(NETWORK)
      await act(async () => { fireOnline() })
      await settle()
      await act(async () => { await vi.advanceTimersByTimeAsync(0) })
      expect(result.current.items[0].autoRetryExhausted).toBe(i === MAX_AUTO_RETRIES - 1 ? true : undefined)
    }
    expect(uploadWithProgress).toHaveBeenCalledTimes(1 + MAX_AUTO_RETRIES)
    await act(async () => { fireOnline() })
    await settle()
    expect(uploadWithProgress).toHaveBeenCalledTimes(1 + MAX_AUTO_RETRIES)
    expect(result.current.items[0]).toMatchObject({ errorCode: 'network', autoRetryExhausted: true })
    uploadWithProgress.mockResolvedValueOnce(OK)
    await act(async () => { result.current.retry(result.current.items[0].id) })
    await act(async () => { await vi.advanceTimersByTimeAsync(0) })
    expect(result.current.items[0].status).toBe('done')
  })

  it('never auto-retries a cancelled upload', async () => {
    uploadWithProgress.mockResolvedValueOnce({ ok: false, error: 'Upload cancelled' })
    const { result } = setup()
    await act(async () => { result.current.addFiles([file]) })
    await act(async () => { await vi.advanceTimersByTimeAsync(0) })
    await act(async () => { fireOnline() })
    await settle()
    expect(uploadWithProgress).toHaveBeenCalledTimes(1)
  })

  it('online + visibilitychange together start exactly one retry', async () => {
    await failedTile(SESSION)
    uploadWithProgress.mockResolvedValueOnce(OK)
    await act(async () => { fireOnline(); fireVisibility() })
    await settle()
    await settle()
    expect(uploadWithProgress).toHaveBeenCalledTimes(2)
    expect(reportUploadRecovery.mock.calls.filter((c) => c[0] === 'auto_retry_started')).toHaveLength(1)
  })

  it('an item removed before the settle delay fires is not uploaded', async () => {
    const { result } = await failedTile(SESSION)
    await act(async () => { fireOnline() })
    await act(async () => { result.current.remove(result.current.items[0].id) })
    await settle()
    expect(uploadWithProgress).toHaveBeenCalledTimes(1)
  })

  it('an item reset before the settle delay fires is not uploaded', async () => {
    const { result } = await failedTile(SESSION)
    await act(async () => { fireOnline() })
    await act(async () => { result.current.reset() })
    await settle()
    expect(uploadWithProgress).toHaveBeenCalledTimes(1)
  })

  it('a manual retry before the delay fires is not doubled by the auto-retry', async () => {
    const { result } = await failedTile(SESSION)
    uploadWithProgress.mockResolvedValueOnce(OK)
    await act(async () => { fireOnline() })
    await act(async () => { result.current.retry(result.current.items[0].id) })
    await act(async () => { await vi.advanceTimersByTimeAsync(0) })
    await settle()
    expect(uploadWithProgress).toHaveBeenCalledTimes(2)
    expect(reportUploadRecovery).not.toHaveBeenCalledWith('auto_retry_ok')
  })

  it('caps automatic retries at MAX_AUTO_RETRIES; manual retry still works and is not capped', async () => {
    const { result } = await failedTile(SESSION)
    for (let i = 0; i < MAX_AUTO_RETRIES; i++) {
      uploadWithProgress.mockResolvedValueOnce(SESSION)
      await act(async () => { fireOnline() })
      await settle()
      await act(async () => { await vi.advanceTimersByTimeAsync(0) })
      expect(result.current.items[0].status).toBe('error')
    }
    expect(uploadWithProgress).toHaveBeenCalledTimes(1 + MAX_AUTO_RETRIES)
    await act(async () => { fireOnline() })
    await settle()
    await act(async () => { fireVisibility() })
    await settle()
    expect(uploadWithProgress).toHaveBeenCalledTimes(1 + MAX_AUTO_RETRIES)

    uploadWithProgress.mockResolvedValueOnce(OK)
    await act(async () => { result.current.retry(result.current.items[0].id) })
    await act(async () => { await vi.advanceTimersByTimeAsync(0) })
    expect(uploadWithProgress).toHaveBeenCalledTimes(2 + MAX_AUTO_RETRIES)
    expect(result.current.items[0].status).toBe('done')
  })

  it('unmount removes the listeners and the pending timer', async () => {
    const { unmount } = await failedTile(SESSION)
    await act(async () => { fireOnline() })
    unmount()
    await settle()
    await act(async () => { fireOnline() })
    await settle()
    expect(uploadWithProgress).toHaveBeenCalledTimes(1)
  })

  it('exhausted flag: unset while retries remain, set once the cap is used up, cleared on success', async () => {
    const { result } = await failedTile(SESSION)
    expect(result.current.items[0].autoRetryExhausted).toBeUndefined()
    for (let i = 0; i < MAX_AUTO_RETRIES; i++) {
      uploadWithProgress.mockResolvedValueOnce(SESSION)
      await act(async () => { fireOnline() })
      await settle()
      await act(async () => { await vi.advanceTimersByTimeAsync(0) })
      expect(result.current.items[0].autoRetryExhausted).toBe(i === MAX_AUTO_RETRIES - 1 ? true : undefined)
    }
    uploadWithProgress.mockResolvedValueOnce(OK)
    await act(async () => { result.current.retry(result.current.items[0].id) })
    await act(async () => { await vi.advanceTimersByTimeAsync(0) })
    expect(result.current.items[0].status).toBe('done')
    expect(result.current.items[0].autoRetryExhausted).toBeUndefined()
  })
})

describe('useEagerUploads reconnect while the attempt is still in flight', () => {
  it('reconnect during the upload, then a session failure: one auto-retry after the settle delay, ends done', async () => {
    const { result, resolve } = await inFlightTile()
    await act(async () => { fireOnline() })
    await settle()
    expect(uploadWithProgress).toHaveBeenCalledTimes(1) // in flight: skipped
    uploadWithProgress.mockResolvedValueOnce(OK)
    await act(async () => { resolve(SESSION); await vi.advanceTimersByTimeAsync(0) })
    expect(result.current.items[0].status).toBe('error')
    await act(async () => { await vi.advanceTimersByTimeAsync(AUTO_RETRY_SETTLE_MS - 1) })
    expect(uploadWithProgress).toHaveBeenCalledTimes(1)
    await act(async () => { await vi.advanceTimersByTimeAsync(1) })
    await act(async () => { await vi.advanceTimersByTimeAsync(0) })
    expect(uploadWithProgress).toHaveBeenCalledTimes(2)
    expect(result.current.items[0].status).toBe('done')
    expect(reportUploadRecovery).toHaveBeenCalledWith('auto_retry_started', 'u1')
    expect(reportUploadRecovery).toHaveBeenCalledWith('auto_retry_ok', 'u1')
  })

  it('reconnect during the upload, then the watchdog fires (stalled): one auto-retry, ends done', async () => {
    const { result } = await inFlightTile()
    await act(async () => { fireOnline() })
    await settle()
    expect(uploadWithProgress).toHaveBeenCalledTimes(1)
    uploadWithProgress.mockResolvedValueOnce(OK)
    await act(async () => { await vi.advanceTimersByTimeAsync(ITEM_WATCHDOG_MS - AUTO_RETRY_SETTLE_MS) })
    expect(result.current.items[0]).toMatchObject({ status: 'error', errorCode: 'stalled' })
    await settle()
    await act(async () => { await vi.advanceTimersByTimeAsync(0) })
    expect(uploadWithProgress).toHaveBeenCalledTimes(2)
    expect(result.current.items[0].status).toBe('done')
  })

  it('no reconnect during the upload: a later session failure does not auto-retry', async () => {
    const { result, resolve } = await inFlightTile()
    await act(async () => { resolve(SESSION); await vi.advanceTimersByTimeAsync(0) })
    await settle()
    await settle()
    expect(result.current.items[0].status).toBe('error')
    expect(uploadWithProgress).toHaveBeenCalledTimes(1)
    expect(reportUploadRecovery).not.toHaveBeenCalledWith('auto_retry_started')
  })

  it('the reconnect mark is consumed once: a second failure without a new event does not retry', async () => {
    const { result, resolve } = await inFlightTile()
    await act(async () => { fireOnline() })
    await settle()
    uploadWithProgress.mockResolvedValueOnce(SESSION)
    await act(async () => { resolve(SESSION); await vi.advanceTimersByTimeAsync(0) })
    await settle()
    await act(async () => { await vi.advanceTimersByTimeAsync(0) })
    expect(uploadWithProgress).toHaveBeenCalledTimes(2)
    expect(result.current.items[0].status).toBe('error')
    await settle()
    await settle()
    expect(uploadWithProgress).toHaveBeenCalledTimes(2)
  })

  it('a reconnect mark never retries after a non-recoverable failure, or an offline phone', async () => {
    const a = await inFlightTile()
    await act(async () => { fireOnline() })
    await settle()
    await act(async () => { a.resolve({ ok: false, error: 'acct', accountMismatch: true }); await vi.advanceTimersByTimeAsync(0) })
    await settle()
    expect(uploadWithProgress).toHaveBeenCalledTimes(1)
    a.unmount()

    uploadWithProgress.mockReset()
    const b = await inFlightTile()
    await act(async () => { fireOnline() })
    await settle()
    setOnline(false)
    await act(async () => { b.resolve(SESSION); await vi.advanceTimersByTimeAsync(0) })
    await settle()
    expect(uploadWithProgress).toHaveBeenCalledTimes(1)
  })

  it('removing the tile after the reconnect drops the mark (no retry of a removed tile)', async () => {
    const { result, resolve } = await inFlightTile()
    await act(async () => { fireOnline() })
    await settle()
    await act(async () => { result.current.remove(result.current.items[0].id) })
    await act(async () => { resolve(SESSION); await vi.advanceTimersByTimeAsync(0) })
    await settle()
    expect(uploadWithProgress).toHaveBeenCalledTimes(1)
  })

  it('the cap still applies to follow-up retries and the tile then reports exhausted', async () => {
    const first = await inFlightTile()
    const { result } = first
    let resolveCurrent = first.resolve
    for (let i = 0; i < MAX_AUTO_RETRIES; i++) {
      await act(async () => { fireOnline() })
      await settle() // marks the in-flight attempt
      const prev = resolveCurrent
      uploadWithProgress.mockReturnValueOnce(new Promise<Res>((r) => { resolveCurrent = r }))
      await act(async () => { prev(SESSION); await vi.advanceTimersByTimeAsync(0) })
      await settle() // follow-up retry starts
      await act(async () => { await vi.advanceTimersByTimeAsync(0) })
      expect(uploadWithProgress).toHaveBeenCalledTimes(2 + i)
      expect(result.current.items[0].status).toBe('uploading')
    }
    await act(async () => { fireOnline() })
    await settle()
    await act(async () => { resolveCurrent(SESSION); await vi.advanceTimersByTimeAsync(0) })
    await settle()
    expect(uploadWithProgress).toHaveBeenCalledTimes(1 + MAX_AUTO_RETRIES)
    expect(result.current.items[0]).toMatchObject({ status: 'error', autoRetryExhausted: true })
  })
})

describe('useEagerUploads deferred retries stay scoped to one tile', () => {
  // Two tiles A and B, both in flight; every upload call is a controllable promise (in call order).
  async function twoInFlight() {
    const pending: Array<(r: Res) => void> = []
    uploadWithProgress.mockImplementation(() => new Promise<Res>((r) => { pending.push(r) }))
    const hook = renderHook(() => useEagerUploads({ bucket: 'photos', folder: 'sp', userId: 'u1', skipCompression: true, multiple: true }))
    await act(async () => { hook.result.current.addFiles([file, file]) })
    await act(async () => { await vi.advanceTimersByTimeAsync(0) })
    const [a, b] = hook.result.current.items.map((i) => i.id)
    expect(hook.result.current.items.map((i) => i.status)).toEqual(['uploading', 'uploading'])
    // Calls so far for a tile (the upload path embeds the tile id).
    const callsFor = (id: string) => uploadWithProgress.mock.calls.filter((c) => String(c[1].path).includes(`-${id}.`)).length
    // Resolve the Nth upload call (0-based, in start order) and flush.
    const resolveCall = async (n: number, r: Res) => { await act(async () => { pending[n](r); await vi.advanceTimersByTimeAsync(0) }) }
    return { ...hook, a, b, callsFor, resolveCall, pending }
  }

  it('one reconnect, two in-flight tiles: A fails then B fails — each is retried once, A is not retried again', async () => {
    const { result, a, b, callsFor, resolveCall, pending } = await twoInFlight()
    await act(async () => { fireOnline() })
    await settle() // both in flight: marked, nothing retried
    expect(uploadWithProgress).toHaveBeenCalledTimes(2)

    await resolveCall(0, SESSION) // A fails -> deferred retry of A only
    await settle()
    expect(callsFor(a)).toBe(2)
    expect(callsFor(b)).toBe(1)
    expect(pending).toHaveLength(3) // A's retry is call 2

    await resolveCall(2, SESSION) // A's retry fails again while B is still in flight: no new event, no retry
    await settle()
    await settle()
    expect(callsFor(a)).toBe(2)
    expect(callsFor(b)).toBe(1)
    expect(result.current.items.find((i) => i.id === a)?.status).toBe('error')

    await resolveCall(1, SESSION) // B fails -> B is retried once, A is NOT retried again
    await settle()
    expect(callsFor(b)).toBe(2)
    expect(callsFor(a)).toBe(2)
    expect(reportUploadRecovery.mock.calls.filter((c) => c[0] === 'auto_retry_started')).toHaveLength(2)
    expect(addBreadcrumbLazy).toHaveBeenCalledWith('upload.retry', 'auto:deferred')

    await resolveCall(3, SESSION) // B's retry fails too
    await settle()
    await settle()
    expect(callsFor(a)).toBe(2)
    expect(callsFor(b)).toBe(2)

    // A real reconnect still retries both (each has used 1 of MAX_AUTO_RETRIES).
    await act(async () => { fireOnline() })
    await settle()
    expect(callsFor(a)).toBe(3)
    expect(callsFor(b)).toBe(3)
  })

  it("a deferred retry does not re-mark another tile's in-flight auto attempt", async () => {
    const { result, a, callsFor, resolveCall } = await twoInFlight()
    await act(async () => { fireOnline() })
    await settle()

    await resolveCall(0, SESSION) // A fails; its deferred retry starts after the settle delay
    await settle()
    expect(callsFor(a)).toBe(2) // A's retry (call 2) is in flight
    await resolveCall(1, SESSION) // B fails; its deferred retry runs while A's retry is still in flight
    await settle()
    expect(uploadWithProgress).toHaveBeenCalledTimes(4) // A2 and B2 are both running

    await resolveCall(2, SESSION) // A's retry fails with no new reconnect: not marked, so no further retry
    await settle()
    await settle()
    expect(callsFor(a)).toBe(2)
    expect(result.current.items.find((i) => i.id === a)?.status).toBe('error')
  })
})

describe('useEagerUploads timed retries (weak signal: online, no events)', () => {
  const [FIRST, SECOND] = TIMED_RETRY_DELAYS_MS
  const advance = async (ms: number) => { await act(async () => { await vi.advanceTimersByTimeAsync(ms) }) }
  const flush = () => advance(0)
  const startedCount = () => reportUploadRecovery.mock.calls.filter((c) => c[0] === 'auto_retry_started').length

  it.each([['stalled', STALLED], ['network', NETWORK], ['session', SESSION]] as const)(
    '%s failure while online + visible: no retry before 10 s, one at 10 s, ends done, breadcrumb auto:timer',
    async (_n, res) => {
      const { result } = await failedTile(res)
      uploadWithProgress.mockResolvedValueOnce(OK)
      await advance(FIRST - 1)
      expect(uploadWithProgress).toHaveBeenCalledTimes(1)
      await advance(1)
      await flush()
      expect(uploadWithProgress).toHaveBeenCalledTimes(2)
      expect(result.current.items[0].status).toBe('done')
      expect(reportUploadRecovery).toHaveBeenCalledWith('auto_retry_started', 'u1')
      expect(reportUploadRecovery).toHaveBeenCalledWith('auto_retry_ok', 'u1')
      expect(addBreadcrumbLazy).toHaveBeenCalledWith('upload.retry', 'auto:timer')
      expect(uploadWithProgress.mock.calls[1][1]).toMatchObject({ expectedUserId: 'u1' })
    },
  )

  it('delays follow the retries used: 10 s, then 30 s (also for the next one), then exhausted with no more timers', async () => {
    const { result } = await failedTile(STALLED)
    uploadWithProgress.mockResolvedValueOnce(STALLED) // retry 1 fails
    await advance(FIRST); await flush()
    expect(uploadWithProgress).toHaveBeenCalledTimes(2)
    expect(result.current.items[0].autoRetryExhausted).toBeUndefined()

    uploadWithProgress.mockResolvedValueOnce(STALLED) // retry 2 fails
    await advance(SECOND - 1)
    expect(uploadWithProgress).toHaveBeenCalledTimes(2)
    await advance(1); await flush()
    expect(uploadWithProgress).toHaveBeenCalledTimes(3)
    expect(result.current.items[0].autoRetryExhausted).toBeUndefined()

    uploadWithProgress.mockResolvedValueOnce(STALLED) // retry 3 fails: cap used up
    await advance(SECOND - 1)
    expect(uploadWithProgress).toHaveBeenCalledTimes(3)
    await advance(1); await flush()
    expect(uploadWithProgress).toHaveBeenCalledTimes(1 + MAX_AUTO_RETRIES)
    expect(result.current.items[0]).toMatchObject({ status: 'error', autoRetryExhausted: true })

    await advance(10 * SECOND)
    expect(uploadWithProgress).toHaveBeenCalledTimes(1 + MAX_AUTO_RETRIES)
  })

  it('shares the cap with the online trigger: one online retry + two timer retries = exhausted', async () => {
    const { result } = await failedTile(NETWORK)
    uploadWithProgress.mockResolvedValueOnce(NETWORK)
    await act(async () => { fireOnline() })
    await settle(); await flush() // online retry (1 used) fails; the next timer uses the 30 s delay
    expect(uploadWithProgress).toHaveBeenCalledTimes(2)
    uploadWithProgress.mockResolvedValueOnce(NETWORK)
    await advance(SECOND); await flush() // timer retry (2 used)
    expect(uploadWithProgress).toHaveBeenCalledTimes(3)
    uploadWithProgress.mockResolvedValueOnce(NETWORK)
    await advance(SECOND); await flush() // timer retry (3 used)
    expect(uploadWithProgress).toHaveBeenCalledTimes(4)
    expect(result.current.items[0]).toMatchObject({ status: 'error', autoRetryExhausted: true })
    await advance(10 * SECOND)
    await act(async () => { fireOnline() }); await settle()
    expect(uploadWithProgress).toHaveBeenCalledTimes(4)
    expect(startedCount()).toBe(MAX_AUTO_RETRIES)
  })

  it.each([
    ['account', { ok: false, error: 'acct', accountMismatch: true } as Res],
    ['signin', { ok: false, error: 'signin', missingUserId: true } as Res],
    ['http-status', { ok: false, error: 'Upload failed (500). Check your connection and try again.' } as Res],
    ['cancelled', { ok: false, error: 'Upload cancelled' } as Res],
  ])('no timer for a non-recoverable %s failure', async (_n, res) => {
    uploadWithProgress.mockResolvedValueOnce(res)
    const { result } = setup()
    await act(async () => { result.current.addFiles([file]) })
    await flush()
    await advance(10 * SECOND)
    expect(uploadWithProgress).toHaveBeenCalledTimes(1)
    expect(reportUploadRecovery).not.toHaveBeenCalledWith('auto_retry_started')
  })

  it('no timer for a refused file type (never uploaded)', async () => {
    const { result } = setup()
    await act(async () => { result.current.addFiles([new File([new Uint8Array(10)], 'a.html', { type: 'text/html' })]) })
    await flush()
    expect(result.current.items[0].status).toBe('error')
    await advance(10 * SECOND)
    expect(uploadWithProgress).not.toHaveBeenCalled()
  })

  it('a failure while offline or hidden schedules no timer', async () => {
    setOnline(false)
    const a = await failedTile(STALLED)
    await advance(10 * SECOND)
    expect(uploadWithProgress).toHaveBeenCalledTimes(1)
    a.unmount()
    uploadWithProgress.mockReset()
    setOnline(true)
    setVisibility('hidden')
    await failedTile(STALLED)
    await advance(10 * SECOND)
    expect(uploadWithProgress).toHaveBeenCalledTimes(1)
  })

  it('going offline cancels the pending timer; coming back online fires the reconnect retry exactly once', async () => {
    await failedTile(STALLED)
    await advance(FIRST - 1000)
    setOnline(false)
    await act(async () => { window.dispatchEvent(new Event('offline')) })
    await advance(10 * SECOND)
    expect(uploadWithProgress).toHaveBeenCalledTimes(1)
    setOnline(true)
    uploadWithProgress.mockResolvedValueOnce(OK)
    await act(async () => { fireOnline() })
    await settle(); await flush()
    await advance(60_000)
    expect(uploadWithProgress).toHaveBeenCalledTimes(2)
    expect(startedCount()).toBe(1)
    expect(addBreadcrumbLazy).toHaveBeenCalledWith('upload.retry', 'auto:online')
    expect(addBreadcrumbLazy).not.toHaveBeenCalledWith('upload.retry', 'auto:timer')
  })

  it('going hidden cancels the pending timer; returning visible fires the reconnect retry exactly once', async () => {
    await failedTile(STALLED)
    await advance(FIRST - 1000)
    setVisibility('hidden')
    await act(async () => { fireVisibility() })
    await advance(10 * SECOND)
    expect(uploadWithProgress).toHaveBeenCalledTimes(1)
    setVisibility('visible')
    uploadWithProgress.mockResolvedValueOnce(OK)
    await act(async () => { fireVisibility() })
    await settle(); await flush()
    await advance(60_000)
    expect(uploadWithProgress).toHaveBeenCalledTimes(2)
    expect(startedCount()).toBe(1)
    expect(addBreadcrumbLazy).toHaveBeenCalledWith('upload.retry', 'auto:visible')
  })

  it('a timer that fires while offline or hidden (no event seen) does nothing', async () => {
    const a = await failedTile(STALLED)
    setOnline(false)
    await advance(FIRST)
    expect(uploadWithProgress).toHaveBeenCalledTimes(1)
    a.unmount()
    uploadWithProgress.mockReset()
    setOnline(true)
    await failedTile(STALLED)
    setVisibility('hidden')
    await advance(FIRST)
    expect(uploadWithProgress).toHaveBeenCalledTimes(1)
  })

  it('online arriving first wins: the old timer does not start a second attempt while that retry is in flight', async () => {
    await failedTile(STALLED)
    await advance(FIRST - AUTO_RETRY_SETTLE_MS - 1000)
    let resolve!: (r: Res) => void
    uploadWithProgress.mockReturnValueOnce(new Promise<Res>((r) => { resolve = r }))
    await act(async () => { fireOnline() })
    await settle(); await flush()
    expect(uploadWithProgress).toHaveBeenCalledTimes(2)
    await advance(ITEM_WATCHDOG_MS - 1000) // still in flight; the old timer must be gone
    expect(uploadWithProgress).toHaveBeenCalledTimes(2)
    expect(startedCount()).toBe(1)
    await act(async () => { resolve(OK); await vi.advanceTimersByTimeAsync(0) })
  })

  it('manual Retry clears the timer', async () => {
    const { result } = await failedTile(STALLED)
    uploadWithProgress.mockResolvedValueOnce(OK)
    await act(async () => { result.current.retry(result.current.items[0].id) })
    await flush()
    expect(result.current.items[0].status).toBe('done')
    await advance(60_000)
    expect(uploadWithProgress).toHaveBeenCalledTimes(2)
    expect(reportUploadRecovery).not.toHaveBeenCalledWith('auto_retry_started')
  })

  it('a manual Retry that fails again re-arms exactly one timer (no stacked timers)', async () => {
    const { result } = await failedTile(STALLED)
    await advance(FIRST - 1000)
    uploadWithProgress.mockResolvedValueOnce(STALLED)
    await act(async () => { result.current.retry(result.current.items[0].id) })
    await flush()
    expect(uploadWithProgress).toHaveBeenCalledTimes(2)
    uploadWithProgress.mockResolvedValue(OK)
    await advance(FIRST); await flush()
    expect(uploadWithProgress).toHaveBeenCalledTimes(3)
    await advance(60_000)
    expect(uploadWithProgress).toHaveBeenCalledTimes(3)
  })

  it('remove and reset clear the timer', async () => {
    const a = await failedTile(STALLED)
    await act(async () => { a.result.current.remove(a.result.current.items[0].id) })
    await advance(60_000)
    expect(uploadWithProgress).toHaveBeenCalledTimes(1)
    a.unmount()
    uploadWithProgress.mockReset()
    const b = await failedTile(STALLED)
    await act(async () => { b.result.current.reset() })
    await advance(60_000)
    expect(uploadWithProgress).toHaveBeenCalledTimes(1)
  })

  it('unmount clears the timer: no upload starts afterwards', async () => {
    const { unmount } = await failedTile(STALLED)
    unmount()
    await advance(60_000)
    expect(uploadWithProgress).toHaveBeenCalledTimes(1)
    expect(reportUploadRecovery).not.toHaveBeenCalledWith('auto_retry_started')
  })

  it('a tile whose manual retry is in flight when the old timer would fire is not started twice', async () => {
    const { result } = await failedTile(STALLED)
    let resolve2!: (r: Res) => void
    uploadWithProgress.mockReturnValueOnce(new Promise<Res>((r) => { resolve2 = r }))
    await act(async () => { result.current.retry(result.current.items[0].id) })
    await advance(FIRST + 1000)
    expect(uploadWithProgress).toHaveBeenCalledTimes(2)
    await act(async () => { resolve2(OK); await vi.advanceTimersByTimeAsync(0) })
    expect(result.current.items[0].status).toBe('done')
  })
})
