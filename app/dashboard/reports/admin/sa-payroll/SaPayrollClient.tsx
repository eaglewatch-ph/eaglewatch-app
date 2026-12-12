'use client'

// app/dashboard/reports/admin/sa-payroll/SaPayrollClient.tsx
//
// Thin client wrapper around QueuePageShell for the SA Payroll Approval queue.
// Owns the URL-param wiring (search / pills / secondary filters / sort / page
// size) so page.tsx stays a pure Server Component, plus the single dispatch
// point every decision funnels through — the inline status pill, the ⋯ row menu
// and the keyboard layer all call `onTransition`, so there is exactly ONE write
// path from this page into sa_payroll_dmcs.
//
// Mirrors app/dashboard/admin/clients/idof/(hub)/augmentation/AugmentationQueueClient.tsx for the
// optimistic-pill + shared-reason-dialog wiring.

import { useCallback, useMemo, useState } from 'react'
import { usePathname } from 'next/navigation'
import { toast } from 'sonner'
import { useUrlParams } from '@/lib/use-url-params'
import BulkSelectToggle from '@/components/admin/queue-page/BulkSelectToggle'
import QueuePageShell from '@/components/admin/queue-page/QueuePageShell'
import StatusInlineSelect from '@/components/admin/queue-page/StatusInlineSelect'
import FlagWithReasonDialog from '@/components/admin/queue-page/FlagWithReasonDialog'
import { ListExportMenu } from '@/components/dashboard/ListExportMenu'
import { BackToTop } from '@/components/ui/BackToTop'
import { parseSort } from '@/lib/queue-page/sort'
import { diffDaysPHT, phtDateOf } from '@/lib/datetime/pht'
import {
  SA_PAYROLL_LENSES,
  SA_PAYROLL_SECTIONS,
  LENS_LABELS,
  sectionPageParam,
  type SaPayrollFilter,
  type SaPayrollLens,
} from '@/lib/sa-payroll/queue'
import {
  SA_PAYROLL_TAXONOMY,
  SA_PAYROLL_CSV_COLUMNS,
  buildSaPayrollColumns,
  buildSaPayrollMobileFields,
  SaPayrollStatusPill,
  type SaPayrollRow,
} from './queue-config'
import SaPayrollFilters, {
  type PeriodOption,
  type ReviewerOption,
  type SaOption,
} from './SaPayrollFilters'
import { exportSaPayrollRows } from './export-actions'
import {
  bulkReviewSaPayrollDmcs,
  recountSaPayrollSelection,
  resolveSaPayrollApproveIds,
  transitionSaPayrollDmc,
  type SaPayrollTarget,
} from './queue-actions'
import { APPROVE_BATCH } from '@/lib/sa-payroll/bulk-approve'
import type { BulkResult, BulkSelection, BulkProgress } from '@/components/admin/queue-page/bulk-selection'
import type { BulkActionConfig, MetricCardSpec, QueuePageConfig, TransitionResult } from '@/components/admin/queue-page/types'
import type { StatusTone } from '@/components/admin/queue-page/tokens'
import type { ActiveFilter } from '@/components/admin/queue-page/result-summary'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'
import { noteServerReached, useSafeRefresh } from '@/lib/ui/safe-refresh'
import { actionFailureText } from '@/lib/ui/failure-text'
import { isSignedOutRejection } from '@/lib/auth/signed-out'

/** Decisions a reviewer can take from the list. `draft` = send back to the SA.
 *  Drafts offer nothing: there is no submission to decide (the server rejects it
 *  too), so the pill is inert and the ⋯ menu offers Nudge instead. */
const ALLOWED_TRANSITIONS: Record<string, SaPayrollTarget[]> = {
  pending: ['approved', 'denied', 'draft'],
  approved: ['denied', 'draft'],
  denied: ['approved', 'draft'],
  draft: [],
}

// Denying is the one target where the note is the ONLY thing the SA ever sees,
// so it is required. Approving and sending back take an optional note.
const REQUIRES_REASON = new Set<string>(['denied'])
const OPTIONAL_REASON = new Set<string>(['approved', 'draft'])

/** One id per approve run, stamped on every batch's audit row so a run's batches can be stitched back together. */
function newRunId(): string {
  try {
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') return crypto.randomUUID()
  } catch { /* insecure context — fall through */ }
  return `run-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`
}

type SectionData = {
  statusId: string
  rows: SaPayrollRow[]
  totalRows: number
  page: number
  /** The section's read failed: shown as "couldn't load", never as an empty section. */
  loadFailed?: boolean
}

type DialogState = {
  target: StatusTone
  optional: boolean
  commit: (reason?: string) => Promise<void>
}

type Props = {
  sections: SectionData[]
  perPage: number
  filter: SaPayrollFilter
  sortRaw: string | null
  todayPht: string
  canReview: boolean
  /** Every employee id the viewer IS (primary + aliases) — their own DMCs never show decision controls. */
  ownSaIds: string[]
  periods: PeriodOption[]
  sas: SaOption[]
  reviewers: ReviewerOption[]
  periodCounts: Record<string, number>
  saCounts: Record<string, number>
  /** A lens whose count could not be read is absent / undefined: its pill shows no number. */
  lensCounts: Record<string, number | undefined>
  /** `undefined` = the unfiltered total could not be read (the "X of Y" denominator is dropped). */
  grandTotal: number | undefined
  /** `null` = the pending-matching count could not be read: "select all matching" is not offered (it would claim 0). */
  pendingMatching: number | null
  /** Plain-data metric inputs — the strip's cards are composed here so no
   *  ReactNode crosses the RSC boundary. */
  stats: {
    /** `null` = the count could not be read (shown as "—", never as a zero). */
    pending: number | null
    drafts: number | null
    overdueDrafts: number | null
    oldestPendingSubmittedAt: string | null
    /** The oldest-pending read failed (so a null `oldestPendingSubmittedAt` does NOT mean "none pending"). */
    oldestPendingUnavailable: boolean
  }
  /** Filter lists (period / SA / reviewer) whose read failed - a note is shown instead of a silently empty list. */
  listsUnavailable: { periods: boolean; sas: boolean; reviewers: boolean }
  /** How many (SA, period) pairs were dropped from the provisional-total pass. */
  provisionalTruncated: number
  /** The waiting-correction-requests read failed: one amber line above the table, no pill per row (unknown, never none). */
  pendingUnavailable: boolean
  exportParams: Record<string, string | undefined>
  /** Membership-only key for select-all (exportParams also carries `sort`, which must not clear it). */
  membershipKey: string
  exportFilename: string
}

/** Message when a bulk call itself rejects — the chunked write may be part-way done. */
const bulkRejectedMessage = (verb: string) =>
  `${verb} failed — check your connection and try again. Some DMCs may already be decided.`

export default function SaPayrollClient(props: Props) {
  const safeRefresh = useSafeRefresh()
  const pathname = usePathname()
  const { writeParams, hrefWith } = useUrlParams()
  const [dialog, setDialog] = useState<DialogState | null>(null)
  // Bulk-select mode. The shell renders row checkboxes + the BulkActionBar only
  // while this is on, so without the header toggle below bulk Approve / Deny were
  // unreachable (same entry point as Guard Requests / Employees / Website Leads).
  const [bulkMode, setBulkMode] = useState(false)

  // Every filter write goes through useUrlParams so controls changed inside one
  // RSC round-trip build on each other's pending change rather than the lagging
  // committed value — two controls in one round-trip otherwise drop the earlier.
  const setParam = useCallback(
    (key: string, value: string | null) => {
      writeParams((sp) => {
        if (value) sp.set(key, value)
        else sp.delete(key)
        // Narrowing the set invalidates every section's page position.
        if (key !== 'per_page') {
          for (const s of SA_PAYROLL_SECTIONS) sp.delete(sectionPageParam(s))
        }
      })
    },
    [writeParams],
  )

  // Sort is URL-driven (`?sort=key:dir`); the server page applies the ORDER BY
  // across the whole filtered set before paginating, so it sorts every row and
  // not just the visible page.
  const sort = parseSort(props.sortRaw)
  const onSortCommit = useCallback(
    (key: string | null, dir: 'asc' | 'desc' | null) => {
      writeParams((sp) => {
        if (!key || !dir) sp.delete('sort')
        else sp.set('sort', `${key}:${dir}`)
        for (const s of SA_PAYROLL_SECTIONS) sp.delete(sectionPageParam(s))
      })
    },
    [writeParams],
  )

  const hrefForPage = useCallback(
    (pageParam: string, page: number) =>
      hrefWith((sp) => {
        if (page <= 1) sp.delete(pageParam)
        else sp.set(pageParam, String(page))
      }),
    [hrefWith],
  )

  /** Href that clears ONE filter, preserving the others (ResultSummary chips). */
  const clearHrefFor = useCallback(
    (...keys: string[]) =>
      hrefWith((sp) => {
        for (const k of keys) sp.delete(k)
        for (const s of SA_PAYROLL_SECTIONS) sp.delete(sectionPageParam(s))
      }),
    [hrefWith],
  )

  // ── The single write path ────────────────────────────────────────────────
  const onTransition = useCallback(
    async (rowId: string, from: string, to: string, reason?: string): Promise<TransitionResult> => {
      let res: Awaited<ReturnType<typeof transitionSaPayrollDmc>>
      try {
        res = await transitionSaPayrollDmc(rowId, from, to as SaPayrollTarget, reason)
      } catch (e) {
        addBreadcrumbLazy('action.rejected', 'sa-payroll:transition')
        // The call itself rejected (network drop, deploy, server crash) — the update
        // may have landed with only the response lost, so repaint to show the truth (safely: the server may be unreachable).
        if (!isSignedOutRejection(e)) void safeRefresh()
        return { ok: false, error: actionFailureText(e, 'Status change failed — check your connection and try again.') }
      }
      // The action returned (ok or a returned error): the server answered, so a connection-lost toast / armed retry is stale (h34).
      const owed = noteServerReached()
      if (res.ok) {
        void safeRefresh()
        return { ok: true }
      }
      // A returned error revalidated nothing: run the owed recovery refresh.
      if (owed) void safeRefresh()
      return { ok: false, error: res.error }
    },
    [safeRefresh],
  )

  /** Open the reason dialog when the target takes one, else fire immediately.
   *  Used by the ⋯ row menu so it shares the pill's dialog and write path. */
  const dispatch = useCallback(
    (rowId: string, from: string, to: string) => {
      const needs = REQUIRES_REASON.has(to)
      const optional = OPTIONAL_REASON.has(to)
      const run = async (reason?: string) => {
        const res = await onTransition(rowId, from, to, reason)
        if (!res.ok) toast.error(res.error, { duration: 6000 })
      }
      if (needs || optional) {
        setDialog({ target: to as StatusTone, optional, commit: run })
        return
      }
      void run()
    },
    [onTransition],
  )

  // The viewer's own DMC never gets decision controls (server refuses it too).
  const ownSaIds = props.ownSaIds
  const renderStatus = useCallback(
    (row: SaPayrollRow) => {
      if (ownSaIds.includes(row.sa_id)) return <SaPayrollStatusPill row={row} block />
      const targets = ALLOWED_TRANSITIONS[row.queue_status] ?? []
      // The shell replaces the whole status column with this function, so a row
      // with no legal transition still has to render its pill here — returning
      // undefined left every draft's Status cell blank.
      if (targets.length === 0) return <SaPayrollStatusPill row={row} block />
      return (
        <StatusInlineSelect
          rowId={row.id}
          current={row.queue_status as StatusTone}
          allowedTargets={targets as StatusTone[]}
          requiresReason={REQUIRES_REASON as Set<StatusTone>}
          optionalReason={OPTIONAL_REASON as Set<StatusTone>}
          onTransition={async (rowId, fromS, toS, reason) => {
            const r = await onTransition(rowId, fromS, toS, reason)
            return r.ok ? { ok: true } : { ok: false, error: r.error }
          }}
          onError={(msg) => toast.error(msg, { duration: 6000 })}
          onOpenReasonDialog={(target, optional, commit) => setDialog({ target, optional, commit })}
        />
      )
    },
    [onTransition, ownSaIds],
  )

  const periodLabel = useMemo(() => {
    const m = new Map(props.periods.map((p) => [p.payroll_period_id, p.period_code ?? '(no code)']))
    return (id: string) => m.get(id) ?? 'Selected period'
  }, [props.periods])

  const saLabel = useMemo(() => {
    const m = new Map(props.sas.map((s) => [s.sa_id, s.sa_name ?? 'Unknown SA']))
    return (id: string) => m.get(id) ?? 'Selected SA'
  }, [props.sas])

  const reviewerLabel = useMemo(() => {
    const m = new Map(props.reviewers.map((r) => [r.id, r.name]))
    return (id: string) => m.get(id) ?? 'Selected reviewer'
  }, [props.reviewers])

  const f = props.filter
  const activeFilters: ActiveFilter[] = []
  if (f.q) activeFilters.push({ key: 'q', label: `“${f.q}”`, clearHref: clearHrefFor('q') })
  if (f.periodId) activeFilters.push({ key: 'period', label: `Period ${periodLabel(f.periodId)}`, clearHref: clearHrefFor('period') })
  if (f.saId) activeFilters.push({ key: 'sa', label: saLabel(f.saId), clearHref: clearHrefFor('sa') })
  if (f.reviewerId) activeFilters.push({ key: 'reviewer', label: `Reviewed by ${reviewerLabel(f.reviewerId)}`, clearHref: clearHrefFor('reviewer') })
  if (f.from || f.to) {
    activeFilters.push({
      key: 'range',
      label: f.from && f.to ? `Periods ${f.from} → ${f.to}` : f.from ? `Periods from ${f.from}` : `Periods to ${f.to}`,
      clearHref: clearHrefFor('from', 'to'),
    })
  }
  if (f.lens) activeFilters.push({ key: 'lens', label: LENS_LABELS[f.lens], clearHref: clearHrefFor('lens') })
  // Unlike the others, TRUE is the non-default here — hiding not-yet-started
  // periods is the baseline, so the chip announces that the baseline is relaxed.
  if (f.includeFuture) activeFilters.push({ key: 'future', label: 'Including future periods', clearHref: clearHrefFor('future') })

  // ── Metric strip ─────────────────────────────────────────────────────────
  // Ages are computed from PHT calendar days on both sides so the label can't
  // drift between the server render and hydration.
  const oldestPendingDays =
    props.stats.oldestPendingSubmittedAt !== null
      ? diffDaysPHT(phtDateOf(props.stats.oldestPendingSubmittedAt), props.todayPht)
      : null

  const metrics: MetricCardSpec[] = [
    {
      label: 'Pending review',
      value: props.stats.pending ?? '—',
      unavailable: props.stats.pending === null,
      tone: props.stats.pending !== null && props.stats.pending > 0 ? 'yellow' : 'neutral',
      hint: 'Submitted by an SA, no decision yet.',
    },
    {
      label: 'Oldest pending',
      value: oldestPendingDays === null ? '—' : oldestPendingDays === 0 ? 'Today' : `${oldestPendingDays}d`,
      unavailable: props.stats.oldestPendingUnavailable,
      tone: oldestPendingDays !== null && oldestPendingDays >= 3 ? 'red' : 'neutral',
      hint: 'Days since the longest-waiting submission.',
    },
    {
      label: 'Never submitted, past deadline',
      value: props.stats.overdueDrafts ?? '—',
      unavailable: props.stats.overdueDrafts === null,
      tone: props.stats.overdueDrafts !== null && props.stats.overdueDrafts > 0 ? 'red' : 'neutral',
      hint: 'Drafts whose payroll period DMC submission date has already passed.',
    },
    {
      label: 'Drafts',
      value: props.stats.drafts ?? '—',
      unavailable: props.stats.drafts === null,
      tone: 'neutral',
      hint: 'Periods an SA opened but never submitted. Excludes periods that have not started.',
    },
  ]

  const { todayPht, canReview } = props
  const columns = useMemo(
    () => buildSaPayrollColumns({ todayPht, dispatch, canReview, ownSaIds }),
    [todayPht, dispatch, canReview, ownSaIds],
  )
  const mobileFields = useMemo(
    () => buildSaPayrollMobileFields({ todayPht, dispatch, canReview, ownSaIds }),
    [todayPht, dispatch, canReview, ownSaIds],
  )

  // ── Bulk approve: a client-driven loop of <= APPROVE_BATCH-id calls ──────
  // Resolve the full id list once (server → client only), then approve it in
  // ids-mode batches. Each call spends ONE rate-gate token + writes ONE audit row
  // and the server refuses a batch over APPROVE_BATCH, so no single request is
  // unbounded. The first failing batch stops the run — each UPDATE is
  // fingerprint-guarded, so what was approved before the stop is final and what
  // wasn't is untouched. The refresh (safeRefresh) runs ONCE, after the run (never per
  // batch: each refresh is a full re-render of this heavy page).
  // A call that REJECTS (network drop, a deploy invalidating the action id) — the
  // resolve call or any batch — stops the run the same way: the thrown batch may
  // have committed, so the message says how many were confirmed approved and that
  // some DMCs may already be decided, and the one repaint still happens.
  const bulkApprove = useCallback(
    async (
      selection: BulkSelection,
      progress?: BulkProgress,
    ): Promise<BulkResult> => {
      let applied = 0
      let total = 0
      let stopped: string | null = null
      let rejected = false
      let rejection: unknown
      let batchSkipped = 0
      const skipped: NonNullable<Extract<BulkResult, { ok: true }>['skipped']> = []
      // The bar shows "Preparing…" and locks Clear while the id list resolves.
      progress?.preparing()
      try {
        const resolved = await resolveSaPayrollApproveIds(selection)
        // The run ends with one repaint below, which also covers an owed recovery refresh. The resolve call revalidates nothing, so the two early
        // exits (a refusal, nothing to approve) run that refresh themselves when one was owed.
        const owed = noteServerReached()
        if (!resolved.ok) {
          if (owed) void safeRefresh()
          return { ok: false, error: resolved.error }
        }
        const { ids } = resolved
        skipped.push(...resolved.skipped)
        if (ids.length === 0) {
          if (owed) void safeRefresh()
          return {
            ok: true,
            applied: 0,
            skipped: skipped.length > 0 ? skipped : [{ id: '—', reason: 'Nothing in the selection is awaiting review.' }],
          }
        }
        total = ids.length
        const runId = newRunId()
        const batchCount = Math.ceil(ids.length / APPROVE_BATCH)
        progress?.(0, ids.length)
        for (let b = 0; b < batchCount; b++) {
          const batch = ids.slice(b * APPROVE_BATCH, (b + 1) * APPROVE_BATCH)
          const r = await bulkReviewSaPayrollDmcs({ mode: 'ids', ids: batch }, 'approved', undefined, { batchIndex: b, batchCount, runId, selectionMode: selection.mode })
          noteServerReached()
          if (!r.ok) { stopped = r.error; break }
          applied += r.applied ?? 0
          skipped.push(...(r.skipped ?? []))
          batchSkipped += r.skipped?.length ?? 0
          progress?.(Math.min((b + 1) * APPROVE_BATCH, ids.length), ids.length)
        }
      } catch (e) {
        rejected = true
        rejection = e
      }
      if (rejected) addBreadcrumbLazy('action.rejected', 'sa-payroll:bulk-approve')
      // A rejection may follow a commit, so repaint safely (the server may be unreachable); otherwise the one repaint of the run.
      if (rejected) { if (!isSignedOutRejection(rejection)) void safeRefresh() }
      else void safeRefresh()
      // Earlier batches' skipped rows can't be itemised on an ok:false result, so count them.
      const skippedNote = batchSkipped > 0 ? ` (${batchSkipped} skipped)` : ''
      const approvedSoFar = `Approved ${applied} of ${total}${skippedNote} before: `
      if (rejected) {
        return { ok: false, error: applied > 0 ? approvedSoFar + actionFailureText(rejection, bulkRejectedMessage('Approve')) : actionFailureText(rejection, bulkRejectedMessage('Approve')) }
      }
      if (stopped !== null) return { ok: false, error: approvedSoFar + stopped }
      return { ok: true, applied, skipped }
    },
    [safeRefresh],
  )

  // ── Bulk review ──────────────────────────────────────────────────────────
  // One path for Approve and Deny: a returned BulkResult is handed back as-is (and
  // repainted on ok); a REJECTED call — the write is chunked, so earlier chunks may
  // already have committed — becomes a message through the bar's normal failure
  // channel plus one repaint.
  const runBulk = useCallback(
    async (
      verb: string,
      crumb: string,
      call: () => ReturnType<typeof bulkReviewSaPayrollDmcs>,
    ): Promise<BulkResult> => {
      let r: Awaited<ReturnType<typeof bulkReviewSaPayrollDmcs>>
      try {
        r = await call()
      } catch (e) {
        addBreadcrumbLazy('action.rejected', crumb)
        if (!isSignedOutRejection(e)) void safeRefresh()
        return { ok: false, error: actionFailureText(e, bulkRejectedMessage(verb)) }
      }
      const owed = noteServerReached()
      if (r.ok) void safeRefresh()
      else if (owed) void safeRefresh() // a returned error revalidated nothing: run the owed recovery refresh
      return r
    },
    [safeRefresh],
  )

  // Only the Pending section is selectable (see SA_PAYROLL_TAXONOMY), and the
  // server re-asserts `pending` at write time, so "select all N matching" cannot
  // sweep up drafts or silently re-decide settled DMCs.
  const bulkActions: BulkActionConfig | undefined = canReview ? {
    enabled: true,
    actions: [
      {
        label: 'Approve',
        tone: 'primary',
        progressLabel: 'Approving',
        onBulk: (selection, _reason, progress) => bulkApprove(selection, progress),
      },
      {
        label: 'Deny',
        tone: 'warning',
        requiresReason: true,
        onBulk: (selection, reason) =>
          runBulk('Deny', 'sa-payroll:bulk-deny', () => bulkReviewSaPayrollDmcs(selection, 'denied', reason)),
      },
    ],
    selectAllMatching: props.pendingMatching === null ? undefined : {
      totalMatching: props.pendingMatching,
      filter: props.exportParams as Record<string, string>,
      membershipKey: props.membershipKey,
      filterSummary: activeFilters.length > 0
        ? activeFilters.map((a) => a.label).join(' · ')
        : 'No filters — every DMC awaiting review',
      noun: 'DMC',
      recountSelection: (selection) => recountSaPayrollSelection(selection),
    },
  } : undefined

  // One line for the whole page (not a pill per row) when the applied-fix count could not be read for some row.
  const fixesUnavailable = props.sections.some((s) => s.rows.some((r) => r.fixesUnavailable === true))

  const config: QueuePageConfig<SaPayrollRow> = {
    title: 'SA Payroll Approval',
    subtitle: 'SA Weekly Accomplishment DMCs — review, approve, and audit the hour totals per payroll period.',
    storageKey: 'sa-payroll',
    columnControls: true,
    savedViews: true,
    mobileViewToggle: true,
    desktopCardView: true,
    rememberPageSize: true,
    tableMinWidth: '1200px',
    // Fixed geometry so the four section tables line their columns up with each
    // other — each section's auto-layout table otherwise sizes to its own
    // content (a long SA name in one section pushes its hour columns out of
    // alignment with the others).
    fixedTableLayout: true,
    statusTaxonomy: SA_PAYROLL_TAXONOMY,
    allowedTransitions: ALLOWED_TRANSITIONS,
    transitionsRequiringReason: REQUIRES_REASON,
    transitionsWithOptionalReason: OPTIONAL_REASON,
    columns,
    mobileFields,
    filterConfig: {
      controlsOnTop: true,
      search: {
        placeholder: 'Name or guard code…',
        defaultValue: f.q,
        label: 'Security Assistant',
      },
      typePills: SA_PAYROLL_LENSES.map((id: SaPayrollLens) => ({
        id,
        label: LENS_LABELS[id],
        count: props.lensCounts[id],
      })),
      extraSlots: (
        <SaPayrollFilters
          periods={props.periods}
          sas={props.sas}
          reviewers={props.reviewers}
          periodCounts={props.periodCounts}
          saCounts={props.saCounts}
          unavailable={props.listsUnavailable}
        />
      ),
    },
    metricConfig: { metrics },
    resultSummary: {
      sectionTotals: props.sections.map((s) => s.totalRows),
      activeFilters,
      clearAllHref: pathname,
      noun: 'DMC',
      grandTotal: props.grandTotal,
      incomplete: props.sections.some((s) => s.loadFailed),
    },
    bulkActions,
    keyboardShortcuts: true,
    primaryActionTarget: 'approved',
    getWarningBody: (from, to) =>
      to === 'approved' && from === 'pending'
        ? 'Approving locks the DMC — the SA can no longer edit it and the hours go to payroll as they stand. Open the grid first if you have not checked it.'
        : undefined,
    onTransition,
    optimistic: {
      applyStatus: (row, to) => ({ ...row, queue_status: to as SaPayrollRow['queue_status'] }),
    },
    headerAction: (
      <div className="flex items-center gap-2">
        {/* Bulk-select entry point — reviewers only: the bar it reveals only
            offers Approve / Deny, which everyone else cannot do. */}
        {canReview && (
          <BulkSelectToggle
            bulkMode={bulkMode}
            onBulkModeChange={setBulkMode}
          />
        )}
        <ListExportMenu
          label="SA Payroll Approval"
          csv={{
            filename: props.exportFilename,
            columns: SA_PAYROLL_CSV_COLUMNS,
            fetchRows: () => exportSaPayrollRows(props.exportParams),
          }}
        />
      </div>
    ),
    preSectionsSlot: props.provisionalTruncated > 0 || props.pendingUnavailable || fixesUnavailable ? (
      <div className="space-y-2">
        {props.provisionalTruncated > 0 && (
          <p className="rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-900">
            Provisional hour totals were computed for the most recent periods only —{' '}
            {props.provisionalTruncated} older {props.provisionalTruncated === 1 ? 'row' : 'rows'} on this page show
            “—” instead. Filter by period to compute those.
          </p>
        )}
        {props.pendingUnavailable && (
          <p role="status" className="rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-900">
            Couldn&apos;t check waiting correction requests — a row may have a fix waiting that isn&apos;t shown here. Reload to retry.
          </p>
        )}
        {fixesUnavailable && (
          <p role="status" className="rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-900">
            Couldn&apos;t check applied sound-off fixes — a row may have a fix that isn&apos;t shown here. Reload to retry.
          </p>
        )}
      </div>
    ) : undefined,
  }

  const sectionsForShell = props.sections.map((s) => {
    const taxonomy = SA_PAYROLL_TAXONOMY.find((t) => t.id === s.statusId)!
    const pageParam = sectionPageParam(s.statusId)
    return {
      taxonomy,
      rows: s.rows,
      totalRows: s.totalRows,
      loadFailed: s.loadFailed,
      page: s.page,
      perPage: props.perPage,
      prevHref: s.page > 1 ? hrefForPage(pageParam, s.page - 1) : null,
      nextHref: s.page * props.perPage < s.totalRows ? hrefForPage(pageParam, s.page + 1) : null,
    }
  })

  return (
    <>
      <QueuePageShell
        config={config}
        sections={sectionsForShell}
        getRowId={(r) => r.id}
        getRowKind={(r) => r.queue_status}
        clearFiltersHref={pathname}
        searchValue={f.q}
        activePillId={f.lens}
        detachmentId={null}
        onSearchCommit={(v) => setParam('q', v || null)}
        onPillCommit={(v) => setParam('lens', v)}
        onDetachmentCommit={() => {}}
        onPerPageCommit={(n) => setParam('per_page', String(n))}
        sort={sort}
        onSortCommit={onSortCommit}
        renderStatus={canReview ? renderStatus : undefined}
        bulkMode={canReview && bulkMode}
      />
      <FlagWithReasonDialog
        open={!!dialog}
        target={dialog?.target ?? null}
        optional={dialog?.optional ?? false}
        onCancel={() => setDialog(null)}
        onConfirm={(reason) => {
          const commit = dialog?.commit
          setDialog(null)
          void commit?.(reason)
        }}
      />
      <BackToTop />
    </>
  )
}
