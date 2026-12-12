'use client'

// Supervisor + guard "Submit renewal" dialog — phone-first: new expiry date,
// scan (photo or PDF), optional document number. Photos are compressed
// client-side (DOCUMENT_SCAN_COMPRESSION profile — raw phone photos run
// 4–8 MB, which stalls or fails outright on one bar of signal) before a
// browser-direct upload to storage under renewals/ (the only prefix
// supervisors/guards may write). Once the server has been asked, the scan is NEVER deleted here
// (a same-path twin request may own it, and a plain error cannot prove it does not): an
// orphan object is harmless (the 48h renewal-scan sweeper removes it), a deleted backing
// scan on a saved renewal is not. Only a thrown storage upload removes its own partial object.
//
// Two explicit pick buttons instead of one input with capture="environment":
// that attribute suppresses the gallery/file picker on many Android browsers,
// stranding anyone who already photographed the document or has a PDF.

import { useEffect, useMemo, useRef, useState } from 'react'
import { createClient } from '@/lib/supabase/client'
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription, DialogFooter } from '@/components/ui/dialog'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { submitDoc201Renewal, loadRenewalAddress } from '@/app/dashboard/supervisors-portal/expiring-files/actions'
import {
  ADDRESS_LOAD_FAILED, hasAnyAddressText, isAddressDoc, sameAddress,
  type RenewalAddressInfo, type RenewalSubmitActionResult, type RenewalSubmitAddress,
} from '@/lib/doc201/renewal-address'
import { DOC201_GRID_SHORT_LABELS, type Doc201GridKey } from '@/lib/doc201/expiry'
import {
  RENEWAL_MAX_YEARS_OUT, renewalDateWarning, renewalIssueDateProblem, type RenewalDateBasis,
} from '@/lib/doc201/renewal'
import { listDocumentTypes } from '@/lib/employees/document-types'
import { expiryFromIssue } from '@/lib/employees/documents-pure'
import { compressImage, imageMaxDimension, DOCUMENT_SCAN_COMPRESSION, SCAN_LOW_RES_MAX_DIM } from '@/lib/compress-image'
import { addDaysPHT, todayPHT } from '@/lib/datetime/pht'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'
import { noteServerReached, useSafeRefresh } from '@/lib/ui/safe-refresh'
import { HardCopyPromiseFields, type HardCopyAudience, type SupervisorChoice } from '@/components/doc201/HardCopyPromiseFields'
import { getHardCopySupervisorOptions } from '@/lib/doc201/promise-actions'
import { promiseDateProblem, type HardCopyChoice } from '@/lib/doc201/promise-dates'
import { actionFailureText } from '@/lib/ui/failure-text'
import { isSignedOutRejection } from '@/lib/auth/signed-out'

const BUCKET = 'employee-documents'
const MAX_FILE_BYTES = 10 * 1024 * 1024
const IMAGE_ACCEPT = 'image/png,image/jpeg,image/webp,image/heic,image/heif'

function sanitize(name: string) {
  return (name.replace(/[^a-zA-Z0-9._-]+/g, '_').replace(/_+/g, '_').replace(/^_+|_+$/g, '') || 'file')
}

export type RenewalTarget = {
  guardId: string
  guardName: string
  docKey: Doc201GridKey
  currentExpiry: string | null
}

export type RenewalSubmitFn = (input: {
  employeeId: string; docKey: Doc201GridKey; proposedExpiry: string
  issueDate: string | null
  documentNumber: string | null; filePath: string; fileName: string
  fileSize: number; mimeType: string
  hardCopy?: HardCopyChoice
  address?: RenewalSubmitAddress
}) => Promise<RenewalSubmitActionResult>

/** Loads the address on file for the dialog (address documents only; null for any other key). */
export type RenewalAddressLoadFn = (employeeId: string, docKey: string) => Promise<{ ok: true; data: RenewalAddressInfo | null } | { error: string }>

/** A surface passes its submit action TOGETHER with its own loader, so one can never be paired with another surface's gate. Default = the supervisor pair. */
export type RenewalActions = { submit: RenewalSubmitFn; loadAddress: RenewalAddressLoadFn }
const SUPERVISOR_ACTIONS: RenewalActions = { submit: submitDoc201Renewal, loadAddress: loadRenewalAddress }

type AddressLoad = { status: 'idle' } | { status: 'loading' } | { status: 'failed' } | { status: 'ready'; info: RenewalAddressInfo }
type ProposedFields = { street: string; barangay: string; city: string; province: string }
const NO_PROPOSAL: ProposedFields = { street: '', barangay: '', city: '', province: '' }

export default function RenewalSubmitDialog({
  target,
  onClose,
  actions = SUPERVISOR_ACTIONS,
  onSubmitted,
  hardCopy,
}: {
  target: RenewalTarget | null
  onClose: () => void
  /** The submit action and the address loader of THIS surface, as one pair. Defaults to the supervisor-portal pair; the guard My Documents
   *  page and the HR profile pass their own. */
  actions?: RenewalActions
  /** Called after a successful submit (dialog already closed) — the guard
   *  page uses it to show a "received" confirmation banner. */
  onSubmitted?: () => void
  /**
   * Opt-in "Hard copy" choice (plan R9-1). `today` is the server's PHT day (never read from the clock here, invariant #5); callers that
   * do not pass it get no hard-copy section. 'supervisor' offers none / guard will pass / original collected; 'guard' offers none / I'll
   * bring the original; 'hr' (the profile's File renewal) offers all three, the collected one naming the supervisor.
   */
  hardCopy?: { audience: HardCopyAudience; today: string }
}) {
  const supabase = useMemo(() => createClient(), [])
  const safeRefresh = useSafeRefresh()
  // A failed submit leaves the dialog open with the typed form, so the recovery refresh is owed to the CLOSE (fresh props must not wipe it).
  // `skipIf` is read live when the probe settles; the owed flag clears only when a refresh actually ran.
  const openRef = useRef(!!target)
  const owedRef = useRef(false)
  useEffect(() => {
    openRef.current = !!target
    if (target || !owedRef.current) return
    void safeRefresh({ skipIf: () => openRef.current, onRefreshed: () => { owedRef.current = false } })
  }, [target, safeRefresh])
  // The host may unmount this dialog while a refresh is still owed (a literal `open`, a parent that stops rendering it). This cleanup runs after
  // useSafeRefresh's own (declared earlier), so the call lands on the unmounted instance and is handed to the settler instead of being lost.
  useEffect(() => () => { if (owedRef.current) void safeRefresh() }, [safeRefresh])
  const cameraRef = useRef<HTMLInputElement>(null)
  const fileRef = useRef<HTMLInputElement>(null)
  const [expiry, setExpiry] = useState('')
  // Which date the paper in the submitter's hand actually shows. Police and
  // NBI clearances print "VALID UNTIL <date>"; a barangay clearance usually
  // prints only "Given this __ day of __" and leaves the expiry to be worked
  // out. Asking which one they are holding beats asking everyone for a date
  // half of them have to calculate — measured, that calculation is where
  // these submissions go wrong.
  const [basis, setBasis] = useState<RenewalDateBasis>('printed_expiry')
  const [issueDate, setIssueDate] = useState('')
  const [validityMonths, setValidityMonths] = useState<number | null>(null)
  const [number, setNumber] = useState('')
  const [file, setFile] = useState<File | null>(null)
  // One state for every long-running stage so the button + status line always
  // say what's actually happening (silent multi-minute "Submitting…" on a slow
  // connection was the #1 reviewed failure mode).
  const [stage, setStage] = useState<null | 'preparing' | 'uploading' | 'submitting'>(null)
  const [error, setError] = useState<string | null>(null)
  const [dateConfirmed, setDateConfirmed] = useState(false)
  const [copyChoice, setCopyChoice] = useState<HardCopyChoice>({ kind: 'none' })
  const [supervisors, setSupervisors] = useState<SupervisorChoice[]>([])
  const hrAudience = hardCopy?.audience === 'hr'
  const guardIdForSups = target?.guardId ?? null
  useEffect(() => {
    if (!hrAudience || !guardIdForSups) return
    let live = true
    setSupervisors([])
    getHardCopySupervisorOptions(guardIdForSups)
      .then((res) => { if (live && 'ok' in res) setSupervisors(res.data.flatMap((o) => (o.userId ? [{ userId: o.userId, label: o.label }] : []))) })
      .catch(() => { /* the picker stays empty; "collected" cannot be submitted without a supervisor */ })
    return () => { live = false }
  }, [hrAudience, guardIdForSups])
  // Non-blocking: a scan this small is usually unreadable, and the guard only
  // learns that when an admin rejects it days later.
  const [lowRes, setLowRes] = useState(false)
  const busy = stage !== null

  // The address check (NBI / barangay / police clearance, LESP licence): the loader returns the address on file and a snapshot of exactly that;
  // the answer is sent with the snapshot the submitter SAW. A failed load blocks submit (never submits blind).
  const needsAddress = !!target && isAddressDoc(target.docKey)
  const [addr, setAddr] = useState<AddressLoad>({ status: 'idle' })
  const [answer, setAnswer] = useState<'same' | 'different' | null>(null)
  const [proposed, setProposed] = useState<ProposedFields>(NO_PROPOSAL)
  const [addrTry, setAddrTry] = useState(0)
  const addrGuardId = target?.guardId ?? null
  const addrDocKey = target?.docKey ?? null
  const loadAddress = actions.loadAddress
  useEffect(() => {
    setAnswer(null); setProposed(NO_PROPOSAL)
    if (!addrGuardId || !addrDocKey || !isAddressDoc(addrDocKey)) { setAddr({ status: 'idle' }); return }
    // (cities: the managed list rides on the load reply and survives an address_changed refresh, whose fresh info carries none)
  // Live flag: a reply for a guard / document the dialog has since moved off is ignored (never shown, never answered against).
    let live = true
    setAddr({ status: 'loading' })
    loadAddress(addrGuardId, addrDocKey)
      .then((res) => {
        if (!live) return
        if ('ok' in res && res.data) setAddr({ status: 'ready', info: res.data })
        else setAddr({ status: 'failed' })
      })
      .catch(() => { if (live) setAddr({ status: 'failed' }) })
    return () => { live = false }
  }, [addrGuardId, addrDocKey, loadAddress, addrTry])
  const addrInfo = addr.status === 'ready' ? addr.info : null
  const [cityOptions, setCityOptions] = useState<string[]>([])
  useEffect(() => { if (addr.status === 'ready' && addr.info.cities) setCityOptions(addr.info.cities) }, [addr])
  // Nothing on file: "Yes" cannot be true (the server refuses it after the whole scan is uploaded), so only a proposal is accepted. A "different"
  // proposal equal to the address on file is no change at all (the server refuses it too).
  const noAddressOnFile = !!addrInfo && !hasAnyAddressText(addrInfo.address)
  const addressIncomplete = needsAddress
    && (addr.status !== 'ready' || answer === null || (answer === 'same' && noAddressOnFile)
      || (answer === 'different' && (!proposed.city.trim() || (!noAddressOnFile && sameAddress(proposed, addrInfo?.address ?? {})))))

  // Soft sanity check on the typed date (lib/doc201/renewal). Every bad
  // submission in the 2026-08-18 audit had tapped the date field's own `min`
  // — a warning plus one deliberate tick kills that class without blocking a
  // genuinely short-dated document.
  // clock-render-ok: `target` starts null in every caller (EmployeeProfile, ExpiringFilesView, MyDocumentsList); the todayPHT() branch only runs once a click sets it, never during SSR/first hydration.
  const dateWarning = useMemo(
    () => (target
      ? renewalDateWarning({ proposedExpiry: expiry, currentExpiry: target.currentExpiry, today: todayPHT() })
      : null),
    [expiry, target],
  )

  // The document type's own validity, read from the catalog rather than
  // hardcoded — it is editable in admin Document Types, and a stale copy here
  // would quietly compute wrong dates. `lesc` is the grid's own key for the
  // security licence; the catalog files it under its real one.
  useEffect(() => {
    if (!target) return
    let live = true
    const catalogKey = target.docKey === 'lesc' ? 'security_license' : target.docKey
    listDocumentTypes()
      .then((types) => {
        if (!live) return
        setValidityMonths(types.find((t) => t.key === catalogKey)?.default_validity_months ?? null)
      })
      .catch(() => { if (live) setValidityMonths(null) })
    return () => { live = false }
  }, [target])

  // In issue-date mode the expiry is derived, so the submitter never does the
  // arithmetic — but it stays an ordinary editable field, because the
  // catalog's validity is a default and some offices print their own
  // ("valid for one (1) year" on a document type we file as six months).
  const computedExpiry = useMemo(
    () => (basis === 'issue_date' ? expiryFromIssue(issueDate, validityMonths) : null),
    [basis, issueDate, validityMonths],
  )
  useEffect(() => {
    if (computedExpiry) { setExpiry(computedExpiry); setDateConfirmed(false) }
  }, [computedExpiry])

  // clock-render-ok: `basis` defaults to 'printed_expiry' (not 'issue_date') and this dialog's `target` starts null in every caller — the todayPHT() branch only runs after a click opens the dialog, never during SSR/first hydration.
  const issueProblem = useMemo(
    () => (basis === 'issue_date'
      ? renewalIssueDateProblem({ issueDate, computedExpiry, today: todayPHT() })
      : null),
    [basis, issueDate, computedExpiry],
  )
  // A document whose own dates say it is already spent cannot be renewed by
  // sending it in — blocking here turns a rejection days later into an answer
  // now. Six of the 27 renewals rejected on 8–10 September 2026 were this.
  const expiredPaper = issueProblem?.kind === 'already_expired'
    || (/^\d{4}-\d{2}-\d{2}$/.test(expiry) && expiry <= todayPHT())

  function reset() {
    setExpiry(''); setNumber(''); setFile(null); setStage(null); setError(null)
    setDateConfirmed(false); setLowRes(false); setCopyChoice({ kind: 'none' })
    setBasis('printed_expiry'); setIssueDate(''); setValidityMonths(null)
    setAnswer(null); setProposed(NO_PROPOSAL)
  }

  async function onPick(picked: File | null) {
    if (!picked) return
    setError(null)
    setLowRes(false)
    let f = picked
    // Compress photos before anything else — PDFs pass through compressImage
    // unchanged. The document profile keeps fine print readable (~2048px).
    if (picked.type.startsWith('image/') || /\.(heic|heif)$/i.test(picked.name)) {
      setStage('preparing')
      try {
        f = await compressImage(picked, DOCUMENT_SCAN_COMPRESSION)
      } catch {
        // Local image processing failed; the thrown text is not for users.
        // signed-out-ok: client-side image compression, no server action is called in this try
        setError('Could not process this photo. Try retaking it as JPEG.')
        setFile(null); setStage(null)
        return
      }
      const maxDim = await imageMaxDimension(f)
      setStage(null)
      if (maxDim !== null && maxDim <= SCAN_LOW_RES_MAX_DIM) setLowRes(true)
    }
    // Instant size feedback — don't wait for a wasted upload attempt. After
    // compression this only fires for oversized PDFs / undecodable images.
    if (f.size > MAX_FILE_BYTES) {
      setError('File is larger than 10 MB. Try a photo instead of a PDF, or a smaller file.')
      setFile(null); setLowRes(false)
      return
    }
    setFile(f)
  }

  async function onSubmit(e: React.FormEvent) {
    e.preventDefault()
    if (!target || !file || busy) return
    if (addressIncomplete) { setError('Please confirm the address.'); return }
    setError(null)
    setStage('uploading')
    const key = `renewals/${target.guardId}/${target.docKey}/${crypto.randomUUID()}-${sanitize(file.name)}`
    // 1. Upload. Nothing references the scan yet, so a failure here has nothing to
    //    protect and never repaints.
    try {
      const { error: upErr } = await supabase.storage.from(BUCKET)
        .upload(key, file, { contentType: file.type || undefined, upsert: false })
      if (upErr) {
        console.error('[doc201] renewal scan upload failed:', upErr)
        setError('Upload failed — check your signal and try again.')
        setStage(null); return
      }
    } catch (err) {
      // A thrown upload may have left a partial object; no submission can point at it.
      await supabase.storage.from(BUCKET).remove([key]).catch(() => {})
      console.error('[doc201] renewal scan upload threw:', err)
      // signed-out-ok: a direct storage upload, not a server action (a signed-out storage reply is the upErr branch above); the submit action's own catch is below
      setError('Something went wrong sending the file — check your signal and try again.')
      setStage(null); return
    }

    // 2. Submit. From here a submission row may exist, and a same-path twin request can commit at any moment, so the dialog NEVER deletes the
    //    scan after the server answered: an unreferenced scan is left to the 48h sweeper (get_orphan_renewal_scans, renewals/ only).
    setStage('submitting')
    let res: Awaited<ReturnType<RenewalSubmitFn>>
    try {
      res = await actions.submit({
        employeeId: target.guardId,
        docKey: target.docKey,
        proposedExpiry: expiry,
        issueDate: basis === 'issue_date' && issueDate ? issueDate : null,
        documentNumber: number.trim() || null,
        filePath: key,
        fileName: file.name,
        fileSize: file.size,
        mimeType: file.type || 'application/octet-stream',
        ...(hardCopy && copyChoice.kind !== 'none' ? { hardCopy: copyChoice } : {}),
        ...(needsAddress && addrInfo && answer
          ? { address: { check: answer, ...(answer === 'different' ? { proposed: { street: proposed.street, barangay: proposed.barangay, city: proposed.city, province: proposed.province } } : {}), seenSnapshot: addrInfo.snapshot } }
          : {}),
      })
    } catch (err) {
      // Rejected (network drop, deploy): the renewal may be committed with only the response lost.
      // Keep the scan and repaint so the list shows the truth.
      console.error('[doc201] renewal submit failed:', err)
      addBreadcrumbLazy('action.rejected', 'doc201:renewal-submit')
      setError(actionFailureText(err, 'Submit failed — check your connection and try again. The renewal may already be submitted.'))
      setStage(null)
      if (!isSignedOutRejection(err)) owedRef.current = true // the renewal may have committed: repaint when the dialog closes (a signed-out rejection wrote nothing)
      return
    }
    // The server answered (ok or a returned error): drop a stale connection-lost toast. The paths that refresh below cover any owed refresh.
    const refreshOwed = noteServerReached()
    if ('error' in res) {
      if (res.submissionMayExist) {
        // A row may point at this scan (or the scan is another submission's, or too old to submit — a concurrent
        // submit of the same path may have committed): keep it, repaint. scanInUse means nothing of ours was written,
        // so the guard is told to choose / upload the file again, not that a renewal may exist.
        setError(res.scanInUse
          ? res.error
          : `${/[.!?]$/.test(res.error) ? res.error : `${res.error}.`} The renewal may already be submitted.`)
        setStage(null)
        // A refusal for a changed address can carry the keep-scan flags too (a twin submit owns the scan): still show the new address and ask again.
        if (res.code === 'address_changed' && res.freshAddress) { setAddr({ status: 'ready', info: res.freshAddress }); setAnswer(null); setProposed(NO_PROPOSAL) }
        void safeRefresh() // `stage` is already clear, so nothing is awaited
        owedRef.current = false
        return
      }
      setError(res.error); setStage(null)
      // The address on file changed under the submitter: show the new one and require a fresh answer (the scan stays for the sweeper; the form is kept).
      if (res.code === 'address_changed' && res.freshAddress) { setAddr({ status: 'ready', info: res.freshAddress }); setAnswer(null); setProposed(NO_PROPOSAL) }
      if (refreshOwed) owedRef.current = true // a returned error revalidated nothing: owed to the close
      return
    }
    owedRef.current = false
    // The dialog is the one refresh owner: no parent's onSubmitted refreshes.
    reset(); onClose(); onSubmitted?.(); void safeRefresh() // the dialog just closed: no lock left to hold
  }

  return (
    <Dialog open={!!target} onOpenChange={(o) => { if (!o && !busy) { reset(); onClose() } }}>
      <DialogContent className="sm:max-w-md max-h-[90dvh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle>Submit renewal</DialogTitle>
          <DialogDescription>
            {target ? `${DOC201_GRID_SHORT_LABELS[target.docKey]} — ${target.guardName}` : ''}
          </DialogDescription>
        </DialogHeader>
        <form onSubmit={onSubmit} className="space-y-4">
          <div className="space-y-1.5">
            <Label>What does the document show?</Label>
            <div className="grid grid-cols-2 gap-2">
              {([
                ['printed_expiry', 'An expiry date', '“Valid until…”'],
                ['issue_date', 'Only when it was issued', '“Given this…”'],
              ] as const).map(([value, label, hint]) => (
                <button
                  key={value} type="button"
                  aria-pressed={basis === value}
                  onClick={() => { setBasis(value); setExpiry(''); setIssueDate(''); setDateConfirmed(false) }}
                  className={`min-h-[44px] rounded-md border px-3 py-2 text-left ${
                    basis === value
                      ? 'border-blue-500 bg-blue-50 text-blue-900'
                      : 'border-gray-300 text-gray-700 hover:bg-gray-50'
                  }`}
                >
                  <span className="block text-sm font-medium">{label}</span>
                  <span className="block text-xs opacity-70">{hint}</span>
                </button>
              ))}
            </div>
          </div>

          {basis === 'issue_date' && (
            <div className="space-y-1.5">
              <Label htmlFor="renewal-issued">Date issued</Label>
              <Input
                id="renewal-issued" type="date" required
                max={todayPHT()}
                value={issueDate}
                onChange={(e) => { setIssueDate(e.target.value); setDateConfirmed(false) }}
                className="text-base sm:text-sm min-h-[44px] sm:min-h-0"
              />
              <p className="text-xs text-gray-500">
                Copy the date printed on the document — the day the office issued it.
              </p>
              {issueProblem && (
                <div
                  className={`rounded-md border px-2.5 py-2 ${
                    issueProblem.kind === 'already_expired'
                      ? 'border-red-300 bg-red-50 text-red-900'
                      : 'border-amber-300 bg-amber-50 text-amber-900'
                  }`}
                  role="status"
                  aria-live="polite"
                >
                  <p className="text-xs">{issueProblem.message}</p>
                </div>
              )}
            </div>
          )}

          <div className="space-y-1.5">
            <Label htmlFor="renewal-expiry">
              {basis === 'issue_date' ? 'Expiry date' : 'New expiry date'}
            </Label>
            {/* text-base on mobile: <16px inputs trigger iOS Safari auto-zoom.
                max mirrors the server's RENEWAL_MAX_YEARS_OUT sanity ceiling.
                No `min`: a past date is allowed INTO the field on purpose, so
                a document that has already run out gets told so in words
                rather than silently refusing to accept the date printed on
                it. The server still rejects it, and so does `expiredPaper`. */}
            <Input
              id="renewal-expiry" type="date" required
              max={addDaysPHT(todayPHT(), RENEWAL_MAX_YEARS_OUT * 365)}
              value={expiry}
              // Editing the date retracts the acknowledgement — a tick has to
              // belong to the date it was given for.
              onChange={(e) => { setExpiry(e.target.value); setDateConfirmed(false) }}
              className="text-base sm:text-sm min-h-[44px] sm:min-h-0"
            />
            {basis === 'issue_date' && target && validityMonths != null && computedExpiry && (
              <p className="text-xs text-gray-500">
                Worked out from the issue date — {DOC201_GRID_SHORT_LABELS[target.docKey]} usually runs{' '}
                {validityMonths} months. Change it if the document says otherwise.
              </p>
            )}
            {expiredPaper && !issueProblem && (
              <div className="rounded-md border border-red-300 bg-red-50 px-2.5 py-2" role="status" aria-live="polite">
                <p className="text-xs text-red-900">
                  That date has already passed, so this document is no longer valid. Sending it in will not renew
                  anything — you need a new one from the issuing office.
                </p>
              </div>
            )}
            {target?.currentExpiry && (
              <p className="text-xs text-gray-500">Current expiry: {target.currentExpiry}</p>
            )}
            {dateWarning && (
              <div
                className="rounded-md border border-amber-300 bg-amber-50 px-2.5 py-2 space-y-2"
                role="status"
                aria-live="polite"
              >
                <p className="text-xs text-amber-900">{dateWarning.message}</p>
                <label className="flex items-center gap-2 text-xs text-amber-900 min-h-[44px] sm:min-h-0 cursor-pointer">
                  <input
                    type="checkbox"
                    className="h-4 w-4 shrink-0 accent-amber-600"
                    checked={dateConfirmed}
                    onChange={(e) => setDateConfirmed(e.target.checked)}
                  />
                  <span>Yes — that is the date printed on the document.</span>
                </label>
              </div>
            )}
          </div>
          <div className="space-y-1.5">
            <Label>Scanned document (photo or PDF)</Label>
            <input
              ref={cameraRef} type="file" className="hidden" accept={IMAGE_ACCEPT} capture="environment"
              onChange={(e) => { void onPick(e.target.files?.[0] ?? null); e.target.value = '' }}
            />
            <input
              ref={fileRef} type="file" className="hidden" accept={`application/pdf,${IMAGE_ACCEPT}`}
              onChange={(e) => { void onPick(e.target.files?.[0] ?? null); e.target.value = '' }}
            />
            <div className="flex gap-2">
              <Button type="button" variant="outline" disabled={busy}
                className="flex-1 min-h-[44px]" onClick={() => cameraRef.current?.click()}>
                Take photo
              </Button>
              <Button type="button" variant="outline" disabled={busy}
                className="flex-1 min-h-[44px]" onClick={() => fileRef.current?.click()}>
                Choose file
              </Button>
            </div>
            {stage === 'preparing' ? (
              <p className="text-xs text-gray-500" role="status" aria-live="polite">Preparing photo…</p>
            ) : file ? (
              <div className="flex items-center gap-2 rounded-md border border-gray-200 bg-gray-50 px-2.5 py-1.5">
                {file.type.startsWith('image/') && (
                  // eslint-disable-next-line @next/next/no-img-element
                  <img
                    src={URL.createObjectURL(file)}
                    alt="Selected scan preview"
                    className="h-10 w-10 rounded object-cover shrink-0"
                    onLoad={(e) => URL.revokeObjectURL((e.target as HTMLImageElement).src)}
                  />
                )}
                <span className="text-xs text-gray-700 truncate">
                  {file.name}
                  <span className="text-gray-400 ml-1">({(file.size / 1024 / 1024).toFixed(1)} MB)</span>
                </span>
              </div>
            ) : (
              <p className="text-xs text-gray-500">
                Lay the document flat in good light and fit the whole page in the photo.
                An admin will verify it before the record updates.
              </p>
            )}
            {lowRes && (
              <p
                role="status"
                aria-live="polite"
                className="rounded-md border border-amber-300 bg-amber-50 px-2.5 py-2 text-xs text-amber-900"
              >
                This photo is low resolution — the document number and dates may be unreadable, and an
                unreadable scan gets rejected. Try again holding the phone closer, with the whole page in frame.
              </p>
            )}
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="renewal-number">Document number (optional)</Label>
            <Input id="renewal-number" value={number} onChange={(e) => setNumber(e.target.value)}
              className="text-base sm:text-sm min-h-[44px] sm:min-h-0" />
          </div>
          {needsAddress && (
            <div className="space-y-2 rounded-md border border-gray-200 bg-gray-50 p-2.5" data-testid="renewal-address">
              <p className="text-sm font-medium text-gray-900">Address on file</p>
              {addr.status === 'loading' && <p className="text-xs text-gray-500" role="status">Loading the address on file…</p>}
              {addr.status === 'failed' && (
                <div className="space-y-1.5" role="alert">
                  <p className="text-xs text-red-700">{ADDRESS_LOAD_FAILED}</p>
                  <Button type="button" variant="outline" size="sm" onClick={() => setAddrTry((n) => n + 1)}>Retry</Button>
                </div>
              )}
              {addrInfo && (
                <>
                  {hasAnyAddressText(addrInfo.address) ? (
                    <div className="text-xs text-gray-800" data-testid="address-on-file">
                      {[addrInfo.address?.street, addrInfo.address?.barangay, addrInfo.address?.city, addrInfo.address?.province].map((l, i) => (l ? <p key={i}>{l}</p> : null))}
                    </div>
                  ) : <p className="text-xs text-gray-500">No address on file</p>}
                  <Label>Does the new document show this address?</Label>
                  <div className="grid grid-cols-2 gap-2">
                    {([['same', 'Yes'], ['different', 'No, it’s different']] as const).map(([value, label]) => (
                      <button
                        key={value} type="button" disabled={busy || (value === 'same' && noAddressOnFile)} aria-pressed={answer === value}
                        onClick={() => {
                          setAnswer(value)
                          // Prefill once: a second tap on the selected answer keeps what the user typed.
                          if (value === 'different' && answer !== 'different') setProposed({ street: addrInfo.address?.street ?? '', barangay: addrInfo.address?.barangay ?? '', city: addrInfo.address?.city ?? '', province: addrInfo.address?.province ?? '' })
                        }}
                        className={`min-h-[44px] rounded-md border px-3 py-2 text-left text-sm ${answer === value ? 'border-blue-500 bg-blue-50 text-blue-900' : 'border-gray-300 text-gray-700 hover:bg-gray-50'}`}
                      >
                        {label}
                      </button>
                    ))}
                  </div>
                  {answer === 'different' && (
                    <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                      {([['street', 'Street'], ['barangay', 'Barangay'], ['city', 'City / municipality'], ['province', 'Province']] as const).map(([field, label]) => (
                        <div key={field} className="space-y-1">
                          <Label htmlFor={`renewal-addr-${field}`}>{label}{field === 'city' ? ' *' : ''}</Label>
                          <Input
                            id={`renewal-addr-${field}`} value={proposed[field]} disabled={busy} list={field === 'city' ? 'renewal-city-options' : undefined}
                            onChange={(e) => setProposed((p) => ({ ...p, [field]: e.target.value }))}
                            className="text-base sm:text-sm min-h-[44px] sm:min-h-0"
                          />
                        </div>
                      ))}
                      <datalist id="renewal-city-options">{cityOptions.map((c) => <option key={c} value={c} />)}</datalist>
                    </div>
                  )}
                </>
              )}
            </div>
          )}
          {hardCopy && (
            <HardCopyPromiseFields
              audience={hardCopy.audience} today={hardCopy.today} value={copyChoice} onChange={setCopyChoice} disabled={busy} supervisors={supervisors}
            />
          )}
          {error && <p className="text-sm text-red-600" role="alert">{error}</p>}
          <DialogFooter>
            <Button type="button" variant="outline" disabled={busy} onClick={() => { reset(); onClose() }}>Cancel</Button>
            <Button
              type="submit"
              disabled={
                busy || !file || !expiry
                || (basis === 'issue_date' && !issueDate)
                // Expired paper is a hard stop, not something a tick can
                // clear: no date the submitter enters makes a spent document
                // renew anything.
                || expiredPaper
                || addressIncomplete
                || (!!dateWarning && !dateConfirmed)
                || (!!hardCopy && copyChoice.kind !== 'none' && promiseDateProblem(copyChoice.promisedBy, hardCopy.today) !== null)
                || (hrAudience && copyChoice.kind === 'collected' && !copyChoice.supervisorUserId)
              }
            >
              {stage === 'uploading' ? 'Uploading…' : stage === 'submitting' ? 'Submitting…' : 'Submit for verification'}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}
