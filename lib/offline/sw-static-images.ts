// lib/offline/sw-static-images.ts
// Which requests the service worker keeps in its image cache. Import-free: app/sw.ts is bundled by scripts/pwa/build-sw.mjs, which
// has no "@/" alias.

export const STATIC_IMAGE_CACHE = 'static-images'

/** The app's own stored photos and videos (app/media). The worker never handles them: access is checked on every request. */
const isStoredMediaPath = (pathname: string) => pathname.startsWith('/media/')

export function isStaticImagePath(pathname: string): boolean {
  if (isStoredMediaPath(pathname)) return false
  return pathname.startsWith('/icons/') || /\.(png|jpe?g|svg|webp|gif|ico)$/i.test(pathname)
}

/** Remove any stored photo an earlier worker kept in the image cache. Best effort: it never rejects. */
export async function dropCachedStoredMedia(storage: Pick<CacheStorage, 'open'>): Promise<void> {
  try {
    const cache = await storage.open(STATIC_IMAGE_CACHE)
    const stored = (await cache.keys()).filter((request) => isStoredMediaPath(new URL(request.url).pathname))
    await Promise.all(stored.map((request) => cache.delete(request)))
  } catch {
    console.warn('sw activate: image cache clean-up failed')
  }
}
