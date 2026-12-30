import { requireSupervisorOrAdminPage } from '@/lib/auth'
import SupervisorsPortalHeader from '@/components/nav/SupervisorsPortalHeader'
import SupervisorsPortalTabBar from '@/components/nav/SupervisorsPortalTabBar'
import SupervisorsPortalBottomBar from '@/components/nav/SupervisorsPortalBottomBar'
import { PortalBadgeProvider } from '@/components/nav/PortalBadgeProvider'
import RecentsTracker from '@/components/dashboard/launchpad/RecentsTracker'
import LayoutOverflowWatch from '@/components/monitoring/LayoutOverflowWatch'
import { sectionTitle } from '@/lib/tab-title'
import { createClient } from '@/lib/supabase/server'
import { PORTAL_BASE, guideHiddenPaths } from '@/components/nav/portal-nav-config'
import { getAdminAccess } from '@/lib/admin-rbac/access'
import { canShowGuideLink } from '@/lib/guard-guide/link-visibility'

export const metadata = { title: sectionTitle('Supervisors Portal') }


export const dynamic = 'force-dynamic'

export default async function SupervisorsPortalLayout({
  children,
}: {
  children: React.ReactNode
}) {
  const access = await requireSupervisorOrAdminPage()
  // Admins poll the badge count in NULL-scope mode (RLS already shows them
  // everything), so their ~638-detachment scope never needs to serialize
  // into the RSC payload just to restate a filter RLS enforces anyway. While
  // previewing a supervisor (?view=) the provider counts that supervisor's
  // sites, from the same `supervisors` array the header gets.
  const detachmentIds = access.isAdmin ? [] : access.detachments.map((d) => d.id)
  // The guide rule is NOT part of hiddenPortalTabs: its early returns (admin, no detachments, failed read)
  // fail visible for the inspections tab, and must not decide a link to a page this viewer may not open.
  const [inspectionHidden, adminAccess] = await Promise.all([hiddenPortalTabs(access), getAdminAccess()])
  const hiddenTabPaths = [...inspectionHidden, ...guideHiddenPaths(canShowGuideLink(access.roles, adminAccess))]

  return (
    <PortalBadgeProvider
      userId={access.userId}
      detachmentIds={detachmentIds}
      isAdmin={access.isAdmin}
      supervisors={access.isAdmin ? access.supervisors : undefined}
    >
      <RecentsTracker />
      <LayoutOverflowWatch surface="supervisors-portal" />
      {/* Nothing in the portal may make the WHOLE page wider than the window:
          a supervisor's home once opened scrolled ~500px sideways, header and
          cards cut off (the cause: TabBadge's sr-only text — fixed there).
          Wide tables already scroll inside their own boxes; `clip` (not
          `hidden`) creates no scroll container, so sticky headers and columns
          inside keep working. `relative` makes this box the containing block
          for absolute descendants too — without it an absolute element sails
          straight past the clip, which is exactly how the badge escaped.
          LayoutOverflowWatch reports anything that still gets out. */}
      <div className="relative min-w-0 overflow-x-clip">
        <SupervisorsPortalHeader
          detachments={access.detachments}
          supervisors={access.supervisors}
          clients={access.clients}
          isAdmin={access.isAdmin}
          isSupervisor={access.isSupervisor}
          userId={access.userId}
        />
        <SupervisorsPortalTabBar hiddenTabPaths={hiddenTabPaths} />
        {/* Mobile content clears the fixed bottom bar with comfortable breathing
            room (the bar itself is ~4.25rem + safe area; we pad to 6rem + safe area
            so the last list section never sits cramped under / behind the nav).
            Desktop unaffected. */}
        <div className="pb-[calc(6rem+env(safe-area-inset-bottom))] md:pb-0">
          {children}
        </div>
      </div>
      <SupervisorsPortalBottomBar hiddenTabPaths={hiddenTabPaths} />
    </PortalBadgeProvider>
  )
}

/**
 * Tabs a supervisor has no use for. Post inspections are opt-in per detachment
 * (an admin sets them up under Reports → Post Inspections) and most sites
 * never are — a supervisor with none enabled got a tab that only ever said
 * "not set up". Admins always see every tab: they are the ones who set it up.
 * The route itself stays reachable (and still explains itself) for a link.
 */
async function hiddenPortalTabs(access: { isAdmin: boolean; detachmentIds: string[] }): Promise<string[]> {
  if (access.isAdmin || access.detachmentIds.length === 0) return []
  const supabase = await createClient()
  const { data, error } = await (supabase as any)
    .from('inspection_configs')
    .select('detachment_id')
    .eq('enabled', true)
    // wide-scope-ok: a non-admin supervisor's own detachments (≤26)
    .in('detachment_id', access.detachmentIds)
    .limit(1)
  // A failed read must not hide a tab someone may need — fail visible.
  if (error) return []
  return (data ?? []).length > 0 ? [] : [`${PORTAL_BASE}/inspections`]
}
