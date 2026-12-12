// A refresh/lookup that failed because the auth SERVICE is down (network error / 5xx) is an outage, not a sign-out.
// auth-js surfaces these as AuthRetryableFetchError (status 0 on network failure, or the 5xx status).
export function isTransientAuthError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false
  const { name, status } = error as { name?: string; status?: number }
  if (name === 'AuthRetryableFetchError') return true
  return typeof status === 'number' && (status === 0 || status >= 500)
}

// Positive evidence that the session is gone, as auth-js reports it: no session at all (AuthSessionMissingError), or the
// auth API answering 401/403/404 (a revoked session is 403 session_not_found, a deleted user 404 user_not_found, a rejected
// token 401 bad_jwt). Everything else is NOT evidence: a non-JSON 500/429 or a Cloudflare 52x arrives as AuthUnknownError with
// no status, a JSON 429 as AuthApiError 429, and a null user with a null error says nothing. A live user must never be
// signed out by an incident, so those stay 'unknown'.
const REVOKED_CODES = new Set(['session_not_found', 'user_not_found', 'bad_jwt'])
export function isRevokedSessionError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false
  const { name, status, code } = error as { name?: string; status?: number; code?: string }
  if (name === 'AuthSessionMissingError') return true
  if (name !== 'AuthApiError') return false
  return status === 401 || status === 403 || status === 404 || (typeof code === 'string' && REVOKED_CODES.has(code))
}

/** The Supabase auth cookie of ANY project (`sb-<ref>-auth-token`, or one chunk of it): what the login-clearing paths delete. */
export const AUTH_COOKIE_NAME = /^sb-.+-auth-token(\.\d+)?$/

/**
 * Is this cookie THIS project's auth cookie? supabase-js stores the session under `sb-<first hostname label of the project
 * URL>-auth-token` (split into numbered `.N` chunks when large), so an unrelated project's `sb-*-auth-token` cookie on the
 * same host does not count. An unreadable URL falls back to the any-project pattern (it can only make "had a cookie" truer).
 */
export function isProjectAuthCookie(name: string, supabaseUrl: string | undefined = process.env.NEXT_PUBLIC_SUPABASE_URL): boolean {
  let key: string
  try {
    key = `sb-${new URL(supabaseUrl ?? '').hostname.split('.')[0]}-auth-token`
  } catch {
    return AUTH_COOKIE_NAME.test(name)
  }
  return name === key || (name.startsWith(`${key}.`) && /^\d+$/.test(name.slice(key.length + 1)))
}

// A refresh that failed because the stored refresh token is gone for good: auth-js reports it as AuthApiError 400 with one of
// these codes (a really revoked session reaches the middleware this way, not as AuthSessionMissingError).
const LOST_REFRESH_CODES = new Set(['refresh_token_not_found', 'refresh_token_already_used', 'session_expired', 'user_banned'])

/**
 * Server-confirmed lost session, for a caller that must tell "signed out for good" from "could not tell" (the offline guide
 * route answers 401 `session-lost` for it; anything weaker is a 503). Only AuthSessionMissingError or an auth API
 * error carrying a SESSION-specific code counts. A bare status never does: a code-less 401/403/404 can come from the JWKS
 * endpoint or a gateway and says nothing about the user's session. A JSON 429, an AuthUnknownError or a null answer are not
 * evidence either. Neither 401 from that route changes a cookie or deletes
 * the phone's saved copy; the phone side latches the rejected session (markSignedOutLatch with the 401's sessionId, lib/offline/notices.ts) so useSessionOwnerState closes admission for it.
 */
export function isSessionLostError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false
  const { name, code } = error as { name?: string; code?: string }
  if (name === 'AuthSessionMissingError') return true
  return name === 'AuthApiError' && typeof code === 'string' && (REVOKED_CODES.has(code) || LOST_REFRESH_CODES.has(code))
}

// Same budget as updateSession's token refresh: past it the answer is 'unknown', never a hang.
const LIVE_CHECK_TIMEOUT_MS = Number(process.env.MIDDLEWARE_AUTH_TIMEOUT_MS) || 5000

export type LiveSession = 'live' | 'dead' | 'unknown'

type GetUserClient = {
  auth: { getUser: () => Promise<{ data: { user: unknown | null } | null; error: unknown }> }
}

/**
 * Ask the auth service (not the JWT) whether this request's session still exists. Routine verification is local
 * (getClaims), so a session revoked server-side stays "signed in" until its access token expires; the /login branch of
 * the middleware calls this once so a revoked session can be cleared there (#2034). `unknown` = the service did not
 * answer (down, slow, threw, rate-limited, or said nothing conclusive): the caller keeps its normal behaviour and must never treat it as dead.
 */
export async function checkSessionLive(supabase: GetUserClient): Promise<LiveSession> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    const timeout = new Promise<LiveSession>((resolve) => { timer = setTimeout(() => resolve('unknown'), LIVE_CHECK_TIMEOUT_MS) })
    const lookup = supabase.auth.getUser().then(({ data, error }): LiveSession => {
      if (data?.user) return 'live'
      return isRevokedSessionError(error) ? 'dead' : 'unknown'
    })
    return await Promise.race([lookup, timeout])
  } catch {
    return 'unknown'
  } finally {
    if (timer) clearTimeout(timer)
  }
}
