import CriticalIncidentList from '@/app/dashboard/reports/securityassistant/critical-incident/CriticalIncidentList'
import { PORTAL_BASE, PORTAL_SCOPE_KEYS } from '@/components/nav/portal-nav-config'
import { requireSupervisorOrAdminPage } from '@/lib/auth'

export const metadata = { title: 'My Critical Incidents' }

export const dynamic = 'force-dynamic'

/** My Critical Incidents inside the portal frame: the portal gate here, then the SA page's own gates in the list. */
export default async function SupervisorCriticalIncidentsPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | undefined>>
}) {
  await requireSupervisorOrAdminPage()
  const params = await searchParams
  const scoped = PORTAL_SCOPE_KEYS.some((k) => params[k])
  return (
    <CriticalIncidentList
      incidentsHref={`${PORTAL_BASE}/critical-incidents`}
      sheetParam="case"
      note={scoped ? 'The site and supervisor picked above do not filter this list.' : undefined}
    />
  )
}
