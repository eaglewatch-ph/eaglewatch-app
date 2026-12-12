'use client'

import { useState, useTransition } from 'react'
import { toast } from 'sonner'
import DataTable, { type Column } from '@/components/master-lists/DataTable'
import ConfirmActionDialog from '@/components/ConfirmActionDialog'
import { isNextRedirect } from '@/lib/offline/queue-handlers'
import { actionFailureText, failedText } from '@/lib/ui/failure-text'
import { addStoreType, updateStoreType, deleteStoreType } from './actions'
import type { StoreType, Client } from '@/types/master-lists'
import { TAP_MD } from '@/lib/ui/tap-target'
import ClientPicker from '@/components/clients/ClientPicker'
import { cn } from '@/lib/utils'

// The table and its Client picker read only these fields (name map, "Name (Client ID)" labels): the page selects just them.
export type StoreTypeClient = Pick<Client, 'id' | 'name' | 'client_number'>

interface StoreTypesTableProps {
  initialData: StoreType[]
  clients: StoreTypeClient[]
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
function InlineForm({ defaultRow, clients, isPending, canAddClient, onSubmit, onCancel }: {
  defaultRow?: StoreType
  clients: StoreTypeClient[]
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
      className={`border rounded-xl px-4 py-3 flex flex-wrap sm:flex-nowrap items-center gap-3 ${
        defaultRow ? 'bg-yellow-50 border-yellow-200' : 'bg-blue-50 border-blue-200'
      }`}
    >
      {defaultRow && (
        <span className="text-sm text-gray-500 whitespace-nowrap">Editing:</span>
      )}
      <input
        name="name"
        defaultValue={defaultRow?.name}
        placeholder="Store type e.g. Drive-Thru"
        required
        autoFocus
        className={cn(TAP_MD, 'flex-1 text-base md:text-sm border border-gray-300 rounded-lg px-3 py-1.5 focus:outline-none focus:ring-2 focus:ring-blue-500')}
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
      <button
        type="submit"
        disabled={isPending || clientAdding}
        className={cn(TAP_MD, 'text-sm px-4 py-1.5 bg-blue-600 text-white rounded-lg hover:bg-blue-700 disabled:opacity-50')}
      >
        {defaultRow ? 'Save' : 'Add'}
      </button>
      <button
        type="button"
        onClick={onCancel}
        className={cn(TAP_MD, 'text-sm text-gray-500 hover:text-gray-700')}
      >
        Cancel
      </button>
    </form>
  )
}

export default function StoreTypesTable({ initialData, clients, canEdit = true, canAddClient = false }: StoreTypesTableProps) {
  // Render the prop, never a copy of it: router.refresh() (an undone merge) re-renders the page with fresh rows, and a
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
  const [isDeleting, startDelete] = useTransition()

  const clientMap = Object.fromEntries(clients.map((c) => [c.id, c.name]))

  const columns: Column<StoreType>[] = [
    { key: 'name', label: 'Store Type', render: (row) => row.name },
    {
      key: 'client_id',
      label: 'Client',
      render: (row) => row.client_id ? clientMap[row.client_id] ?? '—' : '—',
    },
  ]

  function handleEdit(row: StoreType) {
    setEditingId(row.id)
    setShowAddForm(false)
  }

  function handleDelete(id: string) {
    setError(null)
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
        // A returned error keeps the form open (and what was typed) and does not reload.
        if ('error' in r) {
          setError(r.error)
          return
        }
        setShowAddForm(false)
        setEditingId(null)
        window.location.reload()
      } catch (e) {
        setError(actionFailureText(e, failedText('Save')))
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

  return (
    <div className="space-y-4">
      {error && (
        <div className="text-sm text-red-600 bg-red-50 border border-red-200 rounded-lg px-4 py-2">
          {error}
        </div>
      )}
      {/* Every control below is a native input/button with no createPortal, so the
          disabled fieldset reaches all of them; `contents` keeps the layout
          untouched. The Action column (DataTable's own `canEdit`) and the
          "+ Add Store Type" trigger are dropped outright rather than disabled —
          without them showAddForm/editingId can never flip true, so the fieldset
          on the inline form is belt-and-braces for a state already unreachable
          from the UI. */}
      <fieldset disabled={!canEdit} className="contents">
      {showAddForm && <InlineForm canAddClient={canAddClient} clients={clients} isPending={isPending} onSubmit={handleSubmit} onCancel={closeForms} />}
      {editingRow && <InlineForm canAddClient={canAddClient} defaultRow={editingRow} clients={clients} isPending={isPending} onSubmit={handleSubmit} onCancel={closeForms} />}
      <DataTable
        columns={columns}
        data={data}
        onEdit={handleEdit}
        onDelete={handleDelete}
        emptyMessage="No store types yet."
        canEdit={canEdit}
      />
      {canEdit && !showAddForm && !editingRow && (
        <button
          onClick={() => setShowAddForm(true)}
          className={cn(TAP_MD, 'text-sm text-blue-600 hover:text-blue-800 font-medium')}
        >
          + Add Store Type
        </button>
      )}
      </fieldset>
      <ConfirmActionDialog
        open={deleteId !== null}
        onOpenChange={(o) => { if (!o) setDeleteId(null) }}
        title="Delete this store type?"
        description="This cannot be undone."
        confirmLabel="Delete"
        pendingLabel="Deleting…"
        pending={isDeleting}
        onConfirm={runDelete}
      />
    </div>
  )
}
