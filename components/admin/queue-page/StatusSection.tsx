// components/admin/queue-page/StatusSection.tsx
//
// One section per status taxonomy entry. Renders:
//   - collapsible header with the status pill + count
//   - table (desktop) OR mobile-card list (mobile) of rows
//   - PaginationFooter
//   - EmptyStateHero when zero rows for this section
//
// The desktop table is rendered here directly using the columns from
// QueuePageConfig. Mobile uses MobileCard with the parent's mobileFields.

'use client'

import { Fragment, useCallback, useEffect, useRef, useState, useTransition } from 'react'
import { usePathname, useRouter, useSearchParams } from 'next/navigation'
import { densityPadY } from '@/lib/ui/density'
import { useSafeRefresh } from '@/lib/ui/safe-refresh'
import StatusPill from './StatusPill'
import { STATUS_SECTION_TONES } from './tokens'
import MobileCard from '@/components/cards/MobileCard'
import PaginationFooter from './PaginationFooter'
import SortIndicator from './SortIndicator'
import EmptyStateHero from './EmptyStateHero'
import { useBulkSelection } from './BulkSelectionContext'
import { CARD_GRID_CLASS } from '@/lib/use-card-columns'
import { SwipeActionsRow } from './SwipeActionsRow'
import { TAP_MD, TAP_ICON_MD, TAP_SLOP_MD } from '@/lib/ui/tap-target'
import type { ColumnDef, MobileFieldsConfig, MobileFieldsContext, QueuePageConfig, StatusTaxonomyEntry, SwipeAction } from './types'

type Props<TRow> = {
  taxonomy: StatusTaxonomyEntry
  rows: TRow[]
  totalRows: number
  /** The section's read failed: say so instead of the empty-state hero (zero rows would read as "nothing here"). */
  loadFailed?: boolean
  page: number
  perPage: number
  prevHref: string | null
  nextHref: string | null
  onPerPageChange: (n: number) => void
  /** Forwarded `config.perPageOptions`; unset = the footer's default choices. */
  perPageOptions?: number[]
  /** Forwarded `config.alwaysShowPagination`. */
  alwaysShowPagination?: boolean
  columns: ColumnDef<TRow>[]
  mobileFields: MobileFieldsConfig<TRow>
  getRowId: (row: TRow) => string
  /** Required when bulkMode is on — supplies the row's `kind` for
   *  BulkActionBar's `incompatibleKinds` gating. */
  getRowKind?: (row: TRow) => string
  hasFilters: boolean
  clearFiltersHref?: string
  /**
   * Optional client-side "Clear filters" handler forwarded to EmptyStateHero.
   * When supplied, the empty-state's Clear filters affordance calls this
   * instead of navigating `clearFiltersHref` — lets a consumer that filters
   * client-side (shallow History-API URL, no RSC round-trip) reset its own
   * state directly. Omitting it preserves the existing `<a href>` behavior.
   */
  onClearFilters?: () => void
  focusedRowId?: string | null
  onRowClick?: (row: TRow) => void
  /**
   * Optional override for the status column's render. When provided, any
   * column with `id === 'status'` uses this renderer instead of its own
   * `render`. Lets the consumer plug in an interactive widget (e.g.,
   * StatusInlineSelect) without altering the column definition. Backward-
   * compatible: omitting this preserves the static-pill behavior.
   */
  renderStatus?: (row: TRow) => React.ReactNode
  /** Optional quick-file handler threaded from the shell. Bundled with
   *  `renderStatus` into the per-row ctx handed to column + card renderers. */
  onChipClick?: MobileFieldsContext<TRow>['onChipClick']
  /** Optional row-menu quick-file handler, bundled into the per-row ctx like `onChipClick`. */
  onQuickFile?: MobileFieldsContext<TRow>['onQuickFile']
  /** Classification axis threaded from the shell. Bundled into the per-row
   *  ctx so a renderer can put a nested widget into read-only mode. */
  canEdit?: MobileFieldsContext<TRow>['canEdit']
  /** Threaded from the shell into the per-row ctx, like `canEdit`. */
  canActOnAutoFiledResignation?: MobileFieldsContext<TRow>['canActOnAutoFiledResignation']
  /**
   * Optional content rendered on the right side of the section header,
   * opposite the section title + count. Used for section-scoped filters
   * (e.g., the Acknowledged-only date range filter on Guard Movement).
   * Omit for sections that don't need a header widget.
   */
  headerRight?: React.ReactNode
  /** Forwarded `config.rowRegions`: per-row lead-in node above a row + muted styling. */
  rowRegions?: QueuePageConfig<TRow>['rowRegions']
  /**
   * Current sort state forwarded from the shell. Used to render the active
   * chevron on the matching sortable column. Optional — omit for consumers
   * that don't support sorting.
   */
  sort?: { key: string; dir: 'asc' | 'desc' } | null
  /**
   * Called when the user clicks a sortable column header. `key` and `dir`
   * are null when cycling back to "unsorted". Optional — omit for non-sorting
   * consumers.
   */
  onSortCommit?: (key: string | null, dir: 'asc' | 'desc' | null) => void
  /**
   * When true, the section's rows are dimmed + made non-interactive to signal
   * an in-flight server re-render (sort / filter). Threaded from the shell's
   * navigation transition. Optional — omit for static consumers.
   */
  busy?: boolean
  /**
   * Optional Gmail-style inline row expansion. When provided, clicking a
   * row toggles an expanded panel below it carrying `expandedContent(row)`.
   * URL-persisted via `?row=<id>`; only one row can be expanded at a time
   * across the page. When set, this takes precedence over `onRowClick`.
   */
  expandedContent?: (row: TRow) => React.ReactNode
  /** Optional CSS min-width for the desktop table (e.g. '1280px'). When set,
   *  columns won't collapse and the wrapper's overflow-x-auto kicks in on
   *  narrower viewports. */
  tableMinWidth?: string
  /** When true, the desktop table uses `table-layout: fixed` (md+) with a
   *  shared <colgroup> built from each column's `width`, so every section's
   *  columns line up identically. Mobile (w-max) stays auto-layout. */
  fixedTableLayout?: boolean
  /** Compact row density (smaller vertical padding). From the Columns control. */
  dense?: boolean
  /** Controls mobile rendering mode. 'card' (default) shows the MobileCard list;
   *  'table' shows the horizontally-scrollable table on mobile too.
   *  Desktop is always the table regardless of this value. */
  mobileView?: 'card' | 'table'
  /** Desktop rendering mode. 'table' (default) keeps the desktop <table>;
   *  'card' renders the card grid on desktop too (set by the shell when
   *  desktopCardView is on and the active view is 'card'). */
  desktopView?: 'card' | 'table'
  /** Desktop card-grid column count (1–3). Ignored unless desktopView==='card'. */
  cardColumns?: import('@/lib/use-card-columns').CardCols
  /** Freeze the first N data columns to the left on horizontal scroll (the
   *  select-all checkbox column, when present, freezes alongside them). */
  freezeColumns?: number
  /** Ids of rows that are optimistically syncing (an in-flight single-row
   *  transition placed them here provisionally). Each such row is dimmed,
   *  pulsing, non-interactive, and aria-busy in both render paths — composes
   *  with the section-wide `busy` treatment. (spec §4.3) */
  syncingRowIds?: Set<string>
  /** Per-row swipe actions (mobile only). Omit → no swipe. */
  swipeActions?: (row: TRow) => SwipeAction[]
  /** Dispatch a tapped swipe action for a row. */
  onSwipeAction?: (rowId: string, action: SwipeAction) => void
  /**
   * Optional override for prev/next page navigation. When supplied, the
   * section calls this directly with the target href INSTEAD of wrapping
   * `router.push` in a transition — the parent owns navigation entirely
   * (e.g. a client-side filtered page doing a shallow `history.pushState`
   * URL update). There's no RSC round-trip to dim the rows for in that case,
   * so no transition is started. Omitting this preserves the existing
   * `startPaging(() => router.push(href, { scroll: false }))` behavior.
   */
  onPageNavigate?: (href: string) => void
  /** Reports the section's fold state (on mount and on every change) so the shell can keep j/k/c/f off rows that are
   *  folded out of sight. Omitted → nothing is reported. */
  onCollapsedChange?: (sectionId: string, collapsed: boolean) => void
}

export default function StatusSection<TRow>(props: Props<TRow>) {
  const {
    taxonomy, rows, totalRows, loadFailed, page, perPage, prevHref, nextHref,
    onPerPageChange, perPageOptions, alwaysShowPagination, columns, mobileFields, getRowId, getRowKind, hasFilters,
    clearFiltersHref, onClearFilters, focusedRowId, onRowClick, renderStatus, onChipClick, onQuickFile, canEdit, canActOnAutoFiledResignation, headerRight, rowRegions,
    sort, onSortCommit, busy, expandedContent, tableMinWidth, fixedTableLayout, dense,
    mobileView = 'card', desktopView = 'table', cardColumns = 2, freezeColumns,
    syncingRowIds, swipeActions, onSwipeAction, onPageNavigate, onCollapsedChange,
  } = props

  // Local pending state for prev/next pagination — server-side hrefs that
  // round-trip. Wrapping the push in a transition lets us dim the rows (not
  // just the footer buttons) while the next page loads.
  const [isPaging, startPaging] = useTransition()

  // While a sort / filter / pagination navigation is in flight, dim the rows +
  // block clicks so the slow RSC re-render reads as "working" rather than
  // "frozen / ignored my click". `busy` (sort + filter) is threaded from the
  // shell; pagination is owned here. Pairs with the top progress bar.
  const rowsBusy = busy || isPaging
  const busyCls = rowsBusy ? 'opacity-50 pointer-events-none' : ''

  // Row-density padding (Compact rows toggle).
  const headPadY = densityPadY(dense ?? false, 'py-2')
  const cellPadY = densityPadY(dense ?? false, 'py-2.5')

  // Compute the next sort dir when the user clicks a sortable column header.
  // Cycle: unsorted → asc → desc → unsorted (null).
  function nextSortFor(key: string): { key: string; dir: 'asc' | 'desc' } | null {
    if (sort?.key !== key) return { key, dir: 'asc' }
    if (sort.dir === 'asc')  return { key, dir: 'desc' }
    return null  // desc → unsorted
  }

  function handleSortClick(key: string) {
    if (!onSortCommit) return
    const next = nextSortFor(key)
    onSortCommit(next?.key ?? null, next?.dir ?? null)
  }
  const [collapsed, setCollapsed] = useState(taxonomy.defaultCollapsed ?? false)
  // A page that changes the section's default fold (e.g. a link that points at this list) re-applies it; a user fold
  // survives every other re-render because the default itself did not change.
  const [seenDefault, setSeenDefault] = useState(taxonomy.defaultCollapsed ?? false)
  if ((taxonomy.defaultCollapsed ?? false) !== seenDefault) {
    setSeenDefault(taxonomy.defaultCollapsed ?? false)
    setCollapsed(taxonomy.defaultCollapsed ?? false)
  }
  useEffect(() => {
    onCollapsedChange?.(taxonomy.id, collapsed)
  }, [onCollapsedChange, taxonomy.id, collapsed])
  const sectionBodyId = `section-body-${taxonomy.id}`
  const pathname = usePathname()
  const searchParams = useSearchParams()
  const router = useRouter()
  const [isRefreshing, startRefresh] = useTransition()
  const safeRefresh = useSafeRefresh()
  // Prev/next navigation, owned here so the rows dim through the round-trip.
  // When the parent supplies `onPageNavigate` it owns navigation entirely (a
  // shallow History-API URL update for client-side filtering) — call it
  // directly and skip the transition, since there is no RSC round-trip to
  // dim the rows for. Falls back to the original router.push otherwise.
  const pagingNavigate = onPageNavigate
    ? onPageNavigate
    : (href: string) => startPaging(() => router.push(href, { scroll: false }))
  const { bulkMode, isSelected: isCtxSelected, toggle, setMany, selectionMode } = useBulkSelection()
  // A section outside "Select all matching" (taxonomy.outsideSelectAll) is not part of that selection: while it is active
  // its rows show unticked and have no checkbox (nothing to untick), so the count / bar only ever describe in-scope rows.
  const outsideSelectAll = selectionMode === 'filter' && taxonomy.outsideSelectAll === true
  const isSelected = (id: string) => !outsideSelectAll && isCtxSelected(id)
  // Sections may opt out of bulk selection (e.g. the terminal employee tier).
  const selectable = bulkMode && taxonomy.selectable !== false && !outsideSelectAll

  // ── Frozen leading columns ────────────────────────────────────────────────
  // Freeze the first N data columns (+ the select-all checkbox column when
  // present) to the left on horizontal scroll. The shell table is auto-layout,
  // so left offsets are measured at runtime from the header cell widths and
  // re-measured when columns / density / mobile mode / bulk mode change.
  const freezeLeadCount = freezeColumns ? (selectable ? 1 : 0) + freezeColumns : 0
  const tableRef = useRef<HTMLTableElement | null>(null)
  const [frozenLefts, setFrozenLefts] = useState<number[]>([])
  useEffect(() => {
    if (!freezeLeadCount) {
      setFrozenLefts([])
      return
    }
    const el = tableRef.current
    if (!el) return
    const measure = () => {
      const headCells = el.querySelectorAll('thead tr:first-child > th')
      const lefts: number[] = []
      let acc = 0
      for (let i = 0; i < freezeLeadCount && i < headCells.length; i++) {
        lefts.push(acc)
        acc += (headCells[i] as HTMLElement).offsetWidth
      }
      setFrozenLefts(lefts)
    }
    measure()
    const ro = new ResizeObserver(measure)
    ro.observe(el)
    return () => ro.disconnect()
  }, [freezeLeadCount, columns, rows.length, dense, mobileView, collapsed])

  // Sticky props for a leading cell at absolute index `ai` (0 = select column
  // when present, then data columns). `rowBg` lets body cells match the row's
  // hover/selected tint instead of a flat white that would break the stripe.
  function frozenCell(ai: number, header: boolean, rowBg?: string): {
    className: string
    style?: React.CSSProperties
  } {
    if (!freezeLeadCount || ai >= freezeLeadCount) return { className: '' }
    const isLast = ai === freezeLeadCount - 1
    const shadow = isLast ? 'shadow-[2px_0_4px_-2px_rgba(0,0,0,0.12)]' : ''
    const bg = header ? 'bg-gray-50' : (rowBg ?? 'bg-white group-hover:bg-gray-50')
    return {
      className: `sticky ${header ? 'z-30' : 'z-10'} ${bg} ${shadow}`,
      style: { left: frozenLefts[ai] ?? 0 },
    }
  }

  // Inline row expansion. Hydrated from `?row=` URL param on first render
  // for shareable / deep-linkable URLs, but mutations use
  // `history.replaceState` directly instead of `router.replace` to avoid
  // triggering a soft navigation. Row clicks shouldn't re-run the server
  // page (and re-run every server data fetch) just to flip which row's
  // expanded panel is visible — that's instant client-side state.
  const initialUrlRow = expandedContent ? (searchParams?.get('row') ?? null) : null
  const [expandedRowId, setExpandedRowId] = useState<string | null>(initialUrlRow)

  // Keep local state aligned with URL changes that come from outside the
  // section (deep-link nav, browser back/forward, another component pushing
  // a new URL). The dep on searchParams handles all of those.
  useEffect(() => {
    if (!expandedContent) return
    const fromUrl = searchParams?.get('row') ?? null
    setExpandedRowId((prev) => (prev === fromUrl ? prev : fromUrl))
  }, [expandedContent, searchParams])

  const toggleExpanded = useCallback(
    (rowId: string) => {
      if (!expandedContent) return
      const nextId = expandedRowId === rowId ? null : rowId
      // Side effects FIRST (outside any state-updater closure) so we don't
      // trip React's "no setState during render" guard via Next's URL
      // subscription. History API only — no router-level navigation, no
      // server re-fetch. URL persists for share / back-button.
      const params = new URLSearchParams(window.location.search)
      if (nextId) params.set('row', nextId)
      else params.delete('row')
      const qs = params.toString()
      const url = qs ? `${pathname}?${qs}` : pathname
      window.history.replaceState(null, '', url)
      setExpandedRowId(nextId)
    },
    [expandedContent, expandedRowId, pathname],
  )

  // Escape collapses the currently expanded row. Listener is attached
  // globally (window keydown) and only active when expansion is enabled.
  useEffect(() => {
    if (!expandedContent) return
    function handleKey(e: KeyboardEvent) {
      if (e.key !== 'Escape') return
      if (!expandedRowId) return
      // Escape inside an open dialog/alertdialog belongs to Radix (closes only that
      // overlay) — don't also collapse the expanded row behind it. Radix handles
      // Escape in a document CAPTURE listener, preventDefaults it and React flushes
      // the close before this window listener runs, so the open-dialog DOM query
      // alone finds nothing: also honour an Escape that was already consumed.
      if (e.defaultPrevented || document.querySelector('[role="dialog"][data-state="open"], [role="alertdialog"][data-state="open"]')) return
      const params = new URLSearchParams(window.location.search)
      params.delete('row')
      const qs = params.toString()
      const url = qs ? `${pathname}?${qs}` : pathname
      window.history.replaceState(null, '', url)
      setExpandedRowId(null)
    }
    window.addEventListener('keydown', handleKey)
    return () => window.removeEventListener('keydown', handleKey)
  }, [expandedContent, expandedRowId, pathname])

  // Scroll the freshly-expanded panel into view. Especially important on
  // mobile — tapping a card lower in the list expands the panel beneath it
  // but the panel content can be entirely offscreen. We look up the panel
  // by its known id (`row-panel-<id>` for the desktop table and
  // `row-card-panel-<id>` for the mobile card), then `scrollIntoView` with
  // block:'nearest' which only scrolls when needed (no jolt when the panel
  // is already visible). Honors prefers-reduced-motion via behavior:'smooth'
  // — Chrome/Safari fall back to instant when reduced-motion is on.
  useEffect(() => {
    if (!expandedContent || !expandedRowId) return
    const el =
      document.getElementById(`row-panel-${expandedRowId}`) ??
      document.getElementById(`row-card-panel-${expandedRowId}`)
    if (!el) return
    // Defer to next frame so the panel finishes mounting before we measure.
    const handle = requestAnimationFrame(() => {
      el.scrollIntoView({ block: 'nearest', behavior: 'smooth' })
    })
    return () => cancelAnimationFrame(handle)
  }, [expandedContent, expandedRowId])

  // Section-level select-all: when active, toggling adds/removes every row's
  // id from the bulk selection. Only meaningful when bulkMode is on.
  const allRowIds = rows.map((r) => getRowId(r))
  const allSelected = selectable && rows.length > 0 && allRowIds.every((id) => isSelected(id))
  function toggleSelectAll() {
    if (!getRowKind) return
    const entries: { id: string; kind: string }[] = rows.map((r) => ({ id: getRowId(r), kind: getRowKind(r) }))
    setMany(entries, !allSelected)
  }

  // Single row-context handed to both desktop column renderers (3rd arg) and
  // mobile card renderers. Mirrors how `renderStatus` was already threaded.
  const rowCtx: MobileFieldsContext<TRow> = { renderStatus, onChipClick, onQuickFile, canEdit, canActOnAutoFiledResignation }
  // Per-row context: the same, plus this row's expand state when the page opted into inline expansion (`expandedContent`).
  const ctxFor = (id: string, view: 'table' | 'card'): MobileFieldsContext<TRow> => expandedContent
    ? { ...rowCtx, expand: { open: id === expandedRowId, toggle: () => toggleExpanded(id), controlsId: view === 'table' ? `row-panel-${id}` : `row-card-panel-${id}` } }
    : rowCtx

  return (
    <section id={`queue-section-${taxonomy.id}`} className="mb-4 rounded-lg border border-gray-200 bg-white overflow-hidden scroll-mt-4">
      <header className={`flex flex-wrap items-center gap-x-3 gap-y-2 px-3 py-2 border-b border-gray-200 border-l-4 ${STATUS_SECTION_TONES[taxonomy.tone] ?? 'bg-gray-50 border-l-gray-300'}`}>
        <button
          type="button"
          onClick={() => setCollapsed((v) => !v)}
          aria-expanded={!collapsed}
          aria-controls={sectionBodyId}
          className={`flex items-center gap-2 text-sm font-medium text-gray-900 shrink-0 ${TAP_MD}`}
        >
          <span className="inline-block w-3 text-gray-500">{collapsed ? '▸' : '▾'}</span>
          <StatusPill tone={taxonomy.tone} label={taxonomy.label} definition={taxonomy.definition} />
          <span className="text-xs text-gray-500">({loadFailed ? '—' : totalRows})</span>
        </button>
        {/* Per-section refresh — the safe refresh (a ping probe, then router.refresh(); not silent: the user asked) so the server
            re-fetches this section's data (and the SLA RPC + tile counts
            alongside it, since they're parallel server fetches in page.tsx).
            Stays on the title row (top-right on mobile, far-right on desktop). */}
        <button
          type="button"
          onClick={() => startRefresh(async () => { await safeRefresh({ startTransition: startRefresh }) })}
          disabled={isRefreshing}
          title="Refresh this section"
          aria-label={`Refresh ${taxonomy.label.toLowerCase()} section`}
          className={`order-2 ml-auto inline-flex items-center justify-center p-1 rounded text-gray-400 hover:text-gray-700 transition-colors disabled:opacity-50 md:order-3 md:ml-0 ${TAP_ICON_MD}`}
        >
          <span aria-hidden="true" className={`inline-block ${isRefreshing ? 'animate-spin' : ''}`}>↻</span>
        </button>
        {/* Section-scoped controls (e.g. the date-range filter). On mobile it
            wraps to its own full-width row below the title; on desktop it sits
            inline, right-aligned, before the refresh button. */}
        {headerRight && (
          <div className="order-3 w-full md:order-2 md:ml-auto md:w-auto">{headerRight}</div>
        )}
      </header>
      <div id={sectionBodyId}>
        {!collapsed && (
        <>
          {loadFailed ? (
            <div className="p-3">
              <p role="alert" className="rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-900">
                <strong>Couldn&apos;t load this section</strong> — reload the page.
              </p>
            </div>
          ) : totalRows === 0 ? (
            <div className="p-3">
              <EmptyStateHero
                hasFilters={hasFilters}
                clearFiltersHref={clearFiltersHref}
                onClearFilters={onClearFilters}
                emptyTitle={taxonomy.emptyTitle}
                emptyBody={taxonomy.emptyBody}
              />
            </div>
          ) : (
            <>
              {/* Desktop table — min-w lets the table outgrow the section
                  container so all columns stay readable; the wrapper's
                  overflow-x-auto handles narrower viewports. */}
              {/* max-h + overflow-auto makes this a scroll container so the
                  sticky <thead> actually sticks. 70dvh is taller than a
                  default 10-row page (no inner scroll in the common case) but
                  caps large per-page views (50/100) so the column labels stay
                  visible while scrolling the rows. */}
              <div aria-busy={rowsBusy} className={`${mobileView === 'table' ? 'block overflow-x-auto' : 'hidden'} ${desktopView === 'card' ? 'md:hidden' : 'md:block md:overflow-auto md:max-h-[70dvh]'} transition-opacity duration-150 ${busyCls}`}>
                {/* w-max on mobile table view lets columns keep their natural
                    width and scroll horizontally; md:w-full restores the
                    fill-container behavior on desktop. */}
                <table
                  ref={tableRef}
                  className={`text-sm w-max md:w-full ${fixedTableLayout ? 'md:table-fixed' : ''}`}
                  style={tableMinWidth ? { minWidth: tableMinWidth } : undefined}
                >
                  {/* Shared column geometry so every section's table lines its
                      columns up identically. Only authoritative under
                      md:table-fixed; on the mobile w-max/auto path the widths
                      act as hints. The leading <col> matches the select-all
                      checkbox column (w-8 = 2rem) when bulk mode is on. */}
                  {fixedTableLayout && (
                    <colgroup>
                      {selectable && <col style={{ width: '2rem' }} />}
                      {columns.map((c) => (
                        <col key={c.id} style={c.width ? { width: c.width } : undefined} />
                      ))}
                    </colgroup>
                  )}
                  <thead className="sticky top-0 z-20 text-xs uppercase text-gray-500 bg-gray-50 border-b border-gray-200">
                    <tr>
                      {selectable && (() => {
                        const fz = frozenCell(0, true)
                        return (
                        <th className={`w-8 px-2 py-2 ${fz.className}`} style={fz.style}>
                          <label className={`flex items-center justify-center min-h-[24px] min-w-[24px] cursor-pointer ${TAP_SLOP_MD}`}>
                            {/* tap-ok: the wrapping <label> carries TAP_SLOP_MD — a transparent 44px ::before over this box, without growing the w-8 select column the colgroup pins every section's table to */}
                            <input
                              type="checkbox"
                              aria-label={`Select all ${taxonomy.label.toLowerCase()} rows`}
                              checked={allSelected}
                              onChange={toggleSelectAll}
                              className="cursor-pointer"
                            />
                          </label>
                        </th>
                        )
                      })()}
                      {columns.map((c, ci) => {
                        const thClass = c.thClassName ?? c.className ?? ''
                        const fz = frozenCell((selectable ? 1 : 0) + ci, true)
                        if (c.sortable && onSortCommit) {
                          const sk = c.sortable.key
                          const isActive = sort?.key === sk
                          const labelText = typeof c.label === 'string' ? c.label : sk
                          const ariaSort = isActive ? (sort!.dir === 'asc' ? 'ascending' : 'descending') : 'none'
                          return (
                            <th key={c.id} aria-sort={ariaSort} className={`text-left px-3 ${headPadY} ${thClass} ${fz.className}`} style={fz.style}>
                              {/* TAP_MD, not a tap-ok opt-out: this header IS
                                  thumb-reachable. The table renders below `md`
                                  whenever the view toggle is on 'table' — which
                                  is also the SSR first paint, so a phone sees it
                                  before hydration regardless of the saved
                                  preference. Growing it moves no column: the
                                  widths come from the <colgroup> under
                                  `md:table-fixed`, and the mobile path is
                                  `w-max` auto layout, so only the header ROW
                                  gets taller. From `md` up it is byte-for-byte
                                  the 24px it has always been. */}
                              <button
                                type="button"
                                onClick={() => handleSortClick(sk)}
                                title={`Sort by ${labelText}`}
                                className={`group/sort -mx-1.5 px-1.5 py-1 inline-flex items-center gap-1 rounded text-xs uppercase font-semibold tracking-wide cursor-pointer transition-colors hover:bg-gray-100 hover:text-gray-900 focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-500 ${TAP_MD} ${isActive ? 'text-gray-900' : 'text-gray-500'}`}
                              >
                                {c.label}
                                <SortIndicator active={isActive} dir={sort?.dir ?? null} />
                              </button>
                            </th>
                          )
                        }
                        return (
                          <th key={c.id} className={`text-left px-3 ${headPadY} text-xs uppercase font-semibold tracking-wide text-gray-500 ${thClass} ${fz.className}`} style={fz.style}>{c.label}</th>
                        )
                      })}
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-gray-100">
                    {rows.map((row, rowIndex) => {
                      const id = getRowId(row)
                      const focused = id === focusedRowId
                      const selected = bulkMode && isSelected(id)
                      const expanded = expandedContent != null && id === expandedRowId
                      // expandedContent takes precedence over onRowClick —
                      // they should not both fire on the same row click.
                      const rowClickHandler = expandedContent
                        ? () => toggleExpanded(id)
                        : onRowClick
                          ? () => onRowClick(row)
                          : undefined
                      const isInteractive = !!rowClickHandler
                      const panelId = `row-panel-${id}`
                      const colSpan = columns.length + (selectable ? 1 : 0)
                      const syncing = syncingRowIds?.has(id) ?? false
                      // Per-row syncing dim. Gated behind !rowsBusy so it doesn't
                      // stack opacity-50 on top of the section-wide busy dim
                      // (→ 0.25). aria-busy below stays accurate regardless.
                      const syncCls = syncing && !rowsBusy ? 'opacity-50 motion-safe:animate-pulse pointer-events-none' : ''
                      return (
                        <Fragment key={id}>
                          {rowRegions?.leadIn?.(row, 'table', colSpan)}
                          <tr
                            // tap-ok: the target is the whole row, not a control in
                            // it. A <tr> has no box to grow — `min-height` on a
                            // table-row is advisory and loses to the cells' own
                            // content — and the row is already far over 44px from
                            // `cellPadY` plus multi-line cell content: #1004 measured
                            // these same rows at 78-86px on an iPhone 13. The controls
                            // INSIDE the row (checkbox label, status select, Actions
                            // menu) are sized individually and stopPropagation.
                            data-row-focus={id}
                            aria-busy={syncing || undefined}
                            className={`group align-top ${selected ? 'bg-blue-50' : focused ? 'bg-blue-50' : isInteractive ? 'hover:bg-gray-50' : ''} ${isInteractive ? 'cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-blue-500' : ''} ${syncCls} ${rowRegions?.muted?.(row) ? 'opacity-60' : ''}`}
                            tabIndex={isInteractive ? 0 : undefined}
                            onClick={
                              rowClickHandler
                                ? (e) => {
                                    // Clicks on interactive controls inside the row
                                    // (Edit/View/Name links, the status <select>, the
                                    // Actions menu, checkboxes) must do their own thing
                                    // — not toggle the row's expansion panel. Without
                                    // this guard the whole-row onClick swallows those
                                    // clicks (e.g. "Edit" just expanded the row).
                                    if ((e.target as HTMLElement).closest('a, button, select, input, textarea, label, [role="button"], [role="menuitem"]')) return
                                    rowClickHandler()
                                  }
                                : undefined
                            }
                            onKeyDown={
                              rowClickHandler
                                ? (e) => {
                                    if (e.key !== 'Enter' && e.key !== ' ') return
                                    // Same interactive-child guard as onClick above.
                                    if ((e.target as HTMLElement).closest('a, button, select, input, textarea, label, [role="button"], [role="menuitem"]')) return
                                    e.preventDefault()
                                    rowClickHandler()
                                  }
                                : undefined
                            }
                            aria-expanded={expandedContent ? expanded : undefined}
                            aria-controls={expandedContent ? panelId : undefined}
                          >
                            {(() => {
                              const rowBg = selected || focused
                                ? 'bg-blue-50'
                                : undefined
                              return (
                                <>
                                  {selectable && (() => {
                                    const fz = frozenCell(0, false, rowBg)
                                    return (
                                      <td className={`w-8 px-2 py-2.5 ${fz.className}`} style={fz.style} onClick={(e) => e.stopPropagation()}>
                                        <label className={`flex items-center justify-center min-h-[24px] min-w-[24px] cursor-pointer ${TAP_SLOP_MD}`}>
                                          {/* tap-ok: the wrapping <label> carries TAP_SLOP_MD — this cell must stay 16px wide to line up with the select-all header above it */}
                                          <input
                                            type="checkbox"
                                            aria-label={`Select row ${id}`}
                                            checked={!!selected}
                                            onChange={() => getRowKind && toggle(id, getRowKind(row))}
                                            className="cursor-pointer"
                                          />
                                        </label>
                                      </td>
                                    )
                                  })()}
                                  {columns.map((c, ci) => {
                                    const fz = frozenCell((selectable ? 1 : 0) + ci, false, rowBg)
                                    return (
                                      <td key={c.id} className={`px-3 ${cellPadY} ${c.className ?? ''} ${fz.className}`} style={fz.style}>
                                        {c.id === 'status' && renderStatus ? renderStatus(row) : c.render(row, rowIndex, ctxFor(id, 'table'))}
                                      </td>
                                    )
                                  })}
                                </>
                              )
                            })()}
                          </tr>
                          {expanded && expandedContent && (
                            <tr className="bg-gray-50">
                              <td
                                colSpan={colSpan}
                                className="px-3 py-3 border-l-2 border-blue-300 motion-safe:animate-in motion-safe:fade-in motion-safe:slide-in-from-top-1 motion-safe:duration-200"
                                id={panelId}
                                role="region"
                                aria-label="Row details"
                              >
                                {expandedContent(row)}
                              </td>
                            </tr>
                          )}
                        </Fragment>
                      )
                    })}
                  </tbody>
                </table>
              </div>
              {/* Card list — phones (always single column) + desktop when the
                  shell selects card view. Multi-column grid on desktop via the
                  user's CardColumnsControl. items-start so an expanded card
                  doesn't stretch its row neighbour. */}
              <div
                aria-busy={rowsBusy}
                className={`${mobileView === 'table' ? 'hidden ' : ''}${
                  desktopView === 'card' ? 'md:grid' : 'md:hidden'
                } grid grid-cols-1 ${CARD_GRID_CLASS[cardColumns]} items-start gap-2 p-2 transition-opacity duration-150 ${busyCls}`}
              >
                {rows.map((row, index) => {
                  const id = getRowId(row)
                  const selected = bulkMode && isSelected(id)
                  const expanded = expandedContent != null && id === expandedRowId
                  const syncing = syncingRowIds?.has(id) ?? false
                  const sActions = swipeActions?.(row) ?? []
                  const card = (
                    <MobileCard
                      rowId={id}
                      avatar={mobileFields.avatar?.(row)}
                      primary={mobileFields.primary(row, ctxFor(id, 'card'))}
                      secondary={mobileFields.secondary(row, ctxFor(id, 'card'))}
                      body={mobileFields.body?.(row, ctxFor(id, 'card'))}
                      footer={mobileFields.footer?.(row, ctxFor(id, 'card'))}
                      focused={id === focusedRowId}
                      actions={mobileFields.actions?.(row, ctxFor(id, 'card'))}
                      onClick={
                        expandedContent
                          ? undefined
                          : onRowClick
                            ? () => onRowClick(row)
                            : undefined
                      }
                      expandedContent={
                        expandedContent ? expandedContent(row) : undefined
                      }
                      isExpanded={expanded}
                      onToggleExpand={
                        expandedContent ? () => toggleExpanded(id) : undefined
                      }
                    />
                  )
                  return (
                    <Fragment key={id}>
                    {rowRegions?.leadIn?.(row, 'card', 1)}
                    <div
                      data-card-id={id}
                      aria-busy={syncing || undefined}
                      className={`flex items-start gap-2 ${syncing && !rowsBusy ? 'opacity-50 motion-safe:animate-pulse pointer-events-none' : ''} ${rowRegions?.muted?.(row) ? 'opacity-60' : ''}`}
                    >
                      {selectable && (
                        /* A real 44px box here, NOT the TAP_SLOP_MD the two table
                           checkboxes use. The slop centres its 44px square on the
                           label, and `mt-3` puts that centre only 24px below the
                           card's top edge — so the square pokes 22px upward, past
                           the card, and WebKit's touch adjustment then pulls taps
                           out of the card ABOVE into this checkbox. Measured: a tap
                           4px inside the previous card selected THIS row. A real
                           box starts where `mt-3` puts it and has no overhang.
                           Cost is 20px of card width on a 390px phone. */
                        <label className={`mt-3 flex items-center justify-center cursor-pointer ${TAP_ICON_MD}`}>
                          {/* tap-ok: the wrapping <label> carries TAP_ICON_MD — a tap anywhere in the 44px box forwards to this checkbox */}
                          <input
                            type="checkbox"
                            aria-label={`Select row ${id}`}
                            checked={!!selected}
                            onChange={() => getRowKind && toggle(id, getRowKind(row))}
                            className="cursor-pointer"
                          />
                        </label>
                      )}
                      <div className="flex-1 min-w-0">
                        {sActions.length > 0 && onSwipeAction ? (
                          <SwipeActionsRow
                            rowId={id}
                            actions={sActions}
                            isFirst={index === 0}
                            disabled={syncing}
                            onAction={(a) => onSwipeAction(id, a)}
                          >
                            {card}
                          </SwipeActionsRow>
                        ) : (
                          card
                        )}
                      </div>
                    </div>
                    </Fragment>
                  )
                })}
              </div>
              <PaginationFooter
                page={page}
                perPage={perPage}
                total={totalRows}
                prevHref={prevHref}
                nextHref={nextHref}
                onPerPageChange={onPerPageChange}
                perPageOptions={perPageOptions}
                alwaysShow={alwaysShowPagination}
                onNavigate={pagingNavigate}
                busy={isPaging}
              />
            </>
          )}
        </>
      )}
      </div>
    </section>
  )
}
