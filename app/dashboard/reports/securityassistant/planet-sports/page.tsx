import { redirect } from 'next/navigation'
import { requireSectionViewPage } from '@/lib/admin-rbac/require'

export const metadata = { title: 'Planet Sports' }


export default async function PlanetSportsIndex() {
  await requireSectionViewPage('reports-sa')
  redirect('/dashboard/reports/securityassistant/planet-sports/manpower')
}
