// components/nav/GuardMovementTabBarLive.tsx
import GuardMovementTabBar from './GuardMovementTabBar'
import GuardMovementFilterChips from './GuardMovementFilterChips'
import { readNavCounts } from '@/lib/nav/nav-counts'
import { countOutGuardsNeedingAction } from '@/lib/nav/extra-counts'
import { getAdminAccess, canEditSection } from '@/lib/admin-rbac/access'

/**
 * Server wrapper that seeds GuardMovementTabBar with live badge counts
 * (Queue · pending movements, Out Guards · "N need action"). The badges
 * then keep themselves current client-side via LiveCountBadge. Drop-in
 * replacement for <GuardMovementTabBar /> on the Guard Movement subsystem
 * pages (PR8c). The "Out Guards" badge counts the same guards as the tracker's
 * "Needs action" group (countOutGuardsNeedingAction, orange); the dashboard
 * overdue ANOMALY is a separate, alert-coloured surface.
 */
export default async function GuardMovementTabBarLive({
  today,
}: {
  // Server-computed (todayPHT()) by each of the eight pages that render this
  // bar — forwarded to GuardMovementFilterChips. Never derive from
  // todayPHT() on the client, or the server HTML and the device clock can
  // disagree and fail hydration.
  today: string
}) {
  // Resolved here rather than threaded from each of the eight pages that
  // render this bar: getAdminAccess() is React-cache()'d per request, so this
  // costs nothing extra, and the Import tab's visibility stays owned by the
  // one component that renders it (same shape as RenewalsTab.tsx).
  const [nav, outGuards, access] = await Promise.all([
    readNavCounts(),
    countOutGuardsNeedingAction(),
    getAdminAccess(),
  ])
  return (
    <>
      <GuardMovementTabBar
        counts={{ pendingMovements: nav.pendingMovements, outGuardsNeedAction: outGuards }}
        showImport={canEditSection(access, 'deployment')}
        showHeld={access?.isSuperAdmin === true}
      />
      {/* Active-filter chips (detachment + search) carried across tabs. */}
      <GuardMovementFilterChips today={today} />
    </>
  )
}
