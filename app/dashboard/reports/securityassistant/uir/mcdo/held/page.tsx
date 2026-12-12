import { redirect } from 'next/navigation'
import McDonaldsTabBar from '@/components/nav/McDonaldsTabBar'
import { requireSaOrAdminPage } from '@/lib/auth'
import { canViewSection, getAdminAccess } from '@/lib/admin-rbac/access'
import { requireSectionEdit, requireSectionViewPage } from '@/lib/admin-rbac/require'
import { WIDE_PAGE } from '@/lib/ui/page-width'
import { cn } from '@/lib/utils'
import { MCDO_ADMIN_PATHS, MCDO_SA_PATHS, heldHref, parsePageParam } from '@/lib/mcdo-form/routes'
import HeldView from './HeldView'
import { loadHeld } from './load-held'

export const metadata = { title: 'Held McDo reports' }

export default async function McDoHeldPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>
}) {
  await requireSectionViewPage('reports-sa')
  const access = await requireSaOrAdminPage()
  const sp = await searchParams

  // An admin who can see the reports-admin section lives on the admin Held tab; the reason filter and page carry over.
  const adminAccess = await getAdminAccess()
  if (adminAccess && canViewSection(adminAccess, 'reports-admin')) {
    redirect(heldHref(MCDO_ADMIN_PATHS.held, typeof sp.reason === 'string' ? sp.reason : null, parsePageParam(sp.page)))
  }

  const data = await loadHeld(sp)
  const canEdit = (await requireSectionEdit('reports-sa')).ok   // the check every Held action enforces; a read-only admin sees the controls off
  return (
    <div className="flex flex-col min-h-dvh">
      <McDonaldsTabBar />
      <div className={cn(WIDE_PAGE, 'py-6 space-y-4')}>
        <div>
          <h1 className="text-2xl font-bold text-gray-900">Held McDo reports</h1>
          <p className="mt-0.5 text-sm text-gray-500">
            These approved reports are not sent to McDo yet. Fix the cause (or confirm the McDo type) and they move on by themselves.
          </p>
        </div>
        <HeldView data={data} basePath={MCDO_SA_PATHS.held} isAdmin={access.isAdmin} canEdit={canEdit} />
      </div>
    </div>
  )
}
