'use client'

import { useEffect, useState } from 'react'
import {
  Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription, DialogFooter,
} from '@/components/ui/dialog'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Textarea } from '@/components/ui/textarea'
import SearchableSelect from '@/components/SearchableSelect'
import { todayPHT } from '@/lib/datetime/pht'
import { cn } from '@/lib/utils'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'
import { noteServerReached } from '@/lib/ui/safe-refresh'
import { TAP_MD, TAP_SELECT_MD } from '@/lib/ui/tap-target'
import {
  BULK_MOVEMENT_GROUPS, BULK_MOVEMENT_CAP, BULK_APPLY_FAILED_MESSAGE, isBulkMovementType,
  requiresEndDate, requiresReason, requiresTargetDetachment, type BulkMovementType,
} from '@/lib/employees/bulk-movements'
import type { BulkSelection, BulkResult, SerializedFilter } from '@/components/admin/queue-page/bulk-selection'
import RecountFailedAlert from '@/components/admin/queue-page/RecountFailedAlert'
import type { BulkApplyInput } from './bulk-actions'
import { actionFailureText } from '@/lib/ui/failure-text'
import { isSignedOutRejection } from '@/lib/auth/signed-out'

const CONFIRM_THRESHOLD = 25

type Props = {
  open: boolean
  selection: BulkSelection
  /** count the user perceives as selected (matching − excluded, or picked ids). */
  capturedCount: number
  filterSummary: string
  filter: SerializedFilter
  /** live commit-time recount (filter-mode); ids-mode passes capturedCount through. */
  recount: (filter: SerializedFilter) => Promise<number>
  detachments: { id: string; name: string }[]
  /** runs the server action; the parent wires this to bulkApplyEmployeeMovement. */
  onApply: (input: BulkApplyInput) => Promise<BulkResult>
  /** parent hands the BulkResult back to the shell's BulkActionBar promise. */
  onResult: (result: BulkResult) => void
  /** the apply failed (the RPC refused with the fixed reload text, the action rejected, or a returned error found a recovery refresh owed): the parent repaints once, safely (h34). */
  onRefused?: () => void
  /** cancel without applying (resolves the shell promise as a no-op). */
  onCancel: () => void
}

export default function BulkMovementDialog(props: Props) {
  const [type, setType] = useState<BulkMovementType | ''>('')
  // clock-render-ok: parent mounts only after a click sets dialogSel (EmployeesListClient.tsx) — never during SSR/first hydration.
  const [effectiveDate, setEffectiveDate] = useState(todayPHT())
  const [endDate, setEndDate] = useState('')
  const [reason, setReason] = useState('')
  const [detId, setDetId] = useState('')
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
    setType(''); setEffectiveDate(todayPHT()); setEndDate(''); setReason(''); setDetId('')
    setTyped(''); setErr(null); setBusy(false); setCount(props.capturedCount)
    // eslint-disable-next-line react-hooks/exhaustive-deps -- reset on open only, not whenever the captured count changes
  }, [props.open])

  // Live recount on open, and again on Retry (the nonce) without wiping what the user has typed.
  useEffect(() => {
    if (!props.open || props.selection.mode !== 'filter') return
    setRecounting(true)
    setRecountError(false)
    let cancelled = false
    props.recount(props.filter)
      .then((n) => { if (!cancelled) setCount(n) })
      // Fail closed: a stale captured count could sit under the typed-count threshold while the real selection is over it.
      .catch(() => { if (!cancelled) setRecountError(true) })
      .finally(() => { if (!cancelled) setRecounting(false) })
    return () => { cancelled = true }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- re-run on open / Retry only
  }, [props.open, recountNonce])

  const mt = isBulkMovementType(type) ? (type as BulkMovementType) : null
  const needEnd = mt ? requiresEndDate(mt) : false
  const needReason = mt ? requiresReason(mt) : false
  const needDet = mt ? requiresTargetDetachment(mt) : false
  const needsTyped = count > CONFIRM_THRESHOLD
  const overCap = count > BULK_MOVEMENT_CAP

  const typedOk = !needsTyped || typed.trim() === String(count)
  const canApply = !busy && !recounting && !recountError && !overCap && count > 0 && !!mt
    && (!needEnd || (!!endDate && endDate >= effectiveDate))
    && (!needReason || !!reason.trim())
    && (!needDet || !!detId)
    && typedOk

  async function handleApply() {
    if (!canApply || !mt) return
    setBusy(true); setErr(null)
    let r: BulkResult
    try {
      r = await props.onApply({
        movementType: mt,
        effectiveDate,
        reason: reason.trim() || null,
        detachmentId: needDet ? detId : null,
        expectedReturn: needEnd ? endDate : null,
        selection: props.selection,
      })
    } catch (e) {
      addBreadcrumbLazy('action.rejected', 'employees-bulk:apply')
      setBusy(false); setErr(actionFailureText(e, 'Bulk apply failed — check your connection and try again.'))
      // Signed out: nothing was written, and the parent's refresh would redirect to /login and drop the dialog's form.
      if (!isSignedOutRejection(e)) props.onRefused?.()
      return
    }
    setBusy(false)
    // The action returned (ok or a returned error): the server answered, so a connection-lost toast / armed retry from an earlier rejected
    // apply is stale (h34). `owed`: that earlier apply may have committed and nothing has repainted since.
    const owed = noteServerReached()
    if (!r.ok) {
      setErr(r.error)
      // The RPC refused (a guard changed mid-call, or any other failure; nothing was written): the fixed text says "reload".
      if (r.error === BULK_APPLY_FAILED_MESSAGE) {
        addBreadcrumbLazy('action.rejected', 'employees-bulk:apply')
        props.onRefused?.()
      } else if (owed) {
        props.onRefused?.() // a returned error revalidated nothing: run the owed recovery refresh (the parent's safe refresh)
      }
      return
    }
    props.onResult(r)
  }

  return (
    <Dialog open={props.open} onOpenChange={(next) => { if (!next && !busy) props.onCancel() }}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Apply movement to {count}{recounting ? ' …' : ''} guard{count === 1 ? '' : 's'}</DialogTitle>
          <DialogDescription>
            <span className="text-gray-500">Matching: </span>{props.filterSummary}
          </DialogDescription>
        </DialogHeader>

        <div className="space-y-3">
          <div className="space-y-1.5">
            <label htmlFor="bulk-mv-type" className="text-sm font-medium">Movement</label>
            <select
              id="bulk-mv-type"
              value={type}
              onChange={(e) => setType(e.target.value as BulkMovementType | '')}
              className={cn(TAP_SELECT_MD, 'block w-full rounded border border-gray-300 text-base md:text-sm py-1.5 px-2')}
            >
              <option value="">Select a movement…</option>
              {BULK_MOVEMENT_GROUPS.map((g) => (
                <optgroup key={g.id} label={g.label}>
                  {g.types.map((t) => <option key={t.value} value={t.value}>{t.label}</option>)}
                </optgroup>
              ))}
            </select>
          </div>

          <div className="space-y-1.5">
            <label htmlFor="bulk-mv-eff" className="text-sm font-medium">Effective date</label>
            <Input id="bulk-mv-eff" type="date" value={effectiveDate} onChange={(e) => setEffectiveDate(e.target.value)} className={TAP_MD} />
          </div>

          {needEnd && (
            <div className="space-y-1.5">
              <label htmlFor="bulk-mv-end" className="text-sm font-medium">End date (expected return)</label>
              <Input id="bulk-mv-end" type="date" min={effectiveDate} value={endDate} onChange={(e) => setEndDate(e.target.value)} className={TAP_MD} />
            </div>
          )}

          {needDet && (
            <div className="space-y-1.5">
              <label className="text-sm font-medium">Target detachment</label>
              <SearchableSelect
                value={detId}
                onChange={(v) => setDetId(v || '')}
                options={props.detachments.map((d) => ({ value: d.id, label: d.name }))}
                placeholder="Pick the detachment to assign to"
              />
            </div>
          )}

          <div className="space-y-1.5">
            <label htmlFor="bulk-mv-reason" className="text-sm font-medium">
              Reason{needReason ? '' : ' (optional)'}
            </label>
            <Textarea
              id="bulk-mv-reason" value={reason} onChange={(e) => setReason(e.target.value)} rows={2}
              placeholder={needReason ? 'Required — applies to every guard' : 'Optional — applies to every guard'}
            />
          </div>

          {recountError && <RecountFailedAlert onRetry={() => setRecountNonce((n) => n + 1)} />}
          {needsTyped && !overCap && (
            <div className="space-y-1.5">
              <label htmlFor="bulk-mv-typed" className="text-sm font-medium">Type <strong>{count}</strong> to confirm</label>
              <Input id="bulk-mv-typed" inputMode="numeric" value={typed} onChange={(e) => setTyped(e.target.value)} placeholder={`Type ${count} to confirm`} className={TAP_MD} />
            </div>
          )}

          {overCap && (
            <p className="text-sm text-red-600">Too many guards ({count}). Refine the filter to ≤ {BULK_MOVEMENT_CAP} and try again.</p>
          )}
          {err && <p className="text-sm text-red-600">{err}</p>}
          <p className="text-xs text-gray-500">Guards not eligible for the chosen movement (terminal, illegal transition, duplicate, blocking tag, or no current detachment) are skipped and listed after applying.</p>
        </div>

        <DialogFooter>
          <Button type="button" variant="outline" onClick={props.onCancel} disabled={busy} className={TAP_MD}>Cancel</Button>
          <Button type="button" onClick={handleApply} disabled={!canApply} className={TAP_MD}>Apply movement</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
