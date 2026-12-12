import { createClient } from '@/lib/supabase/server'
import { requireAdmin } from '@/lib/auth'
import { getAdminAccess, canEditSection } from '@/lib/admin-rbac/access'
import MasterListShell from '@/components/master-lists/MasterListShell'
import ReadOnlyNotice from '@/components/master-lists/ReadOnlyNotice'
import { isActiveAccount } from '@/lib/option-lists/active'
import StoreTypesTable, { type StoreTypeClient } from './StoreTypesTable'
import StoreTypesRecentChanges from './StoreTypesRecentChanges'
import type { StoreType } from '@/types/master-lists'

export const metadata = { title: 'Store Types' }


export default async function StoreTypesPage() {
  await requireAdmin()
  // requireAdmin()-only page — bare form is correct (§6 of the design doc).
  const access = await getAdminAccess()
  const canEdit = canEditSection(access, 'master-lists')
  // Recent changes / Undo run on the service key, so they also need an ACTIVE account (the table's own writes use the session).
  const canUndo = canEdit && (await isActiveAccount())
  const supabase = await createClient()
  const [{ data: storeTypes }, { data: clients }] = await Promise.all([
    supabase.from('store_types').select('id, name, client_id, created_at').order('name'),
    supabase.from('clients').select('id, name, client_number').order('name'),
  ])

  return (
    <MasterListShell
      title="Store Types"
      description="Categories of store format, linked to a client (e.g. McDonald's Drive-Thru)."
      actions={canUndo ? <StoreTypesRecentChanges /> : undefined}
      notice={
        canEdit ? undefined : (
          <ReadOnlyNotice>
            Read-only — your classification can view store types but not change them.
          </ReadOnlyNotice>
        )
      }
    >
      <StoreTypesTable
        initialData={(storeTypes ?? []) as StoreType[]}
        clients={(clients ?? []) as StoreTypeClient[]}
        canEdit={canEdit}
        canAddClient={canEdit && canEditSection(access, 'clients')}
      />
    </MasterListShell>
  )
}
