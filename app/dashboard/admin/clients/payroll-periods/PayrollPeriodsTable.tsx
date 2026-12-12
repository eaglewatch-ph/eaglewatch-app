'use client'

import { useState, useTransition } from 'react'
import { toast } from 'sonner'
import { addPayrollPeriod, updatePayrollPeriod, deletePayrollPeriod, closePayrollPeriod, reopenPayrollPeriod } from './actions'
import type { PayrollPeriod, PayrollBatch } from '@/types/master-lists'
import { useDisplayPrefs } from '@/components/settings/DisplayPrefsProvider'
import { densityPadY } from '@/lib/ui/density'
import ConfirmActionDialog from '@/components/ConfirmActionDialog'
import { isNextRedirect } from '@/lib/offline/queue-handlers'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'
import { actionFailureText, maybeDoneText } from '@/lib/ui/failure-text'
import { cn } from '@/lib/utils'
import { TAP_MD, TAP_SELECT_MD } from '@/lib/ui/tap-target'
import { UNSAVED_EDITS_TOAST_TEXT, noteServerReached, useSafeRefresh } from '@/lib/ui/safe-refresh'
import { isSignedOutRejection } from '@/lib/auth/signed-out'
import { PERIOD_CODE_RE } from '@/lib/dmc/href'

interface Props {
  initialData: PayrollPeriod[]
  batches: PayrollBatch[]
  /** Affordance only — addPayrollPeriod/updatePayrollPeriod/deletePayrollPeriod/
   *  closePayrollPeriod/reopenPayrollPeriod carry the real
   *  `requireSectionEdit('clients')` gate. False for an admin whose
   *  classification is read-only on the clients section. */
  canEdit?: boolean
  /** The Settings default for the nightly auto-close (days after a period ends). Omitted when it could not be read: the line is then left out. */
  autoCloseGraceDays?: number
}

export default function PayrollPeriodsTable({ initialData, batches, canEdit = true, autoCloseGraceDays }: Props) {
  const safeRefresh = useSafeRefresh()
  const [showAdd, setShowAdd] = useState(false)
  const [editingId, setEditingId] = useState<string | null>(null)
  // the code the open edit form was loaded with: a refresh moves the props on but keeps the typed text, so it is not re-read at submit (PR #3294 R6-B1)
  const [editingOriginalCode, setEditingOriginalCode] = useState<string | undefined>(undefined)
  const [isPending, startTransition] = useTransition()
  const { tableDensity } = useDisplayPrefs()
  const padY = densityPadY(tableDensity, 'py-3')
  const [error, setError] = useState<string | null>(null)
  // The delete dialog has its own transition: `isPending` above also drives the form submit and the
  // open/close toggle. Target and open flag are separate so the id survives the close animation.
  const [deleteId, setDeleteId] = useState<string | null>(null)
  const [deleteOpen, setDeleteOpen] = useState(false)
  const [isDeleting, startDelete] = useTransition()
  const [filterBatch, setFilterBatch] = useState<string>('')
  const [filterCode, setFilterCode] = useState<string>('')
  const [filterStatus, setFilterStatus] = useState<string>('')

  const editingRow = initialData.find((p) => p.id === editingId)

  const filtered = initialData.filter((p) => {
    if (filterBatch && p.batch_id !== filterBatch) return false
    if (filterCode && !p.period_code.toLowerCase().includes(filterCode.toLowerCase())) return false
    if (filterStatus && p.status !== filterStatus) return false
    return true
  })

  // Sort codes chronologically: NNYY → YY*100+NN (so 0127 > 2426)
  const codeSortKey = (c: string) => parseInt(c.slice(2), 10) * 100 + parseInt(c.slice(0, 2), 10)
  const distinctCodes = Array.from(new Set(initialData.map((p) => p.period_code)))
    .sort((a, b) => codeSortKey(a) - codeSortKey(b))

  // The add / edit / delete / close / reopen actions THROW domain messages, which a production build redacts to a
  // `digest` + boilerplate (possibly after the write), so it is handled like any other rejection. A NEXT_REDIRECT
  // means navigation is under way.
  // Awaited by every caller inside its transition, so the form / dialog lock holds until the refresh is decided.
  async function reportFailure(e: unknown, verb: string, done: string, step: string, message?: string) {
    if (isNextRedirect(e)) return // navigating away — no toast
    addBreadcrumbLazy('action.rejected', `payroll-periods:${step}`)
    // The call rejected, so the write may have landed. This table reads its props directly, so one refresh shows
    // the truth: through the reachability probe (a bare refresh that fails hard-reloads the page and drops the message
    // and the typed form). `message`: the open form keeps what was typed.
    const msg = actionFailureText(e, maybeDoneText(verb, done))
    setError(msg)
    toast.error(msg)
    if (!isSignedOutRejection(e)) await safeRefresh(message ? { message } : undefined)
  }

  function handleSubmit(e: React.FormEvent<HTMLFormElement>, id?: string) {
    e.preventDefault()
    setError(null)
    const fd = new FormData(e.currentTarget)
    // The rule the server enforces (a production build redacts its thrown text): checked here so the editor sees which part to fix. An edit that
    // leaves a saved legacy code unchanged is not held to it, as on the server (PR #3294 R3-B5/S1).
    const code = String(fd.get('period_code') ?? '').trim()
    const originalCode = id !== undefined ? editingOriginalCode : undefined
    // as on the server, a rename needs both the raw and the trimmed code to differ from the stored one (PR #3294 R7-B1, R8-B1)
    const unchanged = originalCode === String(fd.get('period_code') ?? '') || originalCode === code
    // the code this form was opened with: the server writes a code only when it differs, and only over that value (PR #3294 R5-B3)
    if (originalCode !== undefined) fd.set('original_period_code', originalCode)
    // (an empty code is the input's own "required" attribute and the server's "required" message, as before)
    if (code && !unchanged && !PERIOD_CODE_RE.test(code)) {
      const msg = 'Period code may only use letters, digits, - and _ (max 40).'
      setError(msg)
      toast.error(msg)
      return
    }
    startTransition(async () => {
      try {
        // add/update revalidate LIST_PATH: the page re-renders with fresh initialData (this table reads its
        // props directly, no local copy) — so no reload and no router.refresh() on SUCCESS (a rejected call re-reads once in the catch).
        if (id) await updatePayrollPeriod(id, fd)
        else await addPayrollPeriod(fd)
        noteServerReached() // the action returned and revalidated: a refresh owed by an earlier rejection is covered
        setShowAdd(false); setEditingId(null)
        toast.success(id ? 'Payroll period saved' : 'Payroll period added')
      } catch (e) {
        await reportFailure(e, 'Save', 'saved', 'save', UNSAVED_EDITS_TOAST_TEXT)
      }
    })
  }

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
        // revalidatePath(LIST_PATH) inside: the page re-renders with fresh initialData (this table
        // reads its props directly, no local copy) — so no reload and no router.refresh() on SUCCESS (a rejected call re-reads once in the catch).
        await deletePayrollPeriod(id)
        noteServerReached() // returned and revalidated: a refresh owed by an earlier rejection is covered
        // the row open in the edit form is gone: close the form, or `!editingId` hides "+ Add" for good
        // (the old window.location.reload() reset it)
        if (editingId === id) setEditingId(null)
        toast.success('Payroll period deleted')
      } catch (e) {
        // Same handler as add / edit / close / reopen: a production build redacts the thrown message to a
        // digest + boilerplate, which must never reach the user.
        await reportFailure(e, 'Delete', 'deleted', 'delete')
      } finally {
        setDeleteOpen(false)
      }
    })
  }

  function handleStatusToggle(row: PayrollPeriod) {
    setError(null)
    startTransition(async () => {
      try {
        // close/reopen revalidate LIST_PATH too (props are read directly) — no reload, no router.refresh() on SUCCESS (a rejected call re-reads once in the catch)
        if (row.status === 'open') await closePayrollPeriod(row.id)
        else await reopenPayrollPeriod(row.id)
        noteServerReached() // returned and revalidated: a refresh owed by an earlier rejection is covered
        toast.success(row.status === 'open' ? 'Payroll period closed' : 'Payroll period reopened')
      } catch (e) {
        await reportFailure(e, 'Status change', 'applied', 'toggle-status')
      }
    })
  }

  // Called as a function, not rendered as <PeriodForm />: a component declared inside this one gets a new
  // identity every render, so React remounted the form on every re-render (setError, isPending) and the
  // uncontrolled inputs lost what the user had typed — right when an error asks them to fix it.
  function renderPeriodForm(defaultRow?: PayrollPeriod) {
    const fieldCls = cn(TAP_MD, 'w-full text-base md:text-sm border border-gray-300 rounded-lg px-3 py-1.5 focus:outline-none focus:ring-2 focus:ring-blue-500')
    const selectCls = cn(TAP_SELECT_MD, 'w-full text-base md:text-sm border border-gray-300 rounded-lg px-3 py-1.5 focus:outline-none focus:ring-2 focus:ring-blue-500')
    return (
      <form key={defaultRow?.id ?? 'new'} onSubmit={(e) => handleSubmit(e, defaultRow?.id)}
        className={`border rounded-xl px-4 py-3 grid grid-cols-2 sm:grid-cols-7 gap-3 ${defaultRow ? 'bg-yellow-50 border-yellow-200' : 'bg-blue-50 border-blue-200'}`}>
        <div>
          <label className="text-xs font-medium text-gray-600 block mb-1">Period Code *</label>
          <input name="period_code" type="text" defaultValue={defaultRow?.period_code ?? ''}
            placeholder="e.g. 0726" required className={fieldCls} />
        </div>
        <div>
          <label className="text-xs font-medium text-gray-600 block mb-1">Start Date *</label>
          <input name="start_date" type="date" defaultValue={defaultRow?.start_date ?? ''} required className={fieldCls} />
        </div>
        <div>
          <label className="text-xs font-medium text-gray-600 block mb-1">End Date *</label>
          <input name="end_date" type="date" defaultValue={defaultRow?.end_date ?? ''} required className={fieldCls} />
        </div>
        <div>
          <label className="text-xs font-medium text-gray-600 block mb-1">Batch *</label>
          <select name="batch_id" defaultValue={defaultRow?.batch_id ?? ''} required className={selectCls}>
            <option value="">— Select batch —</option>
            {batches.map((b) => (
              <option key={b.id} value={b.id}>Batch {b.batch_number}</option>
            ))}
          </select>
        </div>
        <div>
          <label className="text-xs font-medium text-gray-600 block mb-1">DMC Submission</label>
          <input name="dmc_submission_date" type="date" defaultValue={defaultRow?.dmc_submission_date ?? ''} className={fieldCls} />
        </div>
        <div>
          <label className="text-xs font-medium text-gray-600 block mb-1">Payroll Release</label>
          <input name="payroll_release_date" type="date" defaultValue={defaultRow?.payroll_release_date ?? ''} className={fieldCls} />
        </div>
        <div>
          <label className="text-xs font-medium text-gray-600 block mb-1">Status</label>
          <select name="status" defaultValue={defaultRow?.status ?? 'open'} className={selectCls}>
            <option value="open">Open</option>
            <option value="closed">Closed</option>
          </select>
        </div>
        <div className="col-span-2 sm:col-span-7 flex gap-2">
          <button type="submit" disabled={isPending}
            className={cn(TAP_MD, 'text-sm px-4 py-1.5 bg-blue-600 text-white rounded-lg hover:bg-blue-700 disabled:opacity-50')}>
            {defaultRow ? 'Save Changes' : 'Add Period'}
          </button>
          <button type="button" onClick={() => { setShowAdd(false); setEditingId(null) }}
            className={cn(TAP_MD, 'text-sm text-gray-500 hover:text-gray-700')}>Cancel</button>
        </div>
      </form>
    )
  }

  return (
    <div className="space-y-4">
      {error && <div className="text-sm text-red-600 bg-red-50 border border-red-200 rounded-lg px-4 py-2">{error}</div>}
      {canEdit && showAdd && renderPeriodForm()}
      {canEdit && editingRow && renderPeriodForm(editingRow)}

      {autoCloseGraceDays !== undefined && (
        <p className="text-xs text-gray-500">
          Open periods close automatically {autoCloseGraceDays} {autoCloseGraceDays === 1 ? 'day' : 'days'} after they end (a batch can set its own on the Batches page); a reopened period closes again the same way.
        </p>
      )}

      <div className="flex flex-wrap gap-3 items-end bg-gray-50 border border-gray-200 rounded-lg p-3">
        <div className="flex-1 min-w-[180px]">
          <label className="block text-xs text-gray-500 mb-1">Batch</label>
          <select value={filterBatch} onChange={(e) => setFilterBatch(e.target.value)}
            className={cn(TAP_SELECT_MD, 'w-full border border-gray-300 rounded-md px-3 py-1.5 text-base md:text-sm')}>
            <option value="">All Batches</option>
            {batches.map((b) => (
              <option key={b.id} value={b.id}>Batch {b.batch_number}</option>
            ))}
          </select>
        </div>
        <div className="flex-1 min-w-[180px]">
          <label className="block text-xs text-gray-500 mb-1">Period Code</label>
          <select value={filterCode} onChange={(e) => setFilterCode(e.target.value)}
            className={cn(TAP_SELECT_MD, 'w-full border border-gray-300 rounded-md px-3 py-1.5 text-base md:text-sm')}>
            <option value="">All Periods</option>
            {distinctCodes.map((c) => <option key={c} value={c}>{c}</option>)}
          </select>
        </div>
        <div className="flex-1 min-w-[140px]">
          <label className="block text-xs text-gray-500 mb-1">Status</label>
          <select value={filterStatus} onChange={(e) => setFilterStatus(e.target.value)}
            className={cn(TAP_SELECT_MD, 'w-full border border-gray-300 rounded-md px-3 py-1.5 text-base md:text-sm')}>
            <option value="">All</option>
            <option value="open">Open</option>
            <option value="closed">Closed</option>
          </select>
        </div>
        <button type="button" onClick={() => { setFilterBatch(''); setFilterCode(''); setFilterStatus('') }}
          className={cn(TAP_MD, 'text-sm text-gray-600 hover:text-gray-900 px-3 py-1.5')}>
          Reset
        </button>
        <div className="text-xs text-gray-500 ml-auto">
          Showing {filtered.length} of {initialData.length}
        </div>
      </div>

      <div className="bg-white border border-gray-200 rounded-xl overflow-hidden">
        <table className="w-full text-sm text-gray-900">
          <thead className="bg-gray-50 border-b border-gray-200">
            <tr className="text-gray-600">
              <th className={`text-left px-4 ${padY} font-medium`}>Batch</th>
              <th className={`text-left px-4 ${padY} font-medium`}>Period Code</th>
              <th className={`text-left px-4 ${padY} font-medium`}>Cut-off Start</th>
              <th className={`text-left px-4 ${padY} font-medium`}>Cut-off End</th>
              <th className={`text-left px-4 ${padY} font-medium`}>DMC Submission</th>
              <th className={`text-left px-4 ${padY} font-medium`}>Payroll Release</th>
              <th className={`text-left px-4 ${padY} font-medium`}>Status</th>
              {canEdit && <th className={`text-right px-4 ${padY} font-medium`}>Action</th>}
            </tr>
          </thead>
          <tbody className="divide-y divide-gray-100">
            {filtered.map((p) => {
              const batch = batches.find((b) => b.id === p.batch_id)
              return (
                <tr key={p.id} className="hover:bg-gray-50">
                  <td className={`px-4 ${padY} text-gray-600`}>{batch ? `Batch ${batch.batch_number}` : '—'}</td>
                  <td className={`px-4 ${padY} font-mono font-medium`}>{p.period_code}</td>
                  <td className={`px-4 ${padY} text-gray-700`}>{p.start_date}</td>
                  <td className={`px-4 ${padY} text-gray-700`}>{p.end_date}</td>
                  <td className={`px-4 ${padY} text-gray-700`}>{p.dmc_submission_date ?? '—'}</td>
                  <td className={`px-4 ${padY} text-gray-700`}>{p.payroll_release_date ?? '—'}</td>
                  <td className={`px-4 ${padY}`}>
                    <span className={`inline-flex px-2 py-0.5 rounded-full text-xs font-medium ${
                      p.status === 'open' ? 'bg-green-100 text-green-800' : 'bg-gray-100 text-gray-600'
                    }`}>
                      {p.status === 'open' ? 'Open' : 'Closed'}
                    </span>
                  </td>
                  {canEdit && (
                    <td className={`px-4 ${padY} text-right`}>
                      <div className="flex justify-end gap-3">
                        <button onClick={() => handleStatusToggle(p)} disabled={isPending}
                          className={cn(TAP_MD, 'text-xs text-amber-600 hover:text-amber-800 font-medium disabled:opacity-50')}>
                          {p.status === 'open' ? 'Close' : 'Reopen'}
                        </button>
                        <button onClick={() => { if (editingId !== p.id) setEditingOriginalCode(p.period_code); setEditingId(p.id); setShowAdd(false) }}
                          className={cn(TAP_MD, 'text-xs text-blue-600 hover:text-blue-800 font-medium')}>
                          Edit
                        </button>
                        <button onClick={() => handleDelete(p.id)}
                          className={cn(TAP_MD, 'text-xs text-red-500 hover:text-red-700 font-medium')}>
                          Delete
                        </button>
                      </div>
                    </td>
                  )}
                </tr>
              )
            })}
            {filtered.length === 0 && (
              <tr><td colSpan={canEdit ? 8 : 7} className="px-4 py-10 text-center text-gray-400">
                {initialData.length === 0 ? 'No payroll periods yet.' : 'No periods match these filters.'}
              </td></tr>
            )}
          </tbody>
        </table>
      </div>

      <ConfirmActionDialog
        open={deleteOpen}
        onOpenChange={setDeleteOpen}
        title="Delete this payroll period?"
        description="Any SA payroll DMCs filed under this period, and their cell edits, are deleted with it. This cannot be undone."
        confirmLabel="Delete"
        pendingLabel="Deleting…"
        pending={isDeleting}
        onConfirm={runDelete}
      />
      {canEdit && !showAdd && !editingId && (
        <button onClick={() => setShowAdd(true)}
          className={cn(TAP_MD, 'text-sm text-blue-600 hover:text-blue-800 font-medium')}>
          + Add Payroll Period
        </button>
      )}
    </div>
  )
}
