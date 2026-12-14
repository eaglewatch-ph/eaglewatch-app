// components/admin/queue-page/BulkActionBar.tsx
//
// Floating bottom bar shown when there is an active bulk selection. Two
// selection modes:
//  - ids-mode (legacy): requiresReason → inline reason prompt; else run
//    directly. UNCHANGED from before.
//  - filter-mode: every action routes through BulkFilterConfirmDialog
//    (commit-time recount + filter summary + reason + typed gate).
//
// onBulk receives the resolved BulkSelection descriptor; a BulkResult with
// skipped rows / an undo token opens BulkResultDialog.

'use client'

import { useEffect, useId, useRef, useState } from 'react'
import { useFocusTrap } from '@/lib/use-focus-trap'
import { ACTION_BUTTON_TONES, type ActionTone } from './tokens'
import BulkFilterConfirmDialog from './BulkFilterConfirmDialog'
import BulkResultDialog from './BulkResultDialog'
import type { BulkSelection, BulkResult, BulkUndo, BulkProgress, SelectAllMatchingConfig } from './bulk-selection'
import { TAP_MD } from '@/lib/ui/tap-target'
import { DEFAULT_BULK_CONFIRM_THRESHOLD } from './bulk-selection'
import { actionFailureText } from '@/lib/ui/failure-text'

type Action = {
  label: string
  tone: ActionTone
  requiresReason?: boolean
  incompatibleKinds?: string[]
  disabledReason?: string
  /** In filter mode the client cannot know the kinds of rows on other pages: skip the incompatibleKinds
   *  disable and let the server report skips. */
  filterModeEligibility?: 'server'
  customConfirm?: boolean
  /** The consumer is busy with something else (e.g. a row action in flight): the button looks and acts disabled. Default: not locked. */
  locked?: boolean
  /** Optional 3rd arg: report rows processed so far for a consumer-driven batched run. */
  onBulk: (
    selection: BulkSelection,
    reason?: string,
    progress?: BulkProgress,
  ) => Promise<BulkResult>
  /** Opt-in to the progress readout: the verb shown ("Approving 60 / 240…"). Only an
   *  action that sets this is handed the `progress` callback. */
  progressLabel?: string
}

type Props = {
  /** effective selection count (ids picked, or matching − excluded). */
  count: number
  selection: BulkSelection
  selectionMode: 'ids' | 'filter'
  kinds: string[]
  actions: Action[]
  selectAllMatching?: SelectAllMatchingConfig | null
  onClear: () => void
  onUndo?: (undo: BulkUndo) => void | Promise<void>
  /** Reports whether a run is in flight OR its result dialog is still open. The shell keeps this bar mounted while
   *  it is true even when the selection has cleared underneath it (a filter change mid-run), because the bar owns
   *  the run's progress + result state: unmounting it would lose the partial-save / outcome-unknown warnings. */
  onRunActiveChange?: (active: boolean) => void
}

export default function BulkActionBar({
  count, selection, selectionMode, kinds, actions, selectAllMatching, onClear, onUndo, onRunActiveChange,
}: Props) {
  const [reasonFor, setReasonFor] = useState<Action | null>(null)   // inline ids-mode reason prompt
  const [reason, setReason] = useState('')
  const [confirmFor, setConfirmFor] = useState<Action | null>(null)  // filter-mode confirm dialog
  const [result, setResult] = useState<Extract<BulkResult, { ok: true }> | null>(null)
  const [busy, setBusy] = useState(false)
  // Set only while an action reports progress (a batched run); null otherwise. `phase` is explicit:
  // 'preparing' once the consumer calls progress.preparing() (its setup step), 'running' from its first
  // progress(done, total). A real run with total 0 is 'running' 0 / 0, never mistaken for the setup step.
  const [progress, setProgress] = useState<
    { phase: 'preparing'; label: string } | { phase: 'running'; done: number; total: number; label: string } | null
  >(null)
  const [err, setErr] = useState<string | null>(null)
  const dialogTitleId = useId()
  // A failed run keeps the bar mounted too: with the selection cleared mid-run the error would otherwise vanish unseen.
  const runActive = busy || result !== null || err !== null
  useEffect(() => {
    onRunActiveChange?.(runActive)
    return () => { if (runActive) onRunActiveChange?.(false) }
  }, [runActive, onRunActiveChange])
  const textareaRef = useRef<HTMLTextAreaElement | null>(null)
  const dialogRef = useRef<HTMLDivElement>(null)
  useFocusTrap(!!reasonFor, dialogRef)

  // Inline reason prompt a11y: Escape to close + body scroll lock.
  useEffect(() => {
    if (!reasonFor) return
    const t = setTimeout(() => textareaRef.current?.focus(), 0)
    function onKey(e: KeyboardEvent) { if (e.key === 'Escape') setReasonFor(null) }
    const prevOverflow = document.body.style.overflow
    document.body.style.overflow = 'hidden'
    document.addEventListener('keydown', onKey)
    return () => {
      clearTimeout(t)
      document.body.style.overflow = prevOverflow
      document.removeEventListener('keydown', onKey)
    }
  }, [reasonFor])

  async function run(a: Action, withReason?: string) {
    setBusy(true)
    setErr(null)
    let r: BulkResult
    try {
      // Opt-in: only an action that sets `progressLabel` is handed the progress
      // callback, so every other consumer's onBulk is still called with exactly
      // (selection, reason).
      const progressLabel = a.progressLabel
      r = progressLabel
        ? await a.onBulk(selection, withReason, Object.assign(
            (done: number, total: number) => setProgress({ phase: 'running', done, total, label: progressLabel }),
            { preparing: () => setProgress({ phase: 'preparing', label: progressLabel }) },
          ))
        : await a.onBulk(selection, withReason)
    } catch (err) {
      // The contract is that onBulk returns a BulkResult rather than throwing,
      // but guard anyway so a rejecting handler can't strand the bar disabled.
      setBusy(false)
      setProgress(null)
      setErr(actionFailureText(err, 'Bulk action failed'))
      return
    }
    setBusy(false)
    setProgress(null)
    if (!r.ok) { setErr(r.error ?? 'Bulk action failed'); return }
    // The consumer's own dialog was dismissed: nothing ran, so keep the selection exactly as it was.
    if (r.cancelled) return
    // success: surface a result panel only when there's something to report —
    // skipped rows, post-apply warnings (filed-but-not-applied), or an undo.
    if ((r.skipped?.length ?? 0) > 0 || (r.warnings?.length ?? 0) > 0 || (r.undo && onUndo)) setResult(r)
    else onClear()
  }

  function handleActionClick(a: Action) {
    if (a.customConfirm) {
      run(a)                                   // consumer owns the confirm dialog (both modes)
    } else if (selectionMode === 'filter' && selectAllMatching) {
      setConfirmFor(a)
    } else if (a.requiresReason) {
      setReasonFor(a); setReason('')
    } else {
      run(a)
    }
  }

  const noun = selectAllMatching?.noun ?? 'item'
  const threshold = selectAllMatching?.confirmThreshold ?? DEFAULT_BULK_CONFIRM_THRESHOLD

  // The selection can clear while a run is still going (the filter changed under it): the pill then shows only the
  // run's progress, with no actions to start another run on an empty selection.
  const hasSelection = count > 0
  const showPill = hasSelection || busy || err !== null

  return (
    <div className="fixed inset-x-0 bottom-0 z-30 flex justify-center p-3 pb-[max(0.75rem,env(safe-area-inset-bottom))] pointer-events-none">
      {showPill && (
      <div className="pointer-events-auto bg-white shadow-lg border border-gray-200 rounded-full px-4 py-2 flex items-center gap-3 text-sm">
        <span className="text-gray-700" role="status" aria-live="polite" aria-atomic="true">
          {progress
            ? (progress.phase === 'preparing' ? 'Preparing…' : `${progress.label} ${progress.done} / ${progress.total}…`)
            : hasSelection ? `${count} selected` : busy ? 'Working…' : 'Stopped'}
        </span>
        {hasSelection && actions.map((a) => {
          const disabled = !(selectionMode === 'filter' && a.filterModeEligibility === 'server')
            && !!a.incompatibleKinds?.some((k) => kinds.includes(k))
          const disabledTitle = disabled
            ? (a.disabledReason
              ?? `Not available for ${kinds.filter((k) => a.incompatibleKinds?.includes(k)).length} of ${kinds.length} selected kinds`)
            : undefined
          const lockedNow = busy || !!a.locked
          return (
            <button
              key={a.label}
              type="button"
              disabled={disabled || lockedNow}
              onClick={() => handleActionClick(a)}
              className={`text-xs px-3 py-1 rounded-full inline-flex items-center justify-center ${TAP_MD} ${disabled || lockedNow ? 'bg-gray-100 text-gray-400 cursor-not-allowed' : ACTION_BUTTON_TONES[a.tone]}`}
              title={disabledTitle}
              aria-disabled={disabled || lockedNow}
            >{a.label}</button>
          )
        })}
        {/* Locked while a batched run reports progress: clearing mid-run would unmount the
            bar and orphan the final result / "Approved X of N before: …" error. */}
        {hasSelection && (
          <button type="button" onClick={() => { setErr(null); onClear() }} disabled={!!progress} className={`text-xs text-gray-500 hover:text-gray-800 disabled:opacity-50 disabled:cursor-not-allowed inline-flex items-center ${TAP_MD}`}>Clear</button>
        )}
        {err && <span role="alert" className="text-xs text-red-600">{err}</span>}
        {/* No selection left to Clear (the filter changed mid-run): this is how the admin dismisses the error. */}
        {err && !hasSelection && !busy && (
          <button type="button" onClick={() => setErr(null)} className={`text-xs text-muted-foreground hover:text-foreground inline-flex items-center ${TAP_MD}`}>Dismiss</button>
        )}
      </div>
      )}

      {/* ids-mode inline reason prompt (legacy — unchanged) */}
      {reasonFor && (
        <div
          // tap-ok: full-screen dismiss backdrop. `inset-0` is already the whole
          // viewport — nothing to grow, and not a control a thumb aims for.
          className="fixed inset-0 z-40 bg-black/40 flex items-center justify-center p-4 pointer-events-auto"
          onClick={() => { if (!busy) setReasonFor(null) }}
        >
          <div
            ref={dialogRef}
            role="dialog"
            aria-modal="true"
            aria-labelledby={dialogTitleId}
            className="bg-white rounded-lg shadow-xl max-w-md w-full p-5"
            onClick={(e) => e.stopPropagation()}
          >
            <h3 id={dialogTitleId} className="text-base font-semibold">
              Reason for {reasonFor.label.toLowerCase()}
            </h3>
            <textarea
              ref={textareaRef}
              value={reason}
              onChange={(e) => setReason(e.currentTarget.value)}
              className="mt-2 block w-full rounded border border-gray-300 text-base md:text-sm py-1.5 px-2 min-h-16"
              rows={3}
              placeholder="Required — applies to all selected rows"
            />
            <div className="mt-3 flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setReasonFor(null)}
                className={`px-3 py-1.5 rounded border border-gray-300 text-sm hover:bg-gray-50 inline-flex items-center justify-center ${TAP_MD}`}
                disabled={busy}
              >Cancel</button>
              <button
                type="button"
                disabled={!reason.trim() || busy}
                onClick={async () => {
                  const a = reasonFor!
                  setReasonFor(null)
                  await run(a, reason.trim())
                }}
                className={`px-3 py-1.5 rounded text-sm text-white inline-flex items-center justify-center ${TAP_MD} ${reason.trim() && !busy ? 'bg-red-600 hover:bg-red-700' : 'bg-gray-300 cursor-not-allowed'}`}
              >Confirm</button>
            </div>
          </div>
        </div>
      )}

      {/* filter-mode commit-time confirm */}
      {confirmFor && selectAllMatching && (
        <BulkFilterConfirmDialog
          open
          action={{ label: confirmFor.label, tone: confirmFor.tone, requiresReason: confirmFor.requiresReason }}
          noun={noun}
          filterSummary={selectAllMatching.filterSummary}
          capturedCount={count}
          confirmThreshold={threshold}
          // The live selection's own filter, so the recount can never drift from what onBulk will receive.
          filter={selection.mode === 'filter' ? selection.filter : selectAllMatching.filter}
          excludedIds={selection.mode === 'filter' ? selection.excludedIds : undefined}
          recount={selectAllMatching.recount}
          recountSelection={selectAllMatching.recountSelection}
          onConfirm={async (r) => { const a = confirmFor; setConfirmFor(null); await run(a, r) }}
          onClose={() => setConfirmFor(null)}
        />
      )}

      {/* partial-failure / undo result panel */}
      {result && (
        <BulkResultDialog
          open
          result={result}
          noun={noun}
          onUndo={onUndo}
          onClose={() => { setResult(null); onClear() }}
        />
      )}
    </div>
  )
}
