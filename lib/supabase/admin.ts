// Server-only Supabase client backed by the service-role key. Bypasses RLS
// entirely — only import this from Server Actions, Route Handlers, or other
// server-only code that needs to write rows the caller can't reach via their
// own session (e.g. audit logs during a session swap).
//
// NEVER import this from a client component. The service-role key is one of
// the two most sensitive secrets in the project.
import { createClient, type SupabaseClient } from '@supabase/supabase-js'
import { cache } from 'react'

let cached: SupabaseClient | null = null

// Returns true when the env vars needed for admin (service-role) calls are
// present. Use this to short-circuit features that aren't usable without
// the service-role key — they should degrade gracefully rather than crash.
export function hasAdminClient(): boolean {
  return !!(process.env.NEXT_PUBLIC_SUPABASE_URL && process.env.SUPABASE_SERVICE_ROLE_KEY)
}

export function createAdminClient(): SupabaseClient {
  if (cached) return cached
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY
  if (!url) throw new Error('NEXT_PUBLIC_SUPABASE_URL is not set')
  if (!key) throw new Error('SUPABASE_SERVICE_ROLE_KEY is not set')
  cached = createClient(url, key, {
    auth: { persistSession: false, autoRefreshToken: false },
  })
  return cached
}

const ACTOR_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

// The super admin behind the CURRENT request's session when it is an impersonated one: the signed `ew_impersonator` claim of the session
// token, taken from getClaims() (which verifies the token with the auth server), and only when that token's sub is `actorId`. Never from
// request input. null outside a request (cron) or for a plain session. A FAILED lookup (auth error or throw) INSIDE a request throws instead: the write
// would otherwise commit under the impersonated user alone (the backup cookie is browser-controlled, so it cannot be the signal). One lookup per request and actor.
export const verifiedImpersonatorId = cache(async (actorId: string): Promise<string | null> => {
  try {
    const { createClient: createSessionClient } = await import('@/lib/supabase/server')
    const { data, error } = await (await createSessionClient()).auth.getClaims()
    if (error) throw error
    const claims = data?.claims as { sub?: unknown; ew_impersonator?: unknown } | undefined
    const imp = claims?.ew_impersonator
    return claims?.sub === actorId && typeof imp === 'string' && ACTOR_UUID_RE.test(imp) ? imp : null
  } catch {
    // No request scope (cron / background / after()): Next's cookies() throws synchronously, there is no session to lose, so no impersonator.
    const { cookies } = await import('next/headers')
    try {
      await cookies()
    } catch {
      return null
    }
  }
  // Inside a request a failed lookup fails closed (outside the probe's catch on purpose).
  throw new Error('Could not verify the signed-in session; the edit was not saved.')
})

// A service-role client that tells the database WHO the signed-in person behind the write is: every request it makes carries the
// `x-ew-actor` header, which the employees edit-history trigger reads (only under the verified service role) so the entry says
// "edited by <actorId>" instead of a bare service-role write. Uncached ON PURPOSE: the cached createAdminClient() stays header-free,
// so a cron / unattended path can never inherit a previous request's actor. `actorId` must come from the caller's own gate
// (requireAdmin() / requireSectionEdit() / getAuthUser()), never from request input.
export function createAdminClientAs(actorId: string): SupabaseClient {
  if (!ACTOR_UUID_RE.test(actorId)) throw new Error('createAdminClientAs needs the signed-in user id (a uuid) from the caller\'s gate')
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY
  if (!url) throw new Error('NEXT_PUBLIC_SUPABASE_URL is not set')
  if (!key) throw new Error('SUPABASE_SERVICE_ROLE_KEY is not set')
  // An impersonated session also forwards the verified impersonator as `x-ew-impersonator` (read by the trigger only under the service role,
  // next to x-ew-actor), so the entry keeps both identities. The lookup is async, so it rides on the client's fetch.
  const impersonatorFetch: typeof fetch = async (input, init) => {
    const impersonator = await verifiedImpersonatorId(actorId)
    if (!impersonator) return fetch(input, init)
    const headers = new Headers(init?.headers)
    headers.set('x-ew-impersonator', impersonator)
    return fetch(input, { ...init, headers })
  }
  return createClient(url, key, {
    auth: { persistSession: false, autoRefreshToken: false },
    global: { headers: { 'x-ew-actor': actorId }, fetch: impersonatorFetch },
  })
}
