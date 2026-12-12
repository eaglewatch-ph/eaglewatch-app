// lib/http/redirect-digest.ts
// Reads a Next `redirect()` error. Pure (no `next/server`), so client code (the offline queue) can import it;
// route-guard.ts re-exports both for the route handlers that already do.

const REDIRECT_TYPES = new Set(['replace', 'push'])

/** The target url of a NEXT_REDIRECT error's digest — `NEXT_REDIRECT;<replace|push>;<url>;<status>;`
 *  (node_modules/next/dist/client/components/redirect.js) — or null for anything else. The url is
 *  everything between the type and the last two fields, so a ";" inside it survives. */
export function redirectUrlFromDigest(digest: unknown): string | null {
  if (typeof digest !== 'string') return null
  const parts = digest.split(';')
  if (parts.length < 5 || parts[0] !== 'NEXT_REDIRECT' || parts[parts.length - 1] !== '') return null
  if (!REDIRECT_TYPES.has(parts[1]) || !/^\d{3}$/.test(parts[parts.length - 2])) return null
  return parts.slice(2, -2).join(';') || null
}

/** True when `e` is a Next redirect() to this app's /login (a query string or hash is tolerated).
 *  Only a same-app path counts: `//host/login` and absolute urls are never the login page. */
export function isLoginRedirect(e: unknown): boolean {
  const digest = e && typeof e === 'object' ? (e as { digest?: unknown }).digest : undefined
  const url = redirectUrlFromDigest(digest)
  if (!url || !url.startsWith('/') || url.startsWith('//')) return false
  try {
    return new URL(url, 'http://app.invalid').pathname === '/login'
  } catch {
    return false
  }
}
