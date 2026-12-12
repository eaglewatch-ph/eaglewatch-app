// app/dashboard/admin/deployment/expiring-files/overview/RenewedSection.tsx
// Client component — paginated, sortable "Renewed guards" table with a 7/14/30-day
// window toggle (default 14, the biweekly import cadence) and a source filter
// (All · By hand · Import · Renewal; ?rsrc=hand|import|renewal, server-side so the total and page boundaries stay exact).
// Page size (?rper, 10/25/50/100, default 10) and column sort (?rsort=key:dir, default
// renewed:desc) are server-side too, so every page of a sorted list is exact.
//
// The window toggle and Prev/Next used to be `router.push('?rw=…')`, which
// re-rendered the WHOLE Overview tab server-side (eight loaders) to refresh
// one 10-row table — and tripped the admin loading skeleton on the way. They
// now call `loadRenewedPageAction` directly: only this query runs, the table
// dims in place instead of the page collapsing, and `?rw`/`?rpage`/`?rsrc`/`?rper`/`?rsort` are kept
// in the URL with history.replaceState so deep links / shares still work
// (page.tsx server-renders whatever the URL asks for on first load).
//
// Copy column + chips (All copies · No hard copy · No current scan · Past due date, ?rcopy): the document's hard copy as ONE plain-text
// state (renewed-copy-text.ts) from the projection. The chips and the "Copy" sort are server-side too (exact totals); a failed projection
// read hides the column and says so.
//
// Document chips (All docs · License (LESC) · NBI, Police, Barangay · Clinic docs · Neuro · Drug test, ?rdoc, shared DocFilterChips): narrow the list, its
// paging, the per-source counts line and the export to those documents; server-side so totals stay exact.
//
// A failed read of the list (loadFailed from the server, or a Retry that fails again) is a "Couldn't load the renewals" alert with Retry, never "No renewals detected".
// The list is a ResponsiveTable (cardVariant="list": a table from md, a ListCard per row below it) with the same sort keys behind the headers and the phone Sort select.
//
// Scan column: "View" opens the scan filed FOR THIS renewal (not whatever the record holds today) in the shared ScanPreviewDialog. The row
// carries only scan: available | none | unavailable; the file is resolved on the server by getRenewalScanUrl(eventId), so no storage path
// is in the payload. Under View a muted note says when the CURRENT record's scan is not current.
'use client'

import { useCallback, useRef, useState, type ReactNode } from 'react'
import { OctagonAlert } from 'lucide-react'
import { useSearchParams } from 'next/navigation'
import { ListExportMenu } from '@/components/dashboard/ListExportMenu'
import { DocFilterChips } from '@/components/doc201/DocFilterChips'
import PaginationFooter from '@/components/admin/queue-page/PaginationFooter'
import MobileSortControl from '@/components/admin/queue-page/MobileSortControl'
import type { ColumnDef as QueueColumnDef } from '@/components/admin/queue-page/types'
import ResponsiveTable, { type RTColumn } from '@/components/cards/responsive-table/ResponsiveTable'
import { SortButton } from '@/components/tables/SortableTh'
import { Alert, AlertDescription } from '@/components/ui/alert'
import { Button } from '@/components/ui/button'
import { EmptyState } from '@/components/ui/empty-state'
import { LoadFailedAlert } from '@/components/ui/load-failed-alert'
import { StatusChip } from '@/components/ui/status-chip'
import { InfoPopover } from '@/components/admin/deployment-stats/InfoPopover'
import ScanPreviewDialog, { isPdfMime, type ScanPreview } from '@/components/doc201/ScanPreviewDialog'
import { doc201FilterViewOption, type Doc201FilterView } from '@/lib/doc201/doc-filter-views'
import { TAP_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'
import {
  DOC201_RENEWAL_SOURCES,
  DOC201_RENEWAL_SOURCE_CHIP_LABELS,
  DOC201_RENEWAL_SOURCE_EMPTY_NOUN,
  type Doc201RenewalSource,
} from '@/lib/doc201/renewal-events'
import type { ColumnDef } from '@/lib/dashboard/csv-export'
import type { RenewedPageRow, RenewedSourceCounts } from './queries'
import { exportRenewedRows, type RenewedExportRow } from './renewed-export-actions'
import { loadRenewedPageAction, type RenewedWindowDays } from './renewed-actions'
import { getRenewalScanUrl } from './renewal-scan-actions'
import { RENEWED_SITE_LINK_TEXT, renewedSiteHref } from './renewed-site-link'
import { RENEWAL_SCAN_NONE, RENEWAL_SCAN_UNAVAILABLE, renewalScanNoneWhy } from '@/lib/doc201/renewal-scan'
import { renewedCopyText, renewedCopyTone, renewedCurrentScanNote } from './renewed-copy-text'
import SectionCard from './SectionCard'
import {
  DEFAULT_RENEWED_PER_PAGE,
  DEFAULT_RENEWED_SORT,
  RENEWED_PER_PAGE_OPTIONS,
  formatRenewedSort,
  isDefaultRenewedSort,
  nextRenewedSort,
  renewedDocLabel,
  renewedLastPage,
  RENEWED_COPY_FILTERS,
  RENEWED_COPY_EMPTY_CLAUSES,
  RENEWED_COPY_FILTER_LABELS,
  type RenewedCopyFilter,
  type RenewedSort,
  type RenewedSortKey,
} from './renewed-sort'
import { actionFailureText } from '@/lib/ui/failure-text'

const WINDOWS: RenewedWindowDays[] = [7, 14, 30]

const CSV_COLUMNS: ColumnDef<RenewedExportRow>[] = [
  { label: 'Guard', field: 'guard' },
  { label: 'Guard Code', field: 'guard_code' },
  { label: 'Detachment', field: 'detachment' },
  { label: 'Document', field: 'document' },
  { label: 'Old Expiry', field: 'old_expiry' },
  { label: 'New Expiry', field: 'new_expiry' },
  { label: 'Renewed On', field: 'renewed_on' },
  { label: 'Source', field: 'source' },
  { label: 'Hard copy', field: 'hard_copy' },
  { label: 'Soft copy', field: 'soft_copy' },
  { label: 'Due date', field: 'due_date' },
]

function fmtDate(d: string | null): string {
  if (!d) return '—'
  // Date-only string anchored to noon UTC → same calendar day in either zone.
  return new Date(d + 'T12:00:00Z').toLocaleDateString('en-PH', {
    timeZone: 'Asia/Manila',
    year: 'numeric',
    month: 'short',
    day: 'numeric',
  })
}

/** Everything the table is a function of — one object so a change can't forget a field. */
type View = {
  windowDays: RenewedWindowDays
  page: number
  source: Doc201RenewalSource | null
  perPage: number
  sort: RenewedSort
  copy: RenewedCopyFilter | null
  doc: Doc201FilterView
}

/** Applies a view to a URLSearchParams: defaults are omitted so the plain URL stays clean. */
function applyView(params: URLSearchParams, v: View) {
  if (v.windowDays === 14) params.delete('rw')
  else params.set('rw', String(v.windowDays))
  if (v.page <= 1) params.delete('rpage')
  else params.set('rpage', String(v.page))
  if (v.source) params.set('rsrc', v.source)
  else params.delete('rsrc')
  if (v.perPage === DEFAULT_RENEWED_PER_PAGE) params.delete('rper')
  else params.set('rper', String(v.perPage))
  if (isDefaultRenewedSort(v.sort)) params.delete('rsort')
  else params.set('rsort', formatRenewedSort(v.sort))
  if (v.copy) params.set('rcopy', v.copy)
  else params.delete('rcopy')
  if (v.doc !== 'all') params.set('rdoc', v.doc)
  else params.delete('rdoc')
}

/** Writes this section's own params without a Next navigation. */
function syncUrl(v: View) {
  const params = new URLSearchParams(window.location.search)
  applyView(params, v)
  const qs = params.toString()
  window.history.replaceState(null, '', qs ? `${window.location.pathname}?${qs}` : window.location.pathname)
}

/** The header cell of a ResponsiveTable column: the shared sort button, its aria-sort, and the same label for the card's Details. */
function sortCol(label: string, key: RenewedSortKey, sort: RenewedSort, onSort: (k: RenewedSortKey) => void) {
  const active = sort.key === key
  return {
    label: <SortButton label={label} active={active} dir={active ? sort.dir : null} onSort={() => onSort(key)} />,
    thAriaSort: (active ? (sort.dir === 'desc' ? 'descending' : 'ascending') : 'none') as 'ascending' | 'descending' | 'none',
    cardLabel: label,
  }
}

/** The phone's Sort select is built from queue-page column defs; only `id`, `label` and `sortable` are read. */
const SORT_OPTIONS: readonly [key: RenewedSortKey, label: string, kind: 'text' | 'date' | 'copy'][] = [
  ['guard', 'Guard', 'text'], ['detachment', 'Detachment', 'text'], ['document', 'Document', 'text'], ['copy', 'Copy', 'copy'],
  ['old_expiry', 'Old expiry', 'date'], ['new_expiry', 'New expiry', 'date'], ['renewed', 'Renewed on', 'date'],
]
const sortColumns = (withCopy: boolean): QueueColumnDef<unknown>[] =>
  SORT_OPTIONS.filter(([key]) => withCopy || key !== 'copy').map(([key, label, kind]) => ({ id: key, label, render: () => null, sortable: kind === 'copy' ? { key, kind: 'text', dirLabels: { asc: 'Needs most attention first', desc: 'Needs least attention first' } } : { key, kind } }))

/** One button of a segmented group (the Tabs look: ExpiredHistoryTable). */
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
const SEGMENTED = 'flex max-w-full flex-wrap items-center gap-2 md:gap-1 rounded-lg bg-muted p-[3px] text-muted-foreground'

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

export default function RenewedSection({
  rows: initialRows,
  total: initialTotal,
  counts: initialCounts = null,
  windowDays: initialWindow,
  page: initialPage,
  source: initialSource = null,
  perPage: initialPerPage = DEFAULT_RENEWED_PER_PAGE,
  sort: initialSort = DEFAULT_RENEWED_SORT,
  copy: initialCopy = null,
  doc: initialDoc = 'all',
  copyUnavailable: initialCopyUnavailable = false,
  loadFailed: initialLoadFailed = false,
}: {
  rows: RenewedPageRow[]
  total: number
  /** Per-source event counts for the window (one RPC read, so the parts add up to its own total); null = hide the breakdown. */
  counts?: RenewedSourceCounts | null
  windowDays: RenewedWindowDays
  page: number
  /** Source chip the server rendered this page for (parsed from ?rsrc by OverviewTab); null = all. */
  source?: Doc201RenewalSource | null
  /** Page size the server rendered (parsed from ?rper); default 10. */
  perPage?: number
  /** Sort the server rendered (parsed from ?rsort); default renewed, newest first. */
  sort?: RenewedSort
  /** Copy chip the server rendered this page for (parsed from ?rcopy); null = all. */
  copy?: RenewedCopyFilter | null
  /** Document chip the server rendered this page for (parsed from ?rdoc); 'all' = every document. */
  doc?: Doc201FilterView
  /** The hard / soft copy read failed on the server: the Copy column is hidden (a failed read never prints "missing"). */
  copyUnavailable?: boolean
  /** The server could not read the list (a read error, not an empty window): the section says so with a Retry instead of "No renewals detected". */
  loadFailed?: boolean
}) {
  const searchParams = useSearchParams()
  const [windowDays, setWindowDays] = useState<RenewedWindowDays>(initialWindow)
  const [source, setSource] = useState<Doc201RenewalSource | null>(initialSource)
  const [page, setPage] = useState(initialPage)
  const [perPage, setPerPage] = useState(initialPerPage)
  const [sort, setSort] = useState<RenewedSort>(initialSort)
  const [copy, setCopy] = useState<RenewedCopyFilter | null>(initialCopy)
  const [doc, setDoc] = useState<Doc201FilterView>(initialDoc)
  const [copyUnavailable, setCopyUnavailable] = useState(initialCopyUnavailable)
  const [rows, setRows] = useState(initialRows)
  const [total, setTotal] = useState(initialTotal)
  const [counts, setCounts] = useState<RenewedSourceCounts | null>(initialCounts)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [failed, setFailed] = useState(initialLoadFailed)
  // The scan dialog: the event it shows, which row is opening (the View button reads "Opening…"), a fixed per-row failure text and the
  // Download state. Every text is fixed (h34): a failure never prints exception text.
  const [preview, setPreview] = useState<(ScanPreview & { eventId: string }) | null>(null)
  const [opening, setOpening] = useState<string | null>(null)
  const [scanMessage, setScanMessage] = useState<{ id: string; text: string } | null>(null)
  const [downloading, setDownloading] = useState(false)
  const [downloadError, setDownloadError] = useState<string | null>(null)
  // Guards against an out-of-order response overwriting a newer request.
  const seq = useRef(0)
  // The window + document chip the SHOWN counts belong to (null = none shown, so the next load re-reads them). The counts depend on those
  // two only, so a page turn or source / copy chip change inside them skips the counts read.
  const countsKey = useRef<string | null>(initialCounts ? `${initialWindow}|${initialDoc}` : null)

  const load = useCallback(async (v: View) => {
    const mine = ++seq.current
    setLoading(true)
    setError(null)
    setFailed(false)
    try {
      // Server actions REJECT on failure (unlike supabase-js) — without this
      // catch a dropped connection would blank the tab.
      // Page size and sort change only the rows, never the per-source counts, so they skip the counts read too.
      const key = `${v.windowDays}|${v.doc}`
      const withCounts = countsKey.current !== key
      // The trailing copy / document args are sent only when set, so the plain call keeps its short shape.
      const res = v.doc !== 'all'
        ? await loadRenewedPageAction(v.windowDays, v.page, v.source, v.perPage, formatRenewedSort(v.sort), withCounts, v.copy, v.doc)
        : v.copy
          ? await loadRenewedPageAction(v.windowDays, v.page, v.source, v.perPage, formatRenewedSort(v.sort), withCounts, v.copy)
          : await loadRenewedPageAction(v.windowDays, v.page, v.source, v.perPage, formatRenewedSort(v.sort), withCounts)
      if (seq.current !== mine) return
      if ('error' in res) { setError(res.error); return }
      setRows(res.rows)
      setTotal(res.total)
      setCopyUnavailable(res.copyUnavailable === true)
      // The server clamps a page past the end (deep link + bigger page size) — follow it.
      if (typeof res.page === 'number' && res.page !== v.page) {
        setPage(res.page)
        syncUrl({ ...v, page: res.page })
      }
      if (res.counts !== undefined) {
        // The ref moves only on an applied response: a window change superseded by a page turn in the new window
        // leaves it on the old window, so that next load still fetches the counts.
        setCounts(res.counts ?? null)
        countsKey.current = res.counts ? key : null
      }
    } catch (e) {
      if (seq.current !== mine) return
      setError(actionFailureText(e, 'Could not reach the server. Please try again.'))
    } finally {
      if (seq.current === mine) setLoading(false)
    }
  }, [])

  const openScan = async (r: RenewedPageRow) => {
    setOpening(r.id)
    setScanMessage(null)
    try {
      const res = await getRenewalScanUrl(r.id)
      if ('error' in res) { setScanMessage({ id: r.id, text: res.error }); return }
      const { url, mimeType, fileName } = res.data
      setDownloadError(null)
      setPreview({
        eventId: r.id, url, isPdf: isPdfMime(mimeType) || (fileName ?? '').toLowerCase().endsWith('.pdf'),
        title: fileName ?? `${renewedDocLabel(r.docKey)} — ${r.guardName}`,
      })
    } catch {
      setScanMessage({ id: r.id, text: RENEWAL_SCAN_UNAVAILABLE })
    } finally {
      setOpening(null)
    }
  }

  const downloadScan = async () => {
    if (!preview) return
    setDownloading(true)
    setDownloadError(null)
    try {
      const res = await getRenewalScanUrl(preview.eventId, { download: true })
      if ('error' in res) { setDownloadError(res.error); return }
      globalThis.open(res.data.url, '_blank', 'noopener,noreferrer')
    } catch {
      setDownloadError(RENEWAL_SCAN_UNAVAILABLE)
    } finally {
      setDownloading(false)
    }
  }

  const go = useCallback((v: View) => {
    setWindowDays(v.windowDays)
    setPage(v.page)
    setSource(v.source)
    setPerPage(v.perPage)
    setSort(v.sort)
    setCopy(v.copy)
    setDoc(v.doc)
    syncUrl(v)
    void load(v)
  }, [load])

  const view: View = { windowDays, page, source, perPage, sort, copy, doc }
  // Window, source, page size or sort changed → the current page almost certainly no longer applies.
  const setWindow = (w: RenewedWindowDays) => { if (w !== windowDays) go({ ...view, windowDays: w, page: 1 }) }
  const pickSource = (s: Doc201RenewalSource | null) => { if (s !== source) go({ ...view, source: s, page: 1 }) }
  const pickCopy = (c: RenewedCopyFilter | null) => { if (c !== copy) go({ ...view, copy: c, page: 1 }) }
  const pickDoc = (d: Doc201FilterView) => { if (d !== doc) go({ ...view, doc: d, page: 1 }) }
  const changePerPage = (n: number) => { if (n !== perPage) go({ ...view, perPage: n, page: 1 }) }
  const applySort = (k: RenewedSortKey) => go({ ...view, sort: nextRenewedSort(sort, k), page: 1 })
  const clearFilters = () => go({ ...view, source: null, copy: null, doc: 'all', page: 1 })

  const lastPage = renewedLastPage(total, perPage)
  // Real hrefs are still built (the footer hands one to onNavigate, which reads the page from it, so no navigation happens).
  // The rest of the query (tab, cross-tab scope, other sections' params) comes from useSearchParams(), which is the real URL on the server
  // render too (and follows this section's history.replaceState writes), and this section's own params come from state: so the server HTML
  // and hydration build the same link, and the link never reads `window` during render.
  const hrefFor = (p: number) => {
    const params = new URLSearchParams(searchParams?.toString() ?? '')
    applyView(params, { ...view, page: p })
    const qs = params.toString()
    return qs ? `?${qs}` : '?'
  }
  // The site link keeps the Renewed state (from state, like hrefFor) and any cross-tab scope in the URL; only `sel` changes.
  const siteHrefFor = (detachmentId: string) => {
    const params = new URLSearchParams(searchParams?.toString() ?? '')
    applyView(params, view)
    return renewedSiteHref(params.toString(), detachmentId)
  }

  const sourceChip = (r: RenewedPageRow) =>
    r.source === 'renewal' ? <StatusChip tone="info">Via renewal</StatusChip>
    : r.source === 'hand' ? <StatusChip tone="warning">By hand</StatusChip>
    : null
  const scanNote = (r: RenewedPageRow) => (!copyUnavailable ? renewedCurrentScanNote(r.copy) : null)
  // A scan that is not a "View" button: no scan filed for this renewal (with the why), or the probe could not tell.
  const scanState = (r: RenewedPageRow) => r.scan === 'none' ? (
    <InfoPopover
      trigger={<span className="text-xs text-muted-foreground underline decoration-dotted underline-offset-2">{RENEWAL_SCAN_NONE}</span>}
      label={`Why there is no scan for ${r.guardName}'s ${renewedDocLabel(r.docKey)} renewal`}
      contentLabel="Why there is no scan for this renewal"
      text={renewalScanNoneWhy(r.docKey ?? '', r.source)}
      align="start"
    />
  ) : (
    <span className="text-xs text-warning-fg">{RENEWAL_SCAN_UNAVAILABLE}</span>
  )
  const copyText = (r: RenewedPageRow) => (r.copy
    ? <span className={cn('text-sm', { ok: 'text-foreground', warn: 'text-warning-fg', bad: 'font-medium text-danger-fg' }[renewedCopyTone(r.copy)])}>{renewedCopyText(r.copy)}</span>
    : <span className="text-muted-foreground" aria-label="No copy information">—</span>)
  const scanFailure = (r: RenewedPageRow, testId?: string) =>
    scanMessage?.id === r.id ? <p role="status" className="text-xs text-danger-fg" data-testid={testId}>{scanMessage.text}</p> : null

  const columns: RTColumn<RenewedPageRow>[] = [
    {
      id: 'guard', ...sortCol('Guard', 'guard', sort, applySort), card: 'name',
      render: (r) => (
        <>
          <div className="font-medium text-foreground">{r.guardName}</div>
          {r.guardCode && <div className="font-mono text-xs text-muted-foreground">{r.guardCode}</div>}
        </>
      ),
      cardRender: (r) => r.guardName,
    },
    {
      id: 'detachment', ...sortCol('Detachment', 'detachment', sort, applySort),
      render: (r) => (
        <div className="text-foreground">
          {r.detachmentName ?? '—'}
          {r.detachmentId && (
            <a href={siteHrefFor(r.detachmentId)} className={cn(TAP_MD, 'flex text-xs font-medium text-link hover:underline')}>
              {RENEWED_SITE_LINK_TEXT}
            </a>
          )}
        </div>
      ),
    },
    {
      id: 'document', ...sortCol('Document', 'document', sort, applySort), card: 'fact',
      render: (r) => <span className="text-foreground">{renewedDocLabel(r.docKey)}</span>,
      cardRender: (r) => `${renewedDocLabel(r.docKey)} · ${fmtDate(r.newExpiry)}`,
    },
    {
      id: 'scan', label: 'Scan',
      render: (r) => (
        <div data-testid="renewed-scan-cell">
          {r.scan === 'available' ? (
            <button
              type="button"
              onClick={() => void openScan(r)}
              disabled={opening === r.id}
              className={cn(TAP_MD, 'text-sm font-medium text-link hover:underline disabled:opacity-60')}
            >
              {opening === r.id ? 'Opening…' : 'View'}
            </button>
          ) : scanState(r)}
          {scanFailure(r, 'renewed-scan-message')}
          {scanNote(r) && <p className="text-xs text-muted-foreground" data-testid="renewed-scan-note">{scanNote(r)}</p>}
        </div>
      ),
      // Phone Details: the "View" button is the card's main action, so an available scan reads "Available" here (plus the current-scan note).
      cardRender: (r) => (
        <>
          {r.scan === 'available' ? 'Available' : scanState(r)}
          {scanNote(r) && <p className="text-muted-foreground">{scanNote(r)}</p>}
        </>
      ),
    },
    ...(copyUnavailable ? [] : [{
      id: 'copy', ...sortCol('Copy', 'copy', sort, applySort),
      render: (r: RenewedPageRow) => <div data-testid="renewed-copy-cell">{copyText(r)}</div>,
      cardRender: copyText,
    } satisfies RTColumn<RenewedPageRow>]),
    {
      id: 'old_expiry', ...sortCol('Old expiry', 'old_expiry', sort, applySort), tdClassName: 'whitespace-nowrap tabular-nums',
      render: (r) => <span className="text-muted-foreground line-through">{fmtDate(r.oldExpiry)}</span>,
    },
    {
      // The new expiry is on the phone card's fact line, so it stays out of Details.
      id: 'new_expiry', ...sortCol('New expiry', 'new_expiry', sort, applySort), cardLabel: '', tdClassName: 'whitespace-nowrap tabular-nums',
      render: (r) => <><span className="font-medium text-success-fg">{fmtDate(r.newExpiry)}</span>{sourceChip(r) && <span className="ml-1.5">{sourceChip(r)}</span>}</>,
    },
    {
      id: 'renewed', ...sortCol('Renewed on', 'renewed', sort, applySort), tdClassName: 'whitespace-nowrap tabular-nums',
      render: (r) => <span className="text-foreground">{fmtDate(r.renewedOn)}</span>,
    },
    // Card-only columns: the guard code under the name, the source chip, and the scan's "View" as the card's one main action.
    { id: 'code', label: 'Guard code', card: 'code', tableHidden: true, render: (r) => r.guardCode },
    { id: 'source-chip', label: 'Source', card: 'chip', tableHidden: true, render: sourceChip },
    {
      id: 'view-scan', label: 'View scan', card: 'mainAction', tableHidden: true,
      render: (r) => (r.scan === 'available' ? (
        <div>
          <Button
            type="button"
            variant="outline"
            size="sm"
            className={TAP_MD}
            disabled={opening === r.id}
            aria-label={opening === r.id ? undefined : `View scan, ${r.guardName}`}
            onClick={() => void openScan(r)}
          >
            {opening === r.id ? 'Opening…' : 'View'}
          </Button>
          {scanFailure(r)}
        </div>
      ) : scanFailure(r)),
    },
  ]
  const emptyMessage = `No ${source ? DOC201_RENEWAL_SOURCE_EMPTY_NOUN[source] : 'renewals detected'}${doc !== 'all' ? ` for ${doc201FilterViewOption(doc).label}` : ''}${copy ? ` ${RENEWED_COPY_EMPTY_CLAUSES[copy]}` : ''} in the last ${windowDays} days.`

  return (
    <SectionCard
      aria-busy={loading}
      title={
        <span className="flex items-center gap-2">
          Renewed guards
          {loading && (
            <>
              <svg aria-hidden viewBox="0 0 24 24" className="size-3.5 animate-spin text-primary">
                <circle cx="12" cy="12" r="10" fill="none" stroke="currentColor" strokeWidth="3" className="opacity-25" />
                <path d="M12 2a10 10 0 0 1 10 10" fill="none" stroke="currentColor" strokeWidth="3" strokeLinecap="round" />
              </svg>
              <span className="sr-only">Loading renewals…</span>
            </>
          )}
        </span>
      }
      description={
        <>
          {counts && (
            // The breakdown and its total are ONE read (always add up). The list's pagination total above is a separate
            // statement and can differ transiently while an import commits; the two are never blended.
            <p className="mt-0.5 text-xs font-medium tabular-nums text-foreground" data-testid="renewed-source-counts">
              {counts.total} renewed
              {DOC201_RENEWAL_SOURCES.map((s) => (
                <span key={s}>
                  {' · '}
                  {counts[s]} {DOC201_RENEWAL_SOURCE_CHIP_LABELS[s].toLowerCase()}
                </span>
              ))}
            </p>
          )}
          <p>
            Renewals detected by import diff, verified via supervisor submissions, or made by hand (an expired document whose expiry HR moved forward).
          </p>
        </>
      }
      actions={
        <div data-testid="renewed-toolbar" className="flex min-w-0 max-w-full flex-wrap items-center gap-2">
          <div role="group" aria-label="Renewals from the last" className={SEGMENTED}>
            {WINDOWS.map((w) => (
              <SegButton key={w} pressed={windowDays === w} onClick={() => setWindow(w)}>{w}d</SegButton>
            ))}
          </div>
          <div role="group" aria-label="Filter renewals by source" className={SEGMENTED}>
            {[null, ...DOC201_RENEWAL_SOURCES].map((s) => (
              <SegButton key={s ?? 'all'} pressed={source === s} onClick={() => pickSource(s)}>{s ? DOC201_RENEWAL_SOURCE_CHIP_LABELS[s] : 'All'}</SegButton>
            ))}
          </div>
          <div role="group" aria-label="Filter renewals by copy status" className={SEGMENTED}>
            {[null, ...RENEWED_COPY_FILTERS].map((c) => (
              <SegButton key={c ?? 'all'} pressed={copy === c} onClick={() => pickCopy(c)}>{c ? RENEWED_COPY_FILTER_LABELS[c] : 'All copies'}</SegButton>
            ))}
          </div>
          <DocFilterChips view={doc} onSelect={pickDoc} ariaLabel="Filter renewals by document" />
          <ListExportMenu<RenewedExportRow>
            label="Renewed guards"
            csv={{
              filename: `renewed-201-${windowDays}d${source ? `-${source}` : ''}${copy ? `-${copy}` : ''}${doc201FilterViewOption(doc).csvSuffix}`,
              columns: CSV_COLUMNS,
              fetchRows: async () => {
                // The action is withRateLimit-wrapped, so it may resolve to a
                // rate-limit error object instead of rows — throw so
                // ListExportMenu's catch surfaces its retry alert.
                const res = doc !== 'all'
                  ? await exportRenewedRows(windowDays, source, formatRenewedSort(sort), copy, doc)
                  : copy
                    ? await exportRenewedRows(windowDays, source, formatRenewedSort(sort), copy)
                    : await exportRenewedRows(windowDays, source, formatRenewedSort(sort))
                if (!Array.isArray(res)) throw new Error(res.message)
                return res
              },
            }}
          />
        </div>
      }
    >
      {copyUnavailable && (
        <p role="status" className="mt-2 rounded-md border border-warning-border bg-warning-surface px-3 py-2 text-xs text-warning-fg" data-testid="renewed-copy-unavailable">
          Copy status could not be read right now, so the Copy column and its filters are not applied. Reload to try again.
        </p>
      )}
      {error ? (
        <ActionErrorAlert message={error} onRetry={() => void load(view)} />
      ) : failed ? (
        <div className="mt-3"><LoadFailedAlert what="the renewals" onRetry={() => void load(view)} /></div>
      ) : rows.length === 0 && loading ? (
        // Nothing to dim yet (e.g. Retry after a failed first read): show a placeholder, not the table's own "No rows match" (the header spinner announces the load).
        <p aria-hidden="true" className="mt-3 rounded-lg border px-3 py-6 text-center text-sm text-muted-foreground">Loading renewals…</p>
      ) : rows.length === 0 ? (
        <div className="mt-3 rounded-lg border">
          {source || copy || doc !== 'all'
            ? <EmptyState kind="no-match" message={emptyMessage} onClearFilters={clearFilters} />
            : <EmptyState kind="nothing-yet" message={emptyMessage} />}
        </div>
      ) : (
        // Stale-while-loading: the old rows stay put and dim, so the section
        // never collapses (no layout shift, no lost scroll position).
        <div className={cn('mt-3 space-y-2 transition-opacity', loading && 'pointer-events-none opacity-50')}>
          <div className="md:hidden">
            <MobileSortControl
              columns={sortColumns(!copyUnavailable)}
              sort={sort}
              onSortCommit={(k, dir) => go({ ...view, sort: k && dir ? { key: k as RenewedSortKey, dir } : DEFAULT_RENEWED_SORT, page: 1 })}
            />
          </div>
          <ResponsiveTable columns={columns} rows={rows} rowKey={(r) => r.id} cardVariant="list" />
          <PaginationFooter
            page={page}
            perPage={perPage}
            total={total}
            prevHref={page > 1 ? hrefFor(page - 1) : null}
            nextHref={page < lastPage ? hrefFor(page + 1) : null}
            perPageOptions={RENEWED_PER_PAGE_OPTIONS}
            onPerPageChange={changePerPage}
            // Keep the size picker reachable once there is more than the smallest page's worth of rows.
            alwaysShow={total > RENEWED_PER_PAGE_OPTIONS[0]}
            busy={loading}
            onNavigate={(href) => {
              const p = Number(new URLSearchParams(href.replace(/^\?/, '')).get('rpage') ?? '1')
              go({ ...view, page: Number.isInteger(p) && p >= 1 ? p : 1 })
            }}
          />
        </div>
      )}
      <ScanPreviewDialog
        preview={preview}
        onClose={() => { setPreview(null); setDownloadError(null) }}
        onDownload={() => void downloadScan()}
        downloading={downloading}
        actions={downloadError ? <p role="alert" className="border-t px-4 py-2 text-xs text-danger-fg">{downloadError}</p> : null}
      />
    </SectionCard>
  )
}
