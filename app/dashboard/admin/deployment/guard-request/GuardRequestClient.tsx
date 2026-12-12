'use client'

// app/dashboard/admin/deployment/guard-request/GuardRequestClient.tsx
//
// Thin client wrapper around QueuePageShell for the Guard Request admin queue.
// Owns URL-param wiring (pushParam / hrefFor) and the onTransition dispatch,
// so page.tsx can remain a pure server component.

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useUrlParams } from '@/lib/use-url-params'
import BulkSelectToggle from '@/components/admin/queue-page/BulkSelectToggle'
import QueuePageShell from '@/components/admin/queue-page/QueuePageShell'
import GuardRequestExpandedPanel from './GuardRequestExpandedPanel'
import GuardRequestRowActions from './GuardRequestRowActions'
import QuickFileNewButton from '@/components/quick-file/QuickFileNewButton'
import StatusInlineSelect from '@/components/admin/queue-page/StatusInlineSelect'
import FlagWithReasonDialog from '@/components/admin/queue-page/FlagWithReasonDialog'
import type { StatusTone } from '@/components/admin/queue-page/tokens'
import { useQueueOptimistic } from '@/components/admin/queue-page/QueueOptimisticContext'
import {
  REQUEST_STATUS_TAXONOMY,
  REQUEST_ALLOWED_TRANSITIONS,
  REQUEST_TRANSITIONS_REQUIRING_REASON,
  REQUEST_TRANSITIONS_WITH_OPTIONAL_REASON,
  guardRequestColumns,
  guardRequestMobileFields,
  guardRequestFilterConfig,
  type GuardRequestQueueRow,
} from './guard-request-config'
import { bulkSelectionIds, type BulkResult, type BulkSelection } from '@/components/admin/queue-page/bulk-selection'
import { parseSort } from '@/lib/queue-page/sort'
import type { AllowedTransitions, BulkActionConfig, MetricCardSpec, QueuePageConfig, StatusTaxonomyEntry, TransitionResult } from '@/components/admin/queue-page/types'
import { approveRequest, flagRequest, unflagRequest, bulkTransitionRequests } from './actions'
import { cancelRequest, unapproveRequest } from '@/lib/guard-requests/actions'
import { runRevertReassign } from '@/lib/guard-requests/revert-reassign-announce'
import { SNAPSHOT_MISSING_MESSAGE, type ApprovalSnapshot } from '@/lib/guard-requests/approval-snapshot'
import { toast } from 'sonner'
import { noteServerReached, useSafeRefresh } from '@/lib/ui/safe-refresh'
import { isSignedOutRejection } from '@/lib/auth/signed-out'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'
import { actionFailureText, maybeDoneText } from '@/lib/ui/failure-text'
import { isNextRedirect } from '@/lib/offline/queue-handlers'
import {
  announceFollowUp,
  announceConfirmedRestore,
  useStoreClosedPrompt,
} from '@/components/movements/StoreClosedRevertDialog'
import { ListExportMenu } from '@/components/dashboard/ListExportMenu'
import { exportColumns, exportFilename } from './export-columns'
import { requestSwipeActions } from './request-swipe-actions'
import { BackToTop } from '@/components/ui/BackToTop'
import { exportGuardRequestRows } from './export-actions'
import { todayPHT } from '@/lib/datetime/pht'

// Shared dialog-state shape used by GuardRequestClient and RequestStatusPill.
type DialogState = {
  target: StatusTone
  optional: boolean
  warningBody?: string
  commit: (reason?: string) => Promise<void>
}

// ── Provider-aware inline status pill ──────────────────────────────────────
// Extracted from renderStatus so the hook call (useQueueOptimistic) can live
// at component top-level (React rules of hooks). When the optimistic provider
// is mounted above (always the case inside QueuePageShell), transitions are
// routed through runOptimistic; the legacy await→refresh path is the fallback
// for any standalone render that lacks the provider.
function RequestStatusPill({
  row,
  onTransition,
  getWarningBody,
  setDialog,
}: {
  row: GuardRequestQueueRow
  onTransition: (rowId: string, from: string, to: string, reason?: string) => Promise<TransitionResult>
  getWarningBody: (from: string, to: string) => string | undefined
  setDialog: (d: DialogState) => void
}) {
  const safeRefresh = useSafeRefresh()
  const optimistic = useQueueOptimistic()
  const current = row.status as StatusTone
  const allowedTargets = (REQUEST_ALLOWED_TRANSITIONS[row.status] ?? []) as readonly StatusTone[]
  return (
    <StatusInlineSelect
      rowId={row.id}
      current={current}
      allowedTargets={allowedTargets as StatusTone[]}
      requiresReason={REQUEST_TRANSITIONS_REQUIRING_REASON as Set<StatusTone>}
      optionalReason={REQUEST_TRANSITIONS_WITH_OPTIONAL_REASON as Set<StatusTone>}
      onTransition={async (rowId, fromS, toS, reason) => {
        if (optimistic) {
          return optimistic.runOptimistic({ rowId, to: toS }, () => onTransition(rowId, fromS, toS, reason))
        }
        // No provider: this pill owns the repaint. The action returned, so the server answered: settle a connection-lost toast / armed retry an
        // earlier rejected attempt left; an ok result repaints, a returned error (shown by onError) refreshes only if one is still owed.
        const r = await onTransition(rowId, fromS, toS, reason)
        const owed = noteServerReached()
        if (r.ok || owed) void safeRefresh()
        return r
      }}
      onError={optimistic ? undefined : (msg) => toast.error(msg, { duration: 5000 })}
      onOpenReasonDialog={(target, optional, commit) => {
        const warning = getWarningBody(current, target)
        setDialog({ target, optional, warningBody: warning, commit })
      }}
    />
  )
}

// ── ⋯ menu wrapper that reads the optimistic hook inside the shell tree ──
// GuardRequestRowActions' dispatch prop is (rowId, from, to) => void.
// This wrapper injects the optimistic API so the runner call happens inside
// the provider tree (where useQueueOptimistic() is non-null).
function GuardRequestRowActionsWithOptimism({
  row,
  dispatch,
  canEdit,
}: {
  row: GuardRequestQueueRow
  dispatch: (rowId: string, from: string, to: string, optimistic: ReturnType<typeof useQueueOptimistic>) => void
  canEdit: boolean
}) {
  const optimistic = useQueueOptimistic()
  return (
    <GuardRequestRowActions
      row={row}
      canEdit={canEdit}
      dispatch={(rowId, from, to) => dispatch(rowId, from, to, optimistic)}
    />
  )
}

// Matches the suffix-form URL params the existing GR page uses. Do NOT import
// from pagination.ts — that file is being deleted in Task 4.6.
const STATUS_PAGE_PARAM: Record<GuardRequestQueueRow['status'], string> = {
  pending:   'pending_page',
  flagged:   'flagged_page',
  approved:  'approved_page',
  cancelled: 'cancelled_page',
}

type SectionPayload = {
  taxonomy: StatusTaxonomyEntry
  rows: GuardRequestQueueRow[]
  totalRows: number
  page: number
  perPage: number
}

type Props = {
  sections: SectionPayload[]
  metrics: MetricCardSpec[]
  initialQ: string
  initialType: string | null
  initialDetachment: string | null
  perPage: number
  /** Filter params for the on-demand CSV export server action (fetched on click). */
  exportParams: Record<string, string | undefined>
  sortRaw: string | null
  /** Whether the viewer can edit the deployment section (classification axis).
   *  Computed once in page.tsx via canEditSection — never re-derived here.
   *  Optional + defaulted false so a missing prop fails closed. */
  canEdit?: boolean
}

export default function GuardRequestClient(props: Props) {
  const canEdit = props.canEdit ?? false
  const safeRefresh = useSafeRefresh()
  const { writeParams, hrefWith } = useUrlParams()

  // Mutate a single URL param and push. Resetting filter params (q/type/det)
  // also clears all per-status page numbers so the user starts at page 1.
  // Via useUrlParams so a change made while an earlier one is still in flight
  // builds on it instead of overwriting it.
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

  // Column sort (server-applied via `?sort=key:dir`). Changing sort resets to
  // page 1 across every status section.
  const sort = parseSort(props.sortRaw)
  const onSortCommit = useCallback((key: string | null, dir: 'asc' | 'desc' | null) => {
    writeParams((next) => {
      if (!key || !dir) next.delete('sort')
      else next.set('sort', `${key}:${dir}`)
      for (const k of Object.values(STATUS_PAGE_PARAM)) next.delete(k)
    }, { push: true })
  }, [writeParams])

  // Build a pagination href that preserves every other URL param and only
  // updates the targeted param key.
  function hrefFor(key: string, value: string | number | null): string {
    return hrefWith((next) => {
      if (value == null) {
        next.delete(key)
      } else {
        next.set(key, String(value))
      }
    })
  }

  // Stable ref: body has no closures over props or state — empty deps are correct.
  const getWarningBody = useCallback(
    (from: string, to: string): string | undefined => {
      if (from === 'approved' && to === 'cancelled') {
        return "This will undo the approval; the guard goes back on duty, or keeps a status or store set after this request (a still-approved day-off or vacation that covers today, a newer transfer, or a later Movements-page entry). If the start date has passed, the materialized movement row will be deleted."
      }
      if (from === 'approved' && to === 'pending') {
        return "This will undo your approval and put the request back in the queue for review. If the cron has materialized the movement, it'll be deleted and the guard goes back on duty, or keeps a status or store set after this request (a still-approved day-off or vacation that covers today, a newer transfer, or a later Movements-page entry). Use this if you approved by mistake."
      }
      return undefined
    },
    [],
  )

  // Stable ref: closes only over module-level imports (approveRequest,
  // flagRequest, cancelRequest) plus `canEdit`, which is a server-computed
  // prop that cannot change without a fresh page render — so the identity is
  // stable in practice. Wrapping here prevents the shell's useCallback
  // (onFlag etc.) from seeing a new dep every render and re-attaching the
  // global keydown listener.
  //
  // Transition dispatch: maps shell's generic (rowId, from, to, reason) call
  // to the real typed server actions. Actions return SubmitResult<{id}> which
  // is a superset of TransitionResult — the extra `data` field is discarded
  // by wrapping into the exact shape the shell expects.
  //
  // Transfer rows: approveRequest returns an error for transfers without a
  // destination detachment. The shell will surface this naturally. Detail-
  // page flow with the detachment picker is the correct path for transfers.
  // Cancel / undo-approval of a materialized request can put the guard back on a store that has since closed: the server
  // refuses first (nothing changed). An admin gets StoreClosedRevertDialog, anything else one long toast; the shell gets the
  // quiet value so no second message shows. Confirm re-runs the same call with `confirmClosedStore` and repaints.
  const storeClosed = useStoreClosedPrompt()
  const { intercept: interceptStoreClosed } = storeClosed
  // Approve sends the RAW dates / reason the admin saw (each row's approval_snapshot), so the server refuses an approval of values that
  // changed since. Looked up by id; held in a ref so onTransition keeps its stable identity across the server refreshes that replace rows.
  const approvalSnapshots = useMemo(() => {
    const m = new Map<string, ApprovalSnapshot>()
    for (const s of props.sections) for (const r of s.rows) m.set(r.id, r.approval_snapshot)
    return m
  }, [props.sections])
  const approvalSnapshotsRef = useRef(approvalSnapshots)
  useEffect(() => { approvalSnapshotsRef.current = approvalSnapshots }, [approvalSnapshots])
  const onTransition = useCallback(
    async (rowId: string, from: string, to: string, reason?: string): Promise<TransitionResult> => {
      // One re-run for both prompts. The store-closed confirm sends the closed-store flag AND the licence reason this call carried; a LICENCE retry sends
      // the editor's reason AND the closed-store answer this call carried (the first call carried none: a store that closed meanwhile must ask again, not be
      // confirmed). A re-run that fails goes back through the prompt, so an answer the editor gave is kept and never asked twice.
      const reassignWith = (licenceReason?: string, movementId?: string, restoreDetId?: string) => (detachmentId: string) =>
        runRevertReassign(
          { request_id: rowId, kind: to === 'cancelled' ? 'cancel' : 'unapprove', reason: reason ?? null, detachmentId, ...(licenceReason ? { licenceOverrideReason: licenceReason } : {}), ...(movementId ? { expectedMovementId: movementId } : {}), ...(restoreDetId ? { expectedRestoreDetachmentId: restoreDetId } : {}) },
          storeClosed.refresh, interceptStoreClosed,
        )
      // `movementId` / `restoreDetId` are the movement and restore store the FIRST refusal named (the ones this dialog was built from), carried through every retry (R4-B1, R1-B3).
      const rerun = async (confirm: true | undefined, licenceReason?: string, movementId?: string, restoreDetId?: string) => {
        // A REJECTED re-run is caught by the prompt hook (fixed text, breadcrumb, one safe refresh), so only returned results are settled here:
        // the server answered, so an ok repaints and a returned error shows its text and runs any refresh an earlier rejection still owes.
        const again = to === 'cancelled'
          ? await cancelRequest({ request_id: rowId, reason: reason ?? null, confirmClosedStore: confirm, licenceOverrideReason: licenceReason, expectedMovementId: movementId, expectedRestoreDetachmentId: restoreDetId })
          : await unapproveRequest({ request_id: rowId, reason: reason ?? null, confirmClosedStore: confirm, licenceOverrideReason: licenceReason, expectedMovementId: movementId, expectedRestoreDetachmentId: restoreDetId })
        const owed = noteServerReached()
        if (again.ok) {
          announceConfirmedRestore(again, to === 'cancelled' ? 'Request cancelled.' : 'Request unapproved (back to pending).')
          void safeRefresh()
        } else {
          if (interceptStoreClosed(again, () => rerun(true, licenceReason, movementId, restoreDetId), reassignWith(licenceReason, movementId, restoreDetId), (lr) => rerun(confirm, lr, movementId, restoreDetId))) {
            if (owed) void safeRefresh()
            return
          }
          if (again.error) toast.error(again.error, { duration: 5000 })
          if (owed) void safeRefresh()
        }
      }
      const confirmRestore = (movementId?: string, restoreDetId?: string) => () => rerun(true, undefined, movementId, restoreDetId)
      const licenceRetry = (movementId?: string, restoreDetId?: string) => (lr: string) => rerun(undefined, lr, movementId, restoreDetId)
      // Fail closed before any server round-trip. Every affordance that can
      // reach here is already hidden when !canEdit; this is the backstop for
      // any path that isn't (and mirrors the server's own denial message).
      if (!canEdit) return { ok: false, error: 'Read-only access for your classification' }
      if (to === 'approved') {
        const expected = approvalSnapshotsRef.current.get(rowId)
        if (!expected) return { ok: false, error: SNAPSHOT_MISSING_MESSAGE }
        const r = await approveRequest({ request_id: rowId, expected })
        return r.ok ? { ok: true } : { ok: false, error: r.error }
      }
      if (to === 'flagged') {
        const r = await flagRequest({ request_id: rowId, reason: reason ?? '' })
        return r.ok ? { ok: true } : { ok: false, error: r.error }
      }
      if (to === 'cancelled') {
        const r = await cancelRequest({ request_id: rowId, reason: reason ?? null })
        if (r.ok) { announceFollowUp(r.followUp); return { ok: true } }
        return interceptStoreClosed(r, confirmRestore(r.movementId, r.restoreDetachmentId), reassignWith(undefined, r.movementId, r.restoreDetachmentId), licenceRetry(r.movementId, r.restoreDetachmentId)) ?? { ok: false, error: r.error }
      }
      // flagged → pending = admin "un-flag". Returns the request to pending
      // without requiring the filing supervisor to resubmit.
      if (from === 'flagged' && to === 'pending') {
        const r = await unflagRequest({ request_id: rowId, reason: reason ?? null })
        return r.ok ? { ok: true } : { ok: false, error: r.error }
      }
      // approved → pending = admin "undo my approval". Reverts the
      // materialized movement (if any) the same way cancel does.
      if (from === 'approved' && to === 'pending') {
        const r = await unapproveRequest({ request_id: rowId, reason: reason ?? null })
        if (!r.ok) return interceptStoreClosed(r, confirmRestore(r.movementId, r.restoreDetachmentId), reassignWith(undefined, r.movementId, r.restoreDetachmentId), licenceRetry(r.movementId, r.restoreDetachmentId)) ?? { ok: false, error: r.error }
        announceFollowUp(r.followUp)
        // Surface a soft note when the cron hadn't materialized yet — no
        // rollback was needed, but admins may wonder where the "deleted
        // movement" went.
        if (!r.data.rolledBack) {
          toast.success("Approval undone. The cron hadn't materialized the movement yet, so nothing needed to be rolled back.", { duration: 6000 })
        }
        return { ok: true }
      }
      return { ok: false, error: `Unsupported transition ${from} → ${to}` }
    },
    [canEdit, interceptStoreClosed, safeRefresh, storeClosed.refresh],
  )

  // ── Reason dialog (for the inline-select path) ───────────────────────────
  // Mirrors the GuardMovementClient pattern: the shell owns its own
  // FlagWithReasonDialog for the keyboard-shortcut path; we own a second
  // instance here for clicks that originate from the per-row StatusInlineSelect.
  // Only one can be open at a time in practice.
  const [dialog, setDialog] = useState<DialogState | null>(null)

  // ── requestTransition: shared dispatch for card ⋯ menu ──────────────────
  // Mirrors renderStatus's inline-select dispatch exactly: opens the reason
  // dialog for targets that need one, fires onTransition directly for the rest.
  // GuardRequestRowActions calls this via its `dispatch` prop — the menu
  // NEVER writes guard_requests directly (invariant #12).
  // Accepts the optimistic API injected by GuardRequestRowActionsWithOptimism
  // so the runner call happens inside the shell tree (where the provider is live).
  const requestTransition = useCallback(
    (rowId: string, from: string, to: string, optimistic: ReturnType<typeof useQueueOptimistic>) => {
      const target = to as StatusTone
      const needsReason = REQUEST_TRANSITIONS_REQUIRING_REASON.has(to)
      const optionalReason = REQUEST_TRANSITIONS_WITH_OPTIONAL_REASON.has(to)
      const fire = (reason?: string) => {
        if (optimistic) return optimistic.runOptimistic({ rowId, to }, () => onTransition(rowId, from, to, reason))
        return (async () => {
          const r = await onTransition(rowId, from, to, reason)
          // The action returned: the server answered. An ok result repaints; a returned error toasts and refreshes only if an earlier rejected attempt owed one.
          const owed = noteServerReached()
          if (r.ok) void safeRefresh()
          else {
            toast.error(r.error ?? 'Status change failed', { duration: 5000 })
            if (owed) void safeRefresh()
          }
          return r
        })()
      }
      if (needsReason || optionalReason) {
        const warning = getWarningBody(from, to)
        setDialog({
          target,
          optional: optionalReason && !needsReason,
          warningBody: warning,
          commit: async (reason) => { void fire(reason) },
        })
        return
      }
      void fire()
    },
    [onTransition, safeRefresh, getWarningBody, setDialog],
  )

  // ── Bulk-select mode toggle ──────────────────────────────────────────────
  // The GR queue configures `bulkActions` (Approve selected, etc.) but, unlike
  // the sibling queues (Guard Movement / Detachments / Employees), never wired
  // the entry control — so bulk mode was unreachable and the configured actions
  // were dead. Mirror the GuardMovementClient pattern: a "Select" toggle that
  // flips bulkMode (renders row checkboxes + the BulkActionBar).
  const [bulkMode, setBulkMode] = useState(false)

  // ── renderStatus: per-row interactive status pill ────────────────────────
  // Delegates to RequestStatusPill (module-scope component) so the
  // useQueueOptimistic hook call sits at a stable component top-level.
  // When the optimistic provider is mounted (always the case inside
  // QueuePageShell), transitions route through the runner; the legacy
  // await→refresh path is the fallback for any standalone render.
  const renderStatus = useCallback(
    (row: GuardRequestQueueRow) => (
      <RequestStatusPill row={row} onTransition={onTransition} getWarningBody={getWarningBody} setDialog={setDialog} />
    ),
    [onTransition, getWarningBody, setDialog],
  )

  // ── Bulk actions config ──────────────────────────────────────────────────
  // Mirrors the GM queue's bulk pattern. Approve excludes 'transfer' rows
  // because they need an admin-assigned destination detachment (not a
  // bulk-decidable input) — the shell's incompatibleKinds disables the
  // Approve button when any transfer is selected.
  //
  // Undefined for a read-only viewer: bulkTransitionRequests is gated on
  // requireSectionEdit('deployment'), so leaving the bar wired would render
  // four buttons that all fail on click. Same shape as the Accessibility tabs
  // (OverdueTabClient / TravelTabClient).
  // A bulk call that REJECTS (network drop, a deploy invalidated the action id) may have landed in part: fixed sentence (never the exception
  // text, Rule S), one breadcrumb and one safe refresh (h34), returned as a plain failure so the bar shows only this sentence (its own catch,
  // 'Bulk action failed', is for a handler that throws). A NEXT_REDIRECT is navigating away: quiet.
  const guardBulk = (name: string, verb: string, done: string, run: (selection: BulkSelection, reason?: string) => Promise<BulkResult>) =>
    async (selection: BulkSelection, reason?: string): Promise<BulkResult> => {
      try {
        return await run(selection, reason)
      } catch (e) {
        if (isNextRedirect(e)) return { ok: false, error: '' }
        addBreadcrumbLazy('action.rejected', `guard-request:bulk-${name}`)
        if (!isSignedOutRejection(e)) void safeRefresh()
        return { ok: false, error: actionFailureText(e, maybeDoneText(verb, done)) }
      }
    }

  const bulkActions: BulkActionConfig | undefined = !canEdit ? undefined : {
    enabled: true,
    actions: [
      {
        label: 'Approve',
        tone: 'primary',
        incompatibleKinds: ['transfer'],
        disabledReason: 'Transfer requests need an admin-assigned destination detachment. Deselect transfer rows to enable bulk approve.',
        onBulk: guardBulk('approve', 'Bulk approve', 'approved', async (selection) => {
          const ids = bulkSelectionIds(selection) ?? []
          // Each selected row's raw snapshot; an id with none (not on this page any more) fails its own row on the server.
          const expected: Record<string, ApprovalSnapshot> = {}
          for (const id of ids) { const snap = approvalSnapshots.get(id); if (snap) expected[id] = snap }
          const r = await bulkTransitionRequests({ ids, toStatus: 'approved', expected })
          const owed = noteServerReached() // the action returned: the server answered
          if (!r.ok) {
            if (owed) void safeRefresh()
            return { ok: false, error: r.error }
          }
          const failed = r.results.filter((x) => !x.ok)
          if (failed.length > 0) {
            // A partly successful run still changed rows, so repaint those (as settleAllStreamsBulk does); all failed and nothing owed: no refresh.
            if (failed.length < ids.length || owed) void safeRefresh()
            return { ok: false, error: `${failed.length} of ${ids.length} failed: ${failed[0].error}` }
          }
          void safeRefresh()
          return { ok: true }
        }),
      },
      {
        label: 'Flag',
        tone: 'warning',
        requiresReason: true,
        onBulk: guardBulk('flag', 'Bulk flag', 'flagged', async (selection, reason) => {
          const ids = bulkSelectionIds(selection) ?? []
          const r = await bulkTransitionRequests({ ids, toStatus: 'flagged', reason })
          const owed = noteServerReached() // the action returned: the server answered
          if (!r.ok) {
            if (owed) void safeRefresh()
            return { ok: false, error: r.error }
          }
          const failed = r.results.filter((x) => !x.ok)
          if (failed.length > 0) {
            // A partly successful run still changed rows, so repaint those (as settleAllStreamsBulk does); all failed and nothing owed: no refresh.
            if (failed.length < ids.length || owed) void safeRefresh()
            return { ok: false, error: `${failed.length} of ${ids.length} failed: ${failed[0].error}` }
          }
          void safeRefresh()
          return { ok: true }
        }),
      },
      {
        label: 'Cancel',
        tone: 'warning',
        requiresReason: true,
        onBulk: guardBulk('cancel', 'Bulk cancel', 'cancelled', async (selection, reason) => {
          const ids = bulkSelectionIds(selection) ?? []
          const r = await bulkTransitionRequests({ ids, toStatus: 'cancelled', reason })
          const owed = noteServerReached() // the action returned: the server answered
          if (!r.ok) {
            if (owed) void safeRefresh()
            return { ok: false, error: r.error }
          }
          const failed = r.results.filter((x) => !x.ok)
          if (failed.length > 0) {
            // A partly successful run still changed rows, so repaint those (as settleAllStreamsBulk does); all failed and nothing owed: no refresh.
            if (failed.length < ids.length || owed) void safeRefresh()
            return { ok: false, error: `${failed.length} of ${ids.length} failed: ${failed[0].error}` }
          }
          void safeRefresh()
          return { ok: true }
        }),
      },
      {
        // Bulk counterpart of the inline pill / row-dropdown un-flag. Reason
        // is optional (mirrors unflagRequest itself) — no `requiresReason`,
        // so the shell runs it directly with no reason prompt, same as
        // Approve. Un-flag itself only ever succeeds on rows currently
        // 'flagged'; a mixed selection surfaces accurate per-row errors via
        // bulkTransitionRequests' results array (no UI-side status filter
        // needed — same pattern Approve relies on for 'pending').
        label: 'Un-flag',
        tone: 'neutral',
        onBulk: guardBulk('unflag', 'Bulk un-flag', 'un-flagged', async (selection) => {
          const ids = bulkSelectionIds(selection) ?? []
          const r = await bulkTransitionRequests({ ids, toStatus: 'pending' })
          const owed = noteServerReached() // the action returned: the server answered
          if (!r.ok) {
            if (owed) void safeRefresh()
            return { ok: false, error: r.error }
          }
          const failed = r.results.filter((x) => !x.ok)
          if (failed.length > 0) {
            // A partly successful run still changed rows, so repaint those (as settleAllStreamsBulk does); all failed and nothing owed: no refresh.
            if (failed.length < ids.length || owed) void safeRefresh()
            return { ok: false, error: `${failed.length} of ${ids.length} failed: ${failed[0].error}` }
          }
          void safeRefresh()
          return { ok: true }
        }),
      },
    ],
  }

  const config: QueuePageConfig<GuardRequestQueueRow> = {
    title: 'Guard Requests',
    headerAction: (
      <div className="flex items-center gap-2">
        <QuickFileNewButton kind="request" audience="admin" label="New Request" lockKind={!canEdit} />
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
          label="Guard Requests"
          csv={{
            filename: `${exportFilename}-${todayPHT()}.csv`,
            columns: exportColumns,
            fetchRows: () => exportGuardRequestRows(props.exportParams),
          }}
        />
      </div>
    ),
    // Min-width so the table scrolls horizontally on narrow viewports; the
    // first 3 columns (#, Type, Guard) are frozen so they stay visible.
    tableMinWidth: '1460px',
    // Shared fixed column geometry so the per-status section tables (Pending /
    // Flagged / Approved / Cancelled) line their columns up identically — each
    // column carries a `width` except Reason, which flexes to absorb the slack.
    fixedTableLayout: true,
    freezeColumns: 3,
    columnControls: true,
    savedViews: true,
    mobileViewToggle: true,
    desktopCardView: true,
    storageKey: 'guard-request',
    statusTaxonomy: REQUEST_STATUS_TAXONOMY,
    allowedTransitions: REQUEST_ALLOWED_TRANSITIONS as unknown as AllowedTransitions,
    transitionsRequiringReason: REQUEST_TRANSITIONS_REQUIRING_REASON,
    transitionsWithOptionalReason: REQUEST_TRANSITIONS_WITH_OPTIONAL_REASON,
    columns: guardRequestColumns,
    mobileFields: guardRequestMobileFields,
    // Swipe + keyboard are transition entry points too — both off for a
    // read-only viewer so there is no way to fire a write that would be
    // refused server-side. (The '?' overlay would otherwise advertise
    // a/f/c shortcuts that can't work.)
    swipeActions: canEdit ? requestSwipeActions : undefined,
    filterConfig: guardRequestFilterConfig,
    metricConfig: { metrics: props.metrics },
    bulkActions,
    keyboardShortcuts: canEdit,
    getWarningBody,
    onTransition,
    optimistic: { applyStatus: (row, to) => ({ ...row, status: to as GuardRequestQueueRow['status'] }) },
    // Inline expansion — clicking a row toggles a metadata + actions panel.
    // The existing "View →" Link in the type column still navigates to the
    // detail page (deeper view); inline expansion serves the quicker glance.
    expandedContent: (row) => <GuardRequestExpandedPanel row={row} canEdit={canEdit} />,
  }

  // Wire the card ⋯ menu onto the config's mobileFields so desktop card view
  // renders the Actions button on every row. The spread preserves all other
  // mobileFields (title, subtitle, metadata, etc.) from guard-request-config.
  // The menu stays wired when !canEdit — it drops its transition group but
  // keeps View / Copy details, which are read affordances.
  config.mobileFields = {
    ...config.mobileFields,
    actions: (r: GuardRequestQueueRow) => (
      <GuardRequestRowActionsWithOptimism row={r} dispatch={requestTransition} canEdit={canEdit} />
    ),
  }

  // Enrich each section with prev/next pagination hrefs. The href builder
  // only touches the one status's page param, preserving everything else.
  const sectionsForShell = props.sections.map((s) => {
    const pageKey = STATUS_PAGE_PARAM[s.taxonomy.id as GuardRequestQueueRow['status']]
    return {
      ...s,
      prevHref: s.page > 1
        ? hrefFor(pageKey, s.page - 1)
        : null,
      nextHref: s.page * s.perPage < s.totalRows
        ? hrefFor(pageKey, s.page + 1)
        : null,
    }
  })

  return (
    <>
      <QueuePageShell
        config={config}
        sections={sectionsForShell}
        getRowId={(r) => r.id}
        getRowKind={(r) => r.request_type}
        clearFiltersHref="?"
        searchValue={props.initialQ}
        activePillId={props.initialType}
        detachmentId={props.initialDetachment}
        onSearchCommit={(v) => pushParam('q', v)}
        onPillCommit={(v) => pushParam('type', v)}
        onDetachmentCommit={(v) => pushParam('det', v)}
        onPerPageCommit={(n) => pushParam('per_page', String(n))}
        // Omitted when read-only: the status column + mobile card fall back to
        // the static StatusPill instead of the interactive select.
        renderStatus={canEdit ? renderStatus : undefined}
        bulkMode={canEdit && bulkMode}
        sort={sort}
        onSortCommit={onSortCommit}
      />
      <FlagWithReasonDialog
        open={!!dialog}
        target={dialog?.target ?? null}
        optional={dialog?.optional ?? false}
        warningBody={dialog?.warningBody}
        onCancel={() => setDialog(null)}
        onConfirm={(reason) => {
          const commit = dialog?.commit
          setDialog(null)
          void commit?.(reason)
        }}
      />

      {storeClosed.dialog}

      <BackToTop />
    </>
  )
}
