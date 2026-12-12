// app/dashboard/admin/deployment/expiring-files/overview/HardCopiesSection.tsx
// Client island of the Overview "Hard copies outstanding" card. Four views, all URL-backed and written shallow (history.replaceState; the
// server-read params are only the first paint):
//   By detachment (?copysort)  hard copies missing / promised / overdue / with a supervisor per site, each count a drill into the next view; chain stores
//        (clients with gapless_store_groups) group ONE ROW PER SA (lib/doc201/sa-grouping.ts; "Group single post stores by SA" switch, default ON, remembered):
//        an SA row is a button (aria-expanded) over its stores, sums their counts, ticks / downloads all of them; a tick column
//        feeds the selection bar (one Hard copies PDF / Excel for just the ticked sites, `?det=`). Ticks are kept by detachment id across paging, sorting
//        and view switches, like the Overview's other by-detachment tables (RankedSection, MissingByDetachmentTable). A hand-built table from `md` up (SA
//        group rows, tick column, totals footer); below `md` a ListCard per site / SA group (as RankedSection) with a Sort select;
//   Outstanding hard copies (?copyview=outstanding, ?copyfilter=, ?copydet=, ?copyosort=)  the documents behind ONE card number, read from the same
//        projection the numbers come from (so it lists exactly that many rows, undated documents included); a link opens the dated subset in All records;
//   Past due date (?copyview=overdue, ?copypsort=)  who promised the original and has not delivered it: ONE flat sortable table (an old
//        ?copygroup=guard|promiser link starts sorted by that column), with the promiser's reminder delivery state where the viewer is allowed to see it (HR);
//   With supervisors (?copyview=supervisors)  originals a supervisor collected and still holds, sortable by column (client-only).
// The three flat lists are a ResponsiveTable (cardVariant="list": a table from `md`, a ListCard per row below it) with the same sort keys behind the
// headers and the phone Sort select. The list views load on demand through loadHardCopyListAction. A failed read shows a Retry, never an empty "nothing outstanding".
'use client'

import { Fragment, useCallback, useEffect, useMemo, useRef, useState, type ReactNode, type SyntheticEvent } from 'react'
import { ChevronDown, ChevronRight, OctagonAlert, TriangleAlert } from 'lucide-react'
import Link from 'next/link'
import { useSearchParams } from 'next/navigation'
import StaffTag from '@/components/doc201/StaffTag'
import { ListExportMenu } from '@/components/dashboard/ListExportMenu'
import ResponsiveTable, { type RTColumn } from '@/components/cards/responsive-table/ResponsiveTable'
import { SortButton, SortableTh } from '@/components/tables/SortableTh'
import { Alert, AlertDescription } from '@/components/ui/alert'
import { Button } from '@/components/ui/button'
import { EmptyState } from '@/components/ui/empty-state'
import { ListCard } from '@/components/ui/list-card'
import { LoadFailedAlert } from '@/components/ui/load-failed-alert'
import { StatusChip } from '@/components/ui/status-chip'
import { TABLE_NUM, TABLE_TD, TABLE_TH } from '@/lib/ui/table-styles'
import { useRememberedPageSize } from '@/lib/ui/use-remembered-page-size'
import MobileSortControl from '@/components/admin/queue-page/MobileSortControl'
import type { ColumnDef as QueueColumnDef } from '@/components/admin/queue-page/types'
import PaginationFooter from '@/components/admin/queue-page/PaginationFooter'
import { TAP_ICON_MD, TAP_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'
import { formatShortDatePHT } from '@/lib/datetime/pht'
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@/components/ui/dropdown-menu'
import { detachmentChaseHref, hardCopiesHref } from '@/lib/doc201/chase-downloads'
import {
  SA_GROUPS_ERROR_NOTICE, flattenEntries, groupRows, groupTickState, hasAnyGroup, pageEntries, sortEntries, storeCountLabel, toggleGroupTicks,
  type SaGroupMap, type TopEntry,
} from '@/lib/doc201/sa-grouping'
import SaGroupSwitch, { useSaGroupingPref } from './SaGroupSwitch'
import DetachmentSelectionBar from '../DetachmentSelectionBar'
import type { ColumnDef } from '@/lib/dashboard/csv-export'
import { loadHardCopyListAction, loadOutstandingHardCopiesAction } from './hard-copy-actions'
import SectionCard from './SectionCard'
import {
  BRING_ORIGINALS_ALL_HREF, DEFAULT_HARD_COPY_PER_PAGE, DEFAULT_HARD_COPY_SORT, DEFAULT_OUTSTANDING_SORT, HARD_COPY_CSV_COLUMNS, HARD_COPY_GROUP_LABELS, HARD_COPY_VIEWS,
  HARD_COPY_PER_PAGE_OPTIONS, HARD_COPY_VIEW_LABELS, OUTSTANDING_CSV_COLUMNS, OUTSTANDING_FILTERS, OUTSTANDING_FILTER_LABELS, formatHardCopySort, formatOutstandingSort,
  clampHardCopyPage, hardCopyLastPage, hardCopyRecordsHref, isDefaultOutstandingSort, pageSlice, nextOutstandingSort, outstandingCsvRows, outstandingPromiseText, sortOutstanding, hardCopyDrillAllHref, hardCopyDrillHref, isDefaultHardCopySort, nextHardCopySort,
  aggregateHardCopyRows, compareHardCopyRows, parseHardCopyPage, parseHardCopyView, parseOutstandingDetachment, parseOutstandingFilter, promiseCsvRows, promiserLabel, rowDeliveryText,
  DEFAULT_PAST_DUE_SORT, DEFAULT_SUPERVISOR_SORT, isDefaultPastDueSort, nextPastDueSort, nextSupervisorSort, pastDueExportGroup, sortPastDueRows, sortSupervisorRows,
  type HardCopyDetachmentRow, type PastDueSort, type SupervisorSort, type HardCopySort, type HardCopySortKey, type HardCopyView, type OutstandingFilter, type OutstandingRow,
  type OutstandingCsvRow, type OutstandingSort, type OutstandingSortKey, type PastDueSortKey, type PromiseCsvRow, type PromiseRow, type SupervisorSortKey,
} from './hard-copy-card'
import { actionFailureText } from '@/lib/ui/failure-text'

type Lists = { overdue: PromiseRow[] | null; supervisors: PromiseRow[] | null }
type Out = { filter: OutstandingFilter; detachmentId: string | null; sort: OutstandingSort }
type OutLoaded = { key: string; rows: OutstandingRow[] }
const outKey = (filter: OutstandingFilter, detachmentId: string | null) => `${filter}|${detachmentId ?? ''}`

type Paging = { page: number; perPage: number }

/** `copypage` / `copyper` are client-only (never read by the server action): written shallow with the rest, defaults omitted. */
function applyPaging(params: URLSearchParams, paging: Paging) {
  if (paging.page <= 1) params.delete('copypage'); else params.set('copypage', String(paging.page))
  if (paging.perPage === DEFAULT_HARD_COPY_PER_PAGE) params.delete('copyper'); else params.set('copyper', String(paging.perPage))
}

function syncUrl(view: HardCopyView, pastSort: PastDueSort, sort: HardCopySort, out: Out, paging: Paging) {
  const params = new URLSearchParams(window.location.search)
  applyPaging(params, paging)
  if (view === 'detachments') params.delete('copyview'); else params.set('copyview', view)
  params.delete('copygroup') // the old Group-by link param: its meaning now lives in ?copypsort=
  if (isDefaultPastDueSort(pastSort)) params.delete('copypsort'); else params.set('copypsort', `${pastSort.key}:${pastSort.dir}`)
  if (isDefaultHardCopySort(sort)) params.delete('copysort'); else params.set('copysort', formatHardCopySort(sort))
  if (view === 'outstanding') {
    params.set('copyfilter', out.filter)
    if (out.detachmentId) params.set('copydet', out.detachmentId); else params.delete('copydet')
    if (isDefaultOutstandingSort(out.sort)) params.delete('copyosort'); else params.set('copyosort', formatOutstandingSort(out.sort))
  } else {
    params.delete('copyfilter'); params.delete('copydet'); params.delete('copyosort')
  }
  const qs = params.toString()
  window.history.replaceState(null, '', `${window.location.pathname}${qs ? `?${qs}` : ''}${window.location.hash}`)
}

/** A thin adapter over the shared `SortableTh` for the By detachment table, which keeps its sort as { key, dir }. */
function SortHeader<K extends string>({ label, sortKey, sort, onSort, right }: {
  label: string; sortKey: K; sort: { key: K; dir: 'asc' | 'desc' }; onSort: (k: K) => void; right?: boolean
}) {
  const active = sort.key === sortKey
  return <SortableTh label={label} active={active} dir={active ? sort.dir : null} onSort={() => onSort(sortKey)} align={right ? 'right' : 'left'} />
}

/** The header cell of a ResponsiveTable column: the shared sort button, its aria-sort, and the same label for the card's Details. */
function sortCol<K extends string>(label: string, key: K, sort: { key: K; dir: 'asc' | 'desc' }, onSort: (k: K) => void) {
  const active = sort.key === key
  return {
    label: <SortButton label={label} active={active} dir={active ? sort.dir : null} onSort={() => onSort(key)} />,
    thAriaSort: (active ? (sort.dir === 'desc' ? 'descending' : 'ascending') : 'none') as 'ascending' | 'descending' | 'none',
    cardLabel: label,
  }
}

type SortOption = readonly [key: string, label: string, kind: 'text' | 'date' | 'number']
/** The phone's Sort select (MobileSortControl) is built from queue-page column defs; only `id`, `label` and `sortable` are read. */
const sortColumns = (options: readonly SortOption[]): QueueColumnDef<unknown>[] =>
  options.map(([key, label, kind]) => ({ id: key, label, render: () => null, sortable: { key, kind } }))
const DETACHMENT_SORT_COLUMNS = sortColumns([['detachment', 'Detachment', 'text'], ['hard_missing', 'Hard copy missing', 'number'], ['promised', 'Due date set', 'number'], ['overdue', 'Past due date', 'number'], ['with_supervisor', 'With supervisor', 'number']])
const OUTSTANDING_SORT_COLUMNS = sortColumns([['guard', 'Guard', 'text'], ['document', 'Document', 'text'], ['detachment', 'Detachment', 'text'], ['soft', 'Soft copy', 'text'], ['promise', 'Days overdue', 'number']])
const PAST_DUE_SORT_COLUMNS = sortColumns([['guard', 'Guard', 'text'], ['detachment', 'Detachment', 'text'], ['document', 'Document', 'text'], ['due', 'Due date', 'date'], ['overdue', 'Days overdue', 'number'], ['promiser', 'Set by', 'text']])
const DELIVERY_SORT_COLUMN = sortColumns([['delivery', 'Delivery', 'text']])
const SUPERVISOR_SORT_COLUMNS = sortColumns([['guard', 'Guard', 'text'], ['detachment', 'Detachment', 'text'], ['document', 'Document', 'text'], ['with', 'With', 'text'], ['since', 'Since', 'date'], ['due', 'Due to HR', 'date']])
const DETACHMENT_CSV:ColumnDef<HardCopyDetachmentRow>[] = HARD_COPY_CSV_COLUMNS.map((c) => ({ label: c.label, field: c.field }))
const day = (d: string | null) => (d ? formatShortDatePHT(d, { year: true }) : '—')
const stop = (e: SyntheticEvent) => e.stopPropagation()
const DRILL_LINK = 'inline-flex items-center font-medium text-link hover:underline'

/** A plain click switches the view in place (the island keeps its state); a modified click / new tab still follows the href to the server-rendered view. */
const drillClick = (onOpen?: () => void) => onOpen ? (e: React.MouseEvent) => { if (e.metaKey || e.ctrlKey || e.shiftKey || e.button !== 0) return; e.preventDefault(); onOpen() } : undefined

/** `danger` paints the number itself (the anchor's own colour beats the cell's). */
function CountLink({ n, href, onOpen, danger }: { n: number; href: string; onOpen?: () => void; danger?: boolean }) {
  if (n === 0) return <span className="text-muted-foreground">—</span>
  return <Link href={href} onClick={drillClick(onOpen)} className={cn(TAP_MD, DRILL_LINK, danger && 'text-destructive')}>{n}</Link>
}

/** A count as a phone card's Details line. ONE link carries the label (and names the count for a screen reader); the number beside it is plain text that opens the same view on a tap, so it never adds a second, hidden control. */
function drillDetail(id: string, label: string, n: number, href: string, onOpen: () => void) {
  if (n === 0) return { id, label, value: <span className="text-muted-foreground">—</span> }
  return {
    id,
    label: <Link href={href} onClick={drillClick(onOpen)} aria-label={`${n} ${label.toLowerCase()}`} className={cn(TAP_MD, DRILL_LINK)}>{label}</Link>,
    // tap-ok: the number is the tap area of the label link next to it (same destination); the link is the one keyboard / assistive control
    value: <span aria-hidden="true" onClick={() => onOpen()} className={cn(TAP_MD, DRILL_LINK, 'cursor-pointer')}>{n}</span>,
  }
}

/** A row's tick box: the 44px box is the wrapping label, not the 16px glyph. Clicks stop here so they never toggle a group row. */
function TickBox({ label, checked, indeterminate, onChange, disabled, className, title }: {
  label: string; checked: boolean; indeterminate?: boolean; onChange: () => void; disabled?: boolean; className?: string; title?: string
}) {
  return (
    <label className={cn(TAP_ICON_MD, 'flex cursor-pointer items-center justify-center', className)} title={title} onClick={stop}>
      {/* tap-ok: the 44px box is the wrapping <label>, not the 16px glyph */}
      <input type="checkbox" aria-label={label} checked={checked} ref={(el) => { if (el) el.indeterminate = !!indeterminate }} onChange={onChange} disabled={disabled} />
    </label>
  )
}

/** One button of a segmented group (the Tabs look: PR 4's ExpiredHistoryTable). */
function SegButton({ pressed, onClick, children }: { pressed: boolean; onClick: () => void; children: ReactNode }) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-pressed={pressed}
      className={cn(
        TAP_MD,
        'inline-flex items-center justify-center rounded-md border border-transparent px-3 py-1 text-xs font-medium whitespace-nowrap transition-all',
        'focus-visible:outline-none focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/50',
        pressed ? 'bg-background text-foreground shadow-sm' : 'text-foreground/60 hover:text-foreground',
      )}
    >
      {children}
    </button>
  )
}
const SEGMENTED = 'flex flex-wrap items-center gap-2 md:gap-1 rounded-lg bg-muted p-[3px] text-muted-foreground'

/** A server-action error keeps its own text (it can say "not allowed"), so it is not LoadFailedAlert's fixed sentence; the Retry re-runs the same read. */
function ActionErrorAlert({ message, onRetry }: { message: string; onRetry: () => void }) {
  return (
    <Alert variant="destructive" className="mt-3 flex flex-wrap items-center gap-3">
      <OctagonAlert aria-hidden="true" />
      <AlertDescription className="min-w-0 flex-1 break-words text-danger-fg">{message}</AlertDescription>
      <Button type="button" variant="outline" className={TAP_MD} onClick={onRetry}>Retry</Button>
    </Alert>
  )
}

/** The "Download" menu of a row: a trigger and its items. Clicks stop here so they never toggle an SA group row. */
function DownloadMenu({ name, size = 'xs', children }: { name: string; size?: 'xs' | 'sm'; children: ReactNode }) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button type="button" variant="outline" size={size} aria-label={`Hard copies download, ${name}`} onClick={stop} onKeyDown={stop} className={TAP_MD}>
          Download <ChevronDown aria-hidden="true" className="size-3 text-muted-foreground" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="min-w-[10rem]" onClick={stop} onKeyDown={stop}>{children}</DropdownMenuContent>
    </DropdownMenu>
  )
}

/** A menu item that is a plain link: a PDF opens in a new tab, a workbook downloads. */
function DownloadMenuLink({ href, kind, title, children }: { href: string; kind: 'tab' | 'file'; title?: string; children: ReactNode }) {
  return (
    <DropdownMenuItem asChild>
      {/* tap-ok: asChild pair - the DropdownMenuItem primitive carries TAP_MD + flex, merged onto this anchor via Radix Slot */}
      <a href={href} {...(kind === 'tab' ? { target: '_blank', rel: 'noopener noreferrer' } : { download: true })} title={title}>{children}</a>
    </DropdownMenuItem>
  )
}

/** ONE Download menu per site row: its Hard copies PDF / Excel, then its chase list PDF / Excel. No id = every site (the totals row: Hard copies only). */
function SiteDownloadMenu({ detachmentId, name, size }: { detachmentId: string | null; name: string; size?: 'xs' | 'sm' }) {
  const detachmentIds = detachmentId ? [detachmentId] : null
  return (
    <DownloadMenu name={name} size={size}>
      <DownloadMenuLink href={hardCopiesHref('pdf', { detachmentIds })} kind="tab">Hard copies PDF</DownloadMenuLink>
      <DownloadMenuLink href={hardCopiesHref('xlsx', { detachmentIds })} kind="file">Hard copies Excel</DownloadMenuLink>
      {detachmentId && <DownloadMenuLink href={detachmentChaseHref(detachmentId, 'pdf')} kind="tab">Chase list PDF</DownloadMenuLink>}
      {detachmentId && <DownloadMenuLink href={detachmentChaseHref(detachmentId, 'xlsx')} kind="file">Chase list Excel</DownloadMenuLink>}
    </DownloadMenu>
  )
}

/** An SA group's downloads: one menu, three items. "PDF — one list" (first) is the compiled table of every store's guards titled with the
 *  group's label; "PDF — page per store" is the existing pack (a page-run per store); Excel is unchanged. */
function GroupPackMenu({ detachmentIds, name, size }: { detachmentIds: readonly string[]; name: string; size?: 'xs' | 'sm' }) {
  return (
    <DownloadMenu name={name} size={size}>
      <DownloadMenuLink href={hardCopiesHref('pdf', { detachmentIds, layout: 'list' })} kind="tab" title="One compiled hard-copies list (PDF) of every guard in this group, each with their store">PDF — one list</DownloadMenuLink>
      <DownloadMenuLink href={hardCopiesHref('pdf', { detachmentIds })} kind="tab" title="Hard-copies pack (PDF), a page per store">PDF — page per store</DownloadMenuLink>
      <DownloadMenuLink href={hardCopiesHref('xlsx', { detachmentIds })} kind="file" title="Hard-copies Excel for every store in this group">Excel</DownloadMenuLink>
    </DownloadMenu>
  )
}

const dayWord = (n: number) => `${n} day${n === 1 ? '' : 's'}`
/** The guard's name with the role tag of a non-guard, and the guard code under it (table cell). */
const guardCell = (r: PromiseRow) => (
  <>
    <div className="font-medium text-foreground">{r.guardName}<StaffTag employeeType={r.employeeType} className="ml-1.5 align-middle" /></div>
    {r.guardCode && <div className="font-mono text-xs text-muted-foreground">{r.guardCode}</div>}
  </>
)
/** Card-only columns shared by the three flat lists: the code under the name, and the two chips (how late; a renewal still pending). */
const LIST_CARD_COLUMNS: RTColumn<PromiseRow>[] = [
  { id: 'code', label: 'Guard code', card: 'code', tableHidden: true, render: (r) => r.guardCode },
  { id: 'past-due-chip', label: 'Past due', card: 'chip', tableHidden: true, render: (r) => (r.overdueDays > 0 ? <StatusChip tone="danger">Past due {dayWord(r.overdueDays)}</StatusChip> : null) },
  { id: 'pending-chip', label: 'Pending renewal', card: 'chip', tableHidden: true, render: (r) => (r.lane === 'pending' ? <StatusChip tone="info">Pending renewal</StatusChip> : null) },
]
/** The guard column: the table cell keeps the code under the name; the card's name has the tag only (its code is the card's own line). */
const guardColumn = (head: ReturnType<typeof sortCol>): RTColumn<PromiseRow> => ({
  id: 'guard', ...head, card: 'name', render: guardCell,
  cardRender: (r) => <>{r.guardName}<StaffTag employeeType={r.employeeType} className="ml-1.5 align-middle" /></>,
})
/** The document column: the card's one-line fact is "document · detachment" (so the detachment column stays out of Details). */
const documentColumn = (head: ReturnType<typeof sortCol>, withPending: boolean): RTColumn<PromiseRow> => ({
  id: 'document', ...head, card: 'fact',
  render: (r) => <>{r.docLabel}{withPending && r.lane === 'pending' && <StatusChip tone="info" className="ml-1.5">Pending renewal</StatusChip>}</>,
  cardRender: (r) => `${r.docLabel} · ${r.detachmentName}`,
})
const detachmentColumn = (head: ReturnType<typeof sortCol>): RTColumn<PromiseRow> => ({ id: 'detachment', ...head, cardLabel: '', render: (r) => r.detachmentName })

export default function HardCopiesSection({
  detachments, saGroups, saGroupsError = false, view: initialView, pastDueSort: initialPastSort = DEFAULT_PAST_DUE_SORT, sort: initialSort = DEFAULT_HARD_COPY_SORT,
  page: initialPage = 1, perPage: initialPerPage = DEFAULT_HARD_COPY_PER_PAGE,
  lists: initialLists, showDelivery: initialShowDelivery, outstanding: initialOut = { filter: 'hard_missing', detachmentId: null, sort: DEFAULT_OUTSTANDING_SORT, rows: null },
}: {
  /** Per-detachment roll-up; null = the read failed (the view says so). */
  detachments: HardCopyDetachmentRow[] | null
  /** detachment id -> its (client, SA) group, for the chain stores only (plain data; absent = every row is flat). */
  saGroups?: SaGroupMap
  /** The SA keys could not be loaded: the By detachment view stays flat and says so. */
  saGroupsError?: boolean
  view: HardCopyView
  /** The Past due date table's sort (an old ?copygroup= link arrives as its sort); parsed on the server for the first paint only. */
  pastDueSort?: PastDueSort
  sort?: HardCopySort
  /** Client-only paging (`?copypage=` / `?copyper=`), parsed on the server for the first paint only; the island owns it afterwards. */
  page?: number
  perPage?: number
  /** The list the server already loaded for the initial view (null = not loaded or failed); the other loads on demand. */
  lists: Lists
  /** The viewer may see reminder delivery state (admin tier + Deployment / HR view); decided on the server, never here. */
  showDelivery: boolean
  /** The Outstanding hard copies view: its filter / detachment / sort, and the rows the server loaded when it is the first-paint view (null = not loaded or failed). */
  outstanding?: Out & { rows: OutstandingRow[] | null }
}) {
  const [view, setView] = useState<HardCopyView>(initialView)
  const [pastSortChosen, setPastSort] = useState<PastDueSort>(initialPastSort)
  const [supSort, setSupSort] = useState<SupervisorSort>(DEFAULT_SUPERVISOR_SORT)
  const [sort, setSort] = useState<HardCopySort>(initialSort)
  const [lists, setLists] = useState<Lists>(initialLists)
  const [showDelivery, setShowDelivery] = useState(initialShowDelivery)
  // A shared ?copypsort=delivery:… must never order by a column the viewer cannot see: without delivery that key is the default sort.
  const pastSort = !showDelivery && pastSortChosen.key === 'delivery' ? DEFAULT_PAST_DUE_SORT : pastSortChosen
  // The CSV keeps the old grouping (and file name), derived from the sort column.
  const group = pastDueExportGroup(pastSort)
  const [out, setOut] = useState<Out>({ filter: initialOut.filter, detachmentId: initialOut.detachmentId, sort: initialOut.sort })
  const [outLoaded, setOutLoaded] = useState<OutLoaded | null>(
    initialOut.rows ? { key: outKey(initialOut.filter, initialOut.detachmentId), rows: initialOut.rows } : null,
  )
  const [page, setPage] = useState(initialPage)
  const [perPage, setPerPage] = useState(initialPerPage)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const seq = useRef(0)
  // Rows ticked for a multi-site download (detachment ids); the bar and its links live in the By detachment view only.
  const [ticked, setTicked] = useState<ReadonlySet<string>>(() => new Set())
  // SA grouping: the switch (remembered) and the groups opened.
  // The other table's switch moves this one too (one shared preference): start again at page 1, as a flip made here does, but only when the flip
  // changes what is shown (the By detachment view, with SA groups to fold or unfold). A restore after mount keeps the page.
  const [groupSa, setGroupSa] = useSaGroupingPref((kind) => {
    if (kind === 'followed' && view === 'detachments' && hasGroups) { setPage(1); syncUrl(view, pastSort, sort, out, { page: 1, perPage }) }
  })
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(() => new Set())
  const toggleExpanded = (key: string) => setExpanded((prev) => {
    const next = new Set(prev)
    if (next.has(key)) next.delete(key)
    else next.add(key)
    return next
  })

  const ensureOutstanding = useCallback(async (filter: OutstandingFilter, detachmentId: string | null) => {
    const mine = ++seq.current
    setLoading(true)
    setError(null)
    try {
      const res = await loadOutstandingHardCopiesAction(filter, detachmentId)
      if (seq.current !== mine) return
      if ('error' in res) { setError(res.error); return }
      setOutLoaded({ key: outKey(filter, detachmentId), rows: res.rows })
    } catch (e) {
      if (seq.current !== mine) return
      console.error('[doc201] HardCopiesSection outstanding read rejected', { error: e })
      setError(actionFailureText(e, 'Could not reach the server. Please try again.'))
    } finally {
      if (seq.current === mine) setLoading(false)
    }
  }, [])

  const ensureList = useCallback(async (v: 'overdue' | 'supervisors') => {
    const mine = ++seq.current
    setLoading(true)
    setError(null)
    try {
      const res = await loadHardCopyListAction(v)
      if (seq.current !== mine) return
      if ('error' in res) { setError(res.error); return }
      setLists((l) => ({ ...l, [v]: res.rows }))
      setShowDelivery(res.showDelivery)
    } catch (e) {
      if (seq.current !== mine) return
      console.error('[doc201] HardCopiesSection list read rejected', { error: e })
      setError(actionFailureText(e, 'Could not reach the server. Please try again.'))
    } finally {
      if (seq.current === mine) setLoading(false)
    }
  }, [])

  const go = (v: HardCopyView, ps: PastDueSort, s: HardCopySort, o: Out = out) => {
    // Any view / group / sort / filter / detachment change starts again at page 1.
    setView(v); setPastSort(ps); setSort(s); setOut(o); setPage(1)
    syncUrl(v, ps, s, o, { page: 1, perPage })
    setError(null)
    if (v === 'outstanding') {
      if (outLoaded?.key !== outKey(o.filter, o.detachmentId)) void ensureOutstanding(o.filter, o.detachmentId)
      else seq.current++
    } else if (v !== 'detachments' && lists[v] == null) void ensureList(v)
    else seq.current++ // a stale response for a view the user left must not land
  }
  // The URL can also change under the card by a normal navigation: the headline "Hard copies owed" tile sets `copyview` and keeps the rest of the
  // URL. The island's own state would ignore it (it only seeds from props), so the card follows the card's view params from useSearchParams, which
  // also follows the shallow writes made above: when the card itself caused the change the state already matches and nothing happens. Only a
  // CHANGE after mount acts (the first paint is the server's), and a view whose list is not loaded loads it through `go`.
  const searchParams = useSearchParams()
  const urlView = searchParams ? searchParams.get('copyview') : undefined
  const urlFilter = searchParams ? searchParams.get('copyfilter') : undefined
  const urlDet = searchParams ? searchParams.get('copydet') : undefined
  const urlKey = `${urlView}|${urlFilter}|${urlDet}`
  const seenUrlKey = useRef(urlKey)
  const followUrl = useRef<() => void>(() => {})
  useEffect(() => {
    followUrl.current = () => {
      const v = parseHardCopyView(urlView)
      const o: Out = v === 'outstanding' ? { filter: parseOutstandingFilter(urlFilter), detachmentId: parseOutstandingDetachment(urlDet), sort: out.sort } : out
      // Compared with the RAW detachment param: it is exactly what the card wrote for its own state, so a value the parser would not accept is never "a change".
      if (v === view && (v !== 'outstanding' || (o.filter === out.filter && (urlDet ?? null) === out.detachmentId))) return
      go(v, pastSort, sort, o)
    }
  })
  useEffect(() => {
    if (urlKey === seenUrlKey.current) return
    seenUrlKey.current = urlKey
    if (urlView !== undefined) followUrl.current()
  }, [urlKey, urlView])
  /** A card number: open the Outstanding hard copies view for that column and detachment (null = all). */
  const openOutstanding = (filter: OutstandingFilter, detachmentId: string | null) => go('outstanding', pastSort, sort, { filter, detachmentId, sort: out.sort })
  /** The With supervisors sort is client-only (not in the URL); a new order starts again at page 1. */
  const sortSupervisors = (s: SupervisorSort) => { setSupSort(s); setPage(1); syncUrl(view, pastSort, sort, out, { page: 1, perPage }) }
  const goPage = (p: number) => { setPage(p); syncUrl(view, pastSort, sort, out, { page: p, perPage }) }
  const changePerPage = (n: number) => { setPerPage(n); setPerPicked(true); setPage(1); syncUrl(view, pastSort, sort, out, { page: 1, perPage: n }) }
  // The remembered size arrives after mount and is not a pick made here: the page stays where the link put it (clampHardCopyPage handles an overflow).
  const restorePerPage = (n: number) => { setPerPage(n); setPerPicked(true); syncUrl(view, pastSort, sort, out, { page, perPage: n }) }
  // Remembered across visits (`ef.hardcopies.perPage`). The default size is omitted from the URL, so a size picked here counts as chosen too (else going
  // back to 15 would never overwrite a remembered 25); a pasted ?copyper= wins over the remembered size.
  const urlHadCopyper = useRef(searchParams?.get('copyper') != null)
  const [perPicked, setPerPicked] = useState(false)
  useRememberedPageSize('ef.hardcopies.perPage', urlHadCopyper.current || perPicked, perPage, restorePerPage, { options: HARD_COPY_PER_PAGE_OPTIONS })
  // Real hrefs are built from state (middle-click / copy-link keep working); onNavigate intercepts the plain click.
  const hrefFor = (p: number) => {
    const params = new URLSearchParams(typeof window === 'undefined' ? '' : window.location.search)
    applyPaging(params, { page: p, perPage })
    const qs = params.toString()
    return qs ? `?${qs}` : '?'
  }
  const onNavigate = (href: string) => goPage(parseHardCopyPage(new URLSearchParams(href.replace(/^\?/, '')).get('copypage')))
  const footer = (total: number) => {
    const cur = clampHardCopyPage(page, total, perPage)
    // One page-size's worth or less needs no pager; a longer list gets it in a box of its own under the table / cards.
    if (total <= HARD_COPY_PER_PAGE_OPTIONS[0]) return null
    return (
      <div className="overflow-hidden rounded-md border">
        <PaginationFooter
          page={cur} perPage={perPage} total={total}
          prevHref={cur > 1 ? hrefFor(cur - 1) : null} nextHref={cur < hardCopyLastPage(total, perPage) ? hrefFor(cur + 1) : null}
          perPageOptions={HARD_COPY_PER_PAGE_OPTIONS} onPerPageChange={changePerPage}
          alwaysShow onNavigate={onNavigate}
        />
      </div>
    )
  }
  const list = view === 'detachments' || view === 'outstanding' ? null : lists[view]
  const outRows = view === 'outstanding' && outLoaded?.key === outKey(out.filter, out.detachmentId) ? outLoaded.rows : null
  const outDetName = out.detachmentId ? (detachments?.find((d) => d.detachmentId === out.detachmentId)?.detachmentName ?? outRows?.[0]?.detachmentName ?? 'this detachment') : null
  const hasGroups = !saGroupsError && hasAnyGroup(detachments ?? [], (d) => d.detachmentId, saGroups)
  // Top-level entries (SA groups + flat detachments), sorted together on the aggregates; a group's stores sort within it by the same key.
  // Paging counts these; `sorted` is every detachment in display order (ticks, CSV, the totals' source stay per store).
  const entries = useMemo(
    () => sortEntries(
      groupRows(detachments ?? [], { idOf: (d) => d.detachmentId, groups: saGroups, enabled: hasGroups && groupSa, aggregate: aggregateHardCopyRows }),
      (a, b) => compareHardCopyRows(a.row, b.row, sort),
    ),
    [detachments, saGroups, hasGroups, groupSa, sort],
  )
  const sorted = useMemo(() => (detachments ? flattenEntries(entries) : null), [detachments, entries])
  // Ticks are kept by id across pages and sorts; the bar counts and the links use EVERY tick of a site the card still lists, in table order.
  // The header box is page-scoped: it ticks / unticks the rows being shown.
  const selectableIds = useMemo(() => (sorted ?? []).map((d) => d.detachmentId), [sorted])
  useEffect(() => {
    setTicked((prev) => {
      const visible = new Set(selectableIds)
      const kept = [...prev].filter((id) => visible.has(id))
      return kept.length === prev.size ? prev : new Set(kept)
    })
  }, [selectableIds])
  const tickedIds = useMemo(() => selectableIds.filter((id) => ticked.has(id)), [selectableIds, ticked])
  const pageSelectable = useMemo(() => flattenEntries(pageEntries(entries, page, perPage)).map((d) => d.detachmentId), [entries, page, perPage])
  const pageTickedCount = pageSelectable.filter((id) => ticked.has(id)).length
  const allTicked = pageSelectable.length > 0 && pageTickedCount === pageSelectable.length
  const someTicked = pageTickedCount > 0 && !allTicked
  const tickedOffPage = tickedIds.filter((id) => !pageSelectable.includes(id)).length
  const toggleTick = (id: string) => setTicked((prev) => {
    const next = new Set(prev)
    if (next.has(id)) next.delete(id)
    else next.add(id)
    return next
  })
  const toggleGroupTick = (ids: readonly string[]) => setTicked((prev) => toggleGroupTicks(ids, prev))
  const toggleAll = () => setTicked((prev) => {
    const next = new Set(prev)
    for (const id of pageSelectable) {
      if (allTicked) next.delete(id)
      else next.add(id)
    }
    return next
  })
  const totals = (detachments ?? []).reduce(
    (t, d) => ({ hardMissing: t.hardMissing + d.hardMissing, promised: t.promised + d.promised, overdue: t.overdue + d.overdue, withSupervisor: t.withSupervisor + d.withSupervisor }),
    { hardMissing: 0, promised: 0, overdue: 0, withSupervisor: 0 },
  )


  // ---- Rows of the By detachment table (md+) and its cards (below md) -----------------------------------------------------
  const siteHref = (d: HardCopyDetachmentRow) => `/dashboard/admin/deployment/expiring-files/detachment/${d.detachmentId}`
  const storeRow = (d: HardCopyDetachmentRow, child: boolean) => (
    <tr key={d.detachmentId} className="hover:bg-muted">
      <td className="px-0 py-2 text-center">
        <TickBox label={`Select ${d.detachmentName}`} checked={ticked.has(d.detachmentId)} onChange={() => toggleTick(d.detachmentId)} />
      </td>
      <td className={cn('px-3 py-2 text-foreground', child && 'pl-8')}>
        <Link href={siteHref(d)} className={cn(TAP_MD, 'inline-flex items-center hover:underline')}>{d.detachmentName}</Link>
      </td>
      <td className={cn(TABLE_TD, TABLE_NUM)}><CountLink n={d.hardMissing} href={hardCopyDrillHref(d.detachmentId, 'hard_missing')} onOpen={() => openOutstanding('hard_missing', d.detachmentId)} /></td>
      <td className={cn(TABLE_TD, TABLE_NUM)}><CountLink n={d.promised} href={hardCopyDrillHref(d.detachmentId, 'promised')} onOpen={() => openOutstanding('promised', d.detachmentId)} /></td>
      <td className={cn(TABLE_TD, TABLE_NUM)}><CountLink n={d.overdue} danger href={hardCopyDrillHref(d.detachmentId, 'promise_overdue')} onOpen={() => openOutstanding('promise_overdue', d.detachmentId)} /></td>
      <td className={cn(TABLE_TD, TABLE_NUM)}><CountLink n={d.withSupervisor} href={hardCopyDrillHref(d.detachmentId, 'with_supervisor')} onOpen={() => openOutstanding('with_supervisor', d.detachmentId)} /></td>
      {/* The chase list of the site is in the same menu as its Hard copies PDF / Excel. The routes authorise on their own. */}
      <td className="px-3 py-2"><SiteDownloadMenu detachmentId={d.detachmentId} name={d.detachmentName} /></td>
    </tr>
  )
  /** An SA group: a button over its stores, their counts summed (no drill: the Outstanding view lists one detachment), its box ticks and its
   *  PDF / Excel cover every store. */
  const groupMeta = (e: TopEntry<HardCopyDetachmentRow>) => {
    const children = e.children ?? []
    const ids = children.map((c) => c.detachmentId)
    return { children, ids, open: expanded.has(e.key), tick: groupTickState(ids, ticked), label: e.label ?? e.row.detachmentName }
  }
  const groupTickBox = (g: ReturnType<typeof groupMeta>, className?: string) => (
    <TickBox label={`Select all ${storeCountLabel(g.children.length)} of ${g.label}`} checked={g.tick.all} indeterminate={g.tick.some} onChange={() => toggleGroupTick(g.ids)} className={className} />
  )
  const groupRow = (e: TopEntry<HardCopyDetachmentRow>) => {
    const g = groupMeta(e)
    const num = (n: number, extra?: string) => <td className={cn(TABLE_TD, TABLE_NUM, extra)}>{n === 0 ? <span className="text-muted-foreground">—</span> : n}</td>
    return (
      <tr
        key={e.key}
        /* tap-ok: the row click is a convenience; the group button inside carries TAP_MD and is the keyboard / assistive path */
        className="cursor-pointer bg-muted hover:bg-accent"
        onClick={(ev) => { if (!(ev.target as HTMLElement).closest('a,button,input,label')) toggleExpanded(e.key) }}
      >
        <td className="px-0 py-2 text-center">{groupTickBox(g)}</td>
        <td className="px-3 py-2 text-foreground">
          <button
            type="button"
            aria-expanded={g.open}
            onClick={() => toggleExpanded(e.key)}
            title={g.open ? 'Hide the stores of this group' : 'Show the stores of this group'}
            className={cn(TAP_MD, 'inline-flex items-center gap-1.5 rounded text-left font-medium focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring')}
          >
            <ChevronRight aria-hidden="true" className={cn('h-4 w-4 shrink-0 text-muted-foreground transition-transform', g.open && 'rotate-90')} />
            <span>{g.label}</span>
            <span className="text-xs font-normal text-muted-foreground">{storeCountLabel(g.children.length)}</span>
          </button>
        </td>
        {num(e.row.hardMissing)}
        {num(e.row.promised)}
        {num(e.row.overdue, e.row.overdue > 0 ? 'text-destructive' : undefined)}
        {num(e.row.withSupervisor)}
        <td className="px-3 py-2"><GroupPackMenu detachmentIds={g.ids} name={g.label} /></td>
      </tr>
    )
  }
  const renderEntry = (e: TopEntry<HardCopyDetachmentRow>) => {
    if (!e.children) return storeRow(e.row, false)
    return (
      <Fragment key={e.key}>
        {groupRow(e)}
        {expanded.has(e.key) && e.children.map((c) => storeRow(c, true))}
      </Fragment>
    )
  }
  const pastDueChip = (n: number) => (n > 0 ? [<StatusChip key="past-due" tone="danger">Past due {n}</StatusChip>] as const : [] as const)
  const storeCard = (d: HardCopyDetachmentRow, child: boolean) => (
    <li key={d.detachmentId} className={cn(child && 'ml-5')}>
      <ListCard
        name={d.detachmentName}
        nameAction={<TickBox label={`Select ${d.detachmentName}`} checked={ticked.has(d.detachmentId)} onChange={() => toggleTick(d.detachmentId)} className="-mr-2 -mt-2 shrink-0" />}
        chips={pastDueChip(d.overdue)}
        fact={`${d.hardMissing} missing · ${d.withSupervisor} with supervisor`}
        mainAction={(
          <Button asChild variant="outline" size="sm" className={TAP_MD}>
            {/* tap-ok: Link inside <Button asChild> - Radix Slot merges the Button's own sizing and (via className) its TAP_MD onto this anchor */}
            <Link href={siteHref(d)} aria-label={`View the full 201 page for ${d.detachmentName}`}>View</Link>
          </Button>
        )}
        menu={<SiteDownloadMenu detachmentId={d.detachmentId} name={d.detachmentName} size="sm" />}
        details={[
          drillDetail('hard_missing', 'Hard copy missing', d.hardMissing, hardCopyDrillHref(d.detachmentId, 'hard_missing'), () => openOutstanding('hard_missing', d.detachmentId)),
          drillDetail('promised', 'Due date set', d.promised, hardCopyDrillHref(d.detachmentId, 'promised'), () => openOutstanding('promised', d.detachmentId)),
          drillDetail('overdue', 'Past due date', d.overdue, hardCopyDrillHref(d.detachmentId, 'promise_overdue'), () => openOutstanding('promise_overdue', d.detachmentId)),
          drillDetail('with_supervisor', 'With supervisor', d.withSupervisor, hardCopyDrillHref(d.detachmentId, 'with_supervisor'), () => openOutstanding('with_supervisor', d.detachmentId)),
        ]}
      />
    </li>
  )
  const groupCard = (e: TopEntry<HardCopyDetachmentRow>) => {
    const g = groupMeta(e)
    const plain = (n: number) => (n === 0 ? '—' : n)
    return (
      <Fragment key={e.key}>
        <li>
          <ListCard
            name={<>{g.label} <span className="text-xs font-normal text-muted-foreground">· {storeCountLabel(g.children.length)}</span></>}
            nameAction={groupTickBox(g, '-mr-2 -mt-2 shrink-0')}
            chips={pastDueChip(e.row.overdue)}
            fact={`${e.row.hardMissing} missing · ${e.row.withSupervisor} with supervisor`}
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
            menu={<GroupPackMenu detachmentIds={g.ids} name={g.label} size="sm" />}
            details={[
              { id: 'hard_missing', label: 'Hard copy missing', value: plain(e.row.hardMissing) },
              { id: 'promised', label: 'Due date set', value: plain(e.row.promised) },
              { id: 'overdue', label: 'Past due date', value: plain(e.row.overdue) },
              { id: 'with_supervisor', label: 'With supervisor', value: plain(e.row.withSupervisor) },
            ]}
          />
        </li>
        {g.open && g.children.map((c) => storeCard(c, true))}
      </Fragment>
    )
  }

  // ---- The three flat lists: a table from md, a ListCard below it ---------------------------------------------------------
  const onOutstandingSort = (k: OutstandingSortKey) => go(view, pastSort, sort, { ...out, sort: nextOutstandingSort(out.sort, k) })
  const outstandingColumns: RTColumn<OutstandingRow>[] = [
    guardColumn(sortCol('Guard', 'guard', out.sort, onOutstandingSort)),
    documentColumn(sortCol('Document', 'document', out.sort, onOutstandingSort), false),
    detachmentColumn(sortCol('Detachment', 'detachment', out.sort, onOutstandingSort)),
    { id: 'soft', ...sortCol('Soft copy', 'soft', out.sort, onOutstandingSort), render: (r) => r.softLabel },
    {
      id: 'promise', ...sortCol('Due date', 'promise', out.sort, onOutstandingSort),
      tdClassName: 'tabular-nums', render: (r) => <span className={cn(r.overdueDays > 0 && 'font-medium text-destructive')}>{outstandingPromiseText(r)}</span>,
    },
    ...LIST_CARD_COLUMNS,
  ]
  const pastDueColumns: RTColumn<PromiseRow>[] = (() => {
    const head = (label: string, key: PastDueSortKey) => sortCol(label, key, pastSort, (k: PastDueSortKey) => go(view, nextPastDueSort(pastSort, k), sort))
    return [
      guardColumn(head('Guard', 'guard')),
      detachmentColumn(head('Detachment', 'detachment')),
      documentColumn(head('Document', 'document'), true),
      { id: 'due', ...head('Due date', 'due'), tdClassName: 'whitespace-nowrap tabular-nums', render: (r) => day(r.dueDate) },
      // The card's "Past due N days" chip says the same, so the number stays out of its Details.
      { id: 'overdue', ...head('Days overdue', 'overdue'), cardLabel: '', align: 'right', tdClassName: 'whitespace-nowrap tabular-nums', render: (r) => <span className="font-medium text-destructive">{r.overdueDays}</span> },
      { id: 'promiser', ...head('Set by', 'promiser'), render: (r) => promiserLabel(r) },
      ...(showDelivery ? [{
        id: 'delivery', ...head('Delivery', 'delivery'), tdClassName: 'text-xs',
        render: (r: PromiseRow) => <span data-testid="delivery-cell">{rowDeliveryText(r) ?? '—'}</span>, cardRender: (r: PromiseRow) => rowDeliveryText(r) ?? '—',
      } satisfies RTColumn<PromiseRow>] : []),
      ...LIST_CARD_COLUMNS,
    ]
  })()
  const supervisorColumns: RTColumn<PromiseRow>[] = (() => {
    const head = (label: string, key: SupervisorSortKey) => sortCol(label, key, supSort, (k: SupervisorSortKey) => sortSupervisors(nextSupervisorSort(supSort, k)))
    return [
      guardColumn(head('Guard', 'guard')),
      detachmentColumn(head('Detachment', 'detachment')),
      documentColumn(head('Document', 'document'), false),
      { id: 'with', ...head('With', 'with'), render: (r) => r.heldBy },
      { id: 'since', ...head('Since', 'since'), tdClassName: 'whitespace-nowrap tabular-nums', render: (r) => day(r.heldSince) },
      {
        id: 'due', ...head('Due to HR', 'due'), tdClassName: 'whitespace-nowrap tabular-nums',
        render: (r) => (
          <span className={cn(r.overdueDays > 0 && 'font-medium text-destructive')}>
            {r.dueDate ? `${day(r.dueDate)}${r.overdueDays > 0 ? ` · overdue ${dayWord(r.overdueDays)}` : ''}` : '—'}
          </span>
        ),
      },
      ...LIST_CARD_COLUMNS,
    ]
  })()


  /** A list that has not loaded: still loading, or the read failed (retry re-reads just that list through the same guarded loader). */
  const unloaded = (retry: () => void, what: string) => (
    loading ? (
      <p role="status" className="mt-3 rounded-md border bg-muted px-3 py-4 text-sm text-muted-foreground" data-testid="hard-copies-list-loading">Loading…</p>
    ) : (
      <div className="mt-3" data-testid="hard-copies-list-failed"><LoadFailedAlert what={what} onRetry={retry} /></div>
    )
  )

  const csv = view === 'detachments'
    ? { filename: 'hard-copies-by-detachment', columns: DETACHMENT_CSV as ColumnDef<unknown>[], rows: (sorted ?? []) as unknown[] }
    : view === 'outstanding'
    ? {
        filename: `hard-copies-${out.filter.replace('_', '-')}${out.detachmentId ? '-detachment' : ''}`,
        columns: OUTSTANDING_CSV_COLUMNS.map((c) => ({ label: c.label, field: c.field }) as ColumnDef<OutstandingCsvRow>) as ColumnDef<unknown>[],
        rows: outstandingCsvRows(sortOutstanding(outRows ?? [], out.sort)) as unknown[],
      }
    : (() => {
        const columns: ColumnDef<PromiseCsvRow>[] = [
          ...(view === 'overdue' ? [{ label: HARD_COPY_GROUP_LABELS[group], field: 'group' } as ColumnDef<PromiseCsvRow>] : []),
          { label: 'Guard', field: 'guard' }, { label: 'Role', field: 'role' }, { label: 'Guard Code', field: 'guard_code' }, { label: 'Detachment', field: 'detachment' },
          { label: 'Document', field: 'document' }, { label: 'Copy of', field: 'lane' }, { label: 'Due date', field: 'promised_by' },
          { label: 'Days overdue', field: 'overdue_days' }, { label: 'Due date set by', field: 'promiser' },
          { label: 'With supervisor', field: 'held_by' }, { label: 'Since', field: 'since' },
          ...(showDelivery ? [{ label: 'Reminder', field: 'reminder' } as ColumnDef<PromiseCsvRow>] : []),
        ]
        const source = view === 'overdue' ? sortPastDueRows(list ?? [], pastSort) : sortSupervisorRows(list ?? [], supSort)
        return {
          filename: view === 'overdue' ? `past-due-date-by-${group}` : 'originals-with-supervisors',
          columns: columns as ColumnDef<unknown>[],
          rows: promiseCsvRows(source, { group: view === 'overdue' ? group : undefined, showDelivery }) as unknown[],
        }
      })()

  return (
    <SectionCard
      aria-busy={loading}
      data-testid="hard-copies-card"
      title="Hard copies outstanding"
      description={
        <p>
          Original paper HR does not hold yet, for documents that have not expired. Pending renewals are listed under Past due date and With supervisors.
        </p>
      }
      actions={
        <>
          <Button asChild variant="outline" size="sm" className={TAP_MD}>
            {/* tap-ok: Link inside <Button asChild> - Radix Slot merges the Button's own sizing and (via className) its TAP_MD onto this anchor */}
            <Link href={BRING_ORIGINALS_ALL_HREF} target="_blank">Hard copies to bring (all sites)</Link>
          </Button>
          <ListExportMenu<unknown>
            label="Hard copies outstanding"
            csv={{ filename: csv.filename, columns: csv.columns, rows: csv.rows }}
            pdfLinks={[{ label: 'PDF pack (all sites)', href: hardCopiesHref('pdf') }]}
            excelLinks={[{ label: 'Excel (all sites)', href: hardCopiesHref('xlsx') }]}
          />
        </>
      }
    >

      <div role="group" aria-label="Hard copies view" className={cn('mt-3 w-fit', SEGMENTED)}>
        {HARD_COPY_VIEWS.map((v) => (
          <SegButton key={v} pressed={view === v} onClick={() => v !== view && go(v, pastSort, sort)}>{HARD_COPY_VIEW_LABELS[v]}</SegButton>
        ))}
      </div>

      {view === 'overdue' && !showDelivery && list && <p className="mt-2 text-xs text-muted-foreground">Reminder delivery is shown to HR only.</p>}

      {view === 'detachments' ? (
        sorted == null ? (
          <div className="mt-3" data-testid="hard-copies-unavailable"><LoadFailedAlert what="the hard-copy counts" /></div>
        ) : sorted.length === 0 ? (
          <div className="mt-3 rounded-lg border"><EmptyState kind="nothing-yet" message="No hard copies are outstanding." /></div>
        ) : (
          <div className="mt-3 space-y-2">
          {hasGroups && (
            <div className="flex justify-end">
              <SaGroupSwitch checked={groupSa} onChange={(on) => { setGroupSa(on); setPage(1); syncUrl(view, pastSort, sort, out, { page: 1, perPage }) }} />
            </div>
          )}
          {saGroupsError && (
            <Alert role="status" className="border-warning-border bg-warning-surface text-warning-fg-strong">
              <TriangleAlert aria-hidden="true" />
              <AlertDescription className="text-warning-fg-strong">{SA_GROUPS_ERROR_NOTICE}</AlertDescription>
            </Alert>
          )}
          <DetachmentSelectionBar
            detachmentIds={tickedIds}
            onClear={() => setTicked(new Set())}
            noun="detachment"
            offPageCount={tickedOffPage}
            pack="hard-copies"
          />
          <div className="hidden overflow-x-auto rounded-md border md:block">
            <table className="min-w-full divide-y text-sm">
              <thead className="bg-muted">
                <tr>
                  <th scope="col" className="w-11 px-0 py-2 text-center">
                    <TickBox
                      label={`Select all ${pageSelectable.length} detachments on this page`}
                      title={`Tick the ${pageSelectable.length} detachments on this page (ticks on other pages are kept)`}
                      checked={allTicked} indeterminate={someTicked} onChange={toggleAll} disabled={pageSelectable.length === 0}
                    />
                  </th>
                  <SortHeader label="Detachment" sortKey="detachment" sort={sort} onSort={(k) => go(view, pastSort, nextHardCopySort(sort, k))} />
                  <SortHeader label="Hard copy missing" sortKey="hard_missing" sort={sort} onSort={(k) => go(view, pastSort, nextHardCopySort(sort, k))} right />
                  <SortHeader label="Due date set" sortKey="promised" sort={sort} onSort={(k) => go(view, pastSort, nextHardCopySort(sort, k))} right />
                  <SortHeader label="Past due date" sortKey="overdue" sort={sort} onSort={(k) => go(view, pastSort, nextHardCopySort(sort, k))} right />
                  <SortHeader label="With supervisor" sortKey="with_supervisor" sort={sort} onSort={(k) => go(view, pastSort, nextHardCopySort(sort, k))} right />
                  <th scope="col" className={cn(TABLE_TH, 'text-left')}>Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y bg-card tabular-nums">
                {pageEntries(entries, page, perPage).map((e) => renderEntry(e))}
              </tbody>
              <tfoot className="bg-muted text-sm font-medium tabular-nums text-foreground">
                <tr>
                  <td colSpan={2} className="px-3 py-2">All detachments</td>
                  <td className={cn(TABLE_TD, TABLE_NUM)}><CountLink n={totals.hardMissing} href={hardCopyDrillAllHref('hard_missing')} onOpen={() => openOutstanding('hard_missing', null)} /></td>
                  <td className={cn(TABLE_TD, TABLE_NUM)}><CountLink n={totals.promised} href={hardCopyDrillAllHref('promised')} onOpen={() => openOutstanding('promised', null)} /></td>
                  <td className={cn(TABLE_TD, TABLE_NUM)}><CountLink n={totals.overdue} href={hardCopyDrillAllHref('promise_overdue')} onOpen={() => openOutstanding('promise_overdue', null)} /></td>
                  <td className={cn(TABLE_TD, TABLE_NUM)}><CountLink n={totals.withSupervisor} href={hardCopyDrillAllHref('with_supervisor')} onOpen={() => openOutstanding('with_supervisor', null)} /></td>
                  <td className="px-3 py-2"><SiteDownloadMenu detachmentId={null} name="all detachments" /></td>
                </tr>
              </tfoot>
            </table>
          </div>

          {/* ---------- Phone: one card per site / SA group, then the totals; the headers are not there, so the sort is a select ---------- */}
          {/* Wraps: the tick label stays one line and the Sort select drops under it on a narrow phone instead of pushing past the card edge. */}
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
            <MobileSortControl
              columns={DETACHMENT_SORT_COLUMNS}
              sort={sort}
              onSortCommit={(k, dir) => go(view, pastSort, k && dir ? { key: k as HardCopySortKey, dir } : DEFAULT_HARD_COPY_SORT)}
            />
          </div>
          <ul className="space-y-2 md:hidden">
            {pageEntries(entries, page, perPage).map((e) => (e.children ? groupCard(e) : storeCard(e.row, false)))}
            <li className="rounded-lg border bg-muted p-3 text-sm">
              <div className="flex items-center justify-between gap-2">
                <span className="font-semibold text-foreground">All detachments</span>
                <SiteDownloadMenu detachmentId={null} name="all detachments" size="sm" />
              </div>
              <dl className="mt-1 grid grid-cols-[auto_1fr] items-center gap-x-3 text-xs">
                {[
                  drillDetail('hard_missing', 'Hard copy missing', totals.hardMissing, hardCopyDrillAllHref('hard_missing'), () => openOutstanding('hard_missing', null)),
                  drillDetail('promised', 'Due date set', totals.promised, hardCopyDrillAllHref('promised'), () => openOutstanding('promised', null)),
                  drillDetail('overdue', 'Past due date', totals.overdue, hardCopyDrillAllHref('promise_overdue'), () => openOutstanding('promise_overdue', null)),
                  drillDetail('with_supervisor', 'With supervisor', totals.withSupervisor, hardCopyDrillAllHref('with_supervisor'), () => openOutstanding('with_supervisor', null)),
                ].map((d) => (
                  <div key={d.id} className="contents">
                    <dt className="text-muted-foreground">{d.label}</dt>
                    <dd className="tabular-nums text-foreground">{d.value}</dd>
                  </div>
                ))}
              </dl>
            </li>
          </ul>
          {footer(entries.length)}
          </div>
        )
      ) : view === 'outstanding' ? (
        <div className="mt-3" data-testid="outstanding-view">
          <div role="group" aria-label="Outstanding hard copies by" className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
            <div className={SEGMENTED}>
              {OUTSTANDING_FILTERS.map((fl) => (
                <SegButton key={fl} pressed={out.filter === fl} onClick={() => fl !== out.filter && openOutstanding(fl, out.detachmentId)}>{OUTSTANDING_FILTER_LABELS[fl]}</SegButton>
              ))}
            </div>
            <span data-testid="outstanding-scope">{outDetName ? `Detachment: ${outDetName}` : 'All detachments'}</span>
            {out.detachmentId && (
              <Button type="button" variant="outline" size="sm" className={TAP_MD} onClick={() => openOutstanding(out.filter, null)}>
                Show all detachments
              </Button>
            )}
            <Link
              href={hardCopyRecordsHref(out.detachmentId, out.filter)}
              className={cn(TAP_MD, DRILL_LINK)}
              data-testid="outstanding-records-link"
            >
              Open in All records (dated documents only)
            </Link>
          </div>
          {error ? (
            <ActionErrorAlert message={error} onRetry={() => void ensureOutstanding(out.filter, out.detachmentId)} />
          ) : outRows == null ? (
            unloaded(() => void ensureOutstanding(out.filter, out.detachmentId), 'this list')
          ) : outRows.length === 0 ? (
            <div className="mt-3 rounded-lg border">
              {out.detachmentId
                ? <EmptyState kind="no-match" message="Nothing is outstanding for this selection." onClearFilters={() => openOutstanding(out.filter, null)} />
                : <EmptyState kind="nothing-yet" message="Nothing is outstanding for this selection." />}
            </div>
          ) : (
            <div className="mt-3 space-y-2">
              <p className="rounded-md border bg-muted px-3 py-2 text-xs text-muted-foreground" data-testid="outstanding-count">
                {outRows.length} document{outRows.length === 1 ? '' : 's'} — the same number as the card (documents with no expiry date included).
              </p>
              <div className="md:hidden">
                <MobileSortControl
                  columns={OUTSTANDING_SORT_COLUMNS}
                  sort={out.sort}
                  onSortCommit={(k, dir) => go(view, pastSort, sort, { ...out, sort: k && dir ? { key: k as OutstandingSortKey, dir } : DEFAULT_OUTSTANDING_SORT })}
                />
              </div>
              <ResponsiveTable columns={outstandingColumns} rows={pageSlice(sortOutstanding(outRows, out.sort), page, perPage)} rowKey={(r) => r.key} cardVariant="list" />
              {footer(outRows.length)}
            </div>
          )}
        </div>
      ) : error ? (
        <ActionErrorAlert message={error} onRetry={() => void ensureList(view)} />
      ) : list == null ? (
        unloaded(() => void ensureList(view), 'this list')
      ) : list.length === 0 ? (
        <div className="mt-3 rounded-lg border">
          <EmptyState kind="nothing-yet" message={view === 'overdue' ? 'No originals are past their due date.' : 'No supervisor is holding an original right now.'} />
        </div>
      ) : view === 'overdue' ? (
        <div className="mt-3 space-y-2" data-testid="overdue-table">
          <div className="md:hidden">
            <MobileSortControl
              columns={showDelivery ? [...PAST_DUE_SORT_COLUMNS, ...DELIVERY_SORT_COLUMN] : PAST_DUE_SORT_COLUMNS}
              sort={pastSort}
              onSortCommit={(k, dir) => go(view, k && dir ? { key: k as PastDueSortKey, dir } : DEFAULT_PAST_DUE_SORT, sort)}
            />
          </div>
          <ResponsiveTable columns={pastDueColumns} rows={pageSlice(sortPastDueRows(list, pastSort), page, perPage)} rowKey={(r) => r.key} cardVariant="list" />
          {footer(list.length)}
        </div>
      ) : (
        <div className="mt-3 space-y-2">
          <div className="md:hidden">
            <MobileSortControl
              columns={SUPERVISOR_SORT_COLUMNS}
              sort={supSort}
              onSortCommit={(k, dir) => sortSupervisors(k && dir ? { key: k as SupervisorSortKey, dir } : DEFAULT_SUPERVISOR_SORT)}
            />
          </div>
          <ResponsiveTable columns={supervisorColumns} rows={pageSlice(sortSupervisorRows(list, supSort), page, perPage)} rowKey={(r) => r.key} cardVariant="list" />
          {footer(list.length)}
        </div>
      )}
    </SectionCard>
  )
}
