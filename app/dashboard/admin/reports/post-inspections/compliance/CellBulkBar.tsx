'use client'

// Sticky bulk-action bar + required-reason modal for the cell submission list.
// Self-contained (decoupled from the queue-page BulkActionBar, whose reason
// dialog is coupled to the review-status taxonomy). Calls the void/restore/
// bulk-amend actions, toasts an {applied, skipped} summary, then clears the
// selection and asks the parent to refresh (matrix + tiles).

import { useEffect, useRef, useState } from 'react'
import { toast } from 'sonner'
import { useFocusTrap } from '@/lib/use-focus-trap'
import { isPageCovered } from '@/lib/auth/page-cover'
import { cn } from '@/lib/utils'
import { TAP_MD } from '@/lib/ui/tap-target'
import type { InspectionShift } from '@/lib/post-inspections/types'
import { voidInspectionSubmissions, restoreInspectionSubmissions, bulkAmendShift } from './actions'

type BulkAction = { kind: 'void' } | { kind: 'restore' } | { kind: 'amend'; shift: InspectionShift }

export default function CellBulkBar({ selectedIds, onClear, onDone }: {
  selectedIds: string[]
  onClear: () => void
  onDone: () => void
}) {
  const [action, setAction] = useState<BulkAction | null>(null)
  const [reason, setReason] = useState('')
  const [busy, setBusy] = useState(false)
  const dialogRef = useRef<HTMLDivElement>(null)

  function open(a: BulkAction) { setReason(''); setAction(a) }

  // This modal is nested inside the SubmissionDrawer's Radix Sheet. Radix's
  // DismissableLayer registers a capture-phase Escape handler on `document`;
  // a plain bubble listener fires too late, so the Sheet closes and takes the
  // modal + selection down with it. A capture-phase `window` listener runs
  // before Radix's and stopPropagation()s Escape so it only closes THIS modal.
  // Mirrors AmendDialog / EscalateArrivalModal exactly.
  useFocusTrap(!!action, dialogRef)
  useEffect(() => {
    if (!action) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return
      // The account-mismatch cover is up: keys on the cover must not close this modal and drop the typed reason.
      if (isPageCovered()) return
      e.preventDefault()
      e.stopPropagation()
      if (!busy) setAction(null)
    }
    window.addEventListener('keydown', onKey, true)
    const prevOverflow = document.body.style.overflow
    document.body.style.overflow = 'hidden'
    return () => {
      window.removeEventListener('keydown', onKey, true)
      document.body.style.overflow = prevOverflow
    }
  }, [action, busy])

  async function confirm() {
    if (!action || !reason.trim() || busy) return
    setBusy(true)
    const ids = selectedIds
    const r = reason.trim()
    const res = action.kind === 'void' ? await voidInspectionSubmissions({ ids, reason: r })
      : action.kind === 'restore' ? await restoreInspectionSubmissions({ ids, reason: r })
      : await bulkAmendShift({ ids, shift: action.shift, reason: r })
    setBusy(false)
    setAction(null); setReason('')
    if ('error' in res) { toast.error(res.error); return }
    toast.success(`Applied ${res.applied}${res.skipped.length ? ` · skipped ${res.skipped.length}` : ''}`)
    onClear(); onDone()
  }

  const label = action?.kind === 'void' ? 'Void' : action?.kind === 'restore' ? 'Restore'
    : action?.kind === 'amend' ? `Amend to ${action.shift}` : ''

  return (
    <>
      <div className="sticky bottom-0 z-10 mt-3 flex flex-wrap items-center gap-2 rounded-lg border bg-white p-2 text-sm shadow">
        <span className="font-medium">{selectedIds.length} selected</span>
        <button type="button" className={cn('rounded border px-2 py-1 text-xs hover:bg-rose-50', TAP_MD)} onClick={() => open({ kind: 'void' })}>Void…</button>
        <button type="button" className={cn('rounded border px-2 py-1 text-xs hover:bg-emerald-50', TAP_MD)} onClick={() => open({ kind: 'restore' })}>Restore…</button>
        <button type="button" className={cn('rounded border px-2 py-1 text-xs hover:bg-gray-50', TAP_MD)} onClick={() => open({ kind: 'amend', shift: 'DS' })}>→ DS…</button>
        <button type="button" className={cn('rounded border px-2 py-1 text-xs hover:bg-gray-50', TAP_MD)} onClick={() => open({ kind: 'amend', shift: 'NS' })}>→ NS…</button>
        <button type="button" className={cn('ml-auto rounded border px-2 py-1 text-xs hover:bg-gray-50', TAP_MD)} onClick={onClear}>Clear</button>
      </div>

      {action && (
        <div
          // tap-ok: full-screen dismiss backdrop. `inset-0` is already the whole
          // viewport — there is nothing to grow, and it is not a control a thumb aims
          // for. The dialog's own buttons are the targets.
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4"
          onClick={() => { if (!busy) setAction(null) }}>
          <div ref={dialogRef} role="dialog" aria-modal="true" aria-labelledby="cell-bulk-title"
            className="w-full max-w-md rounded-lg bg-white p-5 shadow-xl" onClick={(e) => e.stopPropagation()}>
            <h3 id="cell-bulk-title" className="text-base font-semibold text-gray-900">
              {label} {selectedIds.length} submission{selectedIds.length === 1 ? '' : 's'}
            </h3>
            <p className="mt-1 text-sm text-gray-600">A reason is required — it is recorded in the audit trail.</p>
            <textarea autoFocus rows={3} value={reason} onChange={(e) => setReason(e.target.value)}
              className={cn('mt-3 w-full rounded-md border p-2 text-base md:text-sm', TAP_MD)} placeholder="Reason…" aria-label="Reason" />
            <div className="mt-3 flex justify-end gap-2">
              <button type="button" className={cn('rounded-md border px-3 py-1.5 text-sm', TAP_MD)} disabled={busy}
                onClick={() => setAction(null)}>Cancel</button>
              <button type="button" disabled={!reason.trim() || busy}
                className={cn(`rounded-md px-3 py-1.5 text-sm text-white ${reason.trim() && !busy ? 'bg-gray-900 hover:bg-gray-800' : 'bg-gray-300'}`, TAP_MD)}
                onClick={confirm}>{busy ? 'Working…' : 'Confirm'}</button>
            </div>
          </div>
        </div>
      )}
    </>
  )
}
