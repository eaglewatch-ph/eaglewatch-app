import PlanetSportsTabBar from '@/components/nav/PlanetSportsTabBar'
import UirApprovedSection from '../../../uir/_section/ApprovedSection'
import { UIR_SECTIONS } from '@/lib/uir/sections'
import { requireSectionViewPage } from '@/lib/admin-rbac/require'
import { redirectSupervisorOnly } from '@/lib/uir/supervisor-only-redirect'

export const metadata = { title: 'Planet Sports — Approved UIRs' }

export const revalidate = 30

export default async function PlanetSportsApprovedUirPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>
}) {
  await requireSectionViewPage('reports-admin')
  await redirectSupervisorOnly() // a supervisor-only account has no SA scope: its own portal, not requireSaOrAdmin's error screen
  return (
    <UirApprovedSection
      searchParams={searchParams}
      section={UIR_SECTIONS['planet-sports']}
      tabBar={<PlanetSportsTabBar />}
    />
  )
}
