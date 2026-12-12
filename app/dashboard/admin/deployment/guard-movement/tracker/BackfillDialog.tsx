'use client'

// app/dashboard/admin/deployment/guard-movement/tracker/BackfillDialog.tsx
//
// Confirm/result dialog for "File missing record" — files the
// guard_movement_reports row a status-only out-guard is missing. Works for a
// single row (per-row button) or many (bulk bar). Movement type is LOCKED to
// each guard's current status; effective date is prefilled from evidence
// (source chip) and editable; end date is required for REQUIRES_END types.
// Dialog mechanics mirror MarkReturnedConfirmDialog.

import { useEffect, useId, useRef, useState } from 'react'
import { useFocusTrap } from '@/lib/use-focus-trap'
import { MOVEMENT_LABEL } from '@/lib/movements/labels'
import { MovementSwatch } from '@/lib/movement-swatch'
import { bulkBackfillMovements } from './backfill-actions'
import { summarizeMarkReturned } from './mark-returned'
import {
  backfillNotes,
  backfillSourceLabel,
  filingProblem,
  partitionBackfillTargets,
  requiresEndDate,
  type BackfillFiling,
  type BackfillTarget,
} from './backfill'
import { TAP_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'
import { noteServerReached, useSafeRefresh } from '@/lib/ui/safe-refresh'
import { actionFailureText } from '@/lib/ui/failure-text'
import { isSignedOutRejection } from '@/lib/auth/signed-out'

type DialogProps = {
  targets: BackfillTarget[]
  onCancel: () => void
  onDone: () => void
}

type RowEdit = { effectiveDate: string; expectedReturn: string }

export default function BackfillDialog({ targets, onCancel, onDone }: DialogProps) {
  const dialogRef = useRef<HTMLDivElement>(null)
  const titleId = useId()
  const [busy, setBusy] = useState(false)
  // `firstError` is a per-row returned error (rendered as "First error: …"); `message` is a
  // whole-call message — a top-level refusal or a rejected call — shown on its own.
  const [summary, setSummary] = useState<{ succeeded: number; failed: number; firstError: string | null; message?: string } | null>(null)
  const [extraNote, setExtraNote] = useState('')
  const safeRefresh = useSafeRefresh()

  const { fileable, skipped } = partitionBackfillTargets(targets)

  // Per-row editable dates, seeded from the evidence prefill.
  const [edits, setEdits] = useState<Record<string, RowEdit>>(() => {
    const init: Record<string, RowEdit> = {}
    for (const t of fileable) {
      init[t.guardId] = { effectiveDate: t.prefillEffectiveDate ?? '', expectedReturn: '' }
    }
    return init
  })

  function setEdit(guardId: string, patch: Partial<RowEdit>) {
    setEdits((prev) => ({ ...prev, [guardId]: { ...prev[guardId], ...patch } }))
  }

  // Focus trap + Escape + body scroll lock — mirrors MarkReturnedConfirmDialog.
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

  const problems = new Map<string, string>()
  for (const t of fileable) {
    const e = edits[t.guardId]
    const p = filingProblem(t.movementType, e?.effectiveDate ?? '', e?.expectedReturn || null)
    if (p) problems.set(t.guardId, p)
  }
  const canConfirm = fileable.length > 0 && problems.size === 0 && !busy

  async function handleConfirm() {
    setBusy(true)
    try {
      const filings: BackfillFiling[] = fileable.map((t) => {
        const e = edits[t.guardId]
        // A hand-edited date invalidates the evidence-source claim in the
        // notes; keep the source sentence only when the prefill was kept.
        const kept = e.effectiveDate === t.prefillEffectiveDate ? t.prefillSource : null
        return {
          guardId: t.guardId,
          detachmentId: t.detachmentId,
          movementType: t.movementType,
          effectiveDate: e.effectiveDate,
          expectedReturn: e.expectedReturn || null,
          notes: backfillNotes(t.outSince, kept, extraNote),
        }
      })
      const res = await bulkBackfillMovements(filings)
      // The server answered: a completed batch repaints below; a top-level refusal wrote nothing, so only a refresh an earlier rejected attempt owed runs.
      const owed = noteServerReached()
      if (!res.ok) {
        setSummary({ succeeded: 0, failed: fileable.length, firstError: null, message: res.error })
        if (owed) await safeRefresh()
        return
      }
      const s = summarizeMarkReturned(res.results)
      // Fold the pre-skipped (no-detachment) targets into the failure count so
      // the summary reflects the whole selection.
      setSummary({ ...s, failed: s.failed + skipped.length })
      // bulkBackfillMovements no longer revalidates, so this is the only repaint. Refresh after
      // EVERY completed batch, not just when succeeded > 0: a per-row error can follow an
      // INSERT that committed with a lost response, so all-rows-failed may still have written.
      // (A top-level refusal above attempted no row, so it correctly skips this.)
      await safeRefresh() // before `busy` drops: the dialog stays locked until the refresh is decided
    } catch (err) {
      addBreadcrumbLazy('action.rejected', 'tracker:backfill')
      // The action itself rejected (network/server error). Some rows may have
      // filed — refresh so the worklist reflects reality, and say so.
      setSummary({ succeeded: 0, failed: fileable.length, firstError: null, message: actionFailureText(err, 'Backfill failed — check your connection and try again. Some movements may already be filed.') })
      if (!isSignedOutRejection(err)) await safeRefresh() // before `busy` drops: the dialog stays locked until the refresh is decided
    } finally {
      setBusy(false)
    }
  }

  return (
    // tap-ok: full-screen modal backdrop (fixed inset-0 … bg-black/50) whose only handler is click-outside-to-close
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
        className="bg-white rounded-xl shadow-2xl w-full max-w-2xl flex flex-col max-h-[85dvh]"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="px-5 pt-5 pb-4 border-b border-gray-100">
          <h2 id={titleId} className="text-base font-semibold text-gray-900">
            {summary ? 'Filing complete' : `File missing record${fileable.length !== 1 ? 's' : ''} — confirm`}
          </h2>
          {!summary && (
            <p className="mt-1 text-xs text-gray-500">
              Files the movement record each guard&rsquo;s current status is missing. The status itself
              does not change. Dates were prefilled from the best available evidence — correct them
              before filing where you know better.
            </p>
          )}
        </div>

        <div className="flex-1 overflow-y-auto px-5 py-4 space-y-4">
          {summary ? (
            <div className="space-y-2 text-sm">
              {summary.succeeded > 0 && (
                <div className="flex items-center gap-2 text-green-700">
                  <span className="inline-flex items-center justify-center w-5 h-5 rounded-full bg-green-100 text-green-700 text-xs font-bold">✓</span>
                  <span><strong>{summary.succeeded}</strong> record{summary.succeeded !== 1 ? 's' : ''} filed.</span>
                </div>
              )}
              {summary.failed > 0 && (
                <div className="space-y-1">
                  <div className="flex items-center gap-2 text-red-700">
                    <span className="inline-flex items-center justify-center w-5 h-5 rounded-full bg-red-100 text-red-700 text-xs font-bold">✗</span>
                    <span><strong>{summary.failed}</strong> row{summary.failed !== 1 ? 's' : ''} not filed.</span>
                  </div>
                  {(summary.message || summary.firstError) && (
                    <div className="ml-7 text-xs text-red-600 bg-red-50 border border-red-100 rounded px-2 py-1">
                      {summary.message ?? `First error: ${summary.firstError}`}
                    </div>
                  )}
                </div>
              )}
            </div>
          ) : (
            <>
              {/* Editable filing rows */}
              <div className="space-y-3">
                {fileable.map((t) => {
                  const e = edits[t.guardId]
                  const problem = problems.get(t.guardId) ?? null
                  const needsEnd = requiresEndDate(t.movementType)
                  const keptPrefill = !!t.prefillSource && e?.effectiveDate === t.prefillEffectiveDate
                  return (
                    <div key={t.guardId} className="rounded-lg border border-gray-200 p-3">
                      <div className="flex flex-wrap items-center gap-1.5 text-sm">
                        <span className="font-medium text-gray-900">{t.guardName}</span>
                        <span className="font-mono text-xs text-gray-500">{t.guardCode}</span>
                        <span className="text-gray-400">·</span>
                        <span className="text-gray-600 truncate">{t.detachmentName}</span>
                        <span className="ml-auto inline-flex items-center gap-1.5">
                          <MovementSwatch value={t.movementType} size="md" />
                          <span className="text-xs text-gray-700">{MOVEMENT_LABEL[t.movementType] ?? t.movementType}</span>
                        </span>
                      </div>
                      <div className="mt-2 grid grid-cols-2 gap-3">
                        <div>
                          <label htmlFor={`bf-eff-${t.guardId}`} className="block text-[10px] font-medium text-gray-500 uppercase tracking-wide mb-0.5">
                            Effective date <span className="text-red-500">*</span>
                          </label>
                          <input
                            id={`bf-eff-${t.guardId}`}
                            type="date"
                            value={e?.effectiveDate ?? ''}
                            onChange={(ev) => setEdit(t.guardId, { effectiveDate: ev.target.value })}
                            aria-label={`Effective date for ${t.guardName}`}
                            className={cn(TAP_MD, 'w-full rounded border-gray-300 text-base md:text-sm')}
                          />
                          {keptPrefill && t.prefillSource && (
                            <span className="mt-1 inline-flex items-center rounded-full bg-blue-50 text-blue-700 border border-blue-100 px-1.5 py-0.5 text-[10px] font-medium">
                              from {backfillSourceLabel(t.prefillSource)}
                            </span>
                          )}
                        </div>
                        <div>
                          <label htmlFor={`bf-end-${t.guardId}`} className="block text-[10px] font-medium text-gray-500 uppercase tracking-wide mb-0.5">
                            End date {needsEnd && <span className="text-red-500">*</span>}
                          </label>
                          {needsEnd ? (
                            <input
                              id={`bf-end-${t.guardId}`}
                              type="date"
                              value={e?.expectedReturn ?? ''}
                              onChange={(ev) => setEdit(t.guardId, { expectedReturn: ev.target.value })}
                              aria-label={`End date for ${t.guardName}`}
                              className={cn(TAP_MD, 'w-full rounded border-gray-300 text-base md:text-sm')}
                            />
                          ) : (
                            <div className="text-xs text-gray-400 pt-2">— not required for this type</div>
                          )}
                        </div>
                      </div>
                      {problem && <p className="mt-1.5 text-xs text-red-600">{problem}</p>}
                    </div>
                  )
                })}
              </div>

              {skipped.length > 0 && (
                <div>
                  <div className="text-xs font-semibold text-amber-700 uppercase tracking-wide mb-1.5">
                    Will be skipped — no detachment ({skipped.length})
                  </div>
                  <ul className="space-y-1 text-sm">
                    {skipped.map((t) => (
                      <li key={t.guardId} className="flex items-center gap-1.5 py-0.5 text-amber-700">
                        <span className="font-medium">{t.guardName}</span>
                        <span className="opacity-60">·</span>
                        <span className="font-mono text-xs opacity-80">{t.guardCode}</span>
                      </li>
                    ))}
                  </ul>
                </div>
              )}

              <div>
                <label htmlFor="bf-extra-note" className="block text-[10px] font-medium text-gray-500 uppercase tracking-wide mb-0.5">
                  Additional note (optional — appended to every filed record)
                </label>
                <textarea
                  id="bf-extra-note"
                  rows={2}
                  value={extraNote}
                  onChange={(e) => setExtraNote(e.target.value)}
                  className={cn(TAP_MD, 'w-full rounded border-gray-300 text-base md:text-sm resize-none')}
                />
              </div>

              <p className="text-xs text-gray-500">
                Records file as <strong>acknowledged</strong> under your name and appear in Records
                immediately. A leave whose end date is already past will (correctly) surface in the
                Overdue bucket afterwards.
              </p>
            </>
          )}
        </div>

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
                onClick={handleConfirm}
                disabled={!canConfirm}
                className={cn(TAP_MD, 'px-4 py-2 rounded-lg text-sm font-medium bg-blue-600 text-white hover:bg-blue-700 disabled:opacity-50')}
              >
                {busy ? 'Filing…' : `File ${fileable.length} record${fileable.length !== 1 ? 's' : ''}`}
              </button>
            </>
          )}
        </div>
      </div>
    </div>
  )
}
