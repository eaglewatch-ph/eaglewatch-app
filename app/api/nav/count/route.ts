// app/api/nav/count/route.ts
//
// GET /api/nav/count?key=<LiveCountKey> -> { count }. The in-place refresh read
// of <LiveCountBadge>, a route handler instead of the Server Action it used to be
// (refreshNavCount): an action goes through the App Router's single action
// queue, duplicates a page's unrevealed streamed parts when dispatched mid-stream
// and is invalidated by every deploy (Sentry EWIAPP-D). Read-only, so GET; the
// service worker never caches /api/* (app/sw.ts) and the answer is `no-store`.
//
// Admin-only, like the action it replaces (the nav items these badges decorate
// only render for admins; the one exception, sevenDayPending, is below), and active: a deactivated or pending profile is refused. A non-admin or signed-out caller gets a JSON 403 —
// never requireAdmin()'s redirect, which a fetch would follow and parse as HTML.
//
// STRICT: a database error is a 500, never `{ count: 0 }`. A confident 0 would
// make a failing read look like "nothing pending" and the badge would hide itself;
// a 500 lets the badge keep its last number, mark itself stale and retry.
import { json } from '@/lib/http/route-guard'
import { isLiveCountKey, readLiveCount } from '@/lib/nav/nav-count'
import type { UserRole } from '@/types/auth'
import { getAdminAccess } from '@/lib/admin-rbac/access'
import { buildNavViewer } from '@/lib/nav/build-viewer'
import { visibleBadgeSources } from '@/lib/nav/visibility'
import { isArrivalSoundoffGloballyEnabled } from '@/lib/deployment-soundoff/enabled'
import { isGuardGuideEnabled } from '@/lib/guard-guide/enabled'

export const dynamic = 'force-dynamic'

export async function GET(request: Request) {
  let key: string | null = null
  try {
    // ONE access snapshot decides everything below (admin gate, roles, sections), so a profile that changes between
    // two reads can never be authorised by the stale one. A deactivated or pending profile reads as a non-admin there
    // (roles [], mirrors is_active_user()): middleware only enforces status under /dashboard, not on this /api path.
    const access = await getAdminAccess()
    const url = new URL(request.url)
    key = url.searchParams.get('key')

    // The one count an SA reads too (the 7th-Day Duty tab's badge): any ACTIVE profile may ask, because the count comes from the caller's own
    // session (RLS-scoped, 0 for anyone with nothing to act on), never from the service role. Optional ?client= narrows it to one client's tab.
    if (key === 'sevenDayPending') {
      if (!access?.isActive) return json({ error: 'Forbidden.' }, 403)
      const client = url.searchParams.get('client')
      if (client !== null && client !== 'mcdonalds' && client !== 'planet-sports') return json({ error: 'Bad request.' }, 400)
      return json({ count: await readLiveCount(key, { sevenDayClient: client }) })
    }

    if (!access?.isAdmin) return json({ error: 'Forbidden.' }, 403)
    if (!isLiveCountKey(key)) return json({ error: 'Bad request.' }, 400)

    // Section gate for EVERY key (#2637): the count is served only to an admin who sees the nav link / tab that shows
    // it, by the sidebar's own predicate (visibleBadgeSources), never a total from a section they are denied.
    const viewer = buildNavViewer({
      roles: access.roles as UserRole[],
      access,
      arrivalEnabled: isArrivalSoundoffGloballyEnabled(),
      guideEnabled: isGuardGuideEnabled(),
    })
    if (!visibleBadgeSources(viewer).has(key)) return json({ error: 'Forbidden.' }, 403)

    return json({ count: await readLiveCount(key) })
  } catch (e) {
    console.error('[nav-count] route read failed', { kind: key, error: e })
    return json({ error: 'Count unavailable.' }, 500)
  }
}
