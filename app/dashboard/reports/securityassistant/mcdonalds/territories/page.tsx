// app/dashboard/reports/securityassistant/mcdonalds/territories/page.tsx
//
// McDonald's Territories = who covers which stores, with each SA's territory on a map. Same gates as the
// Dashboard (section view here, then friendly role redirect, SA-or-admin), applied by lib/sa-territories/page-data.ts (shared with
// the Planet Sports page). ?region= / ?group= are client-only URL state
// (TerritoryClient reads and writes them shallow; the server loads every store whatever they say), as are the map
// toggles. ?proposal= IS read there (admin viewers only, it selects the proposal whose rows are loaded), so TerritoryClient
// navigates to change it. Home coordinates are loaded server-side only for a viewer who may see them (see lib/sa-territories/load.ts).
import McDonaldsTabBar from '@/components/nav/McDonaldsTabBar'
import { requireSectionViewPage } from '@/lib/admin-rbac/require'
import { MCDO_TERRITORY_CLIENT } from '@/lib/sa-territories/clients'
import { loadTerritoriesPage } from '@/lib/sa-territories/page-data'
import { getRequestTodayPHT } from '@/lib/datetime/request-now'
import TerritoryClient from './TerritoryClient'

const CLIENT = MCDO_TERRITORY_CLIENT

export const metadata = { title: "McDonald's Territories" }
export const dynamic = 'force-dynamic'

export default async function McDonaldsTerritoriesPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>
}) {
  await requireSectionViewPage('reports-sa')
  const { data, proposalEditor } = await loadTerritoriesPage(CLIENT, searchParams)

  return (
    <>
      <McDonaldsTabBar />
      <TerritoryClient data={data} client={CLIENT} proposalEditor={proposalEditor} today={getRequestTodayPHT()} />
    </>
  )
}
