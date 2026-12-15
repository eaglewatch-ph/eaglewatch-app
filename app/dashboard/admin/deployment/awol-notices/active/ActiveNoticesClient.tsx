'use client'

import { useMemo, useState, useRef, useEffect, useTransition, type ReactNode } from 'react'
import { toast } from 'sonner'
import Link from 'next/link'
import {
  Phone, MapPin, Pencil, AlertTriangle, Paperclip, Check, TriangleAlert,
} from 'lucide-react'
import ExportCsvButton from '@/components/admin/queue-page/ExportCsvButton'
import PaginationFooter from '@/components/admin/queue-page/PaginationFooter'
import ResponsiveTable, { type RTColumn } from '@/components/cards/responsive-table'
import { RepeatAwolBadge } from '@/components/awol/RepeatAwolBadge'
import DisciplineCaseChip from '@/components/awol/DisciplineCaseChip'
import AddressEditDialog from '@/components/awol/AddressEditDialog'
import MarkReturnedDialog from '@/components/awol/MarkReturnedDialog'
import FileDisciplineDialog from '@/components/awol/FileDisciplineDialog'
import ConfirmActionDialog from '@/components/ConfirmActionDialog'
import { Alert, AlertDescription } from '@/components/ui/alert'
import { Button } from '@/components/ui/button'
import { EmptyState } from '@/components/ui/empty-state'
import { Input } from '@/components/ui/input'
import { StatusChip, type StatusTone } from '@/components/ui/status-chip'
import { addressCompleteness } from '@/lib/awol/address-complete'
import type { AwolTabHint } from '@/lib/awol/links'
import { bounceHint, type AgingTone } from '@/lib/awol/returned-queue'
import { rbtdStatusShortLabel } from '@/lib/movements/links'
import RowActionsMenu, { ClearDialog, type OnRowAction, type RowActionKind } from './RowActionsMenu'
import AcknowledgeDialog from './AcknowledgeDialog'
import {
  queueNoticeRemail, repairRemailDesync, bulkQueueRemail, bulkAcknowledgeReturned,
  uploadNoticeProof, getNoticeProofUrl, removeNoticeProof, setNoticeDelivery,
  regenerateNoticeFromSnapshot, cancelNoticeRemail,
} from '../actions'
import { getSignedLetterUrl } from '../batch/actions'
import { PhoneNumber } from '@/components/PhoneNumber'
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
  DialogFooter,
} from '@/components/ui/dialog'
import { TAP_MD, TAP_ICON_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'
import { actionFailureText, failedText } from '@/lib/ui/failure-text'
import { isNextRedirect } from '@/lib/offline/queue-handlers'
import { isSignedOutRejection } from '@/lib/auth/signed-out'
import { useSafeRefresh } from '@/lib/ui/safe-refresh'
import { useAwaitFreshRows } from '@/lib/ui/use-refresh-lock'
import { openPendingTab, openSignedUrl } from '@/lib/ui/new-tab-fallback'

const PAGE_SIZE = 15

/** Mirrors BULK_RETURNED_CAP in ../actions.ts — the server rejects the whole
 *  batch (zero work) past this, so guard client-side before the admin acts. */
const BULK_RETURNED_CAP = 200

export type NoticeItem = {
  id: string
  sequence: number
  pdfPath: string | null
  deliveryStatus: string | null
  proofPath: string | null
  batchId: string | null
  /** This notice's own returned_resolution — feeds the (later) kebab re-mail items. */
  returnedResolution: string | null
  /** Active (un-mailed) awol_notice_remails row id for this notice, if any. */
  activeRemailId: string | null
  /** Latest sidecar remail row's pdf_path for this notice, if any. */
  remailPdfPath: string | null
}

/** Returned-letters follow-up state for a case's LATEST SENT notice — computed
 *  server-side from the pure predicates in lib/awol/returned-queue.ts so the
 *  Active tab can never drift from the anomaly rules / bounced tier / profile
 *  chip that share the same helpers. */
export type ReturnedInfo = {
  needsFollowUp: boolean
  noticeId: string | null
  sequence: number | null
  returnedAt: string | null
  returnedReason: string | null
  agingDays: number | null
  tone: AgingTone
  resolution: string | null
  resolutionNote: string | null
  remailedAt: string | null
  activeRemailId: string | null
  bounces: number
  awaitingOutcome: boolean
  desynced: boolean
}

export type ActiveRow = {
  id: string
  employeeId: string
  detachmentId: string | null
  name: string
  guardCode: string
  contactNumber: string | null
  /** Live mailing address parts — used to prefill the Edit-address dialog. */
  address: { street: string; barangay: string; city: string; postalCode: string }
  detachment: string
  lastDuty: string | null
  lastDayOff: string | null
  shift: string | null
  reason: string
  periodCode: string | null
  holdState: string
  sequence: number
  /** Whole days since last duty (PHT). null when no last-duty date. */
  agingDays: number | null
  /** Prior real (closed returned/permanent) AWOL cases → repeat-offender badge. */
  priorCount: number
  /** Next notice sequence that is DUE this week (batch selection), else null. */
  dueNextSequence: number | null
  /** Missing required fields for the due notice (e.g. ao_control_no). */
  dueMissingFields: string[]
  /** 4-entry array: index 0 = 1st notice, index 3 = 4th notice. null = not yet sent. */
  notices: ({ date_sent: string | null; rr: string | null } | null)[]
  /** Actual awol_notices rows for this case, sorted by sequence. Used by Actions menu. */
  noticeItems: NoticeItem[]
  pendingRbtd: { id: string; reviewStatus: string } | null
  /** Returned-letters follow-up state (PR8b) — see ReturnedInfo. */
  returnedInfo: ReturnedInfo
  /** Linked IAS discipline case, if one has been filed for this AWOL case. */
  linkedIas: { id: string; blotterCaseNo: string } | null
}

const TAB_LABEL: Record<AwolTabHint['tab'], string> = {
  review: 'Review', active: 'Active', resolved: 'Resolved',
}

const ORDINAL_UPPER = ['1ST', '2ND', '3RD', '4TH']

function fmtDate(d: string | null | undefined): string {
  if (!d) return '—'
  return d.slice(0, 10)
}

/** Short calendar date "Jun 16" for the tracker. Date-only, noon-anchored. */
function fmtShort(d: string | null | undefined): string {
  if (!d) return ''
  return new Date(d.slice(0, 10) + 'T12:00:00Z').toLocaleDateString('en-PH', {
    month: 'short', day: 'numeric', timeZone: 'UTC',
  })
}

function mailable(row: ActiveRow): boolean {
  return addressCompleteness({
    address_street: row.address.street || null,
    address_barangay: row.address.barangay || null,
    address_city: row.address.city || null,
    address_postal_code: row.address.postalCode || null,
  }).mailable
}

function addressLine(row: ActiveRow): string {
  return [row.address.street, row.address.barangay, row.address.city, row.address.postalCode]
    .map((s) => s.trim()).filter(Boolean).join(', ')
}

/**
 * Three-tier address policy (guards in informal settlement areas often have
 * addresses that look incomplete but are real, so "not mailable" alone is no
 * longer a hard block):
 * - 'complete': street + city both present (`mailable`) — generates normally.
 * - 'partial': at least one of the 4 fields is non-blank, but not
 *   `mailable` — the Weekly Batch will still offer to generate on
 *   officer confirmation; not treated as blocked here.
 * - 'blank': all 4 fields empty — nothing to print, hard block.
 */
function addressTier(row: ActiveRow): 'complete' | 'partial' | 'blank' {
  const { street, barangay, city, postalCode } = row.address
  const anyFilled = [street, barangay, city, postalCode].some((s) => s.trim() !== '')
  if (!anyFilled) return 'blank'
  return mailable(row) ? 'complete' : 'partial'
}

type MainAction = { kind: RowActionKind; label: string; noticeId?: string }

/** The row's next step, first match wins. Editors: no address → Add address; latest letter returned with no re-mail →
 *  Queue re-mail; letter out with no result → Mark delivered; else View letter. Viewers: View letter. Every step is
 *  an item the menu already offers under the same gate (canEdit, the notice's own delivery state). */
function mainActionFor(row: ActiveRow, canEdit: boolean): MainAction | null {
  if (canEdit) {
    if (addressTier(row) === 'blank') return { kind: 'address', label: 'Add address' }
    const { returnedInfo } = row
    const latest = row.noticeItems.find((n) => n.id === returnedInfo.noticeId)
    if (latest && returnedInfo.needsFollowUp && latest.deliveryStatus === 'returned' && !latest.activeRemailId) {
      return { kind: 'queueRemail', label: 'Queue re-mail', noticeId: latest.id }
    }
    if (latest && returnedInfo.awaitingOutcome) return { kind: 'markDelivered', label: 'Mark delivered', noticeId: latest.id }
  }
  const letter = [...row.noticeItems].reverse().find((n) => n.pdfPath)
  return letter ? { kind: 'viewLetter', label: 'View letter', noticeId: letter.id } : null
}

// ─── Aging chip ─────────────────────────────────────────────────────────────

function AgingChip({ days }: { days: number | null }) {
  if (days == null) return <span className="text-muted-foreground">—</span>
  const tone: StatusTone = days >= 36 ? 'danger' : days >= 21 ? 'warning' : 'neutral'
  return <StatusChip tone={tone}>{days}d AWOL</StatusChip>
}

// ─── Notice-progress tracker ──────────────────────────────────────────────────

type StepTone = 'sent' | 'current' | 'blocked' | 'waiting' | 'future'

function computeSteps(row: ActiveRow): Array<{
  seq: number
  tone: StepTone
  detail: string
  date: string
  rr: string | null
}> {
  const nextStep = row.sequence + 1 // logical next slot (regardless of 7-day gate)
  const tier = addressTier(row)

  return [1, 2, 3, 4].map((seq) => {
    const notice = row.notices[seq - 1]
    const sent = !!notice?.date_sent
    if (sent) {
      return { seq, tone: 'sent' as StepTone, detail: fmtShort(notice!.date_sent), date: fmtShort(notice!.date_sent), rr: notice!.rr }
    }
    if (seq === row.dueNextSequence) {
      // The step the Weekly Batch would generate this week. Only a fully
      // blank address hard-blocks generation (nothing to print) — a partial
      // address is still "due", the batch will ask the officer to confirm
      // before mailing with whatever's on file.
      if (tier === 'blank') return { seq, tone: 'blocked' as StepTone, detail: 'blocked', date: '', rr: null }
      if (seq === 1) return { seq, tone: 'current' as StepTone, detail: 'ready to gen', date: '', rr: null }
      return { seq, tone: 'current' as StepTone, detail: 'due this wk', date: '', rr: null }
    }
    if (seq === nextStep) {
      // Next slot, but not due yet (waiting out the 7-day window).
      return { seq, tone: 'waiting' as StepTone, detail: 'waiting', date: '', rr: null }
    }
    // Future slot.
    return { seq, tone: 'future' as StepTone, detail: seq === 4 ? 'final' : '—', date: '', rr: null }
  })
}

// `compact` (the desktop table): 4rem boxes, two to a row, so the Notice progress column is ~9.5rem instead of ~19rem.
function StepBox({ step, compact = false }: { step: ReturnType<typeof computeSteps>[number]; compact?: boolean }) {
  const base = `flex min-h-[2.75rem] ${compact ? 'w-16 px-1' : 'w-[4.5rem] px-1.5'} flex-col justify-center rounded-md border py-1 text-center`
  const tone =
    step.tone === 'sent' ? 'border-success-fg/30 bg-success-bg text-success-fg'
    : step.tone === 'current' ? 'border-info-fg/40 bg-info-bg text-info-fg'
    : step.tone === 'blocked' ? 'border-warning-border bg-warning-surface text-warning-fg'
    : step.tone === 'waiting' ? 'border-dashed border-info-fg/40 bg-card text-info-fg'
    : 'border-dashed bg-card text-muted-foreground'
  return (
    <div className={`${base} ${tone}`}>
      <div className="flex items-center justify-center gap-0.5 text-xs font-bold leading-tight">
        {ORDINAL_UPPER[step.seq - 1]}
        {step.tone === 'sent' && <Check className="size-3" aria-hidden="true" />}
      </div>
      <div className="text-xs font-medium leading-tight">{step.date || step.detail}</div>
      {step.tone === 'sent' && step.rr && (
        <div className="break-all text-xs leading-tight">{step.rr}</div>
      )}
    </div>
  )
}

function NoticeTracker({ row, compact = false }: { row: ActiveRow; compact?: boolean }) {
  const steps = useMemo(() => computeSteps(row), [row])
  return (
    <div className={compact ? 'flex w-[8.5rem] flex-wrap items-stretch gap-1' : 'flex items-stretch gap-1'}>
      {steps.map((s) => <StepBox key={s.seq} step={s} compact={compact} />)}
    </div>
  )
}

// ─── Delivery state ───────────────────────────────────────────────────────────

/**
 * Delivery status of the LATEST sent notice (highest sequence with a
 * `date_sent`), not "any notice ever". A notice-1 return followed by a
 * successful notice-2 re-mail should read as delivered, not returned.
 */
function latestDeliveryStatus(row: ActiveRow): string | null {
  let latestSeq: number | null = null
  for (let seq = 1; seq <= row.notices.length; seq++) {
    if (row.notices[seq - 1]?.date_sent) latestSeq = seq
  }
  if (latestSeq == null) return null
  return row.noticeItems.find((n) => n.sequence === latestSeq)?.deliveryStatus ?? null
}

type DeliveryState = { tone: StatusTone; icon?: 'attention'; label: string; title?: string }

function deliveryState(row: ActiveRow): DeliveryState {
  const latest = latestDeliveryStatus(row)
  if (latest === 'returned') {
    const resolution = row.returnedInfo.resolution
    if (resolution === 'remail_queued') return { tone: 'warning', icon: 'attention', label: 'Returned — re-mail queued' }
    if (resolution === 'acknowledged') {
      return { tone: 'neutral', label: 'Returned — written off', title: row.returnedInfo.resolutionNote ?? undefined }
    }
    // resolution === null — 'remailed' never coexists with a returned latest
    // (approve flips delivery_status to 'mailed' on success).
    return { tone: 'danger', label: 'Returned' }
  }
  if (latest === 'delivered') return { tone: 'success', label: 'Delivered' }
  if (row.notices.some((n) => n?.date_sent)) return { tone: 'info', label: 'Mailed' }
  return { tone: 'neutral', label: 'Not yet sent' }
}

function DeliveryChip({ row }: { row: ActiveRow }) {
  const d = deliveryState(row)
  const chip = <StatusChip tone={d.tone} icon={d.icon}>{d.label}</StatusChip>
  return d.title ? <span title={d.title}>{chip}</span> : chip
}

function RbtdLink({ rbtd }: { rbtd: { id: string; reviewStatus: string } }) {
  return (
    <Link
      href={`/dashboard/admin/deployment/guard-movement/${rbtd.id}`}
      className={cn('inline-flex items-center', TAP_MD)}
    >
      <StatusChip tone="info">→ {rbtdStatusShortLabel(rbtd.reviewStatus).replace(/^RBTD/, 'Back-to-duty request')}</StatusChip>
    </Link>
  )
}

/** `showState` false on the phone card: the state chip is on its front, so Details keep the proof line and the request link. */
function DeliveryCell({ row, showState = true }: { row: ActiveRow; showState?: boolean }) {
  const hasProof = row.noticeItems.some((n) => n.proofPath)
  return (
    <div className="flex flex-col items-start gap-1">
      {showState && <DeliveryChip row={row} />}
      {hasProof && (
        <span className="inline-flex items-center gap-1 text-xs text-success-fg">
          <Paperclip className="size-3" aria-hidden="true" /> proof on file
        </span>
      )}
      {row.pendingRbtd && <RbtdLink rbtd={row.pendingRbtd} />}
    </div>
  )
}

// ─── Returned-letters follow-up strip ─────────────────────────────────────────

const AGING_TONE: Record<AgingTone, StatusTone> = { grey: 'neutral', amber: 'warning', red: 'danger' }

function AgingToneChip({ days, tone }: { days: number | null; tone: AgingTone }) {
  return <StatusChip tone={AGING_TONE[tone] ?? 'neutral'}>{days == null ? 'Returned' : `${days}d since return`}</StatusChip>
}

/**
 * Renders directly under DeliveryCell for a case's returned-letters state:
 * - needsFollowUp → the aging/bounce/reason strip + Edit address / Queue
 *   re-mail / stop-chasing actions.
 * - else, a resolved letter (resolution non-null) → a small status chip.
 * - independently of both, a desync → a Repair warning box (a desynced
 *   notice reads returned+remail_queued, so it would otherwise just show the
 *   amber "re-mail queued" pill with no way to fix the stuck state).
 * `withAging` false on the phone card: its front already carries the aging chip.
 */
// What the strip draws: the Repair box on a desync; else the follow-up box (only when something goes inside it: the aging chip, the buttons,
// a bounce chip or the reason); else the resolved-letter chip. The phone card's Delivery entry reuses this so it never shows an empty strip.
const followUpBoxHasContent = (ri: ActiveRow['returnedInfo'], canEdit: boolean, withAging: boolean): boolean =>
  withAging || canEdit || !!ri.returnedReason || ri.bounces >= 2
const followUpStripVisible = (row: ActiveRow, canEdit: boolean, withAging: boolean): boolean => {
  const { returnedInfo: ri } = row
  if (ri.desynced) return true
  return ri.needsFollowUp ? followUpBoxHasContent(ri, canEdit, withAging) : !!ri.resolution
}

// Desktop table only: the Delivery column is narrow, so a follow-up button's label may wrap onto two lines (the phone card keeps one line).
const FOLLOW_UP_BTN_TABLE = 'md:h-auto md:min-w-0 md:max-w-full md:shrink md:whitespace-normal md:px-2 md:py-1'

function FollowUpStrip({ row, onAction, canEdit, busy, withAging = true }: { row: ActiveRow; onAction: OnRowAction; canEdit: boolean; busy: boolean; withAging?: boolean }) {
  const { returnedInfo } = row
  const noticeId = returnedInfo.noticeId ?? undefined

  if (!followUpStripVisible(row, canEdit, withAging)) return null

  return (
    <div className="mt-1.5 flex flex-col gap-1.5">
      {returnedInfo.desynced && (
        <div className="flex flex-wrap items-center gap-2 rounded-md border border-warning-border bg-warning-surface px-2 py-1.5 text-xs text-warning-fg-strong">
          <AlertTriangle className="size-3.5 shrink-0" aria-hidden="true" />
          <span>Re-mailed, but the letter&rsquo;s status didn&rsquo;t sync.</span>
          {canEdit && (
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => onAction('repair', row, noticeId)}
              disabled={busy}
              className={cn('ml-auto', TAP_MD)}
            >
              Repair
            </Button>
          )}
        </div>
      )}

      {returnedInfo.needsFollowUp ? followUpBoxHasContent(returnedInfo, canEdit, withAging) && (
        <div className="space-y-1.5 rounded-md border bg-muted px-2 py-1.5">
          <div className="flex flex-wrap items-center gap-2">
            {withAging && <AgingToneChip days={returnedInfo.agingDays} tone={returnedInfo.tone} />}
            {returnedInfo.bounces >= 2 && <StatusChip tone="danger">bounced {returnedInfo.bounces}×</StatusChip>}
          </div>
          {returnedInfo.returnedReason && (
            <p className="max-w-[260px] break-words text-xs text-muted-foreground">{returnedInfo.returnedReason}</p>
          )}
          {canEdit && <div className="flex flex-wrap gap-2">
            <Button type="button" variant="outline" size="sm" onClick={() => onAction('address', row)} className={cn(TAP_MD, FOLLOW_UP_BTN_TABLE)}>
              Edit address
            </Button>
            <Button type="button" variant="outline" size="sm" onClick={() => onAction('queueRemail', row, noticeId)} disabled={busy} className={cn(TAP_MD, FOLLOW_UP_BTN_TABLE)}>
              Queue re-mail
            </Button>
            <Button type="button" variant="outline" size="sm" onClick={() => onAction('writeOff', row, noticeId)} disabled={busy} className={cn(TAP_MD, FOLLOW_UP_BTN_TABLE)}>
              Stop chasing…
            </Button>
          </div>}
        </div>
      ) : returnedInfo.resolution && !returnedInfo.desynced ? (
        <div>
          {returnedInfo.resolution === 'remail_queued' && <StatusChip tone="info">Re-mail queued</StatusChip>}
          {returnedInfo.resolution === 'remailed' && <StatusChip tone="success">Re-mailed {fmtShort(returnedInfo.remailedAt)}</StatusChip>}
          {returnedInfo.resolution === 'acknowledged' && (
            <span title={returnedInfo.resolutionNote ?? undefined}><StatusChip tone="neutral">Written off</StatusChip></span>
          )}
        </div>
      ) : null}
    </div>
  )
}

/** One ordered chip list per case. The phone card's front shows the first two; the rest go to Details. */
function rowChips(row: ActiveRow): ReactNode[] {
  const chips: ReactNode[] = []
  if (row.priorCount >= 1) chips.push(<RepeatAwolBadge key="repeat" priorCount={row.priorCount} />)
  chips.push(<DeliveryChip key="delivery" row={row} />)
  if (row.returnedInfo.needsFollowUp) chips.push(<AgingToneChip key="aging" days={row.returnedInfo.agingDays} tone={row.returnedInfo.tone} />)
  if (row.linkedIas) chips.push(<DisciplineCaseChip key="ias" iasId={row.linkedIas.id} blotterCaseNo={row.linkedIas.blotterCaseNo} />)
  return chips
}

// ─── Bulk write-off dialog (shared note across all selected letters) ─────────

/** Same shell/UX as AcknowledgeDialog (required note ≥3 chars, re-seeded on
 *  open), but targets every notice currently selected in the Returned filter
 *  instead of a single notice — the caller resolves the ids + calls
 *  bulkAcknowledgeReturned. */
function BulkWriteOffDialog({
  count,
  open,
  onOpenChange,
  onConfirm,
  pending,
}: {
  count: number
  open: boolean
  onOpenChange: (open: boolean) => void
  onConfirm: (note: string) => void
  pending: boolean
}) {
  const [note, setNote] = useState('')

  // Re-seed on open — the dialog stays mounted across bulk runs, so reset the
  // note each time to avoid a stale-note leak.
  useEffect(() => {
    if (open) setNote('')
  }, [open])

  const noteLen = note.trim().length

  function handleSubmit(e: React.FormEvent) {
    e.preventDefault()
    if (noteLen < 3) return
    onConfirm(note.trim())
  }

  return (
    <Dialog open={open} onOpenChange={(v) => { if (!pending) onOpenChange(v) }}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>Stop chasing {count} returned letter{count === 1 ? '' : 's'}?</DialogTitle>
          <DialogDescription>
            Marks every selected returned letter resolved with no further re-mail. Record why — it&rsquo;s kept on each notice for audit.
          </DialogDescription>
        </DialogHeader>
        <form onSubmit={handleSubmit} className="space-y-3 pt-2">
          <textarea
            value={note}
            onChange={(e) => setNote(e.target.value)}
            rows={3}
            autoFocus
            placeholder="e.g. No better address on file / guard unreachable"
            className={`w-full rounded-md border border-input bg-background px-3 py-2 text-base md:text-sm resize-none ${TAP_MD}`}
          />
          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => onOpenChange(false)} disabled={pending} className={TAP_MD}>
              Cancel
            </Button>
            <Button type="submit" disabled={pending || noteLen < 3} className={TAP_MD}>
              {pending ? 'Saving…' : `Stop chasing ${count} letter${count === 1 ? '' : 's'}`}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}

// ─── Filter chips ─────────────────────────────────────────────────────────────

export type FilterKey = 'all' | 'due' | 'returned' | 'repeat' | 'no_outcome'

function matchesFilter(row: ActiveRow, key: FilterKey): boolean {
  switch (key) {
    case 'due': return row.dueNextSequence != null
    case 'returned': return latestDeliveryStatus(row) === 'returned'
    case 'repeat': return row.priorCount >= 1
    case 'no_outcome': return row.returnedInfo.awaitingOutcome
    default: return true
  }
}

/** The address under a guard, with its edit pencil (editors). The three tiers are told apart by words, not colour alone. */
function AddressCell({ row, canEdit, onAction }: { row: ActiveRow; canEdit: boolean; onAction: OnRowAction }) {
  const tier = addressTier(row)
  const line = addressLine(row)
  if (tier === 'blank') {
    return (
      <div className="flex flex-wrap items-center gap-1 text-xs font-medium text-danger-fg">
        <AlertTriangle className="size-3 shrink-0" aria-hidden="true" />
        <span>No mailing address{canEdit ? ' —' : ''}</span>
        {canEdit && (
          <button type="button" onClick={() => onAction('address', row)} className={cn('underline', TAP_MD)}>
            Add address
          </button>
        )}
      </div>
    )
  }
  const partial = tier === 'partial'
  return (
    <div
      className={cn('flex items-start gap-1 text-sm', partial ? 'font-medium text-warning-fg' : 'text-foreground')}
      title={partial ? 'Partial address — batch will ask before mailing' : undefined}
    >
      {partial
        ? <AlertTriangle className="mt-0.5 size-3 shrink-0" aria-hidden="true" />
        : <MapPin className="mt-0.5 size-3 shrink-0 text-muted-foreground" aria-hidden="true" />}
      <span className="min-w-0 max-w-[240px] break-words">{partial ? `Partial address: ${line}` : line}</span>
      {canEdit && (
        <button
          type="button"
          onClick={() => onAction('address', row)}
          aria-label="Edit mailing address"
          className={cn('inline-flex shrink-0 items-center justify-center text-link hover:underline', TAP_ICON_MD)}
        >
          <Pencil className="size-3" aria-hidden="true" />
        </button>
      )}
    </div>
  )
}

// ─── Main component ───────────────────────────────────────────────────────────

export default function ActiveNoticesClient({
  rows,
  exportPath,
  focusEmployeeId = null,
  tabHint = null,
  initialFilter = 'all',
  canEdit,
  sideChecksFailed = [],
}: {
  rows: ActiveRow[]
  exportPath: string
  focusEmployeeId?: string | null
  /** Where this guard's case actually lives when it's no longer on this tab
   *  (stale deep-link rescue) — computed server-side. */
  tabHint?: AwolTabHint | null
  /** Deep-link filter (?filter=), validated server-side against FilterKey. */
  initialFilter?: FilterKey
  /** Deployment edit right (page: canEditSection(access, 'deployment')). Hides address edit,
   *  follow-up, bulk and row-menu write controls for view-only admins; the actions refuse them anyway. */
  canEdit: boolean
  /** Side checks that failed to read (earlier cases, who is due, back-to-duty requests, discipline cases): their flags may be missing. */
  sideChecksFailed?: string[]
}) {
  const [search, setSearch] = useState('')
  const [filter, setFilter] = useState<FilterKey>(initialFilter)
  const [page, setPage] = useState(1)
  // Row-opened dialogs: ONE instance each for the whole list, driven by this state (never one per row).
  const [dlg, setDlg] = useState<{ kind: RowActionKind; row: ActiveRow; noticeId: string | null } | null>(null)
  // Closes only the very opening (the state object) that was handed it: the shared dialogs close after an awaited save, by which time
  // another row's dialog may be open, and "clear whatever is open" would discard it with its typed input (#3376; same as ReviewConfirmClient).
  const closeDlg = (opened: typeof dlg) => (open: boolean) => {
    if (!open && opened) setDlg((cur) => (cur === opened ? null : cur))
  }
  // One busy guard for every row action (menu, main button, strip). The ref answers synchronously; the state only paints.
  const busyRef = useRef<string | null>(null)
  const [busyRowId, setBusyRowId] = useState<string | null>(null)
  // The row action's transition: the dialogs' refresh runs inside it, so rowPending spans the refreshed rows landing, not just the probe.
  const [rowPending, startRowTransition] = useTransition()
  // A save whose re-read found the server unreachable: the rows stay locked until fresh ones arrive.
  const { awaitingFresh, holdRefresh } = useAwaitFreshRows(rows)
  const safeRefresh = useSafeRefresh()
  const fileInputRef = useRef<HTMLInputElement>(null)
  const proofTargetRef = useRef<{ rowId: string; noticeId: string } | null>(null)

  // Bulk action bar (Returned filter only) — selection keyed by
  // returnedInfo.noticeId, only for rows that still need follow-up.
  const [selected, setSelected] = useState<Set<string>>(new Set())
  const [bulkQueueOpen, setBulkQueueOpen] = useState(false)
  const [bulkAckOpen, setBulkAckOpen] = useState(false)
  const [bulkPending, startBulkTransition] = useTransition()

  const listRef = useRef<HTMLDivElement | null>(null)

  // Deep-link mode: show only the linked guard (chips + pagination bypassed).
  const isFocus = !!focusEmployeeId && !search

  // Search filter (applied before chips so chip counts reflect the search).
  const searched = useMemo(() => {
    if (isFocus) return rows.filter((r) => r.employeeId === focusEmployeeId)
    const q = search.trim().toLowerCase()
    if (!q) return rows
    return rows.filter(
      (r) =>
        r.name.toLowerCase().includes(q) ||
        r.guardCode.toLowerCase().includes(q) ||
        r.detachment.toLowerCase().includes(q),
    )
  }, [rows, search, isFocus, focusEmployeeId])

  const chipCounts = useMemo(() => ({
    all: searched.length,
    due: searched.filter((r) => matchesFilter(r, 'due')).length,
    returned: searched.filter((r) => matchesFilter(r, 'returned')).length,
    repeat: searched.filter((r) => matchesFilter(r, 'repeat')).length,
    no_outcome: searched.filter((r) => matchesFilter(r, 'no_outcome')).length,
  }), [searched])

  const filtered = useMemo(
    () => (isFocus ? searched : searched.filter((r) => matchesFilter(r, filter))),
    [searched, filter, isFocus],
  )

  // Bulk selection — only meaningful on the Returned filter, outside focus
  // mode. Eligible = unresolved returned letters (needsFollowUp) across the
  // WHOLE filtered set, not just the current page, mirroring the Review
  // tab's select-all-over-filtered-set behavior.
  const showBulkColumn = canEdit && filter === 'returned' && !isFocus
  const eligibleIds = useMemo(() => {
    if (!showBulkColumn) return [] as string[]
    return filtered
      .filter((r) => r.returnedInfo.needsFollowUp && r.returnedInfo.noticeId)
      .map((r) => r.returnedInfo.noticeId as string)
  }, [filtered, showBulkColumn])
  const allEligibleSelected = eligibleIds.length > 0 && eligibleIds.every((id) => selected.has(id))
  // Selection persists across search, but eligibleIds only reflects the current
  // search. Surface the divergence so the count in the sticky bar can't mislead.
  const visibleSelectedCount = eligibleIds.filter((id) => selected.has(id)).length
  const hiddenSelectedCount = selected.size - visibleSelectedCount
  const overCap = selected.size > BULK_RETURNED_CAP

  // Clear the bulk selection whenever the filter changes (or focus mode kicks
  // in) — a selection made on the Returned filter must not silently carry
  // into a different tab/filter.
  useEffect(() => {
    setSelected(new Set())
  }, [filter, isFocus])

  // An in-place refresh keeps the selection (a reload used to clear it): drop letters that no longer need follow-up (e.g. one just written off
  // one by one) so a bulk run cannot re-queue them. Judged against ALL rows, not the filtered ones: a selection hidden by search stays.
  useEffect(() => {
    const open = new Set(rows.filter((r) => r.returnedInfo.needsFollowUp && r.returnedInfo.noticeId).map((r) => r.returnedInfo.noticeId as string))
    setSelected((prev) => {
      const next = new Set([...prev].filter((id) => open.has(id)))
      return next.size === prev.size ? prev : next
    })
  }, [rows])

  function toggleSelectOne(noticeId: string) {
    setSelected((prev) => {
      const next = new Set(prev)
      if (next.has(noticeId)) next.delete(noticeId)
      else next.add(noticeId)
      return next
    })
  }

  function toggleSelectAll() {
    setSelected(allEligibleSelected ? new Set() : new Set(eligibleIds))
  }

  /** Run one server call for a row; a second action (any row, or the bulk bar) waits until it settles. */
  function runRowAction(rowId: string, task: () => Promise<void>, opts: { readOnly?: boolean } = {}) {
    if (busyRef.current || bulkPending) return
    busyRef.current = rowId
    setBusyRowId(rowId)
    startRowTransition(async () => {
      try {
        await task()
      } catch (e) {
        // A rejected call (network drop, expired session) must not leave the transition: say so, leave a breadcrumb, keep the page.
        if (isNextRedirect(e)) return
        addBreadcrumbLazy('action.rejected', 'awol-active:row-action')
        toast.error(actionFailureText(e, failedText('Action')))
        // The server may have committed although the response was lost: one re-read (never for a signed-out rejection).
        if (!isSignedOutRejection(e)) {
          if (opts.readOnly) await safeRefresh()
          else await holdRefresh(() => safeRefresh())
        }
      } finally {
        // Only this row's own run clears the guard.
        if (busyRef.current === rowId) { busyRef.current = null; setBusyRowId(null) }
      }
    })
  }

  type Done = { ok: true } | { ok: false; error: string }
  function mutate(row: ActiveRow, call: () => Promise<Done>) {
    runRowAction(row.id, async () => {
      const res = await call()
      if (!res.ok) { toast.error(res.error); return }
      location.reload()
    })
  }

  function openSigned(row: ActiveRow, get: () => Promise<string | null>, failure: string, noun: 'letter' | 'proof') {
    runRowAction(row.id, async () => {
      // The tab opens inside the click, before the signing call: after the await the click's user-activation may be spent and the tab dropped.
      const tab = openPendingTab()
      try { tab.show(await get(), failure, noun) } finally { tab.cancel() }
    }, { readOnly: true }) // a URL lookup commits nothing: a failed one must not lock the rows
  }

  const handleRowAction: OnRowAction = (kind, row, noticeId) => {
    const notice = row.noticeItems.find((n) => n.id === noticeId)
    switch (kind) {
      case 'clear': case 'address': case 'discipline': case 'return': case 'writeOff': case 'removeProof': case 'markDelivered':
        setDlg({ kind, row, noticeId: noticeId ?? null })
        return
      case 'upload':
        if (!noticeId || busyRef.current) return
        proofTargetRef.current = { rowId: row.id, noticeId }
        fileInputRef.current?.click()
        return
      case 'viewLetter':
        if (notice?.pdfPath) openSigned(row, () => getSignedLetterUrl(notice.pdfPath!), 'Could not retrieve the letter. Try again.', 'letter')
        return
      case 'viewRemailLetter':
        if (notice?.remailPdfPath) openSigned(row, () => getSignedLetterUrl(notice.remailPdfPath!), 'Could not retrieve the letter. Try again.', 'letter')
        return
      case 'viewProof':
        if (notice?.proofPath) openSigned(row, () => getNoticeProofUrl(notice.proofPath!), 'Could not retrieve the proof. Try again.', 'proof')
        return
    }
    if (!noticeId) return
    switch (kind) {
      case 'regenerate':
        runRowAction(row.id, async () => {
          const res = await regenerateNoticeFromSnapshot(noticeId)
          if (!res.ok) { toast.error(res.error); return }
          toast.success('Letter regenerated from the saved address snapshot.')
          // The letter is already saved: a missing link is a preview problem, so don't invite a second regeneration.
          openSignedUrl(res.data.url, 'The letter was regenerated, but its preview could not be opened. Open it from View letter.')
        })
        return
      case 'queueRemail': mutate(row, () => queueNoticeRemail(noticeId)); return
      case 'cancelRemail': mutate(row, () => cancelNoticeRemail(noticeId)); return
      case 'repair': mutate(row, () => repairRemailDesync(noticeId)); return
    }
  }

  function handleProofChosen(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0]
    const target = proofTargetRef.current
    if (!file || !target) return
    e.target.value = '' // so the same file can be picked again
    proofTargetRef.current = null
    const row = rows.find((r) => r.id === target.rowId)
    if (!row) return
    mutate(row, () => {
      const fd = new FormData()
      fd.set('noticeId', target.noticeId)
      fd.set('file', file)
      return uploadNoticeProof(fd)
    })
  }

  /** A dialog's own save is done: hold the rows locked from now, across the reachability probe and until the refreshed rows land. */
  function refreshLocked() {
    startRowTransition(async () => { await holdRefresh(() => safeRefresh({ startTransition: startRowTransition })) })
  }

  function handleBulkQueueRemail() {
    if (busyRef.current || rowPending) return
    const ids = [...selected]
    startBulkTransition(async () => {
      try {
        const res = await bulkQueueRemail(ids)
        setBulkQueueOpen(false)
        if (!res.ok) { toast.error(res.error); return }
        const { done, skipped, failed } = res.data
        toast.success(`Queued re-mail for ${done} letter${done === 1 ? '' : 's'}.`)
        if (skipped.length || failed.length) {
          toast.warning(`${skipped.length} skipped, ${failed.length} failed.`)
        }
        location.reload()
      } catch (e) {
        setBulkQueueOpen(false)
        if (isNextRedirect(e)) return
        addBreadcrumbLazy('action.rejected', 'awol-active:bulk-queue-remail')
        toast.error(actionFailureText(e, failedText('Queue re-mail')))
        // Some letters may have been queued before the rejection: one re-read (never for a signed-out rejection).
        if (!isSignedOutRejection(e)) await holdRefresh(() => safeRefresh())
      }
    })
  }

  function handleBulkAcknowledge(note: string) {
    const ids = [...selected]
    startBulkTransition(async () => {
      const res = await bulkAcknowledgeReturned(ids, note)
      if (!res.ok) { toast.error(res.error); return }
      const { done, skipped, failed } = res.data
      toast.success(`Wrote off ${done} letter${done === 1 ? '' : 's'}.`)
      if (skipped.length || failed.length) {
        toast.warning(`${skipped.length} skipped, ${failed.length} failed.`)
      }
      setBulkAckOpen(false)
      location.reload()
    })
  }

  // Reset / clamp page when the result set changes. If the deep-linked guard
  // is still present in the filtered results, jump straight to the page that
  // contains their row instead of resetting to page 1 — otherwise the
  // highlighted row could land on a page that's never rendered.
  //
  // Runs on a search/filter CHANGE only. `filtered` is a fresh array whenever
  // `rows` is (every router.refresh()), so listing it as a dep would throw the
  // admin back to page 1 on each refresh. Read it through a ref refreshed every
  // render instead, so the effect always sees the current rows without re-firing.
  const pagingRef = useRef({ filtered, focusEmployeeId })
  pagingRef.current = { filtered, focusEmployeeId }
  useEffect(() => {
    const { filtered: rowsNow, focusEmployeeId: focusNow } = pagingRef.current
    if (focusNow) {
      const idx = rowsNow.findIndex((r) => r.employeeId === focusNow)
      if (idx >= 0) {
        setPage(Math.floor(idx / PAGE_SIZE) + 1)
        return
      }
    }
    setPage(1)
  }, [search, filter])

  const totalPages = Math.max(1, Math.ceil(filtered.length / PAGE_SIZE))
  const currentPage = Math.min(page, totalPages)
  const pageRows = isFocus ? filtered : filtered.slice((currentPage - 1) * PAGE_SIZE, currentPage * PAGE_SIZE)

  // Re-attempt the scroll-into-view after the page jump above lands on the page that actually renders the focused
  // case. Both the phone cards and the table render, so take the copy the person can see.
  useEffect(() => {
    if (!focusEmployeeId) return
    const all = Array.from(listRef.current?.querySelectorAll<HTMLElement>('[data-focus-guard]') ?? [])
    const el = all.find((e) => e.offsetParent !== null) ?? all[0]
    if (!el) return
    const reduce = window.matchMedia('(prefers-reduced-motion: reduce)').matches
    el.scrollIntoView({ behavior: reduce ? 'auto' : 'smooth', block: 'center' })
  }, [focusEmployeeId, currentPage])

  // A row action or bulk run is in flight: server-call controls are disabled, never silently dropped by runRowAction.
  const rowsBusy = busyRowId !== null || bulkPending || rowPending || awaitingFresh
  const markDeliveredSeq = dlg ? dlg.row.noticeItems.find((n) => n.id === dlg.noticeId)?.sequence : undefined
  const markDeliveredOrdinal = ['1st', '2nd', '3rd', '4th'][(markDeliveredSeq ?? 0) - 1] ?? 'latest'

  const from = filtered.length === 0 ? 0 : (currentPage - 1) * PAGE_SIZE + 1

  const CHIPS: { key: FilterKey; label: string; count: number }[] = [
    { key: 'all', label: 'All', count: chipCounts.all },
    { key: 'due', label: 'Notice due', count: chipCounts.due },
    { key: 'returned', label: 'Returned', count: chipCounts.returned },
    { key: 'repeat', label: 'Repeat AWOL', count: chipCounts.repeat },
    { key: 'no_outcome', label: 'Awaiting outcome', count: chipCounts.no_outcome },
  ]

  const onFocusRow = (r: ActiveRow) => r.employeeId === focusEmployeeId
  const rowCheckbox = (r: ActiveRow) =>
    r.returnedInfo.needsFollowUp && r.returnedInfo.noticeId ? (
      <label className={cn('inline-flex items-center justify-center', TAP_ICON_MD)}>
        {/* tap-ok: the wrapping <label> is the 44px target below md */}
        <input
          type="checkbox"
          aria-label={`Select ${r.name}'s returned letter`}
          checked={selected.has(r.returnedInfo.noticeId)}
          onChange={() => toggleSelectOne(r.returnedInfo.noticeId as string)}
          className="rounded border-input"
        />
      </label>
    ) : null

  /** The row's main button; the same one in the table's Actions cell and on the phone card. */
  const mainButton = (r: ActiveRow) => {
    const main = mainActionFor(r, canEdit)
    return main ? (
      <Button
        type="button"
        aria-label={`${main.label} for ${r.name}`}
        disabled={rowsBusy}
        onClick={() => handleRowAction(main.kind, r, main.noticeId)}
        className={TAP_MD}
      >
        {main.label}
      </Button>
    ) : null
  }
  const menu = (r: ActiveRow) => <RowActionsMenu row={r} canEdit={canEdit} onAction={handleRowAction} busy={rowsBusy} />

  // Every column the table had stays (today's order); the phone card takes name / code / chips / fact / main action / menu from the tagged
  // ones and puts the rest in Details. The card-only columns (code, chips) carry what the table shows inside its Guard and Delivery cells.
  const progressCell = (r: ActiveRow, compact: boolean) => (
    <>
      <NoticeTracker row={r} compact={compact} />
      {r.dueNextSequence != null && r.dueMissingFields.includes('ao_control_no') && (
        <div className="mt-1" title="No assignment-order control number on record — the letter will omit the AO clause.">
          <StatusChip tone="warning" icon="attention">No order number</StatusChip>
        </div>
      )}
    </>
  )
  const columns: RTColumn<ActiveRow>[] = [
    ...(showBulkColumn ? [{
      id: 'select', cardLabel: '', thClassName: 'w-24 px-2', tdClassName: 'px-2',
      label: (
        <label className={cn('flex cursor-pointer items-center gap-1.5 font-normal normal-case tracking-normal text-muted-foreground', TAP_MD)}>
          {/* tap-ok: the wrapping <label> is the 44px target below md */}
          <input
            type="checkbox"
            aria-label={`Select all returned (${eligibleIds.length})`}
            checked={allEligibleSelected}
            ref={(el) => { if (el) el.indeterminate = !allEligibleSelected && selected.size > 0 }}
            onChange={toggleSelectAll}
            className="rounded border-input"
          />
          <span>Select all returned ({eligibleIds.length})</span>
        </label>
      ),
      render: rowCheckbox,
    } satisfies RTColumn<ActiveRow>] : []),
    { id: 'n', label: '#', cardLabel: '', thClassName: 'w-8 px-2', tdClassName: 'px-2', render: (_r, i) => <span className="tabular-nums text-muted-foreground">{from + i}</span> },
    {
      id: 'guard', label: 'Guard', card: 'name', thClassName: 'px-2', tdClassName: 'px-2',
      render: (r) => (
        <div className="space-y-0.5">
          <div className="flex flex-wrap items-center gap-2">
            <span
              className="text-sm font-medium"
              data-focus-guard={onFocusRow(r) ? '' : undefined}
              aria-current={onFocusRow(r) ? 'true' : undefined}
            >
              {r.name}
            </span>
            <RepeatAwolBadge priorCount={r.priorCount} />
            {r.linkedIas && <DisciplineCaseChip iasId={r.linkedIas.id} blotterCaseNo={r.linkedIas.blotterCaseNo} />}
          </div>
          <div className="text-xs text-muted-foreground">{r.guardCode}</div>
          {r.contactNumber && (
            <div className="flex items-center gap-1 text-xs text-muted-foreground">
              <Phone className="size-3" aria-hidden="true" />
              <PhoneNumber value={r.contactNumber} compact />
            </div>
          )}
          <AddressCell row={r} canEdit={canEdit} onAction={handleRowAction} />
        </div>
      ),
      // The card: the tick (Returned filter) beside the name; the code and phone are its next line, the chips its next.
      cardRender: (r) => (
        <span className="flex items-start gap-2">
          {showBulkColumn && rowCheckbox(r)}
          <span data-focus-guard={onFocusRow(r) ? '' : undefined} aria-current={onFocusRow(r) ? 'true' : undefined}>{r.name}</span>
        </span>
      ),
    },
    {
      id: 'code', label: 'Guard code', card: 'code', tableHidden: true,
      render: (r) => (
        <>
          <span>{r.guardCode}</span>
          {r.contactNumber && (
            <span className="mt-0.5 flex items-center gap-1 font-sans">
              <Phone className="size-3" aria-hidden="true" />
              <PhoneNumber value={r.contactNumber} compact className={TAP_MD} />
            </span>
          )}
        </>
      ),
    },
    // Card-only: the case's first two chips on the front (one ordered list, see rowChips); later chips, the mailing address and the last day-off spill into Details.
    { id: 'chip-1', label: 'Flag', card: 'chip', tableHidden: true, render: (r) => rowChips(r)[0] ?? null },
    { id: 'chip-2', label: 'Flag', card: 'chip', tableHidden: true, render: (r) => rowChips(r)[1] ?? null },
    {
      id: 'more-flags', label: 'More flags', card: 'chip', tableHidden: true,
      render: (r) => {
        const more = rowChips(r).slice(2)
        return more.length > 0 ? <span className="inline-flex flex-wrap items-center gap-2">{more}</span> : null
      },
    },
    // Card-only: the table shows the address inside its Guard cell; on the phone it is its own Details entry (with the edit pencil).
    { id: 'address', label: 'Mailing address', card: 'chip', tableHidden: true, render: (r) => <AddressCell row={r} canEdit={canEdit} onAction={handleRowAction} /> },
    { id: 'day-off', label: 'Last day-off', card: 'chip', tableHidden: true, render: (r) => (r.lastDayOff ? <span className="tabular-nums">{fmtDate(r.lastDayOff)}</span> : null) },
    {
      id: 'detachment', label: 'Detachment', thClassName: 'w-24 px-2', tdClassName: 'px-2',
      render: (r) => (
        <div className="space-y-0.5">
          <div className="text-sm">{r.detachment}</div>
          {(r.shift || r.periodCode) && (
            <div className="text-xs text-muted-foreground">
              {r.shift && <span>Shift <span className="uppercase">{r.shift}</span></span>}
              {r.shift && r.periodCode && ' · '}
              {r.periodCode && <span>Period <span className="tabular-nums">{r.periodCode}</span></span>}
            </div>
          )}
        </div>
      ),
    },
    {
      id: 'last-duty', label: 'Last duty', card: 'fact', thClassName: 'w-[5.5rem] px-2', tdClassName: 'px-2',
      render: (r) => (
        <div className="space-y-1">
          <div className="text-sm tabular-nums">{fmtShort(r.lastDuty) || '—'}</div>
          <AgingChip days={r.agingDays} />
          {r.lastDayOff && <div className="text-xs text-muted-foreground">Last day-off <span className="tabular-nums">{fmtDate(r.lastDayOff)}</span></div>}
        </div>
      ),
      cardRender: (r) => <span className="tabular-nums">Last duty {fmtShort(r.lastDuty) || '—'}{r.agingDays != null ? ` · ${r.agingDays} days` : ''}</span>,
    },
    {
      id: 'progress', label: 'Notice progress', thClassName: 'w-[9.5rem] px-2', tdClassName: 'px-2',
      render: (r) => progressCell(r, true),
      cardRender: (r) => progressCell(r, false),
    },
    {
      id: 'delivery', label: 'Delivery', thClassName: 'w-28 px-2', tdClassName: 'px-2',
      render: (r) => (
        <>
          <DeliveryCell row={r} />
          <FollowUpStrip row={r} onAction={handleRowAction} canEdit={canEdit} busy={rowsBusy} />
        </>
      ),
      // The state and aging chips are on the card's front: Details keep the proof line, the request link and the follow-up actions.
      cardRender: (r) => (
        !r.noticeItems.some((n) => n.proofPath) && !r.pendingRbtd && !followUpStripVisible(r, canEdit, false) ? null : (
        <>
          <DeliveryCell row={r} showState={false} />
          <FollowUpStrip row={r} onAction={handleRowAction} canEdit={canEdit} busy={rowsBusy} withAging={false} />
        </>
        )
      ),
    },
    { id: 'reason', label: 'Reason', thClassName: 'px-2', tdClassName: 'px-2', render: (r) => <span className="block break-words text-sm">{r.reason || '—'}</span> },
    // Pinned right when the table scrolls sideways; 16rem holds the widest pair ("Mark delivered" 130px + gap + "Action ···" 89px + 16px padding = 243px).
    // Table widths at 1366 (wrapper ~1040px, cells px-2): # 32 · Guard + Reason share the rest · Detachment 96 · Last duty 88 · Notice progress 152 (2×2 boxes)
    // · Delivery 112 · Actions 256 (+ Select 96 on the Returned filter) → fixed 736 (832 with Select); no sideways scroll.
    {
      id: 'actions', label: 'Actions', card: 'mainAction', pinEnd: '16rem', align: 'right', thClassName: 'px-2', tdClassName: 'px-2',
      render: (r) => <div className="flex items-center justify-end gap-2">{mainButton(r)}{menu(r)}</div>,
      cardRender: mainButton,
    },
    { id: 'menu', label: 'Action menu', card: 'menu', tableHidden: true, render: menu },
  ]

  return (
    <div className="space-y-3">
      {/* Row dialogs — one instance each, for whichever row opened it */}
      {/* tap-ok: display:none input, opened by the menu item — never tapped directly */}
      <input ref={fileInputRef} type="file" accept="image/*,application/pdf" className="hidden" onChange={handleProofChosen} />
      {dlg?.kind === 'clear' && <ClearDialog open onOpenChange={closeDlg(dlg)} caseId={dlg.row.id} onSaved={refreshLocked} />}
      {dlg?.kind === 'address' && (
        <AddressEditDialog
          open
          onOpenChange={closeDlg(dlg)}
          employeeId={dlg.row.employeeId}
          guardName={dlg.row.name}
          initial={dlg.row.address}
          bounce={bounceHint(dlg.row.returnedInfo)}
          onSaved={refreshLocked}
        />
      )}
      {dlg?.kind === 'return' && <MarkReturnedDialog open onOpenChange={closeDlg(dlg)} noticeId={dlg.noticeId} onSaved={refreshLocked} />}
      {dlg?.kind === 'writeOff' && dlg.noticeId && (
        <AcknowledgeDialog noticeId={dlg.noticeId} open onOpenChange={closeDlg(dlg)} onDone={refreshLocked} />
      )}
      {dlg?.kind === 'discipline' && (
        <FileDisciplineDialog
          open
          onOpenChange={closeDlg(dlg)}
          caseId={dlg.row.id}
          guardName={dlg.row.name}
          detachmentName={dlg.row.detachment}
          sentCount={dlg.row.notices.filter((n) => n?.date_sent).length}
          isPermanent={false}
        />
      )}
      <ConfirmActionDialog
        open={dlg?.kind === 'removeProof'}
        onOpenChange={closeDlg(dlg)}
        title="Remove delivery proof?"
        description="This deletes the uploaded proof photo/PDF for this notice. You can attach a new one afterward."
        confirmLabel="Remove proof"
        confirmVariant="destructive"
        confirmDisabled={rowsBusy}
        onConfirm={() => {
          const d = dlg
          setDlg(null)
          if (d?.noticeId) { const id = d.noticeId; mutate(d.row, () => removeNoticeProof(id)) }
        }}
      />
      <ConfirmActionDialog
        open={dlg?.kind === 'markDelivered'}
        onOpenChange={closeDlg(dlg)}
        title={dlg ? `Mark the ${markDeliveredOrdinal} notice to ${dlg.row.name} delivered?` : ''}
        description="This can't be changed back to “mailed” from the app."
        confirmLabel="Mark delivered"
        confirmDisabled={rowsBusy}
        onConfirm={() => {
          const d = dlg
          setDlg(null)
          if (d?.noticeId) { const id = d.noticeId; mutate(d.row, () => setNoticeDelivery({ noticeId: id, status: 'delivered' })) }
        }}
      />

      {/* The rows on screen predate a save and the re-read could not reach the server: the row actions stay off until fresh rows land. Say so, and offer the way out. */}
      {awaitingFresh && (
        <Alert role="status" className="flex flex-wrap items-center gap-3 border-warning-border bg-warning-surface text-warning-fg-strong">
          <TriangleAlert aria-hidden="true" />
          <AlertDescription className="min-w-0 flex-1 break-words text-warning-fg-strong">
            We couldn&apos;t confirm the latest data. Retry before acting on these rows; row actions stay off until it loads.
          </AlertDescription>
          <Button type="button" variant="outline" className={TAP_MD} onClick={refreshLocked}>
            Retry
          </Button>
        </Alert>
      )}

      {/* A side check that could not be read: the list still shows, its flags may be missing */}
      {sideChecksFailed.length > 0 && (
        <Alert className="flex flex-wrap items-center gap-3 border-warning-border bg-warning-surface text-warning-fg-strong">
          <TriangleAlert aria-hidden="true" />
          <AlertDescription className="min-w-0 flex-1 break-words text-warning-fg-strong">
            Couldn&apos;t check: {sideChecksFailed.join(', ')}. Those flags may be missing.
          </AlertDescription>
          <Button type="button" variant="outline" className={TAP_MD} onClick={() => void safeRefresh()}>
            Retry
          </Button>
        </Alert>
      )}

      {/* Toolbar */}
      <div className="flex flex-wrap items-center gap-2">
        <Input
          type="search"
          aria-label="Search cases"
          placeholder="Search guard, code, detachment…"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          className={cn('w-full sm:w-64', TAP_MD)}
        />
        {!isFocus && (
          <div role="group" aria-label="Filter cases" className="flex flex-wrap items-center gap-2 md:gap-1 rounded-lg bg-muted p-[3px] text-muted-foreground">
            {CHIPS.map((chip) => (
              <button
                key={chip.key}
                type="button"
                onClick={() => setFilter(chip.key)}
                aria-pressed={filter === chip.key}
                className={cn(
                  TAP_MD,
                  'inline-flex items-center justify-center rounded-md border border-transparent px-3 py-1 text-xs font-medium whitespace-nowrap transition-all',
                  'focus-visible:outline-none focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/50',
                  filter === chip.key ? 'bg-background text-foreground shadow-sm' : 'text-foreground/60 hover:text-foreground',
                )}
              >
                {chip.label}
                <span className="ml-1.5 tabular-nums opacity-70">{chip.count}</span>
              </button>
            ))}
          </div>
        )}
        <div className="ml-auto flex items-center gap-2">
          <ExportCsvButton exportPath={exportPath} label="Export CSV" />
        </div>
      </div>

      {/* Deep-link banner */}
      {isFocus && (
        <div className="flex items-center justify-between gap-2 rounded-md border border-info-fg/30 bg-info-bg px-3 py-2 text-sm text-info-fg">
          <span>Showing the case linked from a movement.</span>
          {/* tap-ok: inline link mid-sentence in a banner / empty-state line */}
          <Link href="/dashboard/admin/deployment/awol-notices/active" className="font-medium underline">Show all</Link>
        </div>
      )}

      {/* Summary */}
      <p className="text-sm text-muted-foreground">
        {filtered.length} active case{filtered.length !== 1 ? 's' : ''}
        {search ? ` matching "${search}"` : ''} · sorted by longest AWOL first
      </p>

      {/* List: phone cards + table (ResponsiveTable renders both; CSS shows one) */}
      {filtered.length === 0 ? (
        <div className="rounded-lg border bg-card">
          {!isFocus && (search || filter !== 'all') ? (
            <EmptyState
              kind="no-match"
              message={search ? 'No cases match your search.' : 'No cases match this filter.'}
              onClearFilters={() => { setSearch(''); setFilter('all') }}
            />
          ) : (
            <EmptyState
              kind="nothing-yet"
              message={
                isFocus ? (
                  <>
                    No active AWOL case for this guard.
                    {tabHint && (
                      <>
                        {' '}Their case is on the <span className="font-medium">{TAB_LABEL[tabHint.tab]}</span> tab.{' '}
                        {/* tap-ok: inline link mid-sentence in a banner / empty-state line */}
                        <Link href={tabHint.href} className="font-medium text-link underline">View it →</Link>
                      </>
                    )}
                  </>
                ) : 'No active AWOL cases.'
              }
            />
          )}
        </div>
      ) : (
        <div ref={listRef} className="space-y-2">
          <ResponsiveTable
            columns={columns}
            rows={pageRows}
            rowKey={(r) => r.id}
            cardVariant="list"
            rowPadClass="py-3"
            rowClassName={(r) => (onFocusRow(r) ? 'bg-info-bg ring-2 ring-inset ring-info-fg/40' : '')}
            cardsHeader={showBulkColumn ? (
              <label className={cn('flex items-center gap-2 text-sm', TAP_MD)}>
                {/* tap-ok: the wrapping <label> is the 44px target below md */}
                <input
                  type="checkbox"
                  aria-label={`Select all returned (${eligibleIds.length}) on phone`}
                  checked={allEligibleSelected}
                  ref={(el) => { if (el) el.indeterminate = !allEligibleSelected && selected.size > 0 }}
                  onChange={toggleSelectAll}
                  className="rounded border-input"
                />
                Select all returned ({eligibleIds.length})
              </label>
            ) : undefined}
          />
          {!isFocus && filtered.length > PAGE_SIZE && (
            <div className="overflow-hidden rounded-lg border">
              <PaginationFooter
                page={currentPage}
                perPage={PAGE_SIZE}
                total={filtered.length}
                prevHref={currentPage > 1 ? `p${currentPage - 1}` : null}
                nextHref={currentPage < totalPages ? `p${currentPage + 1}` : null}
                perPageOptions={[PAGE_SIZE]}
                onPerPageChange={() => {}}
                onPageSelect={setPage}
                onNavigate={(href) => setPage(Number(href.slice(1)))}
              />
            </div>
          )}
        </div>
      )}

      {/* Bulk action bar — Returned filter only, when 1+ letters selected */}
      {showBulkColumn && selected.size > 0 && (
        <div className="sticky bottom-2 z-10 mx-auto flex w-fit max-w-full flex-wrap items-center gap-2 rounded-lg border bg-card px-3 py-2 shadow-lg">
          <span className="text-sm text-muted-foreground">
            {selected.size} selected{hiddenSelectedCount > 0 ? ` (${hiddenSelectedCount} hidden by search)` : ''}
          </span>
          {overCap && (
            <span className="text-xs font-medium text-danger-fg">
              Max {BULK_RETURNED_CAP} per run — narrow your selection ({selected.size} selected)
            </span>
          )}
          <Button type="button" disabled={rowsBusy || overCap} onClick={() => setBulkQueueOpen(true)} className={TAP_MD}>
            Queue re-mail ({selected.size})
          </Button>
          <Button type="button" variant="outline" disabled={rowsBusy || overCap} onClick={() => setBulkAckOpen(true)} className={TAP_MD}>
            Stop chasing ({selected.size})…
          </Button>
          <Button type="button" variant="outline" disabled={bulkPending} onClick={() => setSelected(new Set())} className={TAP_MD}>
            Clear
          </Button>
        </div>
      )}

      {/* Bulk queue re-mail — confirm */}
      <ConfirmActionDialog
        open={bulkQueueOpen}
        onOpenChange={setBulkQueueOpen}
        title={`Queue re-mail for ${selected.size} returned letter${selected.size === 1 ? '' : 's'}?`}
        description="Each rides the next weekly batch."
        confirmLabel="Queue re-mail"
        pendingLabel="Queuing…"
        pending={bulkPending}
        confirmDisabled={rowsBusy}
        onConfirm={handleBulkQueueRemail}
      />

      {/* Bulk write-off */}
      <BulkWriteOffDialog
        count={selected.size}
        open={bulkAckOpen}
        onOpenChange={setBulkAckOpen}
        onConfirm={handleBulkAcknowledge}
        pending={bulkPending}
      />
    </div>
  )
}
