// lib/safe-redirect.ts
// Validation for user-supplied "send me back here afterwards" paths (`?next=`).
//
// Same rule as `lib/settings/landing-options.ts:resolveLandingPath`: never
// redirect to a value that came from outside the app without validating it
// first — `redirect()` and `NextResponse.redirect()` both happily follow an
// absolute URL, so an unvalidated `next` is an open redirect (a phishing page
// on someone else's host, reached from a genuine eaglewatch.ph link).
//
// That file uses a curated whitelist because its input is one of ~11 known
// landing pages. This one can't: the accessibility gate intercepts ANY
// `/dashboard/*` deep link, so the destination is open-ended and we validate
// the shape instead.
//
// Pure module — no imports. `middleware.ts` runs on the edge runtime, which
// has no Node built-ins.

/** Longest `next` we'll round-trip. Real deep links are far shorter; anything
 *  longer is either noise or a payload, and neither deserves a redirect. */
const MAX_NEXT_LENGTH = 512

/** Every character legal in the path + query of a URL we ourselves generated:
 *  unreserved, sub-delims, the path/query delimiters, and `%` for encoding.
 *  An allowlist rather than a denylist so control characters (the CR/LF behind
 *  response splitting), raw spaces, and the backslash that some browsers
 *  normalise to `/` are all rejected without having to enumerate them. */
const SAFE_PATH_CHARS = /^[A-Za-z0-9._~:/?#\[\]@!$&'()*+,;=%-]+$/

/**
 * Normalise a caller-supplied `next` value to an in-app path we're willing to
 * redirect to, or `null` when it isn't one. Returns `pathname + search` (the
 * fragment is dropped — browsers never send it to the server anyway).
 *
 * Accepts only site-relative `/dashboard` paths, because that is the only
 * place the accessibility gate fires. Everything else — absolute URLs,
 * scheme-relative `//host`, traversal back out of `/dashboard` — is rejected
 * rather than repaired.
 */
export function sanitizeNextPath(raw: string | null | undefined): string | null {
  if (typeof raw !== 'string') return null
  const value = raw.trim()
  if (!value || value.length > MAX_NEXT_LENGTH) return null
  if (!SAFE_PATH_CHARS.test(value)) return null

  // Must be site-relative. "//host" and "///host" are scheme-relative (i.e.
  // external); anything carrying a scheme fails the leading-slash test.
  if (!value.startsWith('/') || value.startsWith('//')) return null

  // Resolve against a throwaway origin so "..", "." and percent-encoded
  // segments are normalised BEFORE the allowlist check — otherwise
  // "/dashboard/../../evil" would pass on the strength of its prefix alone.
  let url: URL
  try {
    url = new URL(value, 'http://localhost')
  } catch {
    return null
  }

  if (url.pathname !== '/dashboard' && !url.pathname.startsWith('/dashboard/')) return null

  return `${url.pathname}${url.search}`
}

/**
 * Set a query param on a path already validated by `sanitizeNextPath`. Used to
 * carry `?flash=` onto the destination without clobbering the deep link's own
 * query string.
 */
export function withQueryParam(path: string, key: string, value: string): string {
  const url = new URL(path, 'http://localhost')
  url.searchParams.set(key, value)
  return `${url.pathname}${url.search}`
}
