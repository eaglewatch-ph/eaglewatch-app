import { requireSectionViewPage } from '@/lib/admin-rbac/require'
import CriticalIncidentList from './CriticalIncidentList'

export const metadata = { title: 'Critical Incidents' }
// Sending an incident email from this page reads its files first: CI_EMAIL_ACTION_MAX_SECONDS (lib/critical-incidents).
export const maxDuration = 300

export default async function SACriticalIncidentListPage() {
  await requireSectionViewPage('reports-sa')
  return CriticalIncidentList()
}
