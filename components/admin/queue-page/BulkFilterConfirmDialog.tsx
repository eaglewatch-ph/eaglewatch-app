// components/admin/queue-page/BulkFilterConfirmDialog.tsx
//
// Commit-time confirm for FILTER-MODE bulk actions ("select all N matching").
// Re-resolves the live count at confirm time (spec §7.2) so a stale select-all
// can't apply to a changed set, states the filter summary, requires a typed
// count for large sets (GitHub repo-delete pattern), and collects the reason
// for reason-required actions. shadcn Dialog → Radix gives the overlay focus
// contract (focus-in, trap, Esc, restore) for free.

'use client'

import { useEffect, useState } from 'react'
import {
  Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription, DialogFooter,
} from '@/components/ui/dialog'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Textarea } from '@/components/ui/textarea'
import type { ActionTone } from './tokens'
import { pluralize, type BulkSelection, type RecountSelectionResult, type SerializedFilter } from './bulk-selection'
import { TAP_MD } from '@/lib/ui/tap-target'
import RecountFailedAlert from './RecountFailedAlert'

type Props = {
  open: boolean
  action: { label: string; tone: ActionTone; requiresReason?: boolean }
  /** singular noun, e.g. "guard" / "detachment". */
  noun: string
  filterSummary: string
  /** count captured when the dialog opened (totalMatching − excluded). Only the number shown WHILE the live
   *  recount runs; it is never trusted once a recount is available — a failed recount blocks Confirm instead. */
  capturedCount: number
  /** selections strictly larger than this require the typed-count gate. */
  confirmThreshold: number
  /** optional opaque filter + server recount for a live count at confirm time. */
  filter?: SerializedFilter
  /** the "select all, then untick a few" exclusions; passed to `recountSelection`. */
  excludedIds?: string[]
  recount?: (filter: SerializedFilter) => Promise<number>
  /** Preferred over `recount` when given: counts the REAL selection (filter matches minus only the exclusions
   *  that still match), so the title count and typed gate are never fewer than the server will touch. */
  recountSelection?: (selection: BulkSelection) => Promise<RecountSelectionResult>
  onConfirm: (reason?: string) => void
  onClose: () => void
}

export default function BulkFilterConfirmDialog(props: Props) {
  const [reason, setReason] = useState('')
  const [typed, setTyped] = useState('')
  const [count, setCount] = useState(props.capturedCount)
  const [recounting, setRecounting] = useState(false)
  // The recount rejected: fail closed (Confirm stays disabled until a Retry succeeds).
  const [recountError, setRecountError] = useState(false)
  const [recountNonce, setRecountNonce] = useState(0)
  // The recount answered with a definitive `{ error }` (e.g. over the read ceiling): shown as-is, Confirm stays
  // disabled, and there is no Retry — asking again cannot change the answer.
  const [recountMessage, setRecountMessage] = useState<string | null>(null)

  // Reset transient state each time the dialog opens.
  useEffect(() => {
    if (!props.open) return
    setReason('')
    setTyped('')
    setCount(props.capturedCount)
    // eslint-disable-next-line react-hooks/exhaustive-deps -- reset on open only, not whenever the captured count changes
  }, [props.open])

  // Run the live recount on open, and again on Retry (the nonce); Retry must not wipe a typed reason.
  useEffect(() => {
    if (!props.open) return
    // `filter` is a required field of SelectAllMatchingConfig, so production
    // always supplies it alongside `recount`; the `?? {}` is only a defensive
    // fallback for isolated unit tests that pass recount without a filter.
    const live = props.recountSelection
      ? props.recountSelection({ mode: 'filter', filter: props.filter ?? {}, excludedIds: props.excludedIds ?? [] })
      : props.recount?.(props.filter ?? {})
    if (!live) return
    setRecounting(true)
    setRecountError(false)
    setRecountMessage(null)
    let cancelled = false
    live
      .then((n) => {
        if (cancelled) return
        if (typeof n === 'object') setRecountMessage(n.error)
        else setCount(n)
      })
      // Fail closed: a stale captured count could sit under the typed-count threshold while the real selection is over it.
      .catch(() => { if (!cancelled) setRecountError(true) })
      .finally(() => { if (!cancelled) setRecounting(false) })
    return () => { cancelled = true }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- re-run on open / Retry only; the props are the values at that moment
  }, [props.open, recountNonce])

  const needsTyped = count > props.confirmThreshold && !recountMessage
  const reasonOk = props.action.requiresReason ? reason.trim().length > 0 : true
  const typedOk = needsTyped ? typed.trim() === String(count) : true
  const canConfirm = !recounting && !recountError && !recountMessage && reasonOk && typedOk && count > 0

  function handleConfirm() {
    if (!canConfirm) return
    props.onConfirm(props.action.requiresReason ? reason.trim() : undefined)
  }

  return (
    <Dialog open={props.open} onOpenChange={(next) => { if (!next) props.onClose() }}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>
            {recountMessage
              // A definitive refusal ("too many match"): there is no real count, and the captured one is not the
              // number the server would touch, so the title names only the action (the refusal is shown below).
              ? `${props.action.label}?`
              : <>{props.action.label} {pluralize(props.noun, count)}{recounting ? ' …' : ''}?</>}
          </DialogTitle>
          <DialogDescription>
            <span className="text-gray-500">Matching: </span>{props.filterSummary}
          </DialogDescription>
        </DialogHeader>

        {props.action.requiresReason && (
          <div className="space-y-1.5">
            <label htmlFor="bulk-filter-reason" className="text-sm font-medium">Reason</label>
            <Textarea
              id="bulk-filter-reason"
              value={reason}
              onChange={(e) => setReason(e.target.value)}
              placeholder="Required — applies to every matching row"
              rows={3}
              autoFocus
            />
          </div>
        )}

        {recountError && <RecountFailedAlert onRetry={() => setRecountNonce((n) => n + 1)} />}
        {recountMessage && <p role="alert" className="text-sm text-red-600">{recountMessage}</p>}

        {needsTyped && (
          <div className="space-y-1.5">
            <label htmlFor="bulk-filter-typed" className="text-sm font-medium">
              Type <strong>{count}</strong> to confirm
            </label>
            <Input
              id="bulk-filter-typed"
              type="text"
              inputMode="numeric"
              value={typed}
              onChange={(e) => setTyped(e.target.value)}
              placeholder={`Type ${count} to confirm`}
              autoFocus={!props.action.requiresReason}
              className={TAP_MD}
            />
          </div>
        )}

        <DialogFooter>
          <Button type="button" variant="outline" onClick={props.onClose} className={TAP_MD}>Cancel</Button>
          <Button
            type="button"
            onClick={handleConfirm}
            disabled={!canConfirm}
            className={TAP_MD}
            variant={props.action.tone === 'primary' ? 'success' : props.action.tone === 'warning' ? 'destructive' : 'default'}
          >
            {props.action.label}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
