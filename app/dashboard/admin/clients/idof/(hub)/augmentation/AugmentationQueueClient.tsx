'use client'

// app/dashboard/admin/clients/idof/(hub)/augmentation/AugmentationQueueClient.tsx
//
// Thin client wrapper around QueuePageShell for the Augmentation Reports
// admin queue (PR5b Task 5b-11). Owns URL-param wiring (pushParam / hrefFor)
// and the onTransition/bulkActions dispatch, so page.tsx can remain a pure
// server component. Mirrors app/dashboard/admin/deployment/guard-request/GuardRequestClient.tsx.

import { useCallback, useState } from 'react'
import { useUrlParams } from '@/lib/use-url-params'
import BulkSelectToggle from '@/components/admin/queue-page/BulkSelectToggle'
import QueuePageShell from '@/components/admin/queue-page/QueuePageShell'
import AugmentationExpandedPanel from './AugmentationExpandedPanel'
import StatusInlineSelect from '@/components/admin/queue-page/StatusInlineSelect'
import FlagWithReasonDialog from '@/components/admin/queue-page/FlagWithReasonDialog'
import type { StatusTone } from '@/components/admin/queue-page/tokens'
import { useQueueOptimistic } from '@/components/admin/queue-page/QueueOptimisticContext'
import {
  AUGMENTATION_STATUS_TAXONOMY,
  AUGMENTATION_ALLOWED_TRANSITIONS,
  TRANSITIONS_REQUIRING_REASON,
  TRANSITIONS_WITH_OPTIONAL_REASON,
  augmentationColumns,
  augmentationMobileFields,
  augmentationFilterConfig,
  type AugmentationQueueRow,
} from './augmentation-queue-config'
import { bulkSelectionIds, type BulkResult, type BulkSelection } from '@/components/admin/queue-page/bulk-selection'
import type { AllowedTransitions, BulkActionConfig, QueuePageConfig, StatusTaxonomyEntry, TransitionResult } from '@/components/admin/queue-page/types'
import { approveAugmentation, rejectAugmentation, unapproveAugmentation, bulkApproveAugmentation } from './augmentation-actions'
import { toast } from 'sonner'
import { noteServerReached, useSafeRefresh } from '@/lib/ui/safe-refresh'
import { isSignedOutRejection } from '@/lib/auth/signed-out'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'
import { actionFailureText, maybeDoneText } from '@/lib/ui/failure-text'
import { isNextRedirect } from '@/lib/offline/queue-handlers'
import { BackToTop } from '@/components/ui/BackToTop'
import { TAP_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'

// Shared dialog-state shape used by AugmentationQueueClient's inline-select
// reason prompt (the keyboard-shortcut path has its own dialog inside the shell).
type DialogState = {
  target: StatusTone
  optional: boolean
  commit: (reason?: string) => Promise<void>
}

// ── Provider-aware inline status pill ──────────────────────────────────────
// Extracted so the useQueueOptimistic hook call lives at a stable
// component top-level (React rules of hooks) — mirrors GuardRequestClient's
// RequestStatusPill.
function AugmentationStatusPill({
  row,
  onTransition,
  setDialog,
}: {
  row: AugmentationQueueRow
  onTransition: (rowId: string, from: string, to: string, reason?: string) => Promise<TransitionResult>
  setDialog: (d: DialogState) => void
}) {
  const safeRefresh = useSafeRefresh()
  const optimistic = useQueueOptimistic()
  const current = row.state as StatusTone
  const allowedTargets = (AUGMENTATION_ALLOWED_TRANSITIONS[row.state] ?? []) as readonly StatusTone[]
  return (
    <StatusInlineSelect
      rowId={row.id}
      current={current}
      allowedTargets={allowedTargets as StatusTone[]}
      requiresReason={TRANSITIONS_REQUIRING_REASON as Set<StatusTone>}
      optionalReason={TRANSITIONS_WITH_OPTIONAL_REASON as Set<StatusTone>}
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
        setDialog({ target, optional, commit })
      }}
    />
  )
}

// Section URL params — one per taxonomy id.
const STATE_PAGE_PARAM: Record<AugmentationQueueRow['state'], string> = {
  pending: 'pending_page',
  awaiting_closeout: 'awaiting_closeout_page',
  active: 'active_page',
  completed: 'completed_page',
  rejected: 'rejected_page',
}

type SectionPayload = {
  taxonomy: StatusTaxonomyEntry
  rows: AugmentationQueueRow[]
  totalRows: number
  page: number
  perPage: number
}

type Props = {
  sections: SectionPayload[]
  /** canEditSection(access, 'reports-admin') — mirrors the bulk action's server gate. */
  canEdit: boolean
  initialKind: string | null
  initialDetachment: string | null
  initialFrom: string | null
  initialTo: string | null
  perPage: number
}

// Simple global date-range filter — "Filed on / between" against report_date.
// Built here (not in the server-safe config module) because it's interactive.
function AugmentationDateFilter({
  from,
  to,
  onFromCommit,
  onToCommit,
}: {
  from: string | null
  to: string | null
  onFromCommit: (v: string | null) => void
  onToCommit: (v: string | null) => void
}) {
  return (
    <div className="flex items-center gap-1.5 text-xs">
      <label className="text-gray-500" htmlFor="augmentation-date-from">From</label>
      <input
        id="augmentation-date-from"
        type="date"
        defaultValue={from ?? ''}
        onChange={(e) => onFromCommit(e.currentTarget.value || null)}
        className={cn(TAP_MD, 'h-10 rounded border border-gray-300 px-2 text-base md:text-sm')}
      />
      <label className="text-gray-500" htmlFor="augmentation-date-to">To</label>
      <input
        id="augmentation-date-to"
        type="date"
        defaultValue={to ?? ''}
        onChange={(e) => onToCommit(e.currentTarget.value || null)}
        className={cn(TAP_MD, 'h-10 rounded border border-gray-300 px-2 text-base md:text-sm')}
      />
    </div>
  )
}

export default function AugmentationQueueClient(props: Props) {
  const safeRefresh = useSafeRefresh()
  const { writeParams, hrefWith } = useUrlParams()

  // Via useUrlParams so two controls used inside one round-trip don't clobber
  // each other — useSearchParams lags until the pending navigation lands.
  function pushParam(key: string, value: string | null) {
    writeParams((next) => {
      if (value == null || value === '') {
        next.delete(key)
      } else {
        next.set(key, value)
      }
      // Changing a filter resets all per-status pagination positions.
      if (['kind', 'det', 'from', 'to'].includes(key)) {
        for (const k of Object.values(STATE_PAGE_PARAM)) next.delete(k)
      }
    }, { push: true })
  }

  function hrefFor(key: string, value: string | number | null): string {
    return hrefWith((next) => {
      if (value == null) next.delete(key)
      else next.set(key, String(value))
    })
  }

  // Transition dispatch: maps the shell's generic (rowId, from, to, reason)
  // call to the real typed server actions.
  const onTransition = useCallback(
    async (rowId: string, from: string, to: string, reason?: string): Promise<TransitionResult> => {
      if (to === 'active') {
        const r = await approveAugmentation(rowId)
        return 'error' in r ? { ok: false, error: r.error } : { ok: true }
      }
      if (to === 'rejected' && from === 'pending') {
        const r = await rejectAugmentation(rowId, reason ?? '')
        return 'error' in r ? { ok: false, error: r.error } : { ok: true }
      }
      if (to === 'rejected' && from !== 'pending') {
        const r = await unapproveAugmentation(rowId, reason ?? '')
        return 'error' in r ? { ok: false, error: r.error } : { ok: true }
      }
      return { ok: false, error: `Unsupported transition ${from} → ${to}` }
    },
    [],
  )

  const [dialog, setDialog] = useState<DialogState | null>(null)
  const [bulkMode, setBulkMode] = useState(false)

  const renderStatus = useCallback(
    (row: AugmentationQueueRow) => <AugmentationStatusPill row={row} onTransition={onTransition} setDialog={setDialog} />,
    [onTransition],
  )

  // ── Bulk actions — Approve only, pending rows. All kinds (augmentation /
  // temporary_reduction) are equally bulk-approvable, so incompatibleKinds
  // stays empty. Non-pending rows in a mixed selection surface as per-id
  // failures from bulkApproveAugmentation's results array — the server RPC
  // guard rejects any report that isn't 'pending'.
  // A bulk call that REJECTS (network drop, a deploy invalidated the action id) may have landed in part: fixed sentence (never the exception
  // text, Rule S), one breadcrumb and one safe refresh (h34), returned as a plain failure so the bar shows only this sentence (its own catch,
  // 'Bulk action failed', is for a handler that throws). A NEXT_REDIRECT is navigating away: quiet.
  const guardBulk = (name: string, verb: string, done: string, run: (selection: BulkSelection, reason?: string) => Promise<BulkResult>) =>
    async (selection: BulkSelection, reason?: string): Promise<BulkResult> => {
      try {
        return await run(selection, reason)
      } catch (e) {
        if (isNextRedirect(e)) return { ok: false, error: '' }
        addBreadcrumbLazy('action.rejected', `augmentation:bulk-${name}`)
        if (!isSignedOutRejection(e)) void safeRefresh()
        return { ok: false, error: actionFailureText(e, maybeDoneText(verb, done)) }
      }
    }

  const bulkActions: BulkActionConfig | undefined = props.canEdit ? {
    enabled: true,
    actions: [
      {
        label: 'Approve',
        tone: 'primary',
        incompatibleKinds: [],
        onBulk: guardBulk('approve', 'Bulk approve', 'approved', async (selection) => {
          const ids = bulkSelectionIds(selection) ?? []
          const { results } = await bulkApproveAugmentation({ ids })
          // The action returned: the server answered. A fully-ok run repaints; a partly failed one repaints too when at least one row succeeded
          // (as settleAllStreamsBulk does) or an earlier rejected call left a refresh owed; all failed and nothing owed: no refresh.
          const owed = noteServerReached()
          const failed = results.filter((x) => !x.ok)
          if (failed.length > 0) {
            if (failed.length < ids.length || owed) void safeRefresh()
            return { ok: false, error: `${failed.length} of ${ids.length} failed: ${failed[0].error}` }
          }
          void safeRefresh()
          return { ok: true }
        }),
      },
    ],
  } : undefined

  const filterConfig = {
    ...augmentationFilterConfig,
    extraSlots: (
      <AugmentationDateFilter
        from={props.initialFrom}
        to={props.initialTo}
        onFromCommit={(v) => pushParam('from', v)}
        onToCommit={(v) => pushParam('to', v)}
      />
    ),
  }

  const config: QueuePageConfig<AugmentationQueueRow> = {
    title: 'Augmentation',
    subtitle: 'Supervisor-filed augmentation / temporary-reduction reports awaiting review, active, or ready for closeout.',
    columnControls: true,
    savedViews: true,
    mobileViewToggle: true,
    desktopCardView: true,
    storageKey: 'augmentation',
    statusTaxonomy: AUGMENTATION_STATUS_TAXONOMY,
    allowedTransitions: AUGMENTATION_ALLOWED_TRANSITIONS as unknown as AllowedTransitions,
    transitionsRequiringReason: TRANSITIONS_REQUIRING_REASON,
    transitionsWithOptionalReason: TRANSITIONS_WITH_OPTIONAL_REASON,
    columns: augmentationColumns,
    mobileFields: augmentationMobileFields,
    filterConfig,
    bulkActions,
    keyboardShortcuts: true,
    onTransition,
    optimistic: { applyStatus: (row, to) => ({ ...row, state: to as AugmentationQueueRow['state'] }) },
    // Bulk-select entry point — only for admins who can edit the section: the
    // bar it reveals only offers Approve, which the server denies to a
    // view-only admin. Without it (and `bulkMode` on the shell) the bulk
    // actions above are unreachable.
    headerAction: props.canEdit ? (
      <BulkSelectToggle
        bulkMode={bulkMode}
        onBulkModeChange={setBulkMode}
      />
    ) : undefined,
    expandedContent: (row) => <AugmentationExpandedPanel row={row} />,
  }

  const sectionsForShell = props.sections.map((s) => {
    const pageKey = STATE_PAGE_PARAM[s.taxonomy.id as AugmentationQueueRow['state']]
    return {
      ...s,
      prevHref: s.page > 1 ? hrefFor(pageKey, s.page - 1) : null,
      nextHref: s.page * s.perPage < s.totalRows ? hrefFor(pageKey, s.page + 1) : null,
    }
  })

  return (
    <>
      <QueuePageShell
        config={config}
        sections={sectionsForShell}
        getRowId={(r) => r.id}
        getRowKind={(r) => r.report_kind}
        clearFiltersHref="?"
        searchValue=""
        activePillId={props.initialKind}
        detachmentId={props.initialDetachment}
        onSearchCommit={() => {}}
        onPillCommit={(v) => pushParam('kind', v)}
        onDetachmentCommit={(v) => pushParam('det', v)}
        onPerPageCommit={(n) => pushParam('per_page', String(n))}
        renderStatus={renderStatus}
        bulkMode={props.canEdit && bulkMode}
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
