'use client'

import { useEffect, useState, useTransition, type ReactNode } from 'react'
import { noteServerReached, useSafeRefresh } from '@/lib/ui/safe-refresh'
import Link from 'next/link'
import { Button, buttonVariants } from '@/components/ui/button'
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert'
import { EmptyState } from '@/components/ui/empty-state'
import { Input } from '@/components/ui/input'
import { Panel } from '@/components/ui/panel'
import { StatusChip } from '@/components/ui/status-chip'
import ConfirmActionDialog from '@/components/ConfirmActionDialog'
import ResponsiveTable, { type RTColumn } from '@/components/cards/responsive-table'
import { OctagonAlert, TriangleAlert } from 'lucide-react'
import type { DueItem } from '@/lib/awol/batch-due'
import { rbtdStatusShortLabel } from '@/lib/movements/links'
import { PhoneNumber } from '@/components/PhoneNumber'
import { TAP_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'
import {
  createOrGetBatch,
  generateBatchLetters,
  approveBatch,
  getSignedLetterUrl,
  encodeRegistryReceipts,
  type GenerateBatchLettersFailure,
} from './actions'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'
import { BatchStatusChip } from './BatchStatusChip'
import { addDaysPHT } from '@/lib/datetime/pht'
import { actionFailureText, loadFailedText, maybeDoneText } from '@/lib/ui/failure-text'
import { isSignedOutRejection } from '@/lib/auth/signed-out'
import { isNextRedirect } from '@/lib/offline/queue-handlers'
import { openPendingTab } from '@/lib/ui/new-tab-fallback'

type BatchStatus = 'draft' | 'approved' | 'printed' | 'cancelled'

type NoticeRow = {
  noticeId: string
  caseId: string
  pdfPath: string | null
  sequence: number
  employeeName: string
  guardCode: string
  detachmentName: string
  addressSnapshot: string | null
  approvedAt: string | null
  dateSent: string | null
  registryReceiptNo: string | null
}

/** A re-mail rider (PR8) attached to this batch — plain data flattened server-side. */
type RiderRow = {
  remailId: string
  noticeId: string
  sequence: number | null
  caseId: string
  guardName: string
  guardCode: string
  pdfPath: string | null
  registryReceiptNo: string | null
  remailedAt: string | null
}

type Props = {
  batchId: string | null           // null = no batch created yet this week
  weekOf: string
  batchStatus: BatchStatus | null  // null when batchId is null
  dueItems: DueItem[]
  generatedNotices: NoticeRow[]
  postageCount: number
  postageTotal: number
  transmittalPath: string | null
  /** Advisory only — guards due this week who have an open RBTD (may be about to return). */
  pendingRbtds: Record<string, { id: string; reviewStatus: string }>
  /** Re-mail riders (PR8) attached to this batch. */
  riders: RiderRow[]
  /** Count of active queued re-mails on open cases that would ride this
   *  batch — enables Start/Generate/Approve on a riders-only week, even
   *  before any rider is attached. */
  ridersDue: number
  /** Deployment edit right (page: canEditSection(access, 'deployment')). Hides the
   *  start / generate / approve / save-receipts controls for view-only admins;
   *  every action behind them already refuses via requireAdminSectionEdit. */
  canEdit: boolean
}

/** Prefix distinguishing a rider's `receipts` state key from a notice's plain noticeId. */
const REMAIL_KEY_PREFIX = 'remail:'

const SEQ_LABEL: Record<number, string> = { 1: '1st', 2: '2nd', 3: '3rd', 4: '4th (final)' }

/** The on-screen words for what a due letter is missing (DueItem.missingFields keeps the field names: Active and the CSV read them). */
const MISSING_LABEL: Record<string, string> = { ao_control_no: 'No order number', last_duty_date: 'No last duty date' }

/** One row of the due-letters table: a due guard or a re-mail going out with this batch. */
type ListRow = {
  key: string
  name: string
  code: string
  phone: string | null
  detachment: string
  sequence: number | null
  isRider: boolean
  employeeId: string | null
  missingFields: string[]
  pdfPath: string | null
}

/** One row of the receipts table: a sent letter or a re-mail, keyed like `receipts`. */
type ReceiptRow = { key: string; sequence: number | null; isRider: boolean; name: string; code: string }

export function BatchClient({
  batchId, weekOf, batchStatus, dueItems, generatedNotices,
  postageCount, postageTotal, transmittalPath, pendingRbtds, riders, ridersDue, canEdit,
}: Props) {
  const safeRefresh = useSafeRefresh()
  const [isPending, startTransition] = useTransition()
  const [status, setStatus] = useState<string | null>(null)
  const [generatedResults, setGeneratedResults] = useState<{ generated: number; failed: GenerateBatchLettersFailure[] } | null>(null)
  // What an action's own result said (a batch just created / approved / printed), kept until the props catch up. The authoritative props win once
  // they say approved / printed (derived below, not synced by an effect): after a lost approval response a refresh brings the approved props and
  // the screen must follow them, not stay on the draft this component last saw.
  const [localBatchId, setLocalBatchId] = useState<string | null>(null)
  const [localBatchStatus, setLocalBatchStatus] = useState<BatchStatus | null>(null)
  const [localGeneratedCount, setLocalGeneratedCount] = useState<number | null>(null)
  const activeBatchId = batchId ?? localBatchId
  const activeBatchStatus: BatchStatus | null =
    batchStatus === 'printed' || localBatchStatus === 'printed' ? 'printed'
      : batchStatus === 'approved' ? 'approved'
        : localBatchStatus ?? batchStatus
  const [approveOpen, setApproveOpen] = useState(false)
  const [retryPartialOpen, setRetryPartialOpen] = useState(false)
  const [receipts, setReceipts] = useState<Record<string, string>>(() =>
    Object.fromEntries([
      ...generatedNotices.map((n) => [n.noticeId, n.registryReceiptNo ?? '']),
      ...riders.map((r) => [`${REMAIL_KEY_PREFIX}${r.remailId}`, r.registryReceiptNo ?? '']),
    ]),
  )
  const [encodeMsg, setEncodeMsg] = useState<string | null>(null)

  // handleGenerate/handleApprove refresh server props via the safe refresh instead
  // of location.reload() (so the local status message + generatedResults error list
  // survive) — but that means `receipts` (seeded once at mount) never re-runs its
  // initializer for notice rows that show up in a later `generatedNotices` prop.
  // Merge in any new noticeIds here without clobbering values the officer already typed.
  useEffect(() => {
    setReceipts((prev) => {
      let changed = false
      const next = { ...prev }
      for (const n of generatedNotices) {
        if (!(n.noticeId in next)) {
          next[n.noticeId] = n.registryReceiptNo ?? ''
          changed = true
        }
      }
      for (const r of riders) {
        const key = `${REMAIL_KEY_PREFIX}${r.remailId}`
        if (!(key in next)) {
          next[key] = r.registryReceiptNo ?? ''
          changed = true
        }
      }
      return changed ? next : prev
    })
  }, [generatedNotices, riders])

  // The Generate handlers seed localGeneratedCount from their own result; once a refresh has landed (new `generatedNotices` props) the server's
  // due-only count is authoritative again, so the local one is dropped (it would otherwise win over a fresher server count forever).
  useEffect(() => { setLocalGeneratedCount(null) }, [generatedNotices])

  // Split Generate failures into two groups: partial-address skips (amber,
  // recoverable via "generate anyway") vs everything else (red, hard error —
  // e.g. missing last_duty_date, storage upload failure).
  const partialFailures = generatedResults?.failed.filter((f) => f.partialAddress) ?? []
  const otherFailures = generatedResults?.failed.filter((f) => !f.partialAddress) ?? []

  const isApproved = activeBatchStatus === 'approved' || activeBatchStatus === 'printed'
  // Due-only count — re-mail riders must NEVER satisfy the "all due letters
  // generated" gate. `localGeneratedCount` is seeded with due-only totals
  // (generated − riders) by the Generate handlers; the server-refetch fallback
  // counts the current due cases that have a notice WITH a PDF (a notice row is inserted before its PDF is rendered and
  // stays when the PDF fails, so a bare row count would open Approve after a failed Generate). Riders arrive in the separate `riders` prop.
  const serverGeneratedCount = dueItems.filter((item) =>
    generatedNotices.some((n) => n.pdfPath && n.caseId === item.caseId && n.sequence === item.nextSequence)).length
  const effectiveGeneratedCount = localGeneratedCount ?? serverGeneratedCount
  // All due letters generated AND there is at least one thing ready to
  // approve — due letters, or a rider whose PDF has been generated. For a
  // riders-only week, dueItems=0 makes the first clause trivially true, and
  // the second clause enables Approve once the rider PDF exists.
  const allGenerated =
    effectiveGeneratedCount >= dueItems.length &&
    (dueItems.length > 0 || riders.some((r) => r.pdfPath))
  const hasAnyPdf = generatedNotices.some((n) => n.pdfPath) || riders.some((r) => r.pdfPath)
  const mailByDate = (() => {
    const d = new Date(addDaysPHT(weekOf, 4) + 'T12:00:00Z')
    return d.toLocaleDateString('en-PH', { month: 'short', day: 'numeric', timeZone: 'UTC' })
  })()

  function handleStartBatch() {
    setStatus(null)
    startTransition(async () => {
      try {
        const r = await createOrGetBatch()
        // Reached the server; this action does not revalidate, so run a refresh an earlier rejected attempt owed.
        const owed = noteServerReached()
        if (!r.ok) { setStatus(`Failed: ${r.error}`); if (owed) await safeRefresh(); return }
        setLocalBatchId(r.data?.batchId ?? null)
        setStatus('Batch created. Review the list and click Generate.')
        if (owed) await safeRefresh()
      } catch (e) {
        // Inside a transition a rethrow would reach the error boundary: a redirect just ends it; any other rejection may have created the batch
        // with only the response lost, so say so (fixed text), leave a breadcrumb and re-read once (none when signed out: it would hit /login).
        if (isNextRedirect(e)) return
        addBreadcrumbLazy('action.rejected', 'awol-batch:create')
        setStatus(actionFailureText(e, maybeDoneText('Start batch', 'created')))
        if (!isSignedOutRejection(e)) await safeRefresh()
      }
    })
  }

  function handleGenerate() {
    if (!activeBatchId) return
    setStatus(null)
    startTransition(async () => {
      let signedOut = false
      try {
        const r = await generateBatchLetters(activeBatchId!)
        noteServerReached() // the repaint below covers any refresh an earlier failure still owed
        if (!r.ok) { setStatus(`Generate failed: ${r.error}`); return }
        if (r.data) {
          // Due-only: exclude re-mail riders from the approve-enable gate.
          setLocalGeneratedCount(r.data.generated - r.data.riders)
        }
        setGeneratedResults(r.data ?? null)
        setStatus(r.data?.failed.length ? `Generated ${r.data.generated} — ${r.data.failed.length} failed` : `Generated ${r.data?.generated} letters.`)
      } catch (e) {
        signedOut = isSignedOutRejection(e)
        addBreadcrumbLazy('action.rejected', 'awol-batch:generate')
        // generateBatchLetters can reject mid-loop (render/storage/timeout) after
        // earlier letters' notice rows + PDFs were already written.
        setStatus(actionFailureText(e, 'Generate failed — check your connection and try again. Some letters may already be generated.'))
      } finally {
        // The action no longer revalidatePaths, so this is the one repaint — after
        // EVERY settled attempt (ok, returned error, rejection), exactly once per
        // click. A safe refresh (not location.reload()) so the server re-fetches
        // generatedNotices with their new pdfPath (lets officers preview letters
        // before approving) while the status message + generatedResults error
        // list above — local state, not server props — survive the refresh.
        // After a rejection the repaint is the safe refresh (inside the transition,
        // so the buttons stay locked until it is decided): an unreachable server
        // skips it and says so instead of hard-reloading the page.
        if (signedOut) { /* signed out: nothing was written, and a re-read would redirect to /login */ } else await safeRefresh()
      }
    })
  }

  function handleGenerateAnyway() {
    setRetryPartialOpen(false)
    if (!activeBatchId) return
    const caseIds = partialFailures.map((f) => f.caseId)
    if (caseIds.length === 0) return
    setStatus(null)
    startTransition(async () => {
      let signedOut = false
      try {
        const r = await generateBatchLetters(activeBatchId!, { allowPartialAddress: true, onlyCaseIds: caseIds })
        noteServerReached() // the repaint below covers any refresh an earlier failure still owed
        if (!r.ok) { setStatus(`Generate failed: ${r.error}`); return }
        if (r.data) {
          // Due-only: exclude re-mail riders regenerated by this retry from the gate.
          setLocalGeneratedCount((prev) => (prev ?? serverGeneratedCount) + (r.data!.generated - r.data!.riders))
          // Merge: drop the retried case IDs from the prior failed list (they
          // either succeeded or moved to a new failure below), then append
          // whatever the retry itself reports as still-failed.
          setGeneratedResults((prev) => {
            const remaining = (prev?.failed ?? []).filter((f) => !caseIds.includes(f.caseId))
            return {
              generated: (prev?.generated ?? 0) + r.data!.generated,
              failed: [...remaining, ...r.data!.failed],
            }
          })
          setStatus(
            r.data.failed.length
              ? `Generated ${r.data.generated} more — ${r.data.failed.length} still failed.`
              : `Generated ${r.data.generated} more letter(s).`,
          )
        }
      } catch (e) {
        signedOut = isSignedOutRejection(e)
        addBreadcrumbLazy('action.rejected', 'awol-batch:generate-anyway')
        setStatus(actionFailureText(e, 'Generate failed — check your connection and try again. Some letters may already be generated.'))
      } finally {
        // One repaint after every settled attempt (see handleGenerate) so
        // pdfPath/View PDF links for the newly-generated notices come back.
        // A rejection repaints through the safe refresh (see handleGenerate).
        if (signedOut) { /* signed out: nothing was written, and a re-read would redirect to /login */ } else await safeRefresh()
      }
    })
  }

  function handleApprove() {
    setApproveOpen(false)
    setStatus(null)
    startTransition(async () => {
      let signedOut = false
      try {
        const r = await approveBatch(activeBatchId!)
        noteServerReached() // the repaint below covers any refresh an earlier failure still owed
        if (!r.ok) { setStatus(`Approve failed: ${r.error}`); return }
        setLocalBatchStatus('approved')
        const d = r.data
        // Nothing confirmed, yet the batch was kept because a letter may be recorded in it: "0 ready to print" would read as nothing to mail.
        let msg = d?.unknownOutcome && !d.approved && !d.remailed
          ? 'Batch approved, but no letter could be confirmed. Any letter still listed in this batch was recorded and needs mailing.'
          : `Batch approved — ${d?.approved ?? 0} letter(s) ready to print${d?.remailed ? `, ${d.remailed} re-mailed` : ''}.`
        if (d?.deferred) msg += ` ${d.deferred} deferred (no mailing address/PDF — fix it, then Generate again).`
        if (d?.failed) msg += ` ${d.failed} could not be sent (movement error) and will re-appear next batch.`
        if (d?.unknownOutcome) msg += ` ${d.unknownOutcome} could not be confirmed (outcome unknown) and are re-checked before the next batch files them.`
        if (d?.offRampedLate) msg += ` ${d.offRampedLate} guard(s) returned or were cleared while the batch was being approved; no letter was sent for them.`
        if (d?.disciplineFiled) msg += ` ${d.disciplineFiled} discipline case(s) filed.`
        if (d?.disciplineFailed) msg += ` ${d.disciplineFailed} discipline filing(s) failed — use "File discipline case" on the Resolved tab.`
        setStatus(msg)
      } catch (e) {
        signedOut = isSignedOutRejection(e)
        addBreadcrumbLazy('action.rejected', 'awol-batch:approve')
        // A lost response after some letters were sent + movements filed.
        setStatus(actionFailureText(e, 'Approve failed — check your connection and try again. Some letters may already be sent.'))
      } finally {
        // One repaint after EVERY settled attempt: an interrupted approval
        // ({ ok:false }) or a rejection has already sent some letters, so postage
        // count/total and the View PDF links must come back from the server.
        // A safe refresh (not location.reload()) so the status message set
        // above survives (a full reload would wipe it). The repaint goes
        // through the safe refresh (see handleGenerate).
        if (signedOut) { /* signed out: nothing was written, and a re-read would redirect to /login */ } else await safeRefresh()
      }
    })
  }

  async function viewLetter(pdfPath: string) {
    const tab = openPendingTab() // inside the click, before the signing call (a late window.open is dropped by the pop-up blocker)
    try {
      const url = await getSignedLetterUrl(pdfPath)
      // Reached the server; nothing was written, so only a refresh an earlier rejected attempt owed is run.
      if (noteServerReached()) void safeRefresh()
      tab.show(url, 'Could not retrieve the letter. Try again.')
    } catch (e) {
      // A read: nothing was written, so no refresh. Read-failure wording (a signed-out rejection gets the signed-out note).
      if (isNextRedirect(e)) return
      addBreadcrumbLazy('action.rejected', 'awol-batch:view-letter')
      setStatus(actionFailureText(e, loadFailedText('the letter')))
    } finally { tab.cancel() }
  }

  function handleSaveReceipts() {
    if (!activeBatchId) return
    setEncodeMsg(null)
    const entries = Object.entries(receipts).map(([key, receiptNo]) =>
      key.startsWith(REMAIL_KEY_PREFIX)
        ? { remailId: key.slice(REMAIL_KEY_PREFIX.length), receiptNo }
        : { noticeId: key, receiptNo },
    )
    startTransition(async () => {
      try {
        const r = await encodeRegistryReceipts(activeBatchId!, entries)
        // Reached the server. A returned error revalidates nothing, so an owed refresh runs then.
        const owed = noteServerReached()
        if (!r.ok) { setEncodeMsg(`Save failed: ${r.error}`); if (owed) await safeRefresh(); return }
        const regen = r.data?.transmittalRegenerated
        if (regen) setLocalBatchStatus('printed')
        setEncodeMsg(
          `Saved ${r.data?.updated ?? 0} receipt(s).` +
          (regen ? ' Mailing list regenerated.' : (r.data?.updated ? ' (Mailing list update failed — try again.)' : '')),
        )
        // An ok save that wrote something revalidates the batch pages itself (the one repaint owner, and it covers an owed refresh); a no-op ok
        // (nothing to save) revalidates nothing, so only then does an owed refresh run here.
        if (owed && !r.data?.updated) await safeRefresh()
      } catch (e) {
        // The call rejected: the receipts may have been saved with only the response lost. Typed receipts stay in the inputs (local state);
        // fixed text, a breadcrumb and one re-read (none when signed out).
        if (isNextRedirect(e)) return
        addBreadcrumbLazy('action.rejected', 'awol-batch:encode-receipts')
        setEncodeMsg(actionFailureText(e, maybeDoneText('Save', 'saved')))
        if (!isSignedOutRejection(e)) await safeRefresh()
      }
    })
  }

  // Due guards first, then the re-mails going out with this batch.
  const listRows: ListRow[] = [
    ...dueItems.map((item) => ({
      key: item.caseId,
      name: item.employeeName,
      code: item.guardCode,
      phone: item.contactNumber ?? null,
      detachment: item.detachmentName,
      sequence: item.nextSequence as number | null,
      isRider: false,
      employeeId: item.employeeId as string | null,
      missingFields: item.missingFields,
      pdfPath: generatedNotices.find((n) => n.caseId === item.caseId && n.sequence === item.nextSequence)?.pdfPath ?? null,
    })),
    ...riders.map((rider) => ({
      key: `${REMAIL_KEY_PREFIX}${rider.remailId}`,
      name: rider.guardName,
      code: rider.guardCode,
      phone: null,
      detachment: '',
      sequence: rider.sequence,
      isRider: true,
      employeeId: null,
      missingFields: [],
      pdfPath: rider.pdfPath,
    })),
  ]
  const seqText = (seq: number | null) => (seq != null ? SEQ_LABEL[seq] : null) ?? seq ?? '—'
  // Advisory-only back-to-duty warning and missing details: neither blocks Generate / Approve.
  const checkFirst = (r: ListRow): ReactNode => {
    const rbtd = r.employeeId ? pendingRbtds[r.employeeId] : undefined
    if (!rbtd && r.missingFields.length === 0) return null
    return (
      <span className="inline-flex flex-wrap items-center gap-1.5">
        {rbtd && (
          <Link
            href={`/dashboard/admin/deployment/guard-movement/${rbtd.id}`}
            className={cn(TAP_MD, 'inline-flex items-center')}
          >
            <StatusChip tone="warning" icon="attention">
              {rbtdStatusShortLabel(rbtd.reviewStatus).replace(/^RBTD/, 'Back-to-duty request')} — may be returning
            </StatusChip>
          </Link>
        )}
        {r.missingFields.map((f) => (
          <StatusChip key={f} tone="warning" icon="attention">{MISSING_LABEL[f] ?? f}</StatusChip>
        ))}
      </span>
    )
  }
  const pdfButton = (r: ListRow): ReactNode =>
    r.pdfPath ? (
      <Button size="sm" variant="outline" className={TAP_MD} onClick={() => viewLetter(r.pdfPath!)}>
        View PDF
      </Button>
    ) : null
  const guardCell = (name: string, code: string, phone: string | null) => (
    <div>
      <p className="font-medium">{name || '—'}</p>
      <p className="text-xs text-muted-foreground">{code}</p>
      {phone && <div className="mt-0.5 text-xs"><PhoneNumber value={phone} compact /></div>}
    </div>
  )
  const listColumns: RTColumn<ListRow>[] = [
    { id: 'guard', label: 'Guard', card: 'primary', render: (r) => guardCell(r.name, r.code, r.phone) },
    { id: 'detachment', label: 'Detachment', render: (r) => <span className="text-muted-foreground">{r.detachment || '—'}</span>, cardRender: (r) => r.detachment || null },
    {
      id: 'notice', label: 'Notice',
      render: (r) => (
        <span className="inline-flex flex-wrap items-center gap-1.5">
          <StatusChip tone={r.sequence === 4 ? 'danger' : 'neutral'}>{seqText(r.sequence)}</StatusChip>
          {r.isRider && <StatusChip tone="warning">re-mail</StatusChip>}
        </span>
      ),
    },
    { id: 'flags', label: 'Check first', render: checkFirst },
    ...(hasAnyPdf ? [{ id: 'pdf', label: 'PDF', render: (r: ListRow) => pdfButton(r) ?? <span className="text-xs text-muted-foreground">—</span>, cardRender: pdfButton } satisfies RTColumn<ListRow>] : []),
  ]

  const receiptRows: ReceiptRow[] = [
    ...[...generatedNotices]
      .filter((n) => n.dateSent)
      .sort((a, b) => a.sequence - b.sequence)
      .map((n) => ({ key: n.noticeId, sequence: n.sequence as number | null, isRider: false, name: n.employeeName, code: n.guardCode })),
    ...riders.filter((r) => r.remailedAt).map((r) => ({ key: `${REMAIL_KEY_PREFIX}${r.remailId}`, sequence: r.sequence, isRider: true, name: r.guardName, code: r.guardCode })),
  ]
  const receiptColumns: RTColumn<ReceiptRow>[] = [
    {
      id: 'notice', label: 'Notice', card: 'secondary',
      render: (r) => (
        <span className="inline-flex flex-wrap items-center gap-1.5">
          {seqText(r.sequence)}
          {r.isRider && <StatusChip tone="warning">re-mail</StatusChip>}
        </span>
      ),
    },
    { id: 'guard', label: 'Guard', card: 'primary', render: (r) => guardCell(r.name, r.code, null) },
    {
      // Footer slot: on a phone card the input takes the full row under the guard (a labelled field left it ~60 px; its aria-label names it).
      id: 'receipt', label: 'Registry receipt number', card: 'footer',
      render: (r) => (
        <Input
          type="text"
          aria-label={`Registry receipt number for ${r.name || 'this letter'}`}
          value={receipts[r.key] ?? ''}
          disabled={!canEdit}
          onChange={(e) => setReceipts((prev) => ({ ...prev, [r.key]: e.target.value }))}
          placeholder="e.g. RR-123456789PH"
          className={cn(TAP_MD, 'md:w-56')}
        />
      ),
    },
  ]

  const rbtdDueCount = !isApproved ? dueItems.filter((d) => pendingRbtds[d.employeeId]).length : 0
  const warnAlert = 'border-warning-border bg-warning-surface text-warning-fg-strong'

  return (
    <div className="space-y-6">
      {/* Batch header */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <div className="flex flex-wrap items-center gap-2">
            <h2 className="text-lg font-semibold">
              Week of {new Date(weekOf + 'T12:00:00Z').toLocaleDateString('en-PH', { dateStyle: 'long', timeZone: 'UTC' })}
            </h2>
            {!isApproved && <StatusChip tone="warning">Mail by Fri {mailByDate}</StatusChip>}
          </div>
          {activeBatchStatus && (
            <div className="mt-1">
              <BatchStatusChip status={activeBatchStatus} />
            </div>
          )}
        </div>
        <div className="flex flex-wrap items-center gap-3">
          {isApproved && (
            <div className="text-right text-sm text-muted-foreground">
              <p>{postageCount} letters · ₱{postageTotal.toLocaleString('en-PH', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</p>
            </div>
          )}
          {activeBatchId && (
            <a
              href={`/dashboard/admin/deployment/awol-notices/batch/export?batchId=${activeBatchId}`}
              download
              className={cn(buttonVariants({ variant: 'outline' }), TAP_MD, 'inline-flex items-center')}
              title="Download this batch's notices as CSV"
            >
              <span aria-hidden="true">⬇</span> Export batch CSV
            </a>
          )}
        </div>
      </div>

      {/* Due letters and re-mails */}
      {dueItems.length === 0 && riders.length === 0 ? (
        ridersDue > 0 ? (
          <Alert className={warnAlert}>
            <TriangleAlert aria-hidden="true" />
            <AlertDescription className="text-warning-fg-strong">
              {ridersDue} re-mailed letter{ridersDue === 1 ? '' : 's'} going out with this batch. Start the batch, then Generate to create {ridersDue === 1 ? 'it' : 'them'}.
            </AlertDescription>
          </Alert>
        ) : (
          <div className="rounded-lg border bg-card">
            <EmptyState kind="nothing-yet" message="No guards are due for a notice this week. Confirmed cases become due 7 days after their last notice." />
          </div>
        )
      ) : (
        <ResponsiveTable columns={listColumns} rows={listRows} rowKey={(r) => r.key} rowPadClass="py-3" />
      )}

      {/* Advisory banner: at least one due guard has an open back-to-duty request. Does not block any action. */}
      {rbtdDueCount > 0 && (
        <Alert className={warnAlert}>
          <TriangleAlert aria-hidden="true" />
          <AlertDescription className="text-warning-fg-strong">
            {rbtdDueCount} guard{rbtdDueCount === 1 ? '' : 's'} due this week {rbtdDueCount === 1 ? 'has' : 'have'} an open back-to-duty request — they may be about to return.
            Review those rows before approving; consider holding their letter until the request is decided.
          </AlertDescription>
        </Alert>
      )}

      {/* Actions */}
      {canEdit && !isApproved && (
        <div className="flex flex-wrap items-center gap-3">
          {!activeBatchId ? (
            <Button className={TAP_MD} onClick={handleStartBatch} disabled={isPending || (dueItems.length === 0 && ridersDue === 0)}>
              {isPending
                ? 'Starting…'
                : dueItems.length === 0 && ridersDue > 0
                  ? `Start This Week's Batch (${ridersDue} re-mail${ridersDue === 1 ? '' : 's'})`
                  : `Start This Week's Batch (${dueItems.length} due)`}
            </Button>
          ) : (
            <>
              <Button className={TAP_MD} onClick={handleGenerate} disabled={isPending || (dueItems.length === 0 && ridersDue === 0)}>
                {isPending
                  ? 'Generating…'
                  : dueItems.length > 0
                    ? `Generate ${dueItems.length} Letter${dueItems.length !== 1 ? 's' : ''}`
                    : `Generate ${ridersDue} Re-mail${ridersDue === 1 ? '' : 's'}`}
              </Button>
              <Button onClick={() => setApproveOpen(true)} disabled={isPending || !allGenerated} className={TAP_MD}>
                Approve Batch
              </Button>
            </>
          )}
          {status && <p className="text-sm text-muted-foreground">{status}</p>}
        </div>
      )}
      {/* A successful approve flips the batch to approved (hiding the Actions block above) in the same click that sets the summary, so
          without this line the could-not-be-sent / unknown-outcome / returned-meanwhile counts would never be shown. */}
      {isApproved && status && <p className="text-sm text-muted-foreground">{status}</p>}

      <ConfirmActionDialog
        open={approveOpen}
        onOpenChange={setApproveOpen}
        title="Approve this batch?"
        description="This advances all guards in this batch to their next notice level, files the required movements, and stamps postage. This cannot be undone."
        confirmLabel="Approve batch"
        onConfirm={handleApprove}
      />

      <ConfirmActionDialog
        open={retryPartialOpen}
        onOpenChange={setRetryPartialOpen}
        title={`Generate ${partialFailures.length} letter${partialFailures.length !== 1 ? 's' : ''} with a partial address?`}
        description="These guards don't have a complete mailing address (street + city not both present). The letter will use whatever address lines are on file instead. This may be normal for informal settlement areas — confirm only if the address is real and mailable as-is."
        confirmLabel="Generate anyway"
        onConfirm={handleGenerateAnyway}
      />

      {/* Print pack (after approval): one merged PDF, one print job */}
      {isApproved && activeBatchId && (
        <Panel title="Print pack" className="space-y-3">
          <div className="flex flex-wrap items-center gap-3">
            <a href={`/api/awol/print-pack/${activeBatchId}`} target="_blank" rel="noopener noreferrer" className={cn(buttonVariants(), TAP_MD, 'inline-flex items-center')}>
              Print full pack
            </a>
            <a href={`/api/awol/transmittal/${activeBatchId}`} target="_blank" rel="noopener noreferrer" className={cn(buttonVariants({ variant: 'outline' }), TAP_MD, 'inline-flex items-center')}>
              Mailing list only
            </a>
            <a href={`/api/awol/envelope-sheet/${activeBatchId}`} target="_blank" rel="noopener noreferrer" className={cn(buttonVariants({ variant: 'outline' }), TAP_MD, 'inline-flex items-center')}>
              Envelope sheet only
            </a>
          </div>
          <p className="text-xs text-muted-foreground">
            The full pack is one PDF: the mailing list, then every letter in mailing-list order, then the envelope address sheet.
            Individual letters stay available from the View PDF buttons above.
          </p>
        </Panel>
      )}

      {/* Enter registry receipt numbers (after the post office returns the stamped mailing list) */}
      {isApproved && activeBatchId && (
        <Panel title="Enter registry receipt numbers" className="space-y-3">
          <p className="text-xs text-muted-foreground">
            After the post office returns the stamped mailing list, enter each registry receipt
            number below, then Save to regenerate the mailing list with the real numbers.
          </p>
          <ResponsiveTable columns={receiptColumns} rows={receiptRows} rowKey={(r) => r.key} rowPadClass="py-2" />
          <div className="flex flex-wrap items-center gap-3">
            {canEdit && (
              <Button className={cn(TAP_MD, 'h-auto w-full whitespace-normal py-2 text-center sm:w-auto')} onClick={handleSaveReceipts} disabled={isPending}>
                {isPending ? 'Saving…' : 'Save Receipts & Regenerate Mailing List'}
              </Button>
            )}
            {encodeMsg && <p className="text-sm text-muted-foreground">{encodeMsg}</p>}
          </div>
        </Panel>
      )}

      {partialFailures.length > 0 && (
        <Alert className={warnAlert}>
          <TriangleAlert aria-hidden="true" />
          <AlertTitle>Partial mailing address ({partialFailures.length})</AlertTitle>
          <AlertDescription className="text-warning-fg-strong">
            <ul className="ml-4 list-disc">
              {partialFailures.map((f) => <li key={f.caseId}>{f.guardName}{f.remail ? ' (re-mail)' : ''}: {f.error}</li>)}
            </ul>
            <p className="text-xs">
              Partial mailing address — may be normal for informal settlement areas. Fix the address, or
              generate anyway to mail with the address on file.
            </p>
            {canEdit && (
              <Button size="sm" variant="outline" className={TAP_MD} onClick={() => setRetryPartialOpen(true)} disabled={isPending}>
                Generate {partialFailures.length} anyway
              </Button>
            )}
          </AlertDescription>
        </Alert>
      )}

      {otherFailures.length > 0 ? (
        <Alert variant="destructive">
          <OctagonAlert aria-hidden="true" />
          <AlertTitle>Generation errors ({otherFailures.length})</AlertTitle>
          <AlertDescription>
            <ul className="ml-4 list-disc">
              {otherFailures.map((f) => <li key={f.caseId}>{f.guardName}{f.remail ? ' (re-mail)' : ''}: {f.error}</li>)}
            </ul>
          </AlertDescription>
        </Alert>
      ) : null}
    </div>
  )
}
