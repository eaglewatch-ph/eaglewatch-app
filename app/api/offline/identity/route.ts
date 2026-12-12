// app/api/offline/identity/route.ts
//
// GET -> getOfflineIdentity() (CachedIdentity | null). Fetched by the field-role
// PickerCacheSeeder (dashboard layout) on mount. A route handler, not a Server
// Action, for the reason in app/api/training/enrollment-sync/route.ts: an action
// dispatched while the page still streams makes React client-render every
// streamed boundary not yet revealed, and holds Next's single action queue in
// front of the guard's own Submit. Read-only, so GET: the browser does not let
// another origin read the response, and the service worker never caches /api/*
// (app/sw.ts).
import { getOfflineIdentity } from '@/lib/offline/offline-identity'
import { json } from '@/lib/http/route-guard'

export const dynamic = 'force-dynamic'

// authz-ok: self-scoped — getOfflineIdentity (lib/offline/offline-identity.ts) returns null without a session and reads only the caller's
//   own profile and employee row (employeeForUser) keyed to user.id; the prescribed-hours baseline it adds is the same for every user. Read-only GET.
export async function GET() {
  try {
    return json(await getOfflineIdentity())
  } catch (e) {
    console.error('[offline] identity route failed', e)
    return json({ error: 'Offline identity unavailable.' }, 500)
  }
}
