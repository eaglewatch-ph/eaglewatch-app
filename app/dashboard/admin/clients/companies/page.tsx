import Link from 'next/link'
import { createClient } from '@/lib/supabase/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { requireAdmin } from '@/lib/auth'
import { canEditSection, canViewSection } from '@/lib/admin-rbac/access'
import { requireAdminSection } from '@/lib/admin-rbac/require'
import MasterListShell from '@/components/master-lists/MasterListShell'
import ReadOnlyNotice from '@/components/master-lists/ReadOnlyNotice'
import ClientsTable from './ClientsTable'
import { loadHeadSasByClient } from './load-head-sas'
import { fetchAllRows } from '@/lib/dashboard/fetch-all-rows'
import type { Client, ClientGroup } from '@/types/master-lists'
import { cn } from '@/lib/utils'
import { TAP_MD } from '@/lib/ui/tap-target'

export const metadata = { title: 'Companies' }

// ClientsTable reads `?client=<id>` (useSearchParams) to seed a deep-linked
// edit form — matches the `force-dynamic` precedent on other admin list pages
// whose client child reads search params (e.g. website-leads, employees/list).
export const dynamic = 'force-dynamic'

export default async function ClientsPage() {
  await requireAdmin()
  const access = await requireAdminSection('clients')
  const canEdit = canEditSection(access, 'clients')
  // Guard tenure is HR data on a clients-gated page — same pairing the sibling
  // Total-experience panel on the detachment profile uses (PR #939). This is
  // the affordance only; getClientExperienceStock re-checks it server-side.
  const canSeeExperience = canViewSection(access, 'deployment') || canViewSection(access, 'human-resources')
  const supabase = await createClient()
  const [{ data }, { data: criteriaRows }, headSasByClient, { data: groupRows, error: groupsError }, detachmentRows] = await Promise.all([
    // Company contact details are read by the server, after requireAdmin() and the Clients section check above.
    createAdminClient().from('clients').select('*').order('name'),
    (supabase as any)
      .from('screening_criteria')
      .select('id, client_id, detachment_id, min_age, max_age, min_height_cm, min_education, extra')
      .not('client_id', 'is', null),
    loadHeadSasByClient(supabase),
    // Paged (h18: a plain select stops at 1,000 groups, id tiebreak added). A failed page is NOT "no groups": it becomes
    // groupsError below, same as a failed plain read did, and the table turns the Group picker, filter and CSV off.
    fetchAllRows<ClientGroup>(() => (supabase as any).from('client_groups').select('id, name').order('name'))
      .then((rows) => ({ data: rows, error: null }), (error: unknown) => ({ data: null, error })),
    // ~650 rows on prod: paged (h18), only for the CSV's Detachments column.
    // A failed read is NOT "zero detachments": null makes the table disable the CSV button instead of exporting wrong counts.
    fetchAllRows<{ id: string; client_id: string | null }>(() => (supabase as any).from('detachments').select('id, client_id'))
      .catch((error: unknown) => { console.error('[companies] detachment count read failed', { error }); return null }),
  ])
  const clients = (data ?? []) as Client[]
  // A failed groups read is NOT "no groups": the table turns the Group picker, filter and CSV off and says why.
  if (groupsError) console.error('[companies] client groups read failed', { error: groupsError })
  const groups = (groupRows ?? []) as ClientGroup[]
  const detachmentCounts: Record<string, number> = {}
  for (const d of detachmentRows ?? []) if (d.client_id) detachmentCounts[d.client_id] = (detachmentCounts[d.client_id] ?? 0) + 1
  const screeningByClient: Record<string, any> =
    Object.fromEntries((criteriaRows ?? []).map((r: any) => [r.client_id, r]))

  return (
    <MasterListShell
      title="Clients"
      description="Companies that Eaglewatch provides security services to (e.g. McDonald's)."
      actions={
        <div className="flex flex-wrap items-center gap-x-4">
          {/* logos/page.tsx needs Clients edit, so a view-only admin gets no link into a redirect. */}
          {canEdit && <Link href="/dashboard/admin/clients/companies/logos" className={cn(TAP_MD, 'inline-flex items-center text-sm font-medium text-blue-600 hover:text-blue-800')}>Logo Manager →</Link>}
          <Link href="/dashboard/admin/clients/companies/groups" className={cn(TAP_MD, 'inline-flex items-center text-sm font-medium text-blue-600 hover:text-blue-800')}>Client Groups →</Link>
          {canEdit && access?.isAdmin && (
            <Link href="/dashboard/admin/clients/companies/import" className={cn(TAP_MD, 'inline-flex items-center text-sm font-medium text-blue-600 hover:text-blue-800')}>Import Client IDs →</Link>
          )}
        </div>
      }
      notice={
        canEdit ? undefined : (
          <ReadOnlyNotice>
            Read-only — your classification can view clients but not add, edit or delete them.
          </ReadOnlyNotice>
        )
      }
    >
      <ClientsTable
        initialData={clients}
        screeningByClient={screeningByClient}
        headSasByClient={headSasByClient}
        groups={groups}
        detachmentCounts={detachmentCounts}
        detachmentCountsUnavailable={detachmentRows == null}
        groupsUnavailable={!!groupsError}
        canEdit={canEdit}
        canSeeExperience={canSeeExperience}
        showHrLinks={canViewSection(access, 'human-resources')}
      />
    </MasterListShell>
  )
}
