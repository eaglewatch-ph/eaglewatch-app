'use client'
// app/dashboard/admin/manhour/dmc/[detachment_id]/[period_code]/SingleDmcClient.tsx

import { useState, useTransition, useEffect, useRef } from 'react'
import {
  Sheet, SheetContent, SheetHeader, SheetTitle,
} from '@/components/ui/sheet'
import {
  generateDmc,
  regenerateDmc,
  uploadSignedScan,
  verifyDmcIntegrity,
  sendForDigitalSigning,
  previewDmc,
  loadDmcAuditEntries,
  getDmcSignedUrl,
  checkDmcDrift,
} from '../../actions'
import type { DmcDriftCheck } from '@/lib/dmc/drift-check'
import { compressImage } from '@/lib/compress-image'
import { SIGNED_SCAN_MSG } from '@/lib/dmc/signed-scan'
import type { DriftGuardRow } from '@/lib/dmc/drift'
import type { DmcShift } from '@/lib/dmc/types'
import type { PreflightResult, PreflightItem } from '@/lib/dmc/preflight'
import type { DmcDocVariant, DmcTokenStatus } from './page'
import { cn } from '@/lib/utils'
import { TAP_MD } from '@/lib/ui/tap-target'
import { useResetTimer } from '@/lib/hooks/use-reset-timer'
import { todayPHT } from '@/lib/datetime/pht'
import { PhtDateTime } from '@/components/datetime/PhtDateTime'
import { actionFailureText, maybeDoneText } from '@/lib/ui/failure-text'
import { noteServerReached, useSafeRefresh } from '@/lib/ui/safe-refresh'
import { isSignedOutRejection } from '@/lib/auth/signed-out'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'

// ─── Types ───────────────────────────────────────────────────────────────────

type DetachmentProp = {
  id: string
  name: string
  client_id: string
  dmc_signatory_name: string | null
}

type ClientProp = {
  id: string
  name: string
  signature_mode: 'paper' | 'digital' | 'both'
  dmc_portal_email: string | null
  dmc_portal_signatory_name: string | null
}

type PeriodProp = {
  code: string
  start: string
  end: string
  status: string
}

// ─── Preflight panel ─────────────────────────────────────────────────────────

function PreflightPanel({ preflight }: { preflight: PreflightResult }) {
  const hasAny =
    preflight.blocking.length > 0 ||
    preflight.warnings.length > 0 ||
    preflight.digitalBlocking.length > 0

  if (!hasAny) {
    return (
      <div className="rounded-lg border border-emerald-200 bg-emerald-50 p-3 text-sm text-emerald-800">
        All preflight checks passed. Period closed, no blocking issues.
      </div>
    )
  }

  return (
    <div className="rounded-lg border border-zinc-200 bg-white divide-y divide-zinc-100">
      {preflight.blocking.length > 0 && (
        <div className="p-3 space-y-1.5">
          <h3 className="text-xs font-semibold uppercase tracking-wide text-rose-700">Blocking</h3>
          {preflight.blocking.map((item: PreflightItem) => (
            <div key={item.code} className="flex items-start gap-2 text-sm text-rose-800">
              <span className="mt-0.5 text-rose-500">✕</span>
              <span>{item.message}</span>
            </div>
          ))}
        </div>
      )}
      {preflight.warnings.length > 0 && (
        <div className="p-3 space-y-1.5">
          <h3 className="text-xs font-semibold uppercase tracking-wide text-amber-700">Warnings</h3>
          {preflight.warnings.map((item: PreflightItem) => (
            <div key={item.code} className="flex items-start gap-2 text-sm text-amber-800">
              <span className="mt-0.5 text-amber-500">⚠</span>
              <span>{item.message}</span>
            </div>
          ))}
        </div>
      )}
      {preflight.digitalBlocking.length > 0 && (
        <div className="p-3 space-y-1.5">
          <h3 className="text-xs font-semibold uppercase tracking-wide text-amber-700">Blocks digital send only</h3>
          {preflight.digitalBlocking.map((item: PreflightItem) => (
            <div key={item.code} className="flex items-start gap-2 text-sm text-amber-800">
              <span className="mt-0.5 text-amber-500">⚠</span>
              <span>{item.message}</span>
            </div>
          ))}
        </div>
      )}
    </div>
  )
}

// ─── Audit drawer ─────────────────────────────────────────────────────────────

function DmcAuditDrawer({
  documentId,
  title,
  open,
  onClose,
}: {
  documentId: string
  title: string
  open: boolean
  onClose: () => void
}) {
  const [entries, setEntries] = useState<Array<{
    id: string
    action: string
    created_at: string
    actor_name: string | null
    metadata: Record<string, unknown> | null
  }>>([])
  const [loading, setLoading] = useState(false)
  const [err, setErr] = useState<string | null>(null)

  useEffect(() => {
    if (!open) return
    let cancelled = false
    setLoading(true)
    setErr(null)
    setEntries([])
    loadDmcAuditEntries(documentId).then((res) => {
      if (cancelled) return
      setLoading(false)
      if (!res.ok) setErr(res.error)
      else setEntries(res.entries)
    }).catch((e) => {
      if (cancelled) return
      setLoading(false)
      setErr(actionFailureText(e, 'Could not load the audit history. Try again.'))
    })
    return () => { cancelled = true }
  }, [open, documentId])

  return (
    <Sheet open={open} onOpenChange={(o) => { if (!o) onClose() }}>
      {/* `w-full` below sm, matching the sibling audit drawer
          (manhour/dar/DarAuditDrawer.tsx). A bare `w-[480px]` overflows every
          phone — a Radix Sheet, like a Popover, is positioned but never
          narrowed for you. */}
      <SheetContent side="right" className="w-full sm:w-[480px] lg:w-[560px] overflow-y-auto">
        <SheetHeader>
          <SheetTitle>
            Audit log — {title}
          </SheetTitle>
        </SheetHeader>
        <div className="mt-4 space-y-3">
          {loading && <p className="text-sm text-zinc-500">Loading…</p>}
          {err && <p className="text-sm text-rose-700">{err}</p>}
          {!loading && !err && entries.length === 0 && (
            <p className="text-sm text-zinc-500">No audit events for this document.</p>
          )}
          {entries.map(e => (
            <article key={e.id} className="border-l-2 border-blue-200 pl-3 py-1">
              <div className="flex items-center gap-2">
                <span className="text-[9px] uppercase font-medium px-1 rounded border border-blue-200 text-blue-700">
                  dmc
                </span>
                <span className="text-xs font-mono text-zinc-700">{e.action}</span>
              </div>
              <div className="text-xs text-zinc-500 mt-0.5">
                <PhtDateTime value={new Date(e.created_at)} preset="numeric" />
                {e.actor_name && <> · {e.actor_name}</>}
              </div>
              {e.metadata && Object.keys(e.metadata).length > 0 && (
                <pre className="text-[10px] bg-zinc-50 p-2 mt-1 rounded overflow-x-auto">
                  {JSON.stringify(e.metadata, null, 2)}
                </pre>
              )}
            </article>
          ))}
        </div>
      </SheetContent>
    </Sheet>
  )
}

// ─── Snapshot (drift) drawer ──────────────────────────────────────────────────

/** Hours render as whole numbers when they are whole — "8", not "8.00". */
function hrs(n: number | null): string {
  if (n === null) return '—'
  return Number.isInteger(n) ? String(n) : n.toFixed(2)
}

function signed(n: number): string {
  return `${n > 0 ? '+' : ''}${hrs(n)}`
}

/** A `by_date` key is a bare 'YYYY-MM-DD'; anchor at noon UTC so the calendar
 *  day is stable in any host zone (CLAUDE.md #5). */
function fmtDay(date: string): string {
  return new Date(`${date}T12:00:00Z`).toLocaleDateString('en-PH', {
    timeZone: 'Asia/Manila', month: 'short', day: 'numeric',
  })
}

const SHIFT_WORD: Record<DmcShift, string> = { DS: 'Day', NS: 'Night' }

const KIND_CHIP: Record<DriftGuardRow['kind'], { label: string; className: string }> = {
  added: { label: 'added', className: 'border-blue-200 text-blue-700 bg-blue-50' },
  removed: { label: 'removed', className: 'border-rose-200 text-rose-700 bg-rose-50' },
  changed: { label: 'changed', className: 'border-amber-200 text-amber-700 bg-amber-50' },
}

function DriftRow({ row }: { row: DriftGuardRow }) {
  const chip = KIND_CHIP[row.kind]
  const shiftOnly = row.dates.length > 0 && row.dates.every((d) => d.beforeShift && d.before === d.after)
  return (
    <article className="border-l-2 border-zinc-200 pl-3 py-1.5">
      <div className="flex flex-wrap items-center gap-2">
        <span className={`text-[9px] uppercase font-medium px-1 rounded border ${chip.className}`}>
          {chip.label}
        </span>
        <span className="text-sm font-medium text-zinc-800">{row.name || row.guardCode || row.guardId}</span>
        {row.guardCode && <span className="text-xs font-mono text-zinc-400">{row.guardCode}</span>}
        {row.shift && <span className="text-[10px] text-zinc-500">{row.shift}</span>}
      </div>
      <div className="mt-0.5 text-xs text-zinc-600 tabular-nums">
        {hrs(row.beforeTotal)} → {hrs(row.afterTotal)} hrs
        {/* A zero delta is not "no change" — hours moved between days, or between
            day and night. Say so rather than printing a bare "0". */}
        {row.delta === 0 ? (
          <span className="ml-2 text-zinc-500">{shiftOnly ? 'same hours, different shift' : 'same total, different days'}</span>
        ) : (
          <span className={`ml-2 font-medium ${row.delta > 0 ? 'text-blue-700' : 'text-rose-700'}`}>
            {signed(row.delta)}
          </span>
        )}
      </div>
      {row.dates.length > 0 && (
        <div className="mt-1 flex flex-wrap gap-1">
          {row.dates.map((d) => {
            const side = (n: number | null, shift?: DmcShift) => shift ? `${hrs(n)} ${SHIFT_WORD[shift]}` : hrs(n)
            const change = `${side(d.before, d.beforeShift)} → ${side(d.after, d.afterShift)}`
            return (
              <span
                key={d.date}
                className="text-[10px] font-mono px-1.5 py-0.5 rounded bg-zinc-50 border border-zinc-200 text-zinc-600 tabular-nums"
                title={`${d.date}: ${change}`}
              >
                {fmtDay(d.date)}: {change}
              </span>
            )
          })}
        </div>
      )}
    </article>
  )
}

function DmcDriftDrawer({
  documentId,
  title,
  open,
  onClose,
}: {
  documentId: string
  title: string
  open: boolean
  onClose: () => void
}) {
  const [data, setData] = useState<DmcDriftCheck | null>(null)
  const [loading, setLoading] = useState(false)
  const [err, setErr] = useState<string | null>(null)

  useEffect(() => {
    if (!open) return
    let cancelled = false
    setLoading(true)
    setErr(null)
    setData(null)
    checkDmcDrift(documentId).then((res) => {
      if (cancelled) return
      setLoading(false)
      if (!res.ok) setErr(res.error)
      else setData(res.data)
    })
    return () => { cancelled = true }
  }, [open, documentId])

  const report = data?.report ?? null

  return (
    <Sheet open={open} onOpenChange={(o) => { if (!o) onClose() }}>
      {/* Same width ladder as the sibling audit drawer — a bare w-[480px]
          overflows every phone. */}
      <SheetContent side="right" className="w-full sm:w-[480px] lg:w-[560px] overflow-y-auto">
        <SheetHeader>
          <SheetTitle>Snapshot check — {title}</SheetTitle>
        </SheetHeader>
        <div className="mt-4 space-y-3">
          {loading && <p className="text-sm text-zinc-500">Re-deriving hours from current DTR…</p>}
          {err && <p className="text-sm text-rose-700">{err}</p>}

          {report && !report.hasDrift && (
            <div className="rounded border border-emerald-200 bg-emerald-50 px-3 py-2 text-sm text-emerald-800">
              {report.shiftsCompared
                ? '✓ Still matches. The duty behind this chart is unchanged since it was generated.'
                : '✓ Still matches. The hours behind this chart are unchanged since it was generated. Day and night shifts could not all be checked.'}
            </div>
          )}

          {report?.hasDrift && (
            <div
              className={`rounded border px-3 py-2 text-sm ${
                data?.signedAt
                  ? 'border-rose-200 bg-rose-50 text-rose-800'
                  : 'border-amber-200 bg-amber-50 text-amber-900'
              }`}
            >
              {data?.signedAt ? (
                <>
                  <span className="font-medium">This chart was signed on <PhtDateTime value={data.signedAt} preset="numeric" />.</span>{' '}
                  The duty behind it has changed since — the signed copy no longer matches the
                  database.
                </>
              ) : (
                <span className="font-medium">
                  The duty has changed since this chart was generated. Regenerate before sending it
                  out.
                </span>
              )}
            </div>
          )}

          {report && (
            <div className="rounded border border-zinc-200 bg-white divide-y divide-zinc-100">
              <div className="grid grid-cols-3 text-center">
                <div className="p-2">
                  <div className="text-[10px] uppercase tracking-wide text-zinc-500">On the chart</div>
                  <div className="text-sm font-semibold text-zinc-800 tabular-nums">{hrs(report.snapshotTotal)}</div>
                </div>
                <div className="p-2 border-x border-zinc-100">
                  <div className="text-[10px] uppercase tracking-wide text-zinc-500">Current DTR</div>
                  <div className="text-sm font-semibold text-zinc-800 tabular-nums">{hrs(report.currentTotal)}</div>
                </div>
                <div className="p-2">
                  <div className="text-[10px] uppercase tracking-wide text-zinc-500">Difference</div>
                  <div
                    className={`text-sm font-semibold tabular-nums ${
                      report.totalDelta > 0 ? 'text-blue-700' : report.totalDelta < 0 ? 'text-rose-700' : 'text-zinc-500'
                    }`}
                  >
                    {signed(report.totalDelta)}
                  </div>
                </div>
              </div>
              <div className="px-3 py-2 text-xs text-zinc-500 flex flex-wrap gap-x-3 gap-y-0.5">
                <span>{report.addedGuards.length} added</span>
                <span>{report.removedGuards.length} removed</span>
                <span>{report.changedGuardDays} guard-day{report.changedGuardDays === 1 ? '' : 's'} changed</span>
                {data?.snapshotAt && <span className="text-zinc-400">Snapshot taken <PhtDateTime value={data.snapshotAt} preset="numeric" /></span>}
              </div>
            </div>
          )}

          {report?.rows.map((row) => <DriftRow key={row.guardId} row={row} />)}
        </div>
      </SheetContent>
    </Sheet>
  )
}

// ─── Single variant panel ─────────────────────────────────────────────────────

function VariantPanel({
  variant,
  periodType,
  detachment,
  client,
  period,
  canWrite,
  preflight,
  tokenStatus,
  onActionSuccess,
  onActionStart,
}: {
  variant: DmcDocVariant | null  // null = not generated yet
  periodType: 'payroll' | 'billing'
  detachment: DetachmentProp
  client: ClientProp
  period: PeriodProp
  canWrite: boolean
  preflight: PreflightResult
  tokenStatus?: DmcTokenStatus
  onActionSuccess: (msg: string, warning?: string) => void
  // Clears the parent-held amber warning, the way runAction clears `error`.
  onActionStart: () => void
}) {
  const [, startTransition] = useTransition()
  const safeRefresh = useSafeRefresh()
  const [error, setError] = useState<string | null>(null)
  const [pending, setPending] = useState(false)
  const [verifyResult, setVerifyResult] = useState<{ match: boolean } | null>(null)
  const [digitalUrl, setDigitalUrl] = useState<string | null>(null)
  const [auditOpen, setAuditOpen] = useState(false)
  const [driftOpen, setDriftOpen] = useState(false)
  const fileInputRef = useRef<HTMLInputElement>(null)
  // The submission ids of the upload attempts (one per file content + signer + date), kept until one succeeds: picking the same file again with the
  // same signer and date after a lost response, even after an in-between attempt with other values, retries the SAME submission (the database then
  // returns the first result), never a second history row.
  const submissionRef = useRef(new Map<string, string>())
  // The prepared (shrunk, base64) file of each key: a retry under the same id must send byte-identical content, but a fresh image shrink need not
  // reproduce the same bytes, and the database refuses a used id whose file hash differs.
  const preparedRef = useRef(new Map<string, string>())

  // A rejected server action (signed out: the middleware's plain-text 401; network drop; deploy) must not leave
  // `pending` stuck or the error unshown: it becomes a not-ok result with a fixed sentence (house rule S: breadcrumb,
  // signed-out note or fixed text, ONE recovery refresh after a WRITE unless signed out). `step` names the breadcrumb.
  // `mode`: 'read' changed nothing (a rejected read owes no refresh); 'write' changed data but its ok result does NOT
  // revalidate this page (send-for-signing, regenerate: list path only); 'revalidating' is a write whose ok result does.
  const runAction = async <R extends { ok: boolean }>(
    fn: () => Promise<R>,
    fallback: string,
    step: string,
    mode: 'read' | 'write' | 'revalidating' = 'write',
  ): Promise<R | { ok: false; error: string }> => {
    setPending(true)
    setError(null)
    onActionStart()
    let res: R | { ok: false; error: string }
    let owed = false
    try {
      res = await fn()
      owed = noteServerReached() // any returned result proves the server was reached; owed = an earlier rejection's refresh
    } catch (e) {
      addBreadcrumbLazy('action.rejected', `single-dmc:${step}`)
      res = { ok: false, error: actionFailureText(e, fallback) }
      // The write may have landed: re-read the page once, through the reachability probe. Never when signed out (a session-less
      // refresh redirects to /login).
      if (mode !== 'read' && !isSignedOutRejection(e)) await safeRefresh()
    } finally {
      setPending(false)
    }
    if (!res.ok) setError((res as { error: string }).error)
    // Only an ok result that revalidates this page covers a refresh an earlier rejection left owed; any other result runs it.
    if (owed && (!res.ok || mode !== 'revalidating')) void safeRefresh()
    return res
  }

  // Preview — opens as Blob URL in new tab
  const handlePreview = () => {
    startTransition(async () => {
      const res = await runAction(() => previewDmc({
        detachmentId: detachment.id,
        clientName: client.name,
        periodCode: period.code,
        periodStart: period.start,
        periodEnd: period.end,
        periodType,
      }), 'Preview failed — check your connection and try again.', 'preview', 'read')
      if (!res.ok) return
      const bytes = Uint8Array.from(atob(res.base64), c => c.charCodeAt(0))
      const blob = new Blob([bytes], { type: 'application/pdf' })
      const url = URL.createObjectURL(blob)
      window.open(url, '_blank')
      // Don't revoke immediately — let the tab consume it
      setTimeout(() => URL.revokeObjectURL(url), 60_000)
    })
  }

  // Download unsigned PDF
  const handleDownload = () => {
    if (variant?.pdf_url) window.open(variant.pdf_url, '_blank')
  }

  // generateDmc / regenerateDmc return { ok: true, warning } when the document saved but a
  // non-fatal follow-up write (line items, over-12h supplement) failed.
  const warningOf = (res: { [k: string]: unknown }) => (typeof res.warning === 'string' ? res.warning : undefined)

  // Generate
  const handleGenerate = () => {
    if (!preflight.canGenerate) return
    startTransition(async () => {
      const res = await runAction(() =>
        generateDmc({
          detachmentId: detachment.id,
          clientId: client.id,
          clientName: client.name,
          periodCode: period.code,
          periodStart: period.start,
          periodEnd: period.end,
          periodType,
        }),
        maybeDoneText('Generate', 'generated'), 'generate', 'revalidating',
      )
      if (res.ok) onActionSuccess('DMC generated successfully.', warningOf(res))
    })
  }

  // Upload signed scan
  const handleFileChange = async (e: React.ChangeEvent<HTMLInputElement>) => {
    if (!variant || !canWrite) return
    const file = e.target.files?.[0]
    if (!file) return
    setError(null)
    onActionStart()

    const signedByName = prompt('Signed by (name):')
    if (!signedByName) return
    const signedAt = prompt('Signed at (ISO date, e.g. 2026-05-29):', todayPHT())
    if (!signedAt) return

    setPending(true)
    try {
      // A retry after a lost response reuses the submission id, so the key names the file's CONTENT (name, size and modified time can match
      // across two different scans) and the trimmed signer; a real correction of either mints a fresh id.
      const digest = await crypto.subtle.digest('SHA-256', await file.arrayBuffer())
      const hash = Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('')
      const key = [variant.id, hash, signedByName.trim(), signedAt].join('|')
      const clientSubmissionId = submissionRef.current.get(key) ?? crypto.randomUUID()
      submissionRef.current.set(key, clientSubmissionId)
      let base64 = preparedRef.current.get(key)
      if (base64 === undefined) {
        let processedFile: Blob = file
        // the server reads the real type from the bytes; an image goes up as the compressed JPEG
        if (file.type !== 'application/pdf') processedFile = await compressImage(file)
        base64 = await new Promise<string>((resolve, reject) => {
          const reader = new FileReader()
          reader.onload = () => resolve((reader.result as string).split(',')[1])
          reader.onerror = () => reject(new Error('read'))
          reader.readAsDataURL(processedFile)
        })
        preparedRef.current.set(key, base64)
      }
      const fileBase64 = base64
      const res = await runAction(() =>
        uploadSignedScan({
          documentId: variant.id,
          signedByName,
          signedAt,
          fileBase64,
          clientSubmissionId,
        }),
        maybeDoneText('Upload', 'uploaded'), 'upload', 'revalidating',
      )
      if (res.ok) { submissionRef.current.clear(); preparedRef.current.clear(); onActionSuccess('Signed scan uploaded.') }
      // 'superseded' proves this id is spent (a newer copy replaced its copy): the next deliberate submit of the same values gets a fresh one.
      else if (res.error === SIGNED_SCAN_MSG.superseded) { submissionRef.current.delete(key); preparedRef.current.delete(key) }
    } catch (err) {
      // Local processing failure (image compression), not a server call: a fixed sentence, never the thrown text.
      console.error('[single-dmc] signed scan processing failed', err)
      // signed-out-ok: runAction catches the upload action's own rejection (signed-out note included); only local image processing and the file read throw here
      setError('Could not process this file. Try a PDF, or retake the photo as JPEG.')
      setPending(false)
    }
    if (fileInputRef.current) fileInputRef.current.value = ''
  }

  // Send for digital signing
  const handleDigitalSign = () => {
    if (!preflight.canSendDigital) return
    startTransition(async () => {
      const res = await runAction(() =>
        sendForDigitalSigning({
          clientId: client.id,
          periodCode: period.code,
        }),
        maybeDoneText('Sending', 'sent'), 'sign',
      )
      if (res.ok && 'data' in res) {
        const data = res.data as { url: string; emailed: boolean }
        onActionSuccess(data.emailed ? 'Signing email sent.' : 'Token issued (email failed — copy URL below).')
        if (!data.emailed) setDigitalUrl(data.url)
      }
    })
  }

  // Resend digital signing link (revokes prior token, issues a new one)
  const handleResend = () => {
    startTransition(async () => {
      const res = await runAction(() =>
        sendForDigitalSigning({
          clientId: client.id,
          periodCode: period.code,
        }),
        maybeDoneText('Sending', 'sent'), 'resend',
      )
      if (res.ok && 'data' in res) {
        const data = res.data as { url: string; emailed: boolean }
        onActionSuccess(data.emailed ? 'Signing link resent.' : 'New token issued (email failed — copy URL below).')
        if (!data.emailed) setDigitalUrl(data.url)
      }
    })
  }

  // Regenerate
  const handleRegenerate = () => {
    if (!variant) return
    const reason = prompt('Reason for regeneration:')
    if (!reason) return
    startTransition(async () => {
      const res = await runAction(() =>
        regenerateDmc({ documentId: variant.id, reason }),
        maybeDoneText('Regenerate', 'regenerated'), 'regenerate',
      )
      if (res.ok) onActionSuccess('DMC regenerated.', warningOf(res))
    })
  }

  // Verify integrity
  const handleVerify = () => {
    if (!variant) return
    startTransition(async () => {
      setVerifyResult(null)
      const res = await runAction(() => verifyDmcIntegrity(variant.id), 'Verify failed — check your connection and try again.', 'verify', 'read')
      if (!res.ok) return
      setVerifyResult({ match: res.match })
    })
  }

  // Refresh signed URL on demand (for expired iframes)
  const handleRefreshUrl = () => {
    if (!variant?.signed_pdf_path && !variant?.pdf_path) return
    startTransition(async () => {
      const path = variant.signed_pdf_path ?? variant.pdf_path!
      const res = await runAction(() => getDmcSignedUrl(path), 'Refresh failed — check your connection and try again.', 'refresh-url', 'read')
      // Refresh causes page reload — for now, inform user.
      if (res.ok) onActionSuccess('URL refreshed — reload to see updated PDF.')
    })
  }

  const displayUrl = variant?.signed_pdf_url ?? variant?.pdf_url ?? null
  const isDigitalMode = client.signature_mode === 'digital' || client.signature_mode === 'both'

  return (
    <div className="space-y-4">
      {/* Inline PDF preview */}
      <div className="rounded-lg border border-zinc-200 overflow-hidden bg-zinc-100">
        {displayUrl ? (
          <>
            <iframe
              src={displayUrl}
              className="w-full"
              style={{ height: 600 }}
              title="DMC PDF Preview"
            />
            <div className="flex justify-end p-2 bg-zinc-50 border-t border-zinc-200">
              <button
                type="button"
                onClick={handleRefreshUrl}
                disabled={pending}
                className={cn('text-xs text-zinc-500 hover:text-zinc-800 underline disabled:opacity-50', TAP_MD)}
              >
                Refresh URL (if expired)
              </button>
            </div>
          </>
        ) : (
          <div className="flex items-center justify-center h-48 text-sm text-zinc-500">
            Not generated yet — generate a DMC to see the preview here.
          </div>
        )}
      </div>

      {/* Error / verify result banners */}
      {error && (
        <div className="rounded bg-rose-50 border border-rose-200 text-rose-800 text-sm px-3 py-2">
          {error}
        </div>
      )}
      {verifyResult !== null && (
        <div className={`rounded border text-sm px-3 py-2 ${verifyResult.match ? 'bg-emerald-50 border-emerald-200 text-emerald-800' : 'bg-rose-50 border-rose-200 text-rose-800'}`}>
          Integrity check: {verifyResult.match ? '✓ Hash matches — file untampered' : '✗ Hash mismatch — file may have been modified'}
        </div>
      )}
      {digitalUrl && (
        <div className="rounded border border-amber-200 bg-amber-50 text-amber-900 text-sm px-3 py-2 space-y-1">
          <div className="font-medium">Email failed — share this link manually:</div>
          <div className="flex items-center gap-2">
            <code className="text-xs font-mono break-all">{digitalUrl}</code>
            <button
              type="button"
              onClick={() => { navigator.clipboard.writeText(digitalUrl); }}
              className={cn('text-xs px-2 py-0.5 rounded border border-amber-300 hover:bg-amber-100 shrink-0', TAP_MD)}
            >
              Copy
            </button>
          </div>
        </div>
      )}

      {/* Action buttons */}
      <div className="flex flex-wrap gap-2">
        {/* Preview */}
        <button
          type="button"
          onClick={handlePreview}
          disabled={pending}
          className={cn('text-sm px-3 py-1.5 rounded border border-zinc-300 bg-white hover:bg-zinc-50 disabled:opacity-50', TAP_MD)}
        >
          Preview PDF
        </button>

        {/* Download unsigned */}
        {variant?.pdf_url && (
          <button
            type="button"
            onClick={handleDownload}
            className={cn('text-sm px-3 py-1.5 rounded border border-zinc-300 bg-white hover:bg-zinc-50', TAP_MD)}
          >
            Download for printing
          </button>
        )}

        {/* Generate */}
        {canWrite && !variant && (
          <button
            type="button"
            onClick={handleGenerate}
            disabled={pending || !preflight.canGenerate}
            title={!preflight.canGenerate ? 'Period is not closed yet — cannot generate.' : undefined}
            className={cn('text-sm px-3 py-1.5 rounded border border-blue-300 bg-blue-50 text-blue-800 hover:bg-blue-100 disabled:opacity-50 disabled:cursor-not-allowed', TAP_MD)}
          >
            Generate DMC
          </button>
        )}
        {!preflight.canGenerate && !variant && (
          <span className="self-center text-xs text-zinc-500">
            (Period must be closed to generate)
          </span>
        )}

        {/* Upload signed scan */}
        {canWrite && variant && (
          <>
            <button
              type="button"
              onClick={() => fileInputRef.current?.click()}
              disabled={pending}
              className={cn('text-sm px-3 py-1.5 rounded border border-zinc-300 bg-white hover:bg-zinc-50 disabled:opacity-50', TAP_MD)}
            >
              Upload signed scan
            </button>
            {/* tap-ok: className="hidden" — never rendered, triggered only via fileInputRef.current?.click() from the visible "Upload signed scan" button above, which already carries TAP_MD */}
            <input
              ref={fileInputRef}
              type="file"
              accept="application/pdf,image/png,image/jpeg,image/jpg"
              className="hidden"
              onChange={handleFileChange}
            />
          </>
        )}

        {/* Send for digital signing */}
        {canWrite && variant && (
          <button
            type="button"
            onClick={handleDigitalSign}
            disabled={pending || !isDigitalMode || !preflight.canSendDigital}
            title={
              !isDigitalMode
                ? "Client hasn't opted into digital signing"
                : !preflight.canSendDigital
                  ? 'Resolve digital-blocking issues first'
                  : undefined
            }
            className={cn(
              'text-sm px-3 py-1.5 rounded border',
              isDigitalMode && preflight.canSendDigital
                ? 'border-violet-300 bg-violet-50 text-violet-800 hover:bg-violet-100'
                : 'border-zinc-200 bg-zinc-50 text-zinc-400 cursor-not-allowed',
              'disabled:opacity-60',
              TAP_MD,
            )}
          >
            Send for digital signing
          </button>
        )}

        {/* Resend link — shown when digital-mode + a token already exists */}
        {canWrite && variant && isDigitalMode && tokenStatus && (
          <button
            type="button"
            onClick={handleResend}
            disabled={pending}
            title="Revokes the current token and issues a fresh signing link"
            className={cn('text-sm px-3 py-1.5 rounded border border-violet-200 bg-white text-violet-700 hover:bg-violet-50 disabled:opacity-50', TAP_MD)}
          >
            Resend link
          </button>
        )}

        {/* Regenerate */}
        {canWrite && variant && (
          <button
            type="button"
            onClick={handleRegenerate}
            disabled={pending || !preflight.canGenerate}
            title={!preflight.canGenerate ? 'Period must be closed to regenerate.' : undefined}
            className={cn('text-sm px-3 py-1.5 rounded border border-amber-300 bg-amber-50 text-amber-800 hover:bg-amber-100 disabled:opacity-50 disabled:cursor-not-allowed', TAP_MD)}
          >
            Regenerate
          </button>
        )}

        {/* Verify integrity */}
        {variant?.signed_pdf_path && (
          <button
            type="button"
            onClick={handleVerify}
            disabled={pending}
            className={cn('text-sm px-3 py-1.5 rounded border border-zinc-300 bg-white hover:bg-zinc-50 disabled:opacity-50', TAP_MD)}
          >
            Verify integrity
          </button>
        )}

        {/* Snapshot check — does the chart still match current DTR? */}
        {variant && (
          <button
            type="button"
            onClick={() => setDriftOpen(true)}
            title="Compare the hours frozen on this chart against current DTR"
            className={cn('text-sm px-3 py-1.5 rounded border border-zinc-300 bg-white hover:bg-zinc-50', TAP_MD)}
          >
            Check snapshot
          </button>
        )}

        {/* Audit drawer */}
        {variant && (
          <button
            type="button"
            onClick={() => setAuditOpen(true)}
            className={cn('text-sm px-3 py-1.5 rounded border border-zinc-300 bg-white hover:bg-zinc-50', TAP_MD)}
          >
            Audit log
          </button>
        )}
      </div>

      {/* Audit drawer */}
      {variant && (
        <DmcAuditDrawer
          documentId={variant.id}
          title={`DMC ${variant.period_type}`}
          open={auditOpen}
          onClose={() => setAuditOpen(false)}
        />
      )}

      {/* Snapshot / drift drawer */}
      {variant && (
        <DmcDriftDrawer
          documentId={variant.id}
          title={`DMC ${variant.period_type}`}
          open={driftOpen}
          onClose={() => setDriftOpen(false)}
        />
      )}
    </div>
  )
}

// ─── Main client component ────────────────────────────────────────────────────

// ─── Relative-time helper (no date library) ───────────────────────────────────

// `now` is Date.now() from the server render — never read the device clock
// here, or a skewed admin's browser can disagree with the server HTML.
function relativeTime(iso: string, now: number): string {
  const diffMs = now - new Date(iso).getTime()
  const mins = Math.floor(diffMs / 60_000)
  if (mins < 2) return 'just now'
  if (mins < 60) return `${mins} min ago`
  const hrs = Math.floor(mins / 60)
  if (hrs < 24) return `${hrs}h ago`
  const days = Math.floor(hrs / 24)
  return `${days}d ago`
}

export function SingleDmcClient({
  detachment,
  client,
  period,
  variants,
  preflight,
  canWrite,
  tokenStatus,
  nowMs,
}: {
  detachment: DetachmentProp
  client: ClientProp
  period: PeriodProp
  variants: DmcDocVariant[]
  preflight: PreflightResult
  canWrite: boolean
  tokenStatus?: DmcTokenStatus
  // Server-computed Date.now() from page.tsx — drives the signing link's
  // "last opened Xm ago" label and expired/not check. Never read the device
  // clock here, or a skewed admin's browser can disagree with the server
  // HTML and fail hydration.
  nowMs: number
}) {
  const [toast, setToast] = useState<string | null>(null)
  const toastTimer = useResetTimer()
  // Held here, not in a panel: the billing generate button unmounts the moment its document
  // exists, which would take the warning with it. Unlike the toast it stays until the next action.
  const [warning, setWarning] = useState<string | null>(null)

  const showToast = (msg: string, warn?: string) => {
    setToast(msg)
    setWarning(warn ?? null)
    toastTimer.after(() => setToast(null), 5000)
  }
  const clearWarning = () => setWarning(null)

  const payrollVariant = variants.find(v => v.period_type === 'payroll') ?? null
  const billingVariant = variants.find(v => v.period_type === 'billing') ?? null
  const beyond12hVariant = variants.find(v => v.period_type === 'beyond_12h') ?? null

  const signatory = detachment.dmc_signatory_name ?? client.dmc_portal_signatory_name ?? null
  const periodStatusColor =
    period.status === 'closed' ? 'text-emerald-700' :
    period.status === 'open' ? 'text-amber-700' :
    'text-zinc-500'

  return (
    <div className="space-y-6">
      {/* Header */}
      <div className="rounded-lg border border-zinc-200 bg-white p-5">
        <div className="flex items-start justify-between">
          <div>
            <h1 className="text-xl font-semibold text-zinc-900">{detachment.name}</h1>
            <p className="text-sm text-zinc-500 mt-0.5">{client.name}</p>
          </div>
          <div className="text-right text-xs text-zinc-500 space-y-0.5">
            <div>
              <span className="font-mono font-medium text-zinc-700">{period.code}</span>
            </div>
            <div>{period.start} – {period.end}</div>
            <div className={`font-medium ${periodStatusColor}`}>
              Period: {period.status}
            </div>
          </div>
        </div>
        <div className="mt-3 pt-3 border-t border-zinc-100 text-xs text-zinc-500 flex flex-wrap items-center gap-x-4 gap-y-1">
          <span>
            Signature mode:{' '}
            <span className="font-medium text-zinc-700 capitalize">{client.signature_mode}</span>
          </span>
          <span>
            Signatory:{' '}
            <span className={`font-medium ${signatory ? 'text-zinc-700' : 'text-rose-600'}`}>
              {signatory ?? 'Not set'}
            </span>
          </span>
          {client.dmc_portal_email && (
            <span>
              Portal email: <span className="font-medium text-zinc-700">{client.dmc_portal_email}</span>
            </span>
          )}
          {tokenStatus && (
            <span className="text-zinc-400">
              {tokenStatus.revoked_at ? (
                <>Signing link <span className="text-rose-500 font-medium">revoked</span></>
              ) : new Date(tokenStatus.expires_at).getTime() < nowMs ? (
                <>Signing link <span className="text-zinc-500 font-medium">expired</span></>
              ) : (
                <>
                  Signing link sent
                  {' · '}
                  {tokenStatus.last_seen_at
                    ? <>last opened <span className="font-medium text-zinc-600">{relativeTime(tokenStatus.last_seen_at, nowMs)}</span></>
                    : <span className="text-zinc-400">not opened yet</span>
                  }
                </>
              )}
            </span>
          )}
        </div>
      </div>

      {/* Toast */}
      {toast && (
        <div className="rounded-md px-4 py-2 text-sm bg-emerald-50 text-emerald-800 border border-emerald-200">
          {toast}
        </div>
      )}
      {warning && (
        <div role="status" className="rounded border border-amber-200 bg-amber-50 text-amber-900 text-sm px-3 py-2">
          {warning}
        </div>
      )}

      {/* Preflight panel */}
      <div>
        <h2 className="text-sm font-semibold text-zinc-700 mb-2">Preflight checks</h2>
        <PreflightPanel preflight={preflight} />
      </div>

      {/* Payroll variant */}
      <div>
        <h2 className="text-sm font-semibold text-zinc-700 mb-2">
          Payroll DMC
          {payrollVariant?.signed_at && (
            <span className="ml-2 text-[10px] font-medium px-2 py-0.5 rounded-full bg-emerald-100 text-emerald-800 border border-emerald-200">
              Signed {payrollVariant.sign_method === 'digital' ? '(digital)' : '(paper)'}
            </span>
          )}
        </h2>
        <VariantPanel
          variant={payrollVariant}
          periodType="payroll"
          detachment={detachment}
          client={client}
          period={period}
          canWrite={canWrite}
          preflight={preflight}
          tokenStatus={tokenStatus}
          onActionSuccess={showToast}
          onActionStart={clearWarning}
        />
      </div>

      {/* Billing variant — show only if generated or canWrite */}
      {(billingVariant || canWrite) && (
        <div>
          <h2 className="text-sm font-semibold text-zinc-700 mb-2">
            Billing DMC
            {billingVariant?.signed_at && (
              <span className="ml-2 text-[10px] font-medium px-2 py-0.5 rounded-full bg-emerald-100 text-emerald-800 border border-emerald-200">
                Signed {billingVariant.sign_method === 'digital' ? '(digital)' : '(paper)'}
              </span>
            )}
          </h2>
          {billingVariant ? (
            <VariantPanel
              variant={billingVariant}
              periodType="billing"
              detachment={detachment}
              client={client}
              period={period}
              canWrite={canWrite}
              preflight={preflight}
              tokenStatus={tokenStatus}
              onActionSuccess={showToast}
              onActionStart={clearWarning}
            />
          ) : (
            <BillingGenerateButton
              detachment={detachment}
              client={client}
              period={period}
              canWrite={canWrite}
              preflight={preflight}
              onSuccess={showToast}
              onStart={clearWarning}
            />
          )}
        </div>
      )}

      {/* Beyond-12h supplement */}
      {beyond12hVariant && (
        <div>
          <h2 className="text-sm font-semibold text-zinc-700 mb-2">Beyond-12h Supplement</h2>
          <div className="rounded-lg border border-zinc-200 bg-zinc-50 p-4 space-y-2">
            <p className="text-sm text-zinc-600">
              A supplementary PDF was automatically generated for guard-days exceeding 12 hours.
            </p>
            <div className="flex gap-2">
              {beyond12hVariant.signed_pdf_url && (
                <a
                  href={beyond12hVariant.signed_pdf_url}
                  target="_blank"
                  rel="noopener noreferrer"
                  className={cn('text-sm text-blue-600 hover:underline inline-flex items-center', TAP_MD)}
                >
                  Open signed PDF
                </a>
              )}
              {beyond12hVariant.pdf_url && !beyond12hVariant.signed_pdf_url && (
                <a
                  href={beyond12hVariant.pdf_url}
                  target="_blank"
                  rel="noopener noreferrer"
                  className={cn('text-sm text-blue-600 hover:underline inline-flex items-center', TAP_MD)}
                >
                  Open PDF
                </a>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  )
}

// ─── Billing generate button (simple standalone) ──────────────────────────────

function BillingGenerateButton({
  detachment,
  client,
  period,
  canWrite,
  preflight,
  onSuccess,
  onStart,
}: {
  detachment: DetachmentProp
  client: ClientProp
  period: PeriodProp
  canWrite: boolean
  preflight: PreflightResult
  onSuccess: (msg: string, warning?: string) => void
  onStart: () => void
}) {
  const [, startTransition] = useTransition()
  const safeRefresh = useSafeRefresh()
  const [error, setError] = useState<string | null>(null)
  const [pending, setPending] = useState(false)

  const handleGenerate = () => {
    if (!preflight.canGenerate) return
    startTransition(async () => {
      setPending(true)
      setError(null)
      onStart()
      try {
        const res = await generateDmc({
          detachmentId: detachment.id,
          clientId: client.id,
          clientName: client.name,
          periodCode: period.code,
          periodStart: period.start,
          periodEnd: period.end,
          periodType: 'billing',
        })
        const owed = noteServerReached() // the action returned: an earlier rejection's refresh is owed only after a returned error
        if (!res.ok) { setError(res.error); if (owed) void safeRefresh() }
        else onSuccess('Billing DMC generated.', res.warning)
      } catch (e) {
        // A rejected action (signed out, network drop, deploy) must not leave the button disabled with no message.
        addBreadcrumbLazy('action.rejected', 'single-dmc:generate-billing')
        setError(actionFailureText(e, maybeDoneText('Generate', 'generated')))
        if (!isSignedOutRejection(e)) await safeRefresh()
      } finally {
        setPending(false)
      }
    })
  }

  if (!canWrite) return null

  return (
    <div className="space-y-2">
      {error && (
        <div className="rounded bg-rose-50 border border-rose-200 text-rose-800 text-sm px-3 py-2">
          {error}
        </div>
      )}
      <button
        type="button"
        onClick={handleGenerate}
        disabled={pending || !preflight.canGenerate}
        title={!preflight.canGenerate ? 'Period must be closed to generate.' : undefined}
        className={cn('text-sm px-3 py-1.5 rounded border border-blue-300 bg-blue-50 text-blue-800 hover:bg-blue-100 disabled:opacity-50 disabled:cursor-not-allowed', TAP_MD)}
      >
        Generate Billing DMC
      </button>
      {!preflight.canGenerate && (
        <p className="text-xs text-zinc-500">Period must be closed to generate.</p>
      )}
    </div>
  )
}
