// components/admin/queue-page/types.ts
//
// Shared types for the admin queue-page shell. Every consumer (Guard
// Request, Guard Movement) builds a typed QueuePageConfig<TRow> and
// passes it into <QueuePageShell>. Keeping TRow generic preserves type
// safety on column renderers and row actions.

import type { ReactNode } from 'react'
import type { StoreClosedInfo } from '@/lib/movements/closed-store'
import type { DetachmentSearchOpts } from '@/lib/detachment-search'
import type { StatusTone, MetricTone, ActionTone } from './tokens'
import type { BulkSelection, BulkResult, BulkUndo, BulkProgress, SelectAllMatchingConfig, SerializedFilter } from './bulk-selection'

export type StatusTaxonomyEntry = {
  id: string                 // matches the row's status field value (unless `status` is set)
  /** The row status this section holds, when it differs from `id` (a page
   *  that splits one status across several sections, e.g. Guard Movement's
   *  back-to-duty group). Absent ⇒ `id` is the status. Read via `sectionStatus`. */
  status?: string
  label: string
  tone: StatusTone
  /** Optional hover tooltip override. Defaults to the tone's generic
   *  STATUS_DEFINITIONS text — set this when a page reuses a tone for a
   *  different domain (e.g. the training dashboard reuses `flagged`/`info`)
   *  so the tooltip reads correctly instead of the movement-domain copy. */
  definition?: string
  /** Optional override for the section's zero-rows empty state (the
   *  UNFILTERED variant only — the filtered "No matches" copy is shared).
   *  Lets a section make its empty state meaningful (e.g. the DTR pending
   *  drill's unassigned section: empty = the data chore is DONE). */
  emptyTitle?: string
  emptyBody?: string
  defaultCollapsed?: boolean
  /** When false, this section renders no bulk-select checkboxes (header or
   *  per-row). Used to keep terminal-tier rows out of bulk selection. Default true. */
  selectable?: boolean
  /** Opt-in: while "Select all matching" is active this section's rows are NOT part of the selection (the consumer's
   *  resolver reads other sections only): no row shows ticked and none can be unticked, so the count and the bar stay
   *  true. Ids-mode selection of its rows is unchanged. Default false. */
  outsideSelectAll?: boolean
  /** Optional group heading. When a section's groupLabel differs from the
   *  previous rendered section's, the shell renders a group divider above it.
   *  Omit to keep the flat single-group layout (the 2 legacy consumers). */
  groupLabel?: string
}

/** The row status a section holds: `taxonomy.status`, else its `id`. */
export function sectionStatus(t: StatusTaxonomyEntry): string {
  return t.status ?? t.id
}

export type ColumnDef<TRow> = {
  id: string
  label: string
  /**
   * Cell renderer. Receives the row, its zero-based index within the section,
   * and an optional row-context (status override + quick-file handler) — the
   * same `MobileFieldsContext` the mobile card renderers get.
   */
  render: (row: TRow, index: number, ctx?: MobileFieldsContext<TRow>) => ReactNode
  className?: string
  /** Optional className applied to the <th>, separate from the cell class. */
  thClassName?: string
  /**
   * When present the column header renders as a sort-toggle button.
   * `key` is the URL param value passed to `onSortCommit` (e.g. 'movement',
   * 'detachment', 'start_date'). Omit for columns that can't be sorted
   * server-side (e.g. joined columns without a direct DB counterpart).
   *
   * `kind` only affects the mobile "Sort" dropdown's direction wording
   * (the MobileSortControl) — `text` → "A–Z / Z–A" (default), `date` →
   * "Newest / Oldest", `number` → "High–Low / Low–High". It does not change
   * the actual sort, which the consumer's query owns.
   *
   * `dirLabels` replaces that wording for a column whose order is neither
   * alphabetical nor numeric (e.g. a rank): "Copy (<asc label>)".
   */
  sortable?: { key: string; kind?: 'text' | 'date' | 'number'; dirLabels?: { asc: string; desc: string } }
  /**
   * When true, this column is always rendered regardless of the user's
   * hidden-set / localStorage prefs. It will not appear in the ColumnControls
   * toggle list, so users cannot accidentally hide it.
   *
   * Use for columns that must always be present for the page to function
   * correctly (e.g. an Actions column that is the sole path to row-level
   * operations). Default `undefined` / `false` → normal hideable behavior.
   */
  nonHideable?: boolean
  /**
   * Explicit CSS column width (e.g. '120px'), applied via a `<col>` element.
   * Only takes effect when the config sets `fixedTableLayout` — the shell then
   * renders a shared `<colgroup>` so every status section's table lines its
   * columns up identically (auto-layout tables size each section to its own
   * content, which drifts out of alignment). Leave undefined on exactly one
   * flexible column (e.g. Name) so it absorbs the remaining width.
   */
  width?: string
}

/** Minimal guard identity the shell hands back to a quick-file click handler.
 *  Structural subset of the movements module's `ModalGuard` — defined locally
 *  so the generic shell never imports from a feature module (avoids a
 *  shell → movements dependency cycle). */
export type QuickFileGuard = {
  id: string
  full_name: string
  guard_code: string
  guard_position: string
  detachment_id: string
}

/** Extra context the shell makes available to mobile-field and column renderers.
 *  Lets a config inject the interactive status widget into the card without
 *  duplicating renderStatus' dispatch / dialog wiring. */
export type MobileFieldsContext<TRow> = {
  /** Same callback the desktop status column uses (StatusInlineSelect under
   *  the hood) — undefined when the parent page didn't wire one. */
  renderStatus?: (row: TRow) => ReactNode
  /** When provided, a renderer may wrap an element (e.g. the movement chip)
   *  in a button that calls this to open the quick-file modal. Supplied by the
   *  consumer via the shell's `onChipClick` prop; renderers that don't need it
   *  ignore the field. */
  onChipClick?: (guard: QuickFileGuard, initialType: string) => void
  /** The row menu's "File a different movement" / "File a guard request": opens the quick-file modal for this guard.
   *  Supplied by the consumer via the shell's `onQuickFile` prop (same threading as `onChipClick`). */
  onQuickFile?: (guard: QuickFileGuard, kind: 'movement' | 'request') => void
  /** Whether the viewer may MUTATE this section (the RBAC classification
   *  axis — `canEditSection(access, key)`), so a renderer can put a nested
   *  widget of its own into read-only mode. Supplied by the consumer via the
   *  shell's `canEdit` prop. Undefined = the consumer didn't wire it; a
   *  renderer that cares should treat that as read-only (fail closed) rather
   *  than assume permission. */
  canEdit?: boolean
  /** Whether the viewer may act on a Resignation the nightly run filed (canActOnAutoFiledResignation), threaded like `canEdit` for the
   *  View sheet's Change Status block. Undefined = no (fail closed). */
  canActOnAutoFiledResignation?: boolean
  /** Opt-in: this row's inline-expansion state, so a column or card renderer can draw its own "Details" toggle. Present ONLY
   *  when the page set `expandedContent` (every other page sees no change). `controlsId` is the id of the shell's own panel:
   *  `row-panel-<id>` for the table row, `row-card-panel-<id>` for the card (the panel renders twice, so a renderer never builds
   *  a DOM id of its own from the row id). A control inside a card or row does not toggle it by itself; call `toggle`. */
  expand?: { open: boolean; toggle: () => void; controlsId: string }
}

export type MobileFieldsConfig<TRow> = {
  primary: (row: TRow, ctx?: MobileFieldsContext<TRow>) => ReactNode
  secondary: (row: TRow, ctx?: MobileFieldsContext<TRow>) => ReactNode
  /** Optional per-row Actions node rendered top-right of the mobile/desktop
   *  card (e.g. a `⋯` dropdown). Same (row, ctx) signature as the other
   *  renderers. Omit to render no card-level actions (Manpower Deviation). */
  actions?: (row: TRow, ctx?: MobileFieldsContext<TRow>) => ReactNode
  body?: (row: TRow, ctx?: MobileFieldsContext<TRow>) => ReactNode
  footer?: (row: TRow, ctx?: MobileFieldsContext<TRow>) => ReactNode
  /** Optional thumbnail (e.g. guard photo) rendered to the left of primary content. */
  avatar?: (row: TRow) => ReactNode
}

export type FilterBarConfig = {
  typePills?: { id: string; label: string; color?: string; count?: number }[]
  search?: { placeholder: string; defaultValue: string; label?: string }
  detachmentPicker?: {
    detLabel: string
    detSubLabel: string
    clearable: boolean
    /** Passed straight to the mounted DetachmentPicker's search. Default
     *  (omitted) = active-only (excludes terminated), per CLAUDE.md #9. The
     *  Records tab passes `{ activeOnly: false }` so its historical archive can
     *  still filter by terminated detachments (badged "TERMINATED" in results). */
    searchOpts?: DetachmentSearchOpts
    /** When set, the picker remembers recently-picked detachments (per-browser,
     *  keyed by this string) and offers them as one-tap chips. */
    recentKey?: string
  }
  extraSlots?: ReactNode
  /**
   * Desktop layout only. When true, the controls (detachment picker + search +
   * extraSlots) stack on their OWN row ABOVE the type pills, instead of sharing
   * one row (pills-left / controls-right). Used by Guard Requests so the
   * Detachment + Search inputs sit on top of the type pills.
   */
  controlsOnTop?: boolean
}

export type MetricCardSpec = {
  label: string
  value: string | number
  /** The figure could not be read: show "—" with a screen-reader "couldn't load", never the value. */
  unavailable?: boolean
  tone: MetricTone
  hint?: string
  /** Optional leading glyph (e.g. a Lucide icon element) shown beside the label. */
  icon?: ReactNode
  /** Optional trend delta chip — lit up by the analytics KPI strip when a
   *  comparison snapshot is available (PR7b). Other consumers omit this field;
   *  rendering is handled inside SLAMetricStrip. */
  delta?: import('./SLAMetricStrip').MetricDelta
}

export type SLAMetricConfig = {
  metrics: MetricCardSpec[]
}

export type RowAction = {
  label: string
  tone: ActionTone
  onClick: () => void | Promise<void>
  visibleWhen?: () => boolean
}

/**
 * One trailing (left-swipe) action revealed behind a mobile card on the queue
 * shell. Tapping it dispatches through the SAME path the inline pill / keyboard
 * layer use — no new write path. Provide exactly one of `to` / `onAct`:
 *  - `to` set    → the shell calls onTransition(row, from, to[, reason]),
 *                  opening FlagWithReasonDialog when `to` is in the page's
 *                  reason sets (required vs optional derived from
 *                  transitionsRequiringReason / transitionsWithOptionalReason —
 *                  the single source of truth; `needsReason` below is advisory).
 *  - `onAct` set → the shell calls onAct(rowId) verbatim. Escape hatch for
 *                  pages whose writes don't go through onTransition (Manpower
 *                  Deviation routes through ctx.setSingleAct + its note dialog).
 * (Sprint 10 PR1, spec §2.2.)
 */
export type SwipeAction = {
  /** Stable id (taxonomy target status or action id) — used as the React key. */
  id: string
  /** Button label shown in the revealed panel (verb, e.g. "Acknowledge"). */
  label: string
  /** Colour token — see tokens.ts ACTION_BUTTON_TONES. */
  tone: ActionTone
  /** Target status for the shell's onTransition dispatch. */
  to?: string
  /** Advisory hint that this target needs a reason. The shell still derives
   *  required-vs-optional from its reason sets, so this is documentation only. */
  needsReason?: boolean
  /** Escape hatch: when set, the shell calls this instead of onTransition. */
  onAct?: (rowId: string) => void
}

export type TransitionResult =
  | { ok: true }
  // `uncertain`: the action could not tell whether the change landed (house rule S) — the client repaints once.
  // `stale`: the row on screen is out of date (someone else already decided it); the client repaints once. A stale answer may still have written rows that were pending (a bulk concurrent change); those are audited.
  // `storeClosed`: the closed-store guard refused an undo (nothing changed); the Guard Movement client turns it into the
  // StoreClosedRevertDialog / a long toast and returns the quiet value (`suppressErrorToast`) to the shell.
  // `guardMovedOn`: a revert was stopped because the guard moved on (nothing changed); the same client opens GuardMovedOnDialog.
  | { ok: false; error: string; uncertain?: true; stale?: true; suppressErrorToast?: true; storeClosed?: StoreClosedInfo; licenceBlocked?: import('@/lib/movements/licence-gate').LicenceBlocked; guardMovedOn?: import('@/lib/movements/status-transitions').GuardMovedOnInfo }

export type AllowedTransitions = Record<string, string[]>

export type BulkAction = {
  label: string
  tone: ActionTone
  requiresReason?: boolean
  /** kinds for which this action is disabled. If any selected row has a
   *  kind in this set, the button is grayed out with a tooltip. */
  incompatibleKinds?: string[]
  /** Human-readable tooltip surfaced when the button is auto-disabled due
   *  to incompatibleKinds. Should explain WHY and WHAT the user can do
   *  (e.g., "Selection includes non-AO movements — deselect them"). */
  disabledReason?: string
  /** In filter mode the client cannot know the kinds of rows on other pages: skip the incompatibleKinds
   *  disable and let the server report skips. */
  filterModeEligibility?: 'server'
  /**
   * When true, clicking this action calls `onBulk(selection)` directly and the
   * consumer owns the entire confirm UX (its own dialog collecting extra
   * fields). The shell skips its built-in reason prompt / filter-confirm dialog
   * for this action — even in filter-mode. Resolve onBulk's BulkResult when the
   * consumer dialog commits; resolve `{ ok: true, cancelled: true }` on cancel (the shell then keeps the selection).
   */
  customConfirm?: boolean
  /**
   * Run the action against the resolved selection descriptor. ids-mode hands
   * a concrete id array; filter-mode hands {filter, excludedIds} so the server
   * re-resolves the set in one statement (never an N-UUID array — see
   * bulk-selection.ts). Returns a BulkResult; a bare `{ ok: true }` is valid
   * (legacy consumers), or include `applied`/`skipped`/`undo` for partial-
   * failure reporting + undo.
   *
   * Optional 3rd arg `progress`: a consumer that drives a long run itself (e.g. SA Payroll's
   * batched Approve) calls `progress.preparing()` during its setup step (the bar shows
   * "Preparing…"), then `progress(done, total)` with rows processed so far (the bar shows
   * "<progressLabel> done / total…"; a real total of 0 reads 0 / 0). Only actions that set
   * `progressLabel` receive it; every other consumer is called with exactly (selection, reason).
   */
  onBulk: (
    selection: BulkSelection,
    reason?: string,
    progress?: BulkProgress,
  ) => Promise<BulkResult>
  /** Opt-in to the progress readout: the verb shown ("Approving 60 / 240…"). Only an
   *  action that sets this is handed the `progress` callback. */
  progressLabel?: string
}

export type BulkActionConfig = {
  enabled: boolean
  actions: BulkAction[]
  /**
   * Opt-in: enables the "Select all N matching" escalation + filter-mode.
   * Omit (the 3 legacy consumers) → ids-mode only, no banner, behavior
   * identical to today. PR-A/PR-B wire this; dormant in PR-0b.
   */
  selectAllMatching?: SelectAllMatchingConfig
  /**
   * Optional undo handler. When a bulk action returns `{ ok: true, undo }`,
   * the result panel shows an Undo button that calls this with the token.
   */
  onUndo?: (undo: BulkUndo) => void | Promise<void>
}

export type CalendarBar = {
  rowId: string                // guard id, employee id, or detachment id
  startIso: string
  endIso: string               // inclusive; same as start for single-day
  label: string
  toneClass: string            // Tailwind bg class
  priority?: number            // higher wins when bars overlap on the same cell; default 0
  tooltip?: string             // full hover text; grid falls back to `${label} · ${iso}`
}

export type CalendarTabConfig = {
  rowAxis: 'guards' | 'months' | 'single'
  rows: { id: string; label: string; sublabel?: string; href?: string }[]
  days: string[]               // ISO date strings in column order
  bars: CalendarBar[]
  todayIso: string
}

/**
 * Tab rendered by the shell at the top of a queue page.
 *
 * Two flavors:
 *
 * - 'route' — each tab points at a different path. Active state is computed
 *    by checking whether the current pathname contains `activeWhen`. Used by
 *    surfaces where each tab is its own route (Tracker / Records / New Guards).
 *
 * - 'query' — every tab lives on the same path and is differentiated by a
 *    URL search-param value (typically `?tab=`). Active state comes from
 *    the param; `carryKeys` preserves filter state (q/det/per_page/…) across
 *    tab switches; anything not in `carryKeys` is dropped on switch so per-
 *    tab pagination / scope params reset naturally.
 */
export type RouteTab = { id: string; label: string; href: string; activeWhen: string }
export type QueryTab = { id: string; label: string }

export type TabsConfig =
  | { kind: 'route'; tabs: RouteTab[] }
  | {
      kind: 'query'
      /** URL search-param name (typically 'tab'). */
      param: string
      /** Tab definitions; `id` is the param value. */
      tabs: QueryTab[]
      /** Tab id used when the param is missing or unrecognized. */
      defaultTabId: string
      /** Search-param keys to preserve across tab switches. Everything else
       *  is dropped so per-tab scope state (pagination, etc.) resets. */
      carryKeys?: string[]
    }

export type SectionPayload<TRow> = {
  taxonomy: StatusTaxonomyEntry
  rows: TRow[]
  totalRows: number
  /** The section's read failed: it shows "couldn't load" instead of its empty-state hero. */
  loadFailed?: boolean
  page: number
  perPage: number
  prevHref: string | null
  nextHref: string | null
}

export type QueuePageConfig<TRow> = {
  title: string
  /** Heading tag for the title (default 'h1'). Use 'h2' when the shell is embedded under a page that already has its own h1. */
  titleAs?: 'h1' | 'h2'
  /** Optional one-line description rendered under the title. */
  subtitle?: string
  /**
   * Optional page-wide result summary line ("{N} matching · [filter chips] ·
   * Clear"), rendered between the header row and the FilterBar. The consumer
   * supplies the per-section totals and the active-filter chips (built in the
   * 'use client' wrapper so the clearHrefs are real URL strings). Omit to keep
   * the legacy no-summary layout (Guard Movement / Requests / Manpower Dev).
   */
  resultSummary?: {
    sectionTotals: number[]
    activeFilters: import('./result-summary').ActiveFilter[]
    clearAllHref: string
    noun?: string
    /** Unfiltered grand total; when set and filters narrow the set, the
     *  summary reads "X of grandTotal noun" so the full scale stays visible. */
    grandTotal?: number
    /** At least one section failed to load: the summed total is a floor, not the count. The
     *  summary says so and drops the "of grandTotal" denominator. */
    incomplete?: boolean
    /**
     * Optional client-side "Clear" handler for the whole summary. When
     * supplied, the shell passes it to ResultSummary, which renders the
     * Clear affordance as a button calling this instead of navigating
     * `clearAllHref` — lets a consumer that filters client-side (shallow
     * History-API URL, no RSC round-trip) reset its own state directly.
     * `clearAllHref` remains the fallback when this is omitted.
     */
    onClearAll?: () => void
  }
  /**
   * Optional node rendered on the right side of the title row. Use for a
   * primary "+ New X" entry point (e.g., NewRequestButton on the GR queue).
   * Built in the client wrapper since QueuePageShell is a Client Component,
   * so passing a Client Component reference here is safe (no RSC boundary).
   */
  headerAction?: import('react').ReactNode
  /**
   * Optional node rendered between the metric strip and the status sections —
   * a full-width band for page-wide filters that don't fit the FilterBar's
   * pill/search/detachment shape. The Training Dashboard puts its per-module
   * pending-count chip row here. Omit to keep the legacy layout (metric strip
   * sits directly on top of the first section).
   */
  preSectionsSlot?: import('react').ReactNode
  /**
   * Optional renderer for the right side of a section's header, called once
   * per section with that section's taxonomy id. Used for section-scoped
   * filters (e.g., the Acknowledged-only date range filter on Guard Movement).
   * Return `null` to opt-out for a given section.
   */
  renderSectionHeaderRight?: (taxonomyId: string) => import('react').ReactNode
  /**
   * Optional per-row region decoration (the employee list's ranked search:
   * "Exact code match" label, "Resigned, dismissed... · N" divider, greyed
   * Permanently Inactive rows). `leadIn` renders a node directly above the
   * row: for the table view it must return a `<tr>` spanning `colSpan`;
   * for the card view a full-width block (`col-span-full`). `muted` greys the
   * row. Both are per row; omit for the default undecorated list.
   */
  rowRegions?: {
    leadIn?: (row: TRow, view: 'table' | 'card', colSpan: number) => import('react').ReactNode
    muted?: (row: TRow) => boolean
  }
  /**
   * Target status for the shell's primary keyboard shortcut ('a') and primary
   * row action. Defaults to 'approved' (Guard Request). Guard Movement passes
   * 'acknowledged'. May also be a function of the row so the target can vary
   * per-row (Guard Movement: an RBTD → 'approved_back_to_duty', a pending On
   * Duty – Borrowed → 'borrowed'). The `from` status for the shortcut is derived
   * from the focused row's actual current status — see QueuePageShell.tsx.
   */
  primaryActionTarget?: string | ((row: TRow) => string)
  tabs?: TabsConfig
  /**
   * Optional table min-width (e.g. '1280px'). When set, the desktop table
   * gets a CSS `min-width` so columns don't collapse on narrower viewports
   * — the wrapper's `overflow-x-auto` kicks in instead. Use for queues
   * with many fixed-width columns (GR, GM); leave undefined for surfaces
   * with flex-friendly columns (Manpower Deviation's merged card column).
   */
  tableMinWidth?: string
  /**
   * Opt-in fixed-width desktop table layout. When true, the shell applies
   * `table-layout: fixed` (at md+) and renders a shared `<colgroup>` built from
   * each column's `width`, so every status section's table lines its columns up
   * identically. Without it, each section's auto-layout table sizes columns to
   * its own content — long values in one section push its columns out of
   * alignment with the others. Pair with a per-column `width` on every column
   * except one flexible column (which absorbs the slack). Default `undefined`
   * → legacy auto-layout (the 3 original consumers are unchanged).
   */
  fixedTableLayout?: boolean
  /**
   * Freeze the first N data columns to the left on horizontal scroll (the
   * leading select-all checkbox column, when present, is frozen alongside
   * them). The shell measures the leading column widths at runtime so it works
   * with the auto-layout table. Pair with `tableMinWidth` so the table actually
   * overflows. Default `undefined` / 0 → no frozen columns.
   */
  freezeColumns?: number
  /**
   * When true, render a per-user "Columns" control (show/hide columns +
   * compact-rows density) in the page header. Prefs persist in localStorage
   * keyed by `storageKey` (or the title). Leave off for surfaces with a
   * single merged column (Manpower Deviation).
   */
  columnControls?: boolean
  /** When true, render a per-user "Views" control to save/apply filter
   *  combinations (persisted in localStorage, keyed by `storageKey`). */
  savedViews?: boolean
  /**
   * When true, remember the user's last-picked "rows per page" choice
   * (localStorage, keyed by `queue-per-page:<storageKey|title>` — same
   * scoping convention as `columnControls`/`savedViews`) and restore it on
   * mount when the URL has no explicit `perPageParam` value. The shell calls
   * `onPerPageCommit` (via the parent's existing per_page URL wiring) rather
   * than owning the value itself, since only the consumer knows whether the
   * page's per-section `perPage` came from an explicit URL param or a
   * viewport-aware default. Leave off (default) for consumers that haven't
   * opted in — no behavior change.
   */
  rememberPageSize?: boolean
  /** Rows-per-page choices for every section's footer (and the remembered-size allowlist).
   *  Unset = PaginationFooter's DEFAULT_PER_PAGE_OPTIONS. */
  perPageOptions?: number[]
  /** Keep every section's pagination footer (Showing X–Y of Z + size select) visible even
   *  when all rows fit on one page. Unset = hidden for a single page. */
  alwaysShowPagination?: boolean
  /** URL search-param name the consumer's `onPerPageCommit` writes to.
   *  Only read when `rememberPageSize` is set (to know whether the current
   *  URL already has an explicit choice). Defaults to `'per_page'` — the
   *  convention every current adopter (Guard Movement, Guard Request) uses. */
  perPageParam?: string
  /** When true, show a mobile-only "Cards / Table" view toggle in the header.
   *  Lets admins switch the mobile row rendering between the card list and a
   *  horizontally-scrollable table. Persisted per-user (localStorage). Default
   *  card view. Desktop is always the table. */
  mobileViewToggle?: boolean
  /** When true, the card layout is available on DESKTOP too (not just the
   *  mobile breakpoint), and the Cards/Table toggle is shown at all sizes.
   *  Enables the 1/2/3-column `CardColumnsControl`. Pages without it keep the
   *  desktop table only (Manpower Deviation). */
  desktopCardView?: boolean
  /** When set, enables a Map view: the shell shows a Table/Map switch (on
   *  desktop too — unlike `mobileViewToggle`, which is mobile-only) and renders
   *  `mapView.render(...)` instead of the status sections when the active view
   *  is 'map'. Pages WITHOUT this are unchanged (no Map button, no behavior
   *  change). `render` receives the current URL filters so the map can fetch
   *  its own (all-rows) pin set matching the table. */
  mapView?: {
    render: (args: { serializedFilter: SerializedFilter }) => ReactNode
  }
  /** localStorage namespace for column prefs + saved views. Defaults to `title`. */
  storageKey?: string
  statusTaxonomy: StatusTaxonomyEntry[]
  allowedTransitions: AllowedTransitions
  transitionsRequiringReason: Set<string>   // target status (e.g., 'flagged')
  transitionsWithOptionalReason: Set<string> // target status (e.g., 'cancelled')
  columns: ColumnDef<TRow>[]
  mobileFields: MobileFieldsConfig<TRow>
  /**
   * Opt-in mobile swipe-to-act. Returns 0–2 trailing actions for a row;
   * `[]` / `undefined` → no swipe on that row (terminal / non-actionable rows
   * return []). Touch-only enhancement — every action stays reachable via the
   * Actions menu / inline pill (a11y). See components/admin/queue-page/SwipeActionsRow.
   */
  swipeActions?: (row: TRow) => SwipeAction[]
  /**
   * Rows whose status the app must not change (Guard Movement: a return the roster import filed). The keyboard
   * a / f / x shortcuts and swipe skip them; the row's own pill and menu are gated by the consumer.
   */
  rowLocked?: (row: TRow) => boolean
  filterConfig: FilterBarConfig
  metricConfig?: SLAMetricConfig
  bulkActions?: BulkActionConfig
  calendarConfig?: CalendarTabConfig
  onTransition: (
    rowId: string,
    fromStatus: string,
    toStatus: string,
    reason?: string,
  ) => Promise<TransitionResult>
  keyboardShortcuts?: boolean
  getWarningBody?: (from: string, to: string) => string | undefined
  /**
   * Optional inline row expansion. When set, clicking a row toggles an
   * expanded panel below it (Gmail-style). The callback receives the row
   * and returns the panel's ReactNode content. URL persistence via
   * `?row=<id>` keeps one row expanded across navigation.
   *
   * When undefined (default), rows are not interactively expandable —
   * preserves existing GR / GM click-to-detail-page behavior.
   *
   * ⚠️ This renders TWICE for the expanded row — once inside the table view and
   * once inside the card view, one of which is hidden by CSS rather than
   * unmounted (StatusSection.tsx). The shell keeps its own two panels distinct
   * (`row-panel-<id>` / `row-card-panel-<id>`), but anything YOU put inside is
   * duplicated verbatim. So never build a DOM `id` from the row id — both
   * copies get the same one, and a `<label htmlFor>` then binds to whichever
   * lands first in the DOM, which is often the hidden copy (clicking the label
   * focuses nothing, and assistive tech gets an ambiguous mapping). Use React's
   * `useId()`, which is unique per component instance and stable across
   * SSR/hydration. Same applies to anything else keyed on a document-unique
   * name: `<input name>` radio groups, aria-controls/aria-labelledby targets,
   * and scroll anchors.
   */
  expandedContent?: (row: TRow) => ReactNode
  /**
   * Opt-in optimistic single-row transitions (spec §4). When set, the shell
   * relocates a row to its target section instantly on any single-row
   * transition (keyboard, pill, ⋯ menu, per-row buttons) and settles on the
   * server refresh. `applyStatus` patches the row's status field so its
   * pill/labels read correctly in the target section while syncing. Absent →
   * the shell behaves exactly as today (no derivation, legacy transition path).
   */
  optimistic?: {
    applyStatus: (row: TRow, to: string) => TRow
    /** Section id a row moving to status `to` lands in. Absent ⇒ `to` (the
     *  section whose id is that status). Needed when several sections share a status. */
    sectionFor?: (row: TRow, to: string) => string
  }
}
