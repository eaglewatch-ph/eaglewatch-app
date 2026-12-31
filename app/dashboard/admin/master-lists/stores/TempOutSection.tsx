'use client'

import { useId, useState, useTransition, type TransitionStartFunction } from 'react'
import { toast } from 'sonner'
import ConfirmActionDialog from '@/components/ConfirmActionDialog'
import { isNextRedirect } from '@/lib/offline/queue-handlers'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'
import { actionFailureText, maybeDoneText } from '@/lib/ui/failure-text'
import { isSignedOutRejection } from '@/lib/auth/signed-out'
import { UNSAVED_EDITS_TOAST_TEXT, noteServerReached, useSafeRefresh } from '@/lib/ui/safe-refresh'
import { addTempOut, updateTempOut, deleteTempOut } from './temp-out-actions'
import type { GuardOption } from '../_shared/guard-options-loader'
import { TAP_MD, TAP_SELECT_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'
import { guardNameLabel } from '@/lib/manpower/guard-name'

interface TempOutRow {
  id: string
  detachment_id: string | null
  guard_name: string | null
  guard_phone: string | null
  employee_id?: string | null
  reason: string | null
  start_date?: string | null
  end_date?: string | null
  branch_name?: string | null
}

interface StoreOption {
  id: string
  name: string
  sa_name_raw: string | null
}

interface Props {
  rows: TempOutRow[]
  stores: StoreOption[]
  guardOptions?: GuardOption[]
  /** Non-admin viewer (an SA on the manpower pages): list only. The write actions are admin-only
   *  (requireAdminSectionEdit), so the Add / Edit controls are not rendered at all rather than shown and refused. */
  readOnly?: boolean
  /** The phone read failed (guard phones come from a gated RPC): every phone is unknown, so the edit form must keep the
   *  stored phone unless the user types a new one or presses "Clear phone" (never submit the unknown as a clear). */
  phonesFailed?: boolean
}

// Both dates are YYYY-MM-DD from a date input, so text order is day order. A blank side is open-ended.
const endsBeforeStart = (start: string, end: string) => !!start && !!end && end < start

function EndBeforeStartNote({ id }: { id: string }) {
  return <p id={id} role="alert" className="mt-1 text-xs text-danger-fg">The end date is before the start date.</p>
}

function InlineGuardPicker({ guardOptions, onPick, disabled }: {
  guardOptions: GuardOption[]
  onPick: (g: GuardOption) => void
  disabled: boolean
}) {
  const [q, setQ] = useState('')
  const query = q.toLowerCase().trim()
  const filtered = query
    ? guardOptions.filter((g) =>
        g.full_name.toLowerCase().includes(query) ||
        g.guard_code?.toLowerCase().includes(query)).slice(0, 8)
    : []
  return (
    <div className="relative">
      <input
        value={q}
        onChange={(e) => setQ(e.target.value)}
        placeholder="Search guards…"
        className={cn(TAP_MD, 'w-full border border-gray-300 rounded px-2 py-1 text-base md:text-xs focus:outline-none focus:ring-2 focus:ring-blue-400')}
      />
      {filtered.length > 0 && (
        <div className="absolute z-20 left-0 top-full mt-1 w-64 bg-white rounded-lg shadow-xl border border-gray-200 max-h-48 overflow-y-auto">
          {filtered.map((g) => (
            <button key={g.id} type="button" disabled={disabled}
              onClick={() => { onPick(g); setQ('') }}
              className={cn(TAP_MD, 'w-full text-left px-2.5 py-1.5 hover:bg-blue-50 text-xs')}>
              <span className="font-semibold text-gray-900">{g.full_name}</span>
              {g.guard_code && <span className="text-gray-400 ml-1 font-mono">#{g.guard_code}</span>}
            </button>
          ))}
        </div>
      )}
    </div>
  )
}

// Module scope on purpose: declared inside TempOutSection it was a NEW component type on every
// render, so any parent state change (the delete dialog opening, a transition flipping) remounted
// the row and wiped what was typed in it — cancelling the delete dialog would have thrown the edits away.
function EditRow({ row, saForStore, guardOptions, isPending, startTransition, onClose, onRequestDelete, phonesFailed }: {
  row: TempOutRow
  phonesFailed: boolean
  saForStore: (detId: string | null) => string
  guardOptions?: GuardOption[]
  isPending: boolean
  startTransition: TransitionStartFunction
  onClose: () => void
  onRequestDelete: (row: TempOutRow) => void
}) {
  const [name, setName] = useState(row.guard_name ?? '')
  const [phone, setPhone] = useState(row.guard_phone ?? '')
  // Only meaningful while phonesFailed: the user pressed "Clear phone" (the one way to submit an intentional clear).
  const [clearPhone, setClearPhone] = useState(false)
  const [employeeId, setEmployeeId] = useState<string | null>(row.employee_id ?? null)
  const [reason, setReason] = useState(row.reason ?? '')
  const [startDate, setStartDate] = useState(row.start_date ?? '')
  const [endDate, setEndDate] = useState(row.end_date ?? '')
  const [error, setError] = useState<string | null>(null)
  const safeRefresh = useSafeRefresh()
  const endNoteId = useId()
  const badDates = endsBeforeStart(startDate, endDate)

  const save = () => {
    if (!name.trim() || badDates) return
    setError(null)
    startTransition(async () => {
      try {
        // undefined = keep the stored phone (it could not be read, so it is not ours to overwrite); null = clear it.
        const phoneArg = phonesFailed
          ? (clearPhone ? null : phone.trim() ? phone : undefined)
          : phone
        await updateTempOut(row.id, name, phoneArg, reason, startDate, endDate, employeeId)
        noteServerReached() // updateTempOut revalidates the route on every return: an owed refresh from an earlier rejection is covered
        onClose()
      } catch (err) {
        if (isNextRedirect(err)) return // navigating away — no error text
        addBreadcrumbLazy('action.rejected', 'temp-out:update')
        // The call itself rejected (network drop, deploy): the edit may have landed with only the response lost.
        // The rows come from props, so one refresh shows the truth; this row keeps what was typed.
        setError(actionFailureText(err, maybeDoneText('Save', 'saved')))
        // Awaited inside the transition: the Save / Delete buttons stay locked until the (probed) refresh is decided.
        if (!isSignedOutRejection(err)) await safeRefresh({ message: UNSAVED_EDITS_TOAST_TEXT })
      }
    })
  }
  const remove = () => onRequestDelete(row)

  return (
    <tr className="bg-yellow-50">
      <td className="px-3 py-2 border border-gray-300 text-sm font-medium text-gray-700">{row.branch_name ?? '—'}</td>
      <td className="px-3 py-2 border border-gray-300 text-sm text-gray-700">{saForStore(row.detachment_id)}</td>
      <td className="px-3 py-2 border border-gray-300">
        {guardOptions && (
          <div className="mb-1">
            <InlineGuardPicker guardOptions={guardOptions} disabled={isPending}
              onPick={(g) => { setEmployeeId(g.id); setName(g.full_name); setPhone(g.phone ?? '') }} />
          </div>
        )}
        <input value={name} onChange={(e) => { setName(e.target.value); setEmployeeId(null) }}
          className={cn(TAP_MD, 'w-full border border-gray-300 rounded px-2 py-1 text-base md:text-sm')} />
        {guardOptions && !employeeId && name.trim() && (
          <p className="text-[10px] text-amber-600 mt-0.5">
            Typed names don&apos;t appear on rosters or exam pages — pick from the list if the guard has a record.
          </p>
        )}
      </td>
      <td className="px-3 py-2 border border-gray-300">
        <input value={phone} onChange={(e) => { setPhone(e.target.value); setClearPhone(false) }}
          placeholder={phonesFailed ? 'Phone unavailable — leave blank to keep' : undefined}
          className={cn(TAP_MD, 'w-full border border-gray-300 rounded px-2 py-1 text-base md:text-sm font-mono')} />
        {phonesFailed && (
          <label className="mt-1 flex items-center gap-1 text-[10px] text-gray-600">
            <input type="checkbox" className={cn(TAP_MD, 'size-4 align-middle')} checked={clearPhone} onChange={(e) => { setClearPhone(e.target.checked); if (e.target.checked) setPhone('') }} />
            Clear phone
          </label>
        )}
      </td>
      <td className="px-3 py-2 border border-gray-300">
        <input value={reason} onChange={(e) => setReason(e.target.value)}
          className={cn(TAP_MD, 'w-full border border-gray-300 rounded px-2 py-1 text-base md:text-sm')} />
      </td>
      <td className="px-3 py-2 border border-gray-300">
        <input type="date" value={startDate} onChange={(e) => setStartDate(e.target.value)}
          className={cn(TAP_MD, 'w-full border border-gray-300 rounded px-2 py-1 text-base md:text-sm')} />
      </td>
      <td className="px-3 py-2 border border-gray-300">
        <input type="date" value={endDate} onChange={(e) => setEndDate(e.target.value)}
          aria-invalid={badDates || undefined} aria-describedby={badDates ? endNoteId : undefined}
          className={cn(TAP_MD, 'w-full border border-gray-300 rounded px-2 py-1 text-base md:text-sm')} />
        {badDates && <EndBeforeStartNote id={endNoteId} />}
      </td>
      <td className="px-3 py-2 border border-gray-300 text-center">
        <div className="flex gap-1 justify-center">
          <button type="button" disabled={isPending || !name.trim() || badDates} onClick={save}
            className={cn(TAP_MD, 'text-xs bg-blue-600 text-white rounded px-2 py-1 hover:bg-blue-700 disabled:opacity-50')}>Save</button>
          <button type="button" disabled={isPending} onClick={remove}
            className={cn(TAP_MD, 'text-xs bg-red-50 text-red-600 rounded px-2 py-1 hover:bg-red-100')}>Delete</button>
          <button type="button" disabled={isPending} onClick={onClose}
            className={cn(TAP_MD, 'text-xs text-gray-500 hover:text-gray-700 px-2 py-1 disabled:opacity-50')}>Cancel</button>
        </div>
        {error && <p className="text-[10px] text-red-600 mt-1">{error}</p>}
      </td>
    </tr>
  )
}

function AddForm({ saForStore, stores, guardOptions, isPending, startTransition, onClose }: {
  saForStore: (detId: string | null) => string
  stores: StoreOption[]
  guardOptions?: GuardOption[]
  isPending: boolean
  startTransition: TransitionStartFunction
  onClose: () => void
}) {
  const [name, setName] = useState('')
  const [phone, setPhone] = useState('')
  const [employeeId, setEmployeeId] = useState<string | null>(null)
  const [reason, setReason] = useState('')
  const [storeId, setStoreId] = useState('')
  const [startDate, setStartDate] = useState('')
  const [endDate, setEndDate] = useState('')
  const [addError, setAddError] = useState<string | null>(null)
  const safeRefresh = useSafeRefresh()
  const endNoteId = useId()
  const badDates = endsBeforeStart(startDate, endDate)

  const save = () => {
    if (!name.trim() || badDates) return
    setAddError(null)
    startTransition(async () => {
      try {
        await addTempOut(storeId || null, name, phone, reason, startDate, endDate, employeeId)
        noteServerReached() // addTempOut revalidates the route on every return: an owed refresh from an earlier rejection is covered
        onClose()
      } catch (err) {
        if (isNextRedirect(err)) return // navigating away — no error text
        addBreadcrumbLazy('action.rejected', 'temp-out:add')
        // The call itself rejected (network drop, deploy): the entry may already be added. The rows come from
        // props, so one refresh shows the truth; the form keeps what was typed.
        setAddError(actionFailureText(err, maybeDoneText('Add', 'added')))
        if (!isSignedOutRejection(err)) await safeRefresh()
      }
    })
  }

  return (
    <tr className="bg-yellow-50">
      <td className="px-3 py-2 border border-gray-300">
        <select value={storeId} onChange={(e) => setStoreId(e.target.value)}
          className={cn(TAP_SELECT_MD, 'w-full border border-gray-300 rounded px-2 py-1 text-base md:text-sm')}>
          <option value="">— Select —</option>
          {stores.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
        </select>
      </td>
      <td className="px-3 py-2 border border-gray-300 text-sm text-gray-700">
        {saForStore(storeId || null)}
      </td>
      <td className="px-3 py-2 border border-gray-300">
        {guardOptions && (
          <div className="mb-1">
            <InlineGuardPicker guardOptions={guardOptions} disabled={isPending}
              onPick={(g) => { setEmployeeId(g.id); setName(g.full_name); setPhone(g.phone ?? '') }} />
          </div>
        )}
        <input value={name} onChange={(e) => { setName(e.target.value); setEmployeeId(null) }} placeholder="Guard name"
          className={cn(TAP_MD, 'w-full border border-gray-300 rounded px-2 py-1 text-base md:text-sm')} />
        {guardOptions && !employeeId && name.trim() && (
          <p className="text-[10px] text-amber-600 mt-0.5">
            Typed names don&apos;t appear on rosters or exam pages — pick from the list if the guard has a record.
          </p>
        )}
      </td>
      <td className="px-3 py-2 border border-gray-300">
        <input value={phone} onChange={(e) => setPhone(e.target.value)} placeholder="Phone"
          className={cn(TAP_MD, 'w-full border border-gray-300 rounded px-2 py-1 text-base md:text-sm font-mono')} />
      </td>
      <td className="px-3 py-2 border border-gray-300">
        <input value={reason} onChange={(e) => setReason(e.target.value)} placeholder="e.g. VL, Borrowed by..."
          className={cn(TAP_MD, 'w-full border border-gray-300 rounded px-2 py-1 text-base md:text-sm')} />
      </td>
      <td className="px-3 py-2 border border-gray-300">
        <input type="date" value={startDate} onChange={(e) => setStartDate(e.target.value)}
          className={cn(TAP_MD, 'w-full border border-gray-300 rounded px-2 py-1 text-base md:text-sm')} />
      </td>
      <td className="px-3 py-2 border border-gray-300">
        <input type="date" value={endDate} onChange={(e) => setEndDate(e.target.value)}
          aria-invalid={badDates || undefined} aria-describedby={badDates ? endNoteId : undefined}
          className={cn(TAP_MD, 'w-full border border-gray-300 rounded px-2 py-1 text-base md:text-sm')} />
        {badDates && <EndBeforeStartNote id={endNoteId} />}
      </td>
      <td className="px-3 py-2 border border-gray-300 text-center">
        <div className="flex gap-1 justify-center">
          <button type="button" disabled={isPending || !name.trim() || badDates} onClick={save}
            className={cn(TAP_MD, 'text-xs bg-blue-600 text-white rounded px-2 py-1 hover:bg-blue-700 disabled:opacity-50')}>Save</button>
          <button type="button" disabled={isPending} onClick={onClose}
            className={cn(TAP_MD, 'text-xs text-gray-500 hover:text-gray-700 px-2 py-1 disabled:opacity-50')}>Cancel</button>
        </div>
        {addError && <p className="text-[10px] text-red-600 mt-1">{addError}</p>}
      </td>
    </tr>
  )
}

export default function TempOutSection({ rows, stores, guardOptions, readOnly = false, phonesFailed = false }: Props) {
  const [showAdd, setShowAdd] = useState(false)
  const [editId, setEditId] = useState<string | null>(null)
  const [isPending, startTransition] = useTransition()
  // The delete dialog owns its transition (`isPending` above is Save's) and keeps the target in its
  // own state with a separate `open` flag, so the guard's name in the title does not blank while
  // Radix animates the dialog out.
  const [deleteTarget, setDeleteTarget] = useState<{ id: string; name: string } | null>(null)
  const [deleteOpen, setDeleteOpen] = useState(false)
  const [isDeleting, startDelete] = useTransition()
  const safeRefresh = useSafeRefresh()

  const saForStore = (detId: string | null) => {
    if (!detId) return '—'
    return stores.find((s) => s.id === detId)?.sa_name_raw ?? '—'
  }

  function requestDelete(row: TempOutRow) {
    setDeleteTarget({ id: row.id, name: guardNameLabel(row.guard_name) })
    setDeleteOpen(true)
  }

  function runDelete() {
    const target = deleteTarget
    if (!target) return
    startDelete(async () => {
      try {
        await deleteTempOut(target.id) // revalidates the route (revalidateAll) — no router.refresh()
        noteServerReached() // an owed refresh from an earlier rejected delete / save is covered by that revalidate
        toast.success('Temp-out entry deleted')
        setEditId((cur) => (cur === target.id ? null : cur))
      } catch (e) {
        if (isNextRedirect(e)) return
        addBreadcrumbLazy('action.rejected', 'temp-out:delete')
        // The call rejected (network drop, stale action id, or a redacted server throw): the delete may have landed
        // with only the response lost. Fixed text, never e.message. The edit row stays open; the rows come from
        // props, so one refresh shows the truth (the entry disappears if the delete landed).
        toast.error(actionFailureText(e, maybeDoneText('Delete', 'deleted')))
        if (!isSignedOutRejection(e)) await safeRefresh()
      } finally {
        setDeleteOpen(false)
      }
    })
  }

  return (
    <div className="mt-6 bg-white rounded-xl border border-gray-300 overflow-hidden shadow-sm">
      <ConfirmActionDialog
        open={deleteOpen}
        onOpenChange={setDeleteOpen}
        title={`Delete temp-out entry for ${deleteTarget?.name ?? ''}?`}
        description="This cannot be undone."
        confirmLabel="Delete"
        pendingLabel="Deleting…"
        pending={isDeleting}
        onConfirm={runDelete}
      />
      <table className="w-full text-sm text-gray-900 border-collapse">
        <thead>
          <tr className="bg-yellow-400 text-yellow-900">
            <th className="px-3 py-3 text-left font-bold border border-yellow-500 min-w-[160px]">Branch</th>
            <th className="px-3 py-3 text-left font-bold border border-yellow-500 min-w-[100px]">SA</th>
            <th className="px-3 py-3 text-center font-bold border border-yellow-500 min-w-[160px]">Guard Name</th>
            <th className="px-3 py-3 text-center font-bold border border-yellow-500 min-w-[120px]">Phone</th>
            <th className="px-3 py-3 text-center font-bold border border-yellow-500 min-w-[140px]">Reason</th>
            <th className="px-3 py-3 text-center font-bold border border-yellow-500 min-w-[120px]">Start Date</th>
            <th className="px-3 py-3 text-center font-bold border border-yellow-500 min-w-[120px]">End Date</th>
            {!readOnly && <th className="px-3 py-3 text-center font-bold border border-yellow-500 w-28">Action</th>}
          </tr>
        </thead>
        <tbody>
          {rows.map((r) =>
            !readOnly && editId === r.id ? (
              <EditRow key={r.id} row={r} phonesFailed={phonesFailed} saForStore={saForStore} guardOptions={guardOptions}
                isPending={isPending} startTransition={startTransition}
                onClose={() => setEditId(null)} onRequestDelete={requestDelete} />
            ) : (
              <tr key={r.id} className="hover:bg-yellow-50">
                <td className="px-3 py-2 border border-gray-300 font-medium text-gray-900">{r.branch_name ?? '—'}</td>
                <td className="px-3 py-2 border border-gray-300 text-gray-700">{saForStore(r.detachment_id)}</td>
                <td className="px-3 py-2 border border-gray-300 font-semibold">{guardNameLabel(r.guard_name)}</td>
                <td className="px-3 py-2 border border-gray-300 font-mono text-gray-700">{r.guard_phone ?? (phonesFailed ? 'unavailable' : '')}</td>
                <td className="px-3 py-2 border border-gray-300 text-gray-700">{r.reason ?? ''}</td>
                <td className="px-3 py-2 border border-gray-300 text-sm text-gray-700">{r.start_date ?? '—'}</td>
                <td className="px-3 py-2 border border-gray-300 text-sm text-gray-700">{r.end_date ?? '—'}</td>
                {!readOnly && (
                  <td className="px-3 py-2 border border-gray-300 text-center">
                    {/* Locked while a save runs: opening another form would unmount the one that has to show a failure. */}
                    <button type="button" disabled={isPending} onClick={() => { setEditId(r.id); setShowAdd(false) }}
                      className={cn(TAP_MD, 'text-xs text-blue-600 hover:text-blue-800 font-medium disabled:opacity-50')}>Edit</button>
                  </td>
                )}
              </tr>
            )
          )}
          {!readOnly && showAdd && <AddForm saForStore={saForStore} stores={stores} guardOptions={guardOptions} isPending={isPending} startTransition={startTransition}
            onClose={() => setShowAdd(false)} />}
          {rows.length === 0 && !showAdd && (
            <tr>
              <td colSpan={readOnly ? 7 : 8} className="px-4 py-6 text-center text-gray-400">No temporary out guards.</td>
            </tr>
          )}
        </tbody>
      </table>
      {!readOnly && !showAdd && (
        <div className="px-3 py-2 border-t border-gray-200 bg-gray-50">
          <button type="button" disabled={isPending} onClick={() => { setShowAdd(true); setEditId(null) }}
            className={cn(TAP_MD, 'text-sm text-blue-600 hover:text-blue-800 font-medium disabled:opacity-50')}>
            + Add Temporary Out Guard
          </button>
        </div>
      )}
    </div>
  )
}
