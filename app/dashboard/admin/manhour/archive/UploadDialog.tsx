// app/dashboard/admin/manhour/archive/UploadDialog.tsx
'use client'

// Document Archive upload dialog — single + drag-drop BULK upload of historical
// / external DMC & DAR files (OOS④). Admin-only.
//
// Upload is CLIENT-SIDE on purpose: files can be up to 25 MB and a server action
// would hit Vercel's 10 MB body cap. An admin's browser session JWT satisfies the
// storage INSERT policy (admin-only), so the browser uploads straight to the
// `manhour-documents` private bucket, then `recordUploadedDocument` records the
// row. Each file is processed independently — one bad file fails only itself.

import { useEffect, useMemo, useRef, useState } from 'react'
import DetachmentPicker from '@/components/pickers/DetachmentPicker'
import { createClient } from '@/lib/supabase/client'
import { useFocusTrap } from '@/lib/use-focus-trap'
import { validateUpload, autoTagFromFilename, type DocType } from '@/lib/manhour/documents'
import { recordUploadedDocument, resolvePeriodForDate, type ResolvedPeriod, type PeriodResolution } from './actions'
import { ExternalLink, Loader2, CalendarCheck2, CalendarX2 } from 'lucide-react'
import { cn } from '@/lib/utils'
import { TAP_MD, TAP_ICON_MD, TAP_SELECT_MD } from '@/lib/ui/tap-target'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'
import { isNextRedirect } from '@/lib/offline/queue-handlers'
import { actionFailureText } from '@/lib/ui/failure-text'
import { isSignedOutRejection } from '@/lib/auth/signed-out'
import { makeUuid } from '@/lib/uuid'

type Props = {
  /** Whether the dialog is mounted/visible. */
  open: boolean
  /** Called when the admin dismisses the dialog (Escape, backdrop, Close button). */
  onClose: () => void
  /** Called after at least one file uploads successfully, so the page can refresh. */
  onUploaded?: () => void
}

const ACCEPT = '.pdf,.xls,.xlsx'
const BUCKET = 'manhour-documents'

type FileState = 'pending' | 'uploading' | 'done' | 'failed'
type Row = {
  // A stable id keeps React keys + removal correct even when names collide.
  id: string
  file: File
  state: FileState
  error?: string
  // The idempotency key, minted once when the file is added: every retry of this row sends the same one.
  clientId: string
  // The storage key, fixed on the first attempt so a retry re-uploads to the SAME object.
  key?: string
  // A record call may have committed for this row — never delete this object.
  maybeRecorded?: boolean
}

// Replace anything outside [a-zA-Z0-9._-] with '_' and collapse repeats, so the
// storage key stays clean (spaces, parentheses, accents in scanned filenames).
function sanitizeName(name: string): string {
  const cleaned = name.replace(/[^a-zA-Z0-9._-]+/g, '_').replace(/_+/g, '_')
  // Guard against an all-stripped name producing an empty key segment.
  return cleaned.replace(/^_+|_+$/g, '') || 'file'
}

function makeId(): string {
  try {
    return crypto.randomUUID()
  } catch {
    return `${Date.now()}-${Math.random().toString(36).slice(2)}`
  }
}

// Storage says the object is already there (a retry of an upload whose first response was lost).
function isAlreadyExists(e: { message?: string; statusCode?: string | number; status?: number; error?: string }): boolean {
  return String(e.statusCode ?? '') === '409' || e.status === 409 || e.error === 'Duplicate' || /already exists/i.test(e.message ?? '')
}

const UNCERTAIN = 'Upload failed — check your connection and try again.'
const MAYBE_RECORDED = ' This upload may already be recorded, so check the archive list first.'

// Date-only — anchor at noon UTC so the calendar day is stable across zones.
function fmtPeriodDate(d: string): string {
  return new Date(d + 'T12:00:00Z').toLocaleDateString('en-PH', {
    timeZone: 'Asia/Manila',
    month: 'short',
    day: 'numeric',
    year: 'numeric',
  })
}

const PAYROLL_PERIODS_HREF = '/dashboard/admin/clients/payroll-periods'

/** Per-file failure messages end in their own punctuation — give each exactly one terminal
 *  period so they join with a space instead of leaving ".;" run-ons. */
const asSentence = (t: string) => (/[.!?]$/.test(t) ? t : `${t}.`)

export default function UploadDialog({ open, onClose, onUploaded }: Props) {
  const supabase = useMemo(() => createClient(), [])

  const [detachmentId, setDetachmentId] = useState('')
  const [docType, setDocType] = useState<DocType>('other')
  // Period is resolved from a picked date against the detachment's payroll
  // periods — never free text (one period per date within a batch).
  const [periodDate, setPeriodDate] = useState('')
  const [resolved, setResolved] = useState<ResolvedPeriod | null>(null)
  const [batchNumber, setBatchNumber] = useState<number | null>(null)
  const [hasBatch, setHasBatch] = useState(true)
  const [resolving, setResolving] = useState(false)
  const [notes, setNotes] = useState('')
  const [rows, setRows] = useState<Row[]>([])
  const [dragActive, setDragActive] = useState(false)
  const [submitting, setSubmitting] = useState(false)
  const [summary, setSummary] = useState<{ text: string; ok: boolean } | null>(null)
  const [hadSuccess, setHadSuccess] = useState(false)

  const fileInputRef = useRef<HTMLInputElement | null>(null)
  // Track which fields the admin has touched so auto-tag never clobbers input.
  const docTypeTouched = useRef(false)
  // Guards against a stale period-resolution response overwriting a newer one.
  const resolveToken = useRef(0)
  // Focus target on open.
  const firstFieldRef = useRef<HTMLDivElement | null>(null)
  const dialogRef = useRef<HTMLDivElement>(null)

  // Trap focus inside the dialog while open. Placed before the `if (!open)`
  // early return so the hook runs unconditionally.
  useFocusTrap(open, dialogRef)

  // Reset everything when the dialog opens.
  useEffect(() => {
    if (!open) return
    setDetachmentId('')
    setDocType('other')
    setPeriodDate('')
    setResolved(null)
    setBatchNumber(null)
    setHasBatch(true)
    setResolving(false)
    setNotes('')
    setRows([])
    setDragActive(false)
    setSubmitting(false)
    setSummary(null)
    setHadSuccess(false)
    docTypeTouched.current = false
    setTimeout(() => firstFieldRef.current?.querySelector('input')?.focus(), 0)
  }, [open])

  // Resolve the batch on detachment-select and the period when a date is added.
  useEffect(() => {
    if (!open) return
    if (!detachmentId) {
      setResolved(null); setBatchNumber(null); setHasBatch(true); setResolving(false)
      return
    }
    const token = ++resolveToken.current
    setResolving(true)
    setResolved(null)
    resolvePeriodForDate(detachmentId, periodDate)
      .then((res) => {
        if (token !== resolveToken.current) return
        setResolving(false)
        const data: PeriodResolution | undefined = res.ok ? res.data : undefined
        setResolved(data?.period ?? null)
        setBatchNumber(data?.batchNumber ?? null)
        setHasBatch(data?.hasBatch ?? true)
      })
      .catch(() => {
        if (token !== resolveToken.current) return
        setResolving(false); setResolved(null); setBatchNumber(null); setHasBatch(true)
      })
  }, [open, detachmentId, periodDate])

  // Escape-to-close + body scroll lock while open (matches FlagWithReasonDialog).
  useEffect(() => {
    if (!open) return
    function onKey(e: KeyboardEvent) {
      if (e.key === 'Escape' && !submitting) onClose()
    }
    const prevOverflow = document.body.style.overflow
    document.body.style.overflow = 'hidden'
    document.addEventListener('keydown', onKey)
    return () => {
      document.body.style.overflow = prevOverflow
      document.removeEventListener('keydown', onKey)
    }
  }, [open, submitting, onClose])

  function addFiles(incoming: File[]) {
    if (incoming.length === 0) return
    const wasEmpty = rows.length === 0
    const newRows: Row[] = incoming.map((file) => ({ id: makeId(), file, state: 'pending' as const, clientId: makeUuid() }))
    setRows((prev) => [...prev, ...newRows])
    setSummary(null)

    // Auto-tag (OOS⑦) the document TYPE from the FIRST file's name — admin-
    // confirmable. The period is resolved from the picked date, not the name.
    if (wasEmpty) {
      const tag = autoTagFromFilename(incoming[0].name)
      if (!docTypeTouched.current) setDocType(tag.docType)
    }
  }

  function onPick(e: React.ChangeEvent<HTMLInputElement>) {
    addFiles(Array.from(e.target.files ?? []))
    // Clear so re-picking the same file fires change again.
    if (fileInputRef.current) fileInputRef.current.value = ''
  }

  function onDrop(e: React.DragEvent) {
    e.preventDefault()
    setDragActive(false)
    if (submitting) return
    addFiles(Array.from(e.dataTransfer.files ?? []))
  }

  function removeRow(id: string) {
    if (submitting) return
    setRows((prev) => prev.filter((r) => r.id !== id))
  }

  function patchRow(id: string, patch: Partial<Row>) {
    setRows((prev) => prev.map((r) => (r.id === id ? { ...r, ...patch } : r)))
  }

  // Rows not yet uploaded — drives the submit gate, the button label, and the
  // submit loop, so re-clicking Upload never re-processes an already-'done' row.
  const pendingCount = rows.filter((r) => r.state !== 'done').length
  const canSubmit =
    !submitting &&
    detachmentId.length > 0 &&
    !!resolved &&
    pendingCount > 0

  async function handleSubmit() {
    if (!canSubmit || !resolved) return
    const period = resolved
    setSubmitting(true)
    setSummary(null)
    let okCount = 0
    // A REJECTED recordUploadedDocument is ambiguous — the insert may have committed
    // and only the response was lost — so it counts as "maybe landed" for the repaint.
    let maybeRecorded = false
    // Any signed-out rejection in the batch: the end-of-batch refresh would be sent to /login and lose the remaining files.
    let signedOut = false
    const failures: string[] = []
    // Skip rows already uploaded — a retry after a partial batch must never
    // re-upload a 'done' row (would create a duplicate storage object + a
    // duplicate manhour_documents record under a fresh randomUUID key).
    const toProcess = rows.filter((r) => r.state !== 'done')

    // One render per click: recordUploadedDocument no longer revalidatePath, so
    // onUploaded() (the page safe refresh) is the only repaint. It runs once in
    // the finally iff at least one file landed or a record call rejected (it may have
    // landed) — also when a later file rejects (earlier files are already stored +
    // recorded) or something below throws.
    try {
      for (const row of toProcess) {
        const file = row.file
        // 1. Validate — a bad file fails only itself; skip without aborting batch.
        const v = validateUpload({ name: file.name, size: file.size, type: file.type })
        if (!v.ok) {
          patchRow(row.id, { state: 'failed', error: v.error })
          failures.push(`${file.name} — ${v.error}`)
          continue
        }

        patchRow(row.id, { state: 'uploading', error: undefined })

        // 2. Build the storage key ONCE per row (the client id is inside it), so a retry targets the same object.
        const key = row.key ?? `${detachmentId}/${docType}/${row.clientId}-${sanitizeName(file.name)}`
        if (!row.key) patchRow(row.id, { key })
        let stored = false // upload done, record call not yet settled

        // A rejected storage upload / server action (network drop, deploy) fails
        // only this file — later files still run.
        try {
          // 3. Upload client-side directly to the private bucket.
          const { error: upErr } = await supabase.storage
            .from(BUCKET)
            .upload(key, file, { contentType: file.type || undefined, upsert: false })
          // "Already exists" on a retry means the first attempt's upload did land: count it as stored.
          const uploadedNow = !upErr
          if (upErr && !isAlreadyExists(upErr)) {
            const msg = upErr.message || 'Upload failed.'
            patchRow(row.id, { state: 'failed', error: msg })
            failures.push(`${file.name} — ${msg}`)
            continue
          }
          stored = true

          // 4. Record the row. A definite refusal ({ ok:false }) best-effort removes the orphan
          //    object; a REJECTED call keeps it (the row may exist) — see the catch below.
          const res = await recordUploadedDocument({
            detachmentId,
            docType,
            periodLabel: period.code,
            periodStart: period.startDate,
            periodEnd: period.endDate,
            filePath: key,
            originalFilename: file.name,
            notes: notes.trim() || null,
            clientSubmissionId: row.clientId,
          })
          if (!res.ok && res.mayExist) {
            // The record may have committed: treat exactly like a rejected call — keep the object, repaint.
            maybeRecorded = true
            // asSentence: a returned message with no final period must still read as its own sentence (same as the definite-refusal branch below).
            const shown = asSentence(res.error) + MAYBE_RECORDED
            patchRow(row.id, { state: 'failed', error: shown, maybeRecorded: true })
            failures.push(`${file.name} — ${shown}`)
            continue
          }
          if (!res.ok) {
            // A definite refusal: nothing was recorded, so the object is safe to remove — unless this row
            // was maybe-recorded on an earlier attempt, when a record may still point at it.
            if (uploadedNow && !row.maybeRecorded) {
              await Promise.resolve(supabase.storage.from(BUCKET).remove([key])).catch(() => {})
            }
            // A maybe-recorded row keeps its warning: the earlier attempt may still have recorded it.
            const shown = row.maybeRecorded ? asSentence(res.error) + MAYBE_RECORDED : res.error
            patchRow(row.id, { state: 'failed', error: shown })
            failures.push(`${file.name} — ${shown}`)
            continue
          }

          okCount += 1
          patchRow(row.id, { state: 'done', error: undefined })
        } catch (e) {
          if (isNextRedirect(e)) return // navigating away (signed out) — no breadcrumb, no failure row
          addBreadcrumbLazy('action.rejected', 'archive:upload-record')
          // A signed-out rejection recorded nothing: no "may be recorded" warning, and no page refresh (it would be sent to /login).
          const rejectedSignedOut = isSignedOutRejection(e)
          if (rejectedSignedOut) signedOut = true
          const maybeLanded = stored && !rejectedSignedOut
          let msg = actionFailureText(e, UNCERTAIN)
          if (maybeLanded) {
            // The record call rejected (lost response / deploy): the row may already
            // exist, so do NOT delete the stored file — that could leave a recorded
            // archive row pointing at nothing. Repaint, and tell the admin to look.
            maybeRecorded = true
            msg += MAYBE_RECORDED
          }
          patchRow(row.id, { state: 'failed', error: msg, ...(maybeLanded ? { maybeRecorded: true } : {}) })
          failures.push(`${file.name} — ${msg}`)
        }
      }
    } finally {
      setSubmitting(false)
      const total = toProcess.length
      if (failures.length === 0) {
        setSummary({ text: `Uploaded ${okCount} of ${total}.`, ok: true })
      } else {
        setSummary({ text: `Uploaded ${okCount} of ${total}; ${failures.length} failed: ${failures.map(asSentence).join(' ')}`, ok: false })
      }
      if (okCount > 0 || maybeRecorded) {
        setHadSuccess(true)
        if (!signedOut) onUploaded?.()
      }
    }
  }

  if (!open) return null

  const stateBadge: Record<FileState, { label: string; cls: string }> = {
    pending: { label: 'Pending', cls: 'bg-gray-100 text-gray-600 border-gray-200' },
    uploading: { label: 'Uploading…', cls: 'bg-blue-50 text-blue-700 border-blue-200' },
    done: { label: 'Done', cls: 'bg-emerald-50 text-emerald-700 border-emerald-200' },
    failed: { label: 'Failed', cls: 'bg-rose-50 text-rose-700 border-rose-200' },
  }

  return (
    // tap-ok: full-screen modal backdrop (`fixed inset-0 … bg-black/40`) whose only handler is click-outside-to-close — already far larger than 44px, the constant would do nothing
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4"
      onClick={() => { if (!submitting) onClose() }}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby="archive-upload-dialog-title"
        className="bg-white rounded-lg shadow-xl max-w-lg w-full max-h-[90dvh] overflow-y-auto p-5"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-start justify-between gap-3">
          <div>
            <h3 id="archive-upload-dialog-title" className="text-base font-semibold text-gray-900">
              Upload to Document Archive
            </h3>
            <p className="mt-0.5 text-xs text-gray-500">
              Historical / external DMC &amp; DAR scans. PDF, XLS, or XLSX up to 25 MB. Drop multiple files for a bulk upload.
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            disabled={submitting}
            className={cn('text-gray-400 hover:text-gray-600 disabled:opacity-50 -mt-1 -mr-1 p-1', TAP_ICON_MD)}
            aria-label="Close"
          >
            <svg className="w-5 h-5" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
              <path strokeLinecap="round" strokeLinejoin="round" d="M6 18L18 6M6 6l12 12" />
            </svg>
          </button>
        </div>

        <div className="mt-4 space-y-4">
          {/* Detachment (required) */}
          <div ref={firstFieldRef}>
            <label className="block text-sm font-medium text-gray-700 mb-1">
              Detachment <span className="text-red-600">*</span>
            </label>
            <DetachmentPicker
              name="detachment_id"
              onChange={(d) => setDetachmentId(d?.id ?? '')}
              // Archive holds historical files — a detachment may since have been
              // terminated, so include inactive ones (matches the lookup filter).
              searchOpts={{ activeOnly: false }}
              recentKey="archive-upload"
            />
          </div>

          {/* Doc type + period date */}
          <div className="grid grid-cols-2 gap-3">
            <div>
              <label htmlFor="archive-doc-type" className="block text-sm font-medium text-gray-700 mb-1">
                Document type
              </label>
              <select
                id="archive-doc-type"
                value={docType}
                onChange={(e) => { docTypeTouched.current = true; setDocType(e.target.value as DocType) }}
                className={cn('w-full border border-gray-300 rounded-md p-2 text-base md:text-sm bg-white focus:outline-none focus:ring-2 focus:ring-indigo-500', TAP_SELECT_MD)}
              >
                <option value="dmc">DMC</option>
                <option value="dar">DAR</option>
                <option value="other">Other</option>
              </select>
            </div>
            <div>
              <label htmlFor="archive-period-date" className="block text-sm font-medium text-gray-700 mb-1">
                Period date <span className="text-red-600">*</span>
              </label>
              <input
                id="archive-period-date"
                type="date"
                value={periodDate}
                onChange={(e) => setPeriodDate(e.target.value)}
                className={cn('w-full border border-gray-300 rounded-md p-2 text-base md:text-sm focus:outline-none focus:ring-2 focus:ring-indigo-500', TAP_MD)}
              />
            </div>
          </div>

          {/* Resolved payroll period — matched from the date against the
              detachment's batch; never free text. */}
          <div>
            <span className="block text-sm font-medium text-gray-700 mb-1">
              Payroll period <span className="text-red-600">*</span>
            </span>
            {!detachmentId ? (
              <p className="rounded-md border border-gray-200 bg-gray-50 px-3 py-2 text-xs text-gray-500">
                Select a detachment first — the period is matched to its payroll batch.
              </p>
            ) : resolving ? (
              <p className="flex items-center gap-2 rounded-md border border-gray-200 bg-gray-50 px-3 py-2 text-xs text-gray-500">
                <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden /> Matching period…
              </p>
            ) : !hasBatch ? (
              <p className="rounded-md border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-800">
                This detachment isn't assigned to a payroll batch, so no period can be matched.
              </p>
            ) : resolved ? (
              <div className="flex items-center gap-2 rounded-md border border-emerald-200 bg-emerald-50 px-3 py-2 text-sm text-emerald-800">
                <CalendarCheck2 className="h-4 w-4 shrink-0" aria-hidden />
                <span>
                  {batchNumber != null && <span className="font-semibold">Batch {batchNumber} · </span>}
                  <span className="font-semibold">Period {resolved.code}</span>
                  <span className="text-emerald-700">
                    {' '}· {fmtPeriodDate(resolved.startDate)} – {fmtPeriodDate(resolved.endDate)}
                  </span>
                </span>
              </div>
            ) : !periodDate ? (
              <p className="rounded-md border border-gray-200 bg-gray-50 px-3 py-2 text-xs text-gray-500">
                {batchNumber != null ? <><span className="font-medium">Batch {batchNumber}</span> — pick a date to match the period.</> : 'Pick a date to match the payroll period.'}
              </p>
            ) : (
              <div className="flex items-start gap-2 rounded-md border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-800">
                <CalendarX2 className="mt-0.5 h-4 w-4 shrink-0" aria-hidden />
                <div>
                  <p>
                    No payroll period{batchNumber != null ? <> in <span className="font-medium">Batch {batchNumber}</span></> : null} covers{' '}
                    <span className="font-medium">{fmtPeriodDate(periodDate)}</span> for this detachment.
                  </p>
                  <a
                    href={PAYROLL_PERIODS_HREF}
                    target="_blank"
                    rel="noopener noreferrer"
                    className={cn('mt-1 inline-flex items-center gap-1 font-medium text-amber-900 underline underline-offset-2 hover:text-amber-950', TAP_MD)}
                  >
                    Create one in Clients › Payroll Periods
                    <ExternalLink className="h-3 w-3" aria-hidden />
                  </a>
                </div>
              </div>
            )}
          </div>

          {/* Notes (optional) */}
          <div>
            <label htmlFor="archive-notes" className="block text-sm font-medium text-gray-700 mb-1">
              Notes <span className="text-gray-400 font-normal">(optional)</span>
            </label>
            <textarea
              id="archive-notes"
              value={notes}
              onChange={(e) => setNotes(e.target.value)}
              rows={2}
              placeholder="Source, context, or anything notable about this scan."
              className={cn('w-full border border-gray-300 rounded-md p-2 text-base md:text-sm focus:outline-none focus:ring-2 focus:ring-indigo-500', TAP_MD)}
            />
          </div>

          {/* Drag-drop file area */}
          <div>
            <label className="block text-sm font-medium text-gray-700 mb-1">
              Files <span className="text-red-600">*</span>
            </label>
            <div
              onDragOver={(e) => { e.preventDefault(); if (!submitting) setDragActive(true) }}
              onDragLeave={(e) => { e.preventDefault(); setDragActive(false) }}
              onDrop={onDrop}
              onClick={() => { if (!submitting) fileInputRef.current?.click() }}
              role="button"
              tabIndex={0}
              onKeyDown={(e) => {
                if ((e.key === 'Enter' || e.key === ' ') && !submitting) {
                  e.preventDefault()
                  fileInputRef.current?.click()
                }
              }}
              className={cn(`rounded-lg border-2 border-dashed p-5 text-center cursor-pointer transition-colors ${
                dragActive ? 'border-indigo-400 bg-indigo-50' : 'border-gray-300 hover:bg-gray-50'
              } ${submitting ? 'opacity-60 cursor-not-allowed' : ''}`, TAP_MD)}
            >
              <p className="text-sm text-gray-600">
                <span className="font-medium text-indigo-600">Click to choose</span> or drag &amp; drop files here
              </p>
              <p className="text-xs text-gray-400 mt-0.5">PDF, XLS, or XLSX — multiple allowed</p>
              {/* tap-ok: visually hidden (className="hidden") — triggered by the
                  drop-zone div above (already TAP_MD'd), never tapped directly */}
              <input
                ref={fileInputRef}
                type="file"
                accept={ACCEPT}
                multiple
                onChange={onPick}
                className="hidden"
              />
            </div>

            {/* Per-file list + progress (OOS④) */}
            {rows.length > 0 && (
              <ul className="mt-3 space-y-1.5">
                {rows.map((r) => {
                  const badge = stateBadge[r.state]
                  return (
                    <li
                      key={r.id}
                      className="flex items-center gap-2 rounded-md border border-gray-200 bg-white px-2.5 py-1.5"
                    >
                      <div className="min-w-0 flex-1">
                        <p className="text-sm text-gray-800 truncate">{r.file.name}</p>
                        <p className="text-[11px] text-gray-400">
                          {(r.file.size / 1024 / 1024).toFixed(2)} MB
                          {r.state === 'failed' && r.error ? ` · ${r.error}` : ''}
                        </p>
                      </div>
                      <span className={`text-[10px] font-medium px-1.5 py-0.5 rounded border uppercase tracking-wide flex-shrink-0 ${badge.cls}`}>
                        {badge.label}
                      </span>
                      {!submitting && r.state !== 'done' && (
                        <button
                          type="button"
                          onClick={() => removeRow(r.id)}
                          className={cn('text-xs text-gray-400 hover:text-red-600 flex-shrink-0', TAP_ICON_MD)}
                          aria-label={`Remove ${r.file.name}`}
                        >
                          ✕
                        </button>
                      )}
                    </li>
                  )
                })}
              </ul>
            )}
          </div>

          {/* Summary */}
          {summary && (
            <div
              role="status"
              className={`rounded-md border px-3 py-2 text-sm ${
                summary.ok ? 'bg-emerald-50 border-emerald-200 text-emerald-800' : 'bg-rose-50 border-rose-200 text-rose-800'
              }`}
            >
              {summary.text}
            </div>
          )}
        </div>

        {/* Actions */}
        <div className="mt-5 flex justify-end gap-2">
          <button
            type="button"
            onClick={onClose}
            disabled={submitting}
            className={cn('px-3 py-1.5 rounded border border-gray-300 text-sm hover:bg-gray-50 disabled:opacity-50', TAP_MD)}
          >
            {hadSuccess ? 'Close' : 'Cancel'}
          </button>
          <button
            type="button"
            onClick={handleSubmit}
            disabled={!canSubmit}
            className={cn(`px-4 py-1.5 rounded text-sm text-white ${
              canSubmit ? 'bg-indigo-600 hover:bg-indigo-700' : 'bg-gray-300 cursor-not-allowed'
            }`, TAP_MD)}
          >
            {submitting
              ? 'Uploading…'
              : pendingCount > 1
                ? `Upload ${pendingCount} files`
                : 'Upload'}
          </button>
        </div>
      </div>
    </div>
  )
}
