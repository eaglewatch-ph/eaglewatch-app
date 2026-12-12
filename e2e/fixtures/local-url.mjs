// e2e/fixtures/local-url.mjs
//
// The one "is this Supabase URL safe to seed against?" check every e2e admin() / seed guard shares. Plain .mjs so
// both the Playwright specs (TS) and node-run seed scripts (seed-db.mjs) can import it. Not a spec.
//
// The hostname is compared EXACTLY. The old per-file regex /^https?:\/\/(127\.0\.0\.1|localhost)/ was a prefix test,
// so http://localhost.evil.com and http://127.0.0.1.evil.com passed it.

const LOCAL_HOSTS = new Set(['127.0.0.1', 'localhost'])

/** @param {string | undefined | null} url */
function parse(url) {
  try {
    const u = new URL(String(url))
    return u.protocol === 'http:' || u.protocol === 'https:' ? u : null
  } catch {
    return null
  }
}

/**
 * True only for a local Supabase stack: http(s)://127.0.0.1[:port] or http(s)://localhost[:port].
 * @param {string | undefined | null} url
 */
export function isLocalSupabaseUrl(url) {
  const u = parse(url)
  return u !== null && LOCAL_HOSTS.has(u.hostname)
}

/**
 * Local stack, or a hosted preview project (`<ref>-preview.supabase.co`). For the seeds CI also runs against previews.
 * @param {string | undefined | null} url
 */
export function isLocalOrPreviewSupabaseUrl(url) {
  const u = parse(url)
  return u !== null && (LOCAL_HOSTS.has(u.hostname) || u.hostname.endsWith('-preview.supabase.co'))
}
