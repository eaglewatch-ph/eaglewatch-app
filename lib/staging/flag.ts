// The staging flag and its config sanity check. Pure (no Node built-ins): middleware runs on the edge runtime.
//
// Staging is a separate Supabase project plus a Vercel `staging` custom environment. Everything under lib/staging
// is a no-op unless the deploy says it is staging, through TWO independent signals (APP_ENV, which we set, and
// VERCEL_TARGET_ENV, which Vercel sets for a custom environment), so one forgotten variable cannot switch the
// guards off. Exactly one of the two saying "staging" is a config problem and fails closed.
import { EWIAPP_HOST, VERCEL_HOST } from '@/lib/app-host'
import { SUPABASE_JWKS_REF } from '@/lib/supabase/jwks'

/** The live app host. Public (it is the address people type), so it may be named for a fail-closed check. */
export const LIVE_APP_HOST = EWIAPP_HOST
/** Every address the live app answers on (the office host and Vercel's default one). */
const LIVE_APP_HOSTS: readonly string[] = [EWIAPP_HOST, VERCEL_HOST]

/** `process.env`, or a plain object in tests. */
export type StagingEnv = Record<string, string | undefined>

const STAGING = 'staging'

export function isStaging(env: StagingEnv = process.env): boolean {
  return env.APP_ENV === STAGING || env.VERCEL_TARGET_ENV === STAGING
}

/** True for an https: URL (the service-role key must never go out over plaintext). */
function isHttps(raw: string | undefined | null): boolean {
  if (!raw) return false
  try {
    return new URL(raw).protocol === 'https:'
  } catch {
    return false
  }
}

/** Canonical host: lowercase, with ONE trailing DNS dot stripped (`api.semaphore.co.` is the same name as `api.semaphore.co`). */
export function canonicalHost(host: string): string {
  const h = host.toLowerCase()
  return h.endsWith('.') ? h.slice(0, -1) : h
}

/** Canonical host of an absolute URL, or null when it is missing or not a URL. */
export function hostOf(raw: string | undefined | null): string | null {
  if (!raw) return null
  try {
    return canonicalHost(new URL(raw).hostname)
  } catch {
    return null
  }
}

/** The staging deploy's own app host (APP_URL, else NEXT_PUBLIC_APP_URL), or null. */
export function appUrlHost(env: StagingEnv = process.env): string | null {
  return hostOf(env.APP_URL || env.NEXT_PUBLIC_APP_URL)
}

export const STAGING_PROBLEM_CODES = [
  'flag_mismatch',
  'staging_ref_missing',
  'supabase_url_mismatch',
  'staging_ref_is_live',
  'app_url_missing',
  'app_url_is_live',
] as const
export type StagingProblemCode = (typeof STAGING_PROBLEM_CODES)[number]

/**
 * Under staging: a constant problem code when the config is inconsistent, else null. Off staging: always null.
 * Catches a staging deploy accidentally given live's URL and keys.
 */
export function stagingConfigProblem(env: StagingEnv = process.env): StagingProblemCode | null {
  if (!isStaging(env)) return null
  if (env.APP_ENV !== STAGING || env.VERCEL_TARGET_ENV !== STAGING) return 'flag_mismatch'
  const ref = env.STAGING_SUPABASE_REF?.trim().toLowerCase()
  if (!ref) return 'staging_ref_missing'
  if (!isHttps(env.NEXT_PUBLIC_SUPABASE_URL) || hostOf(env.NEXT_PUBLIC_SUPABASE_URL) !== `${ref}.supabase.co`) return 'supabase_url_mismatch'
  if (ref === SUPABASE_JWKS_REF) return 'staging_ref_is_live'
  // BOTH variables: link builders read one or the other (and some fall back to the live address when it is unset).
  const appHosts = [hostOf(env.APP_URL), hostOf(env.NEXT_PUBLIC_APP_URL)]
  if (appHosts.some((h) => !h)) return 'app_url_missing'
  if (appHosts.some((h) => h && LIVE_APP_HOSTS.includes(h))) return 'app_url_is_live'
  return null
}
