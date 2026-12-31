'use client'

import { startTransition, useActionState, useState } from 'react'
import Link from 'next/link'
import WeeklyScheduleGrid from '@/components/master-lists/WeeklyScheduleGrid'
import ClientPicker from '@/components/clients/ClientPicker'
import DetachmentPicker from '@/components/pickers/DetachmentPicker'
import type { Store, Client, PayrollBatch } from '@/types/master-lists'
import type { ManagedOption, UndoOutcome } from '@/lib/option-lists/types'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Panel } from '@/components/ui/panel'
import { Textarea } from '@/components/ui/textarea'
import StoreTypeCombobox from '../store-types/StoreTypeCombobox'
import { TAP_MD, TAP_SELECT_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'

const COUNT_FIELDS = [
  ['ds_count', 'Day shift guards'],
  ['ns_count', 'Night shift guards'],
  ['augment_count', 'Augmentation guards'],
] as const

const SELECT_CLASS = cn(TAP_SELECT_MD, 'w-full rounded-md border border-input bg-background px-3 text-base md:text-sm')

interface StoreFormProps {
  action: (prevState: { error?: string }, formData: FormData) => Promise<{ error?: string; conflict?: boolean }>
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
   * Edit page only: what the IDOF of the store's saved detachment says today (permanent DS / NS) and whether it covers
   * (idofCoversStore; CLAUDE.md invariant #3). Drives the note under the count inputs, which says the guard counts come
   * from the detachment, not from those inputs. Shown only while the picker holds the saved detachment; absent (new
   * store, no detachment, or a failed read) = no note.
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
  // The values the boxes were filled with, posted so updateStore can tell another person's change from this one. Mount
  // state: the boxes are uncontrolled, so newer defaultValues (a picker action re-renders the page) are not on screen.
  // `merges`: each type merge made in this form's picker -> the type `opened` left for it (null: it did not move).
  const [{ opened }, setSnapshot] = useState(() => ({ opened: defaultValues, merges: {} as Record<number, string | null> }))
  // A type merge, or its undo, in this form's picker may rewrite this store's row. Unless `opened` follows, updateStore
  // takes the user's own change for another person's. It follows only when the server names this store as written (someone
  // else may have moved it first, and saving over that must still be refused), and only off the type just replaced.
  const onTypeMerged = (sourceId: string, targetId: string, changeId: number | null, movedStoreIds: string[]) =>
    setSnapshot(({ opened, merges }) => {
      const moved = !!storeId && movedStoreIds.includes(storeId) && opened.store_type_id === sourceId
      return {
        opened: moved ? { ...opened, store_type_id: targetId } : opened,
        merges: changeId === null ? merges : { ...merges, [changeId]: moved ? sourceId : null },
      }
    })
  // An undo is followed only if it says it restored THIS store. A merge made here goes back only if it moved `opened` (a
  // store opened with the target stays on it); an earlier one goes back to its source.
  const onTypeUndone = (changeId: number, out: UndoOutcome) =>
    setSnapshot((snap) => {
      if (!storeId || !out.restoredIds.stores?.includes(storeId)) return snap
      const back = changeId in snap.merges ? snap.merges[changeId] : out.sourceId
      if (!back || snap.opened.store_type_id !== out.optionId) return snap
      return { ...snap, opened: { ...snap.opened, store_type_id: back } }
    })
  // A Client-picker "Add client" in flight: Save waits, or the old client_id is submitted.
  const [clientAdding, setClientAdding] = useState(false)
  // A Store-type picker write (add / rename / merge / undo) in flight: Save waits, or the old store_type_id is submitted.
  const [typeBusy, setTypeBusy] = useState(false)
  const dv = defaultValues
  // The picker's choice: the IDOF note is about the saved detachment only.
  const [detachmentId, setDetachmentId] = useState(dv.detachment_id ?? '')
  const scheduleDefaults = dv as unknown as Record<string, number>

  return (
    <form
      // React resets an action form once the action settles, so a returned error would lose what was typed: submit through
      // onSubmit instead. `action` stays, so a submit before hydration still posts natively.
      action={formAction}
      onSubmit={(e) => {
        e.preventDefault()
        const formData = new FormData(e.currentTarget)
        startTransition(() => formAction(formData))
      }}
    >
      {storeId && <input type="hidden" name="opened" value={JSON.stringify(opened)} />}
      <fieldset disabled={!canEdit} className="min-w-0 space-y-6 md:space-y-8">
      <Panel title="Basic info">
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
          <div className="space-y-1.5">
            <Label htmlFor="store-name">
              Name <span aria-hidden="true" className="text-destructive">*</span>
            </Label>
            <Input id="store-name" type="text" name="name" required defaultValue={dv.name ?? ''} className={TAP_MD} />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="store-area">
              Area <span aria-hidden="true" className="text-destructive">*</span>
            </Label>
            <Input id="store-area" type="text" name="area" required defaultValue={dv.area ?? ''} className={TAP_MD} />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="store-client">Client</Label>
            <ClientPicker id="store-client" name="client_id" ariaLabel="Client"
              clients={clients} defaultValue={dv.client_id ?? ''} onBusyChange={setClientAdding}
              canAddClient={canAddClient && canEdit} />
          </div>
          <div className="space-y-1.5">
            {/* A sibling label + the picker's id, never a wrapping <label>: the popover is not portaled, so a wrapping
                label would re-click the trigger and close it (R-LABEL). */}
            <Label htmlFor="store-type-id">Store type</Label>
            <StoreTypeCombobox id="store-type-id" name="store_type_id" ariaLabel="Store Type" placeholder="— None —" allowClear
              defaultValue={dv.store_type_id ?? ''} fallbackLabel={currentStoreTypeName} options={storeTypes} degraded={storeTypesDegraded}
              canAdd={canEditTypes} canManage={canEditTypes} boundRecord={storeId ? { table: 'stores', id: storeId } : undefined}
              onBusyChange={setTypeBusy} onMerged={onTypeMerged} onUndone={onTypeUndone} />
          </div>
          {/* A named group: the picker takes no id, and its search box and Change button swap places. */}
          <div role="group" aria-labelledby="store-detachment-label" className="space-y-1.5">
            <p id="store-detachment-label" className="text-sm leading-none font-medium">Detachment</p>
            {/* Server-searched (invariant #9 — never a <select> over every detachment).
                A master list, so inactive sites stay findable; the picker resolves the
                current one's name from its id. */}
            <DetachmentPicker name="detachment_id" defaultValue={dv.detachment_id ?? ''}
              searchOpts={{ activeOnly: false }} onChange={(d) => setDetachmentId(d?.id ?? '')} />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="store-batch">Batch</Label>
            <select id="store-batch" name="batch_id" defaultValue={dv.batch_id ?? ''} className={SELECT_CLASS}>
              <option value="">— None —</option>
              {batches.map((b) => (
                <option key={b.id} value={b.id}>Batch {b.batch_number}{b.active === false ? ' (inactive)' : ''}</option>
              ))}
            </select>
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="store-status">Status</Label>
            <select id="store-status" name="status" defaultValue={dv.status ?? 'active'} className={SELECT_CLASS}>
              <option value="active">Active</option>
              <option value="inactive">Inactive</option>
            </select>
          </div>
        </div>
      </Panel>

      <Panel title="Guard counts and weekly schedule">
        <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
          {COUNT_FIELDS.map(([field, label]) => (
            <div key={field} className="space-y-1.5">
              <Label htmlFor={`store-${field}`}>{label}</Label>
              <Input id={`store-${field}`} type="number" name={field} min="0" defaultValue={dv[field] ?? 0} className={TAP_MD} />
            </div>
          ))}
        </div>
        {idofToday && dv.detachment_id && detachmentId === dv.detachment_id && (
          <div className="mt-2 space-y-1" data-testid="idof-count-note">
            <p className="text-xs text-muted-foreground">
              {idofToday.covers
                ? <>IDOF today: {idofToday.ds} DS / {idofToday.ns} NS. The guard counts come from the detachment&apos;s permanent IDOF, not from the boxes above.</>
                : 'No permanent IDOF: the guard counts come from the counts saved on the detachment (plus any live temporary augmentation or reduction), not from the boxes above.'}
            </p>
            <Link href={`/dashboard/admin/clients/detachments/${dv.detachment_id}`}
              className={cn(TAP_MD, 'inline-flex items-center text-xs font-medium text-link underline')}>
              Open the detachment
            </Link>
          </div>
        )}
        <div className="mt-4">
          <WeeklyScheduleGrid
            rows={[{ label: 'Auth DS', prefix: 'auth_ds' }, { label: 'Auth NS', prefix: 'auth_ns' }]}
            defaultValues={scheduleDefaults}
          />
        </div>
      </Panel>

      <Panel title="Contacts and remarks">
        <div className="space-y-4">
          <div className="space-y-1.5">
            <Label htmlFor="store-emails" className="flex-wrap">
              Client email recipients
              <span className="font-normal text-muted-foreground">(comma-separated)</span>
            </Label>
            <Input id="store-emails" type="text" name="client_email_recipients"
              defaultValue={(dv.client_email_recipients ?? []).join(', ')}
              placeholder="email1@example.com, email2@example.com"
              className={TAP_MD} />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="store-remarks">Remarks</Label>
            <Textarea id="store-remarks" name="remarks" rows={3} defaultValue={dv.remarks ?? ''} className={TAP_MD} />
          </div>
        </div>
      </Panel>

      {state?.error && (
        <p role="alert" className="text-sm text-danger-fg">{state.error}</p>
      )}
      {state?.conflict && storeId && (
        <Link href={`/dashboard/admin/master-lists/stores/${storeId}`} target="_blank" rel="noopener noreferrer"
          className={cn(TAP_MD, 'inline-flex items-center text-sm font-medium text-link underline')}>
          Open the store in a new tab
        </Link>
      )}
      <div className="flex gap-3">
        <Button type="submit" disabled={isPending || clientAdding || typeBusy} className={TAP_MD}>
          {clientAdding ? 'Adding client\u2026' : isPending ? 'Saving\u2026' : 'Save store'}
        </Button>
        <Button asChild variant="outline" className={TAP_MD}>
          <Link href="/dashboard/admin/master-lists/stores" className={TAP_MD}>Cancel</Link>
        </Button>
      </div>
      </fieldset>
    </form>
  )
}
