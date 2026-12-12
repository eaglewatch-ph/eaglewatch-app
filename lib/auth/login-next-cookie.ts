// lib/auth/login-next-cookie.ts
// The return path of a Google sign-in (#3368). It rides in a short-lived cookie instead of the OAuth `redirectTo` query: a
// query string only survives if Supabase's redirect allowlist accepts it, and a rejected redirect falls back to the Site URL.
// The browser writes it (LoginButton), /auth/callback reads and expires it. Pure module, no imports.

export const LOGIN_NEXT_COOKIE = 'ew_login_next'
/** Scoped to the one route that reads it, so it is never sent with any other request. */
export const LOGIN_NEXT_COOKIE_PATH = '/auth/callback'
const LOGIN_NEXT_MAX_AGE_SECONDS = 600

/** `document.cookie` assignment that stores `next` (already sanitised), or clears the cookie when there is none. */
export function loginNextCookieWrite(next: string | null, secure: boolean): string {
  const attrs = `Path=${LOGIN_NEXT_COOKIE_PATH}; SameSite=Lax${secure ? '; Secure' : ''}`
  if (!next) return `${LOGIN_NEXT_COOKIE}=; Max-Age=0; ${attrs}`
  return `${LOGIN_NEXT_COOKIE}=${encodeURIComponent(next)}; Max-Age=${LOGIN_NEXT_MAX_AGE_SECONDS}; ${attrs}`
}

/** The raw (still unsanitised) value from a request's Cookie header, or null. */
export function readLoginNextCookie(cookieHeader: string | null): string | null {
  if (!cookieHeader) return null
  for (const part of cookieHeader.split(';')) {
    const eq = part.indexOf('=')
    if (eq === -1 || part.slice(0, eq).trim() !== LOGIN_NEXT_COOKIE) continue
    try {
      return decodeURIComponent(part.slice(eq + 1).trim()) || null
    } catch {
      return null
    }
  }
  return null
}
