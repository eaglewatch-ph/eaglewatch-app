// app/dashboard/admin/manhour/biometrics/[batch_id]/ReconcileQueue.tsx
'use client'

import { useState, useMemo, useTransition, useCallback, useEffect } from 'react'
import Link from 'next/link'
import { toast } from 'sonner'
import ConfirmActionDialog from '@/components/ConfirmActionDialog'
import { isNextRedirect } from '@/lib/offline/queue-handlers'
import { useDrawerFocus } from '@/lib/hooks/use-drawer-focus'
import { resolveBioViolation, bulkAcknowledgeClean, publishViolations, rerunReconciliation } from './actions'
import { CrosscheckDrilldown } from './CrosscheckDrilldown'
import { exportCrosscheckXlsx, exportCrosscheckPdf } from './export-action'
import { TYPE_LABELS, describeViolation, flattenViolationData } from '@/lib/manhour/violation-labels'
import { deriveAuditState, isOverdueSLA, slaDeadline } from '@/lib/manhour/audits'
import { cn } from '@/lib/utils'
import { TAP_MD } from '@/lib/ui/tap-target'
import { WIDE_PAGE } from '@/lib/ui/page-width'
import { useDisplayPrefs } from '@/components/settings/DisplayPrefsProvider'
import { densityPadY } from '@/lib/ui/density'
import { shareOrDownload, download } from '@/lib/share-or-download'
import { MetricHint } from '@/components/ui/MetricHint'
import { CROSSCHECK_TRENDS_PATH, biometricsForDetachmentHref } from '@/lib/manhour/biometrics-links'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'
import { actionFailureText, maybeDoneText } from '@/lib/ui/failure-text'
import { noteServerReached, useSafeRefresh } from '@/lib/ui/safe-refresh'
import { PhtDateTime } from '@/components/datetime/PhtDateTime'
import { isSignedOutRejection } from '@/lib/auth/signed-out'

type Violation = {
  id: string
  work_date: string
  shift: 'DS' | 'NS'
  violation_type: string
  violation_data: Record<string, any>
  status: 'pending' | 'acknowledged' | 'exempt' | 'escalated' | 'resolved'
  ias_id: string | null
  guard_id: string
  employees: { full_name: string; guard_code: string; position: string | null } | null
  supervisor_response: string | null
  supervisor_responded_at: string | null
}

type Unmapped = {
  id: string
  guard_code: string
  scanned_at: string
  scan_type: 'IN' | 'OUT'
  resolution_reason: 'no_employee_match' | 'ambiguous_shift' | 'employee_inactive'
  resolution_status: 'pending' | 'mapped' | 'ignored'
}

type Batch = {
  id: string
  detachment_id: string | null
  period_start: string
  period_end: string
  status: 'ingesting' | 'ready' | 'published' | 'failed'
  row_count: number
  dedup_event_count: number
  violation_count: number
  unmapped_count: number
  detachments: { name: string } | null
}

const DAR_BLIND_TYPES = ['successive_do', 'workday_pattern', 'excessive_io'] as const
const DAR_COUPLED_TYPES = ['no_time_in', 'no_time_out', 'wrong_io_setting', 'tardiness_mounting', 'tardiness_duty', 'undertime', 'relief_late_arrival', 'equitable_day_off_violation'] as const
const ALL_TYPES = [...DAR_BLIND_TYPES, ...DAR_COUPLED_TYPES]

const SEVERITY: Record<string, 'red' | 'amber' | 'neutral'> = {
  // missing/ghost scans + flipped I/O = most serious
  no_time_in: 'red', no_time_out: 'red', wrong_io_setting: 'red',
  // tardiness + undertime + coverage/equity = moderate
  tardiness_mounting: 'amber', tardiness_duty: 'amber', undertime: 'amber',
  relief_late_arrival: 'amber', equitable_day_off_violation: 'amber',
  // DAR-blind (unchanged)
  successive_do: 'neutral', workday_pattern: 'neutral', excessive_io: 'neutral',
}

const SKIP_LABELS: Record<string, string> = {
  kill_switch:     'Crosscheck is disabled (global flag off)',
  not_biometric:   'Not a biometric-configured detachment',
  not_dar_enabled: 'DAR is not enabled for this detachment',
  no_eligible_dar: 'No submitted + signed DAR for this period',
  batch_not_found: 'Batch not found',
}

type DarEntry = {
  status_code: string; time_in: string | null; time_out: string | null
  unmanned_reason: string | null; notes: string | null; photo_urls: string[]
}
type BioEvent = {
  event_type: string; in_at: string | null; out_at: string | null
  cluster_size_in: number; cluster_size_out: number
}

export default function ReconcileQueue({ batch, violations, unmapped, isStale, darByKey = {}, bioByKey = {}, slaHours = 72, reconciledAt = null, highlightViolationId = null, canEdit = false, nowMs }: {
  batch: Batch; violations: Violation[]; unmapped: Unmapped[]; isStale?: boolean;
  darByKey?: Record<string, DarEntry>; bioByKey?: Record<string, BioEvent>
  slaHours?: number; reconciledAt?: string | null; highlightViolationId?: string | null
  /** Manhour-section edit right (classification axis), computed once in
   *  page.tsx via canEditSection. Defaults to false so a missing prop fails
   *  closed. Gates every resolve / re-run / publish control; the Excel + PDF
   *  exports and Drill down stay live, since those actions are reads. */
  canEdit?: boolean
  /** Server render instant (Date.now()) — the SLA "elapsed" vs "Nh left"
   *  badge must not read the device clock during render, or the server HTML
   *  and the device clock can disagree and fail hydration (#418). */
  nowMs: number
}) {
  const safeRefresh = useSafeRefresh()
  const { tableDensity } = useDisplayPrefs()
  const padY = densityPadY(tableDensity, 'py-2')
  const [pending, startTransition] = useTransition()
  // One transition + one open flag per confirm dialog (never the page-wide `pending`,
  // which Re-run and the row Ack/Exempt buttons also drive): neither dialog can open
  // already "…ing" because another action is running.
  const [ackOpen, setAckOpen] = useState(false)
  const [ackPending, startAck] = useTransition()
  const [publishOpen, setPublishOpen] = useState(false)
  const [publishPending, startPublish] = useTransition()
  // Any write in flight locks every write control (they were all `disabled={pending}` before the dialogs got their own transitions).
  const busy = pending || ackPending || publishPending
  const [typeFilter, setTypeFilter] = useState<string | 'all' | 'clean'>('all')
  const [shiftFilter, setShiftFilter] = useState<'DS' | 'NS' | 'all'>('all')
  const [rerunMsg, setRerunMsg] = useState<string | null>(null)
  const [selectedViolation, setSelectedViolation] = useState<Violation | null>(null)
  const [exportPending, setExportPending] = useState(false)
  const [exportError, setExportError] = useState<string | null>(null)
  const [pdfPending, setPdfPending] = useState(false)
  const [pdfError, setPdfError] = useState<string | null>(null)
  const [highlightedId, setHighlightedId] = useState<string | null>(null)
  const focus = useDrawerFocus()

  // Scroll to and transiently highlight the violation row from the ?violation= deep-link.
  useEffect(() => {
    if (!highlightViolationId) return
    const el = document.getElementById('violation-' + highlightViolationId)
    if (el) {
      el.scrollIntoView({ behavior: 'smooth', block: 'center' })
      setHighlightedId(highlightViolationId)
      const timer = setTimeout(() => setHighlightedId(null), 2500)
      return () => clearTimeout(timer)
    }
  }, [highlightViolationId])
  // Stable reference — avoids the CrosscheckDrilldown useEffect([onClose]) re-running every parent render
  const closeDrilldown = useCallback(() => setSelectedViolation(null), [])

  // Restore focus to the "Drill down" button that opened the modal (shape 2: hand-rolled overlay)
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useEffect(() => { if (!selectedViolation) focus.restore() }, [selectedViolation])

  const filtered = useMemo(() => {
    let v = violations
    if (typeFilter === 'clean') return []   // "clean rows" view doesn't show violations
    if (typeFilter !== 'all') v = v.filter(x => x.violation_type === typeFilter)
    if (shiftFilter !== 'all') v = v.filter(x => x.shift === shiftFilter)
    return v
  }, [violations, typeFilter, shiftFilter])

  const typeCounts = useMemo(() => {
    const m: Record<string, number> = {}
    for (const v of violations) m[v.violation_type] = (m[v.violation_type] ?? 0) + 1
    return m
  }, [violations])

  // Fail closed before any server round-trip. Every affordance that reaches
  // these four is already hidden when !canEdit; this is the backstop, and the
  // message mirrors the one requireSectionEdit('manhour') returns.
  async function onResolve(vid: string, action: 'acknowledge' | 'exempt') {
    if (!canEdit) return
    startTransition(async () => {
      try {
        const res = await resolveBioViolation(vid, action, '')
        // The server answered; resolveBioViolation revalidates nothing, so a refresh owed by an earlier rejected call runs after a returned error
        // (the ok path refreshes below).
        const refreshOwed = noteServerReached()
        if (res.ok) await safeRefresh({ startTransition })
        else {
          alert(res.error)
          if (refreshOwed) await safeRefresh()
        }
      } catch (e) {
        if (isNextRedirect(e)) return
        addBreadcrumbLazy('action.rejected', 'biometrics-reconcile:resolve')
        // The resolve may have landed with only the response lost: show the fixed sentence and re-read once.
        toast.error(actionFailureText(e, maybeDoneText('Resolve', 'resolved')))
        if (!isSignedOutRejection(e)) await safeRefresh()
      }
    })
  }

  // The confirm buttons keep the fail-closed backstop: nothing opens without canEdit.
  function onBulkAck() {
    if (!canEdit) return
    setAckOpen(true)
  }

  function runBulkAck() {
    startAck(async () => {
      try {
        const res = await bulkAcknowledgeClean(batch.id)
        // The server answered; bulkAcknowledgeClean revalidates nothing: the ok path refreshes below, a returned error runs an owed refresh.
        const refreshOwed = noteServerReached()
        if (!res.ok) {
          toast.error(res.error)
          if (refreshOwed) await safeRefresh()
          return
        }
        // The server recomputes the clean-guard count; report ITS number, not the client's.
        const count = res.data?.count ?? 0
        if (count === 0) toast.info('No clean rows to acknowledge')
        else toast.success(`Acknowledged ${count} clean row${count === 1 ? '' : 's'}`)
        await safeRefresh({ startTransition: startAck })
      } catch (e) {
        if (isNextRedirect(e)) return
        addBreadcrumbLazy('action.rejected', 'biometrics-reconcile:acknowledge-clean')
        // The call itself rejected (network drop, deploy): the acknowledgement may already be done. The violations
        // come from props, so one refresh shows the truth.
        toast.error(actionFailureText(e, maybeDoneText('Acknowledge', 'acknowledged')))
        if (!isSignedOutRejection(e)) await safeRefresh()
      } finally {
        setAckOpen(false)
      }
    })
  }

  function onPublish() {
    if (!canEdit) return
    setPublishOpen(true)
  }

  function runPublish() {
    startPublish(async () => {
      try {
        const res = await publishViolations(batch.id)
        const refreshOwed = noteServerReached()
        if (!res.ok) {
          toast.error(res.error)
          if (refreshOwed) await safeRefresh()
          return
        }
        toast.success('Batch published')
        await safeRefresh({ startTransition: startPublish })
      } catch (e) {
        if (isNextRedirect(e)) return
        addBreadcrumbLazy('action.rejected', 'biometrics-reconcile:publish')
        // As above: the publish may have landed with only the response lost; refresh once.
        toast.error(actionFailureText(e, maybeDoneText('Publish', 'published')))
        if (!isSignedOutRejection(e)) await safeRefresh()
      } finally {
        setPublishOpen(false)
      }
    })
  }

  async function onExport() {
    setExportPending(true)
    setExportError(null)
    try {
      const res = await exportCrosscheckXlsx(batch.id)
      if (!res.ok) {
        setExportError(res.error)
        return
      }
      // Decode base64 → Blob → download
      const bytes = Uint8Array.from(atob(res.base64), (c) => c.charCodeAt(0))
      const blob = new Blob([bytes], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' })
      download(blob, res.filename)
    } catch (e) {
      if (isNextRedirect(e)) return
      // Read-only export: nothing may have landed, so no recovery refresh; fixed text only (Rule S).
      addBreadcrumbLazy('action.rejected', 'biometrics-reconcile:export-xlsx')
      setExportError(actionFailureText(e, 'Check your connection and try again.'))
    } finally {
      setExportPending(false)
    }
  }

  async function onExportPdf() {
    setPdfPending(true)
    setPdfError(null)
    try {
      const res = await exportCrosscheckPdf(batch.id)
      if (!res.ok) {
        setPdfError(res.error)
        return
      }
      const bytes = Uint8Array.from(atob(res.base64), (c) => c.charCodeAt(0))
      const blob = new Blob([bytes], { type: 'application/pdf' })
      await shareOrDownload({ blob, filename: res.filename, title: res.filename })
    } catch (e) {
      if (isNextRedirect(e)) return
      addBreadcrumbLazy('action.rejected', 'biometrics-reconcile:export-pdf')
      setPdfError(actionFailureText(e, 'Check your connection and try again.'))
    } finally {
      setPdfPending(false)
    }
  }

  function onRerun() {
    if (!canEdit) return
    startTransition(async () => {
      setRerunMsg(null)
      // rerunReconciliation no longer revalidatePaths, so this is the one repaint.
      // A re-run writes in three steps (insert, per-row updates, obsolete sweep) and
      // can throw between them — it then returns { ok:false } (or the call rejects)
      // AFTER partial writes, so both repaint. A skipped run wrote nothing: no refresh.
      try {
        const res = await rerunReconciliation(batch.id)
        // The server answered; nothing here revalidates. The ok / { ok:false } branches below repaint (awaited inside the transition); a skipped run wrote nothing, so a
        // refresh owed by an earlier rejected call runs for it.
        const refreshOwed = noteServerReached()
        if (!res.ok) {
          setRerunMsg(res.error)
          await safeRefresh({ startTransition })
        } else if (res.data?.skipped) {
          setRerunMsg(`Skipped: ${SKIP_LABELS[res.data.skipped] ?? res.data.skipped}`)
          if (refreshOwed) await safeRefresh()
        } else if (res.data) {
          const { inserted, updated, obsoleted } = res.data
          setRerunMsg(`Re-run: +${inserted} new, ${updated} updated, ${obsoleted} auto-resolved`)
          await safeRefresh({ startTransition })
        }
      } catch (e) {
        if (isNextRedirect(e)) return
        addBreadcrumbLazy('action.rejected', 'biometrics-reconcile:rerun')
        setRerunMsg(actionFailureText(e, 'Re-run failed — check your connection and try again. Some changes may already be applied.'))
        if (!isSignedOutRejection(e)) await safeRefresh()
      }
    })
  }

  return (
    <div className={cn(WIDE_PAGE, 'py-6')}>
      <h1 className="text-2xl font-bold mb-2">{batch.detachments?.name ?? 'Detachment'}</h1>
      {/* Sideways jumps: this site's other uploads (Audit ?det=) and the Trends tab. */}
      <div className="mb-2 flex flex-wrap items-center gap-x-3 text-xs">
        {batch.detachment_id && biometricsForDetachmentHref(batch.detachment_id) && (
          <Link href={biometricsForDetachmentHref(batch.detachment_id)!} className={cn('inline-flex items-center text-indigo-600 hover:underline', TAP_MD)}>
            All uploads for this detachment
          </Link>
        )}
        <Link href={CROSSCHECK_TRENDS_PATH} className={cn('inline-flex items-center text-indigo-600 hover:underline', TAP_MD)}>
          Violation trends
        </Link>
      </div>
      <p className="text-stone-600 text-sm mb-4">
        Period {batch.period_start} → {batch.period_end} · Status: <span className="font-medium">{batch.status}</span>
      </p>

      {/* Summary strip */}
      <div className="grid grid-cols-5 gap-3 mb-5">
        <Stat
          label="Raw scans"
          value={batch.row_count}
          hint={[
            'Every line the biometric machine’s file produced for this upload, before any tidying up.',
            'A fingerprint reader fires several times for one touch, so this is always far larger than the number of real ins and outs. Lines the parser could not read are not included.',
          ]}
        />
        <Stat
          label="Deduped events"
          value={batch.dedup_event_count}
          hint={[
            'The real ins and outs left after repeat taps are collapsed and each IN is paired with its OUT.',
            'Scans that could not be tied to a guard, and events that could not be placed on a shift, are not in this number — they are in Unmapped beside it. It is recorded at upload and does not change when reconciliation is re-run.',
          ]}
        />
        <Stat
          label="Violations"
          value={batch.violation_count}
          hint={[
            'Every discrepancy Crosscheck has found for this site and this period.',
            'It covers the whole period rather than just this upload, so re-uploading the same dates does not double it. It also includes violations already acknowledged, exempted, escalated or resolved — it is not a count of outstanding work.',
          ]}
        />
        <Stat
          label="Unmapped"
          value={batch.unmapped_count}
          accent={batch.unmapped_count > 0 ? 'amber' : undefined}
          hint={[
            'ID numbers used in the file that match no guard on record, plus events that could not be placed on a shift.',
            'Frozen at the moment of upload — it does not fall as rows are resolved. The unmapped scans list further down the page is the live count, so the two are meant to differ once someone starts clearing them.',
          ]}
        />
        {/* "Period days" deliberately carries no hint — a calendar span whose
            label is already its definition. */}
        <Stat label="Period days" value={daysBetween(batch.period_start, batch.period_end)} />
      </div>

      {/* I4: stale indicator — shown when DAR entries changed since the last Crosscheck run */}
      {isStale && (
        <div className="flex items-center gap-3 mb-4 px-4 py-3 rounded-lg bg-amber-50 border border-amber-200 text-amber-800 text-sm">
          <span>DAR entries changed since the last Crosscheck run — re-run reconciliation to refresh.</span>
          {canEdit && <button
            onClick={onRerun}
            disabled={busy}
            className={cn('shrink-0 px-3 py-1 text-xs font-medium bg-amber-100 text-amber-900 border border-amber-300 rounded hover:bg-amber-200 disabled:opacity-50', TAP_MD)}
          >
            {pending ? 'Running…' : 'Re-run reconciliation'}
          </button>}
        </div>
      )}

      {/* Filter chips */}
      <div className="flex flex-wrap gap-2 mb-4 items-center">
        <Chip selected={typeFilter==='all'} onClick={() => setTypeFilter('all')}>All ({violations.length})</Chip>
        {ALL_TYPES.map(t => (
          <Chip key={t} selected={typeFilter===t} onClick={() => setTypeFilter(t)} severity={SEVERITY[t]} count={typeCounts[t] ?? 0}>{TYPE_LABELS[t]} ({typeCounts[t] ?? 0})</Chip>
        ))}
        <div className="w-px h-5 bg-stone-300 mx-1" />
        <Chip selected={shiftFilter==='DS'} onClick={() => setShiftFilter(shiftFilter==='DS' ? 'all' : 'DS')}>DS</Chip>
        <Chip selected={shiftFilter==='NS'} onClick={() => setShiftFilter(shiftFilter==='NS' ? 'all' : 'NS')}>NS</Chip>
      </div>

      {/* Action bar. Acknowledge / Re-run / Publish are writes (all gated on
          requireSectionEdit('manhour') server-side) so they drop out for a
          read-only classification; the two exports are reads and stay. */}
      <div className="flex flex-wrap gap-2 mb-1 items-center">
        {canEdit && (
          <>
            <button onClick={onBulkAck} disabled={busy} className={cn('px-3 py-1.5 text-sm bg-emerald-100 text-emerald-800 rounded hover:bg-emerald-200 disabled:opacity-50', TAP_MD)}>
              Acknowledge all clean
            </button>
            <button onClick={onRerun} disabled={busy} className={cn('px-3 py-1.5 text-sm bg-stone-100 text-stone-700 rounded hover:bg-stone-200 disabled:opacity-50', TAP_MD)}>
              {pending ? 'Running…' : 'Re-run reconciliation'}
            </button>
          </>
        )}
        <button onClick={onExport} disabled={exportPending} className={cn('px-3 py-1.5 text-sm bg-emerald-600 text-white rounded hover:bg-emerald-700 disabled:opacity-50', TAP_MD)}>
          {exportPending ? 'Exporting…' : 'Export all (Excel)'}
        </button>
        <button onClick={onExportPdf} disabled={pdfPending} className={cn('px-3 py-1.5 text-sm bg-emerald-700 text-white rounded hover:bg-emerald-800 disabled:opacity-50', TAP_MD)}>
          {pdfPending ? 'Generating PDF…' : 'Export (PDF)'}
        </button>
        {canEdit && batch.status === 'ready' && (
          <button onClick={onPublish} disabled={busy} className={cn('px-3 py-1.5 text-sm bg-blue-600 text-white rounded hover:bg-blue-700 disabled:opacity-50', TAP_MD)}>
            Publish batch
          </button>
        )}
        {!canEdit && (
          <span className="text-xs text-stone-500 italic">
            Read-only access for your classification — exports only.
          </span>
        )}
        {/* DAR cross-link — jump to the DAR dashboard scoped to this detachment + period */}
        {batch.detachment_id && (
          <Link
            href={`/dashboard/admin/manhour/dar?detachment=${batch.detachment_id}&date=${batch.period_start}`}
            className={cn('px-3 py-1.5 text-sm text-blue-700 border border-blue-200 bg-blue-50 rounded hover:bg-blue-100 inline-flex items-center', TAP_MD)}
            target="_blank"
            rel="noreferrer"
          >
            View DAR ↗
          </Link>
        )}
      </div>
      {rerunMsg && (
        <p className="text-xs text-stone-600 mb-3 pl-1">{rerunMsg}</p>
      )}
      {exportError && (
        <p className="text-xs text-rose-600 mb-3 pl-1">Export failed: {exportError}</p>
      )}
      {pdfError && (
        <p className="text-xs text-rose-600 mb-3 pl-1">PDF export failed: {pdfError}</p>
      )}

      {/* Violation table */}
      <table className="w-full text-sm">
        <thead className="bg-stone-50 border-b border-stone-200 text-left">
          <tr>
            <th className={`px-2 ${padY}`}>Guard</th>
            <th className={`px-2 ${padY}`}>Date</th>
            <th className={`px-2 ${padY}`}>Shift</th>
            <th className={`px-2 ${padY}`}>Type</th>
            <th className={`px-2 ${padY}`}>Detail</th>
            <th className={`px-2 ${padY}`}>Status</th>
            <th className={`px-2 ${padY}`}>Action</th>
          </tr>
        </thead>
        <tbody>
          {filtered.map(v => (
            <tr key={v.id} id={`violation-${v.id}`} className={cn('border-b border-stone-100', highlightedId === v.id && 'ring-2 ring-amber-400 ring-offset-1 bg-amber-50')}>
              <td className={`px-2 ${padY}`}>
                <div className="font-medium">{v.employees?.full_name ?? '—'}</div>
                <div className="text-xs text-stone-500">{v.employees?.guard_code ?? '—'} · {v.employees?.position ?? '—'}</div>
              </td>
              <td className={`px-2 ${padY} whitespace-nowrap`}>{v.work_date}</td>
              <td className={`px-2 ${padY}`}><span className="px-1.5 py-0.5 rounded text-xs bg-stone-100">{v.shift}</span></td>
              <td className={`px-2 ${padY}`}>{TYPE_LABELS[v.violation_type] ?? v.violation_type}</td>
              <td className={`px-2 ${padY} text-xs text-stone-600 max-w-md truncate`} title={flattenViolationData(v.violation_data)}>{describeViolation(v.violation_type, v.violation_data)}</td>
              <td className={`px-2 ${padY}`}>
                <span className={`px-1.5 py-0.5 rounded text-xs ${
                  v.status === 'pending' ? 'bg-amber-100 text-amber-800' :
                  v.status === 'escalated' ? 'bg-rose-100 text-rose-800' :
                  'bg-stone-100 text-stone-700'
                }`}>{v.status}</span>
                {v.status === 'pending' && (() => {
                  const state = deriveAuditState({ status: v.status, supervisor_response: v.supervisor_response })
                  const now = new Date(nowMs)
                  const overdue = isOverdueSLA(reconciledAt, slaHours, state, now)
                  if (state === 'awaiting_supervisor') {
                    if (overdue) {
                      return (
                        <div className="mt-1 px-1.5 py-0.5 rounded text-xs bg-rose-50 text-rose-700 border border-rose-200 whitespace-nowrap">
                          no response — SLA elapsed
                        </div>
                      )
                    }
                    if (reconciledAt) {
                      const deadlineMs = new Date(slaDeadline(reconciledAt, slaHours)).getTime()
                      const hoursLeft = Math.max(0, Math.round((deadlineMs - now.getTime()) / 3_600_000))
                      return (
                        <div className="mt-1 px-1.5 py-0.5 rounded text-xs bg-stone-50 text-stone-500 border border-stone-200 whitespace-nowrap">
                          awaiting response · {hoursLeft}h left
                        </div>
                      )
                    }
                    // reconciledAt is null — violations exist but this batch has not yet
                    // been reconciled, so the SLA clock hasn't started.
                    return (
                      <div className="mt-1 px-1.5 py-0.5 rounded text-xs bg-stone-50 text-stone-400 border border-stone-200 whitespace-nowrap">
                        not yet reconciled
                      </div>
                    )
                  }
                  return null
                })()}
                {v.supervisor_response && (
                  <div className="mt-1.5 max-w-xs rounded bg-blue-50 border border-blue-200 px-2 py-1">
                    <div className="text-[10px] font-semibold text-blue-600 uppercase tracking-wide mb-0.5">Supervisor says:</div>
                    <div className="text-xs text-blue-900 whitespace-pre-wrap">{v.supervisor_response}</div>
                    {v.supervisor_responded_at && (
                      <div className="text-[10px] text-blue-400 mt-0.5"><PhtDateTime value={new Date(v.supervisor_responded_at)} preset="short" /></div>
                    )}
                  </div>
                )}
              </td>
              <td className={`px-2 ${padY} space-x-1`}>
                <button
                  onClick={(e) => { focus.captureTrigger(e.currentTarget); setSelectedViolation(v) }}
                  className={cn('text-xs px-2 py-0.5 bg-blue-50 text-blue-700 border border-blue-200 rounded hover:bg-blue-100', TAP_MD)}
                >
                  Drill down
                </button>
                {/* Ack / Exempt / Escalate are writes. "View IAS" is a read
                    link and survives; the Escalate link does not, because the
                    page it opens files the IAS record on render. */}
                {v.status === 'pending' && (
                  <>
                    {canEdit && (
                      <>
                        <button onClick={() => onResolve(v.id, 'acknowledge')} disabled={busy} className={cn('text-xs px-2 py-0.5 bg-emerald-100 text-emerald-800 rounded hover:bg-emerald-200 disabled:opacity-50', TAP_MD)}>Ack</button>
                        <button onClick={() => onResolve(v.id, 'exempt')} disabled={busy} className={cn('text-xs px-2 py-0.5 bg-stone-100 text-stone-700 rounded hover:bg-stone-200 disabled:opacity-50', TAP_MD)}>Exempt</button>
                      </>
                    )}
                    {v.ias_id ? (
                      <Link href={`/dashboard/admin/discipline-cases#${v.ias_id}`} className={cn('text-xs px-2 py-0.5 bg-rose-100 text-rose-800 rounded hover:bg-rose-200 inline-flex items-center', TAP_MD)}>View IAS</Link>
                    ) : (
                      canEdit && <Link href={`/dashboard/admin/manhour/biometrics/${batch.id}/escalate/${v.id}`} className={cn('text-xs px-2 py-0.5 bg-rose-100 text-rose-800 rounded hover:bg-rose-200 inline-flex items-center', TAP_MD)}>Escalate</Link>
                    )}
                  </>
                )}
                {v.status === 'escalated' && v.ias_id && (
                  <Link href={`/dashboard/admin/discipline-cases#${v.ias_id}`} className={cn('text-xs text-blue-700 hover:underline inline-flex items-center', TAP_MD)}>View IAS</Link>
                )}
              </td>
            </tr>
          ))}
          {filtered.length === 0 && (
            <tr><td colSpan={7} className="p-8 text-center text-stone-500">No violations match the filters.</td></tr>
          )}
        </tbody>
      </table>

      {/* Unmapped panel (collapsed by default) */}
      {unmapped.length > 0 && (
        <details className="mt-6 border border-stone-200 rounded">
          <summary className="cursor-pointer p-3 bg-amber-50 text-amber-900 font-medium">
            {unmapped.length} unmapped scans (click to expand)
          </summary>
          <div className="p-3 text-xs">
            See <Link href={`/dashboard/admin/manhour/biometrics/${batch.id}/unmapped`} className={cn('text-blue-700 hover:underline inline-flex items-center md:inline', TAP_MD)}>UnmappedScanResolver</Link> to map them. (Resolver UI ships in Task 24.)
          </div>
        </details>
      )}

      {/* CrosscheckDrilldown modal */}
      {selectedViolation && (
        <CrosscheckDrilldown
          guardName={selectedViolation.employees?.full_name ?? selectedViolation.guard_id}
          workDate={selectedViolation.work_date}
          shift={selectedViolation.shift}
          violationType={selectedViolation.violation_type}
          violationData={selectedViolation.violation_data}
          dar={darByKey[`${selectedViolation.guard_id}|${selectedViolation.work_date}|${selectedViolation.shift}`] ?? null}
          bio={bioByKey[`${selectedViolation.guard_id}|${selectedViolation.work_date}|${selectedViolation.shift}`] ?? null}
          onClose={closeDrilldown}
        />
      )}

      <ConfirmActionDialog
        open={ackOpen}
        onOpenChange={setAckOpen}
        title="Acknowledge all clean rows?"
        description="The acknowledgement is recorded in the audit log."
        confirmLabel="Acknowledge"
        pendingLabel="Acknowledging…"
        pending={ackPending}
        onConfirm={runBulkAck}
      />
      <ConfirmActionDialog
        open={publishOpen}
        onOpenChange={setPublishOpen}
        title="Publish this batch?"
        description="Once published, the violations become read-only and propagate to discipline-cases."
        confirmLabel="Publish"
        pendingLabel="Publishing…"
        pending={publishPending}
        onConfirm={runPublish}
      />
    </div>
  )
}

function Stat({ label, value, accent, hint }: {
  label: string
  value: number
  accent?: 'amber' | 'rose'
  /** Plain-language "what this actually counts" note, one string per
   *  paragraph — rendered as the ⓘ beside the label. */
  hint?: string[]
}) {
  return (
    <div className={`border border-stone-200 rounded p-3 ${accent === 'amber' ? 'bg-amber-50' : accent === 'rose' ? 'bg-rose-50' : 'bg-white'}`}>
      {/* The tile is not a link, so the ⓘ needs no stretched-link work — it
          simply flows inside the label's own text run. */}
      <div className="text-xs text-stone-500 uppercase tracking-wide">
        {label}
        {hint && <MetricHint label={label} paragraphs={hint} />}
      </div>
      <div className="text-2xl font-semibold">{value.toLocaleString()}</div>
    </div>
  )
}

function Chip({ children, selected, onClick, severity, count }: {
  children: React.ReactNode
  selected: boolean
  onClick: () => void
  severity?: 'red' | 'amber' | 'neutral'
  count?: number
}) {
  let unselectedCls = 'bg-white border-stone-300 text-stone-700 hover:bg-stone-50'
  if (!selected && count && count > 0 && severity) {
    if (severity === 'red') unselectedCls = 'bg-rose-50 border-rose-200 text-rose-700 hover:bg-rose-100'
    else if (severity === 'amber') unselectedCls = 'bg-amber-50 border-amber-200 text-amber-700 hover:bg-amber-100'
  }
  return (
    <button onClick={onClick} className={cn(`px-2.5 py-1 text-xs rounded-full border ${
      selected ? 'bg-blue-600 border-blue-600 text-white' : unselectedCls
    }`, TAP_MD)}>{children}</button>
  )
}

function daysBetween(a: string, b: string): number {
  const t1 = Date.UTC(Number(a.slice(0,4)), Number(a.slice(5,7))-1, Number(a.slice(8,10)))
  const t2 = Date.UTC(Number(b.slice(0,4)), Number(b.slice(5,7))-1, Number(b.slice(8,10)))
  return Math.floor((t2 - t1) / 86_400_000) + 1
}
