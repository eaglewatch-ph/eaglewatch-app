'use client'
import { useEffect, useId, useMemo, useRef, useState } from 'react'
import { createClient } from '@/lib/supabase/client'
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription, DialogFooter, DialogTrigger } from '@/components/ui/dialog'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Textarea } from '@/components/ui/textarea'
import { PhtDate } from '@/components/datetime/PhtDate'
import { upsertDocumentRecord } from '@/lib/employees/documents'
import { expiryFromIssue, RESIGNATION_LETTER_DOC_KEY, SECURITY_LICENSE_DOC_KEY } from '@/lib/employees/documents-pure'
import { isNextRedirect } from '@/lib/offline/queue-handlers'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'
import { actionFailureText, failedText, maybeDoneText } from '@/lib/ui/failure-text'
import { isSignedOutRejection } from '@/lib/auth/signed-out'
import { UNSAVED_EDITS_TOAST_TEXT, noteServerReached, useSafeRefresh } from '@/lib/ui/safe-refresh'
import {
  DOCUMENT_FILE_ACCEPT,
  buildDocumentObjectKey,
  isCompressibleScan,
  validateDocumentFile,
} from '@/lib/employees/document-file'
import {
  compressImage,
  imageMaxDimension,
  DOCUMENT_SCAN_COMPRESSION,
  SCAN_LOW_RES_MAX_DIM,
} from '@/lib/compress-image'
import type { DocumentType } from '@/lib/employees/document-types'
import type { DocumentRecord } from '@/lib/employees/documents'

const BUCKET = 'employee-documents'
// Shown instead of the server's stale text when the list could not be re-read: the document changed, and this form cannot be saved again as it is.
const STALE_NOT_REFRESHED_TEXT = "This document changed since you opened it. Close this form and reopen the document once the connection is back."

type LicenseExpiryProp = { known: true; value: string | null } | { known: false }
// The licence version token (employees.license_generation) the editor sees; same shape idea as the expiry. value null = no licence.
type LicenseGenerationProp = { known: true; value: string | null } | { known: false }

export function DocumentRecordDialog(props: {
  employeeId: string
  documentTypes: DocumentType[]
  record?: DocumentRecord
  // Add form only: the document type the form opens on (the 201 Files checklist's "Upload" on a type with no record yet).
  initialTypeId?: string
  // The employee's licence expiry on file (employees.license_expiry_date), when the mount has it. Shown in the
  // Security License hint and sent as the compare-and-swap baseline of the licence sync. `known: false` = the mount
  // doesn't have it: the hint makes no "on file" claim and the action reads the licence once itself.
  licenseExpiry?: LicenseExpiryProp
  // The licence version token on file when the dialog opens (REQUIRED, so a mount that forgets it fails tsc). Frozen in the baseline at
  // open, like `licenseExpiry`. A Security License save that writes a file sends it so the writer can refuse a licence that moved
  // meanwhile (doc201_license_changed) and prove the scan against the licence the editor saw. `known: false` = the mount does not
  // have it (yet, or the read failed): nothing is sent and the save behaves as it always did.
  licenseGeneration: LicenseGenerationProp
  // Optional when the dialog is controlled (open/onOpenChange supplied).
  trigger?: React.ReactNode
  onSaved?: () => void
  // Controlled-open support. When `open` is provided, the parent owns the
  // open state (used by the Add-document flow to open immediately after an
  // employee is picked — no second click). Omit both for trigger-driven use.
  open?: boolean
  onOpenChange?: (open: boolean) => void
}) {
  const safeRefresh = useSafeRefresh()
  // A rejected save leaves the dialog open with the typed form, so the recovery refresh is owed to the CLOSE (fresh props must not wipe it).
  // `skipIf` is read live when the probe settles; the owed flag clears only when a refresh actually ran.
  const openRef = useRef(false)
  const owedRef = useRef(false)
  const supabase = useMemo(() => createClient(), [])
  const [internalOpen, setInternalOpen] = useState(false)
  const isControlled = props.open !== undefined
  const open = isControlled ? props.open! : internalOpen
  const setOpen = (o: boolean) => {
    if (!isControlled) setInternalOpen(o)
    props.onOpenChange?.(o)
  }
  const [saving, setSaving] = useState(false)
  // Compression runs on pick, not on submit, so it needs its own flag — the
  // dialog must be inert while a 6 MB phone photo is being re-encoded.
  const [preparing, setPreparing] = useState(false)
  const busy = saving || preparing
  const [lowRes, setLowRes] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [typeId, setTypeId] = useState(props.record?.document_type_id ?? props.initialTypeId ?? '')
  const [issue, setIssue] = useState(props.record?.issue_date ?? '')
  const [expiry, setExpiry] = useState(props.record?.expiry_date ?? '')
  const [number, setNumber] = useState(props.record?.document_number ?? '')
  const [remarks, setRemarks] = useState(props.record?.remarks ?? '')
  const [file, setFile] = useState<File | null>(null)
  // The compare-and-swap baselines, frozen when the dialog opens (with the form fields they belong to) and used for every
  // submit until it closes. Reading them from live props instead would let a refresh after an uncertain failure
  // (dialog still open) pair the stale form with the refreshed dates, so the action would take the old value for an edit.
  // `issue` is the issue date the form was opened with (null for an Add form): the writer records an issue date on the history
  // event only when the user typed or changed it in THIS form, never by comparing with whatever the database holds now.
  // `generation` is the record's version token as loaded (null = the mount did not supply one: no version check).
  const [baseline, setBaseline] = useState<{ expiry: string | null; issue: string | null; generation: string | null; license: LicenseExpiryProp | undefined; licenseGeneration: LicenseGenerationProp; letterLive: boolean | undefined }>(
    () => ({ expiry: props.record?.expiry_date ?? null, issue: props.record?.issue_date ?? null, generation: props.record?.generation ?? null, license: props.licenseExpiry, licenseGeneration: props.licenseGeneration, letterLive: props.record?.letter_live }),
  )

  const isEditing = !!props.record
  const typeHintId = useId()
  const licenseHintId = useId()
  // The type can change while editing, except: a record awaiting a renewal review keeps its type (the pending
  // submission is keyed by it), and Security License records neither change type nor can another record become one
  // (their expiry lives on the employee row). A resignation letter keeps its type too, and no other record can become one (its scan lives
  // in the letter-only folder and its filing belongs to the letter). The server enforces all three; this just does not offer what it would refuse.
  const recordTypeKey = props.documentTypes.find((t) => t.id === props.record?.document_type_id)?.key
  const isLicenseRecord = recordTypeKey === SECURITY_LICENSE_DOC_KEY
  const isLetterRecord = recordTypeKey === RESIGNATION_LETTER_DOC_KEY
  const typeLockHint = !isEditing
    ? null
    : props.record?.pending_renewal_id
      ? 'Type is locked while a renewal awaits review.'
      : isLicenseRecord
        ? "Security License records can't change type here."
        : isLetterRecord
          ? "A resignation letter can't change type here."
          : null
  const activeTypes = useMemo(
    () => props.documentTypes.filter((t) => {
      if (!(t.is_active || t.id === props.record?.document_type_id)) return false
      if (props.record && !isLicenseRecord && t.key === SECURITY_LICENSE_DOC_KEY) return false
      return !(props.record && !isLetterRecord && t.key === RESIGNATION_LETTER_DOC_KEY)
    }),
    [props.documentTypes, props.record, isLicenseRecord, isLetterRecord],
  )
  const selectedType = props.documentTypes.find((t) => t.id === typeId)
  const showLicenseHint = selectedType?.key === SECURITY_LICENSE_DOC_KEY
  const isLetter = selectedType?.key === RESIGNATION_LETTER_DOC_KEY
  const licenseExpiry = baseline.license

  // This dialog instance persists across opens (Radix unmounts only the content,
  // not this component), so re-sync every field from props each time it opens —
  // otherwise a stale `file`/value from a prior session leaks into the next record.
  useEffect(() => {
    if (!open) return
    setTypeId(props.record?.document_type_id ?? props.initialTypeId ?? '')
    setIssue(props.record?.issue_date ?? '')
    setExpiry(props.record?.expiry_date ?? '')
    setNumber(props.record?.document_number ?? '')
    setRemarks(props.record?.remarks ?? '')
    setFile(null)
    setLowRes(false)
    setError(null)
    setBaseline({ expiry: props.record?.expiry_date ?? null, issue: props.record?.issue_date ?? null, generation: props.record?.generation ?? null, license: props.licenseExpiry, licenseGeneration: props.licenseGeneration, letterLive: props.record?.letter_live })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open])

  /**
   * Compress + pre-flight on pick, mirroring RenewalSubmitDialog. A raw phone
   * photo runs 4–8 MB; uploading that from a detachment on one bar of signal is
   * the difference between a two-second save and a two-minute stall (or a
   * timeout). PDFs pass through `compressImage` untouched.
   */
  async function onPick(picked: File | null) {
    setError(null)
    setLowRes(false)
    if (!picked) { setFile(null); return }
    let f = picked
    if (isCompressibleScan(picked)) {
      setPreparing(true)
      try {
        f = await compressImage(picked, DOCUMENT_SCAN_COMPRESSION)
      } catch {
        // Local processing failure — a fixed, specific sentence, never the thrown text.
        // signed-out-ok: client-side image compression, no server action is called in this try
        setError('Could not process this photo. Try retaking it as JPEG.')
        setFile(null); setPreparing(false)
        return
      }
      // Warn (don't block) on a scan too small to read — an unreadable file
      // only surfaces as a rejection days later.
      const maxDim = await imageMaxDimension(f)
      setPreparing(false)
      if (maxDim !== null && maxDim <= SCAN_LOW_RES_MAX_DIM) setLowRes(true)
    }
    const valid = validateDocumentFile({ type: f.type, size: f.size })
    if (!valid.ok) { setError(valid.error); setFile(null); setLowRes(false); return }
    setFile(f)
  }

  function onIssueChange(v: string) {
    setIssue(v)
    if (v && !expiry && selectedType) {
      const e = expiryFromIssue(v, selectedType.default_validity_months)
      if (e) setExpiry(e)
    }
  }

  async function onSubmit(e: React.FormEvent) {
    e.preventDefault()
    if (busy) return
    // a resignation letter is nothing without its last working day (the database refuses too)
    if (isLetter && !expiry) { setError('Enter the last working day.'); return }
    // A stored letter whose liveness the list could not read has no baseline for the stale-edit check: never save blind (an exit + rehire
    // since opening would otherwise mint a new filing from a remarks edit).
    if (props.record && props.documentTypes.find((t) => t.id === props.record?.document_type_id)?.key === RESIGNATION_LETTER_DOC_KEY && baseline.letterLive === undefined) {
      setError('Could not check this letter against the guard\'s employment — close and reload, then try again.'); return
    }
    setSaving(true); setError(null)
    let filePath: string | undefined
    // True once the save action has been ISSUED: from then on a rejection may have COMMITTED the row that points at the
    // uploaded object.
    let saveIssued = false
    try {
      let fileName: string | undefined
      let fileSize: number | undefined
      let mimeType: string | undefined
      if (file) {
        const key = buildDocumentObjectKey(props.employeeId, typeId, file.name)
        const { error: upErr } = await supabase.storage.from(BUCKET).upload(key, file, { contentType: file.type || undefined, upsert: false })
        if (upErr) { setError(failedText('Upload')); setSaving(false); return }
        filePath = key; fileName = file.name; fileSize = file.size; mimeType = file.type
      }
      saveIssued = true
      const res = await upsertDocumentRecord({
        id: props.record?.id,
        employeeId: props.employeeId,
        documentTypeId: typeId,
        documentNumber: number.trim() || null,
        issueDate: issue || null,
        expiryDate: expiry || null,
        filePath, fileName, fileSize, mimeType,
        remarks: remarks.trim() || null,
        // What the dialog opened with (never the ''-defaulted form state): the action keeps a newer stored date when
        // the expiry was not edited here, and refuses an expiry edit made on a stale dialog.
        ...(props.record ? { originalExpiry: baseline.expiry } : {}),
        // The version the dialog opened with (frozen like the baselines): the write is compare-and-swap on it, and the scan it carries
        // is stamped as being for the version the writer leaves behind.
        ...(props.record ? { expectedGeneration: baseline.generation } : {}),
        // A resignation letter: the liveness the dialog opened with (frozen); a letter that died or was revived since misses the save.
        ...(baseline.letterLive !== undefined ? { expectedLetterLive: baseline.letterLive } : {}),
        // The issue date the form opened with (null = an Add form or a record without one), frozen like the expiry baseline.
        originalIssueDate: baseline.issue,
        // The licence on file as shown in the hint: the baseline of the licence sync's compare-and-swap.
        ...(licenseExpiry?.known ? { expectedLicenseExpiry: licenseExpiry.value } : {}),
        // The licence version the dialog opened with (frozen): the action forwards it only for a Security License save that writes a file.
        ...(baseline.licenseGeneration.known ? { seenLicenseGeneration: baseline.licenseGeneration.value } : {}),
      })
      // The server answered (ok or a returned error): drop a stale connection-lost toast. An ok refreshes below; a returned error revalidated nothing.
      const refreshOwed = noteServerReached()
      if (!res.ok) {
        if (res.uncertain) {
          // The row MAY have been written and may point at this object: keep the scan (an orphan object is recoverable,
          // a dangling record is not) and repaint once so the list shows whichever way it went.
          owedRef.current = false
          setError(res.error)
          await safeRefresh({ message: UNSAVED_EDITS_TOAST_TEXT }) // the typed form stays on screen; awaited so the dialog stays locked until it is decided
          setSaving(false); return
        }
        // Definite refusal: nothing was written, so the object we just uploaded is an orphan — roll it back.
        if (filePath) await supabase.storage.from(BUCKET).remove([filePath]).catch(() => {})
        // Stale (the document changed since this dialog opened): the server's message says "refreshed" — repaint the list once, and only claim it when it happened.
        if (res.stale) {
          owedRef.current = false
          // Saving this form again can only come back stale (the baseline is frozen until the dialog closes), so no "save again" advice: neutral toast.
          const result = await safeRefresh() // awaited: the form stays locked until the refreshed list is decided
          setError(result === 'refreshed' ? res.error : STALE_NOT_REFRESHED_TEXT)
          setSaving(false); return
        }
        if (refreshOwed) owedRef.current = true // owed to the close
        setError(res.error); setSaving(false); return
      }
      owedRef.current = false
      // The action revalidates nothing: refresh first (awaited, so the dialog stays locked until the refreshed list is decided), then close.
      await safeRefresh()
      setOpen(false); setSaving(false)
      props.onSaved?.()
    } catch (err) {
      if (isNextRedirect(err)) { setSaving(false); return } // navigating away — no failure text, nothing deleted
      if (!saveIssued) {
        // The upload itself threw before any save was issued: no record exists, so nothing here points at a scan.
        // (`filePath` is only set after the upload resolves, so there is no known object to remove.)
        setError(actionFailureText(err, failedText('Upload'))); setSaving(false); return
      }
      addBreadcrumbLazy('action.rejected', 'documents:save-record')
      // The save call REJECTED (network drop, deploy, timeout): the row may be committed and may point at the uploaded
      // object, so the object is NOT deleted. Repaint once so the list shows the truth.
      setError(actionFailureText(err, maybeDoneText('Save', 'saved'))); setSaving(false)
      if (!isSignedOutRejection(err)) owedRef.current = true // the row may be committed: repaint when the dialog closes (a signed-out rejection wrote nothing, and the repaint would redirect to /login)
    }
  }

  useEffect(() => {
    openRef.current = open
    if (open || !owedRef.current) return
    void safeRefresh({ skipIf: () => openRef.current, onRefreshed: () => { owedRef.current = false } })
  }, [open, safeRefresh])
  // The host may unmount this dialog while a refresh is still owed (a literal `open`, a parent that stops rendering it). This cleanup runs after
  // useSafeRefresh's own (declared earlier), so the call lands on the unmounted instance and is handed to the settler instead of being lost.
  useEffect(() => () => { if (owedRef.current) void safeRefresh() }, [safeRefresh])

  return (
    <Dialog open={open} onOpenChange={(o) => { if (!busy) setOpen(o) }}>
      {props.trigger && <DialogTrigger asChild>{props.trigger}</DialogTrigger>}
      <DialogContent
        className="max-h-[88dvh] overflow-y-auto overscroll-contain sm:max-w-lg"
        onInteractOutside={(e) => { if (busy) e.preventDefault() }}
        onEscapeKeyDown={(e) => { if (busy) e.preventDefault() }}
      >
        <DialogHeader>
          <DialogTitle>{props.record ? 'Edit document' : 'Add document'}</DialogTitle>
          <DialogDescription>Record an employee document, its dates, and an optional scanned file.</DialogDescription>
        </DialogHeader>
        <form onSubmit={onSubmit} className="grid gap-3">
          <div className="grid gap-1.5">
            <Label htmlFor="doc-type" className="text-xs">
              Document type <span className="text-rose-600" aria-hidden="true">*</span>
            </Label>
            <select
              id="doc-type"
              value={typeId}
              onChange={(e) => setTypeId(e.target.value)}
              disabled={busy || !!typeLockHint}
              required
              aria-required="true"
              aria-describedby={typeLockHint ? typeHintId : undefined}
              className="flex h-9 w-full rounded-md border border-input bg-transparent px-3 py-1 text-base md:text-sm shadow-sm transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50"
            >
              <option value="" disabled>Select a document type…</option>
              {activeTypes.map((t) => (
                <option key={t.id} value={t.id}>{t.label}</option>
              ))}
            </select>
            {typeLockHint && <p id={typeHintId} className="text-xs text-gray-500">{typeLockHint}</p>}
          </div>

          <div className="grid gap-1.5">
            <Label htmlFor="doc-number" className="text-xs">Document number</Label>
            <Input
              id="doc-number"
              value={number}
              onChange={(e) => setNumber(e.target.value)}
              disabled={busy}
            />
          </div>

          <div className="grid gap-3 sm:grid-cols-2">
            <div className="grid gap-1.5">
              <Label htmlFor="doc-issue" className="text-xs">{isLetter ? 'Date filed' : 'Issue date'}</Label>
              <Input
                id="doc-issue"
                type="date"
                value={issue}
                onChange={(e) => onIssueChange(e.target.value)}
                disabled={busy}
              />
            </div>
            <div className="grid gap-1.5">
              <Label htmlFor="doc-expiry" className="text-xs">{isLetter ? 'Last working day' : 'Expiry date'}</Label>
              <Input
                id="doc-expiry"
                type="date"
                value={expiry}
                onChange={(e) => setExpiry(e.target.value)}
                disabled={busy}
                required={isLetter}
                aria-describedby={showLicenseHint ? licenseHintId : undefined}
              />
            </div>
          </div>
          {isLetter && props.record?.letter_live === false && (
            <p className="text-xs text-amber-700">From a previous employment — enter the new last working day.</p>
          )}
          {showLicenseHint && (
            <p id={licenseHintId} className="text-xs text-gray-500">
              Saving a new expiry date here also updates the licence expiry used by the expiry lists
              {licenseExpiry?.known ? (
                <>
                  {' '}(on file: {licenseExpiry.value ? <PhtDate ymd={licenseExpiry.value} /> : 'none'}).
                </>
              ) : (
                '.'
              )}{' '}
              Clearing the date leaves the licence as is.
            </p>
          )}

          <div className="grid gap-1.5">
            <Label htmlFor="doc-remarks" className="text-xs">Remarks</Label>
            <Textarea
              id="doc-remarks"
              value={remarks}
              onChange={(e) => setRemarks(e.target.value)}
              rows={3}
              disabled={busy}
            />
          </div>

          <div className="grid gap-1.5">
            <Label htmlFor="doc-file" className="text-xs">File <span className="text-muted-foreground">(optional)</span></Label>
            <Input
              id="doc-file"
              type="file"
              accept={DOCUMENT_FILE_ACCEPT}
              onChange={(e) => { void onPick(e.target.files?.[0] ?? null) }}
              disabled={busy}
            />
            {preparing ? (
              <p className="text-xs text-gray-500" role="status" aria-live="polite">Preparing photo…</p>
            ) : file ? (
              <p className="text-xs text-gray-500">
                {file.name} <span className="text-gray-400">({(file.size / 1024 / 1024).toFixed(2)} MB)</span>
              </p>
            ) : null}
            {lowRes && (
              <p
                role="status"
                aria-live="polite"
                className="rounded-md border border-amber-300 bg-amber-50 px-2.5 py-2 text-xs text-amber-900"
              >
                This scan is low resolution ({SCAN_LOW_RES_MAX_DIM}px or smaller) — the document number and
                dates may not be readable. You can still save it, but a sharper photo taken closer to the
                document is worth a retry.
              </p>
            )}
          </div>

          {error && <p role="alert" className="text-xs text-rose-600">{error}</p>}

          <DialogFooter>
            <Button type="button" variant="ghost" onClick={() => { if (!busy) setOpen(false) }} disabled={busy}>Cancel</Button>
            <Button type="submit" disabled={busy}>
              {preparing ? 'Preparing photo…' : saving ? 'Saving…' : 'Save'}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}
