'use client'

// Territories page body (McDonald's or Planet Sports, per the `client` prop): filters, the SA list with its stores beside the
// map, exports and the proposal editor. The filters are client-only URL state (useListFilters, h22): the server never filters
// by them. Shade, Lines, colour, hidden SAs, the open SA and the open store are plain client state. No clock reads: "today"
// comes from the server. Hours and guards arrive after the page (useRollup); until then they show as loading, never as 0.
// Each store's last inspection and today's sound-offs arrive the same way (useStoreFacts).
// `?sa=<name>|none` (a Dashboard link) opens that SA's row; opening or closing a row takes it out of the address.
//
// Admin editor (PR B): when the page hands in `proposalEditor`, a Current / Proposed toggle, the ProposalPanel and the store
// reassign card appear. `?proposal=` is read by the SERVER, so choosing a proposal NAVIGATES (h22); the toggle and the
// "only stores that change SA" filter are client state. Proposed mode runs the same stats and map model on the overlaid
// stores (lib/sa-territories/proposals.ts). Writes and their one batched revalidation live in useProposalRows.
//
// This component is never remounted by any of that: a half-typed reassignment, an import preview, the selected proposal
// and open rows survive the numbers arriving and a proposal switch.
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { PageHeading } from '@/components/ui/page-heading'
import { defaultRange, isIsoDate } from '@/lib/store-shifts/date-range'
import { useUrlParams } from '@/lib/use-url-params'
import { useIsMobile } from '@/lib/use-is-mobile'
import { buildPalette, NEEDS_REVIEW_COLOR, TBD_COLOR, UNASSIGNED_COLOR, UNFILLED_LEGEND, unfilledBucket } from '@/lib/sa-territories/palette'
import { facetFilterToParam } from '@/lib/sa-territories/region'
import type { PickableSa } from '@/lib/sa-territories/load-proposals'
import { overlayProposal, statsDelta, type ProposalRow } from '@/lib/sa-territories/proposals'
import { resolveSaParam } from '@/lib/sa-territories/sa-param'
import { computeTerritoryStats } from '@/lib/sa-territories/stats'
import { filterListStores, groupBySa, joinStores, nearestStores, NOT_IN_TERRITORIES_KEY, sortGroups, type SaGroup, type SaGroupSort, type TerritoryListStore } from '@/lib/sa-territories/store-list'
import { suggestBalance, type BalanceSuggestion } from '@/lib/sa-territories/suggest'
import type { ClassifiedStore, ProposalSummary, StoreAssignee, StoreFacts, TerritoryPageData, TerritoryRollup, TerritorySa } from '@/lib/sa-territories/types'
import { buildTerritoryMapModel, NEEDS_REVIEW_KEY, UNASSIGNED_KEY } from '@/lib/sa-territories/view'
import { TAP_ALWAYS } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'
import ExportMenu from './ExportMenu'
import FilterBar from './FilterBar'
import MapPanel, { type ColorBy } from './MapPanel'
import NeedsReviewList from './NeedsReviewList'
import ProposalSection from './ProposalSection'
import SaList, { type ListView } from './SaList'
import type { SaRowModel } from './SaRow'
import StoreReassignPopup from './StoreReassignPopup'
import { MCDO_TERRITORY_CLIENT, type TerritoryClientConfig } from '@/lib/sa-territories/clients'
import UnmappedStoresList, { type UnmappedStoreItem } from './UnmappedStoresList'
import { useListFilters } from './useListFilters'
import { useProposalRows } from './useProposalRows'
import { useRollup, useStoreFacts } from './useRollup'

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
  /** Last inspection and today's sound-offs per store (lib/sa-territories/store-facts.ts). Never rejects. */
  storeFacts?: Promise<StoreFacts>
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

const ALL = { kind: 'all' } as const

/** The stats of the stores in `ids` (already filtered, so no facet). */
const statsFor = (stores: readonly ClassifiedStore[], sas: TerritorySa[], list: readonly TerritoryListStore[]) => {
  const ids = new Set(list.map((s) => s.id))
  const kept = stores.filter((c) => ids.has(c.store.detachmentId))
  return { kept, stats: computeTerritoryStats({ stores: kept, sas, region: ALL, group: ALL }) }
}

/** A group with no store: Unassigned when nobody is, or an SA a proposal takes every store from. */
function emptyGroup(key: string, kind: SaGroup['kind'], employeeId: string | null, name: string, loaded: boolean): SaGroup {
  const n = loaded ? 0 : null
  return {
    key,
    kind,
    employeeId,
    name,
    stores: [],
    totals: { stores: 0, dayPosts: n, nightPosts: n, manHours: n, relievers: n, unfilled: n, dqCount: n },
    byRegion: {},
    avgKm: null,
    maxKm: null,
    unmappedCount: 0,
  }
}

export default function TerritoryClient({
  data,
  client = MCDO_TERRITORY_CLIENT,
  proposalEditor = null,
  rollup: rollupPromise,
  canViewEmployees = false,
  canViewDetachments = false,
  today,
  storeFacts,
}: TerritoryClientProps) {
  const { writeParams } = useUrlParams()
  const isMobile = useIsMobile()
  const rollup = useRollup(rollupPromise)
  const facts = useStoreFacts(storeFacts)
  const filterState = useListFilters(client, data.stores, rollup)
  const { filters, query, sa: saParam } = filterState
  const saTarget = useMemo(() => resolveSaParam(saParam, data.sas, data.stores), [saParam, data.sas, data.stores])
  // The row a link names; else an SA viewer lands on their own. Once, on first load, and not over a filtered address.
  const [landingKey] = useState(() => {
    if (saParam !== null) return saTarget.key
    const own = data.viewer.ownEmployeeId
    if (!own || query) return null
    return data.stores.some((c) => c.assignee.kind === 'sa' && c.assignee.employeeId === own && !c.store.needsReview) ? own : null
  })
  const [shade, setShade] = useState(false)
  const [showLines, setShowLines] = useState(false)
  const [colorBy, setColorBy] = useState<ColorBy>('sa')
  const [hidden, setHidden] = useState<ReadonlySet<string>>(new Set())
  const [focusKey, setFocusKey] = useState<string | null>(landingKey)
  const [openStoreId, setOpenStoreId] = useState<string | null>(null)
  const [view, setView] = useState<ListView>('sa')
  const [sort, setSort] = useState<SaGroupSort>('stores')

  // A change of any filter but the search clears the open SA, so the map frames what the filter shows.
  const facetKey = [
    facetFilterToParam(filters.region),
    facetFilterToParam(filters.group),
    filters.brand,
    filters.shift,
    filters.hours,
    filters.issuesOnly,
    filters.noWindowOnly,
  ].join('|')
  const [seenFacetKey, setSeenFacetKey] = useState(facetKey)
  if (facetKey !== seenFacetKey) {
    setSeenFacetKey(facetKey)
    setFocusKey(null)
  }
  // `sa` changed by something other than a click here (Back, Forward, a link): follow it.
  const [seenSa, setSeenSa] = useState(saParam)
  if (saParam !== seenSa) {
    setSeenSa(saParam)
    setFocusKey(saTarget.key)
    setOpenStoreId(null)
    if (saTarget.key !== null) setView('sa')
  }
  /** A row opened or closed by hand: the address stops naming one. */
  const leaveSa = () => {
    setSeenSa(null)
    filterState.dropSa()
  }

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
  // ---- the list, the map and the figures, all from one filtered set ----------------------------------------------
  const palette = useMemo(
    () =>
      buildPalette([
        ...allSas.map((s) => s.employeeId),
        ...data.stores.flatMap((c) => (c.assignee.kind === 'sa' ? [c.assignee.employeeId] : [])),
      ]),
    [allSas, data.stores],
  )
  const moves = useMemo<ReadonlyMap<string, StoreAssignee> | undefined>(
    () => (inProposed ? new Map(overlay.moves.map((m) => [m.detachmentId, m.from])) : undefined),
    [inProposed, overlay],
  )
  const ctx = useMemo(() => ({ client, saNames, rollup }), [client, saNames, rollup])
  const listAll = useMemo(() => joinStores(shownStores, rollup, { sas: allSas, moves }), [shownStores, rollup, allSas, moves])
  const listShown = useMemo(() => filterListStores(listAll, filters, ctx), [listAll, filters, ctx])
  // Proposed mode compares with today's assignments under the same filters.
  const listToday = useMemo(
    () => (inProposed ? filterListStores(joinStores(data.stores, rollup, { sas: allSas }), filters, ctx) : null),
    [inProposed, data.stores, rollup, allSas, filters, ctx],
  )
  const shown = useMemo(() => statsFor(shownStores, allSas, listShown), [shownStores, allSas, listShown])
  const todayFigures = useMemo(() => (listToday ? statsFor(data.stores, allSas, listToday) : null), [listToday, data.stores, allSas])
  const stats = shown.stats
  const delta = useMemo(() => (todayFigures ? statsDelta(todayFigures.stats, stats) : null), [todayFigures, stats])
  // computeTerritoryStats seeds a row for every known SA (PR B needs that); the page lists, counts and exports only the
  // SAs who cover at least one store in the current filter.
  const visibleStats = useMemo(() => ({ ...stats, rows: stats.rows.filter((r) => r.storeCount > 0) }), [stats])
  const groupsShown = useMemo(() => groupBySa(listShown, ctx), [listShown, ctx])

  const rowModels = useMemo<SaRowModel[]>(() => {
    const loaded = rollup?.ok === true
    const today = new Map((listToday ? groupBySa(listToday, ctx) : []).map((g) => [g.key, g]))
    const groups = [...groupsShown]
    const have = new Set(groups.map((g) => g.key))
    // An SA who loses every store stays listed, so the loss shows.
    for (const g of today.values()) {
      if (!have.has(g.key) && (g.kind === 'sa' || g.kind === 'label')) groups.push(emptyGroup(g.key, g.kind, g.employeeId, g.name, loaded))
    }
    if (listShown.length > 0 && !groups.some((g) => g.kind === 'unassigned')) {
      groups.push(emptyGroup(UNASSIGNED_KEY, 'unassigned', null, 'Unassigned', loaded))
    }
    const ids = (g: SaGroup | undefined) => (g?.stores ?? []).map((s) => s.id).sort().join()
    return sortGroups(groups, sort).map((group) => {
      const d = delta?.rows.find((r) => r.key === group.key) ?? null
      const isSa = group.kind === 'sa' || group.kind === 'label'
      return {
        group,
        count: d ? d.storeCount : group.kind === 'unassigned' && delta ? delta.unassigned : null,
        avgKm: d?.avgKm ?? null,
        maxKm: d?.maxKm ?? null,
        changed: d ? d.changed : null,
        before:
          delta && isSa && ids(today.get(group.key)) !== ids(group)
            ? (today.get(group.key) ?? emptyGroup(group.key, group.kind, group.employeeId, group.name, loaded))
            : null,
      }
    })
  }, [rollup, listToday, ctx, groupsShown, listShown.length, sort, delta])
  // The open SA counts only while the list has its row: a search or leaving the proposal can take the row away, and a map
  // still focused on it would fade every pin with nothing left to close.
  const openKey = rowModels.some((r) => r.group.key === focusKey) ? focusKey : null

  const noWindow = useMemo(() => new Set(rollup?.ok ? rollup.noWindowIds : []), [rollup])
  const colourByUnfilled = colorBy === 'unfilled' && rollup?.ok === true
  // Proposed mode: eligible stores without coordinates have no pin, so they are listed to be reassigned from a button. Needs-review
  // stores are excluded (they are in the review list and cannot be moved). Follows the filters.
  const unmapped = useMemo<UnmappedStoreItem[]>(() => {
    if (!inProposed) return []
    return shown.kept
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
  }, [inProposed, shown, saNames])

  const model = useMemo(
    () =>
      buildTerritoryMapModel({
        stores: inProposed && onlyChanged ? shown.kept.filter((c) => movedIds.has(c.store.detachmentId)) : shown.kept,
        sas: allSas,
        palette,
        hidden,
        focusKey: openKey,
        shade,
        showLines,
        ownEmployeeId: data.viewer.ownEmployeeId,
        moves,
        colorBy: colourByUnfilled ? 'unfilled' : 'sa',
        unfilled: rollup?.ok ? new Map(rollup.stores.map((r) => [r.id, r.vacancies])) : undefined,
      }),
    [shown, inProposed, onlyChanged, movedIds, allSas, data.viewer.ownEmployeeId, palette, hidden, openKey, shade, showLines, moves, colourByUnfilled, rollup],
  )

  // The PNG's legend says what the pins are coloured by.
  const legend = useMemo(() => {
    if (colourByUnfilled) {
      return UNFILLED_LEGEND.map((e) => ({ label: e.label, color: e.color, count: model.pins.filter((p) => unfilledBucket(p.unfilled ?? null) === e.bucket).length }))
    }
    return groupsShown
      .filter((g) => g.key !== NOT_IN_TERRITORIES_KEY)
      .map((g) => ({
        label: g.name,
        color: g.employeeId
          ? (palette.get(g.employeeId) ?? UNASSIGNED_COLOR)
          : g.kind === 'label'
            ? TBD_COLOR
            : g.key === NEEDS_REVIEW_KEY
              ? NEEDS_REVIEW_COLOR
              : UNASSIGNED_COLOR,
        count: g.totals.stores,
      }))
  }, [colourByUnfilled, model, groupsShown, palette])

  const period = useMemo(() => {
    const fallback = defaultRange(today)
    const from = isIsoDate(filterState.from) ? filterState.from : fallback.from
    const to = isIsoDate(filterState.to) ? filterState.to : fallback.to
    return from <= to ? { periodStart: from, periodEnd: to } : { periodStart: to, periodEnd: from }
  }, [today, filterState.from, filterState.to])

  const toggleHidden = useCallback((key: string) => {
    setHidden((prev) => {
      const next = new Set(prev)
      if (next.has(key)) next.delete(key)
      else next.add(key)
      return next
    })
  }, [])
  const showAll = useCallback(() => setHidden(new Set()), [])
  const toggleKey = (key: string) => {
    leaveSa()
    setOpenStoreId(null)
    setFocusKey((prev) => (prev === key ? null : key))
    // Opening an SA that was switched off would show an empty map.
    setHidden((prev) => (prev.has(key) ? new Set([...prev].filter((k) => k !== key)) : prev))
  }
  const toggleStore = useCallback((id: string) => setOpenStoreId((prev) => (prev === id ? null : id)), [])
  const storeCtx = {
    client,
    saNames,
    rollup,
    facts,
    viewer: data.viewer,
    isMobile,
    canViewEmployees,
    canViewDetachments,
    noWindow,
    period,
    openStoreId,
    onToggleStore: toggleStore,
  }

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
        // From every store of the view shown, whatever the filters hide.
        nearest={nearestStores(popupId, listAll).map((n) => ({
          id: n.id,
          name: n.name,
          km: n.km,
          saText:
            n.assignee.kind === 'sa'
              ? (saNames.get(n.assignee.employeeId) ?? 'Unknown SA')
              : n.assignee.kind === 'label'
                ? `${n.assignee.label} (not in the app yet)`
                : n.assignee.kind === 'needs_review'
                  ? 'Needs review'
                  : 'No SA',
        }))}
      />
    ) : null

  const proposed = inProposed ? 'proposed-' : ''
  const regionValue = facetFilterToParam(filters.region)
  const exportName = `${client.showGroupFacet ? '' : `${client.key.replaceAll('_', '-')}-`}territories-${proposed}region-${regionValue}${client.showGroupFacet ? `-group-${facetFilterToParam(filters.group)}` : ''}`
  const outside = listShown.length - stats.total.storeCount
  const byRegion = { ...stats.total.byRegion }
  for (const [k, n] of Object.entries(groupsShown.find((g) => g.key === NOT_IN_TERRITORIES_KEY)?.byRegion ?? {})) byRegion[k] = (byRegion[k] ?? 0) + n
  // Typing in the search box must not re-frame the map, so `q` is not part of it. Filters that need the numbers re-frame
  // once those arrive.
  const needsRollup = filters.brand !== 'all' || filters.shift !== 'all' || filters.hours !== 'all' || filters.issuesOnly || filters.noWindowOnly
  // The SA the link names is known, but the same link's store filters leave them no row. Held back while the numbers those
  // filters need are still loading.
  const emptySaName =
    saParam !== null && saTarget.key !== null && (!needsRollup || rollup !== null) && !groupsShown.some((g) => g.key === saTarget.key)
      ? (saNames.get(saTarget.key) ?? 'Unassigned')
      : null
  const fitKey = `${facetKey}|${openKey ?? ''}|${inProposed && onlyChanged ? 'moved' : ''}|${needsRollup && rollup?.ok ? 'ready' : ''}`

  return (
    // Under 760 px the map comes first, then the filters and the proposal tools, then the list: one column ordered by `order-*`
    // (the map / list frame is `contents` there, so its two halves take part in it).
    <div className="flex flex-col px-4 pt-4 pb-6 md:px-6 md:pt-6">
      <PageHeading
        title="Territories"
        caption={
          <span data-testid="territory-summary">
            {stats.total.storeCount} stores, {visibleStats.rows.length} SAs, {stats.unassigned.storeCount} unassigned,{' '}
            {stats.needsReview.count} need review
            {outside > 0 ? `, ${outside} not in territories` : ''}
            {data.unmappedCount > 0 ? `, ${data.unmappedCount} without a map location` : ''}.
          </span>
        }
        secondary={
          <>
            {editor ? (
              <div role="group" aria-label="Map view" className="flex overflow-hidden rounded-md border">
                <button
                  type="button"
                  aria-pressed={!inProposed}
                  onClick={() => {
                    setMode('current')
                    setPopupId(null)
                  }}
                  className={cn(TAP_ALWAYS, 'flex-1 px-3 text-sm', !inProposed ? 'bg-primary text-primary-foreground' : 'bg-background')}
                >
                  Current
                </button>
                <span className="flex flex-1" title={overlay ? undefined : 'Select or create a proposal to see it here'} data-testid="proposed-toggle-wrap">
                  <button
                    type="button"
                    aria-pressed={inProposed}
                    disabled={overlay === null}
                    onClick={() => setMode('proposed')}
                    className={cn(
                      TAP_ALWAYS,
                      'flex-1 border-l px-3 text-sm disabled:cursor-not-allowed disabled:opacity-50',
                      inProposed ? 'bg-primary text-primary-foreground' : 'bg-background',
                    )}
                  >
                    Proposed
                  </button>
                </span>
              </div>
            ) : null}
            <ExportMenu
              client={client}
              inProposed={inProposed}
              rollup={rollup}
              stores={listShown}
              saNames={saNames}
              stats={visibleStats}
              groups={groupsShown}
              exportName={exportName}
              query={query}
              png={{ model, legend, title: inProposed ? `${client.label} territories (proposed)` : `${client.label} territories`, today }}
            />
          </>
        }
      />
      <p className="mt-1 text-xs text-muted-foreground">
        {client.luzonIsRegion3 ? "Luzon = the owner's Region 3 pool. " : ''}Distances are straight-line from each SA&apos;s home pin, shown as — when
        the home is not visible to you or unknown.
      </p>

      <div className="order-2 mt-3 min-w-0 min-[760px]:order-none">
        {emptySaName !== null ? (
          <p role="status" className="mb-2 text-sm text-muted-foreground">
            {emptySaName} has no store in this view.
          </p>
        ) : null}
        {saTarget.unknownName !== null ? (
          <p role="status" className="mb-2 text-sm text-muted-foreground">
            No single SA named &quot;{saTarget.unknownName}&quot;.
          </p>
        ) : null}
        <FilterBar client={client} state={filterState} rollup={rollup} />
        {inProposed ? (
          <label className={cn(TAP_ALWAYS, 'flex items-center gap-2 text-sm')}>
            <input type="checkbox" checked={onlyChanged} onChange={(e) => setOnlyChanged(e.target.checked)} className="h-5 w-5 md:h-4 md:w-4" />
            Only stores that change SA
          </label>
        ) : null}

        {editor ? (
          <ProposalSection
            client={client}
            editor={editor}
            stores={data.stores}
            overlay={overlay}
            proposals={proposals}
            setProposals={setProposals}
            serverSelectedProposal={serverSelected?.proposal ?? null}
            selectedId={selectedId}
            navigating={navigating}
            selectProposal={selectProposal}
            proposalRows={proposalRows}
            balance={balance}
            saNames={saNames}
            onAdd={addSuggestion}
            onAddAll={addSuggestions}
            importOpen={importOpen}
            setImportOpen={setImportOpen}
            closeCard={() => setPopupId(null)}
          />
        ) : null}
        {inProposed ? (
          <p className="mt-2 text-xs text-muted-foreground" data-testid="proposed-note">
            Showing the proposal. Nothing here changes real assignments. Click a store pin to move it to another SA.
          </p>
        ) : null}
      </div>

      <div className="contents min-[760px]:mt-3 min-[760px]:flex min-[760px]:h-[calc(100dvh-1rem)] min-[760px]:min-h-[480px] min-[760px]:flex-row min-[760px]:border">
        <div className="order-3 mt-3 flex min-w-0 flex-col border min-[760px]:order-1 min-[760px]:mt-0 min-[760px]:min-h-0 min-[760px]:w-[clamp(400px,34%,500px)] min-[760px]:flex-none min-[760px]:border-0 min-[760px]:border-r">
          <SaList
            rows={rowModels}
            ctx={storeCtx}
            view={view}
            onView={(v) => {
              leaveSa()
              setView(v)
              setFocusKey(null)
              setOpenStoreId(null)
            }}
            sort={sort}
            onSort={setSort}
            palette={palette}
            hidden={hidden}
            onToggleHidden={toggleHidden}
            onShowAll={showAll}
            openKey={openKey}
            onToggleKey={toggleKey}
            canCreateEmployee={canCreateEmployee}
            inProposed={inProposed}
            // The change is between the two whole lists, so both sides hold the stores only the roll-up knows.
            total={{
              count: listShown.length,
              byRegion,
              change: listToday ? { current: listToday.length, proposed: listShown.length, delta: listShown.length - listToday.length } : null,
            }}
            onClearFilters={filterState.clear}
            landingKey={landingKey}
          />
        </div>
        <div className="order-1 mt-3 flex min-w-0 flex-col border min-[760px]:order-2 min-[760px]:mt-0 min-[760px]:min-h-0 min-[760px]:flex-1 min-[760px]:border-0">
          <MapPanel
            map={{ model, fitKey, focusKey: openKey, onPinClick: inProposed ? openPopup : undefined }}
            shade={shade}
            onShade={setShade}
            showLines={showLines}
            onShowLines={setShowLines}
            colorBy={colourByUnfilled ? 'unfilled' : 'sa'}
            onColorBy={setColorBy}
            canColor={rollup?.ok === true}
          >
            {popupCard}
          </MapPanel>
        </div>
      </div>

      <div className="order-4 mt-4 space-y-4 min-[760px]:order-none">
        <NeedsReviewList stores={stats.needsReview.stores} savedMoveIds={reviewMoveIds} onOpen={openPopup} />
        <UnmappedStoresList stores={unmapped} onOpen={openPopup} />
      </div>
    </div>
  )
}
