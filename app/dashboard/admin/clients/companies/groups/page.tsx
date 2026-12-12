import { createClient } from '@/lib/supabase/server'
import { requireAdmin } from '@/lib/auth'
import { getAdminAccess, canEditSection } from '@/lib/admin-rbac/access'
import MasterListShell from '@/components/master-lists/MasterListShell'
import ReadOnlyNotice from '@/components/master-lists/ReadOnlyNotice'
import { fetchAllRows } from '@/lib/dashboard/fetch-all-rows'
import ClientGroupsTable from './ClientGroupsTable'
import type { ClientGroup } from '@/types/master-lists'

export const metadata = { title: 'Client Groups' }
export const dynamic = 'force-dynamic'

// Gated by companies/layout.tsx (requireAdminSection('clients')); the actions re-check edit rights server-side.
export default async function ClientGroupsPage() {
  await requireAdmin()
  const access = await getAdminAccess()
  const canEdit = canEditSection(access, 'clients')
  const supabase = await createClient()
  // Full-table reads: PostgREST caps a plain select at 1,000 rows (hard rule h18), which would silently undercount.
  const [groupRows, clientRows] = await Promise.all([
    fetchAllRows<ClientGroup>(() => (supabase as any).from('client_groups').select('id, name').order('name')),
    fetchAllRows<{ client_group_id: string | null }>(() => (supabase as any).from('clients').select('id, client_group_id')),
  ])
  const counts: Record<string, number> = {}
  for (const c of clientRows) if (c.client_group_id) counts[c.client_group_id] = (counts[c.client_group_id] ?? 0) + 1
  const groups = groupRows.map((g) => ({ ...g, companies: counts[g.id] ?? 0 }))
  return (
    <MasterListShell
      title="Client Groups"
      description="Related companies grouped together (for example every Ayala company). A company belongs to at most one group."
      notice={canEdit ? undefined : <ReadOnlyNotice>Read-only — your classification can view client groups but not change them.</ReadOnlyNotice>}
    >
      <ClientGroupsTable groups={groups} canEdit={canEdit} />
    </MasterListShell>
  )
}
