import { describe, it, expect, vi, afterEach } from 'vitest'
import { renderHook, act, waitFor } from '@testing-library/react'

// hasUnsendableError (#2080): an errored tile is something the OFFLINE QUEUE can carry only when the failure is transient
// (a flaky signal 'network' | 'stalled' | 'session', or an HTTP-status failure such as 429/503, which replay retries). Only a known-permanent
// cause is unsendable: a size / type / compression refusal, a storage 'rejected' reply, or an 'account' / 'signin' failure (replay would fail
// the whole queued report).
const uploadWithProgress = vi.hoisted(() => vi.fn())
const compressImage = vi.hoisted(() => vi.fn())
vi.mock('@/lib/storage/upload-photo-xhr', () => ({ uploadWithProgress, MISSING_USER_ID_MESSAGE: 'missing user id' }))
const uploadPhotoDirect = vi.hoisted(() => vi.fn())
vi.mock('@/lib/storage/upload-photo', () => ({ uploadPhotoDirect }))
vi.mock('@/lib/compress-image', () => ({ compressImage }))
import { useEagerUploads } from '@/lib/storage/use-eager-uploads'

afterEach(() => vi.clearAllMocks())

const hook = (o: { skipCompression?: boolean; maxBytes?: number } = {}) => renderHook(() => useEagerUploads({
  bucket: 'photos', folder: 'uir', userId: 'u1', multiple: true, skipCompression: true, ...o,
}))
const jpeg = () => new File([new Uint8Array(10)], 'a.jpg', { type: 'image/jpeg' })

async function failWith(res: Record<string, unknown>) {
  uploadWithProgress.mockResolvedValue({ ok: false, error: 'failed', ...res })
  const h = hook()
  await act(async () => { h.result.current.addFiles([jpeg()]) })
  await waitFor(() => expect(h.result.current.items[0]?.status).toBe('error'))
  return h.result.current
}

describe('useEagerUploads hasUnsendableError', () => {
  it('is false with no error and with a photo that uploaded', async () => {
    uploadWithProgress.mockResolvedValue({ ok: true, url: 'http://x/a' })
    const h = hook()
    expect(h.result.current.hasUnsendableError).toBe(false)
    await act(async () => { h.result.current.addFiles([jpeg()]) })
    await waitFor(() => expect(h.result.current.items[0]?.status).toBe('done'))
    expect(h.result.current.hasUnsendableError).toBe(false)
  })

  it('too large: unsendable', async () => {
    const h = hook({ maxBytes: 5 })
    await act(async () => { h.result.current.addFiles([jpeg()]) })
    await waitFor(() => expect(h.result.current.items[0]?.status).toBe('error'))
    expect(h.result.current.items[0].error).toMatch(/too large/)
    expect(h.result.current.items[0].errorCode).toBe('rejected')
    expect(h.result.current.hasError).toBe(true)
    expect(h.result.current.hasUnsendableError).toBe(true)
  })

  it('bad type: unsendable', async () => {
    const h = hook()
    await act(async () => { h.result.current.addFiles([new File([new Uint8Array(10)], 'a.txt', { type: 'text/plain' })]) })
    await waitFor(() => expect(h.result.current.items[0]?.status).toBe('error'))
    expect(h.result.current.hasUnsendableError).toBe(true)
  })

  it('compression failure: unsendable', async () => {
    compressImage.mockRejectedValue(new Error('Could not process this photo.'))
    const h = hook({ skipCompression: false })
    await act(async () => { h.result.current.addFiles([jpeg()]) })
    await waitFor(() => expect(h.result.current.items[0]?.status).toBe('error'))
    expect(h.result.current.hasUnsendableError).toBe(true)
  })

  it("a storage refusal flagged 'rejected' (too-large/bad-type): unsendable, errorCode 'rejected', message kept", async () => {
    const r = await failWith({ error: 'too big for storage', rejected: 'too-large' })
    expect(r.items[0].errorCode).toBe('rejected')
    expect(r.items[0].error).toBe('too big for storage')
    expect(r.hasUnsendableError).toBe(true)
  })

  it("a rejection from the NO_SESSION fallback (uploadPhotoDirect) is unsendable too, errorCode 'rejected'", async () => {
    uploadWithProgress.mockResolvedValue({ ok: false, error: 'NO_SESSION' })
    uploadPhotoDirect.mockResolvedValue({ ok: false, error: 'too big for storage', rejected: 'too-large' })
    const h = hook()
    await act(async () => { h.result.current.addFiles([jpeg()]) })
    await waitFor(() => expect(h.result.current.items[0]?.status).toBe('error'))
    expect(h.result.current.items[0].errorCode).toBe('rejected')
    expect(h.result.current.hasUnsendableError).toBe(true)
  })

  // R2-F1: retry() restarts the upload without the size/type checks and clears the code, so an offline Retry on a refused file
  // used to end as a transient 'network' error and let the report queue a Blob that replay fails for good.
  it("retry() on a 'rejected' tile (local size check) does nothing: the code and hasUnsendableError stay, no upload starts", async () => {
    const h = hook({ maxBytes: 5 })
    await act(async () => { h.result.current.addFiles([jpeg()]) })
    await waitFor(() => expect(h.result.current.items[0]?.status).toBe('error'))
    expect(h.result.current.items[0].errorCode).toBe('rejected')
    uploadWithProgress.mockResolvedValue({ ok: false, error: 'Could not upload', network: true })
    await act(async () => { h.result.current.retry(h.result.current.items[0].id) })
    expect(uploadWithProgress).not.toHaveBeenCalled()
    expect(h.result.current.items[0].status).toBe('error')
    expect(h.result.current.items[0].errorCode).toBe('rejected')
    expect(h.result.current.hasUnsendableError).toBe(true)
  })

  it("retry() on a tile storage itself refused ('rejected' reply) does nothing either", async () => {
    uploadWithProgress.mockResolvedValue({ ok: false, error: 'too big for storage', rejected: 'too-large' })
    const h = hook()
    await act(async () => { h.result.current.addFiles([jpeg()]) })
    await waitFor(() => expect(h.result.current.items[0]?.status).toBe('error'))
    uploadWithProgress.mockClear()
    uploadWithProgress.mockResolvedValue({ ok: false, error: 'Could not upload', network: true })
    await act(async () => { h.result.current.retry(h.result.current.items[0].id) })
    expect(uploadWithProgress).not.toHaveBeenCalled()
    expect(h.result.current.items[0].errorCode).toBe('rejected')
    expect(h.result.current.hasUnsendableError).toBe(true)
  })

  it.each([
    ['429', 'Upload failed (429). Check your connection and try again.'],
    ['503', 'Upload failed (503). Check your connection and try again.'],
  ])('a non-2xx storage reply (%s) without a rejection flag is transient: hasError but NOT unsendable', async (_s, error) => {
    const r = await failWith({ error })
    expect(r.hasError).toBe(true)
    expect(r.hasUnsendableError).toBe(false)
  })

  it("'account' (a different account took this photo): unsendable", async () => {
    const r = await failWith({ accountMismatch: true })
    expect(r.items[0].errorCode).toBe('account')
    expect(r.hasUnsendableError).toBe(true)
  })

  it("'signin': unsendable", async () => {
    expect((await failWith({ missingUserId: true })).hasUnsendableError).toBe(true)
  })

  it.each([
    ['network', { network: true }],
    ['stalled', { stalled: true }],
    ['session', { sessionTimeout: true }],
  ])("'%s' (transient): hasError but NOT unsendable", async (code, res) => {
    const r = await failWith(res)
    expect(r.items[0].errorCode).toBe(code)
    expect(r.hasError).toBe(true)
    expect(r.hasUnsendableError).toBe(false)
  })
})
