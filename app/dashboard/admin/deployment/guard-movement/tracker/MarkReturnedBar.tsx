'use client'

// app/dashboard/admin/deployment/guard-movement/tracker/MarkReturnedBar.tsx
//
// Fixed bottom bar shown when the admin has selected one or more status-only
// rows for bulk action — either "File missing records" (opens BackfillDialog,
// via the onBackfill callback) or "Mark returned (Assignment Order)".
//
// Also exports MarkReturnedConfirmDialog — the confirm/result modal that opens
// when the "Mark returned" button is clicked.

import { LICENCE_REASON_MAX } from '@/lib/movements/licence-gate'
import { useEffect, useId, useRef, useState } from 'react'
import { useFocusTrap } from '@/lib/use-focus-trap'
import { bulkMarkReturned } from './mark-returned-actions'
import { summarizeMarkReturned, type MarkReturnTarget } from './mark-returned'
import { getTrainingWarningsForGuards } from '../actions'
import type { AssignmentTrainingWarning } from '@/lib/training/retro-gate'
import { liveTrainingWarningTooltip } from '@/lib/movements/training-warning'
import { TAP_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'
import { noteServerReached, useSafeRefresh } from '@/lib/ui/safe-refresh'
import { actionFailureText } from '@/lib/ui/failure-text'
import { isSignedOutRejection } from '@/lib/auth/signed-out'

// ── MarkReturnedConfirmDialog ────────────────────────────────────────────────

type DialogProps = {
  targets: MarkReturnTarget[]
  onCancel: () => void
  onDone: () => void
}

export function MarkReturnedConfirmDialog({ targets, onCancel, onDone }: DialogProps) {
  const dialogRef = useRef<HTMLDivElement>(null)
  const titleId = useId()
  const [busy, setBusy] = useState(false)
  // `firstError` is a per-row returned error (rendered as "First error: …"); `message` is a
  // whole-call message — a top-level refusal or a rejected call — shown on its own.
  const [summary, setSummary] = useState<{ succeeded: number; failed: number; firstError: string | null; message?: string } | null>(null)
  const [trainingWarnings, setTrainingWarnings] = useState<Record<string, AssignmentTrainingWarning>>({})
  // Guards the expired-licence duty block refused whom a Deployment editor may complete with ONE reason (O8); empty for everyone else.
  const [licenceRetry, setLicenceRetry] = useState<MarkReturnTarget[]>([])
  const [licenceReason, setLicenceReason] = useState('')
  const safeRefresh = useSafeRefresh()

  // Focus trap + Escape + body scroll lock — mirrors BulkActionBar's dialog.
  useFocusTrap(true, dialogRef)
  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      if (e.key === 'Escape' && !busy && !summary) onCancel()
    }
    const prev = document.body.style.overflow
    document.body.style.overflow = 'hidden'
    document.addEventListener('keydown', onKey)
    return () => {
      document.body.style.overflow = prev
      document.removeEventListener('keydown', onKey)
    }
  }, [busy, summary, onCancel])

  // Fetch training-eligibility warnings for the selected guards — advisory
  // only, never blocks filing. Keyed on `targets` (not the inline `withDet`
  // partition below) so the effect doesn't re-fire every render.
  useEffect(() => {
    let cancelled = false
    const ids = targets.filter((t) => t.detachmentId).map((t) => t.guardId)
    if (ids.length === 0) return
    getTrainingWarningsForGuards(ids).then((res) => {
      // The dialog closed before the read answered: leave any owed refresh to the settler (this instance's refresh would be dropped, and noteServerReached() would clear the owed state).
      if (cancelled) return
      // The server answered; this read revalidates nothing, so a refresh an earlier rejected attempt owed runs here.
      if (noteServerReached()) void safeRefresh()
      if ('ok' in res) setTrainingWarnings(res.warnings)
    }).catch(() => {})
    return () => { cancelled = true }
  }, [targets, safeRefresh])

  // Partition into targets with/without a detachment for the preview list.
  const withDet = targets.filter((t) => !!t.detachmentId)
  const noDet = targets.filter((t) => !t.detachmentId)
  const gapCount = Object.keys(trainingWarnings).length

  async function handleConfirm(list: MarkReturnTarget[] = targets, reason?: string) {
    setBusy(true)
    try {
      const res = await (reason ? bulkMarkReturned(list, reason) : bulkMarkReturned(list))
      // The server answered: a completed batch repaints below; a top-level refusal wrote nothing, so only a refresh an earlier rejected attempt owed runs.
      const owed = noteServerReached()
      if (!res.ok) {
        setSummary({ succeeded: 0, failed: targets.length, firstError: null, message: res.error })
        if (owed) await safeRefresh()
        return
      }
      const s = summarizeMarkReturned(res.results)
      // A reason re-run files only the refused guards: add the earlier successes back, so the summary describes the whole selection.
      setSummary((prev) => (reason && prev ? { ...s, succeeded: s.succeeded + prev.succeeded } : s))
      const refused = new Set(res.results.filter((r) => r.licenceCanOverride).map((r) => r.guardId))
      setLicenceRetry(targets.filter((t) => refused.has(t.guardId)))
      setLicenceReason('')
      // bulkMarkReturned no longer revalidates, so this is the only repaint. Refresh after
      // EVERY completed batch, not just when succeeded > 0: a per-row error can follow an
      // INSERT that committed with a lost response, so all-rows-failed may still have written.
      // (A top-level refusal above attempted no row, so it correctly skips this.)
      await safeRefresh() // before `busy` drops: the dialog stays locked until the refresh is decided
    } catch (e) {
      addBreadcrumbLazy('action.rejected', 'tracker:mark-returned')
      // The action itself rejected (network/server error). Some guards may
      // have been returned — refresh so the worklist reflects reality.
      setSummary({ succeeded: 0, failed: targets.length, firstError: null, message: actionFailureText(e, 'Mark returned failed — check your connection and try again. Some guards may already be marked returned.') })
      if (!isSignedOutRejection(e)) await safeRefresh() // before `busy` drops: the dialog stays locked until the refresh is decided
    } finally {
      setBusy(false)
    }
  }

  return (
    /* tap-ok: full-screen modal backdrop (fixed inset-0 … bg-black/50) whose only handler is click-outside-to-close */
    <div
      className="fixed inset-0 z-50 bg-black/50 flex items-center justify-center p-4"
      onClick={() => { if (!busy && !summary) onCancel() }}
      aria-hidden="false"
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        className="bg-white rounded-xl shadow-2xl w-full max-w-lg flex flex-col max-h-[80dvh]"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header */}
        <div className="px-5 pt-5 pb-4 border-b border-gray-100">
          <h2 id={titleId} className="text-base font-semibold text-gray-900">
            {summary ? 'Filing complete' : 'Mark returned — confirm'}
          </h2>
        </div>

        {/* Body */}
        <div className="flex-1 overflow-y-auto px-5 py-4 space-y-4">
          {summary ? (
            /* Result view — shown after the action completes. */
            <div className="space-y-2 text-sm">
              {summary.succeeded > 0 && (
                <div className="flex items-center gap-2 text-green-700">
                  <span className="inline-flex items-center justify-center w-5 h-5 rounded-full bg-green-100 text-green-700 text-xs font-bold">✓</span>
                  <span><strong>{summary.succeeded}</strong> guard{summary.succeeded !== 1 ? 's' : ''} returned to on-duty.</span>
                </div>
              )}
              {summary.failed > 0 && (
                <div className="space-y-1">
                  <div className="flex items-center gap-2 text-red-700">
                    <span className="inline-flex items-center justify-center w-5 h-5 rounded-full bg-red-100 text-red-700 text-xs font-bold">✗</span>
                    <span><strong>{summary.failed}</strong> guard{summary.failed !== 1 ? 's' : ''} failed.</span>
                  </div>
                  {(summary.message || summary.firstError) && (
                    <div className="ml-7 text-xs text-red-600 bg-red-50 border border-red-100 rounded px-2 py-1">
                      {summary.message ?? `First error: ${summary.firstError}`}
                    </div>
                  )}
                  {licenceRetry.length > 0 && (
                    <div className="ml-7 space-y-1">
                      <label htmlFor="mark-returned-licence-reason" className="block text-xs font-medium text-gray-700">
                        Reason for override ({licenceRetry.length} guard{licenceRetry.length !== 1 ? 's' : ''} with an expired or missing security licence)
                      </label>
                      <textarea
                        id="mark-returned-licence-reason"
                        rows={2}
                        maxLength={LICENCE_REASON_MAX + 100}
                        value={licenceReason}
                        onChange={(e) => setLicenceReason(e.target.value)}
                        className={cn(TAP_MD, 'w-full rounded border border-gray-300 px-2 py-1 text-base md:text-sm')}
                      />
                      <button
                        type="button"
                        disabled={busy || licenceReason.trim().length === 0 || licenceReason.trim().length > LICENCE_REASON_MAX}
                        onClick={() => { void handleConfirm(licenceRetry, licenceReason.trim()) }}
                        className={cn(TAP_MD, 'rounded bg-gray-900 px-3 py-1.5 text-xs font-medium text-white disabled:opacity-50')}
                      >
                        Mark these with this reason
                      </button>
                    </div>
                  )}
                </div>
              )}
            </div>
          ) : (
            /* Confirm view — list of selected guards before filing. */
            <>
              <p className="text-sm text-gray-700">
                This files an Assignment Order for each selected guard, returning them to
                on-duty at their detachment. <strong>This cannot be bulk-undone.</strong>
              </p>

              {/* Guards to be filed */}
              {withDet.length > 0 && (
                <div>
                  <div className="text-xs font-semibold text-gray-500 uppercase tracking-wide mb-1.5">
                    Will be returned ({withDet.length})
                  </div>
                  <ul className="space-y-1 text-sm">
                    {withDet.map((t) => {
                      const w = trainingWarnings[t.guardId]
                      return (
                        <li key={t.guardId} className="flex items-center gap-1.5 py-0.5">
                          <span className="text-gray-900 font-medium">{t.guardName}</span>
                          <span className="text-gray-400">·</span>
                          <span className="font-mono text-gray-500 text-xs">{t.guardCode}</span>
                          <span className="text-gray-400">→</span>
                          <span className="text-gray-700 truncate">{t.detachmentName}</span>
                          {w && (
                            <span
                              className="ml-1.5 inline-flex items-center rounded-full bg-amber-100 text-amber-800 px-1.5 py-px text-[10px] font-semibold"
                              title={liveTrainingWarningTooltip(w)}
                            >
                              Training gap
                            </span>
                          )}
                        </li>
                      )
                    })}
                  </ul>
                </div>
              )}

              {/* Guards that will be skipped (no detachment) */}
              {noDet.length > 0 && (
                <div>
                  <div className="text-xs font-semibold text-amber-700 uppercase tracking-wide mb-1.5">
                    Will be skipped — no detachment ({noDet.length})
                  </div>
                  <ul className="space-y-1 text-sm">
                    {noDet.map((t) => (
                      <li key={t.guardId} className="flex items-center gap-1.5 py-0.5 text-amber-700">
                        <span className="font-medium">{t.guardName}</span>
                        <span className="opacity-60">·</span>
                        <span className="font-mono text-xs opacity-80">{t.guardCode}</span>
                        <span className="ml-auto text-[11px] bg-amber-100 text-amber-700 rounded-full px-1.5 py-0.5 whitespace-nowrap">no detachment</span>
                      </li>
                    ))}
                  </ul>
                </div>
              )}

              {gapCount > 0 && (
                <p className="text-xs text-amber-800">
                  {gapCount} guard{gapCount !== 1 ? 's have' : ' has'} an
                  enforced-training gap — advisory only, the Assignment Orders still file.
                </p>
              )}
            </>
          )}
        </div>

        {/* Footer */}
        <div className="px-5 pb-5 pt-4 border-t border-gray-100 flex justify-end gap-2">
          {summary ? (
            <button
              type="button"
              onClick={onDone}
              className={cn(TAP_MD, 'px-4 py-2 rounded-lg text-sm font-medium bg-gray-900 text-white hover:bg-gray-700')}
            >
              Close
            </button>
          ) : (
            <>
              <button
                type="button"
                onClick={onCancel}
                disabled={busy}
                className={cn(TAP_MD, 'px-4 py-2 rounded-lg text-sm font-medium border border-gray-300 text-gray-700 hover:bg-gray-50 disabled:opacity-50')}
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={() => { void handleConfirm() }}
                disabled={busy}
                className={cn(TAP_MD, 'px-4 py-2 rounded-lg text-sm font-medium bg-blue-600 text-white hover:bg-blue-700 disabled:opacity-50')}
              >
                {busy
                  ? 'Filing…'
                  : `File ${withDet.length} Assignment Order${withDet.length !== 1 ? 's' : ''}`}
              </button>
            </>
          )}
        </div>
      </div>
    </div>
  )
}

// ── MarkReturnedBar ──────────────────────────────────────────────────────────

type BarProps = {
  /** ReadonlyMap so the caller may pass a richer value type (BackfillTarget
   *  is a MarkReturnTarget superset; ReadonlyMap is covariant in V). */
  selected: ReadonlyMap<string, MarkReturnTarget>
  onClear: () => void
  /** Opens the File-missing-records dialog for the whole selection. */
  onBackfill: () => void
}

/**
 * Fixed bottom bar shown when status-only guards are selected.
 * "File missing records" opens the BackfillDialog (via onBackfill);
 * "Mark returned" opens the confirm dialog in this file.
 * "Clear" deselects all without filing anything.
 */
export default function MarkReturnedBar({ selected, onClear, onBackfill }: BarProps) {
  const [confirmOpen, setConfirmOpen] = useState(false)
  const n = selected.size

  return (
    <>
      {/* Bulk bar — dark strip pinned to the bottom edge (mock-up v5): "2 selected · File missing records ·
          Mark returned · Clear". Only status-only rows without a waiting report can be selected. */}
      <div role="region" aria-label="Selected guards" className="fixed inset-x-0 bottom-0 z-30 flex justify-center p-3 pb-[max(0.75rem,env(safe-area-inset-bottom))] pointer-events-none">
        <div className="pointer-events-auto flex w-full max-w-3xl flex-wrap items-center gap-3 rounded-xl bg-gray-900 px-4 py-2.5 text-sm text-white shadow-lg">
          <span className="font-semibold" role="status" aria-live="polite" aria-atomic="true">
            {n} selected
          </span>
          <span className="text-gray-300">{n === 1 ? 'Has no record on file' : 'Have no record on file'}</span>
          <div className="flex-1" />
          <button
            type="button"
            onClick={onBackfill}
            className={cn(TAP_MD, 'rounded-lg bg-white px-3.5 text-[13px] font-semibold text-gray-900 hover:bg-gray-100')}
          >
            File missing record{n !== 1 ? 's' : ''}
          </button>
          <button
            type="button"
            onClick={() => setConfirmOpen(true)}
            className={cn(TAP_MD, 'rounded-lg border border-gray-500 px-3.5 text-[13px] text-white hover:bg-gray-800')}
          >
            Mark returned
          </button>
          <button
            type="button"
            onClick={onClear}
            className={cn(TAP_MD, 'px-2 text-[13px] text-gray-300 hover:text-white')}
          >
            Clear
          </button>
        </div>
      </div>

      {confirmOpen && (
        <MarkReturnedConfirmDialog
          targets={[...selected.values()]}
          onCancel={() => setConfirmOpen(false)}
          onDone={() => {
            setConfirmOpen(false)
            onClear()
          }}
        />
      )}
    </>
  )
}
