import PlanetSportsTabBar from '@/components/nav/PlanetSportsTabBar'
import UirComplianceSection from '../../../uir/_section/ComplianceSection'
import { UIR_SECTIONS } from '@/lib/uir/sections'
import { requireSectionViewPage } from '@/lib/admin-rbac/require'
import { redirectSupervisorOnly } from '@/lib/uir/supervisor-only-redirect'

export const metadata = { title: 'Planet Sports — UIR Compliance' }

export const revalidate = 30

export default async function PlanetSportsUirCompliancePage({
  searchParams,
}: {
  searchParams: Promise<{ date?: string }>
}) {
  await requireSectionViewPage('reports-admin')
  await redirectSupervisorOnly() // a supervisor-only account has no SA scope: its own portal, not requireSaOrAdmin's error screen
  return (
    <UirComplianceSection
      searchParams={searchParams}
      section={UIR_SECTIONS['planet-sports']}
      tabBar={<PlanetSportsTabBar />}
    />
  )
}
