'use client'

import { useRef, useState } from 'react'
import { PhtDate } from '@/components/datetime/PhtDate'
import { PhtDateTime } from '@/components/datetime/PhtDateTime'
import ConfirmActionDialog from '@/components/ConfirmActionDialog'
import { compressImage, DOCUMENT_SCAN_COMPRESSION } from '@/lib/compress-image'
import { actionFailureText, maybeDoneText } from '@/lib/ui/failure-text'
import { noteServerReached, useSafeRefresh } from '@/lib/ui/safe-refresh'
import { isSignedOutRejection } from '@/lib/auth/signed-out'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'
import { TAP_MD } from '@/lib/ui/tap-target'
import { SIGNED_SCAN_MAX_BYTES, SIGNED_SCAN_MSG, SIGNED_SCAN_NAME_MAX } from '@/lib/dmc/signed-scan'
import type { SaDmcClientKey, SaDmcDocType } from '@/lib/dmc/sa-dmc-state'
import { uploadSaSignedScan, viewSaSignedScan } from './actions'
import { openPendingTab } from '@/lib/ui/new-tab-fallback'

export type SaScanRow = { id: string; by: string | null; signedAt: string; source: string; uploadedAt: string }
type Props = {
  clientKey: SaDmcClientKey
  /** The sheet this form displays: the upload attaches to exactly this one (a Regenerate elsewhere makes the form stale). */
  documentId: string
  detachmentId: string
  periodCode: string
  periodStart: string
  periodEnd: string
  type: SaDmcDocType
  /** Server-computed PHT today: the signed-date default and its upper bound (a client clock is never read at render). */
  today: string
  /** payroll_periods.dmc_submission_date: when the signed copy is due. */
  due: string | null
  signed: { at: string; by: string | null; method: 'paper' | 'digital' } | null
  scans: SaScanRow[]
}

const UPLOAD_FAILED = maybeDoneText('Upload', 'attached')
const VIEW_FAILED = 'Opening the signed copy failed — check your connection and try again.'
const PROCESS_FAILED = 'Could not process this file. Try a PDF, or retake the photo as JPEG.'
const SOURCE_LABEL: Record<string, string> = { sa: 'the SA', admin: 'an admin', client: 'the client (online)' }

function readBase64(file: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(String(reader.result).split(',')[1] ?? '')
    reader.onerror = () => reject(new Error('read'))
    reader.readAsDataURL(file)
  })
}

export function SaSignedScans(p: Props) {
  const safeRefresh = useSafeRefresh()
  const fileRef = useRef<HTMLInputElement>(null)
  // One id per picked file, kept across retries of the same submit (a lost response must not record the copy twice); cleared after success.
  // Each trimmed signer + date pair keeps its own id until the file changes or an upload succeeds, so a trailing space, a date changed and restored,
  // or an in-between attempt with other values still retries under the original id, while a real correction mints a fresh one (never refused as a repeat).
  const submissionRef = useRef(new Map<string, string>())
  // The prepared (shrunk, base64) file of each key: a retry under the same id must send byte-identical content, but a fresh image shrink need not
  // reproduce the same bytes, and the database refuses a used id whose file hash differs.
  const preparedRef = useRef(new Map<string, string>())
  const [name, setName] = useState('')
  const [date, setDate] = useState(p.today)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [done, setDone] = useState<string | null>(null)
  const [confirm, setConfirm] = useState(false)
  const [link, setLink] = useState<string | null>(null)
  const digital = p.signed?.method === 'digital'
  const base = { clientKey: p.clientKey, documentId: p.documentId, detachmentId: p.detachmentId, periodCode: p.periodCode, periodStart: p.periodStart, periodEnd: p.periodEnd, periodType: p.type }

  async function send() {
    const file = fileRef.current?.files?.[0]
    setConfirm(false)
    if (!file) return setError('Choose the signed copy first.')
    if (!name.trim()) return setError(SIGNED_SCAN_MSG.needName)
    setBusy(true); setError(null); setDone(null)
    const key = `${name.trim()}|${date}`
    let base64 = preparedRef.current.get(key)
    try {
      if (base64 === undefined) {
        // A phone photo is shrunk to a JPEG first (HEIC too); a PDF goes as it is.
        const blob = file.type === 'application/pdf' ? file : await compressImage(file, DOCUMENT_SCAN_COMPRESSION)
        if (blob.size > SIGNED_SCAN_MAX_BYTES) { setBusy(false); return setError(SIGNED_SCAN_MSG.tooBig) }
        base64 = await readBase64(blob)
        preparedRef.current.set(key, base64)
      }
    } catch {
      setBusy(false)
      // signed-out-ok: only client-side work (image shrink, file read) throws here; the server call is below
      return setError(PROCESS_FAILED)
    }
    try {
      const clientSubmissionId = submissionRef.current.get(key) ?? crypto.randomUUID()
      submissionRef.current.set(key, clientSubmissionId)
      const r = await uploadSaSignedScan({ ...base, clientSubmissionId, signedByName: name.trim(), signedAt: date, fileBase64: base64 })
      const owed = noteServerReached()
      if (r.ok) {
        setDone(r.data.replaced ? 'Signed copy replaced. The earlier copy stays in the history.' : 'Signed copy attached.')
        setName(''); if (fileRef.current) fileRef.current.value = ''
        submissionRef.current.clear(); preparedRef.current.clear()
      } else {
        // 'superseded' proves this id is spent (a newer copy replaced its copy): the next deliberate submit of the same values gets a fresh one.
        if (r.error === SIGNED_SCAN_MSG.superseded) { submissionRef.current.delete(key); preparedRef.current.delete(key) }
        setError(r.error)
        if (owed) void safeRefresh()
      }
    } catch (e) {
      addBreadcrumbLazy('action.rejected', 'sa-dmc:uploadSaSignedScan')
      setError(actionFailureText(e, UPLOAD_FAILED))
      if (!isSignedOutRejection(e)) void safeRefresh()
    } finally {
      setBusy(false)
    }
  }

  async function view(id: string) {
    setError(null); setLink(null)
    const tab = openPendingTab() // inside the click, before the signing call (a late window.open is dropped by the pop-up blocker)
    try {
      const r = await viewSaSignedScan({ ...base, scanId: id })
      noteServerReached()
      if (!r.ok) return setError(r.error)
      // A tab the browser still refuses falls back to the "Open file" toast; the page keeps its own link too.
      if (!tab.show(r.data.url, VIEW_FAILED, 'file')) setLink(r.data.url)
    } catch (e) {
      addBreadcrumbLazy('action.rejected', 'sa-dmc:viewSaSignedScan')
      setError(actionFailureText(e, VIEW_FAILED))
    } finally { tab.cancel() }
  }

  return (
    <section className="space-y-2 rounded border bg-card p-3" aria-label={`Signed ${p.type} DMC`}>
      <h2 className="text-sm font-semibold capitalize">Signed {p.type} DMC</h2>
      {p.signed
        ? <p className="text-sm text-success-fg">Signed <PhtDate instant={p.signed.at} />{p.signed.by ? ` by ${p.signed.by}` : ''}{digital ? ' (online by the client)' : ''}</p>
        : <p className="text-sm text-warning-fg">Not signed{p.due ? <> — due <PhtDate ymd={p.due} /></> : null}</p>}
      {digital
        ? <p className="text-sm text-muted-foreground">{SIGNED_SCAN_MSG.digital}</p>
        : (
          <form className="space-y-2" onSubmit={(e) => { e.preventDefault(); if (p.signed) setConfirm(true); else void send() }}>
            <label className="block text-sm">Signed copy (PDF, JPG or PNG)
              <input ref={fileRef} type="file" accept="application/pdf,image/jpeg,image/png" disabled={busy} onChange={() => { submissionRef.current.clear(); preparedRef.current.clear() }}
                className={`mt-1 block w-full rounded border bg-background px-3 py-2 text-base md:text-sm ${TAP_MD}`} />
            </label>
            <label className="block text-sm">Signed by
              <input type="text" value={name} maxLength={SIGNED_SCAN_NAME_MAX} onChange={(e) => setName(e.target.value)} disabled={busy}
                className={`mt-1 block w-full rounded border bg-background px-3 py-2 text-base md:text-sm ${TAP_MD}`} />
            </label>
            <label className="block text-sm">Date signed
              <input type="date" value={date} max={p.today} onChange={(e) => setDate(e.target.value)} disabled={busy}
                className={`mt-1 block w-full rounded border bg-background px-3 py-2 text-base md:text-sm ${TAP_MD}`} />
            </label>
            <button type="submit" disabled={busy} className={`rounded bg-primary px-3 py-2 text-sm font-medium text-primary-foreground disabled:opacity-60 ${TAP_MD}`}>
              {busy ? 'Uploading…' : p.signed ? 'Replace signed copy' : 'Upload signed copy'}
            </button>
          </form>
        )}
      {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
      {done && <p role="status" className="text-sm text-success-fg">{done}</p>}
      {link && <a className="text-sm underline" href={link} target="_blank" rel="noopener">Open signed copy</a>}
      {p.scans.length > 0 && (
        <div className="space-y-1">
          <h3 className="text-sm font-medium">Signed copies on file</h3>
          <ul className="divide-y rounded border text-sm">
            {p.scans.map((s) => (
              <li key={s.id} className="flex items-center justify-between gap-3 p-2">
                <span className="min-w-0 break-words">Signed <PhtDate instant={s.signedAt} />{s.by ? ` by ${s.by}` : ''}
                  <span className="block text-muted-foreground">Added <PhtDateTime value={s.uploadedAt} preset="medium" /> by {SOURCE_LABEL[s.source] ?? 'staff'}</span></span>
                <button type="button" onClick={() => void view(s.id)} className={`shrink-0 underline ${TAP_MD}`}>View</button>
              </li>
            ))}
          </ul>
        </div>
      )}
      <ConfirmActionDialog
        open={confirm} onOpenChange={setConfirm} title="Replace the signed copy?"
        description="The new file becomes the signed copy of this DMC. The earlier copy stays in the history and can still be viewed."
        confirmLabel="Replace" pending={busy} onConfirm={() => void send()} />
    </section>
  )
}
