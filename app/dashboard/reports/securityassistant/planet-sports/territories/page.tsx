// app/dashboard/reports/securityassistant/planet-sports/territories/page.tsx
//
// Planet Sports Territories = who covers which stores, with each SA's territory on a map. Same gates as the
// Dashboard (section view here, then friendly role redirect, SA-or-admin), applied by lib/sa-territories/page-data.ts (shared with
// the McDonald's page). ?region= / ?group= are client-only URL state
// (TerritoryClient reads and writes them shallow; the server loads every store whatever they say), as are the map
// toggles. ?proposal= IS read there (admin viewers only, it selects the proposal whose rows are loaded), so TerritoryClient
// navigates to change it. Same tool as the McDonald's page (its components, per-client config in lib/sa-territories/clients.ts).
// The Planet Sports stores have no mcdo_stores rows, so there is no McDo group facet. Home coordinates are loaded server-side only for a viewer who may see them (see lib/sa-territories/load.ts).
import PlanetSportsTabBar from '@/components/nav/PlanetSportsTabBar'
import { requireSectionViewPage } from '@/lib/admin-rbac/require'
import { PLANET_SPORTS_TERRITORY_CLIENT } from '@/lib/sa-territories/clients'
import { loadTerritoriesPage } from '@/lib/sa-territories/page-data'
import { getRequestTodayPHT } from '@/lib/datetime/request-now'
import TerritoryClient from '../../mcdonalds/territories/TerritoryClient'

const CLIENT = PLANET_SPORTS_TERRITORY_CLIENT

export const metadata = { title: 'Planet Sports Territories' }
export const dynamic = 'force-dynamic'

export default async function PlanetSportsTerritoriesPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>
}) {
  await requireSectionViewPage('reports-sa')
  const { data, proposalEditor } = await loadTerritoriesPage(CLIENT, searchParams)

  return (
    <>
      <PlanetSportsTabBar />
      <TerritoryClient data={data} client={CLIENT} proposalEditor={proposalEditor} today={getRequestTodayPHT()} />
    </>
  )
}
