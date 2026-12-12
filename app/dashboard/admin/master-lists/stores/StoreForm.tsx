'use client'

import { useActionState, useState } from 'react'
import Link from 'next/link'
import WeeklyScheduleGrid from '@/components/master-lists/WeeklyScheduleGrid'
import ClientPicker from '@/components/clients/ClientPicker'
import DetachmentPicker from '@/components/pickers/DetachmentPicker'
import type { Store, Client, PayrollBatch } from '@/types/master-lists'
import type { ManagedOption } from '@/lib/option-lists/types'
import StoreTypeCombobox from '../store-types/StoreTypeCombobox'
import { TAP_MD, TAP_SELECT_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'

interface StoreFormProps {
  action: (prevState: { error?: string }, formData: FormData) => Promise<{ error?: string }>
  clients: (Pick<Client, 'id' | 'name'> & { client_number?: number | null })[]
  /** Every store type with its store count (loadStoreTypeOptions). */
  storeTypes: ManagedOption[]
  /** The type list could not be loaded (an outage, not an empty list): the picker says so. */
  storeTypesDegraded?: boolean
  /** The store's current type name, shown when the list is empty or degraded (the store keeps its type id). */
  currentStoreTypeName?: string
  /**
   * May this viewer add / rename / merge / delete store types from the picker? master-lists edit right AND an active
   * account (the inline actions run on the service key). Defaults to false so an unthreaded caller fails CLOSED.
   */
  canEditTypes?: boolean
  /** The store being edited, so an undo that restores it to its old type can move the field with it. */
  storeId?: string
  /** Active batches plus the store's own current one; an inactive current batch is listed (marked) so Save keeps it. */
  batches: (Pick<PayrollBatch, 'id' | 'batch_number'> & { active?: boolean })[]
  defaultValues?: Partial<Store>
  /**
   * Affordance only — createStore / updateStore both pair
   * requireSectionEdit('master-lists'), so the deny is server-backed.
   * Defaults to true so existing callers (both untouched) are unchanged.
   */
  canEdit?: boolean
  /** Offer "Add “…” as a new client" in the Client picker (clients-edit; server-gated too). */
  canAddClient?: boolean
  /**
   * Edit page only: what the store's IDOF says today (permanent DS / NS) and whether the IDOF is the store's source
   * (idofCoversStore; CLAUDE.md invariant #3). Drives the note under the count inputs; absent (new store, or a failed
   * read) = no note.
   */
  idofToday?: { ds: number; ns: number; covers: boolean }
}

export default function StoreForm({
  action,
  clients,
  storeTypes,
  storeTypesDegraded = false,
  currentStoreTypeName,
  canEditTypes = false,
  storeId,
  batches,
  defaultValues = {},
  canEdit = true,
  canAddClient = false,
  idofToday,
}: StoreFormProps) {
  const [state, formAction, isPending] = useActionState(action, {})
  // A Client-picker "Add client" in flight: Save waits, or the old client_id is submitted.
  const [clientAdding, setClientAdding] = useState(false)
  // A Store-type picker write (add / rename / merge / undo) in flight: Save waits, or the old store_type_id is submitted.
  const [typeBusy, setTypeBusy] = useState(false)
  const dv = defaultValues
  const scheduleDefaults = dv as unknown as Record<string, number>

  return (
    <form action={formAction} className="space-y-8">
      <fieldset disabled={!canEdit} className="contents">
      <div>
        <h2 className="text-sm font-semibold text-gray-500 uppercase tracking-wider mb-4">Basic Info</h2>
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
          <div>
            <label className="block text-sm font-medium text-gray-700 mb-1">
              Name <span className="text-red-500">*</span>
            </label>
            <input type="text" name="name" required defaultValue={dv.name ?? ''}
              className={cn(TAP_MD, 'w-full border border-gray-300 rounded-lg px-3 py-2 text-base md:text-sm focus:outline-none focus:ring-2 focus:ring-blue-500')} />
          </div>
          <div>
            <label className="block text-sm font-medium text-gray-700 mb-1">
              Area <span className="text-red-500">*</span>
            </label>
            <input type="text" name="area" required defaultValue={dv.area ?? ''}
              className={cn(TAP_MD, 'w-full border border-gray-300 rounded-lg px-3 py-2 text-base md:text-sm focus:outline-none focus:ring-2 focus:ring-blue-500')} />
          </div>
          <div>
            <label htmlFor="store-client" className="block text-sm font-medium text-gray-700 mb-1">Client</label>
            <ClientPicker id="store-client" name="client_id" ariaLabel="Client"
              clients={clients} defaultValue={dv.client_id ?? ''} onBusyChange={setClientAdding}
              canAddClient={canAddClient && canEdit} />
          </div>
          <div>
            {/* A sibling label + the picker's id, never a wrapping <label>: the popover is not portaled, so a wrapping
                label would re-click the trigger and close it (R-LABEL). */}
            <label htmlFor="store-type-id" className="block text-sm font-medium text-gray-700 mb-1">Store Type</label>
            <StoreTypeCombobox id="store-type-id" name="store_type_id" ariaLabel="Store Type" placeholder="— None —" allowClear
              defaultValue={dv.store_type_id ?? ''} fallbackLabel={currentStoreTypeName} options={storeTypes} degraded={storeTypesDegraded}
              canAdd={canEditTypes} canManage={canEditTypes} boundRecord={storeId ? { table: 'stores', id: storeId } : undefined}
              onBusyChange={setTypeBusy} />
          </div>
          <div>
            <label className="block text-sm font-medium text-gray-700 mb-1">Detachment</label>
            {/* Server-searched (invariant #9 — never a <select> over every detachment).
                A master list, so inactive sites stay findable; the picker resolves the
                current one's name from its id. */}
            <DetachmentPicker name="detachment_id" defaultValue={dv.detachment_id ?? ''}
              searchOpts={{ activeOnly: false }} />
          </div>
          <div>
            <label className="block text-sm font-medium text-gray-700 mb-1">Batch</label>
            <select name="batch_id" defaultValue={dv.batch_id ?? ''}
              className={cn(TAP_SELECT_MD, 'w-full border border-gray-300 rounded-lg px-3 py-2 text-base md:text-sm focus:outline-none focus:ring-2 focus:ring-blue-500')}>
              <option value="">— None —</option>
              {batches.map((b) => (
                <option key={b.id} value={b.id}>Batch {b.batch_number}{b.active === false ? ' (inactive)' : ''}</option>
              ))}
            </select>
          </div>
          <div>
            <label className="block text-sm font-medium text-gray-700 mb-1">Status</label>
            <select name="status" defaultValue={dv.status ?? 'active'}
              className={cn(TAP_SELECT_MD, 'w-full border border-gray-300 rounded-lg px-3 py-2 text-base md:text-sm focus:outline-none focus:ring-2 focus:ring-blue-500')}>
              <option value="active">Active</option>
              <option value="inactive">Inactive</option>
            </select>
          </div>
        </div>
        <div className="grid grid-cols-3 gap-4 mt-4">
          {(['ds_count', 'ns_count', 'augment_count'] as const).map((field) => (
            <div key={field}>
              <label className="block text-sm font-medium text-gray-700 mb-1">
                {field.replace('_count', '').toUpperCase()} Count
              </label>
              <input type="number" name={field} min="0" defaultValue={dv[field] ?? 0}
                className={cn(TAP_MD, 'w-full border border-gray-300 rounded-lg px-3 py-2 text-base md:text-sm focus:outline-none focus:ring-2 focus:ring-blue-500')} />
            </div>
          ))}
        </div>
        {idofToday && (
          <div className="mt-2 space-y-1" data-testid="idof-count-note">
            {idofToday.covers ? (
              <>
                <p className="text-xs text-gray-500">
                  IDOF today: {idofToday.ds} DS / {idofToday.ns} NS. These saved counts are not used for this store; its permanent IDOF is the source.
                </p>
                {((dv.ds_count ?? 0) !== idofToday.ds || (dv.ns_count ?? 0) !== idofToday.ns) && (
                  <p className="text-xs text-amber-700">Saved counts differ from the IDOF.</p>
                )}
              </>
            ) : (
              <p className="text-xs text-gray-500">No permanent IDOF: these saved counts (plus any live temporary augmentation or reduction) are used as the store&apos;s guard counts.</p>
            )}
          </div>
        )}
      </div>

      <div>
        <h2 className="text-sm font-semibold text-gray-500 uppercase tracking-wider mb-4">Weekly Schedule</h2>
        <WeeklyScheduleGrid
          rows={[{ label: 'Auth DS', prefix: 'auth_ds' }, { label: 'Auth NS', prefix: 'auth_ns' }]}
          defaultValues={scheduleDefaults}
        />
      </div>

      <div className="space-y-4">
        <div>
          <label className="block text-sm font-medium text-gray-700 mb-1">
            Client Email Recipients
            <span className="text-gray-400 font-normal ml-1">(comma-separated)</span>
          </label>
          <input type="text" name="client_email_recipients"
            defaultValue={(dv.client_email_recipients ?? []).join(', ')}
            placeholder="email1@example.com, email2@example.com"
            className={cn(TAP_MD, 'w-full border border-gray-300 rounded-lg px-3 py-2 text-base md:text-sm focus:outline-none focus:ring-2 focus:ring-blue-500')} />
        </div>
        <div>
          <label className="block text-sm font-medium text-gray-700 mb-1">Remarks</label>
          <textarea name="remarks" rows={3} defaultValue={dv.remarks ?? ''}
            className={cn(TAP_MD, 'w-full border border-gray-300 rounded-lg px-3 py-2 text-base md:text-sm focus:outline-none focus:ring-2 focus:ring-blue-500')} />
        </div>
      </div>

      {state?.error && (
        <p className="text-sm text-red-600">{state.error}</p>
      )}
      <div className="flex gap-3 pt-4 border-t border-gray-100">
        <button type="submit" disabled={isPending || clientAdding || typeBusy}
          className={cn(TAP_MD, 'px-4 py-2 bg-blue-600 text-white text-sm font-medium rounded-lg hover:bg-blue-700 disabled:opacity-50')}>
          {clientAdding ? 'Adding client\u2026' : isPending ? 'Saving\u2026' : 'Save Store'}
        </button>
        <Link href="/dashboard/admin/master-lists/stores"
          className={cn(TAP_MD, 'inline-flex items-center px-4 py-2 text-sm text-gray-600 hover:text-gray-900')}>
          Cancel
        </Link>
      </div>
      </fieldset>
    </form>
  )
}
