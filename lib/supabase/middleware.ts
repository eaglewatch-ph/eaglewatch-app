import { createServerClient } from '@supabase/ssr'
import { NextResponse, type NextRequest } from 'next/server'
import type { Database } from '@/types/database'
import { authStorageKey, decodeSessionId } from '@/lib/offline/session-cookie'
import { verificationJwks } from '@/lib/staging/verification-jwks'
import { isProjectAuthCookie, isSessionLostError, isTransientAuthError } from './live-session'

// How long updateSession may wait on the auth path before the request fails
// fast with a 503 instead of hanging into Vercel's 25s function timeout.
// The only network call left on this path is the token refresh (~once per
// user per hour) — routine verification is local and takes microseconds.
const AUTH_TIMEOUT_MS = Number(process.env.MIDDLEWARE_AUTH_TIMEOUT_MS) || 5000

export type MiddlewareUser = { id: string; email: string | null }

export type UpdateSessionResult = {
  supabaseResponse: NextResponse
  user: MiddlewareUser | null
  /** True when the VERIFIED token carries a non-empty `ew_impersonator` claim: an admin viewing as this user. */
  impersonated: boolean
  supabase: ReturnType<typeof createServerClient<Database>>
  /** True when the auth service is unreachable/degraded (timeout or 5xx on
   *  token refresh). Distinct from `user: null` (genuinely signed out) so the
   *  caller can fail fast with a 503 instead of bouncing users to /login. */
  authOutage: boolean
  /** True only when there is no user AND the request carried this project's auth cookie AND the auth service confirmed the
   *  session gone (isSessionLostError). A null answer with cookies present, a 429, a status-less or code-less error is NOT lost.
   *  Used by the offline guide route to answer 401 `session-lost` (no cookie changes) instead of 503. */
  sessionLost: boolean
  /** True when there is no user and the original request carried none of this project's auth cookies. Not a confirmed lost
   *  session (another tab can be mid cookie-rewrite): the offline guide route answers it 401 `signed-out` (no cookie changes). */
  signedOut: boolean
  /** With `sessionLost`: the `session_id` claim of the REJECTED request's own access token (read before the SDK touches the
   *  cookies), or null when unreadable (middleware then answers 503, not a 401). The 401 hands it to the phone so its sign-out latch binds to that session only. */
  lostSessionId: string | null
}

class AuthTimeoutError extends Error {
  constructor(ms: number) {
    super(`auth verification exceeded ${ms}ms`)
    this.name = 'AuthTimeoutError'
  }
}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new AuthTimeoutError(ms)), ms)
    promise.then(
      (v) => { clearTimeout(timer); resolve(v) },
      (e) => { clearTimeout(timer); reject(e) },
    )
  })
}

/** The `session_id` claim of the access token in the request's own auth cookie (unverified; only ever echoed back to that caller). */
function rejectedSessionId(cookieHeader: string): string | null {
  try {
    return decodeSessionId(cookieHeader, authStorageKey(process.env.NEXT_PUBLIC_SUPABASE_URL!))
  } catch {
    return null
  }
}

export async function updateSession(request: NextRequest): Promise<UpdateSessionResult> {
  // Read BEFORE the client exists: @supabase/ssr deletes a dead session's cookies by setting them to '' on request.cookies.
  const hadAuthCookie = request.cookies.getAll().some((c) => isProjectAuthCookie(c.name))
  const cookieHeader = request.headers.get('cookie') ?? ''
  let supabaseResponse = NextResponse.next({ request })

  const supabase = createServerClient<Database>(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!,
    {
      cookies: {
        getAll() {
          return request.cookies.getAll()
        },
        setAll(cookiesToSet) {
          cookiesToSet.forEach(({ name, value }) =>
            request.cookies.set(name, value)
          )
          supabaseResponse = NextResponse.next({ request })
          cookiesToSet.forEach(({ name, value, options }) =>
            supabaseResponse.cookies.set(name, value, options)
          )
        },
      },
    }
  )

  // Local JWT verification (getClaims + static JWKS) instead of getUser():
  // the ES256 signature is checked in-process via WebCrypto, so routine
  // requests no longer depend on the Supabase Auth service at all. getClaims
  // still refreshes the session first when the access token is expiring —
  // that refresh is the one remaining network call, bounded by the timeout.
  try {
    const { data, error } = await withTimeout(
      supabase.auth.getClaims(undefined, { jwks: verificationJwks() }),
      AUTH_TIMEOUT_MS,
    )
    if (error && isTransientAuthError(error)) {
      return { supabaseResponse, supabase, user: null, impersonated: false, authOutage: true, sessionLost: false, signedOut: false, lostSessionId: null }
    }
    const claims = data?.claims
    const user = claims?.sub ? { id: claims.sub, email: claims.email ?? null } : null
    const impersonator: unknown = claims?.ew_impersonator
    const impersonated = !!user && typeof impersonator === 'string' && impersonator !== ''
    const sessionLost = !user && hadAuthCookie && isSessionLostError(error)
    return {
      supabaseResponse,
      supabase,
      user,
      impersonated,
      authOutage: false,
      sessionLost,
      signedOut: !user && !hadAuthCookie,
      lostSessionId: sessionLost ? rejectedSessionId(cookieHeader) : null,
    }
  } catch (err) {
    if (err instanceof AuthTimeoutError || isTransientAuthError(err)) {
      return { supabaseResponse, supabase, user: null, impersonated: false, authOutage: true, sessionLost: false, signedOut: false, lostSessionId: null }
    }
    throw err
  }
}
