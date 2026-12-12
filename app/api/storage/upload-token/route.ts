// app/api/storage/upload-token/route.ts
//
// POST {} -> { ok: true, token, userId } | { ok: false } (401 when signed out). `userId` is the verified owner of the
// token: on a shared phone the client checks it against the account it is uploading for. Fallback token source for browser-direct
// uploads (lib/storage/upload-photo-xhr.ts). supabase-js's browser auth lock can hang forever on Android after the
// tab was backgrounded (token expired, refresh waits on a lock that never resolves), so `getSession()` never answers
// and the upload never starts. The cookie-based server client does not use that lock: it verifies the user and hands
// back the session's access token so the upload can proceed.
//
// A route handler, NOT a Server Action: Next runs every Server Action through ONE client queue, so a hung token
// request would sit in front of every later action, including the form's own Submit, and `withTimeout` cannot cancel
// it. A `fetch` can be aborted (lib/storage/upload-token-client.ts), and /api/ is NetworkOnly in app/sw.ts. The cost
// is the CSRF check Next gives actions for free, so the same guard as /api/training/* runs first.
import { createClient } from '@/lib/supabase/server'
import { json, rejectUnsafeRequest } from '@/lib/http/route-guard'

export const dynamic = 'force-dynamic'

// authz-ok: self-scoped — returns only the caller's OWN access token (the one already in their cookie), after
//   auth.getUser() verified it with Supabase Auth; no other user's data, no role-gated capability. CSRF: rejectUnsafeRequest below.
//   Rate limit: no per-user gate — read-only, called at most once per in-flight burst (single-flight client) and only when the browser's getSession() hangs; middleware.ts already turns a signed-out caller away before it gets here.
export async function POST(request: Request) {
  const blocked = rejectUnsafeRequest(request)
  if (blocked) return blocked
  try {
    const supabase = await createClient()
    // getUser() validates the JWT with Auth (and refreshes an expired one); never trust the cookie session alone.
    const { data: { user }, error } = await supabase.auth.getUser()
    if (error || !user) return json({ ok: false }, 401)
    const { data: { session } } = await supabase.auth.getSession()
    const token = session?.access_token
    return token ? json({ ok: true, token, userId: user.id }) : json({ ok: false }, 401)
  } catch (e) {
    console.error('[storage] upload-token route failed', e)
    return json({ ok: false }, 500)
  }
}
