import { createClient } from '@/lib/supabase/server'
import { requireAdmin } from '@/lib/auth'
import { getAdminAccess, canEditSection } from '@/lib/admin-rbac/access'
import ReadOnlyNotice from '@/components/master-lists/ReadOnlyNotice'
import { LoadFailedAlert } from '@/components/ui/load-failed-alert'
import { PageHeading } from '@/components/ui/page-heading'
import { isActiveAccount } from '@/lib/option-lists/active'
import StoreTypesTable, { type StoreTypeClient } from './StoreTypesTable'
import StoreTypesRecentChanges from './StoreTypesRecentChanges'
import { loadStoreTypeOptions } from './load-store-type-options'
import type { StoreType } from '@/types/master-lists'
import { DOCUMENT_PAGE } from '@/lib/ui/page-width'
import { cn } from '@/lib/utils'

export const metadata = { title: 'Store types' }


export default async function StoreTypesPage() {
  await requireAdmin()
  // requireAdmin()-only page — bare form is correct (§6 of the design doc).
  const access = await getAdminAccess()
  const canEdit = canEditSection(access, 'master-lists')
  // Recent changes / Undo run on the service key, so they also need an ACTIVE account (the table's own writes use the session).
  const canUndo = canEdit && (await isActiveAccount())
  const supabase = await createClient()
  const [
    { data: storeTypes, error: typesError },
    { data: clients, error: clientsError },
    { options },
  ] = await Promise.all([
    supabase.from('store_types').select('id, name, client_id, created_at').order('name'),
    supabase.from('clients').select('id, name, client_number').order('name'),
    // Stores per type. A degraded read (or an inactive account) answers no types: the table says "Not known".
    loadStoreTypeOptions(),
  ])
  // A lost read is not an empty list.
  const typesLost = !!typesError || !storeTypes
  const clientsLost = !!clientsError || !clients
  if (typesLost || clientsLost) console.error('[store-types] could not read the store types or clients', { typesError, clientsError })

  return (
    <div className={cn(DOCUMENT_PAGE, 'py-6 space-y-4')}>
      <PageHeading
        title="Store types"
        caption="Categories of store format, linked to a client (e.g. McDonald's Drive-Thru)."
        secondary={canUndo ? <StoreTypesRecentChanges /> : undefined}
      />
      {!canEdit && (
        <ReadOnlyNotice>
          Read-only — your classification can view store types but not change them.
        </ReadOnlyNotice>
      )}
      {typesLost ? (
        <LoadFailedAlert what="the store types" />
      ) : (
        <StoreTypesTable
          initialData={storeTypes as StoreType[]}
          clients={(clients ?? []) as StoreTypeClient[]}
          usage={Object.fromEntries(options.map((o) => [o.id, o.count as number]))}
          clientsLost={clientsLost}
          canEdit={canEdit}
          canAddClient={canEdit && canEditSection(access, 'clients')}
        />
      )}
    </div>
  )
}
