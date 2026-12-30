import { notFound } from 'next/navigation'
import { createClient } from '@/lib/supabase/server'
import { requireAdmin } from '@/lib/auth'
import { getAdminAccess, canEditSection } from '@/lib/admin-rbac/access'
import ReadOnlyNotice from '@/components/master-lists/ReadOnlyNotice'
import StoreForm from '../StoreForm'
import { updateStore } from '../actions'
import { isActiveAccount } from '@/lib/option-lists/active'
import { loadStoreTypeOptions } from '../../store-types/load-store-type-options'
import type { IdofEntry, Store } from '@/types/master-lists'
import { authorizedGdsForDate, idofCoversStore } from '../duty-utils'
import { getRequestTodayPHT } from '@/lib/datetime/request-now'
import { storeNameForTitle } from '@/lib/page-titles'
import { BreadcrumbName } from '@/components/nav/breadcrumbs/BreadcrumbContext'
import { loadFailedText } from '@/lib/ui/failure-text'
import { fetchAllRows } from '@/lib/dashboard/fetch-all-rows'
import { isUuid } from '@/lib/uuid'

export async function generateMetadata({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params
  const name = await storeNameForTitle(id)
  return { title: name ?? 'Store' }
}


export default async function EditStorePage({
  params,
}: {
  params: Promise<{ id: string }>
}) {
  await requireAdmin()
  // requireAdmin()-only page — bare form is correct (§6 of the design doc).
  const access = await getAdminAccess()
  const canEdit = canEditSection(access, 'master-lists')
  const { id } = await params
  const supabase = await createClient()

  // store_types(name): the type's own name, for the picker when its list did not load (a pending account, an outage).
  const storeRead = Promise.resolve(supabase.from('stores').select('*, store_types(name)').eq('id', id).maybeSingle())

  const [
    { data: store, error: storeError, status: storeStatus },
    { data: clients, error: clientsError },
    { options: storeTypes, degraded: storeTypesDegraded },
    { data: batches, error: batchesError },
    canEditTypes,
    { data: idofRows, error: idofError },
  ] = await Promise.all([
    storeRead,
    (supabase as any).from('clients').select('id, name, client_number').order('name'),
    // Store types with store counts; a failed read degrades to an empty picker with a notice.
    loadStoreTypeOptions(),
    // All batches (a handful): the page keeps the active ones plus THIS store's own, so an inactive current batch is not blanked on Save.
    // fetchAllRows pages with a unique order (batch_number, then id) and throws on a failed read: folded back into { data, error } below.
    fetchAllRows<{ id: string; batch_number: number; active: boolean }>(() => supabase.from('payroll_batches').select('id, batch_number, active').order('batch_number'))
      .then((data) => ({ data, error: null }), (error: unknown) => ({ data: null, error })),
    // The inline type actions run on the service key: the account must be ACTIVE (master-lists edit is checked above).
    isActiveAccount(),
    // The IDOF rows of this store's detachment (one site: a handful of rows) for the note under the count inputs.
    // IDOF rows are keyed by detachment, not by store, so the read waits for the store's; no detachment = no read.
    storeRead.then(({ data }) => {
      const detachmentId = (data as Store | null)?.detachment_id
      return detachmentId
        ? (supabase as any).from('idof_entries').select('*').eq('detachment_id', detachmentId)
        : { data: null, error: null }
    }),
  ])

  // A lost read is not "not found": say it did not load. A malformed id also errors (22P02), and no such store exists.
  if ((storeError || storeStatus === 0) && isUuid(id)) {
    console.error('[stores] could not read the store for the store form', { storeId: id, storeError })
    return (
      <div className="p-6 max-w-4xl">
        <h1 className="text-xl font-bold text-foreground mb-6">Edit Store</h1>
        <div role="alert" className="rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-900">
          {loadFailedText('the store')} Nothing was changed.
        </div>
      </div>
    )
  }
  if (!store) notFound()

  // updateStore writes client_id and batch_id from the form: with either list unread the pickers would show "— None —" and Save would blank
  // the store's client / batch. So a failed read shows no form at all (nothing can be saved over those fields). An error-free reply that
  // lacks the store's own client or batch (a short or empty read) blanks the same way, so it counts as failed too.
  const storeRow = store as Store
  const clientMissing = !!storeRow.client_id && !(clients ?? []).some((c: { id: string }) => c.id === storeRow.client_id)
  const batchMissing = !!storeRow.batch_id && !(batches ?? []).some((b) => b.id === storeRow.batch_id)
  if (clientsError || batchesError || !clients || clientMissing || batchMissing) {
    console.error('[stores] could not read the client or batch lists for the store form', { storeId: id, clientsError, batchesError })
    return (
      <div className="p-6 max-w-4xl">
        <h1 className="text-xl font-bold text-foreground mb-6">Edit Store</h1>
        <div role="alert" className="rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-900">
          {loadFailedText('the clients and payroll batches')} Nothing was changed.
        </div>
      </div>
    )
  }

  // What the IDOF says today, so the editor can see which source decides this store's guard counts (invariant #3). A failed
  // read shows no note rather than a wrong one.
  const idofs = (idofRows ?? []) as IdofEntry[]
  const today = getRequestTodayPHT()
  const idofToday = idofError || !idofRows ? undefined : {
    ds: authorizedGdsForDate(idofs, today, 'day', 'permanent'),
    ns: authorizedGdsForDate(idofs, today, 'night', 'permanent'),
    covers: idofCoversStore(idofs),
  }

  return (
    <div className="p-6 max-w-4xl">
      <BreadcrumbName value={id} label={store?.name} />
      <h1 className="text-xl font-bold text-gray-900 mb-6">Edit Store</h1>
      {!canEdit && (
        <ReadOnlyNotice>
          Read-only — your classification can view this store but not save changes.
        </ReadOnlyNotice>
      )}
      <StoreForm
        action={updateStore.bind(null, id)}
        clients={clients ?? []}
        storeTypes={storeTypes}
        storeTypesDegraded={storeTypesDegraded}
        currentStoreTypeName={(store as { store_types?: { name?: string } | null }).store_types?.name}
        canEditTypes={canEdit && canEditTypes}
        storeId={id}
        batches={(batches ?? []).filter((b) => b.active || b.id === storeRow.batch_id)}
        defaultValues={store as Store}
        canEdit={canEdit}
        canAddClient={canEditSection(access, 'clients')}
        idofToday={idofToday}
      />
    </div>
  )
}
