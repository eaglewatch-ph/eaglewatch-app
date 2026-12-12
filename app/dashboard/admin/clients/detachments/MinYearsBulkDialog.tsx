'use client'

// Consumer-owned confirm dialog for the "Set min. exp." bulk action
// (customConfirm contract — see BulkActionBar.tsx). Mirrors
// app/dashboard/admin/human-resources/employees/list/BulkMovementDialog.tsx:
// live commit-time recount in filter-mode + a typed-count gate above the
// default bulk-confirm threshold.

import { useEffect, useState } from 'react'
import {
  Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription, DialogFooter,
} from '@/components/ui/dialog'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import RecountFailedAlert from '@/components/admin/queue-page/RecountFailedAlert'
import { TAP_MD } from '@/lib/ui/tap-target'
import type { BulkSelection, BulkResult } from '@/components/admin/queue-page/bulk-selection'
import { DEFAULT_BULK_CONFIRM_THRESHOLD } from '@/components/admin/queue-page/bulk-selection'
import { actionFailureText, failedText } from '@/lib/ui/failure-text'

type Props = {
  open: boolean
  selection: BulkSelection
  /** count the user perceives as selected (matching − excluded, or picked ids). */
  capturedCount: number
  filterSummary: string
  /** live commit-time recount (filter-mode) of the full selection; the number is used as-is. ids-mode keeps capturedCount. */
  recount: (selection: BulkSelection) => Promise<number>
  /** runs the server action; the parent wires this to bulkSetDetachmentMinYears. */
  onApply: (minYears: number, selection: BulkSelection) => Promise<BulkResult>
  /** parent hands the BulkResult back to the shell's BulkActionBar promise. */
  onResult: (result: BulkResult) => void
  /** cancel without applying (resolves the shell promise as a no-op). */
  onCancel: () => void
}

export default function MinYearsBulkDialog(props: Props) {
  const [value, setValue] = useState('')
  const [typed, setTyped] = useState('')
  const [count, setCount] = useState(props.capturedCount)
  const [recounting, setRecounting] = useState(false)
  // The recount rejected: fail closed (Apply stays disabled until a Retry succeeds).
  const [recountError, setRecountError] = useState(false)
  const [recountNonce, setRecountNonce] = useState(0)
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState<string | null>(null)

  // Reset whenever the dialog opens.
  useEffect(() => {
    if (!props.open) return
    setValue(''); setTyped(''); setErr(null); setBusy(false); setCount(props.capturedCount)
    // eslint-disable-next-line react-hooks/exhaustive-deps -- reset on open only, not whenever the captured count changes
  }, [props.open])

  // Live recount on open, and again on Retry (the nonce) without wiping what the user has typed.
  useEffect(() => {
    if (!props.open || props.selection.mode !== 'filter') return
    setRecounting(true)
    setRecountError(false)
    let cancelled = false
    // The server counts the REAL selection (filter matches minus only the exclusions that still match), so
    // the number is used as-is — subtracting excludedIds here would double-count an exclusion that left the filter.
    props.recount(props.selection)
      .then((n) => { if (!cancelled) setCount(n) })
      // Fail closed: a stale captured count could sit under the typed-count threshold while the real selection is over it.
      .catch(() => { if (!cancelled) setRecountError(true) })
      .finally(() => { if (!cancelled) setRecounting(false) })
    return () => { cancelled = true }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- re-run on open / Retry only
  }, [props.open, recountNonce])

  const parsed = value.trim() === '' ? null : Number(value)
  const validValue = parsed !== null && Number.isFinite(parsed) && parsed >= 0
  const needsTyped = count > DEFAULT_BULK_CONFIRM_THRESHOLD
  const typedOk = !needsTyped || typed.trim() === String(count)
  const canApply = !busy && !recounting && !recountError && count > 0 && validValue && typedOk

  async function handleApply() {
    if (!canApply || parsed === null) return
    setBusy(true); setErr(null)
    let r: BulkResult
    try {
      r = await props.onApply(parsed, props.selection)
    } catch (e) {
      setBusy(false); setErr(actionFailureText(e, failedText('Bulk update'))); return
    }
    setBusy(false)
    if (!r.ok) { setErr(r.error); return }
    props.onResult(r)
  }

  return (
    <Dialog open={props.open} onOpenChange={(next) => { if (!next && !busy) props.onCancel() }}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Set minimum experience for {count}{recounting ? ' …' : ''} detachment{count === 1 ? '' : 's'}</DialogTitle>
          <DialogDescription>
            <span className="text-gray-500">Matching: </span>{props.filterSummary}
          </DialogDescription>
        </DialogHeader>

        <div className="space-y-3">
          <div className="space-y-1.5">
            <label htmlFor="bulk-min-years" className="text-sm font-medium">Minimum years of experience</label>
            <Input
              id="bulk-min-years"
              type="number"
              step={0.5}
              min={0}
              placeholder="yrs"
              value={value}
              onChange={(e) => setValue(e.target.value)}
              className={TAP_MD}
            />
          </div>

          {recountError && <RecountFailedAlert onRetry={() => setRecountNonce((n) => n + 1)} />}
          {needsTyped && (
            <div className="space-y-1.5">
              <label htmlFor="bulk-min-years-typed" className="text-sm font-medium">Type <strong>{count}</strong> to confirm</label>
              <Input
                id="bulk-min-years-typed"
                inputMode="numeric"
                value={typed}
                onChange={(e) => setTyped(e.target.value)}
                placeholder={`Type ${count} to confirm`}
                className={TAP_MD}
              />
            </div>
          )}

          {err && <p className="text-sm text-red-600">{err}</p>}
        </div>

        <DialogFooter>
          <Button type="button" variant="outline" onClick={props.onCancel} disabled={busy} className={TAP_MD}>Cancel</Button>
          <Button type="button" onClick={handleApply} disabled={!canApply} className={TAP_MD}>Set min. exp.</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
