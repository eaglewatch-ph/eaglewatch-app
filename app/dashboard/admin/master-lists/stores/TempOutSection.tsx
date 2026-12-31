'use client'

import { useId, useState, useTransition, type TransitionStartFunction } from 'react'
import { toast } from 'sonner'
import { PhtDate } from '@/components/datetime/PhtDate'
import { Button } from '@/components/ui/button'
import { EmptyState } from '@/components/ui/empty-state'
import { Input } from '@/components/ui/input'
import { Panel } from '@/components/ui/panel'
import ConfirmActionDialog from '@/components/ConfirmActionDialog'
import { isNextRedirect } from '@/lib/offline/queue-handlers'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'
import { actionFailureText, maybeDoneText } from '@/lib/ui/failure-text'
import { isSignedOutRejection } from '@/lib/auth/signed-out'
import { UNSAVED_EDITS_TOAST_TEXT, noteServerReached, useSafeRefresh } from '@/lib/ui/safe-refresh'
import { addTempOut, updateTempOut, deleteTempOut } from './temp-out-actions'
import type { GuardOption } from '../_shared/guard-options-loader'
import InlineGuardPicker from '../_shared/InlineGuardPicker'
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

// One table for both widths. From `md` it scrolls sideways with the action column pinned right (opaque: it takes its
// row's own background, hover included); below `md` each row is a card and every cell names itself from `data-label`.
const ROW = 'max-md:block max-md:rounded-lg max-md:border max-md:p-3'
const CELL = 'px-3 py-2 align-top max-md:block max-md:px-0 max-md:py-1 md:border-b max-md:before:block max-md:before:text-xs max-md:before:font-normal max-md:before:text-muted-foreground max-md:before:content-[attr(data-label)]'
const ACTION_CELL = 'px-3 py-2 align-top max-md:block max-md:px-0 max-md:pt-2 md:sticky md:right-0 md:z-[1] md:border-b md:bg-inherit md:shadow-[-6px_0_6px_-6px_rgba(0,0,0,0.12)]'
const HEAD = 'border-b px-3 py-2 text-left text-xs font-semibold text-muted-foreground'
const TYPED_NOTE = <p className="mt-1 text-xs text-warning-fg">Typed names don&apos;t appear on rosters or exam pages — pick from the list if the guard has a record.</p>

// Both dates are YYYY-MM-DD from a date input, so text order is day order. A blank side is open-ended.
const endsBeforeStart = (start: string, end: string) => !!start && !!end && end < start

function EndBeforeStartNote({ id }: { id: string }) {
  return <p id={id} role="alert" className="mt-1 text-xs text-danger-fg">The end date is before the start date.</p>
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
    <tr className={cn('bg-warning-surface', ROW)}>
      <td data-label="Branch" className={cn(CELL, 'break-words font-medium')}>{row.branch_name ?? '—'}</td>
      <td data-label="SA" className={CELL}>{saForStore(row.detachment_id)}</td>
      <td data-label="Guard name" className={CELL}>
        {guardOptions && (
          <div className="mb-1">
            <InlineGuardPicker guardOptions={guardOptions} disabled={isPending}
              onPick={(g) => { setEmployeeId(g.id); setName(g.full_name); setPhone(g.phone ?? '') }} />
          </div>
        )}
        <Input value={name} onChange={(e) => { setName(e.target.value); setEmployeeId(null) }} aria-label="Guard name"
          className={cn(TAP_MD, 'bg-card')} />
        {guardOptions && !employeeId && name.trim() && TYPED_NOTE}
      </td>
      <td data-label="Phone" className={CELL}>
        <Input value={phone} onChange={(e) => { setPhone(e.target.value); setClearPhone(false) }} aria-label="Phone"
          placeholder={phonesFailed ? 'Phone unavailable — leave blank to keep' : undefined}
          className={cn(TAP_MD, 'bg-card font-mono')} />
        {phonesFailed && (
          <label className="mt-1 flex items-center gap-1.5 text-xs text-muted-foreground">
            <input type="checkbox" className={cn(TAP_MD, 'size-4 align-middle accent-primary')} checked={clearPhone} onChange={(e) => { setClearPhone(e.target.checked); if (e.target.checked) setPhone('') }} />
            Clear phone
          </label>
        )}
      </td>
      <td data-label="Reason" className={CELL}>
        <Input value={reason} onChange={(e) => setReason(e.target.value)} aria-label="Reason" className={cn(TAP_MD, 'bg-card')} />
      </td>
      <td data-label="Start date" className={CELL}>
        <Input type="date" value={startDate} onChange={(e) => setStartDate(e.target.value)} aria-label="Start date"
          className={cn(TAP_MD, 'bg-card md:min-w-36')} />
      </td>
      <td data-label="End date" className={CELL}>
        <Input type="date" value={endDate} onChange={(e) => setEndDate(e.target.value)} aria-label="End date"
          aria-invalid={badDates || undefined} aria-describedby={badDates ? endNoteId : undefined}
          className={cn(TAP_MD, 'bg-card md:min-w-36')} />
        {badDates && <EndBeforeStartNote id={endNoteId} />}
      </td>
      <td className={ACTION_CELL}>
        <div className="flex flex-wrap gap-2 md:w-24 md:flex-col">
          <Button type="button" size="sm" disabled={isPending || !name.trim() || badDates} onClick={save} className={TAP_MD}>Save</Button>
          <Button type="button" variant="outline" size="sm" disabled={isPending} onClick={remove} className={cn(TAP_MD, 'text-danger-fg')}>Delete</Button>
          <Button type="button" variant="ghost" size="sm" disabled={isPending} onClick={onClose} className={TAP_MD}>Cancel</Button>
        </div>
        {error && <p role="alert" className="mt-1 text-xs text-danger-fg md:w-24">{error}</p>}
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
    <tr className={cn('bg-warning-surface', ROW)}>
      <td data-label="Branch" className={CELL}>
        <select value={storeId} onChange={(e) => setStoreId(e.target.value)} aria-label="Branch"
          className={cn(TAP_SELECT_MD, 'w-full rounded-md border border-input bg-card px-2 text-base md:text-sm')}>
          <option value="">— Select —</option>
          {stores.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
        </select>
      </td>
      <td data-label="SA" className={CELL}>{saForStore(storeId || null)}</td>
      <td data-label="Guard name" className={CELL}>
        {guardOptions && (
          <div className="mb-1">
            <InlineGuardPicker guardOptions={guardOptions} disabled={isPending}
              onPick={(g) => { setEmployeeId(g.id); setName(g.full_name); setPhone(g.phone ?? '') }} />
          </div>
        )}
        <Input value={name} onChange={(e) => { setName(e.target.value); setEmployeeId(null) }} placeholder="Guard name" aria-label="Guard name"
          className={cn(TAP_MD, 'bg-card')} />
        {guardOptions && !employeeId && name.trim() && TYPED_NOTE}
      </td>
      <td data-label="Phone" className={CELL}>
        <Input value={phone} onChange={(e) => setPhone(e.target.value)} placeholder="Phone" aria-label="Phone"
          className={cn(TAP_MD, 'bg-card font-mono')} />
      </td>
      <td data-label="Reason" className={CELL}>
        <Input value={reason} onChange={(e) => setReason(e.target.value)} placeholder="e.g. VL, Borrowed by..." aria-label="Reason"
          className={cn(TAP_MD, 'bg-card')} />
      </td>
      <td data-label="Start date" className={CELL}>
        <Input type="date" value={startDate} onChange={(e) => setStartDate(e.target.value)} aria-label="Start date"
          className={cn(TAP_MD, 'bg-card md:min-w-36')} />
      </td>
      <td data-label="End date" className={CELL}>
        <Input type="date" value={endDate} onChange={(e) => setEndDate(e.target.value)} aria-label="End date"
          aria-invalid={badDates || undefined} aria-describedby={badDates ? endNoteId : undefined}
          className={cn(TAP_MD, 'bg-card md:min-w-36')} />
        {badDates && <EndBeforeStartNote id={endNoteId} />}
      </td>
      <td className={ACTION_CELL}>
        <div className="flex flex-wrap gap-2 md:w-24 md:flex-col">
          <Button type="button" size="sm" disabled={isPending || !name.trim() || badDates} onClick={save} className={TAP_MD}>Save</Button>
          <Button type="button" variant="ghost" size="sm" disabled={isPending} onClick={onClose} className={TAP_MD}>Cancel</Button>
        </div>
        {addError && <p role="alert" className="mt-1 text-xs text-danger-fg md:w-24">{addError}</p>}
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
    <Panel title="Temporary out" className="mt-6">
      <ConfirmActionDialog
        open={deleteOpen}
        onOpenChange={setDeleteOpen}
        title={`Delete temp-out entry for ${deleteTarget?.name ?? ''}?`}
        description="This cannot be undone."
        confirmLabel="Delete"
        confirmVariant="destructive"
        pendingLabel="Deleting…"
        pending={isDeleting}
        onConfirm={runDelete}
      />
      <div className="md:overflow-x-auto md:rounded-lg md:border">
        <table className="w-full border-separate border-spacing-0 text-sm max-md:block">
          <thead className="max-md:hidden">
            <tr className="bg-muted">
              <th className={cn(HEAD, 'min-w-[160px]')}>Branch</th>
              <th className={cn(HEAD, 'min-w-[100px]')}>SA</th>
              <th className={cn(HEAD, 'min-w-[160px]')}>Guard name</th>
              <th className={cn(HEAD, 'min-w-[120px]')}>Phone</th>
              <th className={cn(HEAD, 'min-w-[140px]')}>Reason</th>
              <th className={cn(HEAD, 'min-w-[120px]')}>Start date</th>
              <th className={cn(HEAD, 'min-w-[120px]')}>End date</th>
              {!readOnly && <th className={cn(HEAD, 'sticky right-0 z-[1] bg-muted shadow-[-6px_0_6px_-6px_rgba(0,0,0,0.12)]')}>Action</th>}
            </tr>
          </thead>
          <tbody className="max-md:flex max-md:flex-col max-md:gap-2 md:[&>tr:last-child>td]:border-b-0">
            {rows.map((r) =>
              !readOnly && editId === r.id ? (
                <EditRow key={r.id} row={r} phonesFailed={phonesFailed} saForStore={saForStore} guardOptions={guardOptions}
                  isPending={isPending} startTransition={startTransition}
                  onClose={() => setEditId(null)} onRequestDelete={requestDelete} />
              ) : (
                <tr key={r.id} className={cn('bg-card hover:bg-muted', ROW)}>
                  <td data-label="Branch" className={cn(CELL, 'break-words font-medium')}>{r.branch_name ?? '—'}</td>
                  <td data-label="SA" className={CELL}>{saForStore(r.detachment_id)}</td>
                  <td data-label="Guard name" className={cn(CELL, 'break-words font-semibold')}>{guardNameLabel(r.guard_name)}</td>
                  <td data-label="Phone" className={cn(CELL, 'font-mono')}>{r.guard_phone || (phonesFailed ? 'unavailable' : '—')}</td>
                  <td data-label="Reason" className={cn(CELL, 'break-words')}>{r.reason || '—'}</td>
                  <td data-label="Start date" className={CELL}>{r.start_date ? <PhtDate ymd={r.start_date} /> : '—'}</td>
                  <td data-label="End date" className={CELL}>{r.end_date ? <PhtDate ymd={r.end_date} /> : '—'}</td>
                  {!readOnly && (
                    <td className={ACTION_CELL}>
                      {/* Locked while a save runs: opening another form would unmount the one that has to show a failure. */}
                      <Button type="button" variant="ghost" size="sm" disabled={isPending} onClick={() => { setEditId(r.id); setShowAdd(false) }}
                        className={TAP_MD}>Edit</Button>
                    </td>
                  )}
                </tr>
              )
            )}
            {!readOnly && showAdd && <AddForm saForStore={saForStore} stores={stores} guardOptions={guardOptions} isPending={isPending} startTransition={startTransition}
              onClose={() => setShowAdd(false)} />}
            {rows.length === 0 && !showAdd && (
              <tr className="max-md:block">
                <td colSpan={readOnly ? 7 : 8} className="px-4 max-md:block">
                  <EmptyState kind="nothing-yet" message="No temporary out guards." />
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
      {!readOnly && !showAdd && (
        <Button type="button" variant="outline" size="sm" disabled={isPending} onClick={() => { setShowAdd(true); setEditId(null) }}
          className={cn(TAP_MD, 'mt-3')}>
          + Add Temporary Out Guard
        </Button>
      )}
    </Panel>
  )
}
