import { createClient } from '@/lib/supabase/server'
import { getAuthUser, getMyActiveRoles } from '@/lib/auth'
import { redirect } from 'next/navigation'
import SACriticalIncidentForm from './SACriticalIncidentForm'
import { requireSectionViewPage, requireSectionEdit } from '@/lib/admin-rbac/require'
import { canFileCi } from '@/lib/critical-incidents/filing-role'
import ShellOwnerGate from '@/components/offline/ShellOwnerGate'

export const metadata = { title: 'New Critical Incident' }


export default async function NewSACriticalIncidentPage() {
  await requireSectionViewPage('reports-sa')
  const supabase = await createClient()
  const user = await getAuthUser()
  if (!user) redirect('/login')
  // Same rule as gateCiFiling — a supervisor or guard who follows an old link
  // lands on the list instead of a form whose submit would be refused.
  if (!canFileCi(await getMyActiveRoles()) || !(await requireSectionEdit('reports-sa')).ok) {
    redirect('/dashboard/reports/securityassistant/critical-incident')
  }

  const { data: detachmentRows } = await supabase
    .from('detachments')
    .select('id, name, city, area')
    .neq('status', 'terminated')
    .order('name')
  const detachments = (detachmentRows ?? []) as {
    id: string; name: string; city: string | null; area: string | null
  }[]

  return (
    <ShellOwnerGate userId={user.id}>
      <div className="p-6">
        <h1 className="text-xl font-bold text-gray-900 mb-1">Critical Incident Report</h1>
        <p className="text-sm text-gray-500 mb-6">Report 4: Submit a critical incident for supervisor and admin review.</p>
        <SACriticalIncidentForm detachments={detachments} userId={user.id} />
      </div>
    </ShellOwnerGate>
  )
}
