// components/admin/queue-page/QueuePageShell.tsx
//
// Page-level orchestrator. Consumes a typed QueuePageConfig<TRow> and
// renders:
//   - tabs (if config.tabs)
//   - FilterBar
//   - SLAMetricStrip
//   - One StatusSection per status taxonomy entry
//   - BulkActionBar (when config.bulkActions.enabled)
//   - KeyboardShortcutLayer (when config.keyboardShortcuts)
//
// The shell does NOT own data fetching. Consumers (server components) pass
// in `sections` — a per-status payload of { rows, totalRows, page, perPage,
// prevHref, nextHref }. The shell is largely presentational; the only
// stateful concerns it manages are bulk-selection mode and the focused row
// for keyboard nav.

'use client'

import { Fragment, useCallback, useEffect, useRef, useState, useTransition } from 'react'
import { usePathname, useSearchParams } from 'next/navigation'
import { toast } from 'sonner'
import { noteServerReached, useSafeRefresh } from '@/lib/ui/safe-refresh'
import FilterBar from './FilterBar'
import ColumnControls, { type ColumnPrefs } from './ColumnControls'
import { applyColumnOrder } from './column-reorder'
import { DEFAULT_PER_PAGE_OPTIONS } from './PaginationFooter'
import { pageSizeStorageKey } from './page-size-memory'
import { useRememberedPageSize } from '@/lib/ui/use-remembered-page-size'
import SavedViews from './SavedViews'
import MobileSortControl from './MobileSortControl'
import SLAMetricStrip from './SLAMetricStrip'
import StatusSection from './StatusSection'
import BulkActionBar from './BulkActionBar'
import FlagWithReasonDialog from './FlagWithReasonDialog'
import KeyboardShortcutLayer from './KeyboardShortcutLayer'
import { BulkSelectionProvider, useBulkSelection } from './BulkSelectionContext'
import { selectAllMembershipKey, stableFilterKey, type SerializedFilter } from './bulk-selection'
import { useDisplayPrefs } from '@/components/settings/DisplayPrefsProvider'
import CardColumnsControl from '@/components/admin/CardColumnsControl'
import SortControl, { type SortOption } from './SortControl'
import { useCardColumns } from '@/lib/use-card-columns'
import ResultSummary from './ResultSummary'
import SelectAllMatchingBanner from './SelectAllMatchingBanner'
import { sectionStatus } from './types'
import type { QueuePageConfig, SectionPayload, StatusTaxonomyEntry, TabsConfig, MobileFieldsContext, SwipeAction } from './types'
import type { StatusTone } from './tokens'
import { SwipeRowProvider } from './SwipeActionsRow'
import { QueueOptimisticProvider, useQueueOptimistic } from './QueueOptimisticContext'
import { applyOptimisticMoves } from './optimistic-sections'
import { TAP_MD } from '@/lib/ui/tap-target'

function ShellTabs({ tabs }: { tabs: TabsConfig }) {
  const pathname = usePathname()
  const searchParams = useSearchParams()

  if (tabs.kind === 'route') {
    return (
      <nav className="flex gap-2 border-b border-gray-200 mb-2" aria-label="Section tabs">
        {tabs.tabs.map((t) => {
          const active = pathname.includes(t.activeWhen)
          return (
            <a
              key={t.id}
              href={t.href}
              aria-current={active ? 'page' : undefined}
              className={`text-sm px-3 py-2 border-b-2 inline-flex items-center ${TAP_MD} ${
                active
                  ? 'border-gray-900 text-gray-900'
                  : 'border-transparent text-gray-600 hover:text-gray-900'
              }`}
            >
              {t.label}
            </a>
          )
        })}
      </nav>
    )
  }

  const { param, tabs: tabDefs, defaultTabId, carryKeys = [] } = tabs
  const paramValue = searchParams.get(param)
  const activeId = tabDefs.some((t) => t.id === paramValue) ? paramValue! : defaultTabId

  // Preserve the keys listed in carryKeys; drop everything else. This is the
  // explicit allow-list pattern — anything not named (per-status pagination,
  // sort, etc.) resets on tab switch.
  const carry = new URLSearchParams()
  for (const k of carryKeys) {
    const v = searchParams.get(k)
    if (v) carry.set(k, v)
  }

  return (
    <nav className="flex gap-2 border-b border-gray-200 mb-2" aria-label="Section tabs">
      {tabDefs.map((t) => {
        const params = new URLSearchParams(carry)
        params.set(param, t.id)
        const active = t.id === activeId
        return (
          <a
            key={t.id}
            href={`?${params.toString()}`}
            aria-current={active ? 'page' : undefined}
            className={`text-sm px-3 py-2 border-b-2 inline-flex items-center ${TAP_MD} ${
              active
                ? 'border-gray-900 text-gray-900'
                : 'border-transparent text-gray-600 hover:text-gray-900'
            }`}
          >
            {t.label}
          </a>
        )
      })}
    </nav>
  )
}


type Props<TRow> = {
  config: QueuePageConfig<TRow>
  sections: SectionPayload<TRow>[]
  getRowId: (row: TRow) => string
  /** id used to register the row in BulkSelection — typically equal to getRowId */
  getRowKind: (row: TRow) => string
  /** href that drops every filter (used by EmptyStateHero) */
  clearFiltersHref?: string
  /**
   * Optional client-side "Clear filters" handler. When supplied, the shell
   * forwards it to every StatusSection (and its EmptyStateHero), which
   * renders the Clear filters affordance as a button calling this instead of
   * navigating `clearFiltersHref` — lets a consumer that filters
   * client-side (shallow History-API URL, no RSC round-trip) reset its own
   * state directly. Omitting it preserves the existing `<a href>` behavior.
   */
  onClearFilters?: () => void
  /** current values reflected in URL — owned by the parent route */
  searchValue: string
  activePillId: string | null
  detachmentId: string | null
  onSearchCommit: (value: string) => void          // parent pushes URL change
  onPillCommit: (id: string | null) => void
  onDetachmentCommit: (id: string | null) => void
  onPerPageCommit: (n: number) => void
  /**
   * Optional per-row override for the status column. When supplied, the
   * shell forwards it to each StatusSection — any column with `id === 'status'`
   * is rendered via this function instead of its own `render`. Used by
   * Guard Movement to wire `StatusInlineSelect` (pending thread S1).
   * Omitting the prop preserves the existing static-pill behavior for GR.
   */
  renderStatus?: (row: TRow) => React.ReactNode
  /**
   * Whether the viewer may MUTATE this section — the RBAC classification axis,
   * computed server-side with `canEditSection(access, key)`. The shell does not
   * gate anything on it itself (an adopter turns its own affordances off by
   * omitting `bulkActions` / `renderStatus` / `swipeActions` and setting
   * `keyboardShortcuts: false`); it is forwarded into the per-row ctx so a
   * column or card renderer can put a NESTED widget of its own — one the
   * adopter can't reach from outside — into read-only mode. Guard Movement
   * uses it for the MovementViewSheet's Change Status block.
   */
  canEdit?: boolean
  /** Whether the viewer may act on a Resignation the nightly run filed; forwarded into the per-row ctx like `canEdit`. */
  canActOnAutoFiledResignation?: boolean
  /**
   * Optional quick-file handler. The shell forwards it to every StatusSection,
   * which bundles it into the per-row ctx so a column/card renderer can wrap an
   * element (e.g. the movement chip) in a button that opens a pre-filled modal.
   * Omitting it preserves today's non-interactive chip (GR / Manpower Deviation).
   */
  onChipClick?: MobileFieldsContext<TRow>['onChipClick']
  /** Optional row-menu quick-file handler, forwarded like `onChipClick`. */
  onQuickFile?: MobileFieldsContext<TRow>['onQuickFile']
  /**
   * Current sort state. Passed through to StatusSection so sortable column
   * headers can render the active chevron. Optional — omit (or pass null) for
   * consumers that don't support sorting (e.g. Guard Request).
   */
  sort?: { key: string; dir: 'asc' | 'desc' } | null
  /**
   * Called when the user clicks a sortable column header. `dir` is null when
   * the user cycles back to "unsorted". The parent is responsible for updating
   * the URL (e.g. via router.push). Optional — omit for non-sorting consumers.
   */
  onSortCommit?: (key: string | null, dir: 'asc' | 'desc' | null) => void
  /**
   * Optional override for prev/next page navigation, forwarded to every
   * StatusSection. When supplied, a section calls this directly with the
   * target href INSTEAD of wrapping `router.push` in a transition — the
   * parent owns navigation entirely (e.g. a client-side filtered page doing
   * a shallow `history.pushState` URL update). There's no RSC round-trip to
   * dim the rows for in that case, so no transition is started. Omitting
   * this preserves each section's existing `router.push`-based paging.
   */
  onPageNavigate?: (href: string) => void
  /**
   * Optional override for APPLYING a saved view, forwarded to SavedViews.
   * Same opt-in shape as `onPageNavigate` / `onClearFilters`: return true to
   * claim the href (a client-filtered page writes it with the History API and
   * re-renders in-frame), false to let SavedViews `router.push` it as before.
   * Consumers with a server-applied filter should return false whenever THAT
   * param differs between the current URL and the view.
   */
  onSavedViewApply?: (href: string) => boolean
}

function ShellInner<TRow>(props: Props<TRow>) {
  const { config, sections, getRowId, getRowKind, clearFiltersHref, onClearFilters,
          searchValue, activePillId, detachmentId,
          onSearchCommit, onPillCommit, onDetachmentCommit, onPerPageCommit,
          renderStatus, onChipClick, onQuickFile, canEdit, canActOnAutoFiledResignation, sort, onSortCommit, onPageNavigate, onSavedViewApply } = props
  const safeRefresh = useSafeRefresh()
  // Current URL filters — handed to a Map view (if configured) so it can fetch
  // its own all-rows pin set matching the table. Unused by non-map pages.
  const searchParams = useSearchParams()
  const searchRef = useRef<HTMLInputElement | null>(null)
  const searchResetRef = useRef<(() => void) | null>(null)
  const [focusedRowId, setFocusedRowId] = useState<string | null>(null)
  // Sections the user (or the page's default) has folded: their rows are not on screen, so the keyboard layer skips them.
  const [foldedSections, setFoldedSections] = useState<Record<string, boolean>>({})
  const onSectionFolded = useCallback((id: string, folded: boolean) => {
    setFoldedSections((prev) => (prev[id] === folded ? prev : { ...prev, [id]: folded }))
  }, [])
  // Pending state for the search round-trip → drives the spinner in the search
  // box. Scoped to search only (a pill/detachment change shouldn't spin the
  // search field). router.replace keeps isFiltering true through the RSC fetch.
  const [isFiltering, startFiltering] = useTransition()
  // Separate pending state for column sorting. Wrapping the consumer's
  // onSortCommit (which router.push-es a new ?sort=) in a transition lets us
  // dim the rows through the RSC round-trip without spinning the search box.
  const [isSorting, startSorting] = useTransition()
  const sortCommit = onSortCommit
    ? (key: string | null, dir: 'asc' | 'desc' | null) =>
        startSorting(() => onSortCommit(key, dir))
    : undefined
  // Rows are dimmed while EITHER a search or a sort navigation is in flight —
  // both re-render the row set server-side. (Pagination uses <Link> hrefs and
  // is covered by the global top progress bar.)
  const rowsBusy = isFiltering || isSorting

  // Active-filter count for the mobile "Filters" badge. When the page supplies
  // a result summary its activeFilters list is the exact set (search + every
  // secondary filter); otherwise fall back to what the shell itself owns.
  const activeFilterCount = config.resultSummary
    ? config.resultSummary.activeFilters.length
    : [searchValue, activePillId, detachmentId].filter(Boolean).length

  // ── Column prefs (show/hide + density), persisted per-user in localStorage.
  // Initialize to the DEFAULT (all visible, not dense) so the server render and
  // the first client render match — then load the saved prefs after mount to
  // avoid a hydration mismatch.
  const colsStorageKey = `queue-cols:${config.storageKey ?? config.title}`
  const [colPrefs, setColPrefs] = useState<ColumnPrefs>({ hidden: [], order: [] })
  useEffect(() => {
    if (!config.columnControls) return
    try {
      const raw = localStorage.getItem(colsStorageKey)
      if (raw) {
        const parsed = JSON.parse(raw) as Partial<ColumnPrefs>
        setColPrefs({
          hidden: Array.isArray(parsed.hidden) ? parsed.hidden.filter((x) => typeof x === 'string') : [],
          order: Array.isArray(parsed.order) ? parsed.order.filter((x) => typeof x === 'string') : [],
        })
      }
    } catch { /* ignore malformed storage */ }
  }, [colsStorageKey, config.columnControls])

  const updateColPrefs = useCallback((next: ColumnPrefs) => {
    setColPrefs(next)
    try { localStorage.setItem(colsStorageKey, JSON.stringify(next)) } catch { /* quota / private mode */ }
  }, [colsStorageKey])

  // ── Rows-per-page memory (opt-in — config.rememberPageSize). Same scoping
  // convention as colsStorageKey/viewStorageKey below. The shell doesn't own
  // the per_page VALUE itself (each section's `perPage` comes from the
  // consumer's server-computed props, all sharing one URL param today across
  // every adopter), so restoring on mount means calling the consumer's own
  // `onPerPageCommit` (its existing URL-push path) — this is just deciding
  // WHEN to call it, not a new write path. Shares the generic hook already
  // used by the SA UIR pages; `enabled` gates it per-config (every other
  // consumer of this shell is unaffected).
  const perPageParam = config.perPageParam ?? 'per_page'
  const pageSizeKey = pageSizeStorageKey(config.storageKey ?? config.title)
  const urlHasPerPage = searchParams.get(perPageParam) != null
  const currentPerPage = sections[0]?.perPage ?? DEFAULT_PER_PAGE_OPTIONS[0]
  useRememberedPageSize(pageSizeKey, urlHasPerPage, currentPerPage, onPerPageCommit, {
    enabled: !!config.rememberPageSize,
    options: config.perPageOptions ?? DEFAULT_PER_PAGE_OPTIONS,
  })

  // ── Table density: GLOBAL pref. Default comes from the user's saved DB pref
  // (DisplayPrefsProvider in the dashboard layout). A dedicated localStorage key
  // is written ONLY when the user explicitly toggles "Compact rows", so a user
  // who has never chosen still tracks their DB default (see settings §13.4).
  const { tableDensity } = useDisplayPrefs()
  const DENSITY_KEY = 'queue-density'
  const [dense, setDense] = useState<boolean>(tableDensity === 'compact')
  useEffect(() => {
    try {
      const raw = localStorage.getItem(DENSITY_KEY)
      if (raw === 'compact') setDense(true)
      else if (raw === 'comfortable') setDense(false)
      // else: no explicit override — keep the DB default already in state.
    } catch { /* ignore private mode / quota */ }
  }, [])
  const setDensityPref = useCallback((next: boolean) => {
    setDense(next)
    try { localStorage.setItem(DENSITY_KEY, next ? 'compact' : 'comfortable') } catch { /* quota */ }
  }, [])

  // ── View mode (card | table | map), persisted per-user in localStorage.
  // 'map' is valid on all sizes (only when config.mapView is set); 'card'
  // coerces to 'table' on desktop (StatusSection's table is md:block, so a
  // desktop user never sees a blank card layout). Default 'card' so SSR and the
  // first client render match. Renamed from the old mobile-only `mobileView` /
  // `queue-mobile-view:` since the Map view is desktop-too (existing users'
  // persisted card/table pref resets once under the new key — harmless).
  const viewStorageKey = `queue-view:${config.storageKey ?? config.title}`
  // Boolean (not the object) so the load effect's deps stay value-stable — the
  // consumer recreates `config.mapView` each render, which would otherwise re-run
  // the effect (and re-read localStorage) on every render.
  const hasMapView = !!config.mapView
  const [viewMode, setViewMode] = useState<'card' | 'table' | 'map'>(
    config.desktopCardView ? 'table' : 'card',
  )
  const deepLinkViewApplied = useRef(false)
  useEffect(() => {
    if (!config.mobileViewToggle && !hasMapView && !config.desktopCardView) return
    // URL param wins over localStorage, but ONLY once on arrival — deep-links like
    // ?view=map open the map immediately. A ref guard (plus keeping searchParams OUT
    // of the deps) prevents a later filter/search change — which mints a new
    // searchParams identity while ?view=map lingers in the URL — from yanking the
    // user back to the map after they've manually switched views.
    if (!deepLinkViewApplied.current && searchParams.get('view') === 'map' && hasMapView) {
      deepLinkViewApplied.current = true
      setViewMode('map'); return
    }
    if (deepLinkViewApplied.current) return
    try {
      const raw = localStorage.getItem(viewStorageKey)
      if (raw === 'table' || raw === 'card') { setViewMode(raw); return }
      if (raw === 'map' && hasMapView) { setViewMode('map'); return }
    } catch { /* ignore private mode / quota */ }
    // No saved preference: on desktop-card pages, default phones to cards
    // (matches useTableView). Desktop keeps the SSR 'table' default.
    if (config.desktopCardView && typeof window !== 'undefined'
        && window.matchMedia('(max-width: 767px)').matches) {
      setViewMode('card')
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [viewStorageKey, config.mobileViewToggle, hasMapView, config.desktopCardView])

  const updateViewMode = useCallback((next: 'card' | 'table' | 'map') => {
    setViewMode(next)
    try { localStorage.setItem(viewStorageKey, next) } catch { /* quota / private mode */ }
  }, [viewStorageKey])

  // Desktop card-grid column count (1/2/3), persisted per-user.
  const [cardColumns, setCardColumns] = useCardColumns(
    `queue-card-cols:${config.storageKey ?? config.title}`,
  )

  // Apply ordering then visibility. Guard against hiding everything (fall back to all).
  // Columns with nonHideable:true are ALWAYS included regardless of the user's
  // saved hidden-set or localStorage prefs — they are not user-controllable.
  const hiddenSet = new Set(colPrefs.hidden)
  const orderedColumns = config.columnControls
    ? applyColumnOrder(config.columns, colPrefs.order)
    : config.columns
  const visibleColumns = config.columnControls
    ? orderedColumns.filter((c) => c.nonHideable || !hiddenSet.has(c.id))
    : orderedColumns
  const effectiveColumns = visibleColumns.length > 0 ? visibleColumns : config.columns

  // Sortable columns → SortControl options (label is the column's string label).
  const sortOptions: SortOption[] = config.columns
    .filter((c) => c.sortable)
    .map((c) => ({ key: c.sortable!.key, label: typeof c.label === 'string' ? c.label : c.id }))

  const [dialog, setDialog] = useState<{
    target: StatusTone
    optional: boolean
    warningBody?: string
    commit: (reason?: string) => Promise<void>
  } | null>(null)
  const {
    bulkMode, count, kinds, clear,
    selectionMode, effectiveCount, buildSelection, enterFilterMode, exitFilterMode,
    toggle, isSelected, setMany, filterMode,
  } = useBulkSelection()
  // True while a bulk run is in flight or its result dialog is open (reported by BulkActionBar, which owns that state).
  // The bar stays mounted for it even when the selection clears underneath (a filter change mid-run).
  const [bulkRunActive, setBulkRunActive] = useState(false)

  // Select-all captures a QUERY, not rows: when the page's membership changes under it (a filter edit, or the
  // consumer stops offering select-all) the captured selection no longer describes what is on screen, so DROP it.
  // clear(), not exitFilterMode(): exitFilterMode falls back to the rows ticked before Select all, which would
  // silently revive a selection the user never made against the new filter. Sort / page / a refresh keep the same
  // key (membership only) and keep select-all. Ids-mode ticks that never entered select-all are explicit rows,
  // left alone.
  const selectAllCfg = config.bulkActions?.selectAllMatching
  const liveMembershipKey = selectAllCfg ? selectAllMembershipKey(selectAllCfg) : null
  useEffect(() => {
    if (!filterMode) return
    const captured = filterMode.membershipKey ?? stableFilterKey(filterMode.filter)
    if (liveMembershipKey === null || liveMembershipKey !== captured) clear()
  }, [filterMode, liveMembershipKey, clear])

  // Map every visible row id to its current section status. Used by the
  // keyboard shortcut handlers below so 'a'/'f'/'x' derive `fromStatus`
  // from the row's actual current state instead of hardcoding 'pending'.
  const rowIdToStatus = new Map<string, string>()
  const rowIdToRow = new Map<string, TRow>()
  for (const s of sections) {
    for (const r of s.rows) {
      const id = getRowId(r)
      rowIdToStatus.set(id, sectionStatus(s.taxonomy))
      rowIdToRow.set(id, r)
    }
  }

  // Optimistic display layer (spec §4.2). Server `sections` stay the source of
  // truth for the latest-ref maps above (rowIdToStatus / rowIdToRow) — only what
  // we RENDER is derived. Provider is mounted by the shell's default export (or
  // by a consumer, for Manpower Deviation); the hook returns null otherwise.
  const optimistic = useQueueOptimistic()
  const { sections: displaySections, syncingRowIds } =
    config.optimistic && optimistic
      ? applyOptimisticMoves(sections, optimistic.moves, getRowId, config.optimistic.applyStatus, config.optimistic.sectionFor)
      : { sections, syncingRowIds: new Set<string>() }

  // Built from DISPLAY sections, minus syncing rows so j/k keyboard nav skips
  // them (they are non-actionable while in flight, spec §5.3).
  const allVisibleRowIds = displaySections
    .flatMap((s) => s.rows.map(getRowId))
    .filter((id) => !syncingRowIds.has(id))

  // j/k and the row actions (a / f / c / x) reach only rows that are on screen: rows of a folded section are out, and a
  // focus on a row that is no longer reachable (folded away, or filtered out of the list since) is dropped.
  const foldedRowIds = new Set(
    displaySections.filter((s) => foldedSections[s.taxonomy.id]).flatMap((s) => s.rows.map(getRowId)),
  )
  const keyboardRowIds = foldedRowIds.size ? allVisibleRowIds.filter((id) => !foldedRowIds.has(id)) : allVisibleRowIds
  const keyboardFocusedRowId = focusedRowId && keyboardRowIds.includes(focusedRowId) ? focusedRowId : null

  // A row that goes syncing must not stay bulk-selected (a stale kind would ride
  // along in a later bulk action). Deselect it in either selection mode.
  // setMany(..., false) removes it in ids-mode and excludes it in filter-mode.
  // Keyed on the syncing∩selected set (a primitive) so the effect fires only
  // when that set actually changes — not on every render while a move is pending
  // (syncingRowIds + isSelected are both fresh identities each render).
  // (A row of a section outside "Select all matching" is never part of that selection, so it is not excluded either.)
  const outsideSelectAllIds = selectionMode === 'filter'
    ? new Set(displaySections.filter((s) => s.taxonomy.outsideSelectAll).flatMap((s) => s.rows.map(getRowId)))
    : null
  const syncingSelectedIds = [...syncingRowIds].filter((id) => isSelected(id) && !outsideSelectAllIds?.has(id))
  const syncingSelectedKey = syncingSelectedIds.join(',')
  useEffect(() => {
    if (syncingSelectedIds.length > 0) {
      setMany(syncingSelectedIds.map((id) => ({ id, kind: '' })), false)
    }
    // syncingSelectedKey is the stable signal; syncingSelectedIds is rebuilt each render.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [syncingSelectedKey, setMany])

  // Latest-render snapshot for the stable keyboard callbacks below. The two
  // Maps are rebuilt on every render (fresh section payload after each
  // router.refresh()), but the callbacks are memoized so the
  // KeyboardShortcutLayer's window listener isn't re-attached per render.
  // Capturing the Maps in the memo closure would freeze the FIRST render's
  // copies — after a refresh the keyboard would read stale statuses and (for
  // a function primaryActionTarget) miss rows entirely, dispatching the
  // default target (e.g. acknowledging an RBTD). The ref is re-assigned in an
  // effect each render; keydown events always fire after effects, so the
  // callbacks read current data without ever going stale.
  const latest = useRef({
    rowIdToStatus,
    rowIdToRow,
    syncingRowIds,
    outsideSelectAllIds,
    primaryActionTarget: config.primaryActionTarget,
    getWarningBody: config.getWarningBody,
    rowLocked: config.rowLocked,
  })
  useEffect(() => {
    latest.current = {
      rowIdToStatus,
      rowIdToRow,
      syncingRowIds,
      outsideSelectAllIds,
      primaryActionTarget: config.primaryActionTarget,
      getWarningBody: config.getWarningBody,
      rowLocked: config.rowLocked,
    }
  })

  /** True when the consumer locks this row's status ([D7h] roster-import returns): a shortcut or swipe on it is a no-op. */
  const isRowLocked = (id: string): boolean => {
    const row = latest.current.rowIdToRow.get(id)
    return !!row && !!latest.current.rowLocked?.(row)
  }

  // Primary action target for the shell's 'a' shortcut / primary row action.
  // Defaults to 'approved' (GR); each consumer can override (Guard Movement
  // uses 'acknowledged'). May also be a FUNCTION of the row so the target can
  // vary per-row (Guard Movement: an RBTD approves to 'approved_back_to_duty',
  // a pending On Duty – Borrowed confirms to 'borrowed'). Cancel + Flag targets
  // stay fixed by the shared state-machine vocabulary.
  const resolveApproveTarget = useCallback((id: string): StatusTone => {
    const { rowIdToRow, primaryActionTarget: pat } = latest.current
    if (typeof pat === 'function') {
      const row = rowIdToRow.get(id)
      if (row !== undefined) return pat(row) as StatusTone
    } else if (pat) {
      return pat as StatusTone
    }
    return 'approved'
  }, [])

  const onTransitionFn = config.onTransition
  // Stable handles so `transition` (and the keyboard callbacks that depend on it)
  // don't re-memoize on every move: `runOptimistic` is useCallback-stable in the
  // provider even as the context `moves` change, and `optimisticEnabled` is a
  // design-time boolean. (Depending on the whole `optimistic` value object would
  // churn each move → re-subscribe the keyboard listener needlessly.)
  const runOptimistic = optimistic?.runOptimistic
  const optimisticEnabled = !!config.optimistic
  const transition = useCallback(
    async (rowId: string, from: string, to: string, reason?: string) => {
      // Optimistic path: the runner owns the refresh AND the failure toast +
      // rollback (no double-toast). Legacy path (no optimistic config / no
      // provider above) keeps the original await-then-refresh + toast.
      if (optimisticEnabled && runOptimistic) {
        return runOptimistic(
          { rowId, to },
          () => onTransitionFn(rowId, from, to, reason),
        )
      }
      const r = await onTransitionFn(rowId, from, to, reason)
      // The action returned (any result): the server answered, so settle a connection-lost toast / armed retry an earlier rejected attempt left
      // and learn whether a refresh is still owed (a returned error revalidated nothing).
      const owed = noteServerReached()
      if (r.ok) void safeRefresh()
      else {
        if (r.error) toast.error(r.error, { duration: 5000 })
        if (owed) void safeRefresh()
      }
      return r
    },
    [onTransitionFn, safeRefresh, runOptimistic, optimisticEnabled],
  )

  // Stable callback refs for KeyboardShortcutLayer to avoid re-attaching its
  // window keydown listener on every parent render. Each reads the current
  // row maps + config through `latest` so it never dispatches from stale data.
  const onApprove = useCallback(
    (id: string) => {
      if (latest.current.syncingRowIds.has(id) || isRowLocked(id)) return
      const from = latest.current.rowIdToStatus.get(id) ?? 'pending'
      transition(id, from, resolveApproveTarget(id))
    },
    [transition, resolveApproveTarget],
  )
  const onFlag = useCallback(
    (id: string) => {
      if (latest.current.syncingRowIds.has(id) || isRowLocked(id)) return
      const from = latest.current.rowIdToStatus.get(id) ?? 'pending'
      const warningBody = latest.current.getWarningBody?.(from, 'flagged')
      setDialog({
        target: 'flagged',
        optional: false,
        warningBody,
        commit: async (reason) => { await transition(id, from, 'flagged', reason) },
      })
    },
    [transition],
  )
  // Swipe-to-act dispatch (Sprint 10 PR1). Mirrors StatusInlineSelect.pick:
  // an onAct action is fired verbatim (escape hatch); otherwise a target in
  // either reason set opens the shared FlagWithReasonDialog (required vs
  // optional from the config sets), and a plain target fires the optimistic
  // transition. No new write path.
  const dispatchSwipe = useCallback(
    (rowId: string, action: SwipeAction) => {
      if (latest.current.syncingRowIds.has(rowId) || isRowLocked(rowId)) return
      if (action.onAct) {
        action.onAct(rowId)
        return
      }
      const to = action.to
      if (!to) return
      const from = latest.current.rowIdToStatus.get(rowId) ?? 'pending'
      const req = config.transitionsRequiringReason?.has(to) ?? false
      const opt = config.transitionsWithOptionalReason?.has(to) ?? false
      if (req || opt) {
        const warningBody = latest.current.getWarningBody?.(from, to)
        setDialog({
          target: to as StatusTone,
          optional: opt && !req,
          warningBody,
          commit: async (reason) => {
            await transition(rowId, from, to, reason)
          },
        })
      } else {
        transition(rowId, from, to)
      }
    },
    [transition, config.transitionsRequiringReason, config.transitionsWithOptionalReason],
  )
  const onCancel = useCallback(
    (id: string) => {
      if (latest.current.syncingRowIds.has(id) || isRowLocked(id)) return
      const from = latest.current.rowIdToStatus.get(id) ?? 'pending'
      const warningBody = latest.current.getWarningBody?.(from, 'cancelled')
      setDialog({
        target: 'cancelled',
        optional: true,
        warningBody,
        commit: async (reason) => { await transition(id, from, 'cancelled', reason) },
      })
    },
    [transition],
  )
  const onFocusSearch = useCallback(() => searchRef.current?.focus(), [])

  const onToggleSelect = useCallback(
    (id: string) => {
      if (latest.current.syncingRowIds.has(id)) return
      if (!bulkMode) return
      // Same as the checkbox: a row of a section outside "Select all matching" is never part of that selection.
      if (latest.current.outsideSelectAllIds?.has(id)) return
      const kind = latest.current.rowIdToStatus.get(id) ?? ''
      toggle(id, kind)
    },
    [bulkMode, toggle],
  )

  const TitleTag = config.titleAs ?? 'h1'

  return (
    <SwipeRowProvider>
    <div className="space-y-3">
      {config.tabs && <ShellTabs tabs={config.tabs} />}

      <div className="flex flex-col gap-3 md:flex-row md:items-start md:justify-between">
        <div className="md:shrink-0">
          <TitleTag className="text-xl font-semibold text-gray-900">{config.title}</TitleTag>
          {config.subtitle && (
            <p className="text-sm text-gray-500 mt-1">{config.subtitle}</p>
          )}
        </div>
        <div className="flex flex-wrap items-center gap-2 md:min-w-0 md:justify-end">
          {/* Mobile-only "Sort" dropdown — the card view has no column headers,
              so this gives phone users the same A–Z control the desktop table
              headers provide. Renders only when the parent wired sorting. */}
          {sortCommit && (
            <MobileSortControl
              columns={config.columns}
              sort={sort}
              onSortCommit={sortCommit}
            />
          )}
          {(config.mobileViewToggle || config.mapView || config.desktopCardView) && (
            // Desktop-visible when a Map view or desktopCardView exists (Cards / Table / Map).
            // Without either this stays the mobile-only Cards / Table toggle (md:hidden)
            // so the sibling queue pages are completely unchanged on desktop.
            // TAP_MD on each segment, matching components/ui/ViewToggle — this
            // shell's own copy of that control was 32px (measured, WebKit @
            // iPhone 13). Without a mapView/desktopCardView the whole group is
            // `md:hidden`, i.e. thumb-ONLY by definition, and it is the single
            // way a phone reaches the table view at all; with one, TAP_MD
            // reverts at `md` so desktop is byte-for-byte unchanged.
            <div className={`${config.mapView || config.desktopCardView ? '' : 'md:hidden '}inline-flex rounded-md border border-gray-300 overflow-hidden`} role="group" aria-label="View mode">
              {(config.mobileViewToggle || config.desktopCardView) && (
                <button type="button" onClick={() => updateViewMode('card')} aria-pressed={viewMode === 'card'}
                  className={`${config.desktopCardView ? '' : 'md:hidden '}inline-flex items-center px-2.5 py-1.5 text-sm font-medium ${TAP_MD} ${viewMode === 'card' ? 'bg-gray-900 text-white' : 'bg-white text-gray-700'}`}>Cards</button>
              )}
              <button type="button" onClick={() => updateViewMode('table')} aria-pressed={viewMode === 'table'}
                className={`inline-flex items-center px-2.5 py-1.5 text-sm font-medium ${TAP_MD} ${config.desktopCardView ? 'border-l border-gray-300' : config.mobileViewToggle ? 'border-l border-gray-300 md:border-l-0' : ''} ${viewMode === 'table' ? 'bg-gray-900 text-white' : 'bg-white text-gray-700'}`}>Table</button>
              {config.mapView && (
                <button type="button" onClick={() => updateViewMode('map')} aria-pressed={viewMode === 'map'}
                  className={`inline-flex items-center px-2.5 py-1.5 text-sm font-medium border-l border-gray-300 ${TAP_MD} ${viewMode === 'map' ? 'bg-gray-900 text-white' : 'bg-white text-gray-700'}`}>Map</button>
              )}
            </div>
          )}
          {config.desktopCardView && viewMode === 'card' && (
            <CardColumnsControl value={cardColumns} onChange={setCardColumns} />
          )}
          {/* Desktop card-view sort. Mobile uses MobileSortControl above (md:hidden);
              this is the desktop counterpart, so keep it desktop-only to avoid two
              sort controls stacking on phones in card view. */}
          {config.desktopCardView && viewMode === 'card' && sortCommit && sortOptions.length > 0 && (
            <span className="hidden md:contents">
              <SortControl options={sortOptions} sort={sort ?? null} onSortCommit={sortCommit} busy={isSorting} />
            </span>
          )}
          {config.savedViews && (
            <SavedViews storageKey={config.storageKey ?? config.title} onApplyHref={onSavedViewApply} />
          )}
          {config.columnControls && (
            <ColumnControls
              columns={applyColumnOrder(config.columns, colPrefs.order).map((c) => ({
                id: c.id,
                label: typeof c.label === 'string' ? c.label : c.id,
                nonHideable: c.nonHideable,
              }))}
              value={colPrefs}
              onChange={updateColPrefs}
              dense={dense}
              onDenseChange={setDensityPref}
            />
          )}
          {config.headerAction}
        </div>
      </div>

      {config.resultSummary && (
        <ResultSummary
          sectionTotals={config.resultSummary.sectionTotals}
          activeFilters={config.resultSummary.activeFilters}
          clearAllHref={config.resultSummary.clearAllHref}
          noun={config.resultSummary.noun}
          grandTotal={config.resultSummary.grandTotal}
          incomplete={config.resultSummary.incomplete}
          onClearAll={config.resultSummary.onClearAll}
          onBeforeClear={(key) => { if (key === 'q' || key === 'all') searchResetRef.current?.() }}
        />
      )}

      <FilterBar
        {...config.filterConfig}
        activePillId={activePillId}
        onPillClick={onPillCommit}
        searchValue={searchValue}
        onSearchChange={(v) => startFiltering(() => onSearchCommit(v))}
        loading={isFiltering}
        activeFilterCount={activeFilterCount}
        detachmentId={detachmentId}
        onDetachmentChange={onDetachmentCommit}
        inputRef={searchRef}
        searchResetRef={searchResetRef}
      />

      {config.metricConfig && <SLAMetricStrip metrics={config.metricConfig.metrics} />}

      {/* Full-width filter band between the metrics and the sections (Training
          Dashboard's module chips). Hidden in map view — it filters the table. */}
      {config.preSectionsSlot && !(config.mapView && viewMode === 'map') && config.preSectionsSlot}

      {config.mapView && viewMode === 'map' ? (
        // Map view replaces the status sections entirely. It owns its own data
        // fetch (all filtered rows, lazy) via the URL filters passed here.
        config.mapView.render({ serializedFilter: Object.fromEntries(searchParams.entries()) as SerializedFilter })
      ) : (
        // Where a status change sends focus when its row left the list or became
        // terminal (StatusInlineSelect restoreAfterCommit). space-y-3 keeps the
        // parent's section spacing now that the sections share one child.
        <div data-queue-focus-fallback="" tabIndex={-1} className="space-y-3 outline-none">
          {(() => {
            // Render a group divider whenever a section's groupLabel changes from
            // the previously-rendered section's. Sections with no groupLabel keep
            // the flat layout (no divider ever emitted). Local mutable `prevGroup`
            // is fine — this IIFE runs synchronously within one render pass.
            let prevGroup: string | undefined
            return displaySections.map((s) => {
              const group = s.taxonomy.groupLabel
              const showDivider = group != null && group !== prevGroup
              prevGroup = group
              return (
                <Fragment key={s.taxonomy.id}>
                  {showDivider && (
                    <h2 className="mt-6 mb-1 flex items-center gap-2 text-xs font-semibold uppercase tracking-wide text-gray-500">
                      <span>{group}</span>
                      <span className="h-px flex-1 bg-gray-200" aria-hidden="true" />
                    </h2>
                  )}
                  <StatusSection
                    taxonomy={s.taxonomy}
                    rows={s.rows}
                    totalRows={s.totalRows}
                    loadFailed={s.loadFailed}
                    page={s.page}
                    perPage={s.perPage}
                    prevHref={s.prevHref}
                    nextHref={s.nextHref}
                    onPerPageChange={onPerPageCommit}
                    perPageOptions={config.perPageOptions}
                    alwaysShowPagination={config.alwaysShowPagination}
                    columns={effectiveColumns}
                    dense={dense}
                    mobileFields={config.mobileFields}
                    getRowId={getRowId}
                    getRowKind={getRowKind}
                    hasFilters={
                      !!(searchValue || activePillId || detachmentId) ||
                      (config.resultSummary?.activeFilters.length ?? 0) > 0
                    }
                    clearFiltersHref={clearFiltersHref}
                    onClearFilters={onClearFilters && (() => { searchResetRef.current?.(); onClearFilters() })}
                    focusedRowId={focusedRowId}
                    renderStatus={renderStatus}
                    onChipClick={onChipClick}
                    onQuickFile={onQuickFile}
                    canEdit={canEdit}
                    canActOnAutoFiledResignation={canActOnAutoFiledResignation}
                    headerRight={config.renderSectionHeaderRight?.(s.taxonomy.id)}
                    rowRegions={config.rowRegions}
                    sort={sort}
                    onSortCommit={sortCommit}
                    busy={rowsBusy}
                    syncingRowIds={syncingRowIds}
                    expandedContent={config.expandedContent}
                    tableMinWidth={config.tableMinWidth}
                    fixedTableLayout={config.fixedTableLayout}
                    mobileView={viewMode === 'table' ? 'table' : 'card'}
                    desktopView={config.desktopCardView && viewMode === 'card' ? 'card' : 'table'}
                    cardColumns={cardColumns}
                    freezeColumns={config.freezeColumns}
                    swipeActions={config.swipeActions}
                    onSwipeAction={dispatchSwipe}
                    onPageNavigate={onPageNavigate}
                    onCollapsedChange={onSectionFolded}
                  />
                </Fragment>
              )
            })
          })()}
        </div>
      )}

      {config.bulkActions?.enabled && bulkMode && (effectiveCount > 0 || bulkRunActive) && (
        <>
          {effectiveCount > 0 && (
            <SelectAllMatchingBanner
              selectionMode={selectionMode}
              pickedCount={count}
              effectiveCount={effectiveCount}
              selectAllMatching={config.bulkActions.selectAllMatching}
              onEnterFilterMode={enterFilterMode}
              onExit={exitFilterMode}
            />
          )}
          {/* The bar below is fixed to the viewport bottom: without room under the in-flow content, a banner (or last
              row / pager) at the very end of a long page can never scroll clear of it, and the bar swallows the click. */}
          <div aria-hidden="true" data-testid="bulk-bar-spacer" className="h-[calc(5rem+env(safe-area-inset-bottom))]" />
          <BulkActionBar
            count={effectiveCount}
            selection={buildSelection()}
            selectionMode={selectionMode}
            kinds={kinds}
            actions={config.bulkActions.actions}
            selectAllMatching={config.bulkActions.selectAllMatching ?? null}
            onClear={clear}
            onUndo={config.bulkActions.onUndo}
            onRunActiveChange={setBulkRunActive}
          />
        </>
      )}

      <FlagWithReasonDialog
        open={!!dialog}
        target={dialog?.target ?? null}
        optional={dialog?.optional ?? false}
        warningBody={dialog?.warningBody}
        onCancel={() => setDialog(null)}
        onConfirm={(reason) => {
          // Close-then-sync (spec §3): close immediately; the commit (which now
          // routes through runOptimistic) relocates the row + settles in the bg.
          const commit = dialog?.commit
          setDialog(null)
          void commit?.(reason)
        }}
      />

      {config.keyboardShortcuts && (
        <KeyboardShortcutLayer
          enabled
          rowIds={keyboardRowIds}
          focusedRowId={keyboardFocusedRowId}
          onFocusRow={setFocusedRowId}
          onApprove={onApprove}
          onFlag={onFlag}
          onCancel={onCancel}
          onFocusSearch={onFocusSearch}
          onToggleSelect={onToggleSelect}
        />
      )}
    </div>
    </SwipeRowProvider>
  )
}

function MaybeOptimisticProvider({ children }: { children: React.ReactNode }) {
  // Use an existing provider if one is mounted above (Manpower Deviation wraps
  // shell + its external dialogs in one provider); otherwise mount our own so
  // GM / GR get the layer with zero extra wiring (spec §4.1 provider lifting).
  const existing = useQueueOptimistic()
  if (existing) return <>{children}</>
  return <QueueOptimisticProvider>{children}</QueueOptimisticProvider>
}

export default function QueuePageShell<TRow>(props: Props<TRow> & { bulkMode?: boolean }) {
  return (
    <BulkSelectionProvider bulkMode={!!props.bulkMode}>
      <MaybeOptimisticProvider>
        <ShellInner {...props} />
      </MaybeOptimisticProvider>
    </BulkSelectionProvider>
  )
}

// Re-export the dialog-target type so client wrappers can supply a
// `renderStatus` that integrates with the shell's reason-dialog flow without
// duplicating the type.
export type { StatusTone } from './tokens'
