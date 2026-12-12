import PlanetSportsTabBar from '@/components/nav/PlanetSportsTabBar'
import UirQueueSection from '../../uir/_section/QueueSection'
import { UIR_SECTIONS } from '@/lib/uir/sections'
import { requireSectionViewPage } from '@/lib/admin-rbac/require'
import { redirectSupervisorOnly } from '@/lib/uir/supervisor-only-redirect'

export const metadata = { title: 'Planet Sports — UIR Review' }

export const revalidate = 30

export default async function PlanetSportsUirQueuePage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>
}) {
  await requireSectionViewPage('reports-sa')
  await redirectSupervisorOnly() // a supervisor-only account has no SA scope: its own portal, not requireSaOrAdmin's error screen
  return (
    <UirQueueSection
      searchParams={searchParams}
      section={UIR_SECTIONS['planet-sports']}
      tabBar={<PlanetSportsTabBar />}
    />
  )
}
