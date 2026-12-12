import { createServerClient } from '@supabase/ssr'
import { cookies, headers } from 'next/headers'
import type { Database } from '@/types/database'

type CookieToSet = { name: string; value: string; options?: { maxAge?: number; expires?: Date | number | string } }

// A cookie write that only removes: empty value, Max-Age 0, or an expiry in the past.
function isDeletion({ value, options }: CookieToSet): boolean {
  if (value === '') return true
  if (options?.maxAge === 0) return true
  const expires = options?.expires
  if (expires === undefined) return false
  const ms = expires instanceof Date ? expires.getTime() : new Date(expires).getTime()
  return Number.isFinite(ms) && ms <= Date.now()
}

// Next sends a server action's own request with a `next-action` header.
async function isServerActionRequest(): Promise<boolean> {
  try {
    return (await headers()).has('next-action')
  } catch {
    return false
  }
}

/**
 * Server-side Supabase client bound to the request cookies.
 *
 * `allowSessionClear` lets a pure cookie-deletion write through inside a server action. Only
 * a deliberate sign-out needs it (see signOutAction); everything else leaves it off.
 */
export async function createClient(opts?: { allowSessionClear?: boolean }) {
  const cookieStore = await cookies()
  const inServerAction = await isServerActionRequest()

  return createServerClient<Database>(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!,
    {
      cookies: {
        getAll() {
          return cookieStore.getAll()
        },
        setAll(cookiesToSet) {
          // #2034: when the session was revoked server-side, `auth.getUser()` fails and auth-js
          // `_removeSession()` deletes the auth cookie through this setAll. Next treats a cookie
          // write inside a server action as a mutation and re-renders the current page into the
          // action reply; that page's own auth gate then redirects to /login (NEXT_REDIRECT next
          // to our EW_SIGNED_OUT digest) and the client router follows it, unmounting the form
          // the signed-out note was meant to protect. Skipping a pure-deletion write is harmless:
          // the action already answered signed-out, and the next page load's gate redirects.
          // Mixed sets (a refresh writing a new token and dropping surplus chunks) still apply.
          if (
            inServerAction &&
            !opts?.allowSessionClear &&
            cookiesToSet.length > 0 &&
            cookiesToSet.every(isDeletion)
          ) {
            return
          }
          try {
            cookiesToSet.forEach(({ name, value, options }) =>
              cookieStore.set(name, value, options)
            )
          } catch {
            // Server Component context — ignore, middleware handles refresh
          }
        },
      },
    }
  )
}
