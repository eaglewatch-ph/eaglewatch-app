// lib/offline/sw-offline-fallback.ts
// Which failed navigations get the precached /offline page. Import-free: app/sw.ts is bundled by scripts/pwa/build-sw.mjs,
// which has no "@/" alias.

/** Every page navigation except /apply and below: /offline shows guard report forms, which mean nothing to an applicant. */
export function offlineFallbackMatcher({ request }: { request: Pick<Request, 'destination' | 'mode' | 'url'> }): boolean {
  if (request.destination !== 'document' && request.mode !== 'navigate') return false
  const { pathname } = new URL(request.url)
  return pathname !== '/apply' && !pathname.startsWith('/apply/')
}
