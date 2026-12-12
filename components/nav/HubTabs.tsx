import { getAdminAccess, canEditSection } from '@/lib/admin-rbac/access'
import { canSeeSectionLink } from '@/lib/admin-rbac/require'
import { HUBS, visibleHubTabs, type HubId } from '@/lib/nav/hubs'
import HubTabBar from './HubTabBar'

/** Server wrapper a hub's layout renders above its pages (lib/nav/hubs.ts).
 *  Gating stays with the layout/pages (requireAdminSection and each page's own
 *  guard); this only decides which tabs to show, by the same section rule the
 *  sidebar applies. Render it AFTER the layout's gate so a request that fails
 *  the gate never gets this far. */
export default async function HubTabs({ hub }: { hub: HubId }) {
  const access = await getAdminAccess()
  const tabs = visibleHubTabs(HUBS[hub].tabs, { canView: (k) => canSeeSectionLink(access, k), canEdit: (k) => canEditSection(access, k) })
  if (!tabs.length) return null
  return <HubTabBar label={HUBS[hub].label} tabs={tabs} />
}
