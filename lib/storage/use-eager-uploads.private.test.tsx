import { describe, it, expect, vi, afterEach } from 'vitest'
import { renderHook, act, waitFor } from '@testing-library/react'

vi.mock('@/lib/storage/upload-photo-xhr', () => ({ uploadWithProgress: vi.fn() }))
vi.mock('@/lib/storage/upload-photo', () => ({ uploadPhotoDirect: vi.fn(async () => ({ ok: true, url: 'http://x/photos/fallback.jpg' })) }))
import { uploadWithProgress } from '@/lib/storage/upload-photo-xhr'
import { uploadPhotoDirect } from '@/lib/storage/upload-photo'
import { useEagerUploads } from '@/lib/storage/use-eager-uploads'
import { writeDraft } from '@/lib/forms/draft-storage'

afterEach(() => { vi.clearAllMocks(); localStorage.clear() })

const hook = (bucket: 'photos' | 'videos' | 'movement-documents', extra: object = {}) => renderHook(() => useEagerUploads({
  bucket, folder: 'guard-movements/sl_attachment', userId: 'u1', skipCompression: true, ...extra,
}))
const file = (name: string, type: string) => new File([new Uint8Array(10)], name, { type })
const noSession = () => vi.mocked(uploadWithProgress).mockResolvedValue({ ok: false, error: 'NO_SESSION' })

describe('NO_SESSION fallback is for the public photos and videos buckets only (never the private one)', () => {
  it('movement-documents: retryable "sign in again", zero uploadPhotoDirect calls (nothing lands in photos)', async () => {
    noSession()
    const { result } = hook('movement-documents')
    await act(async () => { result.current.addFiles([file('a.jpg', 'image/jpeg')]) })
    await waitFor(() => expect(result.current.items[0]?.status).toBe('error'))
    expect(result.current.items[0].error).toMatch(/sign in again and retry/i)
    expect(uploadPhotoDirect).not.toHaveBeenCalled()
    // retry is still possible (the file is kept)
    expect(result.current.items[0].file).toBeDefined()
  })

  it('videos: falls back to the videos bucket helper (never the photos bucket), with the account check id', async () => {
    noSession()
    const { result } = hook('videos', { maxBytes: 50 * 1024 * 1024 })
    await act(async () => { result.current.addFiles([file('a.mp4', 'video/mp4')]) })
    await waitFor(() => expect(result.current.items[0]?.status).toBe('done'))
    expect(uploadPhotoDirect).toHaveBeenCalledTimes(1)
    expect(uploadPhotoDirect).toHaveBeenLastCalledWith(expect.any(File), 'u1', 'guard-movements/sl_attachment', 'videos', 'u1')
  })

  it('photos: still falls back to the fetch helper', async () => {
    noSession()
    const { result } = hook('photos')
    await act(async () => { result.current.addFiles([file('a.jpg', 'image/jpeg')]) })
    await waitFor(() => expect(result.current.items[0]?.status).toBe('done'))
    expect(uploadPhotoDirect).toHaveBeenCalledTimes(1)
  })
})

describe('private references', () => {
  it('uploads to movement-documents and keeps the returned reference as the value', async () => {
    vi.mocked(uploadWithProgress).mockResolvedValue({ ok: true, url: 'movement-documents/guard-movements/s/u1/1-eu1.jpg' })
    const { result } = hook('movement-documents')
    await act(async () => { result.current.addFiles([file('a.jpg', 'image/jpeg')]) })
    await waitFor(() => expect(result.current.urls).toEqual(['movement-documents/guard-movements/s/u1/1-eu1.jpg']))
    expect(vi.mocked(uploadWithProgress).mock.calls[0][1].bucket).toBe('movement-documents')
  })

  it('the movement-documents bucket enforces the photos MIME list up front', async () => {
    const { result } = hook('movement-documents')
    await act(async () => { result.current.addFiles([file('a.html', 'text/html')]) })
    await waitFor(() => expect(result.current.items[0]?.status).toBe('error'))
    expect(uploadWithProgress).not.toHaveBeenCalled()
  })

  it('draft restore never uses a private reference as a preview', async () => {
    writeDraft('t:photos', { urls: ['movement-documents/guard-movements/s/u1/1-eu1.jpg', 'http://x/storage/v1/object/public/photos/a.jpg'] }, Date.now())
    const { result } = hook('movement-documents', { draftKey: 't:photos', multiple: true })
    await waitFor(() => expect(result.current.items).toHaveLength(2))
    const [priv, pub] = result.current.items
    expect(priv.url).toBe('movement-documents/guard-movements/s/u1/1-eu1.jpg')
    expect(priv.previewUrl).toBeUndefined()
    expect(pub.previewUrl).toBe('http://x/storage/v1/object/public/photos/a.jpg')
  })
})
