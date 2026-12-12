// Which hosts a server-side fetch may reach under staging. Pure (edge-safe).
//
// Off staging everything is allowed (no-op). Under staging the answer is an allowlist, so a future outbound provider
// is blocked with no new code. Under staging with a config problem everything is denied (fail closed).
import { appUrlHost, canonicalHost, isStaging, stagingConfigProblem, type StagingEnv } from './flag'
import { SUPABASE_JWKS_REF } from '@/lib/supabase/jwks'

const ALWAYS_ALLOWED_HOSTS = new Set(['challenges.cloudflare.com', 'localhost', '127.0.0.1'])
// Sentry ingest, one label deep (o123.ingest.sentry.io), never a bare suffix match on the attacker's side.
const SENTRY_SUFFIXES = ['.ingest.sentry.io', '.ingest.us.sentry.io']

/** The live project's PUBLIC storage objects: the app stores full live public URLs, and server-side renderers
 *  (PDFs) fetch them. Read-only by construction: GET/HEAD and this path prefix only. */
const LIVE_PUBLIC_STORAGE_PREFIX = '/storage/v1/object/public/'

/** Hosts that can send a message to a person or write into someone's sheet or form. STAGING_EXTRA_OUTBOUND_HOSTS cannot admit these. */
const NEVER_ALLOWED_HOSTS = new Set([
  'api.resend.com', 'api.semaphore.co', 'forms.office.com', 'forms.microsoft.com', 'forms.cloud.microsoft', 'sheets.googleapis.com',
])

function extraHosts(env: StagingEnv): string[] {
  return (env.STAGING_EXTRA_OUTBOUND_HOSTS ?? '').split(/[,\s]+/).map((h) => canonicalHost(h.trim())).filter(Boolean)
}

/**
 * @param method the effective HTTP method of THIS request (every redirect hop re-asks with its own method).
 */
export function isOutboundAllowed(
  url: string | URL,
  opts: { method?: string } = {},
  env: StagingEnv = process.env,
): boolean {
  if (!isStaging(env)) return true
  if (stagingConfigProblem(env) !== null) return false

  let u: URL
  try {
    u = url instanceof URL ? url : new URL(url)
  } catch {
    return false
  }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') return false
  const host = canonicalHost(u.hostname)
  const method = (opts.method ?? 'GET').toUpperCase()

  // The LIVE project: read-only access to public storage objects, nothing else.
  if (host === `${SUPABASE_JWKS_REF}.supabase.co`) {
    return (method === 'GET' || method === 'HEAD') && u.pathname.startsWith(LIVE_PUBLIC_STORAGE_PREFIX)
  }

  // Absolute: checked before every exception below (a mistyped APP_URL must not re-admit a provider).
  if (NEVER_ALLOWED_HOSTS.has(host)) return false

  const ref = env.STAGING_SUPABASE_REF!.trim().toLowerCase()
  if (host === `${ref}.supabase.co` || host === `${ref}.storage.supabase.co`) return true
  if (host === appUrlHost(env)) return true
  if (ALWAYS_ALLOWED_HOSTS.has(host)) return true
  if (SENTRY_SUFFIXES.some((s) => host.endsWith(s) && host.length > s.length)) return true
  return extraHosts(env).includes(host)
}
