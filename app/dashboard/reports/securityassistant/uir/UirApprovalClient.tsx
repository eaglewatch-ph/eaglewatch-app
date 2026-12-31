'use client'

import { useEffect, useMemo, useState, useTransition, useCallback, useRef } from 'react'
import { useRouter, useSearchParams } from 'next/navigation'
import Link from 'next/link'
import FiledLateChip from '@/components/uir/FiledLateChip'
import PullToRefresh from '@/components/admin/queue-page/PullToRefresh'
import PeriodFilterChips from '@/components/PeriodFilterChips'
import { Card, CardContent } from '@/components/ui/card'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription, DialogFooter } from '@/components/ui/dialog'
import {
  AlertDialog,
  AlertDialogContent,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogCancel,
  AlertDialogAction,
} from '@/components/ui/alert-dialog'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import SortIndicator from '@/components/admin/queue-page/SortIndicator'
import type { DeviationsLinkAccess } from '@/lib/uir/deviations-link'
import type { UirSortKey, NoUirShortfallRow, NoUirShortWindow, NoUirDayRow } from '@/lib/uir/queue-filters'
import NoUirGuardsModal, { NO_UIR_INVALID_RANGE_TEXT, NO_UIR_LOAD_FAILED_TEXT, TODAY_NOT_COUNTED_TEXT } from './NoUirGuardsModal'
import { UIR_SECTIONS, type UirSectionKey } from '@/lib/uir/sections'
import UirColumnControls from './UirColumnControls'
import { useUirColumnVisibility, visibleColSpan, UIR_HIDEABLE_COLUMNS } from '@/lib/uir/column-visibility'
import { useUirDensity } from '@/lib/uir/density'
import { fetchFullUir } from '@/lib/uir/fetch-full-uir'
import { useUirCopy } from '@/lib/uir/use-uir-copy'
import { uirPdfHref } from '@/lib/uir/copy-uir'
import type { UirForCopy } from '@/lib/uir/format-uir-copy'
import { Textarea } from '@/components/ui/textarea'
import { Label } from '@/components/ui/label'
import ReportStatusBadge from '@/components/reports/ReportStatusBadge'
import SaFilterSelect from '@/components/reports/SaFilterSelect'
import { CoveringViewOnlyBadge } from './CoveringViewOnlyBadge'
import { approveUirAction, reviseUirAction, rejectUirAction, returnToPendingUirAction, setUirStatusBulk, getUirSectionIds, reassignUirs } from './actions'
import { softDeleteUirs } from '@/app/dashboard/admin/reports-trash/actions'
import { noteServerReached, useSafeRefresh } from '@/lib/ui/safe-refresh'
import { useRowSelection } from '@/components/admin/bulk/useRowSelection'
import BulkBar, { type BulkBarAction } from '@/components/admin/bulk/BulkBar'
import ReassignDialog, { type ReassignResult } from '@/components/admin/bulk/ReassignDialog'
import { BULK_CAP } from '@/lib/uir/bulk'
import type { UirStatus } from '@/lib/uir/queue-filters'
import type { UirReviewStatus } from '@/types/reports'
import { RISK_CATEGORY_COLORS, type RiskCategory } from '@/types/reports'
import UirViewSheet from './UirViewSheet'
import { McdoRowsProvider, McdoRowChip } from './McdoRowsContext'
import type { McdoChipData } from '@/components/reports/McdoSendChip'
import McdoApproveFields from '@/components/reports/McdoApproveFields'
import { mcdoCardTally, type McdoCardSummary } from '@/lib/mcdo-form/card'
import type { McdoStatus } from '@/lib/mcdo-form/types'
import { ReportTextProvider } from '@/components/reports/ai-grammar/ReportTextProvider'
import UirAiChip from '@/components/reports/ai-grammar/UirAiChip'
import UirAiFilterChip from '@/components/reports/ai-grammar/UirAiFilterChip'
import UirRowCountBridge, { type PublishRowCount } from '@/components/reports/ai-grammar/UirRowCountBridge'
import { useUirAiMembership } from '@/components/reports/ai-grammar/useUirAiMembership'
import { useUirPendingCounts } from '@/components/reports/ai-grammar/useUirPendingCounts'
import { PENDING_COUNT_MAX_IDS } from '@/lib/ai-grammar/config'
import { tallyUirPending, rowNudgeText, bulkNudgeText, type PendingTally } from '@/components/reports/ai-grammar/uir-pending-tally'
import UirAiNudgeDialog, { type UirAiNudge } from '@/components/reports/ai-grammar/UirAiNudgeDialog'
import type { NarrativeValues } from '@/lib/reports/narrative-fields'
import { UirShareLinkDialog } from './UirShareLinkDialog'
import { UirLiveLinkChip } from './UirLiveLinkChip'
import { toast } from 'sonner'
import ConfirmActionDialog from '@/components/ConfirmActionDialog'
import { isNextRedirect } from '@/lib/offline/queue-handlers'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'
import { maybeDoneText, failedText, actionFailureText } from '@/lib/ui/failure-text'
import { isSignedOutRejection } from '@/lib/auth/signed-out'
import { BackToTop } from '@/components/ui/BackToTop'
import ViewToggle from '@/components/ui/ViewToggle'
import CardColumnsControl from '@/components/admin/CardColumnsControl'
import { useTableView } from '@/lib/use-table-view'
import { cn } from '@/lib/utils'
import { TAP_SLOP_MD } from '@/lib/ui/tap-target'
import { useCardColumns, CARD_GRID_CLASS, type CardCols } from '@/lib/use-card-columns'
import { useRememberedPageSize } from '@/lib/ui/use-remembered-page-size'
import { useUrlParams } from '@/lib/use-url-params'
import { TAP_MD, TAP_ICON_MD, TAP_ALWAYS, TAP_SELECT_ALWAYS } from '@/lib/ui/tap-target'
import { formatPhtDateTime } from '@/lib/datetime/pht-datetime'
import { formatShortDatePHT } from '@/lib/datetime/pht'
import { PhtDateTime } from '@/components/datetime/PhtDateTime'

type UirRow = {
  id: string
  uir_ref: string | null
  incident_date: string
  created_at: string
  /** The guard's Submit tap (null on rows filed before the column existed); the "Filed late" chip prefers it over created_at. */
  filed_at?: string | null
  incident_type: string | null
  risk_category: string | null
  review_status: string
  store_id: string | null
  store_name: string | null
  detachment_id: string | null
  detachment_name: string | null
  guard_id: string
  guard_name: string | null
  reviewed_at: string | null
  reviewer_id: string | null
  reviewer_name: string | null
  reviewer_notes: string | null
  approved_at: string | null
  approved_by: string | null
  approved_by_name: string | null
  rejected_at: string | null
  rejected_by: string | null
  rejected_by_name: string | null
  rejection_reason: string | null
  revised_at: string | null
  /** Readable only through a coverage window (the viewer covers this site): no select box, no review / share controls. Server-computed, never the gate. */
  view_only?: boolean
}

interface Props {
  pending: UirRow[]
  forRevision: UirRow[]
  rejected: UirRow[]
  approved: UirRow[]
  counts: { pending: number; for_revision: number; rejected: number; approved: number; total: number }
  /** Own-scope row count per section, sent only when covered (view-only) sites are listed: "Select all N matching" counts these, since
   *  `counts` also includes rows that carry no select box. A section that is absent falls back to `counts`. */
  ownCounts?: Partial<Record<'pending' | 'for_revision' | 'rejected' | 'approved', number>>
  pageSize: number
  pages: { pending: number; for_revision: number; rejected: number; approved: number }
  filters: { from: string; to: string; storeId: string; saId: string; guard: string }
  sort: { key: string | null; dir: 'asc' | 'desc' }
  /** One row per guard with a lacking (< 2 UIR) duty day in `shortWindow`, from `uir_shortfall_by_guard` (already scoped and filtered by the server). */
  shortfalls: NoUirShortfallRow[]
  /** The shortfall read failed: the No-UIR card shows "—" and the modal a retry text, never a silent 0. */
  shortfallError: boolean
  /** Per-day counts for the team calendar; null unless the page was opened with `nuview=calendar`. `error` = the read failed (never an empty calendar). */
  /** Does any client of this section have "UIRs required" ON? false = the card shows the section note and is not clickable. Default true. */
  uirsRequired?: boolean
  shortfallByDay?: { rows: NoUirDayRow[]; error: boolean } | null
  /** The list for the day picked on the calendar (`nuday`); null when no day is picked. The card and `shortfalls` never change with it. */
  dayShortfalls?: { day: string; rows: NoUirShortfallRow[]; error: boolean } | null
  /** The effective No-UIR window (this month up to yesterday unless a period is picked). */
  shortWindow: NoUirShortWindow
  guardNamesById: Record<string, string>
  detachmentNamesById: Record<string, string>
  /** Who may open a guard's Deviations page from the No-UIR modal (server-computed; default = nobody, the modal then links to UIR history). */
  deviationsAccess?: DeviationsLinkAccess
  isAdmin: boolean
  isSuperAdmin: boolean
  /** Classification axis, computed server-side and threaded down — never re-derive in a child. Defaults false so an unthreaded caller fails closed. */
  canEdit?: boolean
  sas: { id: string; name: string; storeIds: string[]; detachmentIds: string[] }[]
  stores: { id: string; name: string }[]
  storeToSaName: Record<string, string>
  detachmentToSaName: Record<string, string>
  liveShareIds: string[]
  /** Which client's UIR section this queue belongs to. Threaded into
   *  getUirSectionIds so "select all N matching" resolves the same client
   *  scope the page rendered from. */
  sectionKey: UirSectionKey
  /** The server-computed UIR review hint (reviewHint('uir_review')): chips, the sheet's AI panel and the per-row review cache. A network hint, never the gate. */
  aiReviewHint?: boolean
  /** McDo send state per approved UIR id (McDonald's section only; empty elsewhere). */
  mcdoChips?: Record<string, McdoChipData>
  /** McDonald's section only: the "Sent to McDo" card's numbers (server-loaded, scoped to the viewer). null/absent = no card. */
  mcdoCard?: McdoCardSummary | null
  /** The URL asks for the "AI suggestions" filter (`ai=1`) AND the viewer may review. The Pending list is already
   *  narrowed to the whole-section matching set by the server — unless `aiFilterUnavailable`. */
  aiFilter?: boolean
  /** The server could not compute the matching set: the Pending list is UNFILTERED and a notice must say so. */
  aiFilterUnavailable?: boolean
  // Server-computed (todayPHT()) — threaded to PeriodFilterChips so it never
  // has to derive "today" from the device clock, which can disagree with the
  // server HTML and fail hydration.
  today: string
}

// Risk chip — fixed-width pill with centered text so the column reads as
// a clean vertical rhythm regardless of label length (Red / Orange /
// Blue / Green). Color of the chip itself encodes the category, so the
// "Code " prefix is redundant in this context.
function RiskCodeBadge({ value }: { value: string | null }) {
  if (!value) {
    return (
      <span className="inline-flex items-center justify-center w-20 px-2 py-0.5 rounded-full border border-gray-200 text-[11px] text-gray-300">
        —
      </span>
    )
  }
  const v = value as RiskCategory
  const color = RISK_CATEGORY_COLORS[v] ?? 'bg-gray-100 border-gray-300 text-gray-700'
  const label = value.charAt(0).toUpperCase() + value.slice(1)
  return (
    <span className={`inline-flex items-center justify-center w-20 px-2 py-0.5 rounded-full border text-[11px] font-semibold whitespace-nowrap ${color}`}>
      {label}
    </span>
  )
}

// Two-line date/time for narrow columns — date on top, time below.
// Saves horizontal space (Submitted + Incident columns were the widest).
function DateTimeStacked({ iso }: { iso: string | null }) {
  if (!iso) return <span className="text-gray-400">—</span>
  const d = new Date(iso)
  const date = d.toLocaleDateString('en-PH', { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'Asia/Manila' })
  const time = d.toLocaleTimeString('en-PH', { hour: 'numeric', minute: '2-digit', hour12: true, timeZone: 'Asia/Manila' })
  return (
    <span className="block leading-tight">
      <span className="block">{date}</span>
      <span className="block text-[11px] text-gray-500">{time}</span>
    </span>
  )
}

// Renders the actor + timestamp for the row's current status. Pending rows
// don't have an action attribution yet; the other three statuses each have
// their own (reviewer / approver / rejecter) tracked on dedicated columns.
function ActionAttribution({ row }: { row: UirRow }) {
  let when: string | null = null
  let who: string | null = null
  let label = ''
  if (row.review_status === 'for_revision') {
    when = row.reviewed_at
    who  = row.reviewer_name
    label = 'Sent by'
  } else if (row.review_status === 'approved') {
    when = row.approved_at ?? row.reviewed_at
    who  = row.approved_by_name ?? row.reviewer_name
    label = 'Approved by'
  } else if (row.review_status === 'rejected') {
    when = row.rejected_at
    who  = row.rejected_by_name
    label = 'Rejected by'
  } else {
    return null
  }
  if (!when && !who && !(row.review_status === 'rejected' && row.rejection_reason)) return null
  return (
    <div className="text-[10px] text-gray-500 mt-1 leading-tight">
      {(when || who) && (
        <p>
          {label} <span className="text-gray-700">{who ?? '—'}</span>
          {when && <span className="block text-gray-400"><PhtDateTime value={when} preset="medium" /></span>}
        </p>
      )}
      {/*
        Rejected UIRs show the reason directly under the attribution so
        admins / SAs can scan the queue without opening every row. Going
        forward the reason is required server-side (see actions.ts), but
        legacy rows submitted before that rule may still be empty.
      */}
      {row.review_status === 'rejected' && (
        <p className="mt-1 text-left text-red-700 italic break-words whitespace-pre-wrap">
          {row.rejection_reason
            ? <>"{row.rejection_reason}"</>
            : <span className="text-gray-400 not-italic">No reason recorded.</span>}
        </p>
      )}
    </div>
  )
}

// Mobile sort options — label + (key, dir). Date-ish columns lead with desc
// (Newest) since "most recent first" is the queue's natural default.
const UIR_MOBILE_SORT_OPTIONS: { value: string; label: string }[] = [
  { value: 'guard:asc',          label: 'Guard (A–Z)' },
  { value: 'guard:desc',         label: 'Guard (Z–A)' },
  { value: 'detachment:asc',     label: 'Detachment (A–Z)' },
  { value: 'detachment:desc',    label: 'Detachment (Z–A)' },
  { value: 'risk:asc',           label: 'Risk (A–Z)' },
  { value: 'risk:desc',          label: 'Risk (Z–A)' },
  { value: 'incident_type:asc',  label: 'Incident type (A–Z)' },
  { value: 'incident_type:desc', label: 'Incident type (Z–A)' },
  { value: 'submitted:desc',     label: 'Submitted (Newest)' },
  { value: 'submitted:asc',      label: 'Submitted (Oldest)' },
  { value: 'incident:desc',      label: 'Incident (Newest)' },
  { value: 'incident:asc',       label: 'Incident (Oldest)' },
  { value: 'status:desc',        label: 'Status date (Newest)' },
  { value: 'status:asc',         label: 'Status date (Oldest)' },
]

export default function UirApprovalClient({
  pending, forRevision, rejected, approved,
  counts, ownCounts, pageSize, pages, filters, sort,
  shortfalls, shortfallError, uirsRequired = true, shortfallByDay = null, dayShortfalls = null, shortWindow, guardNamesById, detachmentNamesById, deviationsAccess,
  isAdmin, isSuperAdmin, canEdit = false, sas, stores, storeToSaName, detachmentToSaName,
  liveShareIds, sectionKey, today, aiReviewHint = false, aiFilter = false, aiFilterUnavailable = false, mcdoChips = NO_MCDO_CHIPS, mcdoCard = null,
}: Props) {
  const router = useRouter()
  const safeRefresh = useSafeRefresh()
  const searchParams = useSearchParams()
  const { writeParams, readParams } = useUrlParams()

  const liveShareSet = useMemo(() => new Set(liveShareIds), [liveShareIds])

  // Cards/Table toggle + 1/2/3-column switch (parity with the Critical Incident
  // dashboard) — persisted per user. Default is table; phones default to cards
  // via useTableView's own breakpoint logic.
  const [view, changeView] = useTableView('ewUirQueueView')
  const [cardCols, setCardCols] = useCardColumns('eaglewatch.uir-queue.cardCols.v1')

  const setParams = useCallback((updates: Record<string, string | null>, opts?: { keepPages?: boolean }) => {
    writeParams((next) => {
      for (const [k, v] of Object.entries(updates)) {
        if (v === null || v === '') next.delete(k); else next.set(k, v)
      }
      if (!opts?.keepPages) {
        next.delete('p_pending'); next.delete('p_for_revision'); next.delete('p_rejected'); next.delete('p_approved')
      }
    })
  }, [writeParams])

  // Remember the chosen rows-per-page across visits; restore once on mount when
  // the URL carries no explicit size. Changing size resets every section to
  // page 1 (setParams clears the p_* params by default).
  const urlHasSize = searchParams.get('size') != null
  useRememberedPageSize('ewUirQueuePageSize', urlHasSize, pageSize, (n) => setParams({ size: String(n) }))

  const onSort = useCallback((key: string) => {
    let nextSort: string | null = key
    let nextDir: string | null = 'asc'
    if (sort.key === key) {
      if (sort.dir === 'asc') { nextDir = 'desc' }
      else { nextSort = null; nextDir = null } // third click clears
    }
    setParams({ sort: nextSort, dir: nextDir })
  }, [sort, setParams])

  // Dialog state
  type QueueSection = 'pending' | 'for_revision' | 'rejected' | 'approved'
  type DialogTarget =
    | { kind: 'single'; id: string }
    | { kind: 'bulk'; ids: string[]; section: QueueSection }
  const [reviseTarget, setReviseTarget] = useState<DialogTarget | null>(null)
  const [rejectTarget, setRejectTarget] = useState<DialogTarget | null>(null)
  const [reviseNote, setReviseNote] = useState('')
  const [rejectReason, setRejectReason] = useState('')
  const [reassign, setReassign] = useState<{ ids: string[] } | null>(null)
  // McDonald's bulk approve: one McDo status for every selected report (null = per the rules).
  const [bulkMcdoStatus, setBulkMcdoStatus] = useState<McdoStatus | null>(null)
  const [isPending, startTransition] = useTransition()
  // The delete dialog has its own transition: sharing isPending would open it already
  // "Deleting…" while Approve/Revise/Reject/Revert is in flight.
  const [isDeleting, startDelete] = useTransition()
  // Bulk-delete dialog: the target ({ ids, section }) is captured at click time — the count in
  // the title is the array sent to the action — and kept in its own state, with `open` driven
  // separately so the copy does not blank during the close animation.
  const [deleteTarget, setDeleteTarget] = useState<{ ids: string[]; section: QueueSection }>({ ids: [], section: 'pending' })
  const [deleteOpen, setDeleteOpen] = useState(false)

  // Optimistic status overrides — flip instantly on action; cleared when fresh server data lands.
  const [statusOverrides, setStatusOverrides] = useState<Map<string, string>>(new Map())
  useEffect(() => { setStatusOverrides(new Map()) }, [pending, forRevision, rejected, approved])
  function setOptimistic(id: string, status: string) {
    setStatusOverrides((prev) => { const n = new Map(prev); n.set(id, status); return n })
  }
  function revertOptimistic(id: string) {
    setStatusOverrides((prev) => { const n = new Map(prev); n.delete(id); return n })
  }
  function applyOverrides(rows: UirRow[], sectionKey: string): UirRow[] {
    if (statusOverrides.size === 0) return rows
    return rows
      .map((r) => { const o = statusOverrides.get(r.id); return o ? { ...r, review_status: o } : r })
      .filter((r) => r.review_status === sectionKey) // drop rows whose optimistic status left this section
  }

  // Per-section visible rows (post optimistic-override) + a selection per section.
  // AI-suggestions filter (3d-2): effective only when the URL asks for it AND the server could compute the set.
  const aiFilterActive = aiFilter && !aiFilterUnavailable
  // The AI-filter reconciliation refresh is a background one (no toast). Until a refresh lands the decided rows stay hidden, so skipping it
  // while the server is unreachable loses nothing: the next one that lands reconciles them.
  const refreshQueue = useCallback(() => { void safeRefresh({ silent: true }) }, [safeRefresh])
  // After an action RETURNS (ok or a returned error): the server answered, so a connection-lost toast the user followed is dismissed. A returned
  // error revalidates nothing, so a refresh owed from an earlier rejection runs now; an ok result is followed by its own refresh.
  const served = (failed: boolean) => { if (noteServerReached() && failed) void safeRefresh() }
  const membership = useUirAiMembership({ active: aiFilterActive, serverIds: pending.map((r) => r.id), serverProps: pending, refresh: refreshQueue })
  // Rows the filter no longer matches (their last suggestion was just decided) leave the list, the selection and the totals
  // at once; the reconciliation refresh makes the server agree.
  const visiblePending = applyOverrides(pending, 'pending').filter((r) => !membership.gone.has(r.id))
  const visibleRevision = applyOverrides(forRevision, 'for_revision')
  const visibleRejected = applyOverrides(rejected, 'rejected')
  const visibleApproved = applyOverrides(approved, 'approved')
  // 2026-10 AI grammar (3c): undecided-suggestion chips for the first PENDING_COUNT_MAX_IDS RAW pending rows
  // (raw, not the optimistic overlay, so a status flip never re-fetches). Read-only counts route.
  const ai = useUirPendingCounts(pending.slice(0, PENDING_COUNT_MAX_IDS).map((r) => r.id), aiReviewHint)
  const { publish: publishChipCount } = ai
  const { onPush: pushMembership } = membership
  const onAiRowCount = useCallback<PublishRowCount>((id, n, settled, source) => {
    publishChipCount(id, n)                // the chip count follows every push, denial included
    pushMembership(id, n, settled, source)
  }, [publishChipCount, pushMembership])

  const pendingSel = useRowSelection(visiblePending.filter((r) => !r.view_only).map((r) => r.id))
  const revisionSel = useRowSelection(visibleRevision.filter((r) => !r.view_only).map((r) => r.id))
  const rejectedSel = useRowSelection(visibleRejected.filter((r) => !r.view_only).map((r) => r.id))
  const approvedSel = useRowSelection(visibleApproved.filter((r) => !r.view_only).map((r) => r.id))
  const selByKey = { pending: pendingSel, for_revision: revisionSel, rejected: rejectedSel, approved: approvedSel } as const
  const bulkSelectionEmpty = pendingSel.count + revisionSel.count === 0
  useEffect(() => { if (bulkSelectionEmpty) setBulkMcdoStatus(null) }, [bulkSelectionEmpty])

  // Escape-to-clear: dismiss all section selections when nothing is open.
  // All overlays in this client (revise Dialog, reject AlertDialog, reassign
  // Dialog, noUir Dialog, per-row UirViewSheet) are Radix-based and render
  // with [data-state="open"] + role="dialog"/"alertdialog". The DOM query
  // below catches ALL of them — including child-owned sheets (viewOpen) that
  // don't bubble state up to the parent. The explicit state guard is kept as
  // belt-and-suspenders for any future non-Radix overlay.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return
      // Don't hijack Escape when any dialog/sheet/alert-dialog is open — let Radix close it.
      // Radix handles Escape in a document CAPTURE listener, closes the layer and
      // preventDefaults the Escape it consumed; React flushes that close (unmounting the
      // dialog) before this bubble listener runs, so the DOM query alone finds nothing.
      // Also honour an Escape that was already consumed.
      if (e.defaultPrevented || document.querySelector('[role="dialog"][data-state="open"], [role="alertdialog"][data-state="open"]')) return
      // Belt-and-suspenders: also guard explicit state flags (covers non-Radix overlays if any are added).
      if (reviseTarget !== null || rejectTarget !== null || reassign !== null) return
      const active = document.activeElement
      if (active && (active.tagName === 'INPUT' || active.tagName === 'TEXTAREA' || active.tagName === 'SELECT')) return
      const anySelected = pendingSel.count > 0 || revisionSel.count > 0 || rejectedSel.count > 0 || approvedSel.count > 0
      if (!anySelected) return
      pendingSel.clear()
      revisionSel.clear()
      rejectedSel.clear()
      approvedSel.clear()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [reviseTarget, rejectTarget, reassign, pendingSel, revisionSel, rejectedSel, approvedSel])

  // Guard search — local input debounced into the URL (loop-safe guard).
  const [guardInput, setGuardInput] = useState(filters.guard)
  const guardDebounceRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  useEffect(() => {
    if (guardInput === filters.guard) return
    guardDebounceRef.current = setTimeout(() => setParams({ guard: guardInput || null }), 300)
    return () => { if (guardDebounceRef.current) clearTimeout(guardDebounceRef.current) }
  }, [guardInput, filters.guard, setParams])

  const hasActiveFilters = !!(filters.storeId || filters.saId || filters.guard || filters.from || filters.to || guardInput || sort.key || aiFilter)
  function clearFilters() {
    if (guardDebounceRef.current) clearTimeout(guardDebounceRef.current)
    setGuardInput('')
    writeParams((sp) => {
      for (const k of ['store', 'sa', 'guard', 'from', 'to', 'sort', 'dir', 'size', 'ai', 'p_pending', 'p_for_revision', 'p_rejected', 'p_approved']) {
        sp.delete(k)
      }
    })
  }

  // "No UIR" compliance: the server aggregates one row per lacking guard (scope, store and SA filters already applied), so
  // the card is a plain count. It counts guards with a 0-UIR day (the modal title agrees); guards with only 1-of-2 days sit
  // behind the modal's checkbox and are hinted in the card's sub-line.
  // Covered-site (view_only) guards are listed in the modal but are never the viewer's own compliance number (R1-F2).
  const noUirInPeriod = shortfalls.filter((g) => !g.view_only && g.zero_days > 0).length
  const noUirOneOnly = shortfalls.filter((g) => !g.view_only && g.zero_days === 0 && g.one_days > 0).length
  // Clickable whenever the modal has something to say: guards (zero or 1-of-2), a failed read, or a bad date range.
  // The calendar lives in the modal and there is no duty signal while it is closed, so a counted window with a required client is always reachable.
  const noUirReachable = uirsRequired && (shortWindow.invalid || shortfallError || !shortWindow.empty)
  // Open state starts from the URL (`nuopen=1`): picking a view or a day navigates (the server reads nuview / nuday), and the modal must survive that.
  const [noUirDrilldownOpen, setNoUirDrilldownOpen] = useState(searchParams.get('nuopen') === '1')
  const noUirView = searchParams.get('nuview') === 'calendar' ? 'calendar' : 'list'
  const noUirParams = useCallback((updates: Record<string, string | null>) => setParams({ ...updates, nuopen: '1' }, { keepPages: true }), [setParams])
  const closeNoUir = useCallback(() => {
    setNoUirDrilldownOpen(false)
    // The pending-aware query, not the committed searchParams: a List -> Calendar click closed before its navigation lands still has to be cleared.
    const live = readParams()
    if (live.has('nuview') || live.has('nuday') || live.has('nuopen')) {
      // nuview / nuday are server-read (they trigger the by-day reads): clear them with a navigation so the reads stop.
      setParams({ nuview: null, nuday: null, nuopen: null }, { keepPages: true })
    }
  }, [readParams, setParams])

  // Per-user column show/hide (desktop opt-out, layered on top of the
  // responsive breakpoint hides). Persisted in localStorage.
  const { hidden: hiddenCols, toggle: toggleCol, reset: resetCols } = useUirColumnVisibility('uir-queue:hidden-cols')
  // Row density (compact / comfortable). Defaults to the global Display pref,
  // overridable per-user for this table; only affects the table view.
  const { dense, setDensity } = useUirDensity('uir-queue:density')

  // Rows the AI filter has dropped but the server count still includes (until the reconciliation refresh lands).
  const aiGoneShown = pending.filter((r) => membership.gone.has(r.id)).length
  const noUirLabel = !shortWindow.isDefault ? 'No UIR (in period)' : shortWindow.previousMonth ? 'No UIR (last month)' : 'No UIR (this month)'
  // `key` identifies a card (the click handler matches it, never the label text, which changes with the period).
  // `value` null renders "—" (the shortfall read failed or the range is invalid).
  const tallies: { key: 'total' | 'no_uir' | 'pending' | 'for_revision' | 'approved' | 'mcdo'; label: string; value: number | null; color: string; href?: string; sub?: string; linkText?: string; linkCls?: string; testId?: string }[] = [
    { key: 'total',        label: 'Total UIR (in period)', value: counts.total,        color: 'text-gray-900' },
    { key: 'no_uir',       label: noUirLabel,              value: shortfallError || shortWindow.invalid || !uirsRequired ? null : noUirInPeriod, color: 'text-red-600' },
    { key: 'pending',      label: 'Pending',               value: counts.pending - aiGoneShown,      color: 'text-yellow-600' },
    { key: 'for_revision', label: 'For Revision',          value: counts.for_revision, color: 'text-amber-600' },
    { key: 'approved',     label: 'Approved',              value: counts.approved,     color: 'text-green-600', href: '/dashboard/reports/securityassistant/uir/approved',
      linkText: 'Analytics & trends →', linkCls: 'hover:bg-green-50 focus:ring-green-400' },
    // McDonald's only: how many approved reports have not yet reached McDo's form (links to the progress page).
    ...(mcdoCard ? [{ key: 'mcdo' as const, ...mcdoCardTally(mcdoCard), color: 'text-blue-600', linkText: 'Sending progress →', linkCls: 'hover:bg-blue-50 focus:ring-blue-400', testId: 'mcdo-card' }] : []),
  ]
  // The No-UIR card's sub-lines: the effective dates always (Total UIR next to it stays all-time under "All"), then why
  // there is no number, or the guards that only have 1-of-2 days.
  const noUirDates = shortWindow.invalid
    ? null
    : `${formatShortDatePHT(shortWindow.from)} – ${formatShortDatePHT(shortWindow.to)}`
  const noUirNote = !uirsRequired ? `UIRs aren't required for ${UIR_SECTIONS[sectionKey].label}.`
    : shortWindow.invalid ? NO_UIR_INVALID_RANGE_TEXT
    : shortfallError ? NO_UIR_LOAD_FAILED_TEXT
    : shortWindow.empty ? TODAY_NOT_COUNTED_TEXT
    : noUirOneOnly > 0 ? `+${noUirOneOnly} with 1 of 2`
    : null

  // Approve flips the row optimistically and offers Undo in the toast. The Undo
  // re-files via returnToPendingUirAction (single) / undoBulk (bulk), and both
  // also flip optimistically (setOptimistic) so the row leaves its current
  // section instantly instead of lingering through the undo round-trip.
  // Residual limitation: a row only *reappears* in the section it returns to
  // after the refresh lands fresh data — the optimistic overlay narrows
  // rows already in the props, it can't re-inject a row the server hasn't
  // resent. That window is shared by the forward action and acceptable here.
  function handleApprove(id: string) {
    setOptimistic(id, 'approved')
    startTransition(async () => {
      const result = await approveUirAction(id, {}, new FormData())
      served(Boolean(result.error))
      if (result.error) { revertOptimistic(id); toast.error(result.error) }
      else {
        toast.success('UIR approved.', {
          action: { label: 'Undo', onClick: () => handleReturnToPending(id) },
          description: 'View it under Approved UIRs.',
        })
        await safeRefresh({ startTransition })
      }
    })
  }

  function handleReturnToPending(id: string) {
    if (aiBlocked(`return:${id}`)) return
    setOptimistic(id, 'pending')
    startTransition(async () => {
      const fd = new FormData()
      const result = await returnToPendingUirAction(id, {}, fd)
      served(Boolean(result.error))
      if (result.error) { revertOptimistic(id); toast.error(result.error) }
      else {
        toast.success('Returned to Pending.')
        await safeRefresh({ startTransition })
      }
    })
  }

  function handleReviseSubmit() {
    if (!reviseTarget) return
    const t = reviseTarget
    setReviseTarget(null)
    if (t.kind === 'bulk') {
      runBulk(t.ids, 'for_revision', t.section, { reviewerNotes: reviseNote })
      setReviseNote('')
      return
    }
    const id = t.id
    setOptimistic(id, 'for_revision')
    const fd = new FormData()
    fd.set('reviewer_notes', reviseNote)
    startTransition(async () => {
      const result = await reviseUirAction(id, {}, fd)
      served(Boolean(result.error))
      if (result.error) { revertOptimistic(id); toast.error(result.error) }
      else {
        toast.success('Sent back for revision.')
        setReviseNote('')
        await safeRefresh({ startTransition })
      }
    })
  }

  function handleRejectSubmit() {
    if (!rejectTarget) return
    const reason = rejectReason.trim()
    if (!reason) { toast.error('Rejection reason is required.'); return }
    const t = rejectTarget
    setRejectTarget(null)
    if (t.kind === 'bulk') {
      runBulk(t.ids, 'rejected', t.section, { rejectionReason: reason })
      setRejectReason('')
      return
    }
    const id = t.id
    setOptimistic(id, 'rejected')
    const fd = new FormData()
    fd.set('rejection_reason', reason)
    startTransition(async () => {
      const result = await rejectUirAction(id, {}, fd)
      served(Boolean(result.error))
      if (result.error) { revertOptimistic(id); toast.error(result.error) }
      else {
        toast.success('UIR rejected.')
        setRejectReason('')
        await safeRefresh({ startTransition })
      }
    })
  }

  // ---- 2026-10 AI grammar nudges (3c, owner decision 5) --------------------------------------
  // Approve / Revise / Reject from a row menu and BULK APPROVE ask once when undecided AI
  // suggestions exist. Counts come from the read-only counts route (chunked ≤ 50, hard timeout);
  // anything that goes wrong reads as "no nudge" and the action proceeds — a nudge never blocks.
  //
  // DECISION LOCK (Codex plan review 2, finding 2). ONE queue decision at a time: from the moment an Approve / Revise /
  // Reject / bulk Approve starts counting until its count has resolved AND — if it asked — its dialog has closed, every
  // OTHER status-changing control is locked (row menu items, every bulk action but Export, Return to Pending, the toast
  // Undo handlers). So a delayed continuation (empty reply, error, the timeout fallback) can only ever run the decision
  // that started it: a different decision cannot be chosen in the meantime. Chosen over generation/cancellation tokens
  // because there is no entry point to forget to invalidate — the lock is checked INSIDE the handlers (aiBlocked), and the
  // disabled state is only the visible half of it.
  const [aiNudge, setAiNudge] = useState<UirAiNudge | null>(null)
  const [aiLocked, setAiLocked] = useState(false)   // a count is in flight OR the nudge dialog is open
  // WHO holds the lock (`${action}:${ids.join(',')}`), readable before the next render (same-tick clicks); null = free.
  const aiLock = useRef<string | null>(null)
  const lockAi = (owner: string | null) => { aiLock.current = owner; setAiLocked(owner !== null) }
  /** True while another decision's count or confirmation is still open. The SAME decision arriving again (a double click) is
   *  swallowed silently — the reviewer did nothing wrong; a DIFFERENT one is told why nothing happened. */
  function aiBlocked(owner: string): boolean {
    if (aiLock.current === null) return false
    if (aiLock.current !== owner) toast.message('Finish the current approval check first.')
    return true
  }
  const closeAiNudge = () => { setAiNudge(null); lockAi(null) }
  const pendingIdSet = useMemo(() => new Set(pending.map((r) => r.id)), [pending])

  // Mounted flag (StrictMode-safe: set in the effect body, cleared in its cleanup — same idiom as ManagedCombobox). The
  // count can take up to NUDGE_TIMEOUT_MS; if the reviewer left the queue meanwhile (a row's Edit link) a late continuation
  // must do NOTHING — running go() would approve/revise/reject from a page they already left, and setUirStatus does not
  // check the previous status, so it could overwrite a newer decision made on the detail page.
  const aiAliveRef = useRef(true)
  useEffect(() => {
    aiAliveRef.current = true
    return () => { aiAliveRef.current = false }
  }, [])

  async function withAiNudge(owner: string, ids: string[], build: (t: PendingTally) => UirAiNudge, go: () => void) {
    if (aiBlocked(owner)) return
    try {
      if (!aiReviewHint || ids.length === 0) { go(); return }
      lockAi(owner)
      let nudge: UirAiNudge | null = null
      try {
        const t = await tallyUirPending(ids)     // never throws, bounded by NUDGE_TIMEOUT_MS
        if (!aiAliveRef.current) return          // left the queue while counting: no nudge, no decision
        if (t.suggestions > 0) nudge = build(t)
      } finally {
        if (!nudge) lockAi(null)                 // nothing to confirm: unlock, then run THE decision that started this
      }
      if (nudge) setAiNudge(nudge)               // stays locked until the dialog closes (closeAiNudge)
      else go()
    } catch (e) {
      // build/go threw (the count itself never does). No lockAi here: every throw source is already past a release —
      // build() throws only while `nudge` is still null (the inner finally freed the lock), go() runs only after that
      // finally or on the early path that never took the lock, and setAiNudge does not throw. Fixed retry wording,
      // never the exception's text.
      if (isNextRedirect(e)) return
      addBreadcrumbLazy('action.rejected', 'uir:ai-nudge')
      toast.error(actionFailureText(e, failedText('Approval check')))
    }
  }

  function requestRowAction(id: string, action: 'approve' | 'revise' | 'reject') {
    const go = () => {
      if (action === 'approve') handleApprove(id)
      else if (action === 'revise') { setReviseTarget({ kind: 'single', id }); setReviseNote('') }
      else { setRejectTarget({ kind: 'single', id }); setRejectReason('') }
    }
    const labels = { approve: ['Approve this UIR?', 'Approve anyway'], revise: ['Send this UIR back for revision?', 'Send for revision anyway'], reject: ['Reject this UIR?', 'Reject anyway'] } as const
    // Only PENDING rows carry suggestions; a for-revision row is never counted.
    void withAiNudge(`${action}:${id}`, pendingIdSet.has(id) ? [id] : [], (t) => ({
      title: labels[action][0], body: rowNudgeText(t.suggestions), continueLabel: labels[action][1],
      onContinue: go, onReview: () => router.push(`/dashboard/reports/securityassistant/uir/${id}`),
    }), go)
  }

  function requestBulkApprove(ids: string[], section: QueueSection) {
    const go = () => runBulk(ids, 'approved', section, { mcdoStatus: bulkMcdoStatus })
    void withAiNudge(`bulk-approve:${ids.join(',')}`, section === 'pending' ? ids : [], (t) => ({
      title: `Approve ${ids.length} UIR${ids.length === 1 ? '' : 's'}?`, body: bulkNudgeText(t, ids.length),
      continueLabel: 'Approve anyway', onContinue: go,
    }), go)
  }

  /** While a decision is being counted/confirmed every status-changing bulk action is disabled AND re-checks the lock when invoked. */
  const lockedActions = (acts: BulkBarAction[]): BulkBarAction[] =>
    acts.map((a) => (a.key === 'export' ? a : { ...a, disabled: a.disabled || aiLocked, onClick: () => {
      // Approve checks the lock itself (requestBulkApprove → withAiNudge, with its own owner, so a double click is swallowed quietly).
      if (a.key !== 'approve' && aiBlocked(`bulk:${a.key}`)) return
      a.onClick()
    } }))

  function inverseTarget(status: UirReviewStatus): UirReviewStatus | null {
    return status === 'pending' ? null : 'pending'
  }

  function runBulk(
    ids: string[],
    status: UirReviewStatus,
    section: QueueSection,
    opts?: { reviewerNotes?: string; rejectionReason?: string; mcdoStatus?: McdoStatus | null },
  ) {
    if (ids.length === 0) return
    ids.forEach((id) => setOptimistic(id, status))
    startTransition(async () => {
      const res = await setUirStatusBulk(ids, status, opts)
      served(Boolean(res.error) && res.updated === 0) // a partial failure refreshes below
      if (res.error && res.updated === 0) {
        ids.forEach(revertOptimistic)
        toast.error(res.error)
        return
      }
      selByKey[section].clear()
      if (res.error) {
        // Partial: some rows were written before a chunk failed. Surface the
        // failure rather than folding it silently into the "skipped" count.
        toast.error(`${res.updated} updated, but some changes failed: ${res.error}`)
        await safeRefresh({ startTransition })
        return
      }
      const inv = inverseTarget(status)
      const summary = `${res.updated} updated${res.skipped ? `, ${res.skipped} skipped` : ''}.`
      toast.success(summary, {
        duration: 5000,
        // Undo only the rows actually written (skipped/stale rows are excluded).
        action: inv && res.updatedIds.length ? { label: 'Undo', onClick: () => undoBulk(res.updatedIds, inv) } : undefined,
      })
      await safeRefresh({ startTransition })
    })
  }

  function undoBulk(ids: string[], status: UirReviewStatus) {
    if (aiBlocked(`undo:${ids.join(',')}`)) return
    // Flip the rows back optimistically before the round-trip, symmetric with
    // runBulk — otherwise the rows linger in their (now-wrong) section until the
    // server write + the refresh lands, which reads as a flicker.
    ids.forEach((id) => setOptimistic(id, status))
    startTransition(async () => {
      const res = await setUirStatusBulk(ids, status)
      served(Boolean(res.error) && res.updated === 0)
      if (res.error && res.updated === 0) { ids.forEach(revertOptimistic); toast.error(res.error); return }
      toast.success(`${res.updated} reverted.`)
      await safeRefresh({ startTransition })
    })
  }

  function handleBulkDelete(ids: string[], section: QueueSection) {
    if (ids.length === 0) return
    setDeleteTarget({ ids, section })
    setDeleteOpen(true)
  }

  function runBulkDelete() {
    const { ids, section } = deleteTarget
    startDelete(async () => {
      try {
        const res = await softDeleteUirs(ids)
        served(!res.ok)
        if (!res.ok) { toast.error(res.error); return }
        selByKey[section].clear()
        toast.success(`${res.count} moved to Trash.`, {
          duration: 6000,
          action: { label: 'View Trash', onClick: () => router.push('/dashboard/admin/reports-trash?tab=uir') },
          cancel: { label: 'View audit log', onClick: () => router.push('/dashboard/admin/audit-log?resource=guard_uir:') },
        })
        // The action revalidates on success (reports-trash), so its response already re-renders the route: no refresh.
      } catch (e) {
        if (isNextRedirect(e)) return
        addBreadcrumbLazy('action.rejected', 'uir:bulk-delete')
        // The call rejected, so some or all rows may already be in Trash: refresh once so the list shows the truth.
        toast.error(actionFailureText(e, maybeDoneText('Delete', 'in Trash')))
        if (!isSignedOutRejection(e)) void safeRefresh()
      } finally {
        setDeleteOpen(false)
      }
    })
  }

  async function doReassign(ids: string[], r: ReassignResult) {
    if (!r.detachmentId) return
    const res = await reassignUirs(ids, { detachmentId: r.detachmentId })
    served(Boolean(res.error))
    if (res.error) { toast.error(res.error); return }
    toast.success(`Reassigned ${res.updated}${res.skipped ? ` · ${res.skipped} unchanged` : ''}`)
    setReassign(null)
    pendingSel.clear()
    revisionSel.clear()
    rejectedSel.clear()
    approvedSel.clear()
    void safeRefresh()
  }

  function buildSectionActions(key: QueueSection, ids: string[]): BulkBarAction[] {
    const exportAction: BulkBarAction = {
      key: 'export',
      label: 'Export selected',
      tone: 'default',
      onClick: () => { window.location.href = `/api/export/uir?ids=${ids.join(',')}` },
    }
    const deleteAction: BulkBarAction | null = isSuperAdmin
      ? { key: 'delete', label: 'Delete', tone: 'danger', onClick: () => handleBulkDelete(ids, key) }
      : null
    // Reassign is a write — gated on canEdit as well as isAdmin.
    const reassignAction: BulkBarAction | null = isAdmin && canEdit
      ? { key: 'reassign', label: 'Reassign…', onClick: () => setReassign({ ids }) }
      : null
    if (!canEdit) {
      // Read-only admin: only the non-write actions survive (Export always;
      // Delete stays gated on isSuperAdmin alone — super_admin bypasses classifications).
      return [exportAction, ...(deleteAction ? [deleteAction] : [])]
    }
    if (key === 'pending') {
      return [
        { key: 'approve', label: 'Approve', tone: 'primary', onClick: () => requestBulkApprove(ids, key) },
        { key: 'revise', label: 'Send for Revision', onClick: () => { setReviseNote(''); setReviseTarget({ kind: 'bulk', ids, section: key }) } },
        { key: 'reject', label: 'Reject', tone: 'danger', onClick: () => { setRejectReason(''); setRejectTarget({ kind: 'bulk', ids, section: key }) } },
        ...(reassignAction ? [reassignAction] : []),
        exportAction,
        ...(deleteAction ? [deleteAction] : []),
      ]
    }
    if (key === 'for_revision') {
      return [
        { key: 'approve', label: 'Approve', tone: 'primary', onClick: () => requestBulkApprove(ids, key) },
        { key: 'reject', label: 'Reject', tone: 'danger', onClick: () => { setRejectReason(''); setRejectTarget({ kind: 'bulk', ids, section: key }) } },
        { key: 'return', label: 'Return to Pending', onClick: () => runBulk(ids, 'pending', key) },
        { key: 'revise', label: 'Send for Revision', onClick: () => { setReviseNote(''); setReviseTarget({ kind: 'bulk', ids, section: key }) } },
        ...(reassignAction ? [reassignAction] : []),
        exportAction,
        ...(deleteAction ? [deleteAction] : []),
      ]
    }
    // rejected / approved — only un-set the status (return to pending) + export
    return [
      { key: 'return', label: 'Return to Pending', onClick: () => runBulk(ids, 'pending', key) },
      ...(reassignAction ? [reassignAction] : []),
      exportAction,
      ...(deleteAction ? [deleteAction] : []),
    ]
  }

  return (
    <McdoRowsProvider value={{ chips: mcdoChips, isAdmin, canEdit }}>
    <PullToRefresh onRefresh={async () => { await safeRefresh() }}>
      {/* Filters — placed first so users see the scope before the tallies */}
      <div className="bg-white border border-gray-200 rounded-xl p-3 sm:p-4 space-y-3">
        <PeriodFilterChips
          showAll
          periodStart={filters.from}
          periodEnd={filters.to}
          onChange={(start, end) => setParams({ from: start || null, to: end || null })}
          today={today}
        />
        <div className="flex flex-wrap gap-2 items-center">
          {(isAdmin || stores.length > 1 || stores.some((s) => s.id === filters.storeId)) && (
            <select
              value={filters.storeId}
              onChange={(e) => setParams({ store: e.target.value || null })}
              className={`text-base md:text-sm border border-gray-300 rounded-md px-2 py-1.5 min-w-48 ${TAP_SELECT_ALWAYS}`}
            >
              <option value="">All stores</option>
              {stores.map((s) => (
                <option key={s.id} value={s.id}>{s.name}</option>
              ))}
            </select>
          )}
          {sas.length > 0 && (
            <SaFilterSelect
              value={filters.saId}
              onChange={(value) => setParams({ sa: value || null })}
              options={sas.map((sa) => ({ id: sa.id, name: sa.name }))}
              placeholder="All SAs"
              emptyText="No matching SA."
              ariaLabel="Filter by Security Assistant"
            />
          )}
          <input
            type="text"
            placeholder="Search guard…"
            value={guardInput}
            onChange={(e) => setGuardInput(e.target.value)}
            className={`text-base md:text-sm border border-gray-300 rounded-md px-2 py-1.5 flex-1 min-w-48 ${TAP_ALWAYS}`}
          />
          {/* Desktop-only column show/hide. Mobile collapses via the responsive
              hides + the GUARD-cell summary lines, so no mobile chooser. */}
          <div className="hidden md:block">
            <UirColumnControls columns={UIR_HIDEABLE_COLUMNS} hidden={hiddenCols} onToggle={toggleCol} onReset={resetCols} dense={dense} onDenseChange={setDensity} />
          </div>
          {/* View + density: Cards/Table toggle, 1/2/3-column switch (cards only),
              and rows-per-page (shared across all sections). */}
          <div className="flex items-center gap-2">
            {view === 'cards' && <CardColumnsControl value={cardCols} onChange={setCardCols} />}
            <ViewToggle view={view} onChange={changeView} />
            <label className="inline-flex items-center gap-1.5 text-xs text-gray-600">
              <span className="hidden sm:inline text-gray-500">Rows</span>
              <select
                value={pageSize}
                onChange={(e) => setParams({ size: e.target.value })}
                aria-label="Rows per page"
                className={`text-base md:text-sm border border-gray-300 rounded-md px-2 py-1.5 ${TAP_SELECT_ALWAYS}`}
              >
                {[10, 25, 50, 100].map((n) => <option key={n} value={n}>{n}</option>)}
              </select>
            </label>
          </div>
          <label className="md:hidden inline-flex items-center gap-1.5 text-xs text-gray-600">
            <span className="text-gray-500">Sort</span>
            <select
              value={sort.key ? `${sort.key}:${sort.dir}` : ''}
              onChange={(e) => {
                const v = e.target.value
                if (!v) { setParams({ sort: null, dir: null }); return }
                const [key, dir] = v.split(':')
                setParams({ sort: key, dir: dir === 'asc' ? 'asc' : 'desc' })
              }}
              aria-label="Sort rows"
              className={`text-base md:text-sm border border-gray-300 rounded-md px-2 py-1.5 min-w-40 ${TAP_SELECT_ALWAYS}`}
            >
              <option value="">Default order</option>
              {UIR_MOBILE_SORT_OPTIONS.map((o) => (
                <option key={o.value} value={o.value}>{o.label}</option>
              ))}
            </select>
          </label>
          {hasActiveFilters && (
            <button
              onClick={clearFilters}
              className={`inline-flex items-center text-sm text-gray-500 hover:text-gray-700 border border-gray-300 rounded-md px-2 py-1.5 whitespace-nowrap ${TAP_MD}`}
            >
              Clear filters
            </button>
          )}
        </div>
      </div>

      {/* Tally cards — reflect the period + filters chosen above.
          - No-UIR card: clickable button when count > 0 (opens drill-down).
          - Approved card: Link to /uir/approved page.
          - All others: plain Card. */}
      <div className={cn('grid grid-cols-2 sm:grid-cols-3 gap-3', tallies.length > 5 ? 'lg:grid-cols-6' : 'lg:grid-cols-5')}>
        {tallies.map((t) => {
          const isNoUir = t.key === 'no_uir'
          const isLink = !!t.href
          const isNoUirClickable = isNoUir && noUirReachable

          const inner = (
            <CardContent className="p-4">
              <p className="text-xs text-gray-500">{t.label}</p>
              <p className={`text-3xl font-bold mt-1 ${t.color}`}>{t.value ?? '—'}</p>
              {isNoUir && noUirDates && <p className="text-[11px] text-gray-500 mt-0.5">{noUirDates}</p>}
              {isNoUir && noUirNote && <p className="text-[11px] text-gray-600 mt-0.5">{noUirNote}</p>}
              {isNoUirClickable && (
                <p className="text-[11px] text-red-600 mt-1 hover:underline">View guards →</p>
              )}
              {t.sub && <p className="text-xs text-gray-500 mt-0.5">{t.sub}</p>}
              {isLink && t.linkText && (
                <p className={cn('text-[11px] mt-1', t.color)}>{t.linkText}</p>
              )}
            </CardContent>
          )

          if (isNoUirClickable) {
            return (
              // tap-ok: CardContent p-4 + text-3xl value line puts this well over 100px tall at every width
              <button
                key={t.key}
                type="button"
                onClick={() => setNoUirDrilldownOpen(true)}
                className="text-left rounded-lg border bg-card text-card-foreground shadow-sm hover:bg-red-50 transition-colors focus:outline-none focus:ring-2 focus:ring-red-400"
              >
                {inner}
              </button>
            )
          }

          if (isLink) {
            return (
              // tap-ok: CardContent p-4 + text-3xl value line puts this well over 100px tall at every width
              <Link
                key={t.key}
                href={t.href!}
                data-testid={t.testId}
                className={cn('text-left rounded-lg border bg-card text-card-foreground shadow-sm transition-colors focus:outline-none focus:ring-2 block', t.linkCls)}
              >
                {inner}
              </Link>
            )
          }

          return <Card key={t.key}>{inner}</Card>
        })}
      </div>

      {/* No-UIR drill-down */}
      <NoUirGuardsModal
        open={noUirDrilldownOpen}
        onClose={closeNoUir}
        guards={shortfalls}
        sectionKey={sectionKey}
        view={noUirView}
        onViewChange={(v) => noUirParams({ nuview: v === 'calendar' ? 'calendar' : null, nuday: null })}
        byDay={shortfallByDay}
        dayList={dayShortfalls}
        onPickDay={(day) => noUirParams({ nuday: day })}
        guardNamesById={guardNamesById}
        detachmentNamesById={detachmentNamesById}
        storeToSaName={storeToSaName}
        detachmentToSaName={detachmentToSaName}
        window={shortWindow}
        error={shortfallError}
        deviationsAccess={deviationsAccess}
      />

      {/* 4 server-paginated status sections (Pending / For Revision / Rejected /
          Approved). Approved is also linked from the tally card to its richer
          analytics page. Each section renders as a table or a card grid. */}
      {([
        { key: 'pending' as const,      label: 'Pending',      rows: visiblePending,  rawRows: pending,     count: counts.pending,      page: pages.pending,      color: 'text-yellow-700 bg-yellow-50', sel: pendingSel },
        { key: 'for_revision' as const, label: 'For Revision', rows: visibleRevision, rawRows: forRevision, count: counts.for_revision, page: pages.for_revision, color: 'text-amber-700  bg-amber-50', sel: revisionSel },
        { key: 'rejected' as const,     label: 'Rejected',     rows: visibleRejected, rawRows: rejected,    count: counts.rejected,     page: pages.rejected,     color: 'text-red-700    bg-red-50', sel: rejectedSel },
        { key: 'approved' as const,     label: 'Approved',     rows: visibleApproved, rawRows: approved,    count: counts.approved,     page: pages.approved,     color: 'text-green-700  bg-green-50', sel: approvedSel },
      ]).map(({ key, label, rows: sRows, rawRows, count, page, color, sel }) => {
        const adjustedCount = count - (rawRows.length - sRows.length)
        // "Select all N matching" counts rows the viewer can select: own scope only (covered, view-only rows have no select box).
        const decided = rawRows.length - sRows.length
        const selectableCount = (ownCounts?.[key] ?? count) - decided
        const selectableOnPage = sRows.filter((r) => !r.view_only).length
        return (
          <div key={key}>
            <UirStatusTable label={label} color={color}
              rows={sRows} totalCount={adjustedCount} page={page} pageSize={pageSize}
              headerExtra={key === 'pending' && aiReviewHint ? (
                <UirAiFilterChip
                  active={aiFilter}
                  onToggle={(next) => setParams({ ai: next ? '1' : null })}   // server-read param: a navigating write, and p_* reset to page 1
                />
              ) : null}
              notice={key === 'pending' && aiFilterUnavailable ? 'AI filter is unavailable right now — showing all pending UIRs.' : null}
              emptyText={key === 'pending' && aiFilterActive ? 'No pending UIRs with unreviewed AI suggestions.' : undefined}
              onPageChange={(n) => setParams({ [`p_${key}`]: String(n) }, { keepPages: true })}
              detachmentToSaName={detachmentToSaName} storeToSaName={storeToSaName}
              isPending={isPending || aiLocked}
              canEdit={canEdit}
              aiReviewHint={aiReviewHint}
              aiCounts={ai.counts}
              onAiCount={onAiRowCount}
              hidden={hiddenCols}
              dense={dense}
              view={view} cardCols={cardCols}
              sort={sort} onSort={onSort}
              onApprove={(id) => requestRowAction(id, 'approve')}
              onRevise={(id) => requestRowAction(id, 'revise')}
              onReject={(id) => requestRowAction(id, 'reject')}
              onReturnToPending={handleReturnToPending}
              selectedIds={sel.selected}
              onToggleRow={(id, shift) => sel.toggle(id, { shift })}
              onTogglePage={(ids, checked) => sel.togglePage(ids, checked)}
              allOnPageSelected={sel.allOnPageSelected}
              someOnPageSelected={sel.someOnPageSelected}
              liveShareSet={liveShareSet} />
            {sel.count > 0 && sectionKey === 'mcdonalds' && canEdit && (key === 'pending' || key === 'for_revision') && (
              <div className="px-3 pt-3 sm:max-w-sm">
                <McdoApproveFields preview={null} bulk value={bulkMcdoStatus} onChange={(c) => setBulkMcdoStatus(c.status)} disabled={isPending || aiLocked} />
              </div>
            )}
            {sel.count > 0 && (
              <BulkBar
                count={sel.count}
                onClear={sel.clear}
                actions={lockedActions(buildSectionActions(key, sel.ids))}
                selectAll={sel.allOnPageSelected && selectableCount > selectableOnPage ? {
                  label: `Select all ${selectableCount} matching`,
                  onClick: async () => {
                    const { ids, capped, total, error } = await getUirSectionIds(key, {
                      from: filters.from || undefined,
                      to: filters.to || undefined,
                      storeId: filters.storeId || undefined,
                      saId: filters.saId || undefined,
                      guard: filters.guard || undefined,
                      // The whole-section AI-suggestions set, recomputed server-side (the flag is never the gate).
                      ai: key === 'pending' && aiFilterActive,
                      // Pass the live sort so the capped slice is the first
                      // BULK_CAP rows as currently ordered on screen.
                      sort: sort.key ? (sort.key as UirSortKey) : undefined,
                      dir: sort.dir,
                    }, sectionKey)
                    if (error) { toast.error(error); return }
                    sel.setAll(key === 'pending' ? ids.filter((id) => !membership.gone.has(id)) : ids)
                    if (capped) toast.message(`Selected the first ${ids.length} of ${total} matching (limit ${BULK_CAP}).`)
                  },
                } : null}
              />
            )}
          </div>
        )
      })}

      {/* Revise Dialog */}
      <Dialog open={reviseTarget !== null} onOpenChange={(open) => !open && setReviseTarget(null)}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>
              Send for Revision{reviseTarget?.kind === 'bulk' ? ` (${reviseTarget.ids.length})` : ''}
            </DialogTitle>
            <DialogDescription>
              The guard can edit and resubmit. Add an optional note explaining what to fix.
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-2">
            <Label htmlFor="revise-note">Notes for the guard (optional)</Label>
            <Textarea
              id="revise-note"
              value={reviseNote}
              onChange={(e) => setReviseNote(e.target.value)}
              placeholder="Explain what needs to be corrected…"
            />
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setReviseTarget(null)} className={TAP_ALWAYS}>
              Cancel
            </Button>
            <Button onClick={handleReviseSubmit} disabled={isPending} className={TAP_ALWAYS}>
              Send for Revision
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Reject AlertDialog */}
      <AlertDialog open={rejectTarget !== null} onOpenChange={(open) => !open && setRejectTarget(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>
              Reject {rejectTarget?.kind === 'bulk' ? `${rejectTarget.ids.length} UIRs` : 'this UIR'}?
            </AlertDialogTitle>
            <AlertDialogDescription>
              The guard will see this reason and cannot resubmit a rejected UIR.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <div className="space-y-2 px-1">
            <Label htmlFor="reject-reason">Rejection reason</Label>
            <Textarea
              id="reject-reason"
              value={rejectReason}
              onChange={(e) => setRejectReason(e.target.value)}
              placeholder="State the reason for rejection…"
            />
          </div>
          <AlertDialogFooter>
            <AlertDialogCancel onClick={() => setRejectTarget(null)} className={TAP_ALWAYS}>Cancel</AlertDialogCancel>
            <AlertDialogAction
              onClick={handleRejectSubmit}
              disabled={isPending || rejectReason.trim() === ''}
              className={`bg-red-600 hover:bg-red-700 ${TAP_ALWAYS}`}
            >
              Reject UIR
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      <UirAiNudgeDialog nudge={aiNudge} onClose={closeAiNudge} />

      {/* Bulk delete confirmation */}
      <ConfirmActionDialog
        open={deleteOpen}
        onOpenChange={setDeleteOpen}
        title={`Delete ${deleteTarget.ids.length} UIR${deleteTarget.ids.length > 1 ? 's' : ''}?`}
        description="They move to Trash — a super-admin can restore them."
        confirmLabel="Delete"
        pendingLabel="Deleting…"
        pending={isDeleting}
        onConfirm={runBulkDelete}
      />

      {/* Reassign Dialog */}
      <ReassignDialog
        open={!!reassign}
        count={reassign?.ids.length ?? 0}
        onConfirm={(r) => doReassign(reassign!.ids, r)}
        onClose={() => setReassign(null)}
      />
    </PullToRefresh>
    <BackToTop />
    </McdoRowsProvider>
  )
}

// ---------------------------------------------------------------------------
// Per-row action cell — universal menu (Copy / Copy for email / Copy link)
// on EVERY status row, with the status-specific transitions folded in
// (behavior unchanged from the previous pending/for_revision-only menu).
// ---------------------------------------------------------------------------
const NO_TEXT: NarrativeValues = {}
const NO_AI_COUNTS: Record<string, number> = {}
const NO_MCDO_CHIPS: Record<string, McdoChipData> = {}
const NOOP_AI_COUNT: PublishRowCount = () => {}

function UirRowActions({
  row, saName, isPending, canEdit: canEditAll, aiReviewHint = false, onAiCount = NOOP_AI_COUNT, viewOpen, onViewOpenChange,
  onApprove, onRevise, onReject, onReturnToPending,
  linkLive,
}: {
  row: UirRow
  saName: string | null
  isPending: boolean
  /** Classification axis, computed server-side and threaded down. Defaults false so an unthreaded caller fails closed. */
  canEdit?: boolean
  aiReviewHint?: boolean
  onAiCount?: PublishRowCount
  viewOpen: boolean
  onViewOpenChange: (open: boolean) => void
  onApprove: (id: string) => void
  onRevise: (id: string) => void
  onReject: (id: string) => void
  onReturnToPending: (id: string) => void
  linkLive: boolean
}) {
  const getUir = useCallback(async (): Promise<UirForCopy> => {
    const n = await fetchFullUir(row.id)
    if (!n) throw new Error('UIR not found')
    return {
      id: row.id,
      uir_ref: row.uir_ref,
      guard_name: row.guard_name,
      location_name: row.detachment_name ?? row.store_name,
      sa_name: saName,
      review_status: row.review_status,
      risk_category: n.risk_category,
      incident_type: n.incident_type,
      incident_date: n.incident_date,
      created_at: n.created_at,
      who_text: n.who_text,
      what_text: n.what_text,
      when_text: n.when_text,
      where_text: n.where_text,
      why_text: n.why_text,
      how_text: n.how_text,
      actions_taken: n.actions_taken,
      agency_notified: n.agency_notified,
      guard_controllable: n.guard_controllable,
      latitude: n.latitude,
      longitude: n.longitude,
      email_recipients: n.email_recipients,
    }
  }, [row, saName])

  const { copyText, copyEmail, copyLink, busy } = useUirCopy({ id: row.id, getUir })
  const [shareOpen, setShareOpen] = useState(false)
  // A covering viewer reads the row but never reviews / shares it (every action refuses them server-side too).
  const viewOnly = !!row.view_only
  const canEdit = !!canEditAll && !viewOnly

  // The provider lives ABOVE the Sheet so its review cache survives a close; per row, so rows never share text. The bridge sits
  // next to the sheet, not inside its Radix content, so a decision finishing after a close still reaches the chip.
  const sheet = (
    <UirViewSheet
      open={viewOpen}
      onOpenChange={onViewOpenChange}
      // The link above already reads "View" for a viewer who cannot edit: one View, not two.
      showTrigger={canEdit}
      row={{
        id: row.id,
        uir_ref: row.uir_ref,
        guard_name: row.guard_name,
        detachment_name: row.detachment_name,
        store_name: row.store_name,
        review_status: row.review_status,
        reviewer_name: row.reviewer_name,
        reviewed_at: row.reviewed_at,
        approved_by_name: row.approved_by_name,
        approved_at: row.approved_at,
        rejected_by_name: row.rejected_by_name,
        rejected_at: row.rejected_at,
        rejection_reason: row.rejection_reason,
        reviewer_notes: row.reviewer_notes,
        view_only: viewOnly,
      }}
      linkLive={linkLive}
      canEdit={canEdit}
      aiReviewHint={aiReviewHint}
    />
  )

  const status = row.review_status
  const canApprove = canEdit && (status === 'pending' || status === 'for_revision')
  const canRevise = canEdit && (status === 'pending' || status === 'for_revision')
  const canReject = canEdit && (status === 'pending' || status === 'for_revision')
  const canReturn = canEdit && (status === 'for_revision' || status === 'approved')
  const hasStatusItems = canApprove || canReject || canReturn

  return (
    <div className="flex items-center justify-start gap-2 flex-wrap">
      <Link
        href={`/dashboard/reports/securityassistant/uir/${row.id}`}
        className={`inline-flex items-center text-xs text-blue-600 hover:text-blue-700 font-medium ${TAP_MD}`}
      >
        {canEdit ? 'Edit' : 'View'}
      </Link>
      {/* Only a PENDING row carries suggestions. A row that leaves Pending with a decision in flight keeps counting: the bridge's own
          cleanup lingers while cache.inFlight > 0 (see UirRowCountBridge), so unmounting it here is safe. */}
      {aiReviewHint && row.review_status === 'pending' ? (
        <ReportTextProvider initialValues={NO_TEXT} initialRev={-1}>
          <UirRowCountBridge id={row.id} publish={onAiCount} />
          {sheet}
        </ReportTextProvider>
      ) : sheet}
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button variant="outline" size="sm" className={`h-6 text-xs px-2 ${TAP_MD}`}>
            Action ▾
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end">
          <DropdownMenuItem onClick={copyText} disabled={busy}>📋 Copy</DropdownMenuItem>
          <DropdownMenuItem onClick={copyEmail} disabled={busy}>✉️ Copy for email</DropdownMenuItem>
          <DropdownMenuItem onClick={copyLink}>🔗 Copy link</DropdownMenuItem>
          <DropdownMenuItem onSelect={() => window.open(uirPdfHref(row.id), '_blank', 'noopener')}>
            📄 Download PDF
          </DropdownMenuItem>
          {!viewOnly && (
            <DropdownMenuItem onSelect={(e) => { e.preventDefault(); setShareOpen(true) }}>
              🌐 Share with client…
            </DropdownMenuItem>
          )}
          {hasStatusItems && <DropdownMenuSeparator />}
          {canApprove && (
            <DropdownMenuItem onClick={() => onApprove(row.id)} disabled={isPending}>
              ✓ Approve
            </DropdownMenuItem>
          )}
          {canRevise && (
            <DropdownMenuItem onClick={() => onRevise(row.id)} disabled={isPending}>
              ↩ Send for Revision
            </DropdownMenuItem>
          )}
          {canReject && (
            <DropdownMenuItem onClick={() => onReject(row.id)} disabled={isPending} className="text-red-600">
              ✕ Reject
            </DropdownMenuItem>
          )}
          {canReturn && (
            <DropdownMenuItem onClick={() => onReturnToPending(row.id)} disabled={isPending}>
              ↶ Return to Pending
            </DropdownMenuItem>
          )}
        </DropdownMenuContent>
      </DropdownMenu>
      <UirShareLinkDialog uirId={row.id} open={shareOpen} onOpenChange={setShareOpen} canEdit={canEdit} aiReviewHint={aiReviewHint} reviewStatus={row.review_status} />
    </div>
  )
}

// ---------------------------------------------------------------------------
// Per-row wrapper — owns the viewOpen state so clicking anywhere on the row
// opens the View drawer. The ACTIONS <td> stops propagation so the Edit link,
// View button inside the sheet, and the Action ▾ menu fire independently.
// ---------------------------------------------------------------------------
function UirTableRow({
  r, saName, detName, isPending, canEdit, aiReviewHint, aiCounts = NO_AI_COUNTS, onAiCount, hidden,
  selected, onToggle,
  onApprove, onRevise, onReject, onReturnToPending,
  linkLive,
}: {
  r: UirRow
  saName: string | null
  detName: string | null
  isPending: boolean
  /** Classification axis, computed server-side and threaded down. Defaults false so an unthreaded caller fails closed. */
  canEdit?: boolean
  aiReviewHint?: boolean
  aiCounts?: Record<string, number>
  onAiCount?: PublishRowCount
  hidden: Set<string>
  selected: boolean
  onToggle: (shift: boolean) => void
  onApprove: (id: string) => void
  onRevise: (id: string) => void
  onReject: (id: string) => void
  onReturnToPending: (id: string) => void
  linkLive: boolean
}) {
  const [viewOpen, setViewOpen] = useState(false)
  return (
    <tr
      // tap-ok: the target is the whole UIR row, not a control in it. A <tr> has
      // no box to grow (`min-height` on a table-row loses to the cells' own
      // content) and the row is already well over 44px from its cell padding and
      // multi-line guard/detachment columns. This table is the `useTableView`
      // desktop half anyway — the phone half is the card below, which carries its
      // own opt-out. The checkbox and Actions cells stopPropagation.
      tabIndex={0}
      onClick={() => setViewOpen(true)}
      onKeyDown={(e) => {
        if (e.key !== 'Enter' && e.key !== ' ') return
        // The checkbox td and the Actions td stopPropagation on click; mirror
        // that for keydown so Enter/Space on them doesn't also open the view.
        if ((e.target as HTMLElement).closest('button,a,input,textarea,[role="button"]')) return
        e.preventDefault()
        setViewOpen(true)
      }}
      className="border-t border-gray-100 hover:bg-gray-50 align-top cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-blue-500"
    >
      <td className="px-2 py-2 align-top text-center" onClick={(e) => e.stopPropagation()}>
        {/* The <label> carries the 44px hit slop; the box itself stays 16px so
            the w-[36px] column keeps its alignment across all 4 sections. */}
        {!r.view_only && (
          <label className={`inline-flex ${TAP_SLOP_MD}`}>
            {/* tap-ok: the wrapping <label> carries TAP_SLOP_MD — a transparent 44px ::before over this box, without growing the dense column */}
            <input
              type="checkbox"
              aria-label={`Select UIR ${r.uir_ref ?? r.id}`}
              checked={selected}
              onClick={(e) => onToggle((e as React.MouseEvent).shiftKey)}
              onChange={() => {}}
              className="h-4 w-4 rounded border-gray-300 text-blue-600 focus:ring-blue-500 align-middle"
            />
          </label>
        )}
      </td>
      <td className="px-2 sm:px-3 py-2 align-top overflow-hidden text-left">
        <p className="font-medium text-gray-900 truncate">{r.guard_name ?? '—'}</p>
        {r.uir_ref && <p className="text-[10px] text-gray-400 font-mono truncate">{r.uir_ref}</p>}
        {linkLive && <UirLiveLinkChip className="mt-0.5" />}
        <div><FiledLateChip incidentAt={r.incident_date} filedAt={r.filed_at} createdAt={r.created_at} className="mt-0.5" /></div>
        {detName && <p className="md:hidden text-xs text-gray-500 mt-0.5 break-words">{detName}</p>}
        {saName && <p className="lg:hidden text-xs text-gray-400 truncate">SA: {saName}</p>}
        {r.incident_type && <p className="lg:hidden text-[11px] text-gray-500 mt-0.5 truncate">{r.incident_type}</p>}
        <p className="sm:hidden text-[11px] text-gray-500 mt-0.5 truncate">
          Submitted: <PhtDateTime value={r.created_at} preset="medium" />
        </p>
      </td>
      {!hidden.has('detachment') && (
        <td className="hidden md:table-cell px-3 py-2 text-gray-700 text-xs align-top break-words text-left">
          {detName ?? '—'}
        </td>
      )}
      <td className="px-2 sm:px-3 py-2 align-top text-center">
        <RiskCodeBadge value={r.risk_category} />
      </td>
      {!hidden.has('incident_type') && (
        <td className="hidden lg:table-cell px-3 py-2 text-gray-700 text-xs align-top break-words text-left">
          {r.incident_type ?? '—'}
        </td>
      )}
      {!hidden.has('sa') && (
        <td className="hidden lg:table-cell px-3 py-2 text-gray-700 text-xs align-top break-words text-left">
          {saName ?? '—'}
        </td>
      )}
      {!hidden.has('submitted') && (
        <td className="hidden sm:table-cell px-3 py-2 text-xs text-gray-600 whitespace-nowrap align-top text-left">
          <DateTimeStacked iso={r.created_at} />
        </td>
      )}
      {!hidden.has('incident') && (
        <td className="hidden xl:table-cell px-3 py-2 text-xs text-gray-600 whitespace-nowrap align-top text-left">
          <DateTimeStacked iso={r.incident_date} />
        </td>
      )}
      {!hidden.has('status') && (
        <td className="px-2 sm:px-3 py-2 align-top text-left">
          <ReportStatusBadge value={r.review_status} />
          {r.view_only && <CoveringViewOnlyBadge />}
          {r.review_status === 'pending' && <UirAiChip count={aiCounts[r.id] ?? 0} />}
          {r.review_status === 'approved' && <McdoRowChip uirId={r.id} />}
          <ActionAttribution row={r} />
        </td>
      )}
      <td className="px-2 sm:px-3 py-2 align-top text-left" onClick={(e) => e.stopPropagation()}>
        <UirRowActions
          row={r}
          saName={saName}
          isPending={isPending}
          canEdit={canEdit}
          aiReviewHint={aiReviewHint}
          onAiCount={onAiCount}
          viewOpen={viewOpen}
          onViewOpenChange={setViewOpen}
          onApprove={onApprove}
          onRevise={onRevise}
          onReject={onReject}
          onReturnToPending={onReturnToPending}
          linkLive={linkLive}
        />
      </td>
    </tr>
  )
}

// ---------------------------------------------------------------------------
// Card-view tile — same data + actions as a table row, laid out as a card for
// the Cards view (1/2/3-column grid). Clicking the body opens the View drawer;
// the checkbox + Actions cluster stop propagation so they fire independently.
// ---------------------------------------------------------------------------
function UirCardLine({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex items-baseline gap-1 min-w-0">
      <span className="text-gray-400 shrink-0">{label}</span>
      <span className="text-gray-700 break-words">{value}</span>
    </div>
  )
}

function UirCard({
  r, saName, detName, isPending, canEdit, aiReviewHint, aiCounts = NO_AI_COUNTS, onAiCount,
  selected, onToggle,
  onApprove, onRevise, onReject, onReturnToPending,
  linkLive,
}: {
  r: UirRow
  saName: string | null
  detName: string | null
  isPending: boolean
  /** Classification axis, computed server-side and threaded down. Defaults false so an unthreaded caller fails closed. */
  canEdit?: boolean
  aiReviewHint?: boolean
  aiCounts?: Record<string, number>
  onAiCount?: PublishRowCount
  selected: boolean
  onToggle: (shift: boolean) => void
  onApprove: (id: string) => void
  onRevise: (id: string) => void
  onReject: (id: string) => void
  onReturnToPending: (id: string) => void
  linkLive: boolean
}) {
  const [viewOpen, setViewOpen] = useState(false)
  return (
    <div
      onClick={() => setViewOpen(true)}
      // Sized rather than opted out: unlike the <tr> twin above, a <div> takes a
      // min-height for free, and this card IS the tap target (the whole card
      // opens the UIR). TAP_ALWAYS because the card renders at every width the
      // user selects card view for, not only below the `useTableView` switch.
      className={`flex flex-col rounded-lg border p-3 shadow-sm transition-colors cursor-pointer ${TAP_ALWAYS} ${selected ? 'border-blue-400 bg-blue-50/40' : 'border-gray-200 bg-white hover:border-blue-300 hover:bg-blue-50/30'}`}
    >
      <div className="flex items-start justify-between gap-2">
        <div className="flex items-start gap-2 min-w-0">
          {/* The slop is what makes this reachable without a dedicated cell:
              the box stays 16px so the guard-name/badge row beside it keeps its
              balance, and the 44px ::before does the catching. */}
          {!r.view_only && (
            <label className={`inline-flex shrink-0 ${TAP_SLOP_MD}`} onClick={(e) => e.stopPropagation()}>
              {/* tap-ok: the wrapping <label> carries TAP_SLOP_MD */}
              <input
                type="checkbox"
                aria-label={`Select UIR ${r.uir_ref ?? r.id}`}
                checked={selected}
                onClick={(e) => { e.stopPropagation(); onToggle((e as React.MouseEvent).shiftKey) }}
                onChange={() => {}}
                className="mt-0.5 h-4 w-4 rounded border-gray-300 text-blue-600 focus:ring-blue-500 shrink-0"
              />
            </label>
          )}
          <div className="min-w-0">
            <p className="font-medium text-gray-900 truncate">{r.guard_name ?? '—'}</p>
            {r.uir_ref && <p className="text-[10px] text-gray-400 font-mono truncate">{r.uir_ref}</p>}
            {linkLive && <UirLiveLinkChip className="mt-0.5" />}
          </div>
        </div>
        <RiskCodeBadge value={r.risk_category} />
      </div>

      <div className="mt-2 space-y-0.5 text-[11px]">
        {detName && <UirCardLine label="Detachment" value={detName} />}
        {saName && <UirCardLine label="SA" value={saName} />}
        {r.incident_type && <UirCardLine label="Type" value={r.incident_type} />}
        <UirCardLine label="Submitted" value={formatPhtDateTime(r.created_at, 'medium')} />
        {/* "Filed late" renders only when filed more than a Manila day after the incident */}
        <div><FiledLateChip incidentAt={r.incident_date} filedAt={r.filed_at} createdAt={r.created_at} /></div>
        <UirCardLine label="Incident" value={formatPhtDateTime(r.incident_date, 'medium')} />
      </div>

      <div className="mt-2">
        <ReportStatusBadge value={r.review_status} />
        {r.view_only && <CoveringViewOnlyBadge />}
        {r.review_status === 'pending' && <UirAiChip count={aiCounts[r.id] ?? 0} />}
        {r.review_status === 'approved' && <McdoRowChip uirId={r.id} />}
        <ActionAttribution row={r} />
      </div>

      <div className="mt-2 border-t border-gray-100 pt-2" onClick={(e) => e.stopPropagation()}>
        <UirRowActions
          row={r}
          saName={saName}
          isPending={isPending}
          canEdit={canEdit}
          aiReviewHint={aiReviewHint}
          onAiCount={onAiCount}
          viewOpen={viewOpen}
          onViewOpenChange={setViewOpen}
          onApprove={onApprove}
          onRevise={onRevise}
          onReject={onReject}
          onReturnToPending={onReturnToPending}
          linkLive={linkLive}
        />
      </div>
    </div>
  )
}

// ---------------------------------------------------------------------------
// Paginated, presentational status table — rows are the server page slice.
// ---------------------------------------------------------------------------

// Sortable <th> for the hand-rolled UIR queue table. Reuses the shared
// SortIndicator glyph (same caret as the GM queue / Out-Guards tracker) but
// keeps the table's bespoke responsive width / hidden-breakpoint classes via
// `thClassName`. `center` is for the fixed-width RISK column.
function UirSortableTh({
  label, sortKey, currentSort, onSort, thClassName, center = false,
}: {
  label: string
  sortKey: UirSortKey
  currentSort: { key: string | null; dir: 'asc' | 'desc' }
  onSort: (key: string) => void
  thClassName: string
  center?: boolean
}) {
  const active = currentSort.key === sortKey
  const ariaSort = active ? (currentSort.dir === 'asc' ? 'ascending' : 'descending') : 'none'
  return (
    <th aria-sort={ariaSort} className={thClassName}>
      {/*
        `TAP_MD`, not the `tap-ok:` opt-out this used to carry. The opt-out read
        "growing it breaks header alignment with the data columns below", which
        is true of the 36px checkbox <th> beside it (fixed pixel width, so the
        slop idiom is the only option there) but NOT of these: the table is
        `table-fixed` with percentage widths, so a taller sort button grows the
        header ROW and moves no column. And the header is reachable by a thumb —
        `useTableView` defaults to cards under `md`, but ViewToggle lets a phone
        pick Table, and the server-rendered first paint IS the table at any
        width. `md` is this table's own switch, so it reverts to today's 15px
        exactly where the layout stops being the phone layout.
      */}
      <button
        type="button"
        onClick={() => onSort(sortKey)}
        title={`Sort by ${label}`}
        className={`group/sort inline-flex items-center gap-1 rounded cursor-pointer transition-colors hover:text-gray-900 focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-500 ${TAP_MD} ${center ? 'w-full justify-center' : ''} ${active ? 'text-gray-900' : ''}`}
      >
        {label}
        <SortIndicator active={active} dir={active ? currentSort.dir : null} />
      </button>
    </th>
  )
}

const PAGE_SIZE_OPTIONS = [5, 10, 25, 50, 100] as const
const DEFAULT_PAGE_SIZE = 10

function UirStatusTable({
  label, color, rows,
  totalCount, page, pageSize, onPageChange,
  detachmentToSaName, storeToSaName,
  headerExtra, notice, emptyText = 'No entries.',
  isPending, canEdit, aiReviewHint, aiCounts, onAiCount, hidden, dense, view, cardCols, sort, onSort, onApprove, onRevise, onReject, onReturnToPending,
  selectedIds, onToggleRow, onTogglePage, allOnPageSelected, someOnPageSelected,
  liveShareSet,
}: {
  label: string
  color: string
  rows: UirRow[]
  totalCount: number
  page: number
  pageSize: number
  onPageChange: (n: number) => void
  /** Rendered beside the section label (the Pending section's AI-suggestions filter chip). */
  headerExtra?: React.ReactNode
  /** One muted line under the label. */
  notice?: string | null
  emptyText?: string
  detachmentToSaName: Record<string, string>
  storeToSaName: Record<string, string>
  isPending: boolean
  /** Classification axis, computed server-side and threaded down. Defaults false so an unthreaded caller fails closed. */
  canEdit?: boolean
  aiReviewHint?: boolean
  aiCounts?: Record<string, number>
  onAiCount?: PublishRowCount
  hidden: Set<string>
  dense: boolean
  view: 'cards' | 'table'
  cardCols: CardCols
  sort: { key: string | null; dir: 'asc' | 'desc' }
  onSort: (key: string) => void
  onApprove: (id: string) => void
  onRevise: (id: string) => void
  onReject: (id: string) => void
  onReturnToPending: (id: string) => void
  selectedIds: Set<string>
  onToggleRow: (id: string, shift: boolean) => void
  onTogglePage: (ids: string[], checked: boolean) => void
  allOnPageSelected: boolean
  someOnPageSelected: boolean
  liveShareSet: Set<string>
}) {
  const totalPages = Math.max(1, Math.ceil(totalCount / pageSize))
  const safePage = Math.min(Math.max(1, page), totalPages)
  const pageStart = (safePage - 1) * pageSize

  // Shared by the table and card views — same range readout + page controls.
  const paginationFooter = totalCount > 0 ? (
    <div className="flex flex-wrap items-center justify-between gap-2 px-3 sm:px-4 py-2 bg-gray-50 border-t border-gray-200 text-xs text-gray-600">
      <div className="flex items-center gap-3">
        <span>
          {pageStart + 1}–{Math.min(pageStart + rows.length, totalCount)} of {totalCount}
        </span>
      </div>
      {totalPages > 1 && (
        <div className="flex items-center gap-1">
          <button onClick={() => onPageChange(1)} disabled={safePage === 1}
            className={`inline-flex items-center justify-center px-2 py-1 rounded border border-gray-300 bg-white hover:bg-gray-100 disabled:opacity-40 disabled:cursor-not-allowed ${TAP_ICON_MD}`}
            aria-label="First page">«</button>
          <button onClick={() => onPageChange(Math.max(1, safePage - 1))} disabled={safePage === 1}
            className={`inline-flex items-center justify-center px-2 py-1 rounded border border-gray-300 bg-white hover:bg-gray-100 disabled:opacity-40 disabled:cursor-not-allowed ${TAP_ICON_MD}`}
            aria-label="Previous page">‹</button>
          <span className="px-2">Page {safePage} of {totalPages}</span>
          <button onClick={() => onPageChange(Math.min(totalPages, safePage + 1))} disabled={safePage === totalPages}
            className={`inline-flex items-center justify-center px-2 py-1 rounded border border-gray-300 bg-white hover:bg-gray-100 disabled:opacity-40 disabled:cursor-not-allowed ${TAP_ICON_MD}`}
            aria-label="Next page">›</button>
          <button onClick={() => onPageChange(totalPages)} disabled={safePage === totalPages}
            className={`inline-flex items-center justify-center px-2 py-1 rounded border border-gray-300 bg-white hover:bg-gray-100 disabled:opacity-40 disabled:cursor-not-allowed ${TAP_ICON_MD}`}
            aria-label="Last page">»</button>
        </div>
      )}
    </div>
  ) : null

  return (
    <div>
      <div className="flex flex-wrap items-center gap-2">
        <h2 className={`text-sm font-semibold px-3 py-1.5 rounded-t-lg inline-block ${color}`}>
          {label} ({totalCount})
        </h2>
        {headerExtra}
      </div>
      {notice && <p className="text-xs text-gray-500 px-1 py-1">{notice}</p>}
      {view === 'cards' ? (
      <div className="bg-white border border-gray-200 rounded-b-lg rounded-tr-lg">
        <div className="p-3 space-y-3">
          <label className={`inline-flex items-center gap-2 text-xs text-gray-600 ${TAP_ALWAYS}`}>
            {/* tap-ok: the wrapping <label> above carries TAP_ALWAYS — clicking anywhere in the 44px label row toggles this native checkbox */}
            <input
              type="checkbox"
              aria-label={`Select all ${label} on this page`}
              aria-checked={allOnPageSelected ? 'true' : someOnPageSelected ? 'mixed' : 'false'}
              checked={allOnPageSelected}
              ref={(el) => { if (el) el.indeterminate = !allOnPageSelected && someOnPageSelected }}
              onChange={(e) => onTogglePage(rows.filter((r) => !r.view_only).map((r) => r.id), e.target.checked)}
              className="h-4 w-4 rounded border-gray-300 text-blue-600 focus:ring-blue-500 align-middle"
            />
            Select all on page
          </label>
          {rows.length === 0 ? (
            <p className="px-1 py-6 text-center text-gray-400 text-xs">{emptyText}</p>
          ) : (
            <div className={`grid grid-cols-1 ${CARD_GRID_CLASS[cardCols]} gap-3`}>
              {rows.map((r) => {
                const saName = detachmentToSaName[r.detachment_id ?? ''] ?? storeToSaName[r.store_id ?? ''] ?? null
                const detName = r.detachment_name ?? r.store_name ?? null
                return (
                  <UirCard
                    key={r.id}
                    r={r}
                    saName={saName}
                    detName={detName}
                    isPending={isPending}
                    canEdit={canEdit}
                    aiReviewHint={aiReviewHint}
                    aiCounts={aiCounts}
                    onAiCount={onAiCount}
                    selected={selectedIds.has(r.id)}
                    onToggle={(shift) => onToggleRow(r.id, shift)}
                    onApprove={onApprove}
                    onRevise={onRevise}
                    onReject={onReject}
                    onReturnToPending={onReturnToPending}
                    linkLive={liveShareSet.has(r.id)}
                  />
                )
              })}
            </div>
          )}
        </div>
        {paginationFooter}
      </div>
      ) : (
      <div className="bg-white border border-gray-200 rounded-b-lg rounded-tr-lg overflow-x-auto">
        {/*
          table-fixed + explicit widths on every <th> guarantees all four
          status sections (Pending / For Revision / Rejected / Approved) render
          identical column geometry.
        */}
        {/* Compact density collapses every cell to py-1 (the queue-shell
            canonical) in one place — the descendant variant outranks the
            per-cell py-2 on specificity, so individual cells stay untouched. */}
        <table className={`w-full text-sm table-fixed${dense ? ' [&_td]:!py-1 [&_th]:!py-1' : ''}`}>
          <thead className="bg-gray-50 text-xs text-gray-600">
            <tr>
              <th className="px-2 py-2 w-[36px] text-center">
                {/* tap-ok: the wrapping <label> carries TAP_SLOP_MD — the header box must stay 16px to stay aligned with the row checkboxes below */}
                <label className={`inline-flex ${TAP_SLOP_MD}`}>
                  <input
                    type="checkbox"
                    aria-label={`Select all ${label} on this page`}
                    aria-checked={allOnPageSelected ? 'true' : someOnPageSelected ? 'mixed' : 'false'}
                    checked={allOnPageSelected}
                    ref={(el) => { if (el) el.indeterminate = !allOnPageSelected && someOnPageSelected }}
                    onChange={(e) => onTogglePage(rows.filter((r) => !r.view_only).map((r) => r.id), e.target.checked)}
                    className="h-4 w-4 rounded border-gray-300 text-blue-600 focus:ring-blue-500 align-middle"
                  />
                </label>
              </th>
              <UirSortableTh label="GUARD" sortKey="guard" currentSort={sort} onSort={onSort}
                thClassName="px-2 sm:px-3 py-2 text-left font-semibold uppercase tracking-wider text-[11px] w-[28%] md:w-[22%] lg:w-[18%]" />
              {!hidden.has('detachment') && (
                <UirSortableTh label="DETACHMENT" sortKey="detachment" currentSort={sort} onSort={onSort}
                  thClassName="hidden md:table-cell px-3 py-2 text-left font-semibold uppercase tracking-wider text-[11px] md:w-[20%] lg:w-[16%]" />
              )}
              <UirSortableTh label="RISK" sortKey="risk" currentSort={sort} onSort={onSort} center
                thClassName="px-2 sm:px-3 py-2 text-center font-semibold uppercase tracking-wider text-[11px] w-[20%] sm:w-[12%] md:w-[10%] lg:w-[9%]" />
              {!hidden.has('incident_type') && (
                <UirSortableTh label="INCIDENT TYPE" sortKey="incident_type" currentSort={sort} onSort={onSort}
                  thClassName="hidden lg:table-cell px-3 py-2 text-left font-semibold uppercase tracking-wider text-[11px] lg:w-[12%]" />
              )}
              {!hidden.has('sa') && (
                <th className="hidden lg:table-cell px-3 py-2 text-left font-semibold uppercase tracking-wider text-[11px] lg:w-[10%]">SA</th>
              )}
              {!hidden.has('submitted') && (
                <UirSortableTh label="SUBMITTED" sortKey="submitted" currentSort={sort} onSort={onSort}
                  thClassName="hidden sm:table-cell px-3 py-2 text-left font-semibold uppercase tracking-wider text-[11px] whitespace-nowrap sm:w-[11%]" />
              )}
              {!hidden.has('incident') && (
                <UirSortableTh label="INCIDENT" sortKey="incident" currentSort={sort} onSort={onSort}
                  thClassName="hidden xl:table-cell px-3 py-2 text-left font-semibold uppercase tracking-wider text-[11px] whitespace-nowrap xl:w-[10%]" />
              )}
              {!hidden.has('status') && (
                <UirSortableTh label="STATUS" sortKey="status" currentSort={sort} onSort={onSort}
                  thClassName="px-2 sm:px-3 py-2 text-left font-semibold uppercase tracking-wider text-[11px] w-[20%] sm:w-[12%] md:w-[10%]" />
              )}
              <th className="px-2 sm:px-3 py-2 text-left font-semibold uppercase tracking-wider text-[11px] w-[20%] sm:w-[14%] md:w-[12%]">ACTIONS</th>
            </tr>
          </thead>
          <tbody>
            {rows.length === 0 ? (
              <tr>
                <td colSpan={visibleColSpan(hidden)} className="px-4 py-6 text-center text-gray-400 text-xs">
                  {emptyText}
                </td>
              </tr>
            ) : rows.map((r) => {
              const saName = detachmentToSaName[r.detachment_id ?? ''] ?? storeToSaName[r.store_id ?? ''] ?? null
              const detName = r.detachment_name ?? r.store_name ?? null
              return (
                <UirTableRow
                  key={r.id}
                  r={r}
                  saName={saName}
                  detName={detName}
                  isPending={isPending}
                  canEdit={canEdit}
                  aiReviewHint={aiReviewHint}
                  aiCounts={aiCounts}
                  onAiCount={onAiCount}
                  hidden={hidden}
                  selected={selectedIds.has(r.id)}
                  onToggle={(shift) => onToggleRow(r.id, shift)}
                  onApprove={onApprove}
                  onRevise={onRevise}
                  onReject={onReject}
                  onReturnToPending={onReturnToPending}
                  linkLive={liveShareSet.has(r.id)}
                />
              )
            })}
          </tbody>
        </table>
        {paginationFooter}
      </div>
      )}
    </div>
  )
}
