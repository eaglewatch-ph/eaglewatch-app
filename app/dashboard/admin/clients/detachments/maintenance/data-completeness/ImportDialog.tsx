'use client'

// ImportDialog.tsx
// "Import from spreadsheet" dialog — upload CSV → dry-run preview → apply.
// Three steps:
//   upload  → user picks a .csv file; we read it client-side and call the
//             parse server action to classify each row.
//   preview → show 4 buckets (matched / unmatched / ambiguous / invalid)
//             plus an "Apply N updates" button.
//   done    → show applied / failed summary, then close.

import { useEffect, useId, useRef, useState, useTransition } from 'react'
import { useFocusTrap } from '@/lib/use-focus-trap'
import type { ParsedImport } from '@/lib/detachments/import'
import type { RemediationPatch } from '@/lib/detachments/remediation'
import { parseDetachmentImportAction, importDetachmentFields } from './actions'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'
import { cn } from '@/lib/utils'
import { TAP_MD } from '@/lib/ui/tap-target'
import { noteServerReached, useSafeRefresh } from '@/lib/ui/safe-refresh'
import { actionFailureText } from '@/lib/ui/failure-text'
import { isSignedOutRejection } from '@/lib/auth/signed-out'

// ─── Types ────────────────────────────────────────────────────────────────────

type DialogStep =
  | { kind: 'upload' }
  | { kind: 'preview'; result: ParsedImport }
  | { kind: 'done'; applied: number; failed: { id: string; error: string }[]; total: number }

// ─── Field label map for patch display ───────────────────────────────────────

const FIELD_LABELS: Record<string, string> = {
  contact_number: 'Contact number',
  email: 'Detachment email',
  primary_contact: 'Primary contact',
  start_date: 'Start date',
  end_date: 'Termination date',
  address_1: 'Street address',
  client_email_recipients: 'CI email recipients',
}

function patchSummary(patch: RemediationPatch): string {
  return Object.entries(patch)
    .map(([key, val]) => {
      const label = FIELD_LABELS[key] ?? key
      const display = Array.isArray(val)
        ? val.join(', ') || '—'
        : (val as string) || '—'
      return `${label}: ${display}`
    })
    .join(' · ')
}

// ─── Main dialog component ────────────────────────────────────────────────────

export function ImportDialog({
  onClose,
  onApplied,
}: {
  onClose: () => void
  /** Called with the rows the server APPLIED (never a row it reported as failed) — lets
   *  the parent (RemediationClient) optimistically drop them from the UI. */
  onApplied: (patches: { id: string; patch: RemediationPatch }[]) => void
}) {
  const safeRefresh = useSafeRefresh()
  const dialogRef = useRef<HTMLDivElement>(null)
  const dialogTitleId = useId()
  const [step, setStep] = useState<DialogStep>({ kind: 'upload' })
  const [isParsing, startParsing] = useTransition()
  const [isApplying, startApplying] = useTransition()
  const [parseError, setParseError] = useState<string | null>(null)
  const [applyError, setApplyError] = useState<string | null>(null)

  useFocusTrap(true, dialogRef)

  // Escape-to-close + body scroll lock.
  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      if (e.key === 'Escape' && !isParsing && !isApplying) onClose()
    }
    const prevOverflow = document.body.style.overflow
    document.body.style.overflow = 'hidden'
    document.addEventListener('keydown', onKey)
    return () => {
      document.body.style.overflow = prevOverflow
      document.removeEventListener('keydown', onKey)
    }
  }, [onClose, isParsing, isApplying])

  const pending = isParsing || isApplying

  // Step 1: file selected → read text client-side → server parse action.
  function handleFileChange(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0]
    if (!file) return
    setParseError(null)
    startParsing(async () => {
      const text = await file.text()
      const res = await parseDetachmentImportAction(text)
      if ('error' in res) {
        setParseError(res.error)
        return
      }
      setStep({ kind: 'preview', result: res.result })
    })
  }

  // Step 2: user clicks Apply → server apply action.
  function handleApply(result: ParsedImport) {
    setApplyError(null)
    const rows = result.matched.map(({ id, patch }) => ({ id, patch }))
    // importDetachmentFields no longer revalidatePath: this handler is the one repaint.
    // A returned { error } (gate, row cap) precedes every write, so it does not repaint;
    // per-row failures come back inside { ok: true, failed } and rows before them may have
    // landed, so success repaints. A rejection can follow earlier rows' writes: repaint too, through
    // the reachability probe (a bare refresh that fails hard-reloads the page and drops the message).
    startApplying(async () => {
      let repaint = false
      try {
        const res = await importDetachmentFields(rows)
        // The server answered. A returned { error } revalidates nothing, so a refresh owed by an earlier
        // rejected apply (it may have landed) still runs; the ok path repaints below.
        const refreshOwed = noteServerReached()
        if ('error' in res) {
          setApplyError(res.error)
          if (refreshOwed) repaint = true
          return
        }
        // Optimistic local update in the parent — ONLY the rows the server applied; a row it
        // reported as failed stays in the table (and in the done step's failure list).
        const failedIds = new Set(res.failed.map((f) => f.id))
        const appliedRows = rows.filter((r) => !failedIds.has(r.id))
        if (appliedRows.length > 0) onApplied(appliedRows)
        // Re-fetch server data so subsequent tabs show fresh state (one safe refresh, in the finally below).
        repaint = true
        setStep({ kind: 'done', applied: res.applied, failed: res.failed, total: result.matched.length })
      } catch (e) {
        addBreadcrumbLazy('action.rejected', 'data-completeness:import')
        setApplyError(actionFailureText(e, 'Import failed — check your connection and try again. Some rows may already be updated.'))
        repaint = !isSignedOutRejection(e)
      } finally {
        // Awaited inside the transition so the Apply lock holds until the refresh is decided.
        if (repaint) await safeRefresh()
      }
    })
  }

  return (
    <div
      // tap-ok: full-screen backdrop — click-anywhere-to-close, not a discrete tap target
      className="fixed inset-0 z-40 bg-black/40 flex items-center justify-center p-4"
      onClick={() => { if (!pending) onClose() }}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={dialogTitleId}
        className="bg-white rounded-lg shadow-xl max-w-2xl w-full p-5 max-h-[85dvh] overflow-y-auto"
        onClick={(e) => e.stopPropagation()}
      >
        <h3 id={dialogTitleId} className="text-base font-semibold mb-3">
          Import from spreadsheet
        </h3>

        {/* ── Step: Upload ── */}
        {step.kind === 'upload' && (
          <UploadStep
            isParsing={isParsing}
            parseError={parseError}
            onFileChange={handleFileChange}
          />
        )}

        {/* ── Step: Preview ── */}
        {step.kind === 'preview' && (
          <PreviewStep
            result={step.result}
            isApplying={isApplying}
            applyError={applyError}
            onApply={() => handleApply(step.result)}
            onBack={() => { setStep({ kind: 'upload' }); setParseError(null); setApplyError(null) }}
          />
        )}

        {/* ── Step: Done ── */}
        {step.kind === 'done' && (
          <DoneStep
            applied={step.applied}
            failed={step.failed}
            total={step.total}
            onClose={onClose}
          />
        )}

        {/* Cancel button — hidden on done (done has its own Close button) */}
        {step.kind !== 'done' && (
          <div className="mt-4 flex justify-end">
            <button
              type="button"
              onClick={onClose}
              disabled={pending}
              className={cn(TAP_MD, 'px-3 py-1.5 rounded border border-zinc-300 text-sm hover:bg-zinc-50 disabled:opacity-50')}
            >
              Cancel
            </button>
          </div>
        )}
      </div>
    </div>
  )
}

// ─── Sub-steps ────────────────────────────────────────────────────────────────

function UploadStep({
  isParsing,
  parseError,
  onFileChange,
}: {
  isParsing: boolean
  parseError: string | null
  onFileChange: (e: React.ChangeEvent<HTMLInputElement>) => void
}) {
  return (
    <div className="space-y-4">
      {/* Format helper */}
      <div className="bg-zinc-50 border border-zinc-200 rounded p-3 text-xs text-zinc-600 space-y-1.5">
        <p className="font-medium text-zinc-700">CSV format</p>
        <p>
          <strong>Key column</strong> (required, pick one):{' '}
          <code className="bg-zinc-100 px-1 rounded">detachment_id</code> (preferred — exact UUID match) or{' '}
          <code className="bg-zinc-100 px-1 rounded">name</code> (case-insensitive; flags ambiguous duplicates).
        </p>
        <p>
          <strong>Tracked columns</strong> (include any subset):{' '}
          <code className="bg-zinc-100 px-1 rounded">contact_number</code>,{' '}
          <code className="bg-zinc-100 px-1 rounded">email</code>,{' '}
          <code className="bg-zinc-100 px-1 rounded">primary_contact</code>,{' '}
          <code className="bg-zinc-100 px-1 rounded">start_date</code>,{' '}
          <code className="bg-zinc-100 px-1 rounded">end_date</code>,{' '}
          <code className="bg-zinc-100 px-1 rounded">address_1</code>,{' '}
          <code className="bg-zinc-100 px-1 rounded">client_email_recipients</code>.
        </p>
        <p>
          <strong>Multiple CI recipients</strong>: separate within the cell with semicolons
          (e.g.{' '}
          <code className="bg-zinc-100 px-1 rounded">alice@x.com;bob@x.com</code>
          ) — the file itself uses commas to separate columns.
        </p>
        <p className="text-zinc-400">
          All other columns are silently ignored. Only active sites (operational + single-post) are matched.
        </p>
      </div>

      {/* File picker */}
      <div>
        <label className="block text-sm font-medium text-zinc-700 mb-1.5">
          Select CSV file
        </label>
        <input
          type="file"
          accept=".csv,text/csv"
          disabled={isParsing}
          onChange={onFileChange}
          className={cn(TAP_MD, 'block w-full text-sm text-zinc-700 file:mr-3 file:py-1.5 file:px-3 file:rounded file:border file:border-zinc-300 file:text-xs file:bg-white file:text-zinc-700 hover:file:bg-zinc-50 disabled:opacity-50')}
        />
      </div>

      {isParsing && (
        <p role="status" aria-live="polite" className="text-sm text-zinc-500">
          Parsing CSV…
        </p>
      )}

      {parseError && (
        <p role="alert" className="text-sm text-rose-700 bg-rose-50 border border-rose-200 rounded px-3 py-2">
          {parseError}
        </p>
      )}
    </div>
  )
}

// ─────────────────────────────────────────────────────────────────────────────

const PREVIEW_LIMIT = 50

function PreviewStep({
  result,
  isApplying,
  applyError,
  onApply,
  onBack,
}: {
  result: ParsedImport
  isApplying: boolean
  applyError: string | null
  onApply: () => void
  onBack: () => void
}) {
  const { matched, unmatched, ambiguous, invalid } = result
  const canApply = matched.length > 0 && !isApplying

  return (
    <div className="space-y-4">
      {/* Summary chips */}
      <div className="flex flex-wrap gap-2 text-xs">
        <span className={`rounded-full px-2.5 py-0.5 border font-medium ${matched.length > 0 ? 'bg-emerald-50 text-emerald-700 border-emerald-200' : 'bg-zinc-50 text-zinc-500 border-zinc-200'}`}>
          {matched.length} will update
        </span>
        {unmatched.length > 0 && (
          <span className="rounded-full px-2.5 py-0.5 border bg-amber-50 text-amber-700 border-amber-200 font-medium">
            {unmatched.length} unmatched
          </span>
        )}
        {ambiguous.length > 0 && (
          <span className="rounded-full px-2.5 py-0.5 border bg-amber-50 text-amber-700 border-amber-200 font-medium">
            {ambiguous.length} ambiguous
          </span>
        )}
        {invalid.length > 0 && (
          <span className="rounded-full px-2.5 py-0.5 border bg-rose-50 text-rose-700 border-rose-200 font-medium">
            {invalid.length} invalid
          </span>
        )}
      </div>

      {/* Will update */}
      {matched.length > 0 && (
        <section>
          <h4 className="text-sm font-semibold text-zinc-700 mb-1.5">
            Will update ({matched.length})
          </h4>
          <ul className="space-y-1 text-xs max-h-48 overflow-y-auto border border-zinc-200 rounded p-2 bg-zinc-50">
            {matched.slice(0, PREVIEW_LIMIT).map((row) => (
              <li key={row.id} className="flex flex-col gap-0.5">
                <span className="font-medium text-zinc-800">{row.name}</span>
                <span className="text-zinc-500 font-mono">{patchSummary(row.patch)}</span>
              </li>
            ))}
            {matched.length > PREVIEW_LIMIT && (
              <li className="text-zinc-400 italic">… and {matched.length - PREVIEW_LIMIT} more</li>
            )}
          </ul>
        </section>
      )}

      {/* Unmatched */}
      {unmatched.length > 0 && (
        <section>
          <h4 className="text-sm font-semibold text-amber-700 mb-1.5">
            Unmatched — no active detachment found ({unmatched.length})
          </h4>
          <ul className="text-xs space-y-0.5 border border-amber-200 bg-amber-50 rounded p-2 max-h-32 overflow-y-auto">
            {unmatched.slice(0, PREVIEW_LIMIT).map((u, i) => (
              <li key={i} className="font-mono text-amber-800">{u.key}</li>
            ))}
            {unmatched.length > PREVIEW_LIMIT && (
              <li className="text-amber-500 italic">… and {unmatched.length - PREVIEW_LIMIT} more</li>
            )}
          </ul>
        </section>
      )}

      {/* Ambiguous */}
      {ambiguous.length > 0 && (
        <section>
          <h4 className="text-sm font-semibold text-amber-700 mb-1.5">
            Ambiguous — name matches multiple sites ({ambiguous.length})
          </h4>
          <p className="text-xs text-amber-700 mb-1">
            Use a <code className="bg-amber-100 px-0.5 rounded">detachment_id</code> column for these rows to resolve the conflict.
          </p>
          <ul className="text-xs space-y-0.5 border border-amber-200 bg-amber-50 rounded p-2 max-h-32 overflow-y-auto">
            {ambiguous.slice(0, PREVIEW_LIMIT).map((a, i) => (
              <li key={i} className="font-mono text-amber-800">{a.key}</li>
            ))}
            {ambiguous.length > PREVIEW_LIMIT && (
              <li className="text-amber-500 italic">… and {ambiguous.length - PREVIEW_LIMIT} more</li>
            )}
          </ul>
        </section>
      )}

      {/* Invalid */}
      {invalid.length > 0 && (
        <section>
          <h4 className="text-sm font-semibold text-rose-700 mb-1.5">
            Invalid — validation errors ({invalid.length})
          </h4>
          <ul className="text-xs space-y-1 border border-rose-200 bg-rose-50 rounded p-2 max-h-32 overflow-y-auto">
            {invalid.slice(0, PREVIEW_LIMIT).map((inv, i) => (
              <li key={i}>
                <span className="font-mono text-rose-800">{inv.key}</span>
                <span className="text-rose-600 ml-2">— {inv.error}</span>
              </li>
            ))}
            {invalid.length > PREVIEW_LIMIT && (
              <li className="text-rose-400 italic">… and {invalid.length - PREVIEW_LIMIT} more</li>
            )}
          </ul>
        </section>
      )}

      {/* Empty result */}
      {matched.length === 0 && unmatched.length === 0 && ambiguous.length === 0 && invalid.length === 0 && (
        <p className="text-sm text-zinc-500">The CSV contained no recognised rows.</p>
      )}

      {applyError && (
        <p role="alert" className="text-sm text-rose-700 bg-rose-50 border border-rose-200 rounded px-3 py-2">
          {applyError}
        </p>
      )}

      {/* Action row */}
      <div className="flex justify-between items-center pt-1">
        <button
          type="button"
          onClick={onBack}
          disabled={isApplying}
          className={cn(TAP_MD, 'px-3 py-1.5 text-sm border border-zinc-300 rounded hover:bg-zinc-50 disabled:opacity-50')}
        >
          Back
        </button>
        <button
          type="button"
          onClick={onApply}
          disabled={!canApply}
          className={cn(TAP_MD, 'px-4 py-1.5 text-sm rounded text-white bg-blue-600 hover:bg-blue-700 disabled:opacity-50 disabled:cursor-not-allowed')}
        >
          {isApplying
            ? 'Applying…'
            : matched.length === 0
              ? 'No updates to apply'
              : `Apply ${matched.length} update${matched.length !== 1 ? 's' : ''}`}
        </button>
      </div>
    </div>
  )
}

// ─────────────────────────────────────────────────────────────────────────────

function DoneStep({
  applied,
  failed,
  total,
  onClose,
}: {
  applied: number
  failed: { id: string; error: string }[]
  total: number
  onClose: () => void
}) {
  const allOk = failed.length === 0

  return (
    <div className="space-y-4">
      {/* Result banner */}
      <div className={`rounded p-3 border text-sm ${allOk ? 'bg-emerald-50 border-emerald-200 text-emerald-800' : 'bg-amber-50 border-amber-200 text-amber-800'}`}>
        {allOk
          ? `Applied ${applied} of ${total} update${total !== 1 ? 's' : ''} successfully.`
          : `Applied ${applied} of ${total} update${total !== 1 ? 's' : ''}. ${failed.length} failed.`}
      </div>

      {/* Failures */}
      {failed.length > 0 && (
        <section>
          <h4 className="text-sm font-semibold text-rose-700 mb-1.5">Failed rows</h4>
          <ul className="text-xs space-y-1 border border-rose-200 bg-rose-50 rounded p-2 max-h-40 overflow-y-auto">
            {failed.map((f, i) => (
              <li key={i}>
                <span className="font-mono text-rose-800">{f.id}</span>
                <span className="text-rose-600 ml-2">— {f.error}</span>
              </li>
            ))}
          </ul>
        </section>
      )}

      <div className="flex justify-end">
        <button
          type="button"
          onClick={onClose}
          className={cn(TAP_MD, 'px-4 py-1.5 text-sm rounded text-white bg-blue-600 hover:bg-blue-700')}
        >
          Close
        </button>
      </div>
    </div>
  )
}
