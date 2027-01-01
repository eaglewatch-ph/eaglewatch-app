'use client'

// Proposed mode's panel and import dialog, moved out of TerritoryClient. The state stays with the caller, which never
// remounts this: a half-typed import or rename survives a re-render.
import type { Dispatch, SetStateAction } from 'react'
import { toast } from 'sonner'
import type { TerritoryClientConfig } from '@/lib/sa-territories/clients'
import { overlayProposal, type ProposalRow } from '@/lib/sa-territories/proposals'
import type { BalanceSuggestion, suggestBalance } from '@/lib/sa-territories/suggest'
import type { ClassifiedStore, ProposalSummary } from '@/lib/sa-territories/types'
import ImportDialog from './ImportDialog'
import ProposalPanel from './ProposalPanel'
import type { ProposalEditorData } from './TerritoryClient'
import { PANEL_BUSY, type useProposalRows } from './useProposalRows'

// A saved row's own base is the store's state when the server wrote it. A row proposing an SA that is its whole base changes
// nothing. (A TBD-label store has base [] too, so this only judges rows that propose an employee.)
const sameSetOf = (a: readonly string[], b: readonly string[]) => a.length === b.length && a.every((id) => b.includes(id))
const baseIsProposed = (r: ProposalRow) =>
  r.proposedEmployeeId !== null && r.baseEmployeeIds.length === 1 && r.baseEmployeeIds[0] === r.proposedEmployeeId

export default function ProposalSection({
  client,
  editor,
  stores,
  overlay,
  proposals,
  setProposals,
  serverSelectedProposal,
  selectedId,
  navigating,
  selectProposal,
  proposalRows,
  balance,
  saNames,
  onAdd,
  onAddAll,
  importOpen,
  setImportOpen,
  closeCard,
}: {
  client: TerritoryClientConfig
  editor: ProposalEditorData
  stores: ClassifiedStore[]
  overlay: ReturnType<typeof overlayProposal> | null
  proposals: ProposalSummary[]
  setProposals: Dispatch<SetStateAction<ProposalSummary[]>>
  serverSelectedProposal: ProposalSummary | null
  selectedId: string | null
  navigating: boolean
  selectProposal: (id: string | null) => void
  proposalRows: ReturnType<typeof useProposalRows>
  balance: ReturnType<typeof suggestBalance> | null
  saNames: ReadonlyMap<string, string>
  onAdd: (s: BalanceSuggestion) => Promise<boolean>
  onAddAll: (list: readonly BalanceSuggestion[]) => Promise<{ added: number; failed: boolean; stopped: boolean }>
  importOpen: boolean
  setImportOpen: (open: boolean) => void
  /** Closes the reassign card before the import opens. */
  closeCard: () => void
}) {
  // The import toast counts only real moves among the imported stores. A row naming the store's CURRENT SA is written on purpose
  // (it replaces a saved move) but lands under "no change", so it is named apart, matching the chips. The totals come from the
  // import transaction itself (`totals`): rows read back afterwards can include another editor's later change to the same store, which
  // must not be described as this import's result. The read-back rows only refresh the editor.
  function importedToast(
    upserted: number,
    totals: { moves: number; noChange: number } | null,
    rows: ProposalRow[] | null,
    storeIds: readonly string[],
  ): string {
    const saved = `Saved ${upserted} ${upserted === 1 ? 'row' : 'rows'} to the proposal.`
    let moves: number
    let keep: number
    if (totals) {
      moves = totals.moves
      keep = totals.noChange
    } else {
      // Pre-migration fallback (the app can deploy before sa_territory_import_rows returns its totals): classify the read-back rows
      // as before. The page's store snapshot can be older than the write: where it disagrees with the row's own saved base, the base decides.
      if (!rows) return saved // no read-back: the rows are not known to be moves
      const ids = new Set(storeIds)
      const after = overlayProposal(stores, rows)
      moves = 0
      keep = 0
      for (const r of rows) {
        if (!ids.has(r.detachmentId)) continue
        const c = stores.find((s) => s.store.detachmentId === r.detachmentId)
        if (!c || c.store.needsReview || c.assignee.kind === 'needs_review') continue
        const pageBase = c.assignee.kind === 'sa' ? [c.assignee.employeeId] : []
        if (!sameSetOf(pageBase, r.baseEmployeeIds)) {
          if (baseIsProposed(r)) keep++
          else moves++
        } else if (after.noChangeRows.some((n) => n.detachmentId === r.detachmentId)) keep++
        else if (after.moves.some((m) => m.detachmentId === r.detachmentId)) moves++
      }
    }
    if (moves + keep === 0) return saved
    const keepText = keep === 1 ? '1 store keeps its current SA (shown as no change).' : `${keep} stores keep their current SA (shown as no change).`
    const movesText = `Added ${moves} ${moves === 1 ? 'move' : 'moves'} to the proposal.`
    if (keep === 0) return movesText
    return moves === 0 ? `No new moves. ${keepText}` : `${movesText} ${keepText}`
  }

  // Rebase leaves a row's SA alone, but a rebased row may now propose the SA its store already has. The server counts those inside the
  // rebase itself (`out.noChange`: rows THIS call re-based), so a second tab that already rebased the same row is not double-counted.
  async function rebaseProposal() {
    const before = new Map(proposalRows.rows.map((r) => [r.detachmentId, r.baseEmployeeIds]))
    const out = await proposalRows.rebase()
    if (!out) return null
    // Pre-migration fallback (out.noChange is null while sa_territory_rebase_rows lacks `no_change`): the rows whose saved base differs
    // from this tab's older copy, judged by their fresh base.
    const noChange =
      typeof out.noChange === 'number'
        ? out.noChange
        : out.rows
          ? out.rows.filter((r) => {
              const was = before.get(r.detachmentId)
              return was !== undefined && !sameSetOf(was, r.baseEmployeeIds) && baseIsProposed(r)
            }).length
          : 0
    return { rebased: out.rebased, ineligible: out.ineligible, needsReview: out.needsReview, noChange }
  }

  const counts = overlay
    ? {
        moves: overlay.moves.length,
        stale: overlay.staleRows.length,
        unresolved: overlay.unresolvedRows.length,
        unavailable: overlay.unavailableTargetRows.length,
        noChange: overlay.noChangeRows.length,
        needsReview: overlay.reviewRows.length,
        ineligible: overlay.ineligibleRows.length,
      }
    : null

  return (
    <>
      <ProposalPanel
        client={client}
        proposals={proposals}
        selectedId={selectedId}
        navigating={navigating}
        counts={counts}
        onSelect={selectProposal}
        onCreated={(p) => {
          setProposals((prev) => [p, ...prev.filter((x) => x.id !== p.id)])
          selectProposal(p.id)
        }}
        onRenamed={(id, name) => setProposals((prev) => prev.map((p) => (p.id === id ? { ...p, name } : p)))}
        onDiscarded={(id) => {
          setProposals((prev) => prev.filter((p) => p.id !== id))
          if (selectedId === id) selectProposal(null)
        }}
        onApplied={(id) => {
          // An applied proposal is no longer a draft: leave it, and show the real (now changed) assignments.
          setProposals((prev) => prev.filter((p) => p.id !== id))
          if (selectedId === id) selectProposal(null)
        }}
        onRebase={rebaseProposal}
        onRemoveIneligible={() => proposalRows.revert(overlay?.ineligibleRows.map((r) => r.detachmentId) ?? [], null)}
        onRemoveNoChange={() => proposalRows.revert(overlay?.noChangeRows.map((r) => r.detachmentId) ?? [], null)}
        onRemoveReview={() => proposalRows.revert(overlay?.reviewRows.map((r) => r.detachmentId) ?? [], null)}
        rowsBusy={proposalRows.busy.has(PANEL_BUSY)}
        writesBusy={proposalRows.busy.size > 0}
        rowsError={
          proposalRows.error &&
          (proposalRows.error.detachmentId === null || (balance?.suggestions.some((s) => s.detachmentId === proposalRows.error?.detachmentId) ?? false))
            ? proposalRows.error.message
            : null
        }
        balance={balance ? { result: balance, names: saNames, onAdd, onAddAll } : null}
        onImport={() => {
          closeCard()
          setImportOpen(true)
        }}
      />
      {serverSelectedProposal && importOpen && !navigating ? (
        <ImportDialog
          client={client}
          proposalId={serverSelectedProposal.id}
          proposalName={proposals.find((p) => p.id === serverSelectedProposal.id)?.name ?? serverSelectedProposal.name}
          stores={stores}
          // Only rows that really change a store count as "a move the proposal holds"; a stored no-change row replaces nothing.
          proposalStoreIds={proposalRows.rows
            .map((r) => r.detachmentId)
            .filter((id) => !overlay?.noChangeRows.some((r) => r.detachmentId === id))}
          sas={editor.sas}
          canCreateEmployee={editor.canCreateEmployee}
          onClose={() => setImportOpen(false)}
          onImported={(res, storeIds) => {
            proposalRows.adoptRows(res.proposalId, res.rows)
            setImportOpen(false)
            const totals = typeof res.moves === 'number' && typeof res.noChange === 'number' ? { moves: res.moves, noChange: res.noChange } : null
            toast.success(importedToast(res.upserted, totals, res.rows, storeIds))
          }}
        />
      ) : null}
    </>
  )
}
