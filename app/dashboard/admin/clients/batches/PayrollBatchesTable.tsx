'use client'

import { useState, useTransition } from 'react'
import { toast } from 'sonner'
import DataTable, { type Column } from '@/components/master-lists/DataTable'
import { addPayrollBatch, updatePayrollBatch, deletePayrollBatch } from './payroll-actions'
import type { PayrollBatch } from '@/types/master-lists'
import ConfirmActionDialog from '@/components/ConfirmActionDialog'
import { isNextRedirect } from '@/lib/offline/queue-handlers'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'
import { actionFailureText, maybeDoneText } from '@/lib/ui/failure-text'
import { cn } from '@/lib/utils'
import { TAP_MD } from '@/lib/ui/tap-target'
import { UNSAVED_EDITS_TOAST_TEXT, noteServerReached, useSafeRefresh } from '@/lib/ui/safe-refresh'
import { isSignedOutRejection } from '@/lib/auth/signed-out'

interface PayrollBatchesTableProps {
  initialData: PayrollBatch[]
  /** Affordance only — addPayrollBatch/updatePayrollBatch/deletePayrollBatch carry
   *  the real `requireSectionEdit('clients')` gate. False for an admin whose
   *  classification is read-only on the clients section. */
  canEdit?: boolean
}

export default function PayrollBatchesTable({ initialData, canEdit = true }: PayrollBatchesTableProps) {
  const safeRefresh = useSafeRefresh()
  const [data, setData] = useState(initialData)
  // The add / edit actions revalidate this route, so the page re-renders with fresh `initialData` — but a
  // one-time useState ignores new props. Adopt them (state-from-props, adjusted during render) so a saved
  // row shows up without a full page reload.
  const [seenInitial, setSeenInitial] = useState(initialData)
  if (initialData !== seenInitial) {
    setSeenInitial(initialData)
    setData(initialData)
  }
  const [editingId, setEditingId] = useState<string | null>(null)
  const [showAddForm, setShowAddForm] = useState(false)
  const [isPending, startTransition] = useTransition()
  const [error, setError] = useState<string | null>(null)
  // The delete dialog has its own transition: `isPending` above also drives the add/edit form's submit.
  // Target and open flag are separate so the id survives the dialog's close animation.
  const [deleteId, setDeleteId] = useState<string | null>(null)
  const [deleteOpen, setDeleteOpen] = useState(false)
  const [isDeleting, startDelete] = useTransition()

  const columns: Column<PayrollBatch>[] = [
    { key: 'batch_number', label: 'No.', render: (r) => r.batch_number },
    { key: 'start_day', label: 'Start', render: (r) => r.start_day },
    { key: 'end_day', label: 'End', render: (r) => r.end_day },
    { key: 'receive_hours_day', label: 'Receive Hours', render: (r) => r.receive_hours_day },
    { key: 'release_pay_day', label: 'Release Pay', render: (r) => r.release_pay_day },
    { key: 'period_close_grace_days', label: 'Auto-close after (days)', render: (r) => r.period_close_grace_days ?? 'Default' },
    { key: 'active', label: 'Active', render: (r) => r.active ? 'Yes' : 'No' },
  ]

  function handleEdit(row: PayrollBatch) { setEditingId(row.id); setShowAddForm(false) }
  function handleDelete(id: string) {
    setError(null)
    setDeleteId(id)
    setDeleteOpen(true)
  }
  function runDelete() {
    const id = deleteId
    if (!id) return
    startDelete(async () => {
      try {
        await deletePayrollBatch(id) // revalidatePath(PATH) inside — no router.refresh() on SUCCESS (a rejected call re-reads once in the catch)
        noteServerReached() // the server answered and the action revalidated: a refresh owed by an earlier rejection is covered
        // one-time useState ignores the revalidated props: drop the row locally
        setData((d) => d.filter((r) => r.id !== id))
        // the row open in the edit form is gone: close the form, or `!editingId` hides "+ Add" for good
        // (the old window.location.reload() reset it)
        if (editingId === id) setEditingId(null)
        toast.success('Payroll batch deleted')
      } catch (e) {
        if (isNextRedirect(e)) return // navigating away — no toast
        addBreadcrumbLazy('action.rejected', 'admin-clients:delete-payroll-batch')
        // The call itself rejected (network drop, deploy): the delete may have landed with only the response lost.
        // A refresh (through the reachability probe) hands the table fresh rows, which the state-from-props sync above adopts — the row
        // disappears if the delete landed and stays if it did not. Awaited inside the transition so the dialog's lock holds until it settles.
        const msg = actionFailureText(e, maybeDoneText('Delete', 'deleted'))
        setError(msg)
        toast.error(msg)
        if (!isSignedOutRejection(e)) await safeRefresh()
      } finally {
        setDeleteOpen(false)
      }
    })
  }
  function handleSubmit(e: React.FormEvent<HTMLFormElement>, id?: string) {
    e.preventDefault()
    setError(null)
    const fd = new FormData(e.currentTarget)
    startTransition(async () => {
      try {
        // add/update revalidate this route (see the state-from-props sync above) — no reload, no router.refresh() on SUCCESS (a rejected call re-reads once in the catch)
        if (id) await updatePayrollBatch(id, fd)
        else await addPayrollBatch(fd)
        noteServerReached() // as in runDelete: add/update revalidate, so the return value is not needed
        setShowAddForm(false)
        setEditingId(null)
        toast.success(id ? 'Payroll batch saved' : 'Payroll batch added')
      } catch (e) {
        if (isNextRedirect(e)) return // navigating away — no toast
        addBreadcrumbLazy('action.rejected', 'admin-clients:save-payroll-batch')
        // The call rejected (network drop, deploy, or a server throw — production redacts those to a `digest`, which
        // may have thrown after the write): the save may have landed. Same sentence either way. Refresh once so the
        // table adopts the truth (the state-from-props sync above); the open form keeps what was typed.
        const msg = actionFailureText(e, maybeDoneText('Save', 'saved'))
        setError(msg)
        toast.error(msg)
        // awaited inside the transition: `pending` locks the form until the refresh settles; an unreachable server keeps the typed values and says so
        if (!isSignedOutRejection(e)) await safeRefresh({ message: UNSAVED_EDITS_TOAST_TEXT })
      }
    })
  }

  const editingRow = data.find((b) => b.id === editingId)

  // Called as a function, not rendered as <BatchForm />: a component declared inside this one gets a new
  // identity every render, so React remounted the form on every re-render (setError, isPending)
  // and the uncontrolled inputs lost what the user had typed — right when an error asks them to fix it.
  function renderBatchForm(defaultRow?: PayrollBatch) {
    const inputCls = cn('w-full text-base md:text-sm border border-gray-300 rounded-lg px-3 py-1.5 focus:outline-none focus:ring-2 focus:ring-blue-500', TAP_MD)
    return (
      <form
        key={defaultRow?.id ?? 'new'}
        onSubmit={(e) => handleSubmit(e, defaultRow?.id)}
        className={`border rounded-xl px-4 py-3 grid grid-cols-2 sm:grid-cols-7 gap-3 ${
          defaultRow ? 'bg-yellow-50 border-yellow-200' : 'bg-blue-50 border-blue-200'
        }`}
      >
        <div>
          <label className="text-xs font-medium text-gray-600 block mb-1">Batch #</label>
          <input name="batch_number" type="number" min="1" defaultValue={defaultRow?.batch_number}
            required className={inputCls} />
        </div>
        <div>
          <label className="text-xs font-medium text-gray-600 block mb-1">Start</label>
          <input name="start_day" type="number" min="1" max="31"
            defaultValue={defaultRow?.start_day} required className={inputCls} />
        </div>
        <div>
          <label className="text-xs font-medium text-gray-600 block mb-1">End</label>
          <input name="end_day" type="number" min="1" max="31"
            defaultValue={defaultRow?.end_day} required className={inputCls} />
        </div>
        <div>
          <label className="text-xs font-medium text-gray-600 block mb-1">Receive Hrs</label>
          <input name="receive_hours_day" type="number" min="1" max="31"
            defaultValue={defaultRow?.receive_hours_day} required className={inputCls} />
        </div>
        <div>
          <label className="text-xs font-medium text-gray-600 block mb-1">Release Pay</label>
          <input name="release_pay_day" type="number" min="1" max="31"
            defaultValue={defaultRow?.release_pay_day} required className={inputCls} />
        </div>
        <div>
          <label className="text-xs font-medium text-gray-600 block mb-1">Auto-close after (days)</label>
          <input name="period_close_grace_days" type="number" min="0" max="60" step="1"
            defaultValue={defaultRow?.period_close_grace_days ?? ''} placeholder="Default" className={inputCls} />
        </div>
        <div className="flex items-end">
          <label className={cn(TAP_MD, 'flex items-center gap-2 text-sm text-gray-700')}>
            {/* tap-ok: native checkbox — the wrapping <label> above is the 44px-tall row and forwards the tap */}
            <input type="checkbox" name="active" defaultChecked={defaultRow?.active ?? true}
              className="h-4 w-4 rounded border-gray-300 text-blue-600" />
            Active
          </label>
        </div>
        <div className="col-span-2 sm:col-span-7 flex gap-2">
          <button type="submit" disabled={isPending}
            className={cn(TAP_MD, 'text-sm px-4 py-1.5 bg-blue-600 text-white rounded-lg hover:bg-blue-700 disabled:opacity-50')}>
            {defaultRow ? 'Save Changes' : 'Add Payroll Batch'}
          </button>
          <button type="button" onClick={() => { setShowAddForm(false); setEditingId(null) }}
            className={cn(TAP_MD, 'text-sm text-gray-500 hover:text-gray-700')}>Cancel</button>
        </div>
      </form>
    )
  }

  return (
    <div className="space-y-4">
      {error && (
        <div className="text-sm text-red-600 bg-red-50 border border-red-200 rounded-lg px-4 py-2">{error}</div>
      )}
      {canEdit && showAddForm && renderBatchForm()}
      {canEdit && editingRow && renderBatchForm(editingRow)}
      <DataTable
        columns={columns}
        data={data}
        onEdit={handleEdit}
        onDelete={handleDelete}
        emptyMessage="No payroll batches yet."
        canEdit={canEdit}
      />
      <ConfirmActionDialog
        open={deleteOpen}
        onOpenChange={setDeleteOpen}
        title="Delete this payroll batch?"
        description="This cannot be undone."
        confirmLabel="Delete"
        pendingLabel="Deleting…"
        pending={isDeleting}
        onConfirm={runDelete}
      />
      {canEdit && !showAddForm && !editingId && (
        <button onClick={() => setShowAddForm(true)}
          className={cn(TAP_MD, 'text-sm text-blue-600 hover:text-blue-800 font-medium')}>
          + Add Payroll Batch
        </button>
      )}
    </div>
  )
}
