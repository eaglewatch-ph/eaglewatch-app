'use client'

// app/dashboard/admin/clients/idof/(hub)/post-proposals/ProposalQueueClient.tsx
//
// Thin client wrapper around QueuePageShell for the cross-site Post
// Proposals review queue (PR1 Task 9). Owns URL-param wiring (pushParam) and
// the onTransition/bulkActions dispatch, so page.tsx can remain a pure
// server component. Mirrors
// app/dashboard/admin/clients/idof/(hub)/augmentation/AugmentationQueueClient.tsx.
//
// RSC boundary: `sections` (plain row data) is the only thing page.tsx hands
// this file — every render function / server-action call below is built
// entirely inside this 'use client' module, never passed in from the server.

import { useCallback, useMemo, useState } from 'react'
import { toast } from 'sonner'
import { noteServerReached, useSafeRefresh } from '@/lib/ui/safe-refresh'
import { useUrlParams } from '@/lib/use-url-params'
import BulkSelectToggle from '@/components/admin/queue-page/BulkSelectToggle'
import QueuePageShell from '@/components/admin/queue-page/QueuePageShell'
import ProposalExpandedPanel from './ProposalExpandedPanel'
import { bulkSelectionIds } from '@/components/admin/queue-page/bulk-selection'
import type { AllowedTransitions, BulkActionConfig, QueuePageConfig, TransitionResult } from '@/components/admin/queue-page/types'
import {
  PROPOSAL_STATUS_TAXONOMY,
  PROPOSAL_ALLOWED_TRANSITIONS,
  TRANSITIONS_REQUIRING_REASON,
  TRANSITIONS_WITH_OPTIONAL_REASON,
  proposalColumns,
  proposalMobileFields,
  proposalFilterConfig,
  type ProposalQueueRow,
} from './proposal-queue-config'
import { approveProposal, rejectProposal, bulkApproveProposals } from '@/lib/post-proposals/actions'
import { DAR_NOT_TURNED_ON_TEXT } from '@/lib/post-proposals/dar-posts'
import { BackToTop } from '@/components/ui/BackToTop'

type SectionPayload = {
  taxonomy: (typeof PROPOSAL_STATUS_TAXONOMY)[number]
  rows: ProposalQueueRow[]
  totalRows: number
  page: number
  perPage: number
}

type Props = {
  sections: SectionPayload[]
  initialGate: string | null
  initialDetachment: string | null
  /** canEditSection(access, 'clients') — mirrors the bulk action's server gate. */
  canEdit: boolean
}

export default function ProposalQueueClient(props: Props) {
  const safeRefresh = useSafeRefresh()
  const { writeParams, hrefWith } = useUrlParams()
  const [bulkMode, setBulkMode] = useState(false)

  function pushParam(key: string, value: string | null) {
    writeParams((next) => {
      if (value == null || value === '') next.delete(key)
      else next.set(key, value)
    }, { push: true })
  }

  const rowsById = useMemo(() => {
    const map = new Map<string, ProposalQueueRow>()
    for (const section of props.sections) {
      for (const row of section.rows) map.set(row.id, row)
    }
    return map
  }, [props.sections])

  // Only reachable via the shell's keyboard-shortcut path (there is no
  // interactive status pill in the columns — the real Approve/Reject UI is
  // ReviewPanel, mounted inside ProposalExpandedPanel). The shell itself
  // calls router.refresh() on a successful transition, so this callback
  // must not also refresh.
  const onTransition = useCallback(
    async (rowId: string, from: string, to: string, reason?: string): Promise<TransitionResult> => {
      const row = rowsById.get(rowId)
      if (to === 'approved') {
        // Never turns DAR on: the queue cannot show what that does to payroll hours.
        const res = await approveProposal(rowId, { enableDar: false, expectedUpdatedAt: row?.updatedAt ?? '' })
        if (!res.ok) return { ok: false, error: res.error }
        if (row && !row.darOn) toast.success(`Proposal approved. ${DAR_NOT_TURNED_ON_TEXT}`, { duration: 10_000 })
        return { ok: true }
      }
      if (to === 'rejected') {
        const res = await rejectProposal(rowId, reason ?? '')
        return res.ok ? { ok: true } : { ok: false, error: res.error }
      }
      return { ok: false, error: `Unsupported transition ${from} → ${to}` }
    },
    [rowsById],
  )

  // Bulk Approve, restricted to rows whose gateKey === 'ready' — anything
  // else selected in the (only-selectable) 'submitted' section is reported
  // as skipped rather than attempted. bulkApproveProposals re-evaluates the
  // gate server-side and skips anything not approvable on its own too, so
  // this client-side split is a UX convenience, not the enforcement.
  const bulkActions: BulkActionConfig | undefined = props.canEdit ? {
    enabled: true,
    actions: [
      {
        label: 'Approve',
        tone: 'primary',
        onBulk: async (selection) => {
          const ids = bulkSelectionIds(selection) ?? []
          const readyIds = ids.filter((id) => rowsById.get(id)?.gateKey === 'ready')
          const notReady = ids
            .filter((id) => rowsById.get(id)?.gateKey !== 'ready')
            .map((id) => ({
              id,
              reason: rowsById.get(id)?.gateKey === 'empty'
                ? 'Not ready — no post changes. Reject it with a note instead.'
                : rowsById.get(id)?.gateKey === 'needs-posts'
                  ? 'Not ready — the site would have no active post while DAR is on. Open the request to see what to change.'
                  : 'Not ready — blocked or needs an IDOF link before approval.',
              label: rowsById.get(id)?.detachmentName ?? undefined,
            }))

          if (readyIds.length === 0) {
            return { ok: true, applied: 0, skipped: notReady }
          }

          const res = await bulkApproveProposals(readyIds.map((id) => ({ id, expectedUpdatedAt: rowsById.get(id)?.updatedAt ?? '' })))
          // The server answered. Every approved proposal revalidated this page (approveProposal), so no second refresh after an approval;
          // a batch that approved nothing (every row skipped) revalidated nothing, so it always refreshes; a returned error refreshes only when an earlier rejected call left the recovery refresh owed.
          const refreshOwed = noteServerReached()
          if (!res.ok) {
            if (refreshOwed) await safeRefresh()
            return { ok: false, error: res.error }
          }

          const applied = res.data.results.filter((r) => r.ok).length
          const darStillOff = res.data.results
            .filter((r) => r.ok && rowsById.get(r.id)?.darOn === false)
            .map((r) => rowsById.get(r.id)?.detachmentName)
            .filter(Boolean)
          if (darStillOff.length) toast.success(DAR_NOT_TURNED_ON_TEXT, { description: darStillOff.join(', '), duration: 10_000 })
          const serverSkipped = res.data.results
            .filter((r) => !r.ok)
            .map((r) => ({ id: r.id, reason: r.error ?? 'Could not approve.', label: rowsById.get(r.id)?.detachmentName ?? undefined }))

          if (applied === 0) await safeRefresh()
          return { ok: true, applied, skipped: [...notReady, ...serverSkipped] }
        },
      },
    ],
  } : undefined

  const config: QueuePageConfig<ProposalQueueRow> = {
    title: 'Post Proposals',
    subtitle: 'Supervisor- and admin-filed post pool changes awaiting approval, across every site.',
    columnControls: true,
    savedViews: true,
    mobileViewToggle: true,
    desktopCardView: true,
    storageKey: 'post-proposals',
    statusTaxonomy: PROPOSAL_STATUS_TAXONOMY,
    allowedTransitions: PROPOSAL_ALLOWED_TRANSITIONS as unknown as AllowedTransitions,
    transitionsRequiringReason: TRANSITIONS_REQUIRING_REASON,
    transitionsWithOptionalReason: TRANSITIONS_WITH_OPTIONAL_REASON,
    columns: proposalColumns,
    mobileFields: proposalMobileFields,
    filterConfig: proposalFilterConfig,
    bulkActions,
    keyboardShortcuts: true,
    onTransition,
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
    expandedContent: (row) => <ProposalExpandedPanel row={row} />,
  }

  const sectionsForShell = props.sections.map((s) => ({
    ...s,
    prevHref: null,
    nextHref: null,
  }))

  return (
    <>
      <QueuePageShell
        config={config}
        sections={sectionsForShell}
        getRowId={(r) => r.id}
        getRowKind={(r) => r.gateKey ?? 'none'}
        clearFiltersHref="?"
        searchValue=""
        activePillId={props.initialGate}
        detachmentId={props.initialDetachment}
        onSearchCommit={() => {}}
        onPillCommit={(v) => pushParam('gate', v)}
        onDetachmentCommit={(v) => pushParam('det', v)}
        onPerPageCommit={() => {}}
        bulkMode={props.canEdit && bulkMode}
      />
      <BackToTop />
    </>
  )
}
