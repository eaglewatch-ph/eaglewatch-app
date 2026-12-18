// app/dashboard/admin/deployment/expiring-files/overview/RankedSection.tsx
'use client'

// Expired-by-detachment league table. Local pagination: 10 rows a page by default (10 / 25 / 50 / All), the Renewed card's pager (shared
// PaginationFooter) plus numbered page buttons. Sort and the document chips shape the WHOLE list first, then the page is sliced, so the #
// rank runs on across pages. Page and page size live in the URL (?dpage= / ?dper=, defaults omitted, written shallow like ?types=).
//
// The per-type breakdown used to be one wide "By type" cell holding a
// "Chest PA 116 · Police 113 · …" string — unscannable and impossible to
// compare across rows. It is now ONE NUMERIC COLUMN PER DOCUMENT TYPE after
// "Worst overdue" (the owner's DOC201_OVERVIEW_DOC_ORDER — LESC, NBI,
// Police, Barangay, APE, Chest PA, Neuro-Psych, Drug Test — only types that
// actually appear in the data), each sortable and each deep-linking into the All
// records tab filtered to that detachment + that document type. The row's
// worst type is called out in red, and a Totals row closes the table.
//
// The document selection is the chase list's own (components/doc201/DocSelectControl +
// lib/doc201/doc-selection.ts): a "Documents" dropdown, everything ticked until you untick,
// carried in the shared `?types=` URL param (written shallow - nothing server-side reads it
// on this tab). The seven chips of the monthly-history card are PRESETS of it, exactly like the
// detachment page's chips: a chip sets the selection, a hand-picked set lights none. The
// selection narrows the type columns, recomputes the guard columns and re-ranks, and rides every download (?types= on the per-row menu,
// the ticked-rows bar, the print pack and its Excel twin). The table counts GUARDS (owner decision 2026-12-15): "Gds w/ Expired" (the
// default sort, largest first; ties by expired documents, then name) and "Gds Expiring ≤30d", then "Worst overdue" and the per-type
// columns (each already a guard count). A document total ("Expired docs") is no longer a column; it stays only in the CSV / list export
// and in the "vs target" figure (targets are set in documents). The guard columns are exact through the RPC's per-set counts
// (ranked-figures.ts: guard_sets / expiring_guard_sets) and shown as "—" where the RPC cannot say; "vs target"
// is HIDDEN under a narrowed selection - targets were set against all documents - and while NO
// detachment has a target (the column would be a wall of dashes). One condition, `showDistance`
// (hasTargets && !narrowed), governs the desktop column, the phone cards, the sort options and the
// CSV target columns. Each cell links to that detachment's row on the targets page.
//
// Rows are tickable (ticks are kept by detachment id across pages, filters and sorts; the header box ticks / unticks the rows of the page
// being shown; the bar counts every tick and the downloads use every tick; the Sites select scopes only the all-detachments pack and does
// not touch them) and each has a Download menu. Neither ever toggles the row's drill.
//
// Layout: desktop gets the wide table (first two columns and the action
// column pin while the type block scrolls — the post-inspections
// ComplianceMatrix idiom); below `md` it becomes a card list instead, because
// 13 columns on a phone is a sideways-scrolling non-answer.
//
// Chain stores (clients with gapless_store_groups: McDonalds, Planet Sports) are grouped ONE ROW PER SA (lib/doc201/sa-grouping.ts; the server
// hands over `saGroups`, a plain detachment-id -> group map). A group row is a real button (aria-expanded) that shows its stores indented
// underneath; its figures are the stores' sum / max, its tick box ticks every store, its Download is one pack over all of them. The
// "Group single post stores by SA" switch (default ON, remembered) turns it back into today's flat list. Sorting orders groups and flat rows
// together on the aggregates and each group's stores by the same key; paging counts top-level rows only.
//
// Selection is OWNED BY THE PARENT (RankedDrill) and is pure client state —
// it no longer round-trips through `router.push('?sel=…')`, which re-rendered
// the whole Overview tab server-side. See drill-actions.ts for the why.

import Link from 'next/link'
import { useSearchParams } from 'next/navigation'
import { Fragment, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import PaginationFooter from '@/components/admin/queue-page/PaginationFooter'
import { SortableTh } from '@/components/tables/SortableTh'
import { TABLE_NUM } from '@/lib/ui/table-styles'
import { ListExportMenu } from '@/components/dashboard/ListExportMenu'
import ChasePackButton from '../ChasePackButton'
import DetachmentDownloadMenu from '../DetachmentDownloadMenu'
import DetachmentSelectionBar from '../DetachmentSelectionBar'
import DocSelectControl from '@/components/doc201/DocSelectControl'
import PaperSelect from '@/components/doc201/PaperSelect'
import { useUrlParams } from '@/lib/use-url-params'
import { packHref } from '@/lib/doc201/chase-downloads'
import {
  docSelectionScopeLabel, parseDocSelection, sameDocSelection, selectionDocKeys, serializeDocSelection,
  type Doc201DocSelection,
} from '@/lib/doc201/doc-selection'
import { PAPER_LABELS, type PaperSize } from '@/lib/doc201/pdf/paper'
import { DEFAULT_MIN_GUARDS, PACK_MIN_GUARDS_PRESETS } from '@/lib/doc201/pdf/pack-scope'
import { ChevronDown, ChevronRight, Info, Loader2, TriangleAlert } from 'lucide-react'
import { Alert, AlertDescription } from '@/components/ui/alert'
import { Button } from '@/components/ui/button'
import { EmptyState } from '@/components/ui/empty-state'
import { ListCard } from '@/components/ui/list-card'
import { LoadFailedAlert } from '@/components/ui/load-failed-alert'
import { StatusChip } from '@/components/ui/status-chip'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from '@/components/ui/tooltip'
import { ScrollHintRow } from '@/components/ui/ScrollHintRow'
import { DocFilterChips } from '@/components/doc201/DocFilterChips'
import { TAP_ICON_MD, TAP_MD, TAP_SELECT_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'
import { useRememberedPageSize } from '@/lib/ui/use-remembered-page-size'
import type { ColumnDef } from '@/lib/dashboard/csv-export'
import {
  DOC201_GRID_KEYS, DOC201_GRID_SHORT_LABELS, type Doc201GridKey,
} from '@/lib/doc201/expiry'
import {
  DOC201_OVERVIEW_DOC_ORDER, DOC201_TYPEVIEW_STORAGE_KEY, doc201FilterViewOption, filterViewForSelection, filterViewSelection,
  selectionFromStoredView, storedViewForSelection,
} from '@/lib/doc201/doc-filter-views'
import {
  SA_GROUPS_ERROR_NOTICE, entryIndexOf, flattenEntries, groupKeysHolding, groupRows, groupTickState, hasAnyGroup, pageEntries, sortEntries,
  storeCountLabel, toggleGroupTicks, type SaGroupMap, type SortNode, type TopEntry,
} from '@/lib/doc201/sa-grouping'
import type { RankedDetachmentRow } from './queries'
import { RECOUNT_HINT, expiredIn, groupFigures, selectionFigures } from './ranked-figures'
import { aggregateRankedRows, groupTargetValue } from './ranked-grouping'
import SaGroupSwitch, { useSaGroupingPref } from './SaGroupSwitch'
import SectionCard from './SectionCard'
import {
  RANKED_PER_PAGE_OPTIONS, formatRankedPerPage, parseRankedPage, parseRankedPerPage, rankedPerPageLabel,
} from './ranked-paging'

/** detachment id → the owner's target for it. */
export type RankedTargets = Record<string, { value: number; month: string } | undefined>

const SORT_STORAGE_KEY = 'ef-ranked-sort'
const TYPEVIEW_STORAGE_KEY = DOC201_TYPEVIEW_STORAGE_KEY
const PAPER_STORAGE_KEY = 'ef-ranked-paper'

type SortKey = 'name' | 'guards' | 'expiring' | 'worst' | 'distance' | `type:${Doc201GridKey}`
type SortState = { key: SortKey; dir: 'asc' | 'desc' }

/** Guards with an expired document, largest first (ties: expired documents, then name - see compareNodes). A sort saved under the old
 *  'expired' (documents) key fails isSortState and lands here. */
const DEFAULT_SORT: SortState = { key: 'guards', dir: 'desc' }

const BASE_SORT_KEYS: readonly SortKey[] = ['name', 'guards', 'expiring', 'worst', 'distance']

/** Type-guard for the localStorage round-trip — a stale or hand-edited value
 *  must never be able to put the table into a nonsense sort. */
function isSortState(v: unknown): v is SortState {
  if (!v || typeof v !== 'object') return false
  const { key, dir } = v as Record<string, unknown>
  if (dir !== 'asc' && dir !== 'desc') return false
  if (typeof key !== 'string') return false
  if (BASE_SORT_KEYS.includes(key as SortKey)) return true
  return key.startsWith('type:') && (DOC201_GRID_KEYS as readonly string[]).includes(key.slice(5))
}

/** This detachment's owner-set target, or null. */
function targetFor(
  targets: RankedTargets, r: RankedDetachmentRow,
): { value: number; month: string } | null {
  return (r.detachmentId && targets[r.detachmentId]) || null
}

/** Signed distance to target: positive = still above it. Sites with NO target
 *  sort to the bottom (-Infinity) rather than the top — "furthest from target"
 *  is not a question they have an answer to, and floating them up would bury
 *  the sites that do. */
function distanceValue(targets: RankedTargets, r: RankedDetachmentRow): number {
  const t = targetFor(targets, r)
  return t ? r.expiredDocs - t.value : -Infinity
}

type RankedNode = SortNode<RankedDetachmentRow>
type RankedEntry = TopEntry<RankedDetachmentRow>

/** Sort value of a top-level entry or a store: a group sorts on its aggregate (its stores' sum / max), a flat row on its own figures. */
function sortValue(
  node: RankedNode, key: SortKey, targets: RankedTargets, keys: readonly Doc201GridKey[] | null,
): number | string {
  const r = node.row
  switch (key) {
    case 'name': return (node.label ?? r.detachmentName).toLocaleLowerCase()
    // Unknown (null) sorts below every real figure, like "no target" below.
    case 'guards': return (node.children ? groupFigures(node.children, keys) : selectionFigures(r, keys)).guards ?? -1
    case 'expiring': return (node.children ? groupFigures(node.children, keys) : selectionFigures(r, keys)).expiringGuards ?? -1
    case 'worst': return (node.children ? groupFigures(node.children, keys) : selectionFigures(r, keys)).worst ?? -1
    case 'distance': {
      if (!node.children) return distanceValue(targets, r)
      const sum = groupTargetValue(node.children, targets)
      return sum == null ? -Infinity : r.expiredDocs - sum
    }
    default: return r.perType[key.slice(5) as Doc201GridKey] ?? 0
  }
}

/** Signed order of two nodes under the table's sort; 0 = a tie (the caller keeps the input position, so ties never reverse with the direction). */
function compareNodes(
  a: RankedNode, b: RankedNode, sort: SortState, targets: RankedTargets, keys: readonly Doc201GridKey[] | null,
): number {
  const va = sortValue(a, sort.key, targets, keys)
  const vb = sortValue(b, sort.key, targets, keys)
  const cmp = va === vb ? 0 : typeof va === 'string' ? va.localeCompare(vb as string) : (va as number) - (vb as number)
  if (!cmp) return sort.key === 'guards' ? compareGuardTies(a, b, keys) : 0
  return sort.dir === 'asc' ? cmp : -cmp
}

/** The guards sort's own tiebreak (owner decision 2026-12-15): more expired documents first, then name A-Z, whichever way the sort runs. */
function compareGuardTies(a: RankedNode, b: RankedNode, keys: readonly Doc201GridKey[] | null): number {
  return expiredIn(b.row, keys) - expiredIn(a.row, keys)
    || (a.label ?? a.row.detachmentName).toLocaleLowerCase().localeCompare((b.label ?? b.row.detachmentName).toLocaleLowerCase())
}

const groupOptions = (saGroups: SaGroupMap | undefined, enabled: boolean) => ({
  idOf: (r: RankedDetachmentRow) => r.detachmentId,
  groups: saGroups,
  enabled,
  aggregate: aggregateRankedRows,
})

/** The 1-based page of the DISPLAYED top-level `entries` that holds detachment `id` (a group is one entry; a store inside it lands on its group's page); 1 when it is not shown. */
function pageHolding(entries: readonly RankedEntry[], id: string | null, perPage: number): number {
  const idx = id ? entryIndexOf(entries, (r) => r.detachmentId === id) : -1
  return idx >= 0 ? Math.floor(idx / perPage) + 1 : 1
}

const TARGETS_PATH = '/dashboard/admin/deployment/expiring-files/targets'
/** The targets page, scrolled to (and highlighting) this detachment's row. */
const targetsHref = (detachmentId: string) => `${TARGETS_PATH}#det-${detachmentId}`

const VS_TARGET_HELP = "Expired documents now minus this detachment's backlog target. Click a value to change the target; Set adds one."

const VS_TARGET_LINK = cn(
  TAP_MD,
  'inline-flex items-center md:inline rounded underline-offset-2 hover:underline',
)

/** Rendered "vs target" cell. Deliberately the same three states the Target
 *  row on the history table uses, so the two surfaces read identically.
 *  A value links to that detachment's row on the targets page; a "—" (no target) becomes a small
 *  "Set" link to the same row, but ONLY for someone who can edit targets. An unassigned (null
 *  detachment) row has no targets-page row, so it never links. */
function VsTarget({
  targets, r, canEdit,
}: { targets: RankedTargets; r: RankedDetachmentRow; canEdit: boolean }) {
  const t = targetFor(targets, r)
  const id = r.detachmentId
  if (!t) {
    // The targets page lists a site only while it has a backlog (or a target), so a site with nothing expired has no row to set one on.
    if (id && canEdit && r.expiredDocs > 0) {
      return (
        <Link
          href={targetsHref(id)}
          onClick={(e) => e.stopPropagation()}
          title="No target set for this detachment — set one"
          aria-label={`Set a backlog target for ${r.detachmentName}`}
          className={cn(VS_TARGET_LINK, 'text-xs font-medium text-link')}
        >
          Set
        </Link>
      )
    }
    return <span className="text-muted-foreground" title="No target set for this detachment">—</span>
  }
  const gap = r.expiredDocs - t.value
  const met = gap <= 0
  const cls = met ? 'font-medium text-success-fg' : 'font-medium text-warning-fg tabular-nums'
  const title = `Target ${t.value} by ${t.month}`
  const text = met ? 'met' : `+${gap}`
  if (!id) return <span className={cls} title={title}>{text}</span>
  return (
    <Link
      href={targetsHref(id)}
      onClick={(e) => e.stopPropagation()}
      title={`${title} — change the target`}
      aria-label={`${r.detachmentName}: ${met ? 'target met' : `${gap} over target`}. Change the target`}
      className={cn(VS_TARGET_LINK, cls)}
    >
      {text}
    </Link>
  )
}

/** The "vs target" header's info tooltip: a keyboard-focusable button, so the explanation is not hover-only. */
function VsTargetInfo() {
  return (
    <TooltipProvider>
      <Tooltip>
        <TooltipTrigger asChild>
          <button
            type="button"
            aria-label="About the vs target column"
            className={cn(TAP_ICON_MD, 'inline-flex items-center justify-center rounded text-muted-foreground hover:text-foreground')}
          >
            <Info className="h-3.5 w-3.5" aria-hidden="true" />
          </button>
        </TooltipTrigger>
        <TooltipContent side="top" className="max-w-64">{VS_TARGET_HELP}</TooltipContent>
      </Tooltip>
    </TooltipProvider>
  )
}

/** A group's vs-target cell: the sum of its stores' targets against the group's expired docs; "—" unless EVERY store has a target. Read-only:
 *  targets are edited per store. */
function GroupVsTarget({ expired, target }: { expired: number; target: number | null }) {
  if (target == null) return <span className="text-muted-foreground" title="Not every store in this group has a target">—</span>
  const gap = expired - target
  const met = gap <= 0
  return (
    <span className={met ? 'font-medium text-success-fg' : 'font-medium text-warning-fg tabular-nums'} title={`The stores' targets add up to ${target}`}>
      {met ? 'met' : `+${gap}`}
    </span>
  )
}

/** The single type this detachment has the most expired docs of (ties → all
 *  tied types count as worst), among the view's documents (every document when
 *  not narrowed). Returns 0 when the row has no per-type data at all. */
function worstTypeCount(r: RankedDetachmentRow, keys: readonly Doc201GridKey[] | null): number {
  let max = 0
  for (const k of keys ?? DOC201_GRID_KEYS) {
    const n = r.perType[k] ?? 0
    if (n > max) max = n
  }
  return max
}

/** A row stays under a document selection when it has an expired selected document OR a guard with a selected document due within 30 days. */
function keepUnderSelection(r: RankedDetachmentRow, keys: readonly Doc201GridKey[]): boolean {
  const f = selectionFigures(r, keys)
  return f.expired > 0 || (f.expiringGuards ?? 0) > 0
}

/** A guards / expiring-guards / worst-overdue figure, or an honest dash where the selection can't be recounted from the per-document counts. */
function Figure({ value, suffix = '', none = false }: { value: number | null; suffix?: string; none?: boolean }) {
  // `none`: the row has nothing expired in the selection (an expiring-only site), so "worst overdue" is not "0d" but not applicable.
  if (none) return <span className="text-muted-foreground">—</span>
  if (value == null) {
    return <span className="text-muted-foreground" title={RECOUNT_HINT} aria-label={RECOUNT_HINT}>—</span>
  }
  return <>{value}{suffix}</>
}

/** Column label for a sort key — shared by the desktop header and the phone
 *  dropdown so the two never drift apart. */
function sortKeyLabel(key: SortKey): string {
  switch (key) {
    case 'name': return 'Detachment'
    case 'guards': return 'Gds w/ Expired'
    case 'expiring': return 'Gds Expiring ≤30d'
    case 'worst': return 'Worst overdue'
    case 'distance': return 'vs target'
    default: return DOC201_GRID_SHORT_LABELS[key.slice(5) as Doc201GridKey]
  }
}

/**
 * The phone's sort control.
 *
 * Below `md` this section is a card list with no header row, so the `SortHeader`
 * buttons below are `display:none` and a thumb can never reach a sort at all —
 * while `ef-ranked-sort` happily persists whatever order was last chosen on a
 * desktop. Putting `TAP_MD` on those headers would have been a literal no-op
 * (they only exist from `md` up, which is exactly where `TAP_MD` reverts); the
 * reachable fix is the one the queue-page shell already makes for its own card
 * view — `components/admin/queue-page/MobileSortControl.tsx`. Same shape, same
 * `TAP_SELECT_MD` sizing, same `text-base md:text-xs` anti-iOS-zoom pairing.
 *
 * Directions lead with the one `applySort` picks when you first click a column
 * (`name` → A–Z, everything else → High–Low), so the dropdown and the desktop
 * header agree on what "sort by this" means.
 */
function MobileSortSelect({
  sort, typeCols, showDistance, onSort,
}: {
  sort: SortState
  typeCols: readonly Doc201GridKey[]
  /** False under a narrowed view — "vs target" is hidden there. */
  showDistance: boolean
  onSort: (key: SortKey, dir: 'asc' | 'desc') => void
}) {
  const base = showDistance ? BASE_SORT_KEYS : BASE_SORT_KEYS.filter((k) => k !== 'distance')
  const keys: SortKey[] = [...base, ...typeCols.map((k) => `type:${k}` as SortKey)]
  const options = keys.flatMap((key) => {
    const label = sortKeyLabel(key)
    const dirs: ('asc' | 'desc')[] = key === 'name' ? ['asc', 'desc'] : ['desc', 'asc']
    const words = key === 'name'
      ? { asc: 'A–Z', desc: 'Z–A' }
      : { asc: 'Low–High', desc: 'High–Low' }
    return dirs.map((dir) => ({ value: `${key}:${dir}`, label: `${label} (${words[dir]})` }))
  })

  return (
    <label className="inline-flex items-center gap-1.5 text-xs text-muted-foreground md:hidden">
      <span>Sort</span>
      <select
        value={`${sort.key}:${sort.dir}`}
        onChange={(e) => {
          const idx = e.target.value.lastIndexOf(':')
          onSort(e.target.value.slice(0, idx) as SortKey, e.target.value.slice(idx + 1) === 'asc' ? 'asc' : 'desc')
        }}
        aria-label="Sort detachments"
        className={cn(TAP_SELECT_MD, 'rounded border bg-card px-2 py-1.5 text-base text-foreground md:text-xs')}
      >
        {options.map((o) => (
          <option key={o.value} value={o.value}>{o.label}</option>
        ))}
      </select>
    </label>
  )
}

// The desktop table's three pinned columns sit at fixed offsets (left-0, left-11 = 44px, left-[84px]), so each column must be at least
// that wide even when the table is squeezed. Table columns shrink to their content's min width and ignore `min-width` / `width` on a
// cell, and TAP_ICON_MD drops its 44px box at `md`, so without these the tick column fell to the bare checkbox (13px), the pinned
// columns slid right over their neighbours and the sticky "Detachment" header covered the start of "Gds w/ Expired".
/** Tick column content: 44px (the left-11 offset of the next pinned column). */
const STICKY_TICK_BOX = 'md:min-w-11'
/** Header cells of the ranked table: 12 px, normal case, grey (the 11-29 rule). The sort buttons come from the shared SortableTh, whose own uppercase is switched off by SORT_TH. */
const TH = 'px-3 py-2 text-xs font-semibold text-muted-foreground'
const SORT_TH = '[&_button]:normal-case [&_button]:tracking-normal'
/** Rank ("#") column content: 24px + the cell's px-2 = 40px (the 84px offset of the Detachment column = 44 + 40). */
const STICKY_RANK_BOX = 'block min-w-6'

/**
 * A sortable column header — DESKTOP ONLY (every call site is inside the `hidden … md:block` table below; the phone gets `MobileSortSelect`
 * and the card list). A thin adapter over the shared `SortableTh`, so the sort state of this table is turned into its active / dir props once.
 */
function SortHeader({
  label, sortKey, sort, onSort, align = 'right', ...rest
}: {
  label: string
  sortKey: SortKey
  sort: SortState
  onSort: (k: SortKey) => void
  align?: 'left' | 'right'
  rowSpan?: number
  title?: string
  className?: string
  innerClassName?: string
  info?: ReactNode
}) {
  const active = sort.key === sortKey
  return <SortableTh label={label} active={active} dir={active ? sort.dir : null} onSort={() => onSort(sortKey)} align={align} {...rest} />
}

export default function RankedSection({
  rows,
  unavailable = false,
  selectedId,
  busyId = null,
  onSelect,
  typeIdByKey,
  targets = {},
  canEditTargets = false,
  saGroups,
  saGroupsError = false,
}: {
  rows: RankedDetachmentRow[]
  /** The ranking read failed: `rows` is then empty by construction, and the section says "couldn't load" instead of "every active guard is current". */
  unavailable?: boolean
  /** detachment id -> its (client, SA) group, for the chain stores only (plain data; absent = every row is flat). */
  saGroups?: SaGroupMap
  /** The SA keys could not be loaded: the flat list is shown with a small notice. */
  saGroupsError?: boolean
  selectedId: string | null
  /** Detachment whose drill-down is currently loading — shows a row spinner. */
  busyId?: string | null
  onSelect: (detachmentId: string) => void
  /** document_types.id per grid key — lets a type cell deep-link into All records. */
  typeIdByKey: Partial<Record<Doc201GridKey, string>>
  /** Owner-set per-detachment backlog targets, keyed by detachment id (§3e
   *  item 2). Plain data, not a Map — it crosses the server→client boundary.
   *  Empty object = nobody has set one, and the column reads all-dashes. */
  targets?: RankedTargets
  /** Whether the viewer may edit targets (the targets page's own permission, computed on the server). Only then does a "—" cell offer "Set". */
  canEditTargets?: boolean
}) {
  const { readParams, writeParams } = useUrlParams()
  const searchParams = useSearchParams()
  const [storedSort, setSort] = useState<SortState>(DEFAULT_SORT)
  // The document selection. A pasted `?types=` link paints its own columns on the first frame (useSearchParams is the real URL during the
  // server render too); with no param the remembered one is restored in the effect below. `baseline` is what "Reset" returns to.
  const urlHadTypes = useRef(searchParams?.get('types') != null)
  const [baseline, setBaseline] = useState<Doc201DocSelection>(() => parseDocSelection(searchParams?.get('types')))
  const [selection, setSelection] = useState<Doc201DocSelection>(baseline)
  // Rows ticked for a multi-row download (detachment ids).
  const [ticked, setTicked] = useState<ReadonlySet<string>>(() => new Set())
  // Persisted (see the restore/persist effects below) — paper is a property of
  // the printer standing in the office, not of one print run, so it should
  // still read Long bond next time even after navigating away.
  const [paper, setPaper] = useState<PaperSize>('LETTER')
  // NOT persisted, deliberately, unlike `paper` above: a remembered threshold
  // means someone could open this page days later, click "Print pack", and
  // believe they have the full pack while it silently omits every site below
  // the stale cutoff. Paper being wrong wastes a sheet; scope being wrong
  // means guards don't get chased — those risks aren't equivalent, so this
  // always starts back at the unscoped default rather than remembering.
  const [minGuards, setMinGuards] = useState<number>(DEFAULT_MIN_GUARDS)
  // Packs rendering right now (each takes about a minute). The Downloads menu's pack buttons unmount when it closes, and an unmounted button aborts
  // its fetch, so the menu is CONTROLLED and refuses every close path (outside click, Escape, the trigger) while any pack runs: the render is never
  // dropped by tidying the menu away. Focus stays inside the open menu until it finishes (Escape / the trigger work again then); the trigger's
  // spinner shows the wait. A forceMount-and-hide would keep the buttons alive too, but needs the shared popover primitive's Portal changed and
  // leaves hidden form controls in the tab order.
  const [packsOpen, setPacksOpen] = useState(false)
  const [packsBusy, setPacksBusy] = useState(0)
  const onPackBusy = useCallback((busy: boolean) => setPacksBusy((n) => Math.max(0, n + (busy ? 1 : -1))), [])
  // Paging (1-based). A pasted ?dpage= / ?dper= paints that page on the first frame (useSearchParams is the real URL during the server render
  // too); without ?dpage= a shared ?sel= lands on the page of the DISPLAYED entries that holds the selected row (see `landingId` below).
  const [perPage, setPerPage] = useState(() => parseRankedPerPage(searchParams?.get('dper')))
  // The page size is remembered across visits (`ef.ranked.perPage`). The default size is omitted from the URL, so a size picked HERE counts as chosen
  // too (else going back to 15 would never overwrite a remembered 25); a pasted ?dper= wins over the remembered size.
  const urlHadDper = useRef(searchParams?.get('dper') != null)
  const [perPicked, setPerPicked] = useState(false)
  // Grouping: the switch (remembered), and the SA groups opened. A store pre-selected through ?sel= starts with its group expanded.
  // The remembered OFF arrives after mount, and the other table's switch can move this one: neither goes through this table's own switch
  // handler. A restore needs nothing here (the landing effect below re-resolves the page from the regrouped entries); a follow ends the
  // landing and starts again at page 1 like a flip made here (only when this table has groups, else nothing on it changes).
  const urlHadDpage = useRef(parseRankedPage(searchParams?.get('dpage')) != null)
  // The detachment a shared ?sel= link lands on: set only when the link has no explicit ?dpage=, and cleared by the first thing the user does to
  // the paging (see `goToPage`) or by the selection moving off this row (another row picked, or the drill closed), so the landing never pulls them back.
  const landingId = useRef<string | null>(urlHadDpage.current ? null : selectedId)
  const [groupSa, setGroupSa] = useSaGroupingPref((kind) => {
    if (kind !== 'followed') return
    landingId.current = null
    if (hasGroups) setPage(1) // no groups in this table: the flip changes nothing here, keep the page
  })
  const hasGroups = !saGroupsError && hasAnyGroup(rows, (r) => r.detachmentId, saGroups)
  const grouped = hasGroups && groupSa
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(() => {
    if (!selectedId || !saGroups || saGroupsError) return new Set()
    return new Set(groupKeysHolding(groupRows(rows, groupOptions(saGroups, true)), (r) => r.detachmentId === selectedId))
  })

  // Preferences are restored in an effect (never during render) so the server
  // HTML and the first client render agree — same SSR-safe idiom as
  // lib/ui/use-remembered-page-size.ts.
  const skipFirstPersist = useRef(true)
  useEffect(() => {
    try {
      const rawSort = localStorage.getItem(SORT_STORAGE_KEY)
      if (rawSort) {
        const parsed: unknown = JSON.parse(rawSort)
        if (isSortState(parsed)) setSort(parsed)
      }
      const rawView = localStorage.getItem(TYPEVIEW_STORAGE_KEY)
      // An explicit `?types=` in the URL wins over the remembered choice. Remembered values are the older view ids
      // ('lesc' | 'training' | 'clearances' | 'clinic' | 'neuro' | 'drug' | 'all') or a `?types=` string; a legacy 'med' / unknown value is 'all'.
      if (rawView && !urlHadTypes.current) {
        const restored = selectionFromStoredView(rawView)
        setSelection(restored)
        setBaseline(restored)
      }
      const rawPaper = localStorage.getItem(PAPER_STORAGE_KEY)
      if (rawPaper === 'LETTER' || rawPaper === 'LEGAL') setPaper(rawPaper)
    } catch {
      /* localStorage unavailable / private mode */
    }
  }, [])
  useEffect(() => {
    if (skipFirstPersist.current) { skipFirstPersist.current = false; return }
    try {
      localStorage.setItem(SORT_STORAGE_KEY, JSON.stringify(storedSort))
      localStorage.setItem(TYPEVIEW_STORAGE_KEY, storedViewForSelection(selection))
      localStorage.setItem(PAPER_STORAGE_KEY, paper)
    } catch {
      /* quota / private mode */
    }
  }, [storedSort, selection, paper])

  // Mirror the selection into `?types=`, shallow: nothing server-side reads it on this tab, so no navigation. Skips a no-op write so an
  // in-flight write from a sibling control is never clobbered (same effect as ChaseGrid's).
  const selectionParam = serializeDocSelection(selection)
  useEffect(() => {
    const next = selectionParam ?? ''
    if ((readParams().get('types') ?? '') === next) return
    writeParams((sp) => {
      if (selectionParam) sp.set('types', selectionParam)
      else sp.delete('types')
    }, { shallow: true })
  }, [selectionParam, readParams, writeParams])

  const viewKeys = selectionDocKeys(selection)
  const narrowed = viewKeys !== null
  // "vs target" exists only while some detachment HAS a target and the selection is every document (targets were set against the
  // all-documents totals). This ONE flag drives the desktop column, the phone cards, the sort options and the CSV target columns.
  const hasTargets = useMemo(() => Object.values(targets).some((t) => t != null), [targets])
  const showDistance = hasTargets && !narrowed
  // The chip this selection lights (null = a hand-picked set: no chip), and a short noun for notes ("no expired Neuro hidden").
  const activeView = filterViewForSelection(selection)
  const viewLabel = activeView ? doc201FilterViewOption(activeView).label : 'selected documents'
  const csvSuffix = activeView ? doc201FilterViewOption(activeView).csvSuffix : '-custom'
  const scopeLabel = docSelectionScopeLabel(selection)

  // Only render a type column when at least one detachment has expired docs of
  // that type — a column of dashes is noise on an already-wide table.
  const presentTypes = useMemo(
    () => DOC201_OVERVIEW_DOC_ORDER.filter((k) => rows.some((r) => (r.perType[k] ?? 0) > 0)),
    [rows],
  )
  const typeCols = useMemo(
    () => (viewKeys ? presentTypes.filter((k) => viewKeys.includes(k)) : presentTypes),
    [presentTypes, viewKeys],
  )

  // A sort on a column the view hides (a type outside it, or "vs target"
  // under a narrowed view / with no targets) falls back to the default — also covers a sort
  // restored from localStorage that doesn't fit the restored view or the current targets.
  const sort = useMemo<SortState>(() => {
    if (storedSort.key === 'distance') return showDistance ? storedSort : DEFAULT_SORT
    if (storedSort.key.startsWith('type:')) {
      return typeCols.includes(storedSort.key.slice(5) as Doc201GridKey) ? storedSort : DEFAULT_SORT
    }
    return storedSort
  }, [storedSort, showDistance, typeCols])

  // Under a narrowed view a detachment with nothing expired AND nothing expiring in it is noise on the table, the phone cards and the
  // CSV — hide it and say how many. A site with documents due soon but none expired (the RPC lists those too) stays: its expiring
  // guards are part of the selection's figures. Unfiltered, every row shows.
  const visibleRows = useMemo(
    () => (viewKeys ? rows.filter((r) => keepUnderSelection(r, viewKeys)) : rows),
    [rows, viewKeys],
  )
  const hiddenCount = rows.length - visibleRows.length

  // Top-level entries: SA groups (stores of a chain client) and flat detachments, sorted together; a group's stores sort within it by the same key.
  // The tiebreak is the RPC's original position, applied BEFORE the direction flip so ties never reverse when you toggle asc/desc.
  const entries = useMemo(() => {
    const e = groupRows(visibleRows, groupOptions(saGroups, grouped))
    return sortEntries(e, (a, b) => compareNodes(a, b, sort, targets, viewKeys))
  }, [visibleRows, saGroups, grouped, sort, targets, viewKeys])
  /** Every detachment row in display order (a group contributes its stores): ticks and the CSV work on stores, never on groups. */
  const sorted = useMemo(() => flattenEntries(entries), [entries])

  // Totals cover EVERY detachment, not just the visible page — the footer is
  // the org-wide backlog, so it must not move when you turn a page.
  const totals = useMemo(() => {
    const perType: Partial<Record<Doc201GridKey, number>> = {}
    let expiredDocs = 0
    let guards: number | null = 0
    let expiringGuards: number | null = 0
    let worst: number | null = 0
    for (const r of visibleRows) {
      const fig = selectionFigures(r, viewKeys)
      expiredDocs += fig.expired
      // One unknown row makes the column total unknown: a partial sum would read as the whole. A row with nothing expired in the selection
      // (listed for its expiring guards) has no expired guards and no overdue figure to be unsure about, so it never makes them unknown.
      if (fig.expired > 0) {
        guards = guards == null || fig.guards == null ? null : guards + fig.guards
        worst = worst == null || fig.worst == null ? null : Math.max(worst, fig.worst)
      }
      expiringGuards = expiringGuards == null || fig.expiringGuards == null ? null : expiringGuards + fig.expiringGuards
      for (const k of presentTypes) perType[k] = (perType[k] ?? 0) + (r.perType[k] ?? 0)
    }
    // Only sites that HAVE a target contribute to "still to clear" — summing
    // untargeted sites in would report a gap against a plan nobody set.
    let targeted = 0
    let toClear = 0
    for (const r of visibleRows) {
      const t = targetFor(targets, r)
      if (!t) continue
      targeted += 1
      toClear += Math.max(0, r.expiredDocs - t.value)
    }
    return { expiredDocs, guards, expiringGuards, worst, perType, targeted, toClear }
  }, [visibleRows, presentTypes, targets, viewKeys])

  // `page` lives here, below `entries`, so the first frame can land a shared ?sel= on the page of those entries (still the default order: the
  // remembered sort / selection / size / grouping only arrive after mount).
  const [page, setPage] = useState(() => parseRankedPage(searchParams?.get('dpage')) ?? pageHolding(entries, selectedId, perPage))
  // Every paging change the user makes goes through here: it ends the landing below for good.
  const goToPage = useCallback((p: number) => { landingId.current = null; setPage(p) }, [])
  // Landing: until the user acts, the shared ?sel= row's page follows the displayed entries, so it settles on the right page once the remembered
  // sort, document selection, page size and grouping have all been applied (each arrives in its own effect after mount). A row the selection
  // hides is not in `entries`: page 1.
  useEffect(() => {
    if (landingId.current && selectedId !== landingId.current) landingId.current = null
    if (landingId.current) setPage(pageHolding(entries, landingId.current, perPage))
  }, [entries, perPage, selectedId])

  // Paging counts TOP-LEVEL rows (groups + flat detachments): expanded stores do not use up page slots.
  const pages = Math.max(1, Math.ceil(entries.length / perPage))
  const safePage = Math.min(page, pages)
  const pageRows = useMemo(() => pageEntries(entries, safePage, perPage), [entries, safePage, perPage])

  // Mirror page + page size into ?dpage= / ?dper=, shallow (nothing server-side reads them): defaults are omitted, and a no-op write is
  // skipped so an in-flight write from a sibling control (?types=) is never clobbered.
  const pageParam = safePage > 1 ? String(safePage) : ''
  const perParam = formatRankedPerPage(perPage)
  useEffect(() => {
    const sp = readParams()
    if ((sp.get('dpage') ?? '') === pageParam && (sp.get('dper') ?? '') === perParam) return
    writeParams((q) => {
      if (pageParam) q.set('dpage', pageParam)
      else q.delete('dpage')
      if (perParam) q.set('dper', perParam)
      else q.delete('dper')
    }, { shallow: true })
  }, [pageParam, perParam, readParams, writeParams])

  // ---- Multi-row download -------------------------------------------------------------------------------------------------
  // Ticks are kept by detachment id across pages (paging, like sorting, is a display detail): the bar counts and the downloads use EVERY
  // tick of a row the filters still show (the Unassigned bucket has no id to name). The header box is page-scoped: it ticks / unticks the
  // rows being shown. The Sites select scopes only the all-detachments pack; a ticked site is always included.
  const selectableIds = useMemo(
    () => sorted.flatMap((r) => (r.detachmentId ? [r.detachmentId] : [])),
    [sorted],
  )
  // Drop ticks for rows the selection has since hidden, so "N selected" always counts rows you can see (and a later widening does not
  // resurrect ticks nobody remembers making).
  useEffect(() => {
    setTicked((prev) => {
      const visible = new Set(selectableIds)
      const kept = [...prev].filter((id) => visible.has(id))
      return kept.length === prev.size ? prev : new Set(kept)
    })
  }, [selectableIds])
  const tickedIds = useMemo(() => selectableIds.filter((id) => ticked.has(id)), [selectableIds, ticked])
  const pageIds = useMemo(
    () => new Set(flattenEntries(pageRows).flatMap((r) => (r.detachmentId ? [r.detachmentId] : []))),
    [pageRows],
  )
  const tickedOffPage = tickedIds.filter((id) => !pageIds.has(id)).length
  // The header box's scope is the page: lit when every selectable row on it is ticked, indeterminate when only some are.
  const pageSelectable = useMemo(() => [...pageIds], [pageIds])
  const pageTickedCount = pageSelectable.filter((id) => ticked.has(id)).length
  const allTicked = pageSelectable.length > 0 && pageTickedCount === pageSelectable.length
  const someTicked = pageTickedCount > 0 && !allTicked
  const toggleTick = useCallback((id: string) => {
    setTicked((prev) => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }, [])
  const toggleAll = () => setTicked((prev) => {
    const next = new Set(prev)
    for (const id of pageSelectable) {
      if (allTicked) next.delete(id)
      else next.add(id)
    }
    return next
  })
  const clearTicks = useCallback(() => setTicked(new Set()), [])
  const toggleGroupTick = useCallback((ids: readonly string[]) => setTicked((prev) => toggleGroupTicks(ids, prev)), [])
  const toggleExpanded = useCallback((key: string) => setExpanded((prev) => {
    const next = new Set(prev)
    if (next.has(key)) next.delete(key)
    else next.add(key)
    return next
  }), [])

  const applySort = useCallback((key: SortKey) => {
    goToPage(1)
    setSort((s) => (
      s.key === key
        // Names read best A→Z first; counts read best largest-first.
        ? { key, dir: s.dir === 'asc' ? 'desc' : 'asc' }
        : { key, dir: key === 'name' ? 'asc' : 'desc' }
    ))
  }, [goToPage])

  /** The phone dropdown names both halves of the sort outright, so it sets
   *  state directly instead of cycling through `applySort`'s toggle. */
  const setSortDirect = useCallback((key: SortKey, dir: 'asc' | 'desc') => {
    goToPage(1)
    setSort({ key, dir })
  }, [goToPage])

  /** A chip click or a dropdown change: the selection is replaced outright (a chip is a shortcut into it, not a second filter). */
  function applySelection(next: Doc201DocSelection) {
    setSelection(next)
    goToPage(1)
    // Don't leave the table sorted by a column you can no longer see.
    const keys = selectionDocKeys(next)
    setSort((s) => {
      if (s.key === 'distance') return keys ? DEFAULT_SORT : s
      if (!s.key.startsWith('type:')) return s
      const k = s.key.slice(5) as Doc201GridKey
      return !keys || keys.includes(k) ? s : DEFAULT_SORT
    })
  }

  // Page size change: back to page 1, like a chip or a sort.
  const changePerPage = useCallback((n: number) => { setPerPage(n); setPerPicked(true); goToPage(1) }, [goToPage])
  // The remembered size arrives after mount and is not a pick made here: an explicit ?dpage= stays (safePage clamps an overflow), and a shared
  // ?sel= is re-landed by the landing effect for the restored size.
  const restorePerPage = (n: number) => {
    setPerPage(n)
    setPerPicked(true)
  }
  useRememberedPageSize('ef.ranked.perPage', urlHadDper.current || perPicked, perPage, restorePerPage, { options: RANKED_PER_PAGE_OPTIONS })
  // The pager's Prev / Next targets are plain "?dpage=N" strings (the footer hands one to onNavigate on click); page 1 is the omitted default.
  const hrefForPage = (p: number) => (p > 1 ? `?dpage=${p}` : '?')

  /** The all-detachments pack, PDF or Excel: carries the table's document selection, the Paper select (PDF) and the Sites scope. */
  const allPackHref = (kind: 'pdf' | 'xlsx') => packHref(kind, { selection, paper, minGuards })
  /** The fixed medical-only pack: APE + Chest PA whatever the selection (it is its own explicit preset). */
  const medicalPackHref = () => {
    const p = new URLSearchParams({ types: 'medical_cert,chest_xray' })
    if (paper !== 'LETTER') p.set('paper', 'legal')
    if (minGuards !== DEFAULT_MIN_GUARDS) p.set('minGuards', String(minGuards))
    return `/dashboard/admin/deployment/expiring-files/print-pack/pdf?${p.toString()}`
  }

  /** All-records deep link for one detachment × one document type. */
  function recordsHref(detachmentId: string | null, key: Doc201GridKey): string | null {
    const typeId = typeIdByKey[key]
    // LESC lives on employees.license_expiry_date, not employee_document_records
    // — there is no document_types row to filter the records tab by.
    if (!detachmentId || !typeId) return null
    return `?tab=records&window=expired&detachment=${detachmentId}&type=${typeId}`
  }

  // The CSV follows the chip, like the monthly-history card: the view's type
  // columns, the view's Expired total, no target columns when narrowed or no target exists, and a
  // per-view filename suffix. Guards / Worst overdue stay all-docs (labelled).
  // Rank is the table's own "#": a group's stores all carry their group's rank, and the SA group column (only while grouping is on) names it.
  const csvRows = useMemo(
    () => entries.flatMap((e, i) => (e.children ?? [e.row]).map((r) => ({ r, rank: i + 1, saGroup: e.label ?? '' }))).map(({ r, rank, saGroup }) => ({
      rank,
      detachment: r.detachmentName,
      sa_group: saGroup,
      // Blank, never a stale all-documents figure, where the selection can't be recounted from the per-document counts.
      guards_expired: selectionFigures(r, viewKeys).guards ?? '',
      guards_expiring: selectionFigures(r, viewKeys).expiringGuards ?? '',
      expired_docs: expiredIn(r, viewKeys),
      // Blank for a site with nothing expired (an expiring-only row): "0 days overdue" would claim a figure.
      worst_days_overdue: expiredIn(r, viewKeys) === 0 ? '' : selectionFigures(r, viewKeys).worst ?? '',
      // Raw numbers, never a "+123" display string: a `+`-leading cell is a
      // formula-injection vector, so the shared escaper text-marks it and
      // Excel then shows `'+123` literally. Emit at the producer (#930).
      target: targetFor(targets, r)?.value ?? '',
      target_month: targetFor(targets, r)?.month ?? '',
      to_target: targetFor(targets, r) ? r.expiredDocs - targetFor(targets, r)!.value : '',
      ...Object.fromEntries(typeCols.map((k) => [DOC201_GRID_SHORT_LABELS[k], r.perType[k] ?? 0])),
    })),
    [entries, typeCols, targets, viewKeys],
  )
  const csvColumns = useMemo<ColumnDef<(typeof csvRows)[number]>[]>(
    () => [
      { label: 'Rank', field: 'rank' },
      { label: 'Detachment', field: 'detachment' },
      ...(!grouped ? [] : [{ label: 'SA group', field: 'sa_group' }]),
      { label: narrowed ? 'Guards with expired (selected documents)' : 'Guards with expired', field: 'guards_expired' },
      { label: narrowed ? 'Guards expiring within 30 days (selected documents)' : 'Guards expiring within 30 days', field: 'guards_expiring' },
      { label: 'Expired docs', field: 'expired_docs' },
      { label: narrowed ? 'Worst days overdue (selected documents)' : 'Worst days overdue', field: 'worst_days_overdue' },
      ...(!showDistance ? [] : [
        { label: 'Target', field: 'target' },
        { label: 'Target month', field: 'target_month' },
        { label: 'To target', field: 'to_target' },
      ]),
      ...typeCols.map((k) => ({
        label: DOC201_GRID_SHORT_LABELS[k],
        field: DOC201_GRID_SHORT_LABELS[k],
      })),
    ] as ColumnDef<(typeof csvRows)[number]>[],
    [typeCols, narrowed, showDistance, grouped],
  )

  // Toggle selection: clicking the already-selected row clears it. Keyboard:
  // Enter/Space on the focused row activate the same toggle (the app-wide
  // clickable-row pattern — tabIndex + onKeyDown + focus ring; see
  // guard-movement/tracker/TrackerSection.tsx). Type cells and the View button
  // are interactive children, so both handlers ignore events from inside them.
  // ARIA: deliberately left off — this is a selection toggle, not a real
  // checkbox or a `role="grid"` cell, and `aria-selected` isn't valid on a
  // plain `<table>` row; the visible bg/ring communicates selected state.
  function toggleSelect(detachmentId: string | null) {
    if (!detachmentId) return
    onSelect(detachmentId)
  }
  const rowActivationProps = (r: RankedDetachmentRow) => (
    r.detachmentId == null ? {} : {
      onClick: (e: React.MouseEvent) => {
        if ((e.target as HTMLElement).closest('a,button,input,label')) return
        toggleSelect(r.detachmentId)
      },
      tabIndex: 0,
      onKeyDown: (e: React.KeyboardEvent) => {
        if (e.target !== e.currentTarget) return
        if (e.key !== 'Enter' && e.key !== ' ') return
        e.preventDefault()
        toggleSelect(r.detachmentId)
      },
    }
  )

  const BusySpinner = () => (
    <>
      <svg aria-hidden viewBox="0 0 24 24" className="size-3.5 shrink-0 animate-spin text-muted-foreground">
        <circle cx="12" cy="12" r="10" fill="none" stroke="currentColor" strokeWidth="3" className="opacity-25" />
        <path d="M12 2a10 10 0 0 1 10 10" fill="none" stroke="currentColor" strokeWidth="3" strokeLinecap="round" />
      </svg>
      <span className="sr-only">Loading documents…</span>
    </>
  )

  /** One store's desktop row (a flat detachment, or a store under an opened SA group: no rank, indented). */
  const desktopStoreRow = (r: RankedDetachmentRow, rank: number | null, child: boolean) => {
                  const clickable = r.detachmentId != null
                  const isSelected = clickable && r.detachmentId === selectedId
                  const isBusy = clickable && r.detachmentId === busyId
                  const worst = worstTypeCount(r, viewKeys)
                  const fig = selectionFigures(r, viewKeys)
                  // Sticky cells need their own background — a bg on the <tr>
                  // paints behind them, so they'd go transparent on scroll.
                  const stickyBg = isSelected
                    ? 'bg-muted'
                    : cn('bg-card', clickable && 'group-hover:bg-muted')
                  return (
                    <tr
                      key={r.detachmentId ?? 'unassigned'}
                      {...rowActivationProps(r)}
                      className={cn('group', clickable && 'cursor-pointer hover:bg-muted', isSelected && 'bg-muted')}
                    >
                      <td
                        className={cn('sticky left-0 z-10 w-11 border-b px-0 py-2 text-center', stickyBg, isSelected && 'border-l-2 border-l-ring')}
                        onClick={(e) => e.stopPropagation()}
                      >
                        {clickable && (
                          <label className={cn(TAP_ICON_MD, STICKY_TICK_BOX, 'flex items-center justify-center cursor-pointer')} onClick={(e) => e.stopPropagation()}>
                            {/* tap-ok: the 44px box is the wrapping <label>, not the 16px glyph */}
                            <input
                              type="checkbox"
                              aria-label={`Select ${r.detachmentName}`}
                              checked={ticked.has(r.detachmentId as string)}
                              onChange={() => toggleTick(r.detachmentId as string)}
                            />
                          </label>
                        )}
                      </td>
                      <td className={cn('sticky left-11 z-10 w-10 border-b px-2 py-2 tabular-nums text-muted-foreground', stickyBg)}>
                        <span className={STICKY_RANK_BOX}>{rank ?? ''}</span>
                      </td>
                      <td className={cn('sticky left-[84px] z-10 border-b px-3 py-2 font-medium text-foreground', stickyBg)}>
                        <span className={cn('flex items-center gap-2', child && 'pl-5')}>
                          <span className="min-w-0 break-words">{r.detachmentName}</span>
                          {isBusy && <BusySpinner />}
                        </span>
                      </td>
                      <td className={cn('border-b px-3 py-2 font-bold text-destructive', TABLE_NUM)}>
                        <Figure value={fig.guards} />
                      </td>
                      <td className={cn('border-b px-3 py-2 text-foreground', TABLE_NUM)}>
                        <Figure value={fig.expiringGuards} />
                      </td>
                      <td className={cn('border-b px-3 py-2 text-foreground', TABLE_NUM)}>
                        <Figure value={fig.worst} suffix="d" none={fig.expired === 0} />
                      </td>
                      {showDistance && (
                        <td className="border-b px-3 py-2 text-right text-xs">
                          <VsTarget targets={targets} r={r} canEdit={canEditTargets} />
                        </td>
                      )}
                      {typeCols.map((k, idx) => {
                        const n = r.perType[k] ?? 0
                        const isWorst = typeCols.length > 1 && n > 0 && n === worst
                        const href = n > 0 ? recordsHref(r.detachmentId, k) : null
                        return (
                          <td
                            key={k}
                            title={isWorst ? `${DOC201_GRID_SHORT_LABELS[k]} is this detachment's worst document` : undefined}
                            className={cn(
                              'border-b px-3 py-2', TABLE_NUM,
                              n === 0 ? 'text-muted-foreground' : isWorst ? 'font-semibold text-destructive' : 'text-foreground',
                              idx === 0 && 'border-l',
                            )}
                          >
                            {n === 0 ? '—' : href ? (
                              <Link
                                href={href}
                                onClick={(e) => e.stopPropagation()}
                                title={`Show the ${r.detachmentName} guards with expired ${DOC201_GRID_SHORT_LABELS[k]}`}
                                className={cn(TAP_MD, 'inline-flex items-center md:inline rounded underline-offset-2 hover:underline')}
                              >
                                {n}
                              </Link>
                            ) : n}
                          </td>
                        )
                      })}
                      <td className={cn('sticky right-0 z-10 border-b border-l px-3 py-2 text-right', stickyBg)}>
                        {clickable && (
                          <div className="flex items-center justify-end gap-1">
                            <Button asChild variant="outline" size="xs" className={TAP_MD}>
                              {/* tap-ok: Link inside <Button asChild> needs nothing —
                                  Radix Slot merges the Button's own inline-flex and
                                  (via className above) its TAP_MD sizing onto this
                                  anchor at render. */}
                              <Link
                                href={`/dashboard/admin/deployment/expiring-files/detachment/${r.detachmentId}`}
                                onClick={(e) => e.stopPropagation()}
                                aria-label={`View the full 201 page for ${r.detachmentName}`}
                              >
                                View
                              </Link>
                            </Button>
                            <DetachmentDownloadMenu
                              detachmentId={r.detachmentId as string}
                              detachmentName={r.detachmentName}
                              selection={selection}
                              paper={paper}
                            />
                          </div>
                        )}
                      </td>
                    </tr>
                  )
  }

  /** The "Details" lines of a phone card: one per document type the row has expired (the worst type named in text, not by colour alone). */
  const typeDetails = (r: RankedDetachmentRow, worst: number, linked: boolean) => typeCols.flatMap((k) => {
    const n = r.perType[k] ?? 0
    if (n === 0) return []
    const isWorst = typeCols.length > 1 && n === worst
    const href = linked ? recordsHref(r.detachmentId, k) : null
    const label = DOC201_GRID_SHORT_LABELS[k]
    const linkClass = cn(TAP_MD, 'inline-flex items-center rounded underline-offset-2 hover:underline')
    return [{
      id: `type:${k}`,
      // The name and the count both open the filtered records (the name is the one link a screen reader hears; the count's twin is hidden from it).
      label: href ? (
        <Link href={href} onClick={(e) => e.stopPropagation()} aria-label={`${label}: ${n} expired, open the records`} className={linkClass}>{label}</Link>
      ) : label,
      value: (
        <span className={cn('tabular-nums', isWorst && 'font-semibold')}>
          {href ? (
            <Link href={href} onClick={(e) => e.stopPropagation()} aria-hidden="true" tabIndex={-1} className={linkClass}>{n}</Link>
          ) : n}
          {isWorst && <span className="font-normal text-muted-foreground"> · worst</span>}
        </span>
      ),
    }]
  })

  /** One store's phone card (a flat detachment, or a store under an opened SA group: no rank, indented). */
  const mobileStoreCard = (r: RankedDetachmentRow, rank: number | null, child: boolean) => {
    const clickable = r.detachmentId != null
    const isSelected = clickable && r.detachmentId === selectedId
    const isBusy = clickable && r.detachmentId === busyId
    const worst = worstTypeCount(r, viewKeys)
    const fig = selectionFigures(r, viewKeys)
    const hasTarget = targetFor(targets, r) != null
    const details = [
      ...typeDetails(r, worst, true),
      // A card with no target and no right to set one says nothing; one that can be set offers "Set".
      ...(showDistance && (hasTarget || (canEditTargets && r.detachmentId && r.expiredDocs > 0))
        ? [{ id: 'vs-target', label: hasTarget ? 'vs target' : 'Target', value: <VsTarget targets={targets} r={r} canEdit={canEditTargets} /> }]
        : []),
    ]
    return (
      // The card itself is not clickable (ListCard); this wrapper keeps the row's open-the-drill tap and key, like the table row.
      <li key={r.detachmentId ?? 'unassigned'} {...rowActivationProps(r)} className={cn(child && 'ml-5', clickable && 'cursor-pointer')}>
        <ListCard
          className={isSelected ? 'bg-muted ring-2 ring-ring' : undefined}
          name={<span className="flex items-center gap-2"><span className="min-w-0 break-words">{r.detachmentName}</span>{isBusy && <BusySpinner />}</span>}
          code={rank != null ? `#${rank}` : undefined}
          nameAction={clickable ? (
            <label className={cn(TAP_ICON_MD, '-mr-2 -mt-2 flex shrink-0 cursor-pointer items-center justify-center')} onClick={(e) => e.stopPropagation()}>
              {/* tap-ok: the 44px box is the wrapping <label>, not the 16px glyph */}
              <input
                type="checkbox"
                aria-label={`Select ${r.detachmentName}`}
                checked={ticked.has(r.detachmentId as string)}
                onChange={() => toggleTick(r.detachmentId as string)}
              />
            </label>
          ) : undefined}
          chips={[<StatusChip key="expired" tone="danger"><Figure value={fig.guards} /> guards w/ expired</StatusChip>]}
          fact={(
            <>
              <span className="tabular-nums"><Figure value={fig.expiringGuards} /></span> guards expiring ≤30d
              {' · worst '}
              <span className="tabular-nums"><Figure value={fig.worst} suffix="d" none={fig.expired === 0} /></span> overdue
            </>
          )}
          mainAction={clickable ? (
            <Button asChild variant="outline" size="sm" className={TAP_MD}>
              {/* tap-ok: Link inside <Button asChild> needs nothing —
                  Radix Slot merges the Button's own inline-flex and
                  (via className above) its TAP_MD sizing onto this
                  anchor at render. */}
              <Link
                href={`/dashboard/admin/deployment/expiring-files/detachment/${r.detachmentId}`}
                onClick={(e) => e.stopPropagation()}
                aria-label={`View the full 201 page for ${r.detachmentName}`}
              >
                View
              </Link>
            </Button>
          ) : undefined}
          menu={clickable ? (
            <DetachmentDownloadMenu
              detachmentId={r.detachmentId as string}
              detachmentName={r.detachmentName}
              selection={selection}
              paper={paper}
              size="sm"
            />
          ) : undefined}
          details={details}
        />
      </li>
    )
  }

  // ---- SA group rows ------------------------------------------------------------------------------------------------------
  // A group row stands for several stores of one chain client. Its figures come from the stores (sum / max; a dash when any store's cell is a
  // dash), its tick box ticks every store, its Download is one pack over all of them. The row never opens a drill: it expands / collapses.
  const groupMeta = (e: RankedEntry) => {
    const children = e.children ?? []
    const ids = children.flatMap((c) => (c.detachmentId ? [c.detachmentId] : []))
    return {
      children, ids, label: e.label ?? e.row.detachmentName, open: expanded.has(e.key),
      fig: groupFigures(children, viewKeys), tick: groupTickState(ids, ticked),
      target: groupTargetValue(children, targets), worst: worstTypeCount(e.row, viewKeys),
    }
  }
  const groupToggle = (e: RankedEntry, g: ReturnType<typeof groupMeta>) => (
    <button
      type="button"
      aria-expanded={g.open}
      onClick={() => toggleExpanded(e.key)}
      title={g.open ? 'Hide the stores of this group' : 'Show the stores of this group'}
      className={cn(TAP_MD, 'inline-flex min-w-0 items-center gap-1.5 rounded text-left font-medium text-foreground')}
    >
      <ChevronRight aria-hidden="true" className={cn('h-4 w-4 shrink-0 text-muted-foreground transition-transform', g.open && 'rotate-90')} />
      {/* Phone: the name wraps and the store count sits under it (one row left the name ~3 letters); md+: one line, the name wraps if it must. */}
      <span className="flex min-w-0 flex-col md:flex-row md:items-center md:gap-1.5">
        <span className="min-w-0 break-words">{g.label}</span>
        <span className="shrink-0 text-xs font-normal text-muted-foreground">{storeCountLabel(g.children.length)}</span>
      </span>
    </button>
  )
  const groupTickBox = (g: ReturnType<typeof groupMeta>, className: string) => (
    <label className={cn(TAP_ICON_MD, className, 'flex items-center justify-center cursor-pointer')} onClick={(ev) => ev.stopPropagation()}>
      {/* tap-ok: the 44px box is the wrapping <label>, not the 16px glyph */}
      <input
        type="checkbox"
        aria-label={`Select all ${storeCountLabel(g.children.length)} of ${g.label}`}
        checked={g.tick.all}
        ref={(el) => { if (el) el.indeterminate = g.tick.some }}
        onChange={() => toggleGroupTick(g.ids)}
      />
    </label>
  )
  const groupActivation = (e: RankedEntry) => ({
    onClick: (ev: React.MouseEvent) => {
      if ((ev.target as HTMLElement).closest('a,button,input,label')) return
      toggleExpanded(e.key)
    },
  })

  const desktopGroupRow = (e: RankedEntry, rank: number) => {
    const g = groupMeta(e)
    const stickyBg = 'bg-muted group-hover:bg-accent'
    return (
      <tr key={e.key} {...groupActivation(e)} className="group cursor-pointer bg-muted hover:bg-accent">
        <td className={cn('sticky left-0 z-10 w-11 border-b px-0 py-2 text-center', stickyBg)} onClick={(ev) => ev.stopPropagation()}>
          {groupTickBox(g, STICKY_TICK_BOX)}
        </td>
        <td className={cn('sticky left-11 z-10 w-10 border-b px-2 py-2 tabular-nums text-muted-foreground', stickyBg)}>
          <span className={STICKY_RANK_BOX}>{rank}</span>
        </td>
        <td className={cn('sticky left-[84px] z-10 border-b px-3 py-2', stickyBg)}>{groupToggle(e, g)}</td>
        <td className={cn('border-b px-3 py-2 font-bold text-destructive', TABLE_NUM)}><Figure value={g.fig.guards} /></td>
        <td className={cn('border-b px-3 py-2 text-foreground', TABLE_NUM)}><Figure value={g.fig.expiringGuards} /></td>
        <td className={cn('border-b px-3 py-2 text-foreground', TABLE_NUM)}><Figure value={g.fig.worst} suffix="d" none={g.fig.expired === 0} /></td>
        {showDistance && (
          <td className="border-b px-3 py-2 text-right text-xs"><GroupVsTarget expired={g.fig.expired} target={g.target} /></td>
        )}
        {typeCols.map((k, idx) => {
          const n = e.row.perType[k] ?? 0
          const isWorst = typeCols.length > 1 && n > 0 && n === g.worst
          return (
            <td
              key={k}
              className={cn(
                'border-b px-3 py-2', TABLE_NUM,
                n === 0 ? 'text-muted-foreground' : isWorst ? 'font-semibold text-destructive' : 'text-foreground',
                idx === 0 && 'border-l',
              )}
            >
              {n === 0 ? '—' : n}
            </td>
          )
        })}
        <td className={cn('sticky right-0 z-10 border-b border-l px-3 py-2 text-right', stickyBg)}>
          <div className="flex items-center justify-end gap-1">
            <DetachmentDownloadMenu detachmentIds={g.ids} detachmentName={g.label} selection={selection} paper={paper} />
          </div>
        </td>
      </tr>
    )
  }

  const mobileGroupCard = (e: RankedEntry, rank: number) => {
    const g = groupMeta(e)
    return (
      <li key={e.key} {...groupActivation(e)} className="cursor-pointer">
        <ListCard
          name={<>{g.label} <span className="text-xs font-normal text-muted-foreground">· {storeCountLabel(g.children.length)}</span></>}
          code={`#${rank}`}
          nameAction={groupTickBox(g, '-mr-2 -mt-2 shrink-0')}
          chips={[<StatusChip key="expired" tone="danger"><Figure value={g.fig.guards} /> guards w/ expired</StatusChip>]}
          fact={(
            <>
              <span className="tabular-nums"><Figure value={g.fig.expiringGuards} /></span> guards expiring ≤30d
              {' · worst '}
              <span className="tabular-nums"><Figure value={g.fig.worst} suffix="d" none={g.fig.expired === 0} /></span> overdue
            </>
          )}
          mainAction={(
            <Button
              type="button"
              variant="outline"
              size="sm"
              className={TAP_MD}
              aria-expanded={g.open}
              aria-label={`${g.open ? 'Hide' : 'Show'} stores of ${g.label}`}
              onClick={() => toggleExpanded(e.key)}
            >
              {g.open ? 'Hide stores' : 'Show stores'}
            </Button>
          )}
          menu={<DetachmentDownloadMenu detachmentIds={g.ids} detachmentName={g.label} selection={selection} paper={paper} size="sm" />}
          details={[
            ...typeDetails(e.row, g.worst, false),
            ...(showDistance && g.target != null
              ? [{ id: 'vs-target', label: 'vs target', value: <GroupVsTarget expired={g.fig.expired} target={g.target} /> }]
              : []),
          ]}
        />
      </li>
    )
  }

  /** One top-level row: a flat detachment, or an SA group followed by its stores while it is open. */
  const renderEntry = (e: RankedEntry, rank: number, mode: 'desktop' | 'mobile') => {
    const store = (r: RankedDetachmentRow, rk: number | null, child: boolean) => (mode === 'desktop' ? desktopStoreRow(r, rk, child) : mobileStoreCard(r, rk, child))
    if (!e.children) return store(e.row, rank, false)
    const g = groupMeta(e)
    return (
      <Fragment key={e.key}>
        {mode === 'desktop' ? desktopGroupRow(e, rank) : mobileGroupCard(e, rank)}
        {g.open && g.children.map((c) => store(c, null, true))}
      </Fragment>
    )
  }

  return (
    <SectionCard
      title="Expired — by detachment"
      description={
        <>
          Click a row to open that detachment&apos;s guard grid below, or <span className="font-medium">View</span> for the full 201 page.
          Click a type count for those records. <span className="font-medium">Download</span> gets one detachment&apos;s chase list; tick rows to get several at once.
          {grouped && ' Chain stores are grouped by SA: click an SA row to show its stores.'}
        </>
      }
      actions={rows.length > 0 ? (
        <>
          <ListExportMenu<(typeof csvRows)[number]>
            label="Expired — by detachment"
            csv={{
              filename: `expired-by-detachment${csvSuffix}`,
              columns: csvColumns,
              rows: csvRows,
            }}
          />
          {/* The three chase packs and the two selects that shape them (Paper, Sites) live in ONE menu. A popover, not a DropdownMenu: it holds
              form controls and progress buttons. Radix gives the trigger aria-expanded + aria-haspopup="dialog", closes on Escape and hands
              focus back to the trigger. Hard copies / Backlog targets stay outside: they are plain links, not part of the pack options. */}
          {/* The paper size also shapes every row, group and selection PDF on this card, so it stays visible while its control sits in the menu
              (outside the trigger, so the button's name stays "Downloads"). */}
          <span data-testid="downloads-paper" className="text-xs text-muted-foreground">Paper: {PAPER_LABELS[paper].split(' (')[0]}</span>
          <Popover open={packsOpen} onOpenChange={(open) => { if (open || packsBusy === 0) setPacksOpen(open) }}>
            <PopoverTrigger asChild>
              <button
                type="button"
                aria-busy={packsBusy > 0}
                title="Print or Excel packs for every detachment, and the paper size (used by every PDF on this card, incl. each row's) and site scope they use"
                className={cn(TAP_MD, 'inline-flex items-center gap-1.5 rounded-md border px-2.5 py-1.5 text-xs font-medium text-foreground hover:bg-muted')}
              >
                {packsBusy > 0 && <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />}
                Downloads
                <ChevronDown className="h-3.5 w-3.5" aria-hidden="true" />
              </button>
            </PopoverTrigger>
            <PopoverContent
              align="end"
              aria-label="Download chase packs"
              className="w-80 max-w-[calc(100vw-2rem)] space-y-3 p-3"
              onInteractOutside={(e) => { if (packsBusy > 0) e.preventDefault() }}
            >
              <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
                <PaperSelect id="pack-paper" value={paper} onChange={setPaper} />
                <span className="inline-flex items-center gap-1.5">
                  <label htmlFor="pack-min-guards" className="text-xs text-muted-foreground">Sites</label>
                  <select
                    id="pack-min-guards"
                    value={minGuards}
                    onChange={(e) => setMinGuards(Number(e.target.value))}
                    title="Which sites get their own page in the pack. Every site is listed on the cover either way, and any site can still be printed on its own from its detachment page. Fewer pages to print — the pack still takes about a minute to build."
                    className={cn(TAP_SELECT_MD, 'rounded-md border bg-card px-2 text-xs text-foreground')}
                  >
                    {PACK_MIN_GUARDS_PRESETS.map((n) => (
                      <option key={n} value={n}>
                        {n === DEFAULT_MIN_GUARDS ? 'All sites' : `${n}+ guards to chase`}
                      </option>
                    ))}
                  </select>
                </span>
              </div>
              {/* Both packs render every detachment (~50s on prod), so they use
                  the progress button rather than a plain link into a blank tab. */}
              <div className="flex flex-col items-stretch gap-1 [&>button]:w-full [&>button]:justify-center">
                <ChasePackButton
                  href={allPackHref('pdf')}
                  label="Print pack (all detachments)"
                  title={`One PDF: cover index + a chase list for every detachment with expired or expiring documents${scopeLabel ? ` - ${scopeLabel}` : ''}. Takes about a minute.`}
                  fallbackFilename="201-chase-pack.pdf"
                  describedBy="pack-paper pack-min-guards"
                  onBusyChange={onPackBusy}
                />
                {/* The spreadsheet twin: same detachments and documents, one "All guards" sheet + one sheet per detachment. */}
                <ChasePackButton
                  kind="xlsx"
                  href={allPackHref('xlsx')}
                  label="Excel pack (all detachments)"
                  title={`One workbook: an "All guards" sheet + a sheet for every detachment with expired or expiring documents${scopeLabel ? ` - ${scopeLabel}` : ''}. Takes up to a minute.`}
                  fallbackFilename="201-chase-pack.xlsx"
                  describedBy="pack-min-guards"
                  onBusyChange={onPackBusy}
                />
                <ChasePackButton
                  href={medicalPackHref()}
                  label="Medical only"
                  title="Chase pack covering only APE and Chest PA — the medical officer's documents. Takes about a minute."
                  fallbackFilename="201-chase-pack-medical.pdf"
                  describedBy="pack-paper pack-min-guards"
                  onBusyChange={onPackBusy}
                />
              </div>
            </PopoverContent>
          </Popover>
          {/* The paper originals HR still waits for, every site, one checklist (the per-site one is on the detachment page). */}
          <a
            href="/dashboard/admin/deployment/expiring-files/bring-originals/pdf"
            target="_blank"
            rel="noopener noreferrer"
            title="Printable checklist of the paper originals HR is still waiting for, every detachment"
            className={cn(TAP_MD, 'inline-flex items-center rounded-md border px-2.5 py-1.5 text-xs font-medium text-foreground hover:bg-muted')}
          >
            Hard copies to bring (all sites)
          </a>
          <Link
            href="/dashboard/admin/deployment/expiring-files/targets"
            title="Set a backlog target per detachment — lights up the vs-target column and this table's distance-to-target sort"
            className={cn(TAP_MD, 'inline-flex items-center rounded-md border px-2.5 py-1.5 text-xs font-medium text-foreground hover:bg-muted')}
          >
            Backlog targets
          </Link>
        </>
      ) : undefined}
    >
    <div className="mt-3 space-y-3">
      {rows.length > 0 && (
        <div className="flex flex-wrap items-center gap-1.5">
        <DocFilterChips view={activeView} onSelect={(id) => applySelection(filterViewSelection(id))} ariaLabel="Filter detachments by document" />
        {/* The chips are presets of this selection; a hand-picked set lights none of them. */}
        <DocSelectControl
          selection={selection}
          onChange={applySelection}
          onReset={() => applySelection(baseline)}
          resetDisabled={sameDocSelection(selection, baseline)}
        />
        {hasGroups && (
          <SaGroupSwitch checked={groupSa} onChange={(on) => { setGroupSa(on); goToPage(1) }} className="ml-auto" />
        )}
        </div>
      )}

      {saGroupsError && rows.length > 0 && (
        <Alert role="status" className="border-warning-border bg-warning-surface text-warning-fg-strong">
          <TriangleAlert aria-hidden="true" />
          <AlertDescription className="text-warning-fg-strong">{SA_GROUPS_ERROR_NOTICE}</AlertDescription>
        </Alert>
      )}

      {narrowed && hiddenCount > 0 && (
        <p className="text-xs text-muted-foreground">
          {hiddenCount} detachment{hiddenCount === 1 ? '' : 's'} with no expired {viewLabel} hidden
        </p>
      )}

      {unavailable ? (
        <LoadFailedAlert what="the expired documents by detachment" />
      ) : rows.length === 0 ? (
        <EmptyState kind="nothing-yet" message="No expired documents for any detachment — every active guard is current." />
      ) : visibleRows.length === 0 ? (
        <EmptyState kind="no-match" message={<>No detachment has expired {activeView ? viewLabel : 'documents among the selected ones'}{activeView ? ' documents' : ''}.</>} onClearFilters={() => applySelection(filterViewSelection('all'))} />
      ) : (
        <>
          <DetachmentSelectionBar
            detachmentIds={tickedIds}
            selection={selection}
            paper={paper}
            onClear={clearTicks}
            noun="detachment"
            offPageCount={tickedOffPage}
          />
          {/* ---------- Desktop: the wide table ---------- */}
          <ScrollHintRow className="hidden rounded-md border md:block">
            <table
              className="w-full border-separate border-spacing-0 text-sm"
              style={{ minWidth: `${(narrowed ? 600 : 660) + typeCols.length * 76}px` }}
            >
              <thead className="text-muted-foreground">
                <tr>
                  <th
                    scope="col"
                    rowSpan={2}
                    className="sticky left-0 z-20 w-11 border-b bg-muted px-0 py-2 text-center align-bottom font-medium"
                  >
                    <label className={cn(TAP_ICON_MD, STICKY_TICK_BOX, 'flex items-center justify-center cursor-pointer')} title={`Tick the ${pageSelectable.length} detachments on this page (ticks on other pages are kept)`}>
                      {/* tap-ok: the 44px box is the wrapping <label>, not the 16px glyph */}
                      <input
                        type="checkbox"
                        aria-label={`Select all ${pageSelectable.length} detachments on this page`}
                        checked={allTicked}
                        ref={(el) => { if (el) el.indeterminate = someTicked }}
                        onChange={toggleAll}
                        disabled={pageSelectable.length === 0}
                      />
                    </label>
                  </th>
                  <th
                    scope="col"
                    rowSpan={2}
                    className="sticky left-11 z-20 w-10 border-b bg-muted px-2 py-2 text-left align-bottom font-medium"
                  >
                    <span className={STICKY_RANK_BOX}>#</span>
                  </th>
                  <SortHeader
                    label="Detachment"
                    sortKey="name"
                    sort={sort}
                    onSort={applySort}
                    rowSpan={2}
                    align="left"
                    className={cn('sticky left-[84px] z-20 border-b bg-muted align-bottom', SORT_TH)}
                    innerClassName="min-w-[11rem]"
                  />
                  <SortHeader
                    label="Gds w/ Expired"
                    sortKey="guards"
                    sort={sort}
                    onSort={applySort}
                    rowSpan={2}
                    title={narrowed
                      ? 'Sort by guards with a selected document expired (a dash means the exact figure needs the full list)'
                      : 'Guards with at least one expired document. Ties: more expired documents first, then name'}
                    className={cn('border-b bg-muted align-bottom [&_button]:whitespace-normal [&_button]:text-right [&_button]:leading-tight', SORT_TH)}
                  />
                  <SortHeader
                    label="Gds Expiring ≤30d"
                    sortKey="expiring"
                    sort={sort}
                    onSort={applySort}
                    rowSpan={2}
                    title={narrowed
                      ? 'Sort by guards with a selected document due within 30 days (a dash means the exact figure needs the full list)'
                      : 'Guards with at least one document due within the next 30 days'}
                    className={cn('border-b bg-muted align-bottom [&_button]:whitespace-normal [&_button]:text-right [&_button]:leading-tight', SORT_TH)}
                  />
                  <SortHeader
                    label="Worst overdue"
                    sortKey="worst"
                    sort={sort}
                    onSort={applySort}
                    rowSpan={2}
                    title={narrowed ? 'Sort by worst overdue among the selected documents (a dash means the exact figure needs the full list)' : undefined}
                    className={cn('border-b bg-muted align-bottom [&_button]:whitespace-normal [&_button]:text-right [&_button]:leading-tight', SORT_TH)}
                  />
                  {showDistance && (
                    <SortHeader
                      label="vs target"
                      info={<VsTargetInfo />}
                      sortKey="distance"
                      sort={sort}
                      onSort={applySort}
                      rowSpan={2}
                      title="Sort by distance to the owner-set target — sites with no target sort last"
                      className={cn('border-b bg-muted align-bottom', SORT_TH)}
                    />
                  )}
                  {typeCols.length > 0 && (
                    <th
                      scope="colgroup"
                      colSpan={typeCols.length}
                      className={cn('border-b border-l bg-muted text-left', TH)}
                    >
                      Expired documents by type
                    </th>
                  )}
                  {/* Pinned right: with 8 type columns the table scrolls
                      horizontally, and an action you have to scroll to find
                      is an action nobody uses. */}
                  <th scope="col" rowSpan={2} className={cn('sticky right-0 z-20 border-b border-l bg-muted text-right align-bottom', TH)}>
                    Actions
                  </th>
                </tr>
                {typeCols.length > 0 && (
                  <tr>
                    {typeCols.map((k, idx) => (
                      <SortHeader
                        key={k}
                        label={DOC201_GRID_SHORT_LABELS[k]}
                        sortKey={`type:${k}` as SortKey}
                        sort={sort}
                        onSort={applySort}
                        title={`Sort by expired ${DOC201_GRID_SHORT_LABELS[k]} documents`}
                        className={cn('border-b bg-muted align-bottom', idx === 0 && 'border-l', SORT_TH)}
                      />
                    ))}
                  </tr>
                )}
              </thead>
              <tbody>
                {pageRows.map((e, i) => renderEntry(e, (safePage - 1) * perPage + i + 1, 'desktop'))}
              </tbody>
              <tfoot className="text-foreground">
                <tr className="font-semibold">
                  <th
                    scope="row"
                    colSpan={3}
                    className="sticky left-0 z-10 border-t bg-muted px-3 py-2 text-left"
                  >
                    Totals <span className="font-normal text-muted-foreground">· {narrowed ? '' : 'all '}{visibleRows.length} detachment{visibleRows.length === 1 ? '' : 's'}</span>
                  </th>
                  <td className="border-t bg-muted px-3 py-2 text-right tabular-nums text-destructive">
                    <Figure value={totals.guards} />
                  </td>
                  <td className="border-t bg-muted px-3 py-2 text-right tabular-nums">
                    <Figure value={totals.expiringGuards} />
                  </td>
                  <td className="border-t bg-muted px-3 py-2 text-right tabular-nums font-normal text-muted-foreground" title={totals.worst == null ? RECOUNT_HINT : 'Longest overdue anywhere'}>
                    {totals.worst == null || totals.expiredDocs === 0 ? '—' : `${totals.worst}d`}
                  </td>
                  {showDistance && (
                    <td
                      className="border-t bg-muted px-3 py-2 text-right text-xs font-normal text-muted-foreground"
                      title="Total backlog still to clear across every site that has a target"
                    >
                      {totals.targeted === 0
                        ? '—'
                        : totals.toClear > 0 ? `+${totals.toClear}` : 'met'}
                    </td>
                  )}
                  {typeCols.map((k, idx) => (
                    <td
                      key={k}
                      className={cn('border-t bg-muted px-3 py-2 text-right tabular-nums', idx === 0 && 'border-l')}
                    >
                      {totals.perType[k] ?? 0}
                    </td>
                  ))}
                  <td className="sticky right-0 z-10 border-t border-l bg-muted px-3 py-2" />
                </tr>
              </tfoot>
            </table>
          </ScrollHintRow>
          {narrowed && (
            <Alert role="status" className="hidden border-warning-border bg-warning-surface text-warning-fg-strong md:grid">
              <TriangleAlert aria-hidden="true" />
              <AlertDescription className="text-xs text-warning-fg-strong">
                Showing {viewLabel} only. The guard columns and Worst overdue are exact only where the per-document counts allow it
                (a single document, or every document the site has expired); a dash means the exact figure needs the full list: open View.
                The vs-target column is hidden — targets were set against the all-documents totals.
              </AlertDescription>
            </Alert>
          )}

          {/* ---------- Mobile: one card per detachment ---------- */}
          {/* Cards have no header row, so the sort lives in a dropdown. */}
          {/* Wraps: the tick label stays one line and the Sort select drops under it on a narrow phone. */}
          <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 md:hidden">
            <label className={cn(TAP_MD, 'inline-flex items-center gap-2 whitespace-nowrap text-xs text-foreground')}>
              {/* tap-ok: the wrapping <label> carries TAP_MD and is the real target; a tap on it is forwarded to this checkbox. */}
              <input
                type="checkbox"
                checked={allTicked}
                ref={(el) => { if (el) el.indeterminate = someTicked }}
                onChange={toggleAll}
                disabled={pageSelectable.length === 0}
              />
              Select all {pageSelectable.length} on this page
            </label>
            <MobileSortSelect sort={sort} typeCols={typeCols} showDistance={showDistance} onSort={setSortDirect} />
          </div>
          {narrowed && (
            <Alert role="status" className="border-warning-border bg-warning-surface text-warning-fg-strong md:hidden">
              <TriangleAlert aria-hidden="true" />
              <AlertDescription className="text-xs text-warning-fg-strong">
                Showing {viewLabel} only. A dash for a guard count or worst overdue means the exact figure needs the full list: open View.
                vs target is hidden — targets were set against all documents.
              </AlertDescription>
            </Alert>
          )}
          <ul className="space-y-2 md:hidden">
            {pageRows.map((e, i) => renderEntry(e, (safePage - 1) * perPage + i + 1, 'mobile'))}
            <li className="rounded-lg border bg-muted p-3 text-sm">
              <span className="font-semibold text-foreground">Totals</span>
              <span className="text-muted-foreground"> · {narrowed ? '' : 'all '}{visibleRows.length} detachment{visibleRows.length === 1 ? '' : 's'}</span>
              <p className="mt-0.5 text-xs text-muted-foreground">
                <span className="font-bold text-destructive tabular-nums"><Figure value={totals.guards} /></span> guards with expired
                {' · '}
                <span className="tabular-nums"><Figure value={totals.expiringGuards} /></span> expiring ≤30d
                {' · worst '}
                <span className="tabular-nums"><Figure value={totals.worst} suffix="d" none={totals.expiredDocs === 0} /></span>
              </p>
            </li>
          </ul>

          {/* The Renewed card's pager: "Showing 1–10 of N", PER PAGE, Prev / Next, plus numbered page buttons. Shown once there is more than
              the smallest page size of rows. */}
          {entries.length > RANKED_PER_PAGE_OPTIONS[0] && (
          <div data-testid="ranked-pager" className="overflow-hidden rounded-md border">
            <PaginationFooter
              page={safePage}
              perPage={perPage}
              total={entries.length}
              prevHref={safePage > 1 ? hrefForPage(safePage - 1) : null}
              nextHref={safePage < pages ? hrefForPage(safePage + 1) : null}
              perPageOptions={RANKED_PER_PAGE_OPTIONS}
              perPageLabel={rankedPerPageLabel}
              onPerPageChange={changePerPage}
              onPageSelect={goToPage}
              onNavigate={(href) => goToPage(parseRankedPage(new URLSearchParams(href.replace(/^\?/, '')).get('dpage')) ?? 1)}
              alwaysShow
            />
          </div>
          )}
        </>
      )}
    </div>
    </SectionCard>
  )
}
