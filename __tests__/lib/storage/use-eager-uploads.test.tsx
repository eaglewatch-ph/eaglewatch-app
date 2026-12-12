import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { act, renderHook, waitFor } from '@testing-library/react'

vi.mock('@/lib/compress-image', () => ({ compressImage: async (f: File) => f }))

let resolveUpload: ((r: { ok: true; url: string } | { ok: false; error: string }) => void) | null = null
let lastOnProgress: ((f: number) => void) | undefined
const uploadWithProgress = vi.fn((_file: File, opts: { onProgress?: (f: number) => void }) => {
  lastOnProgress = opts.onProgress
  return new Promise((res) => { resolveUpload = res })
})
vi.mock('@/lib/storage/upload-photo-xhr', () => ({ uploadWithProgress: (...a: unknown[]) => uploadWithProgress(...(a as [File, never])) }))

import { draftKey, readDraft, writeDraft } from '@/lib/forms/draft-storage'
import { useEagerUploads } from '@/lib/storage/use-eager-uploads'

const opts = { bucket: 'photos' as const, folder: 'uir', userId: 'u1', multiple: true }
function jpg(name = 'a.jpg') { return new File([new Uint8Array([1])], name, { type: 'image/jpeg' }) }

beforeEach(() => {
  localStorage.clear()
  vi.stubGlobal('URL', { ...URL, createObjectURL: () => 'blob:x', revokeObjectURL: () => {} })
})
afterEach(() => { vi.unstubAllGlobals(); vi.clearAllMocks(); resolveUpload = null })

describe('useEagerUploads', () => {
  it('adds → uploading → done, exposes url + pending flips false', async () => {
    const { result } = renderHook(() => useEagerUploads(opts))
    await act(async () => { result.current.addFiles([jpg()]) })
    await waitFor(() => expect(result.current.items[0]?.status).toBe('uploading'))
    expect(result.current.pending).toBe(true)
    await act(async () => { lastOnProgress?.(0.4) })
    await waitFor(() => expect(result.current.items[0]?.progress).toBeCloseTo(0.4))
    await act(async () => { resolveUpload!({ ok: true, url: 'https://x/photos/uir/u1/1.jpg' }) })
    await waitFor(() => expect(result.current.items[0]?.status).toBe('done'))
    expect(result.current.urls).toEqual(['https://x/photos/uir/u1/1.jpg'])
    expect(result.current.pending).toBe(false)
  })

  it('marks error on failure and retry re-uploads', async () => {
    const { result } = renderHook(() => useEagerUploads(opts))
    await act(async () => { result.current.addFiles([jpg()]) })
    await waitFor(() => expect(result.current.items[0]?.status).toBe('uploading'))
    await act(async () => { resolveUpload!({ ok: false, error: 'boom' }) })
    await waitFor(() => expect(result.current.items[0]?.status).toBe('error'))
    expect(result.current.hasError).toBe(true)
    const id = result.current.items[0].id
    await act(async () => { result.current.retry(id) })
    await waitFor(() => expect(result.current.items[0]?.status).toBe('uploading'))
  })

  it('single mode replaces the prior item', async () => {
    const { result } = renderHook(() => useEagerUploads({ ...opts, multiple: false }))
    await act(async () => { result.current.addFiles([jpg('one.jpg')]) })
    await act(async () => { resolveUpload!({ ok: true, url: 'u-one' }) })
    await act(async () => { result.current.addFiles([jpg('two.jpg')]) })
    expect(result.current.items).toHaveLength(1)
    expect(result.current.items[0].name).toBe('two.jpg')
  })

  it('remove drops the item and clears the url', async () => {
    const { result } = renderHook(() => useEagerUploads(opts))
    await act(async () => { result.current.addFiles([jpg()]) })
    await act(async () => { resolveUpload!({ ok: true, url: 'u' }) })
    const id = result.current.items[0].id
    await act(async () => { result.current.remove(id) })
    expect(result.current.items).toHaveLength(0)
    expect(result.current.urls).toEqual([])
  })

  it('persists finished urls to the draft key and rehydrates them', async () => {
    const key = draftKey('guard-uir', 'u1') + ':photos'
    const { result, unmount } = renderHook(() => useEagerUploads({ ...opts, draftKey: key }))
    await act(async () => { result.current.addFiles([jpg()]) })
    await act(async () => { resolveUpload!({ ok: true, url: 'https://x/photos/uir/u1/keep.jpg' }) })
    await waitFor(() => expect(readDraft(key)?.data.urls).toEqual(['https://x/photos/uir/u1/keep.jpg']))
    unmount()
    const { result: r2 } = renderHook(() => useEagerUploads({ ...opts, draftKey: key }))
    await waitFor(() => expect(r2.current.items[0]?.status).toBe('done'))
    expect(r2.current.urls).toEqual(['https://x/photos/uir/u1/keep.jpg'])
  })

  it('does not wipe an existing draft on a fresh mount before interaction', async () => {
    const key = draftKey('guard-uir', 'u1') + ':photos'
    writeDraft(key, { urls: ['https://x/photos/uir/u1/pre.jpg'] }, Date.now())
    renderHook(() => useEagerUploads({ ...opts, draftKey: key }))
    await waitFor(() => {})
    expect(readDraft(key)?.data.urls).toEqual(['https://x/photos/uir/u1/pre.jpg'])
  })

  it('rejects a file over maxBytes, but accepts it when maxBytes is raised', async () => {
    function big(name = 'clip.mp4', type = 'video/mp4') {
      return new File([new Uint8Array(5 * 1024 * 1024)], name, { type }) // 5 MB
    }
    const { result: r1 } = renderHook(() =>
      useEagerUploads({ bucket: 'videos', folder: 'incidents/video', userId: 'u1', multiple: true, skipCompression: true }))
    await act(async () => { r1.current.addFiles([big()]) })
    await waitFor(() => expect(r1.current.items[0]?.status).toBe('error'))
    expect(uploadWithProgress).not.toHaveBeenCalled()

    const { result: r2 } = renderHook(() =>
      useEagerUploads({ bucket: 'videos', folder: 'incidents/video', userId: 'u1', multiple: true, skipCompression: true, maxBytes: 50 * 1024 * 1024 }))
    await act(async () => { r2.current.addFiles([big()]) })
    await waitFor(() => expect(r2.current.items[0]?.status).toBe('uploading'))
  })

  it('photos bucket: rejects a disallowed file type before uploading', async () => {
    const { result } = renderHook(() => useEagerUploads({ ...opts, skipCompression: true }))
    const txt = new File([new Uint8Array([1])], 'notes.txt', { type: 'text/plain' })
    await act(async () => { result.current.addFiles([txt]) })
    await waitFor(() => expect(result.current.items[0]?.status).toBe('error'))
    expect(result.current.items[0].error).toContain("isn't allowed")
    expect(uploadWithProgress).not.toHaveBeenCalled()
  })

  it('photos bucket: accepts a PDF and a type-less .heic (type derived from the name)', async () => {
    const { result } = renderHook(() => useEagerUploads({ ...opts, skipCompression: true }))
    const pdf = new File([new Uint8Array([1])], 'letter.pdf', { type: 'application/pdf' })
    const heic = new File([new Uint8Array([1])], 'IMG_1.heic', { type: '' })
    await act(async () => { result.current.addFiles([pdf, heic]) })
    await waitFor(() => expect(uploadWithProgress).toHaveBeenCalledTimes(2))
    expect(result.current.items.map((i) => i.status)).toEqual(['uploading', 'uploading'])
  })

  it('photos bucket: a small GIF/BMP/AVIF (passed through by the compressor) reaches the upload, SVG does not', async () => {
    const { result } = renderHook(() => useEagerUploads({ ...opts, skipCompression: true }))
    const gif = new File([new Uint8Array([1])], 'anim.gif', { type: 'image/gif' })
    const bmp = new File([new Uint8Array([1])], 'scan.bmp', { type: '' })
    const avif = new File([new Uint8Array([1])], 'p.avif', { type: 'image/avif' })
    await act(async () => { result.current.addFiles([gif, bmp, avif]) })
    await waitFor(() => expect(uploadWithProgress).toHaveBeenCalledTimes(3))
    expect(result.current.items.map((i) => i.status)).toEqual(['uploading', 'uploading', 'uploading'])

    uploadWithProgress.mockClear()
    const { result: r2 } = renderHook(() => useEagerUploads({ ...opts, skipCompression: true }))
    const svg = new File([new Uint8Array([1])], 'x.svg', { type: 'image/svg+xml' })
    await act(async () => { r2.current.addFiles([svg]) })
    await waitFor(() => expect(r2.current.items[0]?.status).toBe('error'))
    expect(r2.current.items[0].error).toContain("isn't allowed")
    expect(uploadWithProgress).not.toHaveBeenCalled()
  })

  it('the videos bucket is not subject to the photo type check', async () => {
    const { result } = renderHook(() =>
      useEagerUploads({ bucket: 'videos', folder: 'v', userId: 'u1', skipCompression: true }))
    await act(async () => { result.current.addFiles([new File([new Uint8Array([1])], 'c.mp4', { type: 'video/mp4' })]) })
    await waitFor(() => expect(result.current.items[0]?.status).toBe('uploading'))
  })
})
