import { requireSectionViewPage } from '@/lib/admin-rbac/require'
import CriticalIncidentList from './CriticalIncidentList'

export const metadata = { title: 'Critical Incidents' }

export default async function SACriticalIncidentListPage() {
  await requireSectionViewPage('reports-sa')
  return CriticalIncidentList()
}
