import { describe, it, expect, vi, beforeEach } from 'vitest'

const mockGate = vi.fn()
const mockUpload = vi.fn()

vi.mock('@/lib/rate-limit/wrap', async () => {
  const actual = await vi.importActual<typeof import('@/lib/rate-limit/wrap')>(
    '@/lib/rate-limit/wrap',
  )
  return { ...actual, gate: (...a: unknown[]) => mockGate(...a) }
})

import { uploadPhotoServer } from '@/lib/storage/upload-photo-server'
import { RateLimitError } from '@/lib/rate-limit/wrap'

const mockSupabase = {
  storage: { from: () => ({ upload: mockUpload }) },
}

beforeEach(() => {
  mockGate.mockReset()
  mockUpload.mockReset()
})

describe('uploadPhotoServer', () => {
  it('throws RateLimitError when gate denies', async () => {
    mockGate.mockResolvedValue({ allowed: false, retryAfter: 30, limit: 150 })
    await expect(
      uploadPhotoServer({
        supabase: mockSupabase,
        userId: 'user-1',
        path: 'x.jpg',
        file: new Blob(['x']),
        contentType: 'image/jpeg',
      }),
    ).rejects.toBeInstanceOf(RateLimitError)
    expect(mockUpload).not.toHaveBeenCalled()
  })

  it('uploads and returns path when allowed', async () => {
    mockGate.mockResolvedValue({ allowed: true, remaining: 100 })
    mockUpload.mockResolvedValue({ error: null })
    const result = await uploadPhotoServer({
      supabase: mockSupabase,
      userId: 'user-1',
      path: 'photo.jpg',
      file: new Blob(['data']),
      contentType: 'image/jpeg',
    })
    expect(result).toEqual({ ok: true, path: 'photo.jpg' })
    expect(mockUpload).toHaveBeenCalledOnce()
  })

  it('returns error shape on storage failure', async () => {
    mockGate.mockResolvedValue({ allowed: true, remaining: 100 })
    mockUpload.mockResolvedValue({ error: { message: 'conflict' } })
    const result = await uploadPhotoServer({
      supabase: mockSupabase,
      userId: 'user-1',
      path: 'x.jpg',
      file: new Blob(['x']),
      contentType: 'image/jpeg',
    })
    expect(result).toEqual({ ok: false, error: 'conflict' })
  })

  it('uses default bucket "photos" when not specified', async () => {
    mockGate.mockResolvedValue({ allowed: true, remaining: 100 })
    mockUpload.mockResolvedValue({ error: null })
    const fromSpy = vi.spyOn(mockSupabase.storage, 'from')
    await uploadPhotoServer({
      supabase: mockSupabase,
      userId: 'user-1',
      path: 'x.jpg',
      file: new Blob(['x']),
      contentType: 'image/jpeg',
    })
    expect(fromSpy).toHaveBeenCalledWith('photos')
  })
})
