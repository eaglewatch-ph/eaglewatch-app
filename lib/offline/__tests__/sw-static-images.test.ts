import { describe, expect, it, vi } from 'vitest'
import { dropCachedStoredMedia, isStaticImagePath } from '../sw-static-images'

describe('service worker image cache', () => {
  // Failure caught: the worker keeps a person's photo and shows it on a shared phone after sign-out, or stops caching app icons.
  it('takes icons and static images, never a stored photo or video', () => {
    for (const path of ['/icons/icon-192', '/logo.png', '/guides/admin/step-1.webp']) expect([path, isStaticImagePath(path)]).toEqual([path, true])
    for (const path of ['/media/photos/a/b.jpg', '/media/photos/a/b.jpg.thumb.jpg', '/media/videos/a/b.mp4']) {
      expect([path, isStaticImagePath(path)]).toEqual([path, false])
    }
  })

  // Failure caught: a photo an earlier worker cached survives the update, or a broken cache fails the worker's activation.
  it('drops only stored photos from the image cache, and never rejects', async () => {
    const urls = ['https://app.example.test/media/photos/a/b.jpg', 'https://app.example.test/logo.png']
    const deleted: string[] = []
    await dropCachedStoredMedia({ open: async () => ({
      keys: async () => urls.map((url) => ({ url })),
      delete: async (request: { url: string }) => { deleted.push(request.url); return true },
    }) as unknown as Cache })
    expect(deleted).toEqual([urls[0]])

    vi.spyOn(console, 'warn').mockImplementation(() => {})
    await expect(dropCachedStoredMedia({ open: async () => { throw new Error('quota') } })).resolves.toBeUndefined()
    vi.restoreAllMocks()
  })
})
