// lib/cmdk/pin-consumers.ts
//
// Which routes render the viewer's pins on the SERVER, and so go stale when the
// Cmd-K palette unpins a site (client-side listeners — the star on a site page,
// the detachments map — hear the pins-changed event instead and need no
// refresh). A refresh re-runs every server component on the page, so it is
// done only where it pays: not on every admin page the palette opens over.
//
//  - /dashboard/admin                      the Launchpad "My Sites" panel
//  - /dashboard/admin/clients/detachments  the list (`?my_sites=1` filter); exact,
//                                          not the detail or map sub-routes

const PIN_CONSUMER_PATHS: ReadonlySet<string> = new Set([
  '/dashboard/admin',
  '/dashboard/admin/clients/detachments',
])

export function isPinConsumerPath(pathname: string | null | undefined): boolean {
  if (!pathname) return false
  const p = pathname.length > 1 ? pathname.replace(/\/+$/, '') : pathname
  return PIN_CONSUMER_PATHS.has(p)
}
