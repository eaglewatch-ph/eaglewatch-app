import { redirect } from 'next/navigation'
import UirTabBar from '@/components/nav/UirTabBar'
import { requireSaOrAdminPage } from '@/lib/auth'
import { canViewSection, getAdminAccess } from '@/lib/admin-rbac/access'
import { requireSectionViewPage } from '@/lib/admin-rbac/require'
import { createClient } from '@/lib/supabase/server'
import { countFranchise } from '@/lib/mcdo-form/franchise-load'
import { loadMcdoProgress } from '@/lib/mcdo-form/progress'
import { MCDO_ADMIN_PATHS, MCDO_SA_PATHS } from '@/lib/mcdo-form/routes'
import { UIR_SECTIONS } from '@/lib/uir/sections'
import { WIDE_PAGE } from '@/lib/ui/page-width'
import McdoProgressView from './McdoProgressView'

export const metadata = { title: 'McDo UIR Stats' }
export const dynamic = 'force-dynamic'

/**
 * The SA's own-stores, read-only view of the McDo backlog progress (spec 6.5). Same gate as the other UIR SA pages
 * (reports-admin section view + SA/admin), so each SA sees counts for their own UIR scope. An admin who can see the reports-admin
 * section lives on the admin Progress tab and is sent there. The loader fails closed: a failed scope lookup throws to the
 * reports error boundary instead of widening the view.
 */
export default async function McdoSendingProgressPage() {
  await requireSectionViewPage('reports-sa')
  const access = await requireSaOrAdminPage()
  const adminAccess = await getAdminAccess()
  if (adminAccess && canViewSection(adminAccess, 'reports-admin')) redirect(MCDO_ADMIN_PATHS.progress)
  const view = await loadMcdoProgress({ access })
  // The franchise line (and its link) only for a non-admin caller: an admin-tier caller who cannot view reports-admin falls through to here
  // but is refused on the SA franchise address, so a count would lead nowhere. Same session scope as the list.
  const franchise = access.isAdmin ? null : await countFranchise(await createClient())
  return (
    <>
      <UirTabBar isAdmin={access.isAdmin} section={UIR_SECTIONS.mcdonalds} />
      <div className={WIDE_PAGE}>
        <McdoProgressView view={view} heldPath={MCDO_SA_PATHS.held} franchise={franchise} franchisePath={MCDO_SA_PATHS.franchise} standalone />
      </div>
    </>
  )
}
