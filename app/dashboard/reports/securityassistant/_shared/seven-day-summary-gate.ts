// Who may see the 7th-Day Duty monthly summary, for the page and the Excel download alike: the same gate as the 7th-Day Duty tab (reports-sa view,
// then the matrix). Server-only. It redirects a viewer it turns away.
import 'server-only'
import { redirect } from 'next/navigation'
import { getAuthUser } from '@/lib/auth'
import { getCurrentUserRoles } from '@/lib/settings/get-display-prefs'
import { canEditSection, canViewSection, getAdminAccess } from '@/lib/admin-rbac/access'
import { requireSectionViewPage } from '@/lib/admin-rbac/require'
import { sevenDayRights } from '@/lib/seven-day/rights'

export async function requireSevenDaySummaryViewer() {
  await requireSectionViewPage('reports-sa')
  const user = await getAuthUser()
  if (!user) redirect('/login')
  const roles = await getCurrentUserRoles()
  const access = await getAdminAccess()
  // Viewing does not depend on the feature switch, so the write side of the matrix is left closed.
  const rights = sevenDayRights({ roles, viewSA: canViewSection(access, 'reports-sa'), editSA: canEditSection(access, 'reports-sa'), active: false })
  if (!rights.canView) redirect('/dashboard')
  return { roles, access }
}
