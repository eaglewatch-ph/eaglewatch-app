'use client'

// app/dashboard/admin/deployment/guard-movement/GuardMovementClient.tsx
//
// Thin client wrapper around QueuePageShell for the Guard Movement admin
// queue. Mirrors the GuardRequestClient structure (`useCallback`-stabilized
// onTransition + getWarningBody to avoid the Batch 4 commit 551b089
// re-render bug), but adds:
//
//   - <QueueNewItemsBanner />  — tap-to-refresh pill (replaces the old
//                                <MovementRealtime /> auto-refresh).
//   - useQuickFile()           — opens the unified QuickFileModal on
//                                ?new=<guardId> deep-link or programmatically.
//   - Status changes: no status pill on the Queue face (#2609 PR 3b-2a); the
//                                main button, the row ⋯ menu, the keyboard and
//                                Details' Change Status all dispatch through
//                                onTransition + getWarningBody.
//   - Per-section pagination URL hrefs (preserves all other URL params).
//   - Per-section date filter forms (Acknowledged/Pending/Flagged/etc.).
//
// Read-only viewers (an admin whose `deployment` classification carries a
// 'write' restriction — `canEdit=false`) get every write affordance removed,
// not disabled: bulk bar + Select toggle, swipe
// actions, keyboard shortcuts, "+ New Movement", the chip's quick-file
// trigger, the row ⋯ menu's transition group and the expanded panel's Change
// Status block. Enforcement itself lives in the server actions, which all pair
// requireSectionEdit('deployment'); this only stops the UI offering buttons
// that can't work.

import { useCallback, useEffect, useState, useTransition, type FormEvent } from 'react'
import { useRouter, usePathname, useSearchParams } from 'next/navigation'
import { useUrlParams } from '@/lib/use-url-params'
import BulkSelectToggle from '@/components/admin/queue-page/BulkSelectToggle'
import { parseSort } from '@/lib/movements/sort-state'
import { toast } from 'sonner'
import { StoreClosedPromptProvider, useStoreClosedPrompt, type RecordOnlyAnswer } from '@/components/movements/StoreClosedRevertDialog'
import { movementReassigner } from '@/lib/movements/revert-reassign-announce'
import QueuePageShell from '@/components/admin/queue-page/QueuePageShell'
import { QueueNewItemsBanner } from './QueueNewItemsBanner'
import QueueCountTiles from './QueueCountTiles'
import type { QueueTile } from './queue-tiles'
import { GM_RBTD_SECTION_IDS, gmSectionStatus, type GmSectionId } from '@/lib/movements/queue-filter'
import type { ModalGuard } from '@/lib/movements/modal-guard'
import { useQuickFile } from '@/components/quick-file/use-quick-file'
import MovementRowActions from '@/components/movements/MovementRowActions'
import { isAutoFiledResignation, isSystemFiledImportReturn } from '@/lib/movements/system-filed'
import { RemarksCell } from '@/components/movements/RemarksCell'
import {
  MOVEMENT_STATUS_TAXONOMY,
  MOVEMENT_ALLOWED_TRANSITIONS,
  MOVEMENT_TRANSITIONS_REQUIRING_REASON,
  MOVEMENT_TRANSITIONS_WITH_OPTIONAL_REASON,
  guardMovementColumns,
  buildGuardMovementMobileFields,
  buildGuardMovementRowActions,
  guardMovementFilterConfig,
  toLegacyRow,
  quickFileGuardOf,
  QueueDetailsExtras,
  type GuardMovementRow,
} from './guard-movement-config'
import QueueRowDetails from '@/components/movements/QueueRowDetails'
import DeploymentStatsPanel from '@/components/admin/movements/DeploymentStatsPanel'
import DeploymentDrilldownSheet from '@/components/admin/movements/DeploymentDrilldownSheet'
import type { DrilldownSelection } from '@/lib/movements/deployment-drilldown'
import { bulkTransitionMovements } from './actions'
import { recountGmSelection, resolveGmSelection } from './bulk-resolve'
import { runGmBulk } from '@/lib/movements/bulk-runner'
import { PRINT_WINDOW_BLOCKED, printBatchUrl } from '@/lib/movements/print-batch-url'
import type { GmBulkAction } from '@/lib/movements/bulk-eligibility'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'
import { isNextRedirect } from '@/lib/offline/queue-handlers'
import { actionFailureText, maybeDoneText } from '@/lib/ui/failure-text'
import { isSignedOutRejection, SIGNED_OUT_NOTE } from '@/lib/auth/signed-out'
import { noteServerReached, useSafeRefresh } from '@/lib/ui/safe-refresh'
import {
  dispatchMovementTransition,
  movementPrimaryActionTarget,
} from './transition-dispatch'
import {
  movementTransitionWarning,
} from '@/lib/movements/transition-warnings'
import { INCOMPATIBLE_KINDS } from '@/lib/movements/bulk-eligibility'
import { movementSwipeActions } from './movement-swipe-actions'
import type { BulkProgress, BulkSelection, SerializedFilter } from '@/components/admin/queue-page/bulk-selection'
import type {
  AllowedTransitions,
  BulkActionConfig,
  ColumnDef,
  MobileFieldsContext,
  QueuePageConfig,
  StatusTaxonomyEntry,
  TransitionResult,
} from '@/components/admin/queue-page/types'
import type { MovementStatus } from '@/lib/movements/status-transitions'
import { todayPHT } from '@/lib/datetime/pht'
import { ListExportMenu } from '@/components/dashboard/ListExportMenu'
import { exportColumns, exportFilename } from './export-columns'
import { exportGuardMovementRows } from './export-actions'
import { BackToTop } from '@/components/ui/BackToTop'
import { TAP_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'

// Suffix-form URL params per section — match the page.tsx parser.
const STATUS_PAGE_PARAM: Record<GmSectionId | 'back_to_duty', string> = {
  rbtd_pending:      'rbtd_pending_page',
  rbtd_needs_review: 'rbtd_needs_review_page',
  rbtd_flagged:      'rbtd_flagged_page',
  pending:      'pending_page',
  needs_review: 'needs_review_page',
  acknowledged: 'acknowledged_page',
  flagged:      'flagged_page',
  approved_back_to_duty: 'approved_back_to_duty_page',
  back_to_duty:          'back_to_duty_page',
  cancelled:    'cancelled_page',
  withdrawn:    'withdrawn_page',
  deployed:     'deployed_page',
  borrowed:     'borrowed_page',
}

type SectionPayload = {
  taxonomy: StatusTaxonomyEntry
  rows: GuardMovementRow[]
  totalRows: number
  /** The section's read failed: it shows "couldn't load" (never an empty-state all-clear). */
  loadFailed?: boolean
  page: number
  perPage: number
}

type Props = {
  sections: SectionPayload[]
  tiles: QueueTile[]
  initialQ: string
  initialType: string | null
  initialDetachment: string | null
  perPage: number
  prefillGuard: ModalGuard | null
  prefillType: string
  /** Additional prefill values for the deep-linked movement form (e.g.
   *  `?borrowedTo=<detId>&prefillFrom=<date>&prefillTo=<date>` on an
   *  on_duty_borrowed deep-link) — passed straight through as the typed
   *  form's `initial` prop. Null when the deep-link carried no extra params. */
  prefillInitial: Record<string, unknown> | null
  detachments: { id: string; name: string }[]
  ackFrom: string
  ackTo: string
  /** Raw URL values (undefined if not present) — needed for hidden-input
   *  preservation across the filter form's submit. */
  ackFromRaw: string | undefined
  ackToRaw:   string | undefined
  /** RBTD sections mirror Acknowledged exactly (default-to-today on
   *  reviewed_at). Server-computed defaults + raw URL values. */
  abtdFrom: string
  abtdTo: string
  abtdFromRaw: string | undefined
  abtdToRaw:   string | undefined
  btdFrom: string
  btdTo: string
  btdFromRaw: string | undefined
  btdToRaw:   string | undefined
  /** DEPLOYED section — default-to-today on effective_date (A3). */
  deployedFrom: string
  deployedTo: string
  deployedFromRaw: string | undefined
  deployedToRaw:   string | undefined
  /** RPC-resolved window (deployedFrom/deployedTo with the empty-string
   *  fallbacks applied) — the same (from, to) the daily_deployment_counts RPC
   *  used to build deployedStats and the Report link. The drill-down sheet
   *  must lazy-fetch with THIS pair, not the raw deployedFrom/deployedTo,
   *  or its rows won't match the chip counts. */
  deployedRpcFrom: string
  deployedRpcTo: string
  deployedStats: import('@/lib/movements/deployment-category').DeploymentStats
  deployedReportHref: string
  /** Per-section date filters added alongside the original ack filter so
   *  Pending and Flagged can also be date-scoped. Default is empty (=
   *  "ALL" — no filter). */
  pendingFromRaw: string | undefined
  pendingToRaw:   string | undefined
  flaggedFromRaw: string | undefined
  flaggedToRaw:   string | undefined
  /** Needs-Review date filter mirrors Pending exactly (created_at-based,
   *  default empty = "ALL"). */
  needsReviewFromRaw: string | undefined
  needsReviewToRaw:   string | undefined
  /** True while the roster-import-returns filter (`?source=roster-import-returns…`) narrows the queue: plain boolean for the RSC boundary. */
  importReturnsActive?: boolean
  sortRaw: string | null
  /** The queue's current serialized filter (the value "select all matching" uses): the export action reads every
   *  movement it matches on demand when the user clicks Download CSV (all matching). */
  exportFilter: SerializedFilter
  /** "Select all N matching" data, built on the server from the page's own parsed filter + exact section counts
   *  (plain data: `recountSelection` is attached here, no function crosses the server→client boundary). */
  selectAllMatching?: { totalMatching: number; filter: SerializedFilter; filterSummary: string }
  /** The guard-name/code search lookup failed: the page sends NO sections (fail closed, never a narrower list) and the
   *  client shows a fixed "Search failed — try again" card above the filters. */
  searchFailed?: boolean
  /** Whether the current user is a super-admin (gates Delete in the Actions menu). */
  isSuperAdmin: boolean
  /** Whether the current user can edit the deployment section (gates Edit button). */
  canEdit: boolean
  /** Whether the current user may act on a Resignation the nightly run filed (canActOnAutoFiledResignation): plain boolean across the RSC boundary. */
  canActOnAutoFiledResignation: boolean
  /** Auth user id — kept for API compatibility; passed through to the unified QuickFileModal via the provider. */
  userId: string
  /** Today's PHT date (YYYY-MM-DD), server-computed via todayPHT() — forwarded
   *  to every SectionDateFilter's "up to today" hint. Never derive from
   *  todayPHT() on the client, or the server HTML and the device clock can
   *  disagree and fail hydration. */
  today: string
}

/** Shown (and returned by onTransition) when the viewer lacks Deployment edit. */
const READ_ONLY_MESSAGE = 'Read-only access for your classification'

export default function GuardMovementClient(props: Props) {
  const { isSuperAdmin, canEdit, canActOnAutoFiledResignation } = props
  const router = useRouter()
  const safeRefresh = useSafeRefresh()
  const pathname = usePathname()
  const params = useSearchParams()
  const { writeParams, hrefWith } = useUrlParams()
  const quickFile = useQuickFile()

  // ── Bulk-select mode toggle ──────────────────────────────────────────────
  const [bulkMode, setBulkMode] = useState(false)

  // ── Deployed drill-down sheet (Queue chips) ──────────────────────────────
  const [deployedDrill, setDeployedDrill] = useState<DrilldownSelection | null>(null)
  const detParam = params.get('det')

  // Auto-open the modal when the page is deep-linked with ?new=<guardId>.
  // The page resolves the guard server-side and passes prefillGuard down.
  // Strips ?new/?type immediately so a refresh or back-nav doesn't reopen.
  useEffect(() => {
    if (props.prefillGuard) {
      // ?new=<guardId> deep link: a Deployment viewer never gets the movement form (adminSubmitMovement refuses it),
      // so they get the read-only message instead of a silent no-op (links from other sections still lead here);
      // the params are still stripped below so a refresh does not retry.
      if (canEdit) {
        quickFile.open({
          kind: 'movement',
          audience: 'admin',
          scope: { mode: 'admin' },
          guard: props.prefillGuard,
          prefillType: props.prefillType,
          prefillInitial: props.prefillInitial,
          detachments: props.detachments,
        })
      } else {
        toast.error(READ_ONLY_MESSAGE)
      }
      // Strip ?new/?type + the borrowed-movement prefill params from the URL
      // without forcing a navigation.
      const url = new URL(window.location.href)
      url.searchParams.delete('new')
      url.searchParams.delete('type')
      url.searchParams.delete('borrowedTo')
      url.searchParams.delete('review') // review-placement mode rides in prefillInitial (captured above), so the URL no longer needs it
      url.searchParams.delete('prefillFrom')
      url.searchParams.delete('prefillTo')
      router.replace(pathname + (url.search ? url.search : ''))
    }
    // Mount-only — subsequent re-renders shouldn't reopen the modal.
    // Safe with empty deps: quickFile.open (memoized in QuickFileProvider),
    // router, and pathname are all stable refs. Stripping the param on OPEN
    // (not on close) is intentional — the modal now lives in the provider, so
    // there is no local close handler to hang the cleanup off of.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // ── URL helpers ──────────────────────────────────────────────────────────
  // Writes go through useUrlParams: useSearchParams lags a pending navigation,
  // so a second control used inside that window would build its URL from
  // pre-change params and silently drop the first change.
  function pushParam(key: string, value: string | null) {
    writeParams((next) => {
      if (value == null || value === '') {
        next.delete(key)
      } else {
        next.set(key, value)
      }
      // Changing a filter resets all pagination positions.
      if (['q', 'type', 'det'].includes(key)) {
        for (const k of Object.values(STATUS_PAGE_PARAM)) next.delete(k)
      }
    }, { push: true })
  }

  function hrefFor(key: string, value: string | number | null): string {
    return hrefWith((next) => {
      if (value == null) {
        next.delete(key)
      } else {
        next.set(key, String(value))
      }
    })
  }

  // ── Sort state + commit ──────────────────────────────────────────────────
  const sort = parseSort(props.sortRaw)
  const onSortCommit = useCallback(
    (key: string | null, dir: 'asc' | 'desc' | null) => {
      writeParams((next) => {
        if (!key || !dir) {
          next.delete('sort')
        } else {
          next.set('sort', `${key}:${dir}`)
        }
      }, { push: true })
    },
    [writeParams],
  )

  // ── Warning body (stable ref; copy lives in the shared module so the ⋯
  //    menu + detail-page widget can't drift from it) ────────────────────────
  const getWarningBody = useCallback(
    (from: string, to: string): string | undefined => movementTransitionWarning(from, to),
    [],
  )

  // ── Transition dispatch (stable ref; the (from, to) → server-action map
  //    lives in transition-dispatch.ts so it's unit-testable — empty deps
  //    are correct, it closes only over module-level imports) ──────────────
  //    Fails closed before any server round-trip when the viewer can't edit:
  //    every affordance that reaches here is already gone when !canEdit, so
  //    this is the backstop for a path that isn't, and it mirrors the server's
  //    own denial message. `canEdit` is a server-computed prop that can't
  //    change without a fresh page render, so the identity stays stable.
  //    A closed-store refusal (nothing written) is taken over here: an admin revert opens StoreClosedRevertDialog, anything
  //    else gets one long toast, and the shell gets the quiet value so no second message appears. Confirm re-dispatches with
  //    `confirmClosedStore` and repaints.
  const storeClosed = useStoreClosedPrompt()
  const { intercept: interceptStoreClosed } = storeClosed
  const onTransition = useCallback(
    async (rowId: string, from: string, to: string, reason?: string): Promise<TransitionResult> => {
      if (!canEdit) return { ok: false, error: READ_ONLY_MESSAGE }
      const r = await dispatchMovementTransition(rowId, from, to, reason)
      // Noting that the server answered, and any refresh an earlier rejected attempt owed, belongs to the CALLER: the optimistic provider
      // (the pill and the shell route through runOptimistic, which notes once and runs the one owed refresh), or, with no provider, the pill's
      // legacy path / the shell's legacy path. Doing it here too ran a second hook instance's probe and a second router.refresh().
      if (r.ok) return r
      // One retry runner for both prompts. The store-closed confirm re-runs with the closed-store flag AND the licence reason this call carried; a LICENCE
      // retry re-runs with the editor's reason AND the closed-store answer this call carried (the first call carried none: a store that closed meanwhile
      // must ask again, not be confirmed). A retry that fails goes back through the prompt, so an answer the editor gave is kept and never asked twice.
      const runRetry = async (confirmRetry: true | undefined, licenceRetryReason?: string, recordOnly?: RecordOnlyAnswer) => {
        // Caught HERE (not by the prompt hook, whose catch only toasts): the same fixed sentence, one breadcrumb and one safe refresh
        // (h34) as every other rejected action; a returned error shows its text and runs any refresh an earlier rejection still owes.
        let again: TransitionResult
        try {
          again = await dispatchMovementTransition(rowId, from, to, reason, confirmRetry, licenceRetryReason, recordOnly)
        } catch (e) {
          if (isNextRedirect(e)) return
          addBreadcrumbLazy('action.rejected', 'guard-movement:store-closed-retry')
          toast.error(actionFailureText(e, maybeDoneText('Restoring the guard', 'restored')), { duration: 5000 })
          if (!isSignedOutRejection(e)) void safeRefresh()
          return
        }
        const owed = noteServerReached()
        if (again.ok) void safeRefresh()
        else {
          if (interceptStoreClosed(
            again,
            () => runRetry(true, licenceRetryReason),
            movementReassigner(rowId, from, to, reason, storeClosed.refresh, { intercept: interceptStoreClosed, reason: licenceRetryReason }),
            (lr) => runRetry(confirmRetry, lr),
            undefined,
            (answer) => runRetry(confirmRetry, licenceRetryReason, answer), // "guard has moved on": cancel the record only
          )) {
            if (owed) void safeRefresh()
            return
          }
          if (again.error) toast.error(again.error, { duration: 5000 })
          if (owed) void safeRefresh()
        }
      }
      const quiet = interceptStoreClosed(
        r,
        () => runRetry(true),
        movementReassigner(rowId, from, to, reason, storeClosed.refresh, { intercept: interceptStoreClosed }), // X2: revert AND move the guard to an open store
        (lr) => runRetry(undefined, lr),
        undefined,
        (answer) => runRetry(undefined, undefined, answer), // "guard has moved on" (#1752): re-dispatch with the server's answer
      )
      return quiet ?? r
    },
    [canEdit, interceptStoreClosed, safeRefresh, storeClosed.refresh],
  )

  // ── onChipClick: per-row quick-file. Mirrors the Out Guards tracker's
  // openModal — clicking a row's movement chip opens the unified modal
  // pre-filled with that guard. The modal sanitizes hidden initial types
  // (request_back_to_duty / awol_unverified) to on_sick_leave itself.
  const onChipClick = useCallback(
    (guard: ModalGuard, initialType: string) => {
      quickFile.open({
        kind: 'movement',
        audience: 'admin',
        scope: { mode: 'admin' },
        guard,
        prefillType: initialType,
        detachments: props.detachments,
      })
    },
    [quickFile, props.detachments],
  )

  // ── onQuickFile: the row menu's "File a different movement" / "File a guard request" (the phone card's way to quick-file now
  // the movement chip is plain text). Same modal call as the Out Guards tracker's openQuickFile; offered only to a viewer who can file.
  const onQuickFile = useCallback(
    (guard: ModalGuard, kind: 'movement' | 'request') => {
      quickFile.open({ kind, audience: 'admin', scope: { mode: 'admin' }, guard, detachments: props.detachments })
    },
    [quickFile, props.detachments],
  )

  // ── Bulk actions config ──────────────────────────────────────────────────
  // Human label for a selected row id, for the result dialog's skipped list
  // (raw movement UUIDs mean nothing to an admin). Selection always comes
  // from rendered rows, so every selected id is present in props.sections.
  const bulkRowLabel = (id: string): string | undefined => {
    for (const s of props.sections) {
      for (const r of s.rows) {
        if (r.id !== id) continue
        if (!r.guard_name) return r.guard_code || undefined
        return r.guard_code ? `${r.guard_name} (${r.guard_code})` : r.guard_name
      }
    }
    return undefined
  }

  // One GM bulk run: resolve on the server (capped), then chunked transitions with per-row outcomes
  // (lib/movements/bulk-runner). ONE safe refresh at the end, and only if something may have changed —
  // partial outcomes (saved-but-unfinished, parked, lost response) count. The result is a plain BulkResult.
  const runBulk = async (
    action: Exclude<GmBulkAction, 'print'>,
    verb: string,
    selection: BulkSelection,
    reason: string | undefined,
    progress: BulkProgress | undefined,
  ) => {
    try {
      const r = await runGmBulk({
        selection, action, reason, progress,
        resolve: resolveGmSelection,
        transition: bulkTransitionMovements,
        labelFor: bulkRowLabel,
      })
      const turnedAway = r.ok ? r.gated ?? (r.signedOut ? SIGNED_OUT_NOTE : undefined) : undefined
      if (r.ok && turnedAway) {
        // A chunk was turned away (signed out or account gate): a re-read (the page GET or the resolver) would leave the page and drop the
        // selection and anything typed, so nothing is refreshed. Nothing touched (no applied rows, no warnings): a plain failure keeps the dialog's text.
        // Earlier chunks touched rows (applied, or parked / follow-up / unknown warnings): the result stays on screen and the note comes as a toast.
        if (!r.touched) return { ok: false as const, error: turnedAway }
        toast.error(turnedAway, { duration: 5000 })
        return r
      }
      if (r.ok && r.rejected) {
        // A chunk call rejected inside the runner (it is caught there and reported as warnings): the server may be unreachable, so the
        // repaint goes through the probe, never a bare refresh that would hard-reload the page and drop the result dialog's
        // "Check these movements" list (the only record of which rows are unknown).
        void safeRefresh()
        return r
      }
      // The server answered. A returned run means the resolver answered, so settle any connection-lost state an earlier lost response left behind:
      // a run that changed something repaints, and so does one that changed nothing when an earlier rejected attempt still owes a refresh (an
      // all-skipped retry revalidates nothing itself). One refresh either way.
      const owed = noteServerReached()
      if ((r.ok && r.touched) || owed) void safeRefresh()
      return r
    } catch (e) {
      // A rejected action (a deploy invalidated its id, the network dropped) — fixed copy, never the raw text
      // (Rule S), one breadcrumb, and one refresh so the page repaints whatever did land.
      addBreadcrumbLazy('action.rejected', `guard-movement:bulk-${action}`)
      if (!isSignedOutRejection(e)) void safeRefresh()
      return { ok: false as const, error: actionFailureText(e, `${verb} failed — check your connection and try again.`) }
    }
  }

  // Undefined for a read-only viewer: bulkTransitionMovements pairs
  // requireSectionEdit('deployment'), so leaving the bar wired would render
  // five buttons that all fail on click. Same shape as the sibling
  // GuardRequestClient (PR #900).
  const bulkActions: BulkActionConfig | undefined = !canEdit ? undefined : {
    enabled: true,
    actions: [
      {
        label: 'Acknowledge',
        tone: 'primary',
        // Acknowledge is the wrong verb for these kinds (derived from the
        // canonical map — see INCOMPATIBLE_KINDS in lib/movements/bulk-eligibility). Disable up-front
        // instead of failing per-row with a cryptic late error. (The funnel +
        // the bulk action's own discipline gate remain as server-side defense.)
        incompatibleKinds: INCOMPATIBLE_KINDS.acknowledge,
        // In select-all mode the kinds of rows on other pages are unknown to the client: the server reports skips.
        filterModeEligibility: 'server',
        disabledReason: 'Back-to-Duty requests are approved (not acknowledged) and Borrowed-guard rows are confirmed from their own row actions. Deselect those rows to enable.',
        progressLabel: 'Acknowledging',
        onBulk: (selection, reason, progress) => runBulk('acknowledge', 'Acknowledge', selection, reason, progress),
      },
      {
        label: 'Approve returns',
        tone: 'primary',
        incompatibleKinds: INCOMPATIBLE_KINDS.approve_rbtd,
        filterModeEligibility: 'server',
        disabledReason: 'Only Request Back to Duty rows can be approved back to duty. Deselect other rows to enable.',
        progressLabel: 'Approving',
        // Each row's current status is re-derived server-side; discipline-case rows are excluded there (with a
        // per-row reason) and reported in the skipped list, per the individual-note audit requirement.
        onBulk: (selection, reason, progress) => runBulk('approve_rbtd', 'Approve', selection, reason, progress),
      },
      {
        label: 'Flag',
        tone: 'warning',
        requiresReason: true,
        filterModeEligibility: 'server',
        progressLabel: 'Flagging',
        onBulk: (selection, reason, progress) => runBulk('flag', 'Flag', selection, reason, progress),
      },
      {
        label: 'Cancel',
        tone: 'warning',
        requiresReason: true,
        filterModeEligibility: 'server',
        progressLabel: 'Cancelling',
        // Each row's eligibility (any cancellable section) comes from the canonical transition map, server-side.
        onBulk: (selection, reason, progress) => runBulk('cancel', 'Cancel', selection, reason, progress),
      },
      {
        label: 'Print Assignment Orders',
        tone: 'neutral',
        incompatibleKinds: INCOMPATIBLE_KINDS.print,
        // Select-all: the kinds of rows on other pages are unknown here; the print-batch route filters to printable
        // kinds server-side and lists the rows it skipped.
        filterModeEligibility: 'server',
        disabledReason: 'Only Assignment Order / Interview / OJT movements have a printable form. Deselect non-AO rows to enable.',
        onBulk: async (selection) => {
          // SYNCHRONOUS on purpose: the window must open inside the click (or the Confirm click), before any await,
          // or the browser's popup blocker refuses it (spec §5.7). ONE window prints every order; the server
          // resolves the rows there (ids mode too — no more one tab per order).
          const u = printBatchUrl(selection)
          if (!u.ok) return { ok: false, error: u.error }
          const w = window.open(u.url, '_blank')
          if (!w) return { ok: false, error: PRINT_WINDOW_BLOCKED }
          return { ok: true }
        },
      },
    ],
    // "Select all N matching": the page supplies the parsed filter + exact total; the recount goes through the
    // same resolver the run uses, so the confirm's count is what the run will read.
    selectAllMatching: props.selectAllMatching
      ? { ...props.selectAllMatching, noun: 'movement', recountSelection: recountGmSelection }
      : undefined,
  }

  // ── Actions column — defined here (client component) so the closure over
  // isSuperAdmin + canEdit is safe (no server→client function-prop boundary).
  // Appended to the base module-level columns so it always renders last.
  // nonHideable:true prevents the user from hiding this column via ColumnControls —
  // hiding it would remove the only per-row action entry point from the table.
  const rowActions = buildGuardMovementRowActions({ canEdit, isSuperAdmin, canActOnAutoFiledResignation })
  const actionsColumn: ColumnDef<GuardMovementRow> = {
    id: 'actions',
    label: 'Action',
    width: '9.7%',
    thClassName: 'text-right',
    nonHideable: true,
    render: (r: GuardMovementRow, _i: number, ctx?: MobileFieldsContext<GuardMovementRow>) => (
      <div onClick={(e) => e.stopPropagation()}>{rowActions(r, ctx, 'table')}</div>
    ),
  }

  // Editable Remarks — defined here so the closure over canEdit is safe (the
  // static config's remarks column is read-only / fail-closed by design).
  // Spreads the static 'remarks' column and overrides only `render`, so
  // label/width/sortable/className stay derived from the static config —
  // an edit there propagates here automatically instead of drifting.
  const baseColumns = canEdit
    ? guardMovementColumns.map((c) =>
        c.id === 'remarks'
          ? {
              ...c,
              render: (r: GuardMovementRow) =>
                r.id ? <RemarksCell rowId={r.id} initial={r.reviewer_notes} fitColumn /> : <span className="text-xs text-gray-400">—</span>,
            }
          : c,
      )
    : guardMovementColumns

  const columnsWithActions = [...baseColumns, actionsColumn]

  // ── Shell config ────────────────────────────────────────────────────────
  const config: QueuePageConfig<GuardMovementRow> = {
    title: 'Guard Movement · Queue',
    // The second sentence describes the chip's quick-file trigger, which only
    // exists when the viewer can edit — drop it rather than advertise it.
    subtitle: canEdit
      ? 'Approve guards coming back to duty and check reports waiting for review.'
      : 'Movement reports. Your classification has read-only access to Deployment.',
    // Fits the 1,036 px content box at 1,366 px with the sidebar open, select column included (#2609 PR 3b-2a, §8.11): the column
    // percentages sum to 97% (the select column is the other 32 px; the per-column minimums are in guard-movement-config.tsx), like Out Guards / Records; below 1,036 px it scrolls sideways
    // and the first 3 columns (#, Movement, Guard) stay frozen.
    tableMinWidth: '1036px',
    // Shared fixed column geometry so the per-status section tables (Needs
    // review / Deployed / …) line their columns up identically — every column
    // carries a percentage `width`.
    fixedTableLayout: true,
    freezeColumns: 3,
    columnControls: true,
    savedViews: true,
    mobileViewToggle: true,
    desktopCardView: true,
    storageKey: 'guard-movement',
    // Remember the Queue tab's rows-per-page choice across visits (localStorage,
    // `queue-per-page:guard-movement`) — parked as OOS in PR #698, now shipped.
    rememberPageSize: true,
    statusTaxonomy: MOVEMENT_STATUS_TAXONOMY,
    // Required by the config type; the type-aware narrowing happens per-row by movementManualTargets.
    allowedTransitions: MOVEMENT_ALLOWED_TRANSITIONS as unknown as AllowedTransitions,
    transitionsRequiringReason: MOVEMENT_TRANSITIONS_REQUIRING_REASON,
    transitionsWithOptionalReason: MOVEMENT_TRANSITIONS_WITH_OPTIONAL_REASON,
    columns: columnsWithActions,
    mobileFields: buildGuardMovementMobileFields({ today: props.today, canEdit, isSuperAdmin, canActOnAutoFiledResignation }),
    // Swipe + keyboard are transition entry points too — both off for a
    // read-only viewer so there is no way to fire a write the server refuses.
    // (The '?' overlay would otherwise advertise a/f/c shortcuts that can't
    // work.)
    swipeActions: canEdit ? (row: GuardMovementRow) => movementSwipeActions(row, canActOnAutoFiledResignation) : undefined,
    // A return the import filed, or an auto-filed Resignation the viewer may not act on, takes no swipe / keyboard / pill transition.
    rowLocked: (row: GuardMovementRow) => isSystemFiledImportReturn(row) || (isAutoFiledResignation(row) && !canActOnAutoFiledResignation),
    filterConfig: guardMovementFilterConfig,
    preSectionsSlot: <QueueCountTiles tiles={props.tiles} />,
    bulkActions,
    keyboardShortcuts: canEdit,
    // Keyboard 'a' / row primary action target. Row-aware (the shell resolves
    // it per focused row); the mapping is the pure movementPrimaryActionTarget
    // in transition-dispatch.ts (unit-tested there). (The shell defaults to
    // 'approved' for GR, which passes a plain string.)
    primaryActionTarget: movementPrimaryActionTarget,
    getWarningBody,
    onTransition,
    optimistic: {
      applyStatus: (row, to) => ({ ...row, review_status: to as GuardMovementRow['review_status'] }),
      // A back-to-duty request that is flagged / pending / sent to review stays in the RBTD group, not in "Other".
      sectionFor: (row, to) =>
        row.movement_type === 'request_back_to_duty' && ['pending', 'needs_review', 'flagged'].includes(to) ? `rbtd_${to}` : to,
    },
    // Render the Acknowledged-only date range filter inline with the
    // Acknowledged section header. Other sections get nothing.
    // An RBTD section shows the SAME date filter (same URL keys) as the status it holds.
    renderSectionHeaderRight: (sectionId) => {
      const taxonomyId = gmSectionStatus(sectionId as GmSectionId)
      // Each section has its own date filter with its own URL params so
      // they don't conflict. Pending + Flagged default to "ALL" (no
      // filter); Acknowledged defaults to today.
      if (taxonomyId === 'pending') {
        return (
          <SectionDateFilter
            label="Filed"
            fromKey="pending_from"
            toKey="pending_to"
            from={props.pendingFromRaw ?? ''}
            to={props.pendingToRaw ?? ''}
            defaultFrom=""
            defaultTo=""
            today={props.today}
          />
        )
      }
      if (taxonomyId === 'needs_review') {
        return (
          <SectionDateFilter
            label="Filed"
            fromKey="needs_review_from"
            toKey="needs_review_to"
            from={props.needsReviewFromRaw ?? ''}
            to={props.needsReviewToRaw ?? ''}
            defaultFrom=""
            defaultTo=""
            today={props.today}
          />
        )
      }
      if (taxonomyId === 'flagged') {
        return (
          <SectionDateFilter
            label="Flagged"
            fromKey="flagged_from"
            toKey="flagged_to"
            from={props.flaggedFromRaw ?? ''}
            to={props.flaggedToRaw ?? ''}
            defaultFrom=""
            defaultTo=""
            today={props.today}
          />
        )
      }
      if (taxonomyId === 'acknowledged') {
        return (
          <SectionDateFilter
            label="Reviewed"
            fromKey="from"
            toKey="to"
            from={props.ackFromRaw ?? ''}
            to={props.ackToRaw ?? ''}
            defaultFrom={props.ackFrom}
            defaultTo={props.ackTo}
            today={props.today}
          />
        )
      }
      if (taxonomyId === 'approved_back_to_duty') {
        return (
          <SectionDateFilter
            label="Reviewed"
            fromKey="approved_back_to_duty_from"
            toKey="approved_back_to_duty_to"
            from={props.abtdFromRaw ?? ''}
            to={props.abtdToRaw ?? ''}
            defaultFrom={props.abtdFrom}
            defaultTo={props.abtdTo}
            today={props.today}
          />
        )
      }
      if (taxonomyId === 'back_to_duty') {
        return (
          <SectionDateFilter
            label="Reviewed"
            fromKey="back_to_duty_from"
            toKey="back_to_duty_to"
            from={props.btdFromRaw ?? ''}
            to={props.btdToRaw ?? ''}
            defaultFrom={props.btdFrom}
            defaultTo={props.btdTo}
            today={props.today}
          />
        )
      }
      if (taxonomyId === 'deployed') {
        return (
          <div className="flex w-full flex-col items-stretch gap-2 md:flex-row md:items-center md:justify-end md:gap-4">
            <DeploymentStatsPanel stats={props.deployedStats} reportHref={props.deployedReportHref} onSelect={setDeployedDrill} />
            <SectionDateFilter
              label="Effective"
              fromKey="deployed_from"
              toKey="deployed_to"
              from={props.deployedFromRaw ?? ''}
              to={props.deployedToRaw ?? ''}
              defaultFrom={props.deployedFrom}
              defaultTo={props.deployedTo}
              today={props.today}
            />
          </div>
        )
      }
      return null
    },
    // Inline expansion — clicking a row toggles the same body the slide-out
    // Sheet shows (lazy typed-details fetch, action links). The Sheet's
    // separate "View →" trigger stays as a faster slide-out option.
    // ONE Details region for the table row and the card (the same one the other tabs open, plus the full body: screening answers, files).
    expandedContent: (row) => <QueueRowDetails row={toLegacyRow(row)} canEdit={canEdit} canActOnAutoFiledResignation={canActOnAutoFiledResignation} today={props.today} extra={<QueueDetailsExtras r={row} />} />,
  }

  // The Pending approval list says "No one is waiting for return approval" only when all three waiting lists are empty
  // (and none failed to load) in a view nothing narrows; a date range on any of the six section range keys or the
  // import-returns filter can empty them while guards still wait, so then it reads "No pending return requests".
  const waitingIds: string[] = [...GM_RBTD_SECTION_IDS]
  const rangeNarrowed = [
    props.pendingFromRaw, props.pendingToRaw, props.needsReviewFromRaw, props.needsReviewToRaw, props.flaggedFromRaw, props.flaggedToRaw,
  ].some(Boolean)
  const nobodyWaiting = !rangeNarrowed && !props.importReturnsActive && props.sections
    .filter((s) => waitingIds.includes(s.taxonomy.id))
    .every((s) => s.totalRows === 0 && !s.loadFailed)
  const sectionsWithHrefs = props.sections.map((s) => {
    const pageKey = STATUS_PAGE_PARAM[s.taxonomy.id as GmSectionId]
    return {
      ...s,
      taxonomy: s.taxonomy.id === 'rbtd_pending' && nobodyWaiting
        ? { ...s.taxonomy, emptyTitle: 'No one is waiting for return approval' }
        : s.taxonomy,
      prevHref: s.page > 1 ? hrefFor(pageKey, s.page - 1) : null,
      nextHref: s.page * s.perPage < s.totalRows ? hrefFor(pageKey, s.page + 1) : null,
    }
  })

  // "Other reports to review": a pending / needs-review / flagged section of any other type shows only when it has rows
  // or its OWN date range is set (that filter lives in the section header, so hiding the section would trap the
  // filter) or its read failed (a failed read is never an all-clear). When all three are hidden, one placeholder line replaces them.
  const OTHER_RAW_RANGE: Record<string, [string | undefined, string | undefined]> = {
    pending: [props.pendingFromRaw, props.pendingToRaw],
    needs_review: [props.needsReviewFromRaw, props.needsReviewToRaw],
    flagged: [props.flaggedFromRaw, props.flaggedToRaw],
  }
  const isOtherSection = (id: string) => id in OTHER_RAW_RANGE
  const keepOther = (s: (typeof sectionsWithHrefs)[number]) =>
    s.totalRows > 0 || s.loadFailed === true || OTHER_RAW_RANGE[s.taxonomy.id].some((v) => v !== undefined)
  const sectionsForShell = (() => {
    if (props.searchFailed || sectionsWithHrefs.length === 0) return sectionsWithHrefs
    const kept = sectionsWithHrefs.filter((s) => !isOtherSection(s.taxonomy.id) || keepOther(s))
    if (kept.some((s) => isOtherSection(s.taxonomy.id))) return kept
    const at = kept.findIndex((s) => s.taxonomy.groupLabel === 'Done')
    const placeholder = {
      taxonomy: {
        id: 'other_none', status: 'pending', label: 'Other reports', tone: 'pending' as const,
        groupLabel: 'Other reports to review', selectable: false,
        // The import-returns filter hides other reports without them being absent: no all-clear tick there.
        emptyTitle: props.importReturnsActive ? 'No other reports in this view' : 'Nothing else is waiting for review ✓',
      },
      rows: [] as GuardMovementRow[], totalRows: 0, page: 1, perPage: props.perPage, prevHref: null, nextHref: null,
    }
    return at < 0 ? [...kept, placeholder] : [...kept.slice(0, at), placeholder, ...kept.slice(at)]
  })()

  // The provider makes THIS component the owner of the store-closed prompt for every MovementRowActions in the queue: an optimistic
  // action pulls its row out of the section (unmounting it) before the refusal arrives, so a prompt owned by the row would be lost.
  return (
    <StoreClosedPromptProvider value={storeClosed}>
      <QueueNewItemsBanner />


      {/* Page-level action row — "+ New Movement" + bulk-select toggle + CSV export.
          Always visible above the shell so the primary action is one click
          away regardless of which section / tab is in view.

          Both write buttons are hidden for a read-only viewer; the CSV export
          stays (it is a read). Note this differs from the sibling Guard
          Request queue, where "+ New Request" is deliberately left live —
          submitGuardRequest is requireSupervisorOrAdmin-gated, so hiding it
          would be a UI-only deny. Here the server really does refuse:
          adminSubmitMovement and createAOLikeMovement both pair
          requireSectionEdit('deployment'). */}
      <div className="flex items-center justify-end gap-2 mb-1">
        {canEdit && (
          <button
            type="button"
            onClick={() => {
              // Open the unified modal with no prefilled guard — user picks
              // the guard inside the modal via the guard picker.
              quickFile.open({
                kind: 'movement',
                audience: 'admin',
                scope: { mode: 'admin' },
                prefillType: props.prefillType,
                detachments: props.detachments,
              })
            }}
            className={cn(TAP_MD, 'text-xs px-3 py-1.5 rounded font-medium bg-blue-600 text-white hover:bg-blue-700')}
          >
            + New Movement
          </button>
        )}
        {canEdit && (
          <button
            type="button"
            onClick={() => {
              // The existing quick-file, opened on the back-to-duty request type.
              quickFile.open({
                kind: 'movement',
                audience: 'admin',
                scope: { mode: 'admin' },
                prefillType: 'request_back_to_duty',
                detachments: props.detachments,
              })
            }}
            className={cn(TAP_MD, 'text-xs px-3 py-1.5 rounded font-medium border border-blue-600 text-blue-700 bg-white hover:bg-blue-50')}
          >
            Log a back-to-duty request
          </button>
        )}
        {/* Bulk-select entry point — hidden when the viewer can't edit, since
            the BulkActionBar it reveals has no actions to offer them. */}
        {canEdit && (
          <BulkSelectToggle
            bulkMode={bulkMode}
            onBulkModeChange={setBulkMode}
            variant="compact"
          />
        )}
        <ListExportMenu
          label="Guard Movement"
          csv={{
            filename: `${exportFilename}-${todayPHT()}.csv`,
            columns: exportColumns,
            fetchRows: () => exportGuardMovementRows(props.exportFilter),
            itemLabel: 'Download CSV (all matching)',
            truncatedNote: 'First 5,000 rows — more movements match; narrow the filter to get the rest.',
          }}
        />
      </div>

      {props.searchFailed && (
        <div
          role="alert"
          data-testid="gm-search-failed"
          className="mb-3 flex flex-wrap items-center justify-between gap-2 rounded-md border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-800"
        >
          <span>Search failed — try again</span>
          <button
            type="button"
            onClick={() => { void safeRefresh() }}
            className={cn(TAP_MD, 'rounded border border-red-300 bg-white px-3 py-1 text-xs font-medium text-red-800 hover:bg-red-100')}
          >
            Retry
          </button>
        </div>
      )}

      <QueuePageShell
        config={config}
        sections={sectionsForShell}
        getRowId={(r) => r.id}
        getRowKind={(r) => r.movement_type}
        clearFiltersHref="?"
        searchValue={props.initialQ}
        activePillId={props.initialType}
        detachmentId={props.initialDetachment}
        onSearchCommit={(v) => pushParam('q', v)}
        onPillCommit={(v) => pushParam('type', v)}
        onDetachmentCommit={(v) => pushParam('det', v)}
        onPerPageCommit={(n) => pushParam('per_page', String(n))}
        // Omitted when read-only: the mobile / desktop cards fall back to the
        // static StatusPill instead of the interactive select, and the
        // movement chip renders bare instead of as a quick-file trigger.
        onChipClick={canEdit ? onChipClick : undefined}
        onQuickFile={canEdit ? onQuickFile : undefined}
        canEdit={canEdit}
        canActOnAutoFiledResignation={canActOnAutoFiledResignation}
        bulkMode={canEdit && bulkMode}
        sort={sort}
        onSortCommit={onSortCommit}
      />

      {storeClosed.dialog}

      <BackToTop />

      <DeploymentDrilldownSheet
        selection={deployedDrill}
        onClose={() => setDeployedDrill(null)}
        from={props.deployedRpcFrom}
        to={props.deployedRpcTo}
        det={detParam ?? null}
      />
    </StoreClosedPromptProvider>
  )
}

// Per-section date filter. Each section (Pending / Flagged / Acknowledged)
// renders its own instance with distinct URL param keys so they don't
// trample each other.
//
// Submitting performs a CLIENT-SIDE navigation (router.push) wrapped in a
// transition so we can show an inline "Applying…" spinner while the server
// re-fetches that section's rows. A native GET-form submit does a full
// document reload, which gives the user no in-app loading feedback — the page
// just freezes until the swap, so it looks like nothing happened. We keep
// `method="get"` + the hidden inputs so the form still degrades to a plain GET
// navigation if JS is unavailable. The URL we push is byte-identical to the
// old native submit (every non-empty preserved param + this section's
// from/to, even when blank), so page.tsx — which reads the dates
// server-side — behaves exactly as before.
function SectionDateFilter({
  label,
  fromKey,
  toKey,
  from,
  to,
  defaultFrom,
  defaultTo,
  /** Helper text shown when "to" is blank — "today" for ack, "now" for
   *  the other sections. Purely cosmetic. */
  upperHint = 'today',
  today,
}: {
  label: string
  fromKey: string
  toKey: string
  from: string
  to: string
  defaultFrom: string
  defaultTo: string
  upperHint?: string
  // Server-computed (todayPHT()) — never derive from todayPHT() here, or the
  // server HTML and the device clock can disagree and fail hydration.
  today: string
}) {
  const router = useRouter()
  const pathname = usePathname()
  const searchParams = useSearchParams()
  // isPending stays true for the whole server round-trip the navigation
  // triggers, so it doubles as our "data is loading" flag for this section.
  const [isPending, startTransition] = useTransition()

  // Preserve every OTHER param so this form's submit doesn't surprise-reset
  // sort / pagination / the OTHER sections' date filters.
  const preserve = [
    'q', 'det', 'type', 'sort', 'per_page',
    'rbtd_pending_page', 'rbtd_needs_review_page', 'rbtd_flagged_page',
    'pending_page', 'needs_review_page', 'acknowledged_page', 'flagged_page', 'cancelled_page', 'withdrawn_page',
    'approved_back_to_duty_page', 'back_to_duty_page', 'deployed_page',
    'from', 'to', 'pending_from', 'pending_to', 'flagged_from', 'flagged_to',
    'needs_review_from', 'needs_review_to',
    'approved_back_to_duty_from', 'approved_back_to_duty_to',
    'back_to_duty_from', 'back_to_duty_to',
    'deployed_from', 'deployed_to',
    // [X2] the "returns a roster import filed" filter must survive a section-date Apply (run_day names the run on its chip).
    'source', 'created_from', 'created_to', 'run_day',
  ] as const

  // Use the raw URL value when present; otherwise the server-computed
  // default (which may be empty = "no filter").
  const fromVal = from !== '' ? from : (defaultFrom ?? '')
  const toVal = to !== '' ? to : (defaultTo ?? '')

  const todayIso = today

  function handleSubmit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault()
    // Serialize exactly what a native GET submit would send: the hidden
    // preserved params (rendered only when non-empty) plus this section's two
    // date inputs (always present, possibly blank). Mirrors the old behavior
    // 1:1 so the server-side filter is unchanged.
    const fd = new FormData(e.currentTarget)
    const params = new URLSearchParams()
    for (const [k, v] of fd.entries()) {
      params.set(k, typeof v === 'string' ? v : '')
    }
    const qs = params.toString()
    startTransition(() => {
      // scroll:false keeps the user at the section they're filtering instead
      // of jumping to the top the way a full reload would.
      router.push(qs ? `${pathname}?${qs}` : pathname, { scroll: false })
    })
  }

  return (
    <form
      method="get"
      onSubmit={handleSubmit}
      aria-busy={isPending}
      className="flex w-full flex-wrap items-center gap-x-2 gap-y-1 text-xs md:w-auto md:flex-nowrap md:justify-end"
    >
      {preserve.map((k) => {
        if (k === fromKey || k === toKey) return null
        const v = searchParams.get(k)
        return v ? <input key={k} type="hidden" name={k} value={v} /> : null
      })}
      <span className="shrink-0 text-gray-500" aria-hidden="true">{label}</span>
      {/* Dates + Apply are one unit so Apply always sits snug to the right of
         the inputs. On mobile the unit fills the row and the inputs shrink to
         share the width; on desktop they take their natural width. */}
      <div className="flex min-w-0 flex-1 items-center gap-1.5 md:flex-none">
        <input
          type="date"
          name={fromKey}
          aria-label={`${label} start date`}
          defaultValue={fromVal}
          disabled={isPending}
          title={fromVal ? undefined : `Lower bound — leave blank for "all time"`}
          className={cn(TAP_MD, 'min-w-0 flex-1 rounded border border-gray-300 bg-white px-2 py-1 text-base md:text-xs transition-opacity disabled:opacity-50 md:w-auto md:flex-none')}
        />
        <span className="shrink-0 text-gray-400" aria-hidden="true">→</span>
        <input
          type="date"
          name={toKey}
          aria-label={`${label} end date`}
          defaultValue={toVal}
          disabled={isPending}
          title={toVal ? undefined : `Upper bound — leave blank for "up to ${upperHint}" (${todayIso})`}
          className={cn(TAP_MD, 'min-w-0 flex-1 rounded border border-gray-300 bg-white px-2 py-1 text-base md:text-xs transition-opacity disabled:opacity-50 md:w-auto md:flex-none')}
        />
        <button
          type="submit"
          disabled={isPending}
          aria-label={isPending ? `Applying ${label.toLowerCase()} date filter` : undefined}
          className={cn(TAP_MD, 'ml-0.5 inline-flex shrink-0 items-center justify-center gap-1.5 rounded bg-green-600 px-2.5 py-1 font-medium text-white transition-colors hover:bg-green-700 disabled:cursor-wait disabled:bg-green-600/80')}
        >
          {isPending ? (
            <>
              <span
                aria-hidden="true"
                className="inline-block h-3 w-3 animate-spin rounded-full border-2 border-white/40 border-t-white"
              />
              Applying…
            </>
          ) : (
            'Apply'
          )}
        </button>
      </div>
    </form>
  )
}
