import { describe, it, expect, vi, afterEach } from 'vitest'
import { renderHook, act, waitFor } from '@testing-library/react'

vi.mock('@/lib/storage/upload-photo-xhr', () => ({ uploadWithProgress: vi.fn(async () => ({ ok: true, url: 'http://x/v' })) }))
vi.mock('@/lib/storage/upload-photo', () => ({ uploadPhotoDirect: vi.fn() }))
import { uploadWithProgress } from '@/lib/storage/upload-photo-xhr'
import { useEagerUploads } from '@/lib/storage/use-eager-uploads'
import { VIDEO_BAD_TYPE_MESSAGE } from '@/lib/storage/video-bucket-limits'

afterEach(() => vi.clearAllMocks())

const hook = () => renderHook(() => useEagerUploads({
  bucket: 'videos', folder: 'incidents/video', userId: 'u1', multiple: true, skipCompression: true, maxBytes: 50 * 1024 * 1024,
}))
const file = (name: string, type: string) => new File([new Uint8Array(10)], name, { type })

describe('useEagerUploads on the videos bucket', () => {
  it('refuses an image before uploading it', async () => {
    const { result } = hook()
    await act(async () => { result.current.addFiles([file('IMG_1.jpg', 'image/jpeg')]) })
    await waitFor(() => expect(result.current.items[0]?.status).toBe('error'))
    expect(result.current.items[0].error).toBe(VIDEO_BAD_TYPE_MESSAGE)
    expect(uploadWithProgress).not.toHaveBeenCalled()
  })

  it('uploads an iPhone .mov, including a type-less one (derived from the extension)', async () => {
    const { result } = hook()
    await act(async () => { result.current.addFiles([file('a.mov', 'video/quicktime'), file('b.MOV', '')]) })
    await waitFor(() => expect(uploadWithProgress).toHaveBeenCalledTimes(2))
    expect(result.current.items.some((i) => i.status === 'error')).toBe(false)
  })
})
