import { createClient } from '@/lib/supabase/server'
import { requireAdmin } from '@/lib/auth'
import { getAdminAccess, canEditSection } from '@/lib/admin-rbac/access'
import ReadOnlyNotice from '@/components/master-lists/ReadOnlyNotice'
import StoreForm from '../StoreForm'
import { createStore } from '../actions'
import { isActiveAccount } from '@/lib/option-lists/active'
import { loadStoreTypeOptions } from '../../store-types/load-store-type-options'
import { loadFailedText } from '@/lib/ui/failure-text'
import { fetchAllRows } from '@/lib/dashboard/fetch-all-rows'
import { LoadFailedAlert } from '@/components/ui/load-failed-alert'
import { PageHeading } from '@/components/ui/page-heading'

export const metadata = { title: 'New Store' }

const FRAME = 'max-w-4xl space-y-4 p-4 md:p-6'


export default async function NewStorePage() {
  await requireAdmin()
  // requireAdmin()-only page — bare form is correct (§6 of the design doc).
  const access = await getAdminAccess()
  const canEdit = canEditSection(access, 'master-lists')
  const supabase = await createClient()
  const [
    { data: clients, error: clientsError },
    { options: storeTypes, degraded: storeTypesDegraded },
    { data: batches, error: batchesError },
    canEditTypes,
  ] = await Promise.all([
    (supabase as any).from('clients').select('id, name, client_number').order('name'),
    // Store types with store counts; a failed read degrades to an empty picker with a notice.
    loadStoreTypeOptions(),
    // fetchAllRows pages with a unique order (batch_number, then id) and throws on a failed read: folded back into { data, error } below.
    fetchAllRows<{ id: string; batch_number: number }>(() => supabase.from('payroll_batches').select('id, batch_number').eq('active', true).order('batch_number'))
      .then((data) => ({ data, error: null }), (error: unknown) => ({ data: null, error })),
    // The inline type actions run on the service key: the account must be ACTIVE (master-lists edit is checked above).
    isActiveAccount(),
  ])

  // createStore writes client_id and batch_id from the form: an unread list would save the new store without them.
  if (clientsError || batchesError || !clients || !batches) {
    console.error('[stores] could not read the client or batch lists for the new-store form', { clientsError, batchesError })
    return (
      <div className={FRAME}>
        <PageHeading title="Add store" />
        <LoadFailedAlert what="the clients and payroll batches" error={loadFailedText('the clients and payroll batches')} />
      </div>
    )
  }

  return (
    <div className={FRAME}>
      <PageHeading title="Add store" />
      {!canEdit && (
        <ReadOnlyNotice>
          Read-only — your classification can view this form but not save a new store.
        </ReadOnlyNotice>
      )}
      <StoreForm
        action={createStore}
        clients={clients ?? []}
        storeTypes={storeTypes}
        storeTypesDegraded={storeTypesDegraded}
        canEditTypes={canEdit && canEditTypes}
        batches={batches ?? []}
        canEdit={canEdit}
        canAddClient={canEditSection(access, 'clients')}
      />
    </div>
  )
}
