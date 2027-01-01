'use client'

// Territories page body (McDonald's or Planet Sports, per the `client` prop): filters, the map, a clickable legend, per-SA stats and the review
// list. Region / group are client-only URL state (h22): the server never filters by them (it loads every store), so they
// are read from the URL here and written SHALLOW, with no re-render of the force-dynamic page and no re-read of the SA
// homes. Shade, Lines, legend hiding and the focused SA are plain client state. No clock reads: nothing here depends on "today".
//
// Admin editor (PR B): when the page hands in `proposalEditor`, a Current / Proposed toggle, the ProposalPanel and the store
// reassign card appear. `?proposal=` is read by the SERVER, so choosing a proposal NAVIGATES (h22); the toggle and the
// "only stores that change SA" filter are client state. Proposed mode runs the same stats and map model on the overlaid
// stores (lib/sa-territories/proposals.ts). Writes and their one batched revalidation live in useProposalRows.
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { toast } from 'sonner'
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle, SheetTrigger } from '@/components/ui/sheet'
import { useUrlParams } from '@/lib/use-url-params'
import { useIsMobile } from '@/lib/use-is-mobile'
import { buildPalette, TBD_COLOR, UNASSIGNED_COLOR, NEEDS_REVIEW_COLOR } from '@/lib/sa-territories/palette'
import { facetFilterFromParam, facetFilterToParam, groupOptions, regionOptions } from '@/lib/sa-territories/region'
import type { PickableSa } from '@/lib/sa-territories/load-proposals'
import { overlayProposal, statsDelta, type ProposalRow } from '@/lib/sa-territories/proposals'
import { computeTerritoryStats } from '@/lib/sa-territories/stats'
import { suggestBalance, type BalanceSuggestion } from '@/lib/sa-territories/suggest'
import type { ProposalSummary, StoreAssignee, TerritoryPageData, TerritoryRollup, TerritorySa } from '@/lib/sa-territories/types'
import {
  buildTerritoryMapModel,
  filterClassified,
  NEEDS_REVIEW_KEY,
  UNASSIGNED_KEY,
} from '@/lib/sa-territories/view'
import { TAP_ALWAYS, TAP_SELECT_ALWAYS } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'
import ImportDialog from './ImportDialog'
import NeedsReviewList from './NeedsReviewList'
import ProposalPanel from './ProposalPanel'
import StoreReassignPopup from './StoreReassignPopup'
import { MCDO_TERRITORY_CLIENT, type TerritoryClientConfig } from '@/lib/sa-territories/clients'
import TerritoryLegend, { type LegendEntry } from './TerritoryLegend'
import TerritoryMapDynamic from './TerritoryMap.dynamic'
import TerritoryStatsPanel from './TerritoryStatsPanel'
import UnmappedStoresList, { type UnmappedStoreItem } from './UnmappedStoresList'
import { PANEL_BUSY, useProposalRows } from './useProposalRows'

/** What an admin viewer's page adds: the client's drafts, the selected one with its rows, and the SAs a store can move to. */
export interface ProposalEditorData {
  proposals: ProposalSummary[]
  selected: { proposal: ProposalSummary; rows: ProposalRow[] } | null
  sas: PickableSa[]
  /** The viewer may open the employee-create form (HR section edit): "not in the app yet" hints link to it. */
  canCreateEmployee: boolean
}

export interface TerritoryClientProps {
  data: TerritoryPageData
  /** Which client's territories these are (wording, links, the group facet). Defaults to McDonald's. */
  client?: TerritoryClientConfig
  /** Admin viewers only; absent for everyone else (no proposal data is sent to them). */
  proposalEditor?: ProposalEditorData | null
  /** Hours, guards and data-quality items, still loading on first render. Never rejects. */
  rollup?: Promise<TerritoryRollup>
  /** The viewer may open SA profiles (human-resources view) / detachment pages (clients view). */
  canViewEmployees?: boolean
  canViewDetachments?: boolean
  /** Today's PHT date (YYYY-MM-DD) from the server: names the PNG file. Never read from the clock here. */
  today: string
}

/**
 * Puts keyboard focus back where a store's card was opened from: its pin (the map marks each pin path with data-pin-id), or
 * the "Open saved move" button of a needs-review store whose pin is missing (no coordinates, or filtered off the map). When
 * that button is gone (reverting the move removes it), focus goes to the needs-review section so it does not drop to the page body.
 */
function focusPin(storeId: string): void {
  const id = storeId.replace(/"/g, '')
  const pin = document.querySelector<HTMLElement>(`[data-pin-id="${id}"]`)
  if (pin) return pin.focus()
  // No pin to return to (no coordinates, or filtered off the map): the row's own button if it is still there, else the list.
  const row = document.querySelector<HTMLElement>(`[data-review-store="${id}"]`)
  ;(row?.querySelector<HTMLElement>('button') ?? row?.closest<HTMLElement>('section'))?.focus()
}

const SELECT_CLASS = cn(TAP_SELECT_ALWAYS, 'rounded border border-gray-300 bg-white px-2 text-sm')

export default function TerritoryClient({ data, client = MCDO_TERRITORY_CLIENT, proposalEditor = null, today }: TerritoryClientProps) {
  const { readParams, writeParams } = useUrlParams()
  // `?region=` / `?group=`: 'all', 'none' or the value as stored. Read on the first render too (the page is dynamic).
  const current = readParams()
  const region = current.get('region') ?? 'all'
  // A client with no group facet ignores a stray ?group= (it would filter on a value no store carries).
  const group = client.showGroupFacet ? (current.get('group') ?? 'all') : 'all'
  const isMobile = useIsMobile()
  const [shade, setShade] = useState(false)
  const [showLines, setShowLines] = useState(false)
  const [hidden, setHidden] = useState<ReadonlySet<string>>(new Set())
  const [focusKey, setFocusKey] = useState<string | null>(null)
  const [legendOpen, setLegendOpen] = useState(false)

  // ---- proposal editor (admin only) ------------------------------------------------------------------------------
  const editor = data.viewer.isAdmin ? proposalEditor : null
  const serverSelected = editor?.selected ?? null
  const canCreateEmployee = editor?.canCreateEmployee ?? false
  const [mode, setMode] = useState<'current' | 'proposed'>(serverSelected ? 'proposed' : 'current')
  const [onlyChanged, setOnlyChanged] = useState(false)
  const [popupId, setPopupId] = useState<string | null>(null)
  const [importOpen, setImportOpen] = useState(false)
  const [proposals, setProposals] = useState<ProposalSummary[]>(editor?.proposals ?? [])
  const [seenProposals, setSeenProposals] = useState(editor?.proposals)
  if (editor?.proposals !== seenProposals) {
    setSeenProposals(editor?.proposals)
    setProposals(editor?.proposals ?? [])
  }
  // The proposal id the user just chose, until the navigation to ?proposal= lands with the server's own answer.
  const [pendingId, setPendingId] = useState<string | null | undefined>(undefined)
  const [seenSelected, setSeenSelected] = useState(serverSelected)
  if (serverSelected !== seenSelected) {
    setSeenSelected(serverSelected)
    setPendingId(undefined)
  }
  const selectedId = pendingId !== undefined ? pendingId : (serverSelected?.proposal.id ?? null)
  const navigating = pendingId !== undefined && pendingId !== (serverSelected?.proposal.id ?? null)
  const proposalRows = useProposalRows(serverSelected, editor ? selectedId : undefined)
  const rows = proposalRows.rows

  // Everyone the page can name: the SAs that cover stores, plus (editor) the active SAs a store can move to, so an SA who
  // covers nothing yet still has a name, a colour and a row in the proposed stats.
  const allSas = useMemo<TerritorySa[]>(() => {
    const extra = editor?.sas ?? []
    if (extra.length === 0) return data.sas
    const known = new Set(data.sas.map((s) => s.employeeId))
    return [
      ...data.sas,
      ...extra
        .filter((s) => !known.has(s.employeeId))
        .map((s) => ({ employeeId: s.employeeId, name: s.name, employeeType: 'sa', home: data.otherHomes[s.employeeId] ?? null })),
    ]
  }, [data.sas, data.otherHomes, editor?.sas])
  const saNames = useMemo(() => new Map(allSas.map((s) => [s.employeeId, s.name])), [allSas])

  const overlay = useMemo(
    () =>
      editor && serverSelected
        ? overlayProposal(data.stores, rows, new Set(editor.sas.map((s) => s.employeeId)))
        : null,
    [editor, serverSelected, data.stores, rows],
  )
  const inProposed = mode === 'proposed' && overlay !== null && !navigating
  const shownStores = inProposed ? overlay.stores : data.stores
  const movedIds = useMemo(() => new Set(inProposed ? overlay.movedStoreIds : []), [inProposed, overlay])

  const allStores = useMemo(() => data.stores.map((c) => c.store), [data.stores])
  const regions = useMemo(() => regionOptions(allStores, client.regionGroup), [allStores, client.regionGroup])
  const groups = useMemo(() => groupOptions(allStores), [allStores])
  const regionFilter = useMemo(() => facetFilterFromParam(region, regions), [region, regions])
  const groupFilter = useMemo(() => facetFilterFromParam(group, groups), [group, groups])
  const regionValue = facetFilterToParam(regionFilter)
  const groupValue = facetFilterToParam(groupFilter)

  // Colours stay stable across filters: palette over every SA the page knows about.
  const palette = useMemo(
    () =>
      buildPalette([
        ...allSas.map((s) => s.employeeId),
        ...data.stores.flatMap((c) => (c.assignee.kind === 'sa' ? [c.assignee.employeeId] : [])),
      ]),
    [allSas, data.stores],
  )

  const currentStats = useMemo(
    () => computeTerritoryStats({ stores: data.stores, sas: allSas, region: regionFilter, group: groupFilter }),
    [data.stores, allSas, regionFilter, groupFilter],
  )
  const proposedStats = useMemo(
    () => (inProposed ? computeTerritoryStats({ stores: shownStores, sas: allSas, region: regionFilter, group: groupFilter }) : null),
    [inProposed, shownStores, allSas, regionFilter, groupFilter],
  )
  const stats = proposedStats ?? currentStats
  const delta = useMemo(() => (proposedStats ? statsDelta(currentStats, proposedStats) : null), [currentStats, proposedStats])
  // computeTerritoryStats seeds a row for every known SA (PR B needs that); the page lists, counts and exports only the
  // SAs who cover at least one store in the current filter, the same rule the legend uses.
  const visibleStats = useMemo(() => ({ ...stats, rows: stats.rows.filter((r) => r.storeCount > 0) }), [stats])
  const filtered = useMemo(() => {
    const inFilter = filterClassified(shownStores, regionFilter, groupFilter)
    return inProposed && onlyChanged ? inFilter.filter((c) => movedIds.has(c.store.detachmentId)) : inFilter
  }, [shownStores, regionFilter, groupFilter, inProposed, onlyChanged, movedIds])
  // Proposed mode: eligible stores without coordinates have no pin, so they are listed to be reassigned from a button. Needs-review
  // stores are excluded (they are in the review list and cannot be moved). Follows the region / group filter.
  const unmapped = useMemo<UnmappedStoreItem[]>(() => {
    if (!inProposed) return []
    return filterClassified(shownStores, regionFilter, groupFilter)
      .filter((c) => (c.store.lat === null || c.store.lng === null) && !c.store.needsReview && c.assignee.kind !== 'needs_review')
      .map((c) => ({
        detachmentId: c.store.detachmentId,
        name: c.store.name,
        storeCode: c.store.storeCode,
        coverText:
          c.assignee.kind === 'sa'
            ? (saNames.get(c.assignee.employeeId) ?? 'Unknown SA')
            : c.assignee.kind === 'label'
              ? `${c.assignee.label} (not in the app yet)`
              : 'No SA',
      }))
      .sort((a, b) => a.name.localeCompare(b.name) || a.detachmentId.localeCompare(b.detachmentId))
  }, [inProposed, shownStores, regionFilter, groupFilter, saNames])
  // "Suggest balance": judged on the stores as the proposal leaves them, all regions; targets are the SAs a store can move to.
  const balance = useMemo(
    () =>
      inProposed && editor
        ? suggestBalance({ stores: shownStores, sas: allSas, targetIds: new Set(editor.sas.map((s) => s.employeeId)) })
        : null,
    [inProposed, editor, shownStores, allSas],
  )
  const { setRow, isCurrent } = proposalRows
  const balanceProposalId = serverSelected?.proposal.id ?? null
  const addSuggestion = useCallback(
    (s: BalanceSuggestion) =>
      balanceProposalId === null ? Promise.resolve(false) : setRow(s.detachmentId, { employeeId: s.toEmployeeId }, balanceProposalId),
    [setRow, balanceProposalId],
  )
  const addSuggestions = useCallback(
    async (list: readonly BalanceSuggestion[]) => {
      // In order, one write at a time (each is {revalidate:false}); the hook owes the ONE batched revalidation after the burst.
      // The batch is pinned to the proposal it started in (R1-B1): if the selection moves on, it stops instead of writing
      // the rest into the other proposal.
      const proposalId = balanceProposalId
      let added = 0
      for (const s of list) {
        if (proposalId === null || !isCurrent(proposalId)) return { added, failed: false, stopped: true }
        if (!(await setRow(s.detachmentId, { employeeId: s.toEmployeeId }, proposalId))) {
          return isCurrent(proposalId) ? { added, failed: true, stopped: false } : { added, failed: false, stopped: true }
        }
        added += 1
      }
      return { added, failed: false, stopped: false }
    },
    [setRow, isCurrent, balanceProposalId],
  )
  const moves = useMemo<ReadonlyMap<string, StoreAssignee> | undefined>(
    () => (inProposed ? new Map(overlay.moves.map((m) => [m.detachmentId, m.from])) : undefined),
    [inProposed, overlay],
  )
  const model = useMemo(
    () =>
      buildTerritoryMapModel({
        stores: filtered,
        sas: allSas,
        palette,
        hidden,
        focusKey,
        shade,
        showLines,
        ownEmployeeId: data.viewer.ownEmployeeId,
        moves,
      }),
    [filtered, allSas, data.viewer.ownEmployeeId, palette, hidden, focusKey, shade, showLines, moves],
  )

  const legendEntries = useMemo<LegendEntry[]>(() => {
    const entries: LegendEntry[] = visibleStats.rows.map((r) => ({
      key: r.key,
      label: r.name,
      color: r.assignee.kind === 'sa' ? (palette.get(r.assignee.employeeId) ?? UNASSIGNED_COLOR) : TBD_COLOR,
      count: r.storeCount,
    }))
    if (stats.unassigned.storeCount > 0) {
      entries.push({ key: UNASSIGNED_KEY, label: 'Unassigned', color: UNASSIGNED_COLOR, count: stats.unassigned.storeCount })
    }
    if (stats.needsReview.count > 0) {
      entries.push({ key: NEEDS_REVIEW_KEY, label: 'Needs review', color: NEEDS_REVIEW_COLOR, count: stats.needsReview.count })
    }
    return entries
  }, [stats, visibleStats, palette])

  const navigate = useCallback(
    (nextRegion: string, nextGroup: string) => {
      setFocusKey(null)
      // Shallow (h22): the server never reads these, so the address bar moves at once with no round-trip.
      writeParams(
        (sp) => {
          sp.set('region', nextRegion)
          sp.set('group', nextGroup)
        },
        { shallow: true },
      )
    },
    [writeParams],
  )
  const toggleLegend = useCallback((key: string) => {
    setHidden((prev) => {
      const next = new Set(prev)
      if (next.has(key)) next.delete(key)
      else next.add(key)
      return next
    })
  }, [])
  const showAll = useCallback(() => setHidden(new Set()), [])
  const focusSa = useCallback((key: string | null) => {
    setFocusKey(key)
    // Focusing an SA that was switched off in the legend would show an empty map.
    if (key !== null) setHidden((prev) => (prev.has(key) ? new Set([...prev].filter((k) => k !== key)) : prev))
  }, [])

  // ---- editor handlers --------------------------------------------------------------------------------------------
  const returnFocusTo = useRef<string | null>(null)
  const closePopup = useCallback((restoreFocus: boolean) => {
    setPopupId((open) => {
      if (open !== null && restoreFocus) returnFocusTo.current = open
      return null
    })
  }, [])
  // Focus goes back to the pin once the card is gone (the same pin element stays mounted across a move).
  useEffect(() => {
    if (popupId === null && returnFocusTo.current !== null) {
      focusPin(returnFocusTo.current)
      returnFocusTo.current = null
    }
  }, [popupId])
  const openPopup = useCallback(
    (storeId: string) => {
      proposalRows.clearError()
      setPopupId(storeId)
    },
    [proposalRows],
  )

  /** Choosing a proposal is a navigation: the server reads ?proposal= (h22). */
  const selectProposal = useCallback(
    (id: string | null) => {
      setPendingId(id)
      setPopupId(null)
      setImportOpen(false)
      setOnlyChanged(false)
      setMode(id === null ? 'current' : 'proposed')
      writeParams(
        (sp) => {
          if (id === null) sp.delete('proposal')
          else sp.set('proposal', id)
        },
        { push: true },
      )
    },
    [writeParams],
  )

  // A saved row's own base is the store's state when the server wrote it. A row proposing an SA that is its whole base changes
  // nothing. (A TBD-label store has base [] too, so this only judges rows that propose an employee.)
  const sameSetOf = (a: readonly string[], b: readonly string[]) => a.length === b.length && a.every((id) => b.includes(id))
  const baseIsProposed = (r: ProposalRow) =>
    r.proposedEmployeeId !== null && r.baseEmployeeIds.length === 1 && r.baseEmployeeIds[0] === r.proposedEmployeeId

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
      const after = overlayProposal(data.stores, rows)
      moves = 0
      keep = 0
      for (const r of rows) {
        if (!ids.has(r.detachmentId)) continue
        const c = data.stores.find((s) => s.store.detachmentId === r.detachmentId)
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

  // Proposed mode: needs-review stores that still carry a saved move (the review list offers to open them).
  const reviewMoveIds = useMemo<ReadonlySet<string>>(
    () => new Set(inProposed && overlay ? overlay.reviewRows.map((r) => r.detachmentId) : []),
    [inProposed, overlay],
  )

  const popupStore = inProposed && popupId !== null ? (data.stores.find((c) => c.store.detachmentId === popupId) ?? null) : null
  const popupRow = popupStore ? (rows.find((r) => r.detachmentId === popupId) ?? null) : null
  const popupCard =
    popupStore && popupId ? (
      <StoreReassignPopup
        // A new card (fresh picker state) for every store.
        key={popupId}
        store={popupStore}
        currentName={popupStore.assignee.kind === 'sa' ? (saNames.get(popupStore.assignee.employeeId) ?? 'Unknown SA') : null}
        row={popupRow}
        proposedName={
          popupRow ? (popupRow.proposedEmployeeId ? (saNames.get(popupRow.proposedEmployeeId) ?? 'Unknown SA') : popupRow.proposedSaLabel) : null
        }
        stale={popupRow !== null && (overlay?.staleRows.some((r) => r.detachmentId === popupId) ?? false)}
        targetUnavailable={popupRow !== null && (overlay?.unavailableTargetRows.some((r) => r.detachmentId === popupId) ?? false)}
        sas={editor?.sas ?? []}
        busy={proposalRows.busy.has(popupId)}
        error={proposalRows.error?.detachmentId === popupId ? proposalRows.error.message : null}
        onMove={(target) => {
          void proposalRows.setRow(popupId, target).then((saved) => {
            if (saved) closePopup(true)
          })
        }}
        onRevert={() => {
          void proposalRows.revert([popupId], popupId).then((done) => {
            if (done) closePopup(true)
          })
        }}
        onClose={() => closePopup(true)}
        canCreateEmployee={canCreateEmployee}
      />
    ) : null

  const legend = (
    <TerritoryLegend
      entries={legendEntries}
      hidden={hidden}
      onToggle={toggleLegend}
      onShowAll={showAll}
      canCreateEmployee={canCreateEmployee}
    />
  )
  const fitKey = `${regionValue}|${groupValue}|${focusKey ?? ''}|${inProposed && onlyChanged ? 'moved' : ''}`

  return (
    <div className="px-4 pt-4 pb-6 md:px-6 md:pt-6">
      <h1 className="text-lg font-semibold text-gray-900">Territories</h1>
      <p className="mt-1 text-sm text-gray-500" data-testid="territory-summary">
        {stats.total.storeCount} stores, {visibleStats.rows.length} SAs, {stats.unassigned.storeCount} unassigned,{' '}
        {stats.needsReview.count} need review
        {data.unmappedCount > 0 ? `, ${data.unmappedCount} without a map location` : ''}.
      </p>
      <p className="mt-1 text-xs text-gray-500">
        {client.luzonIsRegion3 ? "Luzon = the owner's Region 3 pool. " : ''}Distances are straight-line from each SA&apos;s home pin.
      </p>

      <div className="mt-3 flex flex-wrap items-end gap-3">
        <label className="flex flex-col text-xs text-gray-600">
          Region
          <select
            value={regionValue}
            onChange={(e) => navigate(e.target.value, groupValue)}
            className={SELECT_CLASS}
          >
            {regions.map((o) => (
              <option key={o.value} value={o.value}>
                {o.label} ({o.count})
              </option>
            ))}
          </select>
        </label>
        {client.showGroupFacet && groups.some((o) => o.filter.kind === 'value') ? (
          <label className="flex flex-col text-xs text-gray-600">
            McDo group
            <select
              value={groupValue}
              onChange={(e) => navigate(regionValue, e.target.value)}
              className={SELECT_CLASS}
            >
              {groups.map((o) => (
                <option key={o.value} value={o.value}>
                  {o.label} ({o.count})
                </option>
              ))}
            </select>
          </label>
        ) : null}
        <label className={cn(TAP_ALWAYS, 'flex items-center gap-2 text-sm text-gray-800')}>
          <input type="checkbox" checked={shade} onChange={(e) => setShade(e.target.checked)} className="h-5 w-5 md:h-4 md:w-4" />
          Shade territories
        </label>
        <label className={cn(TAP_ALWAYS, 'flex items-center gap-2 text-sm text-gray-800')}>
          <input type="checkbox" checked={showLines} onChange={(e) => setShowLines(e.target.checked)} className="h-5 w-5 md:h-4 md:w-4" />
          Show lines
        </label>
        {editor ? (
          <>
            <div role="group" aria-label="Map view" className="flex overflow-hidden rounded border border-gray-300">
              <button
                type="button"
                aria-pressed={!inProposed}
                onClick={() => {
                  setMode('current')
                  setPopupId(null)
                }}
                className={cn(TAP_ALWAYS, 'px-3 text-sm', !inProposed ? 'bg-gray-900 text-white' : 'bg-white text-gray-800')}
              >
                Current
              </button>
              <span title={overlay ? undefined : 'Select or create a proposal to see it here'} data-testid="proposed-toggle-wrap">
                <button
                  type="button"
                  aria-pressed={inProposed}
                  disabled={overlay === null}
                  onClick={() => setMode('proposed')}
                  className={cn(
                    TAP_ALWAYS,
                    'border-l border-gray-300 px-3 text-sm disabled:cursor-not-allowed disabled:opacity-50',
                    inProposed ? 'bg-gray-900 text-white' : 'bg-white text-gray-800',
                  )}
                >
                  Proposed
                </button>
              </span>
            </div>
            {inProposed ? (
              <label className={cn(TAP_ALWAYS, 'flex items-center gap-2 text-sm text-gray-800')}>
                <input
                  type="checkbox"
                  checked={onlyChanged}
                  onChange={(e) => setOnlyChanged(e.target.checked)}
                  className="h-5 w-5 md:h-4 md:w-4"
                />
                Only stores that change SA
              </label>
            ) : null}
          </>
        ) : null}
        {isMobile ? (
          <Sheet open={legendOpen} onOpenChange={setLegendOpen}>
            <SheetTrigger asChild>
              <button type="button" className={cn(TAP_ALWAYS, 'rounded border border-gray-300 bg-white px-3 text-sm')}>
                Legend
              </button>
            </SheetTrigger>
            <SheetContent side="bottom" className="max-h-[75dvh] overflow-y-auto p-4">
              <SheetHeader className="p-0">
                <SheetTitle>Legend</SheetTitle>
                <SheetDescription>Tap an SA to hide or show their stores on the map.</SheetDescription>
              </SheetHeader>
              {legend}
            </SheetContent>
          </Sheet>
        ) : null}
      </div>

      {editor ? (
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
          balance={
            balance
              ? { result: balance, names: saNames, onAdd: addSuggestion, onAddAll: addSuggestions }
              : null
          }
          onImport={() => {
            setPopupId(null)
            setImportOpen(true)
          }}
        />
      ) : null}
      {editor && serverSelected && importOpen && !navigating ? (
        <ImportDialog
          client={client}
          proposalId={serverSelected.proposal.id}
          proposalName={proposals.find((p) => p.id === serverSelected.proposal.id)?.name ?? serverSelected.proposal.name}
          stores={data.stores}
          // Only rows that really change a store count as "a move the proposal holds"; a stored no-change row replaces nothing.
          proposalStoreIds={proposalRows.rows
            .map((r) => r.detachmentId)
            .filter((id) => !overlay?.noChangeRows.some((r) => r.detachmentId === id))}
          sas={editor.sas}
          canCreateEmployee={canCreateEmployee}
          onClose={() => setImportOpen(false)}
          onImported={(res, storeIds) => {
            proposalRows.adoptRows(res.proposalId, res.rows)
            setImportOpen(false)
            const totals = typeof res.moves === 'number' && typeof res.noChange === 'number' ? { moves: res.moves, noChange: res.noChange } : null
            toast.success(importedToast(res.upserted, totals, res.rows, storeIds))
          }}
        />
      ) : null}
      {inProposed ? (
        <p className="mt-2 text-xs text-gray-600" data-testid="proposed-note">
          Showing the proposal. Nothing here changes real assignments. Click a store to move it to another SA.
        </p>
      ) : null}

      <div className="mt-3 md:grid md:grid-cols-[minmax(0,1fr)_260px] md:gap-4">
        <div className="relative h-[60dvh] min-h-[320px] overflow-hidden rounded border border-gray-200 md:h-[600px]">
          <TerritoryMapDynamic
            model={model}
            fitKey={fitKey}
            focusKey={focusKey}
            onPinClick={inProposed ? openPopup : undefined}
          />
          {popupCard}
        </div>
        {isMobile ? null : <div className="max-h-[600px] overflow-y-auto">{legend}</div>}
      </div>

      <div className="mt-6 space-y-4">
        <TerritoryStatsPanel
          stats={visibleStats}
          palette={palette}
          focusKey={focusKey}
          onFocus={focusSa}
          exportName={`${client.showGroupFacet ? '' : `${client.key.replaceAll('_', '-')}-`}territories-${inProposed ? 'proposed-' : ''}region-${regionValue}${client.showGroupFacet ? `-group-${groupValue}` : ''}`}
          delta={delta}
          canCreateEmployee={canCreateEmployee}
          png={{ model, legend: legendEntries, title: inProposed ? `${client.label} territories (proposed)` : `${client.label} territories`, today }}
        />
        <NeedsReviewList stores={stats.needsReview.stores} savedMoveIds={reviewMoveIds} onOpen={openPopup} />
        <UnmappedStoresList stores={unmapped} onOpen={openPopup} />
      </div>
    </div>
  )
}
