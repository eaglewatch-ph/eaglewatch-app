'use server'
import { getActivityStream } from '@/lib/dashboard/activity/load'
import { getAdminAccess } from '@/lib/admin-rbac/access'
import { isAdminRole } from '@/lib/roles'
import { canSeeClassification } from '@/lib/dashboard/rbac-visibility'
import { ACTIVITY_PAGE_SIZE, ACTIVITY_DRAWER_INITIAL } from '@/lib/dashboard/activity/types'
import type { ActivityEvent } from '@/lib/dashboard/activity/types'

// Admin-tier gate for both actions below. `getAdminAccess()` returns a
// non-null snapshot for ANY authenticated session, so `if (!access)` means
// "not signed in", never "not allowed" — the trap CLAUDE.md's action-authz
// rule names explicitly. The Activity Stream has no section key of its own
// (it is one of the unclassified standalone admin NavItems, and it spans
// every classification), so there is no canViewSection axis to apply here:
// the caller's real gate is the admin-tier check that both mount points use
// — app/dashboard/admin/activity/page.tsx and the admin layout that hosts
// ActivityDrawerHost, each `await requireAdmin()`. isAdminRole IS the
// predicate requireAdmin() asserts (lib/auth.ts:91), so gate parity holds by
// construction rather than by a copied role list.
//
// These are read-only actions, so they degrade the way their callers already
// degrade (an empty page / an error row) instead of throwing — the rule's
// read-only branch. The pre-existing canSeeClassification filter stays: it is
// the classification axis and it already returns false for a non-admin's empty
// `classifications`, but it only filtered the RESULT — the fourteen source
// queries in getActivityStream ran first for any signed-in caller.
async function activityAccess() {
  const access = await getAdminAccess()
  return access && isAdminRole(access.roles) ? access : null
}

export async function loadMoreActivity(beforeCursor: string): Promise<ActivityEvent[]> {
  const access = await activityAccess()
  if (!access) return []
  const { events } = await getActivityStream({ limit: ACTIVITY_PAGE_SIZE, beforeCursor })
  return events.filter((e) => canSeeClassification(access, e.classification))
}

export type RecentActivityResult = {
  events: ActivityEvent[]
  asOfMs: number
  error?: string
}

// First page for the Recent Activity drawer (layout-mounted, lazy on open).
// Same RBAC axis as loadMoreActivity / ActivityStreamCard. Degrades to an
// error string instead of throwing — the drawer shows a retry row.
export async function loadRecentActivity(): Promise<RecentActivityResult> {
  try {
    const access = await activityAccess()
    if (!access) return { events: [], asOfMs: Date.now() }
    const { events, asOfMs } = await getActivityStream({ limit: ACTIVITY_DRAWER_INITIAL })
    return {
      events: events.filter((e) => canSeeClassification(access, e.classification)),
      asOfMs,
    }
  } catch (e) {
    console.error('[activity] loadRecentActivity failed', e)
    return { events: [], asOfMs: Date.now(), error: 'Could not load activity.' }
  }
}
