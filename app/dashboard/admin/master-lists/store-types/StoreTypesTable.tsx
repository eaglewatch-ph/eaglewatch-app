'use client'

import { useState, useTransition } from 'react'
import { Plus } from 'lucide-react'
import { toast } from 'sonner'
import ConfirmActionDialog from '@/components/ConfirmActionDialog'
import { isNextRedirect } from '@/lib/offline/queue-handlers'
import { actionFailureText, failedText } from '@/lib/ui/failure-text'
import { noteServerReached, useSafeRefresh, UNSAVED_EDITS_TOAST_TEXT } from '@/lib/ui/safe-refresh'
import { isSignedOutRejection } from '@/lib/auth/signed-out'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'
import { addStoreType, updateStoreType, deleteStoreType } from './actions'
import type { StoreType, Client } from '@/types/master-lists'
import { TAP_MD } from '@/lib/ui/tap-target'
import ClientPicker from '@/components/clients/ClientPicker'
import { Alert, AlertDescription } from '@/components/ui/alert'
import { Button } from '@/components/ui/button'
import { EmptyState } from '@/components/ui/empty-state'
import { Input } from '@/components/ui/input'
import { LoadFailedAlert } from '@/components/ui/load-failed-alert'
import { Panel } from '@/components/ui/panel'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import { cn } from '@/lib/utils'

// The table and its Client picker read only these fields (name map, "Name (Client ID)" labels): the page selects just them.
export type StoreTypeClient = Pick<Client, 'id' | 'name' | 'client_number'>

interface StoreTypesTableProps {
  initialData: StoreType[]
  clients: StoreTypeClient[]
  /** Stores using each type, by type id. A type missing here reads "Not known", never 0. */
  usage?: Record<string, number>
  /** The client list did not load: a type's client reads "Not loaded" and Add / Edit are off (a save then could blank it). */
  clientsLost?: boolean
  /**
   * Affordance only — addStoreType / updateStoreType / deleteStoreType all
   * pair requireSectionEdit('master-lists'), so the deny is server-backed.
   * Defaults to true so an unthreaded caller is unchanged.
   */
  canEdit?: boolean
  /** Offer "Add “…” as a new client" in the Client picker (clients-edit; server-gated too). */
  canAddClient?: boolean
}

// Module scope on purpose: declared inside StoreTypesTable it would be a NEW component
// type on every render, so a returned error (which re-renders the table) would remount the
// form and wipe what the person typed.
function InlineForm({ defaultRow, clients, clientsLost, isPending, canAddClient, onSubmit, onCancel }: {
  defaultRow?: StoreType
  clients: StoreTypeClient[]
  clientsLost: boolean
  isPending: boolean
  canAddClient: boolean
  onSubmit: (e: React.FormEvent<HTMLFormElement>, id?: string) => void
  onCancel: () => void
}) {
  // A Client-picker "Add client" in flight: Add/Save waits, or the old client_id is submitted.
  const [clientAdding, setClientAdding] = useState(false)
  return (
    <form
      onSubmit={(e) => onSubmit(e, defaultRow?.id)}
      className="flex flex-col gap-3 rounded-lg border bg-muted px-4 py-3 sm:flex-row sm:items-center"
    >
      {defaultRow && (
        <span className="text-sm whitespace-nowrap text-muted-foreground">Editing:</span>
      )}
      <Input
        name="name"
        aria-label="Store type name"
        defaultValue={defaultRow?.name}
        placeholder="Store type e.g. Drive-Thru"
        required
        autoFocus
        className={cn(TAP_MD, 'bg-card text-base sm:flex-1 md:text-sm')}
      />
      <ClientPicker
        name="client_id"
        ariaLabel="Client"
        placeholder="— Client (optional) —"
        className="w-full sm:w-64 min-w-0 shrink"
        clients={clients}
        defaultValue={defaultRow?.client_id ?? ''}
        onBusyChange={setClientAdding}
        canAddClient={canAddClient}
      />
      <Button type="submit" disabled={isPending || clientAdding || clientsLost} className={TAP_MD}>
        {defaultRow ? 'Save' : 'Add'}
      </Button>
      <Button type="button" variant="ghost" onClick={onCancel} className={TAP_MD}>
        Cancel
      </Button>
    </form>
  )
}

export default function StoreTypesTable({ initialData, clients, usage = {}, clientsLost = false, canEdit = true, canAddClient = false }: StoreTypesTableProps) {
  // Render the prop, never a copy of it: a refresh (a save, an undone merge) re-renders the page with fresh rows, and a
  // useState(initialData) copy would keep showing the first ones. Edit/add form state below survives a refresh.
  // A delete hides its row locally instead of reloading the page (a reload would destroy the success toast); a
  // deleted type never comes back, so filtering its id out of later props is safe.
  const [deletedIds, setDeletedIds] = useState<ReadonlySet<string>>(() => new Set())
  const data = deletedIds.size ? initialData.filter((t) => !deletedIds.has(t.id)) : initialData
  const [editingId, setEditingId] = useState<string | null>(null)
  const [showAddForm, setShowAddForm] = useState(false)
  const [isPending, startTransition] = useTransition()
  const [error, setError] = useState<string | null>(null)
  // The delete dialog owns its transition (`isPending` above is the add/edit form's).
  const [deleteId, setDeleteId] = useState<string | null>(null)
  // The count as the box was opened; kept while it closes, so its text does not change on the way out.
  const [deleteUsage, setDeleteUsage] = useState<number | undefined>(undefined)
  const [isDeleting, startDelete] = useTransition()
  const safeRefresh = useSafeRefresh()

  const clientMap = Object.fromEntries(clients.map((c) => [c.id, c.name]))
  const inUse = !!deleteUsage

  function handleEdit(row: StoreType) {
    setEditingId(row.id)
    setShowAddForm(false)
  }

  function handleDelete(id: string) {
    setError(null)
    setDeleteUsage(usage[id])
    setDeleteId(id)
  }

  function runDelete() {
    const id = deleteId
    if (!id) return
    startDelete(async () => {
      try {
        const r = await deleteStoreType(id)
        if ('error' in r) {
          setError(r.error)
          toast.error(r.error)
          return
        }
        setDeletedIds((prev) => new Set(prev).add(id))
        toast.success('Store type deleted')
      } catch (e) {
        if (isNextRedirect(e)) return
        const msg = actionFailureText(e, failedText('Delete'))
        setError(msg)
        toast.error(msg)
      } finally {
        setDeleteId(null)
      }
    })
  }

  function handleSubmit(
    e: React.FormEvent<HTMLFormElement>,
    id?: string
  ) {
    e.preventDefault()
    setError(null)
    const formData = new FormData(e.currentTarget)
    startTransition(async () => {
      try {
        const r = id ? await updateStoreType(id, formData) : await addStoreType(formData)
        const refreshOwed = noteServerReached()
        // A returned error keeps the form open (and what was typed).
        if ('error' in r) {
          setError(r.error)
          if (refreshOwed) void safeRefresh()
          return
        }
        setShowAddForm(false)
        setEditingId(null)
        toast.success(id ? 'Store type saved' : 'Store type added')
        void safeRefresh()
      } catch (e) {
        setError(actionFailureText(e, failedText('Save')))
        if (!isSignedOutRejection(e)) {
          addBreadcrumbLazy('action.rejected', 'store-types:save')
          void safeRefresh({ message: UNSAVED_EDITS_TOAST_TEXT })
        }
      }
    })
  }

  function closeForms() {
    setShowAddForm(false)
    setEditingId(null)
  }

  const editingRow = data.find((s) => s.id === editingId)
  // A refresh that removed the row being edited leaves editingId stale; clear it (adjust state during render) so
  // the form does not spring back open if that row returns later (an undo).
  if (editingId && !editingRow) setEditingId(null)

  const formProps = { canAddClient, clients, clientsLost, isPending, onSubmit: handleSubmit, onCancel: closeForms }

  return (
    <div className="space-y-4">
      {clientsLost && (
        <LoadFailedAlert what="the client list" error="Couldn't load the client list, so adding and editing are off. Check your connection and try again." />
      )}
      {error && (
        <Alert variant="destructive">
          <AlertDescription className="break-words text-danger-fg">{error}</AlertDescription>
        </Alert>
      )}
      {/* Every control below is a native input/button with no createPortal, so the
          disabled fieldset reaches all of them; it spaces its own children (a
          `contents` fieldset would ignore the gap). The Action column and the "Add store type" button are dropped
          outright rather than disabled — without them showAddForm/editingId can
          never flip true, so the fieldset on the inline form is belt-and-braces
          for a state already unreachable from the UI. */}
      <fieldset disabled={!canEdit} className="min-w-0 space-y-4">
      {showAddForm && <InlineForm {...formProps} />}
      {editingRow && <InlineForm key={editingRow.id} {...formProps} defaultRow={editingRow} />}
      <Panel as="div" className="p-0">
        {data.length === 0 ? (
          <EmptyState kind="nothing-yet" message="No store types yet." />
        ) : (
          // Below md each row stacks into one block with its own labels, so a phone never scrolls sideways.
          <Table className="block md:table">
            <TableHeader className="hidden md:table-header-group">
              <TableRow>
                <TableHead>Store type</TableHead>
                <TableHead>Client</TableHead>
                <TableHead>Stores using it</TableHead>
                {canEdit && <TableHead className="text-right">Action</TableHead>}
              </TableRow>
            </TableHeader>
            <TableBody className="block md:table-row-group">
              {data.map((row) => (
                <TableRow key={row.id} className="flex flex-col py-2 md:table-row md:py-0">
                  <TableCell className="min-w-0 break-words py-1 font-medium md:py-2">{row.name}</TableCell>
                  <TableCell className="min-w-0 break-words py-1 md:py-2">
                    <span className="text-muted-foreground md:hidden">Client: </span>
                    {!row.client_id ? '—' : clientsLost ? 'Not loaded' : clientMap[row.client_id] ?? '—'}
                  </TableCell>
                  <TableCell className="py-1 md:py-2">
                    <span className="text-muted-foreground md:hidden">Stores using it: </span>
                    {usage[row.id] ?? 'Not known'}
                  </TableCell>
                  {canEdit && (
                    <TableCell className="py-1 md:py-2">
                      <div className="flex gap-2 md:justify-end">
                        <Button type="button" variant="outline" size="sm" className={TAP_MD} disabled={clientsLost} onClick={() => handleEdit(row)}>
                          Edit
                        </Button>
                        <Button type="button" variant="outline" size="sm" className={cn(TAP_MD, 'text-danger-fg')} onClick={() => handleDelete(row.id)}>
                          Delete
                        </Button>
                      </div>
                    </TableCell>
                  )}
                </TableRow>
              ))}
            </TableBody>
          </Table>
        )}
      </Panel>
      {canEdit && !showAddForm && !editingRow && (
        <Button type="button" variant="outline" className={TAP_MD} disabled={clientsLost} onClick={() => setShowAddForm(true)}>
          <Plus aria-hidden="true" />
          Add store type
        </Button>
      )}
      </fieldset>
      {/* A type in use gets an acknowledge-only box: its one button closes it. */}
      <ConfirmActionDialog
        open={deleteId !== null}
        onOpenChange={(o) => { if (!o) setDeleteId(null) }}
        title={inUse ? 'This store type is in use' : 'Delete this store type?'}
        description={
          inUse
            ? `${deleteUsage} ${deleteUsage === 1 ? 'store uses' : 'stores use'} this type. Move ${deleteUsage === 1 ? 'it' : 'them'} to another type before deleting it.`
            : deleteUsage === 0
              ? 'This cannot be undone.'
              : 'The number of stores using this type could not be checked. A type that is in use will not be deleted. This cannot be undone.'
        }
        confirmLabel={inUse ? 'Close' : 'Delete'}
        confirmVariant={inUse ? undefined : 'destructive'}
        hideCancel={inUse}
        pendingLabel="Deleting…"
        pending={isDeleting}
        onConfirm={inUse ? () => setDeleteId(null) : runDelete}
      />
    </div>
  )
}
