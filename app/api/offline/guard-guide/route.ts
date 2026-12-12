// app/api/offline/guard-guide/route.ts
//
// GET -> the signed-in viewer's own Guard Guide payload (sections, the contacts they use, profile) for the phone's saved
// offline copy (#2428). A route handler, not a Server Action, for the reason in ../identity/route.ts.
//
// Contract (the phone's GuideOfflineSeeder reads it; middleware.ts gives the signed-out cases their own answers):
//   200 JSON + ETag     the payload            304 (empty)      the phone's If-None-Match still matches: renew the copy
//   403                 confirmed denial       503              anything uncertain: keep the copy
//   401 never comes from here: only middleware answers it: {"error":"session-lost","sessionId":<string>} for a session the auth
//       service CONFIRMED lost (sessionId = the session_id claim of the request's own rejected token; a confirmed loss whose token
//       names no session is a 503, never an id-less 401: the phone then gets no denial signal, so its offline admission (PR 1b)
//       must itself REFUSE whenever the cookie's session id is unreadable, e.g. this app's own impersonation tokens carry no
//       session_id (lib/impersonation/jwt.ts); lib/offline/session-cookie.ts already requires that of session-bound callers),
//       {"error":"signed-out"} for a
//       request with no auth cookie of this project. NEITHER changes a cookie or deletes the phone's saved copy (a background read
//       must not expire a cookie the next account may now own). The phone side (lib/offline/guide-store.ts) answers a `session-lost`
//       401 by closing ONLY the guide for that session: the cookie still names the owner, so the owner check alone would stay open,
//       and an in-memory note is lost on a reload, so the phone records a DURABLE per-session denial (safe-storage, keyed by that
//       session id, surviving reload and offline reopen; the owner's saved row is deleted when storage refuses it), tells its other
//       tabs, and the guide's admission refuses while the cookie's session id is that one. It sets NO sign-out latch: the other
//       offline gates (report forms, the queue) stay open, since a background guide check must not unmount a report being typed.
//       A new session id (even for the same user) is unaffected.
// Every answer is `Cache-Control: private, no-store` + `Vary: Cookie`: per-user guide content must never sit in a shared
// or HTTP cache. Reads only If-None-Match; nothing in the request chooses the audience. Error bodies are constant.
import { buildGuideOfflinePayload, etagMatches, guideEtag } from '@/lib/guard-guide/offline-payload'

export const dynamic = 'force-dynamic'

const BASE_HEADERS = { 'Cache-Control': 'private, no-store', Vary: 'Cookie' }

function unavailable(status: 403 | 503): Response {
  return Response.json({ error: 'unavailable' }, { status, headers: BASE_HEADERS })
}

// authz-ok: self-scoped — buildGuideOfflinePayload (lib/guard-guide/offline-payload.ts) reads the caller's own session (getAuthUser),
//   the GUARD_GUIDE_ENABLED switch, getAdminAccess (active profile + the reports-guard section gate through canShowGuideLink), and only the
//   caller's own employee row; the audience comes from those, never from the request. Read-only GET.
export async function GET(req: Request): Promise<Response> {
  try {
    const result = await buildGuideOfflinePayload()
    switch (result.kind) {
      case 'allowed': {
        const body = JSON.stringify(result.payload)
        const etag = guideEtag(body)
        const headers = { ...BASE_HEADERS, ETag: etag }
        if (etagMatches(req.headers.get('if-none-match'), etag)) return new Response(null, { status: 304, headers })
        return new Response(body, { status: 200, headers: { ...headers, 'Content-Type': 'application/json' } })
      }
      case 'denied':
        return unavailable(403)
      // Middleware already confirmed a signed-in user, so a null user here is a race, never evidence of a lost session.
      case 'unauthenticated':
      case 'unknown':
        return unavailable(503)
    }
  } catch {
    console.error('[guard-guide] offline route failed')
    return unavailable(503)
  }
}
