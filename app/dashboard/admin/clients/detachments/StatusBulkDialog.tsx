'use client'

// Consumer-owned confirm dialog for the Detachments bulk "→ Terminated / → Operational / → Single Post" actions
// (customConfirm contract — see BulkActionBar.tsx). Same structure as MinYearsBulkDialog (live commit-time recount
// in filter mode + typed-count gate), plus the two questions the termination-date guard needs answered:
// terminating asks for the termination date; reactivating a selection that holds dated terminated stores asks
// "mistake or reopened?" (each store's own dates are checked by the server, whose message names the stores).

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
import { TERMINATION_COPY, validateReopen, validateTerminationDate, type ReopenChoice } from '@/lib/detachments/termination'
import type { DetachmentStatus } from '@/types/master-lists'
import CloseStoreWarning from '@/components/admin/clients/CloseStoreWarning'
import { RadioRow, REOPEN_MISTAKE_LABEL, REOPEN_REOPENED_LABEL } from './reopen-radio'
import { actionFailureText, failedText } from '@/lib/ui/failure-text'

type Props = {
  open: boolean
  target: DetachmentStatus
  selection: BulkSelection
  /** count the user perceives as selected (matching − excluded, or picked ids). */
  capturedCount: number
  /** how many of the selection are terminated with a termination date (only matters for an active target). */
  datedCount: number
  filterSummary: string
  today: string
  /** live commit-time recount (filter-mode) of the full selection; the number is used as-is. ids-mode keeps capturedCount. */
  recount: (selection: BulkSelection) => Promise<number>
  /** runs the server action; the parent wires this to bulkUpdateDetachmentStatus. */
  onApply: (
    target: DetachmentStatus,
    selection: BulkSelection,
    opts: { endDate?: string; reopen?: ReopenChoice },
  ) => Promise<BulkResult>
  /** parent hands the BulkResult back to the shell's BulkActionBar promise. */
  onResult: (result: BulkResult) => void
  /** cancel without applying (resolves the shell promise as a no-op). */
  onCancel: () => void
}

const STATUS_LABEL: Partial<Record<DetachmentStatus, string>> = { operational: 'Operational', single_post: 'Single Post' }

export default function StatusBulkDialog(props: Props) {
  const terminating = props.target === 'terminated'
  // The click-time datedCount can be stale (another admin dated a store after the click): when the server
  // answers with the "Use Reactivate…" refusal, reveal the question here instead of leaving a dead-end error.
  const [revealReopen, setRevealReopen] = useState(false)
  const askReopen = !terminating && (props.datedCount > 0 || revealReopen)
  const [endDate, setEndDate] = useState(props.today)
  const [kind, setKind] = useState<'mistake' | 'reopened' | null>(null)
  const [on, setOn] = useState(props.today)
  const [typed, setTyped] = useState('')
  const [count, setCount] = useState(props.capturedCount)
  const [recounting, setRecounting] = useState(false)
  // The recount rejected: fail closed (Apply stays disabled until a Retry succeeds).
  const [recountError, setRecountError] = useState(false)
  const [recountNonce, setRecountNonce] = useState(0)
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState<string | null>(null)

  // Reset whenever the dialog opens (not when `today` ticks over mid-edit).
  useEffect(() => {
    if (!props.open) return
    setEndDate(props.today); setKind(null); setOn(props.today)
    setTyped(''); setErr(null); setBusy(false); setCount(props.capturedCount); setRevealReopen(false)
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

  const choice: ReopenChoice | null = kind === 'mistake' ? { kind: 'mistake' } : kind === 'reopened' ? { kind: 'reopened', on } : null
  const dateProblem = terminating ? validateTerminationDate(endDate, { today: props.today }) : null
  // Several stores have no single end date: only "real and not after today" is checked here; the server checks each store.
  const reopenProblem = askReopen && choice ? validateReopen(choice, { endDate: '0000-01-01', today: props.today }) : null
  const needsTyped = count > DEFAULT_BULK_CONFIRM_THRESHOLD
  const typedOk = !needsTyped || typed.trim() === String(count)
  const answered = terminating ? !dateProblem : !askReopen || (choice !== null && !reopenProblem)
  const canApply = !busy && !recounting && !recountError && count > 0 && typedOk && answered

  async function handleApply() {
    if (!canApply) return
    setBusy(true); setErr(null)
    const opts: { endDate?: string; reopen?: ReopenChoice } = {}
    if (terminating) opts.endDate = endDate
    else if (askReopen && choice) opts.reopen = choice
    let r: BulkResult
    try {
      r = await props.onApply(props.target, props.selection, opts)
    } catch (e) {
      setBusy(false); setErr(actionFailureText(e, failedText('Bulk update'))); return
    }
    setBusy(false)
    if (!r.ok) {
      if (!terminating && r.error === TERMINATION_COPY.useReactivate) setRevealReopen(true)
      setErr(r.error)
      return
    }
    props.onResult(r)
  }

  const noun = `detachment${count === 1 ? '' : 's'}`
  const title = terminating
    ? `Terminate ${count}${recounting ? ' …' : ''} ${noun}`
    : `Set ${count}${recounting ? ' …' : ''} ${noun} to ${STATUS_LABEL[props.target] ?? props.target}`
  const applyLabel = terminating ? 'Terminate' : `Set to ${STATUS_LABEL[props.target] ?? props.target}`

  return (
    <Dialog open={props.open} onOpenChange={(next) => { if (!next && !busy) props.onCancel() }}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          <DialogDescription>
            <span className="text-gray-500">Matching: </span>{props.filterSummary}
          </DialogDescription>
        </DialogHeader>

        <div className="space-y-3">
          {terminating && (
            <div className="space-y-1.5">
              <label htmlFor="bulk-termination-date" className="text-sm font-medium">Termination date</label>
              <Input
                id="bulk-termination-date"
                type="date"
                value={endDate}
                max={props.today}
                onChange={(e) => setEndDate(e.target.value)}
                className={TAP_MD}
                aria-invalid={!!dateProblem}
                aria-describedby={dateProblem ? 'bulk-termination-problem' : undefined}
              />
              {dateProblem && <p id="bulk-termination-problem" role="alert" className="text-xs text-red-600">{dateProblem}</p>}
              {props.open && <CloseStoreWarning stores={props.selection} endDate={endDate} today={props.today} />}
            </div>
          )}

          {askReopen && (
            <fieldset className="space-y-2">
              <legend className="text-sm text-gray-700 mb-1">
                {props.datedCount > 0
                  ? `${props.datedCount} of these stores ${props.datedCount === 1 ? 'has' : 'have'} a termination date.`
                  : 'Some of these stores have a termination date.'}
              </legend>
              <RadioRow id="bulk-reopen-mistake" checked={kind === 'mistake'} onSelect={() => setKind('mistake')} label={REOPEN_MISTAKE_LABEL} />
              <RadioRow id="bulk-reopen-reopened" checked={kind === 'reopened'} onSelect={() => setKind('reopened')} label={REOPEN_REOPENED_LABEL} />
              {kind === 'reopened' && (
                <div className="space-y-1.5 pl-6">
                  <label htmlFor="bulk-reopened-on" className="text-sm font-medium">Reopened on</label>
                  <Input
                    id="bulk-reopened-on"
                    type="date"
                    value={on}
                    max={props.today}
                    onChange={(e) => setOn(e.target.value)}
                    className={TAP_MD}
                    aria-invalid={!!reopenProblem}
                    aria-describedby={reopenProblem ? 'bulk-reopen-problem' : undefined}
                  />
                </div>
              )}
              {reopenProblem && <p id="bulk-reopen-problem" role="alert" className="text-xs text-red-600">{reopenProblem}</p>}
            </fieldset>
          )}

          {recountError && <RecountFailedAlert onRetry={() => setRecountNonce((n) => n + 1)} />}
          {needsTyped && (
            <div className="space-y-1.5">
              <label htmlFor="bulk-status-typed" className="text-sm font-medium">Type <strong>{count}</strong> to confirm</label>
              <Input
                id="bulk-status-typed"
                inputMode="numeric"
                value={typed}
                onChange={(e) => setTyped(e.target.value)}
                placeholder={`Type ${count} to confirm`}
                className={TAP_MD}
              />
            </div>
          )}

          {err && <p role="alert" className="text-sm text-red-600">{err}</p>}
        </div>

        <DialogFooter>
          <Button type="button" variant="outline" onClick={props.onCancel} disabled={busy} className={TAP_MD}>Cancel</Button>
          <Button type="button" onClick={handleApply} disabled={!canApply} className={TAP_MD}>{applyLabel}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
