// lib/moved-address.ts
//
// The URL a guard leaving the old address goes to (#397): the identity check at /dashboard/moved on the new
// address, carrying the page they were on (`to`) and the tag of the account that left (`who`,
// lib/auth/account-tag.ts). Built by components/NewAddressBanner.tsx, read by app/dashboard/moved/page.tsx.
// Pure and client-safe.

import { EWIAPP_HOST } from '@/lib/app-host'
import { sanitizeNextPath } from '@/lib/safe-redirect'

export const MOVED_PATH = '/dashboard/moved'

export function movedUrl(pathname: string, search: string, who: string | null): string {
  const build = (to: string) => {
    const url = new URL(MOVED_PATH, `https://${EWIAPP_HOST}`)
    url.searchParams.set('to', to)
    if (who) url.searchParams.set('who', who)
    return url
  }
  // A signed-out guard goes through /login?next=<this URL>, which drops what sanitizeNextPath refuses (too long):
  // the page without its query always fits.
  const full = build(pathname + search)
  return (sanitizeNextPath(full.pathname + full.search) ? full : build(pathname)).href
}

/** The check page's own path + query, for a sign-in that must come back to it. */
export function movedReturnPath(to: string, who: string): string {
  const dest = new URL(to, 'http://localhost')
  const url = new URL(movedUrl(dest.pathname, dest.search, who))
  return `${url.pathname}${url.search}`
}

/** True when `path` (already through sanitizeNextPath) is the check page itself. */
export function isMovedCheck(path: string | null): boolean {
  return !!path && new URL(path, 'http://localhost').pathname === MOVED_PATH
}

/** `to` as the check page may follow it: an in-app path, never the check page itself. */
export function movedDestination(to: unknown): string {
  const path = typeof to === 'string' ? sanitizeNextPath(to) : null
  if (!path) return '/dashboard'
  const { pathname } = new URL(path, 'http://localhost')
  return pathname.replace(/\/+$/, '') === MOVED_PATH ? '/dashboard' : path
}
