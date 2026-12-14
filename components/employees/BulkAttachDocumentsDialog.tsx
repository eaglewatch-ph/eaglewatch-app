'use client'

// Bulk "attach scans" for one employee's 201 file.
//
// The workflow this replaces: an HR admin holding a folder of ten scans opens
// Add/Edit document ten times, each time re-picking the type and re-typing
// nothing else. Here they drop the whole folder once, the filename pre-selects
// the document type, and every file compresses + uploads browser-direct with
// three in flight at a time.
//
// Two invariants worth stating up front, because getting either wrong loses
// data quietly across dozens of records at once:
//   1. A file landing on an EXISTING record goes through `attachDocumentFile`,
//      which writes ONLY the four file columns. `upsertDocumentRecord` would
//      overwrite issue/expiry/number/remarks with this dialog's blanks.
//   2. Two rows may never target the same document type — the second would
//      silently replace the first's scan. Blocked before upload, not after.
//   3. Every file-writing row is compare-and-swap on the document version it was shown (the record's `generation`, for the
//      Security License the licence's token): a document that changed since the dialog loaded refuses THAT row as stale (message
//      on the row, the uploaded object removed, the records refreshed) and the other rows carry on.

import { useEffect, useMemo, useRef, useState } from 'react'
import { createClient } from '@/lib/supabase/client'
import {
  Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription, DialogFooter, DialogTrigger,
} from '@/components/ui/dialog'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { attachDocumentFile, uploadLicenseScan, upsertDocumentRecord, type DocumentRecord } from '@/lib/employees/documents'
import { RESIGNATION_LETTER_DOC_KEY, SECURITY_LICENSE_DOC_KEY } from '@/lib/employees/documents-pure'
import {
  DOCUMENT_FILE_ACCEPT,
  buildDocumentObjectKey,
  guessDocumentTypeKey,
  isCompressibleScan,
  validateDocumentFile,
} from '@/lib/employees/document-file'
import {
  compressImage, imageMaxDimension, DOCUMENT_SCAN_COMPRESSION, SCAN_LOW_RES_MAX_DIM,
} from '@/lib/compress-image'
import type { DocumentType } from '@/lib/employees/document-types'
import { isNextRedirect } from '@/lib/offline/queue-handlers'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'
import { actionFailureText, failedText, maybeDoneText } from '@/lib/ui/failure-text'
import { isSignedOutRejection } from '@/lib/auth/signed-out'
import { noteServerReached, useSafeRefresh } from '@/lib/ui/safe-refresh'

const BUCKET = 'employee-documents'
// Three at a time: enough to hide per-request latency on a good line, few
// enough that a detachment on mobile data isn't starving every upload at once.
const UPLOAD_CONCURRENCY = 3

type RowStatus = 'preparing' | 'ready' | 'uploading' | 'saving' | 'done' | 'error'

type Row = {
  key: string
  file: File
  displayName: string
  typeId: string
  expiry: string
  lowRes: boolean
  /** The filing the user was shown when the row was queued (or its type chosen). Pinned there, never re-read from a refresh. */
  filingId?: string | null
  /** The document version (generation) shown with that filing; pinned with it, so a changed record (a corrected letter last day under the same filing, any other edit) still reads stale. */
  generation?: string | null
  /** The record the row was queued against (null = the type had none). A record that appeared or changed identity since reads stale: a null generation alone would take the unchecked write. */
  recordId?: string | null
  /** The licence (expiry on file + version token) shown when a Security License row was queued; pinned like the document version. */
  license?: { expiry: string | null; generation: string | null } | null
  status: RowStatus
  error: string | null
}

async function runPool<T>(items: T[], size: number, fn: (item: T) => Promise<void>): Promise<void> {
  let next = 0
  const workers = Array.from({ length: Math.min(size, items.length) }, async () => {
    while (next < items.length) {
      const item = items[next++]
      await fn(item)
    }
  })
  await Promise.all(workers)
}

export function BulkAttachDocumentsDialog(props: {
  employeeId: string
  documentTypes: DocumentType[]
  /** The employee's EXISTING records — decides attach-vs-create per row. Each carries the `generation` the CAS is keyed on. */
  records: DocumentRecord[]
  /**
   * The licence the Security License row's scan is FOR (expiry on file + version token), as the mount loaded it. Absent = the mount
   * does not know it: a Security License row then goes through the plain record path (its scan reads "old" for the licence, never a
   * false tick).
   */
  license?: { expiry: string | null; generation: string | null }
  /** Optional when the dialog is controlled (open/onOpenChange supplied). */
  trigger?: React.ReactNode
  onSaved?: () => void
  // Controlled-open support, same shape as DocumentRecordDialog: the Expiring
  // Files queue loads the guard's records first, then opens the dialog, so the
  // parent owns the open state there. Omit both for trigger-driven use.
  open?: boolean
  onOpenChange?: (open: boolean) => void
}) {
  const safeRefresh = useSafeRefresh()
  // True when a row's save call REJECTED during the current batch: the pool swallows per-row rejections, so the batch repaint must know (the row may
  // have committed although no answer came back).
  const rejectedRef = useRef(false)
  // True once any row of the current batch got an answer from the server (a result or a returned error). A batch where every row failed before the
  // save (storage uploads) never reached it: nothing changed server-side, so there is nothing to repaint.
  const reachedRef = useRef(false)
  // True when a row's save was rejected as signed out in the current batch: the batch repaint is a page GET with no session, which the middleware
  // redirects to /login (the dialog and the failed rows would be lost), so it is skipped.
  const signedOutRef = useRef(false)
  const supabase = useMemo(() => createClient(), [])
  const fileRef = useRef<HTMLInputElement>(null)
  const [internalOpen, setInternalOpen] = useState(false)
  const isControlled = props.open !== undefined
  const open = isControlled ? props.open! : internalOpen
  const setOpen = (o: boolean) => {
    if (!isControlled) setInternalOpen(o)
    props.onOpenChange?.(o)
  }
  const [rows, setRows] = useState<Row[]>([])
  const [running, setRunning] = useState(false)
  const [dragging, setDragging] = useState(false)
  const [formError, setFormError] = useState<string | null>(null)

  const activeTypes = useMemo(
    () => props.documentTypes.filter((t) => t.is_active),
    [props.documentTypes],
  )
  const typeById = useMemo(() => new Map(activeTypes.map((t) => [t.id, t])), [activeTypes])
  const idByKey = useMemo(() => new Map(activeTypes.map((t) => [t.key, t.id])), [activeTypes])
  /** Existing record per document type — decides attach-vs-create per row. */
  const recordByTypeId = useMemo(() => {
    const m = new Map<string, DocumentRecord>()
    for (const r of props.records) m.set(r.document_type_id, r)
    return m
  }, [props.records])
  // The versions the user was SHOWN, frozen when the dialog opens (never re-read mid-batch from props: a record that moved while
  // files were being picked must refuse that row). Re-frozen after a batch settles and the page refresh delivers new props — the
  // "refreshed" half of a stale row's message.
  const licenseExpiry = props.license?.expiry
  const licenseGeneration = props.license?.generation
  const [shown, setShown] = useState<{ generations: Map<string, string | null>; filings: Map<string, string | null>; license: { expiry: string | null; generation: string | null } | null }>(
    () => ({ generations: new Map(), filings: new Map(), license: null }),
  )
  useEffect(() => {
    if (running) return
    setShown({
      generations: new Map(props.records.map((r) => [r.id, r.generation ?? null])),
      filings: new Map(props.records.map((r) => [r.id, r.filing_id ?? null])),
      license: licenseExpiry === undefined ? null : { expiry: licenseExpiry, generation: licenseGeneration ?? null },
    })
    // Frozen on open / when the records are refreshed after a batch; `running` gates it, and its end re-freezes what arrived meanwhile.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, running, props.records, licenseExpiry, licenseGeneration])

  // The filing and document version a row is queued for, read once from what the user was shown (no record yet = null). Every row pins, not only
  // letters: a Retry after a refresh (another admin changed the record) must send the version the user chose, so the server refuses it as stale.
  const pinFiling = (typeId: string): Pick<Row, 'filingId' | 'generation' | 'recordId' | 'license'> => {
    const live = recordByTypeId.get(typeId)
    // A record the user was not SHOWN yet (it arrived in props while a batch ran) has no version to pin: its row reads stale
    // (an id no record has), never a null generation, which the server takes as "no check".
    const rec = live && shown.generations.has(live.id) ? live : undefined
    return { filingId: rec ? (shown.filings.get(rec.id) ?? null) : null, generation: rec ? (shown.generations.get(rec.id) ?? null) : null, recordId: live ? (rec ? rec.id : '') : null, license: shown.license }
  }

  const patch = (key: string, p: Partial<Row>) =>
    setRows((rs) => rs.map((r) => (r.key === key ? { ...r, ...p } : r)))

  function reset() { setRows([]); setFormError(null); setRunning(false) }

  // ------------------------------------------------------------- pick + prep
  async function addFiles(picked: FileList | File[] | null) {
    if (!picked) return
    const list = Array.from(picked)
    if (list.length === 0) return
    setFormError(null)

    const fresh: Row[] = list.map((f, i) => {
      const guessKey = guessDocumentTypeKey(f.name)
      const guessedTypeId = (guessKey && idByKey.get(guessKey)) || ''
      return {
        key: `${Date.now()}-${i}-${f.name}`,
        file: f,
        displayName: f.name,
        typeId: guessedTypeId,
        expiry: '',
        lowRes: false,
        ...(guessedTypeId ? pinFiling(guessedTypeId) : {}),
        status: 'preparing',
        error: null,
      }
    })
    setRows((rs) => [...rs, ...fresh])

    // Sequential, not parallel: compression is main-thread canvas work, so
    // running ten at once just makes the whole dialog janky for the same
    // total time. Each row flips to "ready" as it lands.
    for (const row of fresh) {
      let f = row.file
      if (isCompressibleScan(f)) {
        try {
          f = await compressImage(f, DOCUMENT_SCAN_COMPRESSION)
        } catch {
          // Local processing failure — a fixed, specific sentence, never the thrown text.
          patch(row.key, { status: 'error', error: 'Could not process this photo. Try retaking it as JPEG.' })
          continue
        }
      }
      const valid = validateDocumentFile({ type: f.type, size: f.size })
      if (!valid.ok) { patch(row.key, { status: 'error', error: valid.error }); continue }
      const maxDim = await imageMaxDimension(f)
      patch(row.key, {
        file: f,
        status: 'ready',
        lowRes: maxDim !== null && maxDim <= SCAN_LOW_RES_MAX_DIM,
      })
    }
  }

  // ----------------------------------------------------------------- uploads
  async function uploadRow(row: Row) {
    const typeId = row.typeId
    patch(row.key, { status: 'uploading', error: null })
    // A fresh UUID per upload, upsert:false below: an object is never overwritten (scan history points at old objects).
    const key = buildDocumentObjectKey(props.employeeId, typeId, row.file.name)
    const existing = recordByTypeId.get(typeId)
    // A row sends the filing and generation pinned when it was queued; a refresh since must not move them (the server then answers stale).
    const expectedGeneration = row.generation !== undefined ? row.generation : existing ? (shown.generations.get(existing.id) ?? null) : null
    const expectedFilingId = row.filingId !== undefined ? row.filingId : existing ? (shown.filings.get(existing.id) ?? null) : null
    // The record the row was queued against must still be the one on the page: a record created (or replaced) since would take an
    // unchecked write (a null generation is "no check"), so the row reads stale like any other changed version.
    if (row.recordId !== undefined && row.recordId !== (existing?.id ?? null)) {
      patch(row.key, { status: 'error', error: `This document changed since you opened it — refreshed. Remove this row and choose the file again.` })
      return
    }
    const license = row.license !== undefined ? row.license : shown.license
    // A resignation letter is nothing without its last working day: refuse before the upload (the database refuses too).
    if (typeById.get(typeId)?.key === RESIGNATION_LETTER_DOC_KEY && !existing && !row.expiry) {
      patch(row.key, { status: 'error', error: 'Enter the last working day.' })
      return
    }
    // The stored letter is from a previous employment (not live): a file-only attach would put the new scan under the old date with no new
    // filing. The record's Edit dialog files it (same hint as DocumentRecordDialog).
    if (typeById.get(typeId)?.key === RESIGNATION_LETTER_DOC_KEY && existing?.letter_live === false) {
      patch(row.key, { status: 'error', error: "This letter is from a previous employment — open the record's Edit dialog and enter the new last working day." })
      return
    }
    // Liveness unknown (the read failed): refuse rather than attach blind; the write below also carries the liveness seen.
    if (typeById.get(typeId)?.key === RESIGNATION_LETTER_DOC_KEY && existing && existing.letter_live !== true) {
      patch(row.key, { status: 'error', error: "Couldn't check this letter against the guard's employment — close and reload, then try again." })
      return
    }
    const viaLicense = typeById.get(typeId)?.key === SECURITY_LICENSE_DOC_KEY && license !== null
    // True once the save action has been ISSUED: from then on a rejection may have COMMITTED the row that points at the
    // uploaded object.
    let saveIssued = false
    try {
      const { error: upErr } = await supabase.storage.from(BUCKET)
        .upload(key, row.file, { contentType: row.file.type || undefined, upsert: false })
      if (upErr) {
        patch(row.key, { status: 'error', error: failedText('Upload') })
        return
      }
      patch(row.key, { status: 'saving' })
      saveIssued = true
      const res = viaLicense
        ? await uploadLicenseScan({
            employeeId: props.employeeId,
            filePath: key,
            fileName: row.file.name,
            fileSize: row.file.size,
            mimeType: row.file.type,
            expectedLicenseGeneration: license!.generation,
            expectedLicenseExpiry: license!.expiry,
            ...(row.expiry ? { expiryDate: row.expiry } : {}),
          })
        : existing
        ? await attachDocumentFile({
            id: existing.id,
            employeeId: props.employeeId,
            filePath: key,
            fileName: row.file.name,
            fileSize: row.file.size,
            mimeType: row.file.type,
            expectedGeneration,
            expectedFilingId,
          })
        : await upsertDocumentRecord({
            employeeId: props.employeeId,
            documentTypeId: typeId,
            documentNumber: null,
            issueDate: null,
            expiryDate: row.expiry || null,
            filePath: key,
            fileName: row.file.name,
            fileSize: row.file.size,
            mimeType: row.file.type,
            remarks: null,
          })
      noteServerReached() // the server answered; runRows repaints once after the batch
      reachedRef.current = true
      if (!res.ok) {
        if (res.uncertain) {
          // The row MAY have been written and may point at this object: keep the scan (an orphan object is
          // recoverable, a dangling record is not). Retry stays available; runRows refreshes once after the batch.
          patch(row.key, { status: 'error', error: res.error })
          return
        }
        // Definite refusal: nothing was written — roll the just-uploaded object back so the row leaves no orphan.
        await supabase.storage.from(BUCKET).remove([key]).catch(() => {})
        // A pinned row can never pass again (Retry re-sends the same version): the user re-adds the file against the refreshed record.
        patch(row.key, { status: 'error', error: res.stale ? `${res.error} Remove this row and choose the file again.` : res.error })
        return
      }
      patch(row.key, { status: 'done', error: null })
    } catch (err) {
      if (isNextRedirect(err)) { patch(row.key, { status: 'ready' }); return } // navigating away — no failure text, nothing deleted
      if (!saveIssued) {
        // The upload itself threw: the object may have landed with only the response lost, but no save has been issued, so
        // no record can point at it — remove it again so it leaves no orphan.
        await supabase.storage.from(BUCKET).remove([key]).catch(() => {})
        patch(row.key, { status: 'error', error: actionFailureText(err, failedText('Upload')) })
        return
      }
      addBreadcrumbLazy('action.rejected', viaLicense ? 'documents:license-scan' : existing ? 'documents:attach-file' : 'documents:save-record')
      // The save call REJECTED: the row may be committed and may point at the uploaded object, so the object is NOT
      // deleted. runRows refreshes once after the whole batch settles (never one per failed row).
      if (isSignedOutRejection(err)) signedOutRef.current = true
      else rejectedRef.current = true
      patch(row.key, { status: 'error', error: actionFailureText(err, existing ? maybeDoneText('Attach', 'attached') : maybeDoneText('Save', 'saved')) })
    }
  }

  async function runRows(targets: Row[]) {
    if (targets.length === 0) return
    setRunning(true)
    rejectedRef.current = false
    reachedRef.current = false
    signedOutRef.current = false
    await runPool(targets, UPLOAD_CONCURRENCY, uploadRow)
    // Repaint (through the probe: a row may have failed AFTER the server last answered, e.g. the connection dropped at a later storage upload, and a
    // bare refresh into a dead connection hard-reloads the page and loses the failed rows) when a row got a server answer or a save call rejected.
    // A batch whose rows all failed before the save (storage uploads) never reached the server and changed nothing: nothing is repainted.
    if (!signedOutRef.current && (rejectedRef.current || reachedRef.current)) await safeRefresh()
    setRunning(false)
    props.onSaved?.()
  }

  function onUploadAll() {
    setFormError(null)
    const pending = rows.filter((r) => r.status === 'ready')
    if (pending.length === 0) return
    if (pending.some((r) => !r.typeId)) {
      setFormError('Pick a document type for every file first.')
      return
    }
    const seen = new Set<string>()
    for (const r of pending) {
      if (seen.has(r.typeId)) {
        setFormError(
          `Two files are assigned to “${typeById.get(r.typeId)?.label ?? 'the same type'}”. ` +
          'A record holds one file, so the second would replace the first — change one, or upload them separately.',
        )
        return
      }
      seen.add(r.typeId)
    }
    void runRows(pending)
  }

  const readyCount = rows.filter((r) => r.status === 'ready').length
  const doneCount = rows.filter((r) => r.status === 'done').length
  const errorCount = rows.filter((r) => r.status === 'error').length
  const preparingCount = rows.filter((r) => r.status === 'preparing').length
  const busy = running || preparingCount > 0

  return (
    <Dialog open={open} onOpenChange={(o) => { if (busy) return; setOpen(o); if (!o) reset() }}>
      {props.trigger && <DialogTrigger asChild>{props.trigger}</DialogTrigger>}
      <DialogContent
        className="max-h-[88dvh] overflow-y-auto overscroll-contain sm:max-w-3xl"
        onInteractOutside={(e) => { if (busy) e.preventDefault() }}
        onEscapeKeyDown={(e) => { if (busy) e.preventDefault() }}
      >
        <DialogHeader>
          <DialogTitle>Attach scans</DialogTitle>
          <DialogDescription>
            Drop a batch of scanned documents. The document type is guessed from each filename — check it
            before uploading. Photos are compressed automatically.
          </DialogDescription>
        </DialogHeader>

        {/* drop zone */}
        <div
          onDragOver={(e) => { e.preventDefault(); if (!busy) setDragging(true) }}
          onDragLeave={() => setDragging(false)}
          onDrop={(e) => {
            e.preventDefault(); setDragging(false)
            if (!busy) void addFiles(e.dataTransfer.files)
          }}
          className={`rounded-lg border-2 border-dashed px-4 py-6 text-center transition-colors ${
            dragging ? 'border-success-fg bg-success-bg' : 'border-input bg-muted/50'
          }`}
        >
          <p className="text-sm text-muted-foreground">Drag files here, or</p>
          <input
            ref={fileRef}
            type="file"
            multiple
            accept={DOCUMENT_FILE_ACCEPT}
            className="hidden"
            onChange={(e) => { void addFiles(e.target.files); e.target.value = '' }}
          />
          <Button
            type="button" variant="outline" size="sm" className="mt-2"
            disabled={busy}
            onClick={() => fileRef.current?.click()}
          >
            Choose files
          </Button>
          <p className="mt-2 text-xs text-muted-foreground">PDF, JPG, PNG, WebP or HEIC — up to 10 MB each after compression.</p>
        </div>

        {rows.length > 0 && (
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead className="bg-muted/50 text-xs text-muted-foreground">
                <tr>
                  <th className="text-left px-2 py-2">File</th>
                  <th className="text-left px-2 py-2">Document type</th>
                  <th className="text-left px-2 py-2">Expiry</th>
                  <th className="text-left px-2 py-2">Status</th>
                  <th className="w-20 px-2 py-2"></th>
                </tr>
              </thead>
              <tbody className="divide-y">
                {rows.map((r) => {
                  const existing = r.typeId ? recordByTypeId.get(r.typeId) : undefined
                  const locked = r.status !== 'ready' && r.status !== 'error'
                  return (
                    <tr key={r.key} className={r.status === 'done' ? 'bg-success-bg/60' : undefined}>
                      <td className="px-2 py-2 align-top">
                        <p className="font-medium text-foreground break-all">{r.displayName}</p>
                        <p className="text-xs text-muted-foreground">{(r.file.size / 1024 / 1024).toFixed(2)} MB</p>
                        {r.lowRes && (
                          <p className="mt-1 text-xs text-warning-fg">
                            Low resolution — may be unreadable.
                          </p>
                        )}
                      </td>
                      <td className="px-2 py-2 align-top">
                        <label className="sr-only" htmlFor={`bulk-type-${r.key}`}>
                          Document type for {r.displayName}
                        </label>
                        <select
                          id={`bulk-type-${r.key}`}
                          value={r.typeId}
                          disabled={locked || running}
                          onChange={(e) => patch(r.key, { typeId: e.target.value, ...(e.target.value ? pinFiling(e.target.value) : { filingId: undefined, generation: undefined, recordId: undefined, license: undefined }) })}
                          className="flex h-9 w-full min-w-[11rem] rounded-md border border-input bg-transparent px-2 py-1 text-base md:text-sm shadow-sm focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50"
                        >
                          <option value="">Select a type…</option>
                          {activeTypes.map((t) => (
                            <option key={t.id} value={t.id}>{t.label}</option>
                          ))}
                        </select>
                        {r.typeId && (
                          <p className="mt-1 text-xs text-muted-foreground">
                            {existing ? 'Updates the existing record' : 'Creates a new record'}
                          </p>
                        )}
                      </td>
                      <td className="px-2 py-2 align-top">
                        {r.typeId && !existing ? (
                          <>
                            <label className="sr-only" htmlFor={`bulk-expiry-${r.key}`}>
                              {typeById.get(r.typeId)?.key === RESIGNATION_LETTER_DOC_KEY ? 'Last working day' : 'Expiry date'} for {r.displayName}
                            </label>
                            <Input
                              id={`bulk-expiry-${r.key}`}
                              type="date"
                              value={r.expiry}
                              disabled={locked || running}
                              onChange={(e) => patch(r.key, { expiry: e.target.value })}
                              className="h-9 w-[10rem]"
                              required={typeById.get(r.typeId)?.key === RESIGNATION_LETTER_DOC_KEY}
                            />
                            {typeById.get(r.typeId)?.key === RESIGNATION_LETTER_DOC_KEY && <p className="mt-1 text-xs text-muted-foreground">Last working day (required)</p>}
                          </>
                        ) : (
                          // Attaching to an existing record never touches its dates.
                          <span className="text-xs text-muted-foreground">—</span>
                        )}
                      </td>
                      <td className="px-2 py-2 align-top">
                        {r.status === 'preparing' && <span className="text-xs text-muted-foreground">Preparing…</span>}
                        {r.status === 'ready' && <span className="text-xs text-muted-foreground">Ready</span>}
                        {r.status === 'uploading' && <span className="text-xs text-blue-700">Uploading…</span>}
                        {r.status === 'saving' && <span className="text-xs text-blue-700">Saving…</span>}
                        {r.status === 'done' && <span className="text-xs font-medium text-success-fg">Attached</span>}
                        {r.status === 'error' && (
                          <span className="text-xs text-danger-fg" role="alert">{r.error}</span>
                        )}
                      </td>
                      <td className="px-2 py-2 align-top text-right whitespace-nowrap">
                        {r.status === 'error' && (
                          <button
                            type="button"
                            disabled={running || !r.typeId}
                            onClick={() => void runRows([{ ...r, status: 'ready' }])}
                            className="rounded-md border px-2 py-1 text-xs text-foreground hover:bg-muted disabled:opacity-50"
                          >
                            Retry
                          </button>
                        )}
                        {(r.status === 'ready' || r.status === 'error') && !running && (
                          <button
                            type="button"
                            onClick={() => setRows((rs) => rs.filter((x) => x.key !== r.key))}
                            className="ml-1.5 rounded-md border px-2 py-1 text-xs text-muted-foreground hover:bg-muted"
                          >
                            Remove
                          </button>
                        )}
                      </td>
                    </tr>
                  )
                })}
              </tbody>
            </table>
          </div>
        )}

        {formError && <p role="alert" className="text-xs text-danger-fg">{formError}</p>}

        <DialogFooter className="items-center gap-2 sm:justify-between">
          <p className="text-xs text-muted-foreground" role="status" aria-live="polite">
            {rows.length === 0
              ? 'No files selected yet.'
              : `${rows.length} file${rows.length === 1 ? '' : 's'} · ${doneCount} attached${
                  errorCount ? ` · ${errorCount} failed` : ''
                }`}
          </p>
          <div className="flex gap-2">
            <Button type="button" variant="ghost" disabled={busy} onClick={() => { setOpen(false); reset() }}>
              {doneCount > 0 && readyCount === 0 ? 'Done' : 'Cancel'}
            </Button>
            <Button type="button" disabled={busy || readyCount === 0} onClick={onUploadAll}>
              {running ? 'Uploading…' : `Upload ${readyCount || ''}`.trim()}
            </Button>
          </div>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
