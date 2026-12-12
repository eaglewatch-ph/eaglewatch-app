// app/dashboard/admin/clients/idof/hub-access.ts
//
// Server-side tab visibility for the IDOF hub. The hub mixes two sections —
// every tab is `clients` except Augmentation (`reports-admin`) — so an admin
// can be allowed into the hub yet denied the tab a link sent them to. The
// bare hub URL is the common case: three admin notifications
// (augmentation_closeout_summary, idof.accounting_notice,
// idof.paper_trail_nudge) link to /dashboard/admin/clients/idof, which is the
// clients-gated History tab.
import { redirect } from 'next/navigation'
import { getAdminAccess, canViewSection } from '@/lib/admin-rbac/access'
import { visibleTabs, type IdofTab } from './tabs'

export async function visibleHubTabs(): Promise<IdofTab[]> {
  const access = await getAdminAccess()
  return visibleTabs({
    clients: !!access && canViewSection(access, 'clients'),
    'reports-admin': !!access && canViewSection(access, 'reports-admin'),
  })
}

/**
 * Called by a tab's layout BEFORE its own `requireAdminSection(section)`: an
 * admin who cannot view this tab's section but can view another hub tab is
 * sent to that tab instead of being bounced to /dashboard. It never grants
 * anything — the layout's requireAdminSection stays the real gate, and it is
 * what still fires for an admin with no visible tab at all. No loop: the
 * target tab's section is one the admin can view, so its layout passes.
 *
 * Any PAGE under a hub tab that also self-gates (defence-in-depth, on top of
 * its layout's gate) must call this helper itself too, immediately before
 * its own requireAdminSection — a layout and its page render CONCURRENTLY in
 * Next, so the page's own redirect can otherwise win the race before the
 * layout's steer ever runs (see posts-vs-idof/page.tsx).
 */
export async function redirectToVisibleTabIfDenied(section: IdofTab['section']): Promise<void> {
  const tabs = await visibleHubTabs()
  if (tabs.length && !tabs.some((t) => t.section === section)) redirect(tabs[0].href)
}
