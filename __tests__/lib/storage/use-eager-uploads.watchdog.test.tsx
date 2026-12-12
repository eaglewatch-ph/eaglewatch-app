/**
 * @vitest-environment jsdom
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, renderHook } from '@testing-library/react'

type Res = { ok: true; url: string } | { ok: false; error: string; stalled?: true; sessionTimeout?: true; accountMismatch?: true }
const { uploadWithProgress, uploadPhotoDirect, addBreadcrumbLazy, reportUploadRecovery } = vi.hoisted(() => ({
  uploadWithProgress: vi.fn(), uploadPhotoDirect: vi.fn(), addBreadcrumbLazy: vi.fn(), reportUploadRecovery: vi.fn(),
}))

vi.mock('@/lib/storage/upload-photo-xhr', () => ({ uploadWithProgress }))
vi.mock('@/lib/monitoring/sentry-lazy', () => ({ addBreadcrumbLazy }))
vi.mock('@/lib/monitoring/report-upload-recovery', () => ({ reportUploadRecovery }))
vi.mock('@/lib/storage/upload-photo', () => ({ uploadPhotoDirect }))
vi.mock('@/lib/compress-image', () => ({ compressImage: vi.fn(async (f: File) => f) }))

import { ITEM_WATCHDOG_MS, useEagerUploads } from '@/lib/storage/use-eager-uploads'

const file = new File([new Uint8Array(10)], 'p.jpg', { type: 'image/jpeg' })

// A controllable uploadWithProgress call.
function deferred() {
  let resolve!: (r: Res) => void
  const promise = new Promise<Res>((r) => { resolve = r })
  return { promise, resolve }
}

function setup() {
  return renderHook(() => useEagerUploads({ bucket: 'photos', folder: 'sp', userId: 'u1', skipCompression: true }))
}

beforeEach(() => {
  vi.useFakeTimers()
  uploadWithProgress.mockReset()
  uploadPhotoDirect.mockReset()
  addBreadcrumbLazy.mockReset()
  reportUploadRecovery.mockReset()
  URL.createObjectURL = vi.fn(() => 'blob:x')
  URL.revokeObjectURL = vi.fn()
})
afterEach(() => {
  cleanup()
  vi.useRealTimers()
})

describe('useEagerUploads watchdog', () => {
  it('an item stuck uploading flips to a retryable error after the watchdog, and retry succeeds', async () => {
    const first = deferred()
    uploadWithProgress.mockReturnValueOnce(first.promise)
    const { result } = setup()
    await act(async () => { result.current.addFiles([file]) })
    await act(async () => { await vi.advanceTimersByTimeAsync(0) })
    expect(result.current.items[0].status).toBe('uploading')
    const signal = uploadWithProgress.mock.calls[0][1].signal as AbortSignal

    await act(async () => { await vi.advanceTimersByTimeAsync(ITEM_WATCHDOG_MS) })
    expect(signal.aborted).toBe(true)
    expect(result.current.items[0]).toMatchObject({ status: 'error', errorCode: 'stalled' })
    expect(result.current.hasError).toBe(true)
    expect(result.current.pending).toBe(false)
    expect(addBreadcrumbLazy).toHaveBeenCalledTimes(1)
    expect(addBreadcrumbLazy).toHaveBeenCalledWith('upload.watchdog', 'item:fired')
    expect(reportUploadRecovery).toHaveBeenCalledTimes(1)
    expect(reportUploadRecovery).toHaveBeenCalledWith('watchdog_fired', 'u1')

    uploadWithProgress.mockResolvedValueOnce({ ok: true, url: 'https://cdn/new.jpg' })
    await act(async () => { result.current.retry(result.current.items[0].id) })
    await act(async () => { await vi.advanceTimersByTimeAsync(0) })
    expect(result.current.items[0]).toMatchObject({ status: 'done', url: 'https://cdn/new.jpg' })
    expect(result.current.items[0].errorCode).toBeUndefined()
  })

  it('progress resets the watchdog', async () => {
    const first = deferred()
    uploadWithProgress.mockReturnValueOnce(first.promise)
    const { result } = setup()
    await act(async () => { result.current.addFiles([file]) })
    await act(async () => { await vi.advanceTimersByTimeAsync(0) })
    const onProgress = uploadWithProgress.mock.calls[0][1].onProgress as (f: number) => void
    await act(async () => { await vi.advanceTimersByTimeAsync(ITEM_WATCHDOG_MS - 1000) })
    await act(async () => { onProgress(0.4) })
    await act(async () => { await vi.advanceTimersByTimeAsync(ITEM_WATCHDOG_MS - 1000) })
    expect(result.current.items[0]).toMatchObject({ status: 'uploading', progress: 0.4 })
    await act(async () => { await vi.advanceTimersByTimeAsync(1000) })
    expect(result.current.items[0].status).toBe('error')
  })

  it('a late resolution of an abandoned attempt cannot clobber the retry', async () => {
    const first = deferred()
    const second = deferred()
    uploadWithProgress.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise)
    const { result } = setup()
    await act(async () => { result.current.addFiles([file]) })
    await act(async () => { await vi.advanceTimersByTimeAsync(ITEM_WATCHDOG_MS) })
    expect(result.current.items[0].status).toBe('error')

    await act(async () => { result.current.retry(result.current.items[0].id) })
    await act(async () => { await vi.advanceTimersByTimeAsync(0) })
    expect(result.current.items[0].status).toBe('uploading')

    // The abandoned first attempt finally answers (success, then it would be "done" with the OLD url).
    await act(async () => { first.resolve({ ok: true, url: 'https://cdn/old.jpg' }); await vi.advanceTimersByTimeAsync(0) })
    expect(result.current.items[0]).toMatchObject({ status: 'uploading' })
    expect(result.current.items[0].url).toBeUndefined()

    await act(async () => { second.resolve({ ok: true, url: 'https://cdn/new.jpg' }); await vi.advanceTimersByTimeAsync(0) })
    expect(result.current.items[0]).toMatchObject({ status: 'done', url: 'https://cdn/new.jpg' })
  })

  it('a late FAILURE of an abandoned attempt cannot overwrite a finished retry', async () => {
    const first = deferred()
    uploadWithProgress.mockReturnValueOnce(first.promise).mockResolvedValueOnce({ ok: true, url: 'https://cdn/new.jpg' })
    const { result } = setup()
    await act(async () => { result.current.addFiles([file]) })
    await act(async () => { await vi.advanceTimersByTimeAsync(ITEM_WATCHDOG_MS) })
    await act(async () => { result.current.retry(result.current.items[0].id) })
    await act(async () => { await vi.advanceTimersByTimeAsync(0) })
    expect(result.current.items[0].status).toBe('done')
    await act(async () => { first.resolve({ ok: false, error: 'Could not upload — check your connection and try again.' }); await vi.advanceTimersByTimeAsync(0) })
    expect(result.current.items[0]).toMatchObject({ status: 'done', url: 'https://cdn/new.jpg' })
  })

  it('does not leave timers behind once the upload finishes', async () => {
    uploadWithProgress.mockResolvedValueOnce({ ok: true, url: 'https://cdn/a.jpg' })
    const { result } = setup()
    await act(async () => { result.current.addFiles([file]) })
    await act(async () => { await vi.advanceTimersByTimeAsync(0) })
    expect(result.current.items[0].status).toBe('done')
    expect(vi.getTimerCount()).toBe(0)
  })
})

describe('useEagerUploads error mapping', () => {
  it('SESSION_TIMEOUT from the XHR path is surfaced, never falls back to uploadPhotoDirect', async () => {
    uploadWithProgress.mockResolvedValueOnce({ ok: false, error: 'Could not confirm your sign-in. Please try again.', sessionTimeout: true })
    const { result } = setup()
    await act(async () => { result.current.addFiles([file]) })
    await act(async () => { await vi.advanceTimersByTimeAsync(0) })
    expect(uploadPhotoDirect).not.toHaveBeenCalled()
    expect(result.current.items[0]).toMatchObject({ status: 'error', errorCode: 'session' })
  })

  it('an account mismatch is surfaced with the account code, never falls back to uploadPhotoDirect, and Retry works', async () => {
    uploadWithProgress.mockResolvedValueOnce({ ok: false, error: 'This phone is now signed in to a different account.', accountMismatch: true })
    const { result } = setup()
    await act(async () => { result.current.addFiles([file]) })
    await act(async () => { await vi.advanceTimersByTimeAsync(0) })
    expect(uploadPhotoDirect).not.toHaveBeenCalled()
    expect(result.current.items[0]).toMatchObject({ status: 'error', errorCode: 'account' })
    expect(result.current.hasError).toBe(true)
    uploadWithProgress.mockResolvedValueOnce({ ok: true, url: 'https://cdn/again.jpg' })
    await act(async () => { result.current.retry(result.current.items[0].id) })
    await act(async () => { await vi.advanceTimersByTimeAsync(0) })
    expect(result.current.items[0]).toMatchObject({ status: 'done', url: 'https://cdn/again.jpg' })
    expect(result.current.items[0].errorCode).toBeUndefined()
  })

  it('a stalled XHR result becomes a retryable error with the stalled code (not silently ignored)', async () => {
    uploadWithProgress.mockResolvedValueOnce({ ok: false, error: 'Upload stalled. Check your signal and try again.', stalled: true })
    const { result } = setup()
    await act(async () => { result.current.addFiles([file]) })
    await act(async () => { await vi.advanceTimersByTimeAsync(0) })
    expect(result.current.items[0]).toMatchObject({ status: 'error', errorCode: 'stalled' })
  })

  it('NO_SESSION still falls back to uploadPhotoDirect', async () => {
    uploadWithProgress.mockResolvedValueOnce({ ok: false, error: 'NO_SESSION' })
    uploadPhotoDirect.mockResolvedValueOnce({ ok: true, url: 'https://cdn/fb.jpg' })
    const { result } = setup()
    await act(async () => { result.current.addFiles([file]) })
    await act(async () => { await vi.advanceTimersByTimeAsync(0) })
    expect(result.current.items[0]).toMatchObject({ status: 'done', url: 'https://cdn/fb.jpg' })
  })

  it('NO_SESSION fallback routes by bucket: videos go to the videos bucket, photos stay on photos', async () => {
    uploadWithProgress.mockResolvedValue({ ok: false, error: 'NO_SESSION' })
    uploadPhotoDirect.mockResolvedValue({ ok: true, url: 'https://cdn/fb' })
    const video = renderHook(() => useEagerUploads({ bucket: 'videos', folder: 'incidents/video', userId: 'u1', skipCompression: true }))
    await act(async () => { video.result.current.addFiles([new File([new Uint8Array(10)], 'c.mp4', { type: 'video/mp4' })]) })
    await act(async () => { await vi.advanceTimersByTimeAsync(0) })
    expect(uploadPhotoDirect).toHaveBeenLastCalledWith(expect.any(File), 'u1', 'incidents/video', 'videos', 'u1')
    const photo = setup()
    await act(async () => { photo.result.current.addFiles([file]) })
    await act(async () => { await vi.advanceTimersByTimeAsync(0) })
    expect(uploadPhotoDirect).toHaveBeenLastCalledWith(expect.any(File), 'u1', 'sp', 'photos', 'u1')
  })

  it('the NO_SESSION fallback passes the uploader id so the helper can refuse another account', async () => {
    uploadWithProgress.mockResolvedValueOnce({ ok: false, error: 'NO_SESSION' })
    uploadPhotoDirect.mockResolvedValueOnce({ ok: true, url: 'https://cdn/fb.jpg' })
    const { result } = setup()
    await act(async () => { result.current.addFiles([file]) })
    await act(async () => { await vi.advanceTimersByTimeAsync(0) })
    expect(uploadPhotoDirect).toHaveBeenLastCalledWith(expect.any(File), 'u1', 'sp', 'photos', 'u1')
  })

  it('a fallback refused for another account shows the account error code', async () => {
    uploadWithProgress.mockResolvedValueOnce({ ok: false, error: 'NO_SESSION' })
    uploadPhotoDirect.mockResolvedValueOnce({ ok: false, error: 'wrong account', accountMismatch: true })
    const { result } = setup()
    await act(async () => { result.current.addFiles([file]) })
    await act(async () => { await vi.advanceTimersByTimeAsync(0) })
    expect(result.current.items[0]).toMatchObject({ status: 'error', errorCode: 'account', error: 'wrong account' })
  })

  it('a fallback that timed out on the session shows the session error code', async () => {
    uploadWithProgress.mockResolvedValueOnce({ ok: false, error: 'NO_SESSION' })
    uploadPhotoDirect.mockResolvedValueOnce({ ok: false, error: 'slow', sessionTimeout: true })
    const { result } = setup()
    await act(async () => { result.current.addFiles([file]) })
    await act(async () => { await vi.advanceTimersByTimeAsync(0) })
    expect(result.current.items[0]).toMatchObject({ status: 'error', errorCode: 'session' })
  })

  it('a user cancel is still ignored silently', async () => {
    uploadWithProgress.mockResolvedValueOnce({ ok: false, error: 'Upload cancelled' })
    const { result } = setup()
    await act(async () => { result.current.addFiles([file]) })
    await act(async () => { await vi.advanceTimersByTimeAsync(0) })
    expect(result.current.items[0].status).toBe('uploading')
  })
})
