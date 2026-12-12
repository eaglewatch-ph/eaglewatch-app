import { describe, it, expect, vi, afterEach } from 'vitest'
import { renderHook, act, waitFor } from '@testing-library/react'

// #2270: a photo that cannot be processed (compression throws) keeps its 'rejected' tile code but shows a fixed sentence.
const compressImage = vi.hoisted(() => vi.fn())
vi.mock('@/lib/compress-image', () => ({ compressImage }))
vi.mock('@/lib/storage/upload-photo-xhr', () => ({ uploadWithProgress: vi.fn() }))
vi.mock('@/lib/storage/upload-photo', () => ({ uploadPhotoDirect: vi.fn() }))
import { uploadWithProgress } from '@/lib/storage/upload-photo-xhr'
import { useEagerUploads, PHOTO_PROCESS_FAILED_TEXT } from '@/lib/storage/use-eager-uploads'

afterEach(() => vi.clearAllMocks())

const hook = () => renderHook(() => useEagerUploads({ bucket: 'photos', folder: 'guard-soundoffs', userId: 'u1' }))
const file = () => new File([new Uint8Array(10)], 'a.jpg', { type: 'image/jpeg' })

describe('useEagerUploads when compression throws', () => {
  it('shows the fixed sentence (never the caught text), keeps the rejected code and uploads nothing', async () => {
    compressImage.mockRejectedValue(new Error('Failed to decode image at /secret/path'))
    const { result } = hook()
    await act(async () => { result.current.addFiles([file()]) })
    await waitFor(() => expect(result.current.items[0]?.status).toBe('error'))
    expect(result.current.items[0].error).toBe(PHOTO_PROCESS_FAILED_TEXT)
    expect(result.current.items[0].errorCode).toBe('rejected')
    expect(uploadWithProgress).not.toHaveBeenCalled()
  })

  it('a non-Error throw gets the same sentence and code', async () => {
    compressImage.mockRejectedValue('boom')
    const { result } = hook()
    await act(async () => { result.current.addFiles([file()]) })
    await waitFor(() => expect(result.current.items[0]?.status).toBe('error'))
    expect(result.current.items[0].error).toBe(PHOTO_PROCESS_FAILED_TEXT)
    expect(result.current.items[0].errorCode).toBe('rejected')
  })
})
