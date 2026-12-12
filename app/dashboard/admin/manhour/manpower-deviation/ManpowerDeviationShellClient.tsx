// app/dashboard/admin/manhour/manpower-deviation/ManpowerDeviationShellClient.tsx
//
// Stream-aware client wrapper around QueuePageShell for the three Manpower
// Deviation streams: Extensions, Undertime, Unmanned. Builds the
// QueuePageConfig internally so the server page.tsx never has to ship
// function references across the RSC boundary (PR 1 lesson — Next 15 throws
// "Functions cannot be passed directly to Client Components" otherwise).
//
// The server page projects rows into SectionPayload, computes the metric
// numbers, and passes the isAdmin + stream flags. Everything stream-specific
// (columns, expanded panels, bulk action) is wired here via a discriminated
// union on the `stream` prop.

'use client'

import { useRouter, useSearchParams, usePathname } from 'next/navigation'
import { useCallback, useState, useTransition, type ComponentType } from 'react'
import { SetBreadcrumbs } from '@/components/nav/breadcrumbs/BreadcrumbContext'
import { Eye } from 'lucide-react'
import BulkSelectToggle from '@/components/admin/queue-page/BulkSelectToggle'
import QueuePageShell from '@/components/admin/queue-page/QueuePageShell'
import { useQueueOptimistic, type QueueOptimisticApi } from '@/components/admin/queue-page/QueueOptimisticContext'
import PullToRefresh from '@/components/admin/queue-page/PullToRefresh'
import { Button } from '@/components/ui/button'
import { Badge } from '@/components/ui/badge'
import { ListExportMenu } from '@/components/dashboard/ListExportMenu'
import type { ColumnDef as CsvColumnDef } from '@/lib/dashboard/csv-export'
import { todayPHT } from '@/lib/datetime/pht'
import UrgentDetailSheet from './UrgentDetailSheet'
import type { UrgentRow as UrgentRowType } from './_shared/dashboard-data'
import { bulkSelectionIds, type BulkSelection, type BulkResult } from '@/components/admin/queue-page/bulk-selection'
import type {
  BulkActionConfig,
  ColumnDef,
  FilterBarConfig,
  MobileFieldsConfig,
  QueuePageConfig,
  StatusTaxonomyEntry,
  MetricCardSpec,
  SwipeAction,
} from '@/components/admin/queue-page/types'
import {
  DEVIATION_STATUS_TAXONOMY,
  DEVIATION_ALLOWED_TRANSITIONS,
  DEVIATION_TRANSITIONS_REQUIRING_REASON,
  DEVIATION_TRANSITIONS_WITH_OPTIONAL_REASON,
  DRIFT_PILL_ID,
  type DeviationStatus,
} from './_shared/status'
import {
  extensionColumns,
  extensionMobileFields,
  buildExtensionFilterConfig,
  buildExtensionMetrics,
  type ExtensionRow,
} from './extension-config'
import {
  undertimeColumns,
  undertimeMobileFields,
  buildUndertimeFilterConfig,
  buildUndertimeMetrics,
  type UndertimeRow,
} from './undertime-config'
import {
  unmannedColumns,
  unmannedMobileFields,
  buildUnmannedFilterConfig,
  buildUnmannedMetrics,
  type UnmannedRow,
} from './unmanned-config'
import ExtensionExpandedPanel from './ExtensionExpandedPanel'
import UndertimeExpandedPanel from './UndertimeExpandedPanel'
import UnmannedExpandedPanel from './UnmannedExpandedPanel'
import BulkConfirmDialog from './BulkConfirmDialog'
import {
  bulkReviewExtensions,
  bulkReviewUndertime,
  bulkReviewUnmanned,
  reviewExtension,
  reviewUndertime,
  reviewUnmanned,
} from './duty-gaps-actions'
import { BackToTop } from '@/components/ui/BackToTop'
import { cn } from '@/lib/utils'
import { TAP_MD, TAP_ICON_MD, TAP_SELECT_MD } from '@/lib/ui/tap-target'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'
import { actionFailureText, maybeDoneText } from '@/lib/ui/failure-text'
import { noteServerReached, useSafeRefresh } from '@/lib/ui/safe-refresh'
import { isNextRedirect } from '@/lib/offline/queue-handlers'
import type { SafeRefreshOptions, SafeRefreshResult } from '@/lib/ui/safe-refresh'
import { isSignedOutRejection } from '@/lib/auth/signed-out'

/** Threshold above which bulk Approve/Deny gets a second-stage count-typing
 *  confirmation. Below this, the shell's shared-note prompt alone is the
 *  meaningful friction. */
const LARGE_BATCH_THRESHOLD = 5

type SectionPayload<TRow> = {
  taxonomy: StatusTaxonomyEntry
  rows: TRow[]
  totalRows: number
  page: number
  perPage: number
  prevHref: string | null
  nextHref: string | null
}

type MetricsArgs = {
  pendingCount: number
  oldestPendingDays: number | null
  approvedThisWeek: number
}

// ── Export row type ──────────────────────────────────────────────────────────
// Flat shape shared by all three streams. Columns defined per-stream below.
export type DeviationExportRow = Record<string, string | number>

type CommonProps = {
  searchValue: string
  detachmentId: string | null
  /** Admin tier (role axis) — gates the denied→audited_approved override
   *  only, which duty-gaps-actions re-checks with isAdminRole. Not a
   *  substitute for canEdit: an admin holding a read-only `manhour`
   *  classification is still isAdmin. */
  isAdmin: boolean
  /** Manhour-section edit right (classification axis), computed once in
   *  page.tsx and threaded down. Mirrors requireSectionEdit's own semantics
   *  (`!access.isAdmin || canEditSection(...)`) because this page admits
   *  supervisors and SAs, who hold no classifications. Optional + defaulted
   *  false so a missing prop fails closed. */
  canEdit?: boolean
  metricsArgs: MetricsArgs
  /** Flat rows for CSV export (pre-computed server-side). */
  exportRows?: DeviationExportRow[]
  /** Per-stream column defs for the CSV serializer. */
  exportColumns?: CsvColumnDef<DeviationExportRow>[]
  /** Per-stream export filename prefix (without date or .csv). */
  exportFilename?: string
  /** Optional href for the PDF export route. When set, adds a "Download PDF"
   *  item to the export menu that opens the URL in a new tab. */
  pdfHref?: string
  /** When set, a truncation note is shown next to the export menu. */
  exportTruncationNote?: string
  /** Number of drift rows in the current page — used to build the "Drifting"
   *  type pill. 0 = pill hidden. Safe to omit (treated as 0). */
  driftCount?: number
  /** Server render instant (Date.now()) — the "Nd" days-pending badge must
   *  not derive "now" from the device clock during render, or the server
   *  HTML and the device clock can disagree and fail hydration (#418). */
  nowMs: number
}

type Props =
  | ({ stream: 'extension'; sections: SectionPayload<ExtensionRow>[] } & CommonProps)
  | ({ stream: 'undertime'; sections: SectionPayload<UndertimeRow>[] } & CommonProps)
  | ({ stream: 'unmanned';  sections: SectionPayload<UnmannedRow>[]  } & CommonProps)

type PendingLargeBulk = {
  ids: string[]
  decision: 'approved' | 'denied'
  sharedNote: string
}

// Stream-specific pieces, all client-safe (config files have no 'use client'
// but they don't import client-only symbols either, so they're importable
// from both server pages and client components).
type StreamDescriptor<TRow> = {
  label: string
  title: string
  columns: ColumnDef<TRow>[]
  mobileFields: MobileFieldsConfig<TRow>
  filterConfig: FilterBarConfig
  metrics: MetricCardSpec[]
  ExpandedPanel: ComponentType<{ row: TRow; isAdmin: boolean; canEdit?: boolean }>
  bulkReview: (ids: string[], decision: 'approved' | 'denied', sharedNote: string) => Promise<{ error?: string; stale?: true }>
  /** Single-row Approve/Deny used by the inline action buttons on each row.
   *  Same surface as the dashboard urgent list. */
  reviewSingle: (id: string, decision: 'approved' | 'denied', note?: string) => Promise<{ error?: string; stale?: true }>
}

// `nowMs` is server-computed (Date.now()) and threaded down — reading the
// device clock here during render could disagree with the SSR pass and fail
// hydration (#418).
function daysSincePHT(workDate: string, nowMs: number): number {
  // Clamp to 0 — a workDate of "today" can yield -1 when noon-UTC anchor
  // lands after the current UTC time (Asia/Manila is UTC+8 so today's
  // noon-UTC is 8PM PHT). Negative days don't make sense as a UI badge.
  return Math.max(0, Math.floor((nowMs - new Date(workDate + 'T12:00:00Z').getTime()) / 86400_000))
}

export default function ManpowerDeviationShellClient(props: Props) {
  const router = useRouter()
  const safeRefresh = useSafeRefresh()
  const params = useSearchParams()
  const pathname = usePathname()
  const [, startTransition] = useTransition()
  const [bulkMode, setBulkMode] = useState(false)
  const [pendingLarge, setPendingLarge] = useState<PendingLargeBulk | null>(null)
  // "Drifting" filter pill — client-side predicate (no URL round-trip needed since
  // drift status is already in the row data supplied by the server).
  const [activePillId, setActivePillId] = useState<string | null>(null)
  // View Sheet is shared across all three stream variants — the per-row
  // View button on each table opens the same UrgentDetailSheet the
  // dashboard urgent list uses.
  const [viewRow, setViewRow] = useState<UrgentRowType | null>(null)

  const updateUrl = useCallback(
    (mut: (sp: URLSearchParams) => void) => {
      const next = new URLSearchParams(params?.toString() ?? '')
      mut(next)
      // Reset per-status page numbers when filters change so the user lands
      // on page 1 of every section after a search/detachment change.
      for (const s of ['pending', 'approved', 'denied', 'audited_approved']) next.delete(s)
      startTransition(() => router.replace(`${pathname}?${next.toString()}`))
    },
    [params, pathname, router],
  )

  // Single-row Approve/Deny dialog state. Mirrors the dashboard urgent
  // list's inline action UX — clicking Approve/Deny on a row opens
  // BulkConfirmDialog in single mode (with note input).
  const [singleAct, setSingleAct] = useState<{ id: string; action: 'approve' | 'deny'; label: string } | null>(null)
  const [singleSubmitting, setSingleSubmitting] = useState(false)
  const optimistic = useQueueOptimistic()
  // Current column-sort selection (?sort=key:dir), surfaced to the header's
  // Sort dropdown. Rows are a single merged card (no column headers), so sorting
  // is driven by this dropdown rather than click-to-sort headers.
  const currentSort = params?.get('sort') ?? ''
  const baseCtx = { safeRefresh, pathname, updateUrl, bulkMode, setBulkMode, pendingLarge, setPendingLarge, viewRow, setViewRow, singleAct, setSingleAct, singleSubmitting, setSingleSubmitting, currentSort, optimistic, activePillId, setActivePillId }

  // Inline descriptor per branch keeps TypeScript narrowing intact —
  // returning a union from a helper would force a cast at each call site.
  if (props.stream === 'extension') {
    const driftCount = props.driftCount ?? 0
    const d: StreamDescriptor<ExtensionRow> = {
      label: 'Extensions',
      title: 'Manpower Deviation · Extensions',
      columns: extensionColumns,
      mobileFields: extensionMobileFields,
      filterConfig: buildExtensionFilterConfig(driftCount),
      metrics: buildExtensionMetrics(props.metricsArgs),
      ExpandedPanel: ExtensionExpandedPanel,
      bulkReview: bulkReviewExtensions,
      reviewSingle: reviewExtension,
    }
    return renderStream<ExtensionRow>(props, d, {
      ...baseCtx,
      driftCount,
      rowToUrgent: (r) => ({
        id: r.id,
        stream: 'extensions',
        daysPending: r.workDate ? daysSincePHT(r.workDate, props.nowMs) : 0,
        label: `${r.detachmentName} · ${r.guardName}`,
      }),
    })
  }
  if (props.stream === 'undertime') {
    const driftCount = props.driftCount ?? 0
    const d: StreamDescriptor<UndertimeRow> = {
      label: 'Undertime',
      title: 'Manpower Deviation · Undertime',
      columns: undertimeColumns,
      mobileFields: undertimeMobileFields,
      filterConfig: buildUndertimeFilterConfig(driftCount),
      metrics: buildUndertimeMetrics(props.metricsArgs),
      ExpandedPanel: UndertimeExpandedPanel,
      bulkReview: bulkReviewUndertime,
      reviewSingle: reviewUndertime,
    }
    return renderStream<UndertimeRow>(props, d, {
      ...baseCtx,
      driftCount,
      rowToUrgent: (r) => ({
        id: r.id,
        stream: 'undertime',
        daysPending: r.workDate ? daysSincePHT(r.workDate, props.nowMs) : 0,
        label: `${r.detachmentName} · ${r.guardName}`,
      }),
    })
  }
  const driftCount = props.driftCount ?? 0
  const d: StreamDescriptor<UnmannedRow> = {
    label: 'Unmanned posts',
    title: 'Manpower Deviation · Unmanned Posts',
    columns: unmannedColumns,
    mobileFields: unmannedMobileFields,
    filterConfig: buildUnmannedFilterConfig(driftCount),
    metrics: buildUnmannedMetrics(props.metricsArgs),
    ExpandedPanel: UnmannedExpandedPanel,
    bulkReview: bulkReviewUnmanned,
    reviewSingle: reviewUnmanned,
  }
  return renderStream<UnmannedRow>(props, d, {
    ...baseCtx,
    driftCount,
    rowToUrgent: (r) => ({
      id: r.id,
      stream: 'unmanned',
      daysPending: r.workDate ? daysSincePHT(r.workDate, props.nowMs) : 0,
      label: `${r.detachmentName} · ${r.shift}`,
    }),
  })
}

// Render helper extracted so each stream branch in the switch above stays a
// single expression. Keeping the JSX inside ensures the captured isAdmin /
// expandedContent / bulkReview closures bind to the right narrowed types.
function renderStream<TRow extends { id: string; driftStatus?: 'drift' | null }>(
  props: Extract<Props, { sections: SectionPayload<TRow>[] }>,
  d: StreamDescriptor<TRow>,
  ctx: {
    /** Probed refresh (lib/ui/safe-refresh) for recovery and background repaints. */
    safeRefresh: (opts?: SafeRefreshOptions) => Promise<SafeRefreshResult>
    pathname: string
    updateUrl: (mut: (sp: URLSearchParams) => void) => void
    bulkMode: boolean
    setBulkMode: (fn: (v: boolean) => boolean) => void
    pendingLarge: PendingLargeBulk | null
    setPendingLarge: (v: PendingLargeBulk | null) => void
    viewRow: UrgentRowType | null
    setViewRow: (v: UrgentRowType | null) => void
    singleAct: { id: string; action: 'approve' | 'deny'; label: string } | null
    setSingleAct: (v: { id: string; action: 'approve' | 'deny'; label: string } | null) => void
    singleSubmitting: boolean
    setSingleSubmitting: (v: boolean) => void
    /** Maps a TRow to the minimal UrgentRow shape the sheet's header needs. */
    rowToUrgent: (r: TRow) => UrgentRowType
    /** Current `?sort=key:dir` value for the header Sort dropdown ('' = default). */
    currentSort: string
    /** Optimistic queue API — null when no provider is mounted above (legacy path). */
    optimistic: QueueOptimisticApi | null
    /** Active type-pill selection ('drifting' | null). Client-side only. */
    activePillId: string | null
    setActivePillId: (v: string | null) => void
    /** Number of drift rows in the current page (for the pill count badge). */
    driftCount: number
  },
) {
  function makeBulkOnBulk(decision: 'approved' | 'denied') {
    return async (selection: BulkSelection, reason?: string): Promise<BulkResult> => {
      const ids = bulkSelectionIds(selection) ?? []
      const sharedNote = reason ?? ''
      if (ids.length > LARGE_BATCH_THRESHOLD) {
        ctx.setPendingLarge({ ids, decision, sharedNote })
        return { ok: true }
      }
      let r: Awaited<ReturnType<typeof d.bulkReview>>
      try {
        r = await d.bulkReview(ids, decision, sharedNote)
      } catch (e) {
        if (isNextRedirect(e)) return { ok: false, error: '' }
        addBreadcrumbLazy('action.rejected', 'manpower-deviation:bulk-review')
        // Rejected (network drop, deploy): part of the batch may have landed. Fixed text, one probed repaint.
        if (!isSignedOutRejection(e)) void ctx.safeRefresh()
        return { ok: false, error: actionFailureText(e, maybeDoneText(decision === 'approved' ? 'Bulk approve' : 'Bulk deny', decision)) }
      }
      // The server answered; bulkReview revalidates nothing: ok repaints through the probe, a stale answer (rows someone else already decided)
      // repaints too, and any other returned error runs only a refresh an earlier rejected call left owed.
      const refreshOwed = noteServerReached()
      if (r.error) {
        if (r.stale || refreshOwed) void ctx.safeRefresh()
        return { ok: false, error: r.error }
      }
      void ctx.safeRefresh()
      return { ok: true }
    }
  }

  // Classification axis for every write affordance in this shell. Read once
  // here so the shell config, the row buttons and the confirm handlers all
  // agree; never re-derived from roles below.
  const canEdit = props.canEdit ?? false

  // Undefined for a read-only viewer: bulkReviewExtensions / -Undertime /
  // -Unmanned all carry requireSectionEdit('manhour'), so leaving the bar wired
  // would render two buttons that fail on click. Same shape as guard-request.
  const bulkActions: BulkActionConfig | undefined = !canEdit ? undefined : {
    enabled: true,
    actions: [
      { label: 'Approve', tone: 'primary', requiresReason: true, onBulk: makeBulkOnBulk('approved') },
      { label: 'Deny',    tone: 'warning', requiresReason: true, onBulk: makeBulkOnBulk('denied')   },
    ],
  }

  // Note arg is the inline-dialog note; for the large-bulk path we use the
  // sharedNote captured by the shell's earlier prompt instead. Signature
  // accepts the param so it satisfies BulkConfirmDialog's onConfirm contract.
  async function confirmLargeBulk(_inlineNote: string) {
    if (!ctx.pendingLarge) return
    const { ids, decision, sharedNote } = ctx.pendingLarge
    let r: Awaited<ReturnType<typeof d.bulkReview>>
    try {
      r = await d.bulkReview(ids, decision, sharedNote)
    } catch (e) {
      ctx.setPendingLarge(null)
      if (isNextRedirect(e)) return
      addBreadcrumbLazy('action.rejected', 'manpower-deviation:bulk-review-large')
      // Rejected (network drop, deploy): part of the batch may have landed. Fixed text, one probed repaint.
      window.alert(actionFailureText(e, maybeDoneText(decision === 'approved' ? 'Bulk approve' : 'Bulk deny', decision)))
      if (!isSignedOutRejection(e)) void ctx.safeRefresh()
      return
    }
    ctx.setPendingLarge(null)
    const refreshOwed = noteServerReached()
    if (r.error) {
      window.alert(`Bulk ${decision === 'approved' ? 'approve' : 'deny'} failed: ${r.error}`)
      if (r.stale || refreshOwed) void ctx.safeRefresh()
      return
    }
    void ctx.safeRefresh()
  }

  const { ExpandedPanel } = d
  // Days-pending badge column — mirrors the dashboard urgent list's
  // "Xd" pill. Red when ≥ 3 days old, secondary otherwise. Row types
  // (ExtensionRow / UndertimeRow / UnmannedRow) all carry workDate.
  const daysColumn: ColumnDef<TRow> = {
    id: 'days',
    label: '',
    className: 'w-16 text-center',
    render: (row) => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const wd = (row as any).workDate as string | undefined
      const days = wd ? daysSincePHT(wd, props.nowMs) : 0
      return (
        <Badge
          variant={days >= 3 ? 'destructive' : 'secondary'}
          className="font-mono tabular-nums"
        >
          {days}d
        </Badge>
      )
    },
  }
  // Inline action column — mirrors the dashboard urgent list's
  // View / Approve / Deny trio. stopPropagation keeps the row-expand from
  // toggling under each button's click.
  const actionsColumn: ColumnDef<TRow> = {
    id: 'actions',
    label: '',
    // Narrow text-right column; View is icon-only on the table view to
    // save column width (dashboard urgent list keeps the text 'View'
    // since rows live in a wider <ul> with no other columns competing).
    className: 'w-[16rem] text-right',
    render: (row) => {
      const urgent = ctx.rowToUrgent(row)
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const isPending = (row as any).reviewStatus === 'pending'
      return (
        <div className="flex justify-end gap-1.5" onClick={(e) => e.stopPropagation()}>
          <Button
            type="button"
            size="icon-sm"
            variant="outline"
            onClick={() => ctx.setViewRow(urgent)}
            aria-label="View deviation detail"
            title="View detail"
            className={TAP_ICON_MD}
          >
            <Eye className="size-3.5" />
          </Button>
          {/* Only a pending row can be approved or denied — mirrors the
              `swipeActions` gate below and DEVIATION_ALLOWED_TRANSITIONS, where
              every other status is terminal. Ungated, the Voided section (2,034
              rows the system withdrew) would invite an admin to "approve" a
              divergence of zero hours. */}
          {isPending && canEdit && (
            <>
              <Button
                type="button"
                size="sm"
                variant="success"
                onClick={() => ctx.setSingleAct({ id: row.id, action: 'approve', label: urgent.label })}
                disabled={ctx.singleSubmitting}
                aria-label="Approve"
                className={TAP_MD}
              >
                Approve
              </Button>
              <Button
                type="button"
                size="sm"
                variant="destructive"
                onClick={() => ctx.setSingleAct({ id: row.id, action: 'deny', label: urgent.label })}
                disabled={ctx.singleSubmitting}
                aria-label="Deny"
                className={TAP_MD}
              >
                Deny
              </Button>
            </>
          )}
        </div>
      )
    },
  }
  const augmentedColumns: ColumnDef<TRow>[] = [...d.columns, daysColumn, actionsColumn]

  function confirmSingle(note: string) {
    // Fail closed before the server round-trip — every affordance that reaches
    // here (row buttons, swipe, urgent sheet) is already hidden when !canEdit.
    if (!canEdit) return
    if (!ctx.singleAct) return
    const { id, action } = ctx.singleAct
    const decision = action === 'approve' ? 'approved' : 'denied'
    ctx.setSingleAct(null) // close-then-sync: close the dialog immediately (spec §6.3)
    if (ctx.optimistic) {
      // Relocate the row to its decision section optimistically; the runner owns
      // refresh (success) + toast.error + rollback (failure).
      void ctx.optimistic.runOptimistic({ rowId: id, to: decision }, () => d.reviewSingle(id, decision, note))
      return
    }
    // Legacy fallback (no provider). NOTE: `singleSubmitting` only gates this
    // path — on the optimistic path the dialog is already closed (above) and the
    // row visibly relocates, so the buttons/close-guard never need the flag.
    ctx.setSingleSubmitting(true)
    void (async () => {
      let r: Awaited<ReturnType<typeof d.reviewSingle>>
      try {
        r = await d.reviewSingle(id, decision, note)
      } catch (e) {
        ctx.setSingleSubmitting(false)
        if (isNextRedirect(e)) return
        addBreadcrumbLazy('action.rejected', 'manpower-deviation:review-single')
        window.alert(actionFailureText(e, maybeDoneText(action === 'approve' ? 'Approve' : 'Deny', decision)))
        if (!isSignedOutRejection(e)) void ctx.safeRefresh()
        return
      }
      ctx.setSingleSubmitting(false)
      const refreshOwed = noteServerReached()
      if (r.error) {
        window.alert(`${action === 'approve' ? 'Approve' : 'Deny'} failed: ${r.error}`)
        // Stale: someone else already decided the row, so repaint even when nothing was owed.
        if (r.stale || refreshOwed) void ctx.safeRefresh()
        return
      }
      void ctx.safeRefresh()
    })()
  }
  const config: QueuePageConfig<TRow> = {
    title: d.title,
    statusTaxonomy: DEVIATION_STATUS_TAXONOMY,
    allowedTransitions: DEVIATION_ALLOWED_TRANSITIONS as Record<string, string[]>,
    transitionsRequiringReason: DEVIATION_TRANSITIONS_REQUIRING_REASON,
    transitionsWithOptionalReason: DEVIATION_TRANSITIONS_WITH_OPTIONAL_REASON,
    columns: augmentedColumns,
    // Freeze the leading identity (merged "card") column. Note: Manpower
    // Deviation sets no tableMinWidth — its merged-card layout fits the
    // container and doesn't scroll horizontally — so this is effectively inert
    // unless the layout is later given fixed-width scrolling columns.
    freezeColumns: 1,
    mobileFields: d.mobileFields,
    // Swipe mirrors the inline Approve/Deny buttons (actionsColumn) — same
    // write path via ctx.setSingleAct → note dialog → reviewSingle. Only the
    // `pending` rows carry the inline pair; denied→audited override has no
    // per-row handler here, so it stays on its existing control.
    swipeActions: (row: TRow): SwipeAction[] => {
      // Swipe is a transition entry point too — off for a read-only viewer so
      // there is no way to fire a write the server would refuse.
      if (!canEdit) return []
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      if ((row as any).reviewStatus !== 'pending') return []
      const urgent = ctx.rowToUrgent(row)
      return [
        {
          id: 'approve',
          label: 'Approve',
          tone: 'primary',
          onAct: () => ctx.setSingleAct({ id: row.id, action: 'approve', label: urgent.label }),
        },
        {
          id: 'deny',
          label: 'Deny',
          tone: 'warning',
          onAct: () => ctx.setSingleAct({ id: row.id, action: 'deny', label: urgent.label }),
        },
      ]
    },
    filterConfig: d.filterConfig,
    metricConfig: { metrics: d.metrics },
    bulkActions,
    expandedContent: (row: TRow) => <ExpandedPanel row={row} isAdmin={props.isAdmin} canEdit={canEdit} />,
    optimistic: { applyStatus: (row: TRow, to: string) => ({ ...row, reviewStatus: to as DeviationStatus }) },
    onTransition: async () => ({ ok: true }),
    keyboardShortcuts: false,
  }

  return (
    <PullToRefresh onRefresh={async () => { await ctx.safeRefresh() }}>
      <SetBreadcrumbs
        items={[
          { label: 'Manhour', href: '/dashboard/admin/manhour' },
          { label: 'Manpower Deviation', href: '/dashboard/admin/manhour/manpower-deviation' },
          { label: d.label },
        ]}
      />
      <div className="flex items-center justify-end gap-2 px-2 pt-1 flex-wrap">
        {props.exportTruncationNote && (
          <p className="text-xs text-amber-700 mr-auto">{props.exportTruncationNote}</p>
        )}
        {props.exportRows && props.exportColumns && props.exportFilename && (
          <ListExportMenu
            label={`Manpower Deviation — ${d.label}`}
            csv={{
              filename: `${props.exportFilename}-${todayPHT()}.csv`,
              rows: props.exportRows,
              columns: props.exportColumns,
            }}
            pdfHref={props.pdfHref}
          />
        )}
        <label className="inline-flex items-center gap-1.5 text-xs text-gray-600">
          <span className="text-gray-500">Sort</span>
          <select
            value={ctx.currentSort}
            onChange={(e) => {
              const v = e.target.value
              ctx.updateUrl((sp) => { v ? sp.set('sort', v) : sp.delete('sort') })
            }}
            aria-label="Sort rows"
            className={cn('text-base md:text-xs px-2 py-1.5 rounded border border-gray-300 bg-white text-gray-700 focus:outline-none focus:ring-2 focus:ring-blue-400', TAP_SELECT_MD)}
          >
            <option value="">Date (newest)</option>
            <option value="date:asc">Date (oldest)</option>
            <option value="detachment:asc">Detachment (A–Z)</option>
            <option value="detachment:desc">Detachment (Z–A)</option>
            <option value="guard:asc">Guard (A–Z)</option>
            <option value="guard:desc">Guard (Z–A)</option>
          </select>
        </label>
        {/* Bulk-select entry point — hidden when the viewer can't edit, since
            the BulkActionBar it reveals has no actions to offer them. */}
        {canEdit && (
          <BulkSelectToggle
            bulkMode={ctx.bulkMode}
            onBulkModeChange={(next) => ctx.setBulkMode(() => next)}
            variant="compact"
            // Restores the 36px floor this button carried before TAP_MD, whose
            // `md:min-h-0` would otherwise drop it to its ~28px content height
            // and misalign it from the `h-11 md:h-9` Sort select beside it.
            className="md:min-h-[36px]"
          />
        )}
        {!canEdit && (
          <span className="text-xs text-gray-500 italic self-center">
            Read-only access for your classification
          </span>
        )}
      </div>

      <QueuePageShell
        config={config}
        sections={
          // Client-side drift filter: when the "Drifting" pill is active,
          // narrow each section to rows where driftStatus === 'drift'.
          // The section's totalRows is not re-counted (server paging is already
          // applied); the pill is a within-page lens, not a server query filter.
          ctx.activePillId === DRIFT_PILL_ID
            ? props.sections.map((s) => ({
                ...s,
                rows: s.rows.filter((r) => (r as { driftStatus?: 'drift' | null }).driftStatus === 'drift'),
              }))
            : props.sections
        }
        getRowId={(r) => r.id}
        getRowKind={() => props.stream}
        clearFiltersHref={ctx.pathname}
        searchValue={props.searchValue}
        activePillId={ctx.activePillId}
        detachmentId={props.detachmentId}
        onSearchCommit={(v) => ctx.updateUrl((sp) => { v ? sp.set('q', v) : sp.delete('q') })}
        onPillCommit={(id) => ctx.setActivePillId(id)}
        onDetachmentCommit={(id) => ctx.updateUrl((sp) => { id ? sp.set('detachment', id) : sp.delete('detachment') })}
        onPerPageCommit={(n) => ctx.updateUrl((sp) => sp.set('per_page', String(n)))}
        bulkMode={canEdit && ctx.bulkMode}
      />

      {/* Both confirm dialogs are backstopped on canEdit as well as their own
          state — their triggers are hidden, so an open dialog here would mean
          a path that shouldn't exist. */}
      <BulkConfirmDialog
        open={canEdit && ctx.pendingLarge != null}
        mode="large"
        count={ctx.pendingLarge?.ids.length ?? 0}
        action={ctx.pendingLarge?.decision === 'denied' ? 'deny' : 'approve'}
        sharedNote={ctx.pendingLarge?.sharedNote ?? ''}
        onConfirm={confirmLargeBulk}
        onClose={() => ctx.setPendingLarge(null)}
      />

      {/* Per-row View sheet — same Sheet the dashboard urgent list uses
          so the detail layout is consistent across the page. */}
      <UrgentDetailSheet
        row={ctx.viewRow}
        open={ctx.viewRow != null}
        onOpenChange={(o) => { if (!o) ctx.setViewRow(null) }}
        isAdmin={props.isAdmin}
        canEdit={canEdit}
      />

      {/* Inline single-row Approve/Deny confirm. Required note on deny,
          optional on approve — same friction surface as the dashboard. */}
      <BulkConfirmDialog
        open={canEdit && ctx.singleAct != null}
        mode="single"
        count={1}
        action={ctx.singleAct?.action ?? 'approve'}
        sharedNote=""
        singleLabel={ctx.singleAct?.label}
        onConfirm={confirmSingle}
        onClose={() => { if (!ctx.singleSubmitting) ctx.setSingleAct(null) }}
      />

      <BackToTop />
    </PullToRefresh>
  )
}
