'use client'
// components/admin/deployment-stats/SummaryTableView.tsx
//
// The Daily Report tab's one and only view: metrics down, days across, no
// charts — the shape of the Google Sheet this page replaces.
//
// It renders a table the server already built (lib/deployment-stats/
// summary-table.ts). Nothing here computes a number; this file owns layout,
// the URL-backed view toggles, and the CSV export. Import estimates (≈) and
// days the roster import has not covered yet ("awaiting") arrive already
// worked out in the table; this file only shows them — every number goes
// through formatStatValue (D8), an ≈ cell explains itself in a popover, and
// awaiting columns get a header marker and muted cells (shaded, never hidden).
//
// Two layout notes that are easy to regress:
//   1. The label column is `sticky left-0` and every scrolling ancestor must
//      NOT be a new stacking/scroll context, or it detaches mid-scroll.
//   2. The scroller lives inside a `min-w-0` parent. `overflow-x-auto` alone
//      does not stop a wide table's min-content width propagating out into a
//      grid track — that is what made the PR2 charts scroll the whole page
//      sideways on a phone.

import Link from 'next/link'
import { useId, useMemo, useRef, useState, type MouseEvent } from 'react'
import { ChevronDown, Download, Hourglass } from 'lucide-react'
import { useUrlParams } from '@/lib/use-url-params'
import { downloadCSV, type ColumnDef } from '@/lib/dashboard/csv-export'
import {
  bucketSpan,
  summaryColumnLabel,
  summaryCsvColumns,
  summaryCsvRows,
  type SummaryCell,
  type SummaryColumn,
  type SummaryTable,
} from '@/lib/deployment-stats/summary-table'
import { formatStatValue } from '@/lib/deployment-stats/format'
import {
  awaitingLabel,
  compareImportRuns,
  explainEstimate,
  importRunKey,
  importRunsForSpan,
  type EstimateScope,
  type ImportRunNote,
} from '@/lib/deployment-stats/import-explain'
import type { ResolvedRange } from '@/lib/deployment-stats/range'
import { EstimateValue } from './EstimateValue'
import { InfoPopover } from './InfoPopover'
import { Popover, PopoverAnchor, PopoverContent } from '@/components/ui/popover'
import type { ImportStateRow } from '@/lib/deployment-stats/types'
import {
  SUMMARY_STATUS_META,
  SUMMARY_STATUS_ORDER,
  type SummarySourceStatus,
} from '@/lib/deployment-stats/summary-source-status'
import { MANUAL_STALE_DAYS, freshnessText } from '@/lib/deployment-stats/manual-staleness'
import type { SummaryBuiltRow } from '@/lib/deployment-stats/summary-table'
import { CoverageChip } from './CoverageChip'
import { SegmentedControl } from './SegmentedControl'
import { SourceStatusChip } from '@/components/dashboard/SourceStatusChip'
import { SourceScoreboard } from './SourceScoreboard'
import { RowSourceNote } from './RowSourceNote'
import { Button } from '@/components/ui/button'
import { cn } from '@/lib/utils'
import { TAP_MD } from '@/lib/ui/tap-target'

const BASE = '/dashboard/admin/deployment/statistics/summary'
const MANUAL_BASE = '/dashboard/admin/deployment/statistics/manual'

/** The one dynamic section: Makati barracks, a single free-dims manual metric whose header carries its freshness. */
const BARRACKS_SECTION_ID = 'barracks'
const BARRACKS_METRIC_KEY = 'barracks_occupancy'

export type SummaryViewOpts = {
  newestFirst: boolean
  weekdaysOnly: boolean
  hideEmptyRows: boolean
  showSources: boolean
  category: SummarySourceStatus | null
}

/** What the client needs of each manual metric's freshness (projected on the server from manualFreshness()). */
export type ManualFreshnessMap = Record<
  string,
  {
    latestManualDay: string | null
    everFilled: boolean
    /** Latest manual-or-sheet day, and which of the two it was — for the "No Manual Entry yet — last sheet value …" wording. */
    latestDay: string | null
    latestSource: 'manual' | 'sheet' | null
  }
>

/** One stale manual metric: its key (looks up its freshness) and its name. */
export type StaleManualItem = { metricKey: string; label: string }

type Props = {
  table: SummaryTable
  range: ResolvedRange
  /** Roster-import state per day, projected on the server (loadImportState). Feeds the ≈ popovers. */
  importState: ImportStateRow[]
  view: SummaryViewOpts
  /** todayPHT() — the encode-now target must be a fully-elapsed day. */
  today: string
  /** The stale manual metrics (staleManualMetrics), in registry order; empty = no banner. */
  staleManual: StaleManualItem[]
  manualFreshness: ManualFreshnessMap
}

/** Cell tint by the era the number actually came from. App cells stay plain —
 *  they are the norm; the OTHER sources get visible backgrounds so what still
 *  needs hand-encoding (info blue) and what stopped with the sheet (muted) read
 *  as colored regions at a glance (the Option B ruling, 2026-08-24 design).
 *  The legend below the controls reuses these same strings. */
const SOURCE_CLASS: Record<string, string> = {
  app: 'text-foreground',
  sheet: 'bg-muted text-muted-foreground',
  manual: 'bg-info-bg text-info-fg',
  'app (ramp)': 'text-muted-foreground italic',
}
const NO_VALUE_CLASS = 'text-muted-foreground/50'
const AWAITING_CLASS = 'bg-warning-surface/70 text-muted-foreground'

const SOURCE_TITLE: Record<string, string> = {
  app: 'Computed by the app',
  sheet: 'Typed into the old spreadsheet by hand',
  manual: 'Hand-entered on the Manual Entry tab',
  'app (ramp)': 'From the app, but before its numbers were reliable — treat as a rough guide',
}

/** Header height with / without the "awaiting import" marker line. Section headers pin
 *  at the same offset (h-12 ⇒ top-12, h-16 ⇒ top-16) — change one and the other must follow. */
const HEAD_CLASS = { plain: 'h-12', marked: 'h-16' } as const
// md: only — below md the header row is taller than its h-12 / h-16 (44px tap targets), so a pinned section row would overlap it.
const SECTION_TOP_CLASS = { plain: 'md:top-12', marked: 'md:top-16' } as const

/** The one-line summary of the four view toggles, shown on the phone's "View options" button. Order and (day
 *  granularity only) days always read; the two toggles whose default is the quiet one - empty rows hidden, sources
 *  hidden - only speak when changed, so the default label stays short. */
function viewSummary(view: SummaryViewOpts, granularity: ResolvedRange['granularity']): string {
  const parts = [view.newestFirst ? 'newest first' : 'oldest first']
  if (granularity === 'day') parts.push(view.weekdaysOnly ? 'weekdays only' : 'all days')
  if (!view.hideEmptyRows) parts.push('all rows')
  if (view.showSources) parts.push('sources shown')
  return `View: ${parts.join(' · ')}`
}

/** Phone default: the newest this-many columns; "Show all N" reveals the rest. Total/Avg and the CSV never depend on it. */
const PHONE_COLUMNS = 7
const PHONE_HIDDEN = 'hidden md:table-cell'
const COLUMN_UNIT = { day: 'days', week: 'weeks', month: 'months' } as const
/** The one short word a phone shows in the row chip (the full category name is in the chip's popover). */
const COMPACT_STATUS_LABEL: Record<SummarySourceStatus, string> = { app: 'App', manual: 'Manual', sheet_only: 'Historical', derived: 'Derived' }

const AWAITING_TITLE =
  'The roster import has not covered this day yet, so its numbers may still change after the next import.'

/** The exact-or-estimated text of a value, in the Daily Report's own number style (D8). */
function reportText(value: number | null, hasEstimate: boolean | undefined, estimated: number | undefined): string {
  return formatStatValue(value, { style: 'report', hasEstimate: hasEstimate === true, estimated })
}

/** What a tap on a cell explains: the cell's name, then one line per fact. */
type CellInfo = { context: string; lines: string[] }
type OnCellTap = (e: MouseEvent<HTMLElement>, build: () => CellInfo) => void

function Cell({
  cell,
  emphasis,
  awaiting,
  runs,
  context,
  encodeHref,
  encodeLabel,
  onTap,
  phoneHidden,
}: {
  cell: SummaryCell
  emphasis: boolean
  /** The column is (partly) awaiting an import: muted, never hidden. */
  awaiting: boolean
  /** The imports behind this cell's days — for the ≈ popover. */
  runs: ImportRunNote[]
  /** "Row label, column label" — names the ≈ button for assistive tech. */
  context: string
  encodeHref?: string | null
  encodeLabel?: string
  /** A touch tap on the cell itself (not on its ≈ button or encode link) explains it — see SummaryTableView. */
  onTap: OnCellTap
  /** Outside the phone's default last-7 columns: display:none below md. */
  phoneHidden: boolean
}) {
  const tint =
    cell.value === null ? NO_VALUE_CLASS
    : awaiting ? AWAITING_CLASS
    : (SOURCE_CLASS[cell.source] ?? SOURCE_CLASS.app)
  const estimated = cell.value !== null && cell.hasEstimate === true
  const baseTitle = cell.value === null ? 'No data recorded for this day' : SOURCE_TITLE[cell.source]
  // An ≈ cell explains itself in its popover (which also carries the source), so it gets no
  // native title: a title would pop over the popover on hover and never opens on a tap.
  const title = estimated ? undefined : awaiting ? [baseTitle, AWAITING_TITLE].join(' · ') : baseTitle
  return (
    <td
      className={`whitespace-nowrap px-2 py-1 text-right tabular-nums ${tint} ${emphasis ? 'font-semibold' : ''} ${phoneHidden ? PHONE_HIDDEN : ''}`}
      title={title}
      data-awaiting={awaiting ? 'true' : undefined}
      // tap-ok: a data cell in a dense report — growing every number to 44px would turn the table into a tall list. The tap is a
      // convenience copy of the cell's title and the legend; every real control in a cell (≈ button, + link, header marks) is TAP_MD.
      onClick={(e) =>
        onTap(e, () => ({
          context,
          lines: [baseTitle, awaiting ? AWAITING_TITLE : null].filter((l): l is string => Boolean(l)),
        }))
      }
    >
      {cell.value === null && encodeHref ? (
        <Link
          href={encodeHref}
          aria-label={encodeLabel}
          className={cn('inline-block -mx-1.5 -my-0.5 px-1.5 py-0.5 font-medium text-link hover:text-link/80', TAP_MD)}
          title="No entry for this day yet — open Manual Entry to encode it"
        >
          +
        </Link>
      ) : estimated ? (
        <EstimateValue
          display={reportText(cell.value, true, cell.estimated)}
          context={context}
          explanation={explainEstimate({ value: cell.value as number, estimated: cell.estimated ?? 0, runs })}
          note={[SOURCE_TITLE[cell.source], awaiting ? AWAITING_TITLE : null].filter(Boolean).join(' · ') || undefined}
        />
      ) : (
        reportText(cell.value, false, undefined)
      )}
    </td>
  )
}

/** The Total / Avg cell: ≈ with its own popover when any visible day was estimated. */
function TotalCell({
  row,
  runs,
  onTap,
}: {
  row: SummaryBuiltRow
  runs: ImportRunNote[]
  onTap: OnCellTap
}) {
  const estimated = row.total !== null && row.totalHasEstimate
  const scope: EstimateScope = row.aggregate === 'avg' ? 'average' : 'total'
  const plainTitle = row.aggregate === 'avg' ? 'Average of the days shown' : 'Sum of the days shown'
  return (
    <td
      className={`whitespace-nowrap border-b bg-card px-2 py-1 text-right tabular-nums ${
        row.total === null ? NO_VALUE_CLASS : 'text-foreground'
      } ${row.emphasis ? 'font-semibold' : ''}`}
      title={estimated ? undefined : plainTitle}
      // tap-ok: a data cell in a dense report — growing every number to 44px would turn the table into a tall list. The tap is a
      // convenience copy of the cell's title and the legend; every real control in a cell (≈ button, + link, header marks) is TAP_MD.
      onClick={(e) => onTap(e, () => ({ context: `${row.label}, ${row.aggregate === 'avg' ? 'average' : 'total'}`, lines: [plainTitle] }))}
    >
      {estimated ? (
        <EstimateValue
          display={reportText(row.total, true, row.totalEstimated)}
          context={`${row.label}, ${row.aggregate === 'avg' ? 'average' : 'total'}`}
          explanation={explainEstimate({ value: row.total as number, estimated: row.totalEstimated, runs, scope })}
          note={plainTitle}
        />
      ) : (
        reportText(row.total, false, undefined)
      )}
    </td>
  )
}

/**
 * The row's source pill: the shared chip as the visible trigger of a tap + hover + keyboard popover that says what the
 * category means (and, for a manual row, how fresh it is). The chip itself carries no title — a native tooltip
 * would pop over its own popover on hover and never opens on a tap.
 */
function StatusPill({
  status,
  text,
  note,
}: {
  status: SummarySourceStatus
  text: string
  note?: string
}) {
  const meta = SUMMARY_STATUS_META[status]
  return (
    <InfoPopover
      align="start"
      trigger={
        <>
          <span className="md:hidden">
            <SourceStatusChip label={COMPACT_STATUS_LABEL[status]} desc="" tone={meta.tone} />
          </span>
          <span className="hidden md:inline">
            <SourceStatusChip label={meta.label} desc="" tone={meta.tone} />
          </span>
        </>
      }
      label={`${meta.label} — how this row is filled`}
      contentLabel={`About ${meta.label} rows`}
      text={text}
      note={note}
      triggerClassName="order-1 shrink-0 md:order-2"
      contentClassName="max-h-[60dvh] overflow-y-auto"
    />
  )
}

/** Imports behind each visible column (its own day / week / month span), by column index. */
function runsByColumn(
  columns: SummaryColumn[],
  importState: ImportStateRow[],
  granularity: ResolvedRange['granularity'],
): ImportRunNote[][] {
  return columns.map((c) => importRunsForSpan(importState, bucketSpan(c.day, granularity)))
}

/** The distinct imports across several columns, oldest first (the Total cell's sources). A window is its end day, so two
 *  runs on one run day with different ends stay two entries and several run days under one end stay one. */
function mergeRuns(perColumn: ImportRunNote[][]): ImportRunNote[] {
  const byWindow = new Map<string, ImportRunNote>()
  for (const runs of perColumn) for (const r of runs) if (!byWindow.has(importRunKey(r))) byWindow.set(importRunKey(r), r)
  return [...byWindow.values()].sort(compareImportRuns)
}

export function SummaryTableView({ table, range, importState, view, today, staleManual, manualFreshness }: Props) {
  const { writeParams } = useUrlParams()

  // ONE shared panel explains whichever number was tapped, anchored to that cell. A popover per cell would put
  // thousands of buttons (up to 120 columns x ~80 rows) into the tab order and the DOM; a touch tap is the
  // only thing it needs to serve — the native title still serves the mouse, and the legend above the table
  // gives keyboard readers the same classification. Only the ≈ cells and the header marks are real buttons.
  const [showAllColumns, setShowAllColumns] = useState(false)
  // Below md the four view toggles sit behind one button. Open/closed is component state only (no storage, no URL
  // param), as in the filter bar; picking a control while open keeps the panel open.
  const [viewOpen, setViewOpen] = useState(false)
  const viewPanelId = useId()
  const phoneHidden = (idx: number): boolean => !showAllColumns && idx < table.columns.length - PHONE_COLUMNS
  const [cellInfo, setCellInfo] = useState<CellInfo | null>(null)
  // The popover anchors to whatever element was tapped (Radix wants anything with a getBoundingClientRect).
  const cellAnchor = useRef<{ getBoundingClientRect(): DOMRect }>({ getBoundingClientRect: () => new DOMRect() })
  const onCellTap: OnCellTap = (e, build) => {
    // A mouse click leaves the cell alone (copying numbers, the hover title); a button/link inside owns its own tap.
    if ((e.nativeEvent as PointerEvent).pointerType === 'mouse') return
    if ((e.target as Element).closest('button, a')) return
    // Open already: this tap is the outside tap that dismisses it (Radix handles that), not a new request.
    if (cellInfo) return
    cellAnchor.current = e.currentTarget
    setCellInfo(build())
  }

  const columnRuns = useMemo(
    () => runsByColumn(table.columns, importState, range.granularity),
    [table.columns, importState, range.granularity],
  )
  const allRuns = useMemo(() => mergeRuns(columnRuns), [columnRuns])
  const anyAwaiting = table.columns.some((c) => c.awaiting)
  const anyEstimate = table.sections.some((s) =>
    s.rows.some((r) => r.totalHasEstimate || r.cells.some((c) => c.hasEstimate === true && c.value !== null)),
  )
  const headKey = anyAwaiting ? 'marked' : 'plain'

  const setFlag = (param: string, on: boolean, defaultOn: boolean) => {
    writeParams((sp) => {
      // Drop the param when it matches the default — keeps the URL, and the
      // query string the tab bar carries to every other tab, clean.
      if (on === defaultOn) sp.delete(param)
      else sp.set(param, on ? '1' : '0')
    })
  }

  const setCat = (key: string) => {
    writeParams((sp) => {
      if (view.category === key) sp.delete('cat')
      else sp.set('cat', key)
    })
  }

  // The encode-now target: the newest visible FULLY-ELAPSED day.
  const encodeDay =
    range.granularity === 'day'
      ? ([...table.columns].map((c) => c.day).filter((d) => d < today).pop() ?? null)
      : null

  /** A row pill's popover: what the category means and, for a manual row, how fresh it is (the wording Manual Entry uses). */
  const pillParts = (row: SummaryBuiltRow): { text: string; note?: string } => {
    const text = SUMMARY_STATUS_META[row.status].desc
    if (row.status !== 'manual' || !row.encodeMetricKey) return { text }
    const f = manualFreshness[row.encodeMetricKey]
    return f ? { text, note: freshnessText(f, today) } : { text }
  }

  const staleKeys = new Set(staleManual.map((m) => m.metricKey))
  /** The barracks header's freshness: its line, and whether to offer the Manual Entry link. */
  const barracksFreshness = (() => {
    const f = manualFreshness[BARRACKS_METRIC_KEY]
    return f ? { text: freshnessText(f, today), stale: staleKeys.has(BARRACKS_METRIC_KEY) } : null
  })()

  const columns = view.newestFirst ? [...table.columns].reverse() : table.columns
  const cellIndex = view.newestFirst
    ? table.columns.map((_, i) => table.columns.length - 1 - i)
    : table.columns.map((_, i) => i)

  const handleCsv = () => {
    // Always chronological in the file, whichever way the screen is sorted —
    // a spreadsheet reads left-to-right in time.
    const rows = summaryCsvRows(table)
    const cols: ColumnDef<Record<string, string | number | null>>[] = summaryCsvColumns(table).map(
      (c) => ({ label: c.label, field: c.key }),
    )
    // The table is already category-filtered server-side; mark the filename
    // the same way the KPI tab's export does so a filtered file is
    // distinguishable from a full one.
    downloadCSV(
      `daily-report-${range.from}_${range.to}${view.category ? `-${view.category}` : ''}`,
      rows,
      cols,
    )
  }

  const totalRows = table.sections.reduce((n, s) => n + s.rows.length, 0)

  return (
    <div className="min-w-0 space-y-3">
      <div className="flex flex-wrap items-center gap-2">
        {/* Below md the four toggles collapse behind this one button (component state only). The collapse is CSS,
            like the filter bar: `md:hidden` here, and the panel is `hidden` until opened but `md:contents` from md
            up, so on desktop the toggles are direct children of this row exactly as before. Not a useIsMobile()
            gate - that starts false, so a phone would paint the full set first and jump. */}
        <Button
          type="button"
          variant="outline"
          size="sm"
          aria-expanded={viewOpen}
          aria-controls={viewPanelId}
          onClick={() => setViewOpen((o) => !o)}
          className={cn('h-auto max-w-full justify-between whitespace-normal py-1 text-left text-xs md:hidden', TAP_MD)}
        >
          <span>{viewSummary(view, range.granularity)}</span>
          <ChevronDown
            aria-hidden="true"
            className={cn('h-4 w-4 shrink-0 text-muted-foreground transition-transform', viewOpen && 'rotate-180')}
          />
        </Button>
        <div
          id={viewPanelId}
          role="group"
          aria-label="View options"
          className={cn(
            'md:contents',
            viewOpen ? 'flex w-full flex-wrap items-center gap-2' : 'hidden',
          )}
        >
          <SegmentedControl
            label="Column order"
            options={[
              { value: 'newest', label: 'Newest first' },
              { value: 'oldest', label: 'Oldest first' },
            ]}
            value={view.newestFirst ? 'newest' : 'oldest'}
            onChange={(v) => setFlag('ord', v === 'newest', true)}
          />
          {range.granularity === 'day' && (
            <SegmentedControl
              label="Which days to show"
              options={[
                { value: 'all', label: 'All days' },
                { value: 'weekdays', label: 'Weekdays only' },
              ]}
              value={view.weekdaysOnly ? 'weekdays' : 'all'}
              onChange={(v) => setFlag('wd', v === 'weekdays', false)}
            />
          )}
          <SegmentedControl
            label="Empty rows"
            options={[
              { value: 'hide', label: 'Hide empty rows' },
              { value: 'show', label: 'Show all rows' },
            ]}
            value={view.hideEmptyRows ? 'hide' : 'show'}
            onChange={(v) => setFlag('empty', v === 'hide', true)}
          />
          <SegmentedControl
            label="Data sources"
            options={[
              { value: 'hide', label: 'Hide' },
              { value: 'show', label: 'Show data sources' },
            ]}
            value={view.showSources ? 'show' : 'hide'}
            onChange={(v) => setFlag('src', v === 'show', false)}
          />
        </div>
        <Button type="button" variant="outline" size="sm" onClick={handleCsv} className={cn('text-xs', TAP_MD)}>
          <Download className="h-3.5 w-3.5" aria-hidden="true" />
          Export CSV
        </Button>
        {table.columns.length > PHONE_COLUMNS && (
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => setShowAllColumns((v) => !v)}
            className={cn('text-xs md:hidden', TAP_MD)}
          >
            {showAllColumns ? `Show last ${PHONE_COLUMNS} ${COLUMN_UNIT[range.granularity]}` : `Show all ${table.columns.length} ${COLUMN_UNIT[range.granularity]}`}
          </Button>
        )}
      </div>

      <SourceScoreboard
        intro="How each row is filled:"
        items={SUMMARY_STATUS_ORDER.map((status) => ({
          key: status,
          label: SUMMARY_STATUS_META[status].label,
          desc: SUMMARY_STATUS_META[status].desc,
          tone: SUMMARY_STATUS_META[status].tone,
          count: table.statusCounts[status],
        }))}
        active={view.category}
        onToggle={setCat}
        explainLabel="What the row source labels mean"
        explainContentLabel="How each row is filled"
      />

      {staleManual.length > 0 && (
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1 rounded-md border border-warning-border bg-warning-surface px-3 py-1.5 text-xs text-warning-fg">
          <InfoPopover
            align="start"
            trigger={`${staleManual.length} manual metric${staleManual.length === 1 ? '' : 's'} with no entry in the last ${MANUAL_STALE_DAYS} days`}
            label={`${staleManual.length} manual metric${staleManual.length === 1 ? '' : 's'} with no entry in the last ${MANUAL_STALE_DAYS} days — show which`}
            contentLabel="Manual metrics with no recent entry"
            triggerClassName="text-left underline decoration-dotted decoration-1 underline-offset-4"
          >
            <ul className="space-y-1.5">
              {staleManual.map((m) => {
                const f = manualFreshness[m.metricKey]
                return (
                  <li key={m.metricKey}>
                    <span className="block font-medium text-foreground">{m.label}</span>
                    {f && <span className="block text-muted-foreground">{freshnessText(f, today)}</span>}
                  </li>
                )
              })}
            </ul>
          </InfoPopover>
          <Link
            href={MANUAL_BASE}
            className={cn('inline-flex items-center md:inline font-medium text-warning-fg-strong underline underline-offset-2 hover:no-underline', TAP_MD)}
          >
            Fill in Manual Entry
          </Link>
        </div>
      )}

      <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-muted-foreground">
        <span>
          <span className={SOURCE_CLASS.app}>123</span> worked out by the app
        </span>
        <span>
          <span className={cn('rounded px-1', SOURCE_CLASS.manual)}>123</span> typed in on Manual Entry
        </span>
        <span>
          <span className={cn('rounded px-1', SOURCE_CLASS.sheet)}>123</span> from the old spreadsheet
        </span>
        <span>
          <span className={SOURCE_CLASS['app (ramp)']}>123</span> from the app, before its numbers were reliable
        </span>
        <span>
          <span className={NO_VALUE_CLASS}>—</span> no data recorded
        </span>
        <span>A row marked Derived is worked out from other rows, so its numbers are tinted by where that data came from.</span>
        <span className="md:hidden">Tap a number to see where it came from.</span>
        {anyEstimate && (
          <span>
            <span className="underline decoration-dotted decoration-1 underline-offset-4">≈6.8</span> an estimate, because the
            roster import gave no dates for some changes — tap or hover for how
          </span>
        )}
        {anyAwaiting && (
          <span>
            <span className={cn('rounded px-1', AWAITING_CLASS)}>123</span> waiting for the next roster import — may still change
          </span>
        )}
      </div>

      {table.droppedColumnCount > 0 && (
        <p className="rounded-md border border-warning-border bg-warning-surface px-3 py-2 text-xs text-warning-fg">
          Showing only the latest {table.columns.length} of{' '}
          {table.columns.length + table.droppedColumnCount} days, and the Total / Avg column uses
          only those days. Choose Week or Month to see the whole range in one table.
        </p>
      )}

      {table.sections.length === 0 ? (
        <div className="rounded-lg border bg-card py-10 text-center">
          <p className="text-sm text-muted-foreground">No data in the selected range.</p>
          <p className="mt-1 text-xs text-muted-foreground">
            Widen the range, or switch to “Show all rows” to see which metrics are simply not
            recorded yet.
          </p>
        </div>
      ) : (
        <div className="min-w-0 rounded-lg border bg-card">
          <div className="max-h-[70dvh] overflow-auto">
            <table className="w-max min-w-full border-separate border-spacing-0 text-xs">
              <caption className="sr-only">
                Daily report — {totalRows} metrics across {table.columns.length} days, {range.from} to{' '}
                {range.to}
              </caption>
              {/* Header rows are h-12 (h-16 while any column is awaiting an import) ⇒ section headers pin at top-12 (top-16) — change one and the other must follow (the KpiTableView top-7 lesson). */}
              <thead>
                <tr>
                  <th
                    scope="col"
                    className={cn('sticky left-0 top-0 z-30 min-w-[6rem] md:min-w-[16rem] border-b bg-card px-3 py-2 text-left align-top font-medium text-foreground', HEAD_CLASS[headKey])}
                  >
                    Metric
                  </th>
                  <th
                    scope="col"
                    className={cn('sticky top-0 z-20 border-b bg-card px-2 py-2 text-right align-top font-medium text-foreground', HEAD_CLASS[headKey])}
                  >
                    Total
                    <span className="block text-xs font-normal text-muted-foreground">
                      / avg
                    </span>
                  </th>
                  {columns.map((col, j) => {
                    const label = summaryColumnLabel(col.day, range.granularity)
                    // A week/month column drills into ITS OWN span at day
                    // granularity, not just its first day.
                    const span = bucketSpan(col.day, range.granularity)
                    return (
                      <th
                        key={col.day}
                        scope="col"
                        className={cn(
                          'sticky top-0 z-20 border-b px-2 py-2 text-right align-top font-medium',
                          HEAD_CLASS[headKey],
                          col.weekend ? 'bg-muted text-muted-foreground' : 'bg-card text-foreground',
                          phoneHidden(cellIndex[j]) && PHONE_HIDDEN,
                        )}
                      >
                        <Link
                          href={`${BASE}?range=custom&from=${span.from}&to=${span.to}`}
                          className={cn('block hover:underline', TAP_MD)}
                          title={
                            range.granularity === 'day'
                              ? `Show only ${col.day}`
                              : `Show this ${range.granularity} day by day`
                          }
                        >
                          {label.primary}
                          <span className="block text-xs font-normal text-muted-foreground">
                            {label.secondary}
                          </span>
                        </Link>
                        {col.awaiting && (
                          <InfoPopover
                            trigger={
                              <>
                                <Hourglass aria-hidden="true" className="h-2.5 w-2.5 shrink-0" />
                                {awaitingLabel(col.awaitingDays, col.totalDays)}
                              </>
                            }
                            label={`${awaitingLabel(col.awaitingDays, col.totalDays)} — what this means`}
                            contentLabel="Days awaiting a roster import"
                            text={AWAITING_TITLE}
                            triggerClassName="mt-0.5 flex w-full items-center justify-end gap-0.5 text-xs font-medium text-warning-fg"
                          />
                        )}
                      </th>
                    )
                  })}
                </tr>
              </thead>

              {table.sections.map((section) => (
                <tbody key={section.id}>
                  <tr>
                    <th
                      scope="colgroup"
                      colSpan={columns.length + 2}
                      className={cn('sticky left-0 z-20 border-b border-t bg-muted px-3 py-1.5 text-left text-xs font-semibold text-muted-foreground', SECTION_TOP_CLASS[headKey])}
                    >
                      <div className="max-w-[calc(100vw-4rem)] md:max-w-none">
                      {section.title}
                      {section.note && (
                        <span className="ml-2 font-normal">
                          {section.note}
                        </span>
                      )}
                      {section.id === BARRACKS_SECTION_ID && barracksFreshness && (
                        <span className="ml-2 font-normal">
                          {barracksFreshness.text}
                          {barracksFreshness.stale && (
                            <Link
                              href={`${MANUAL_BASE}?metric=${BARRACKS_METRIC_KEY}`}
                              className={cn('ml-2 inline-flex items-center font-medium text-warning-fg-strong underline underline-offset-2 hover:no-underline', TAP_MD)}
                            >
                              Enter in Manual Entry →
                            </Link>
                          )}
                        </span>
                      )}
                      </div>
                    </th>
                  </tr>
                  {section.rows.map((row) => (
                    <tr key={row.id} className="hover:bg-muted/60">
                      <th
                        scope="row"
                        className={cn(
                          'sticky left-0 z-10 border-b bg-card px-3 py-1 text-left font-normal',
                          row.indent > 0 ? 'pl-6 md:pl-8 text-muted-foreground' : 'text-foreground',
                          row.emphasis && 'font-semibold text-foreground',
                        )}
                      >
                        {/* Phone: the column is capped near 45% of the viewport, the label truncates (full name one tap away) and the hint moves into that tap. */}
                        <div className="max-w-[calc(45vw-2rem)] md:max-w-none">
                          <span className="flex flex-wrap items-center gap-x-1.5 gap-y-0 md:gap-y-1.5">
                            <span className="hidden md:inline">{row.label}</span>
                            <InfoPopover
                              align="start"
                              trigger={<span className="block truncate">{row.label}</span>}
                              label={`${row.label} — full name and details`}
                              contentLabel={`About ${row.label}`}
                              text={row.hint ? [row.label, row.hint] : row.label}
                              triggerClassName="min-w-0 flex-[1_1_4rem] text-left md:hidden"
                            />
                            {/* One caveat chip at every width (it wraps under the name on a phone, ahead of the pill on desktop). */}
                            <CoverageChip metricKeys={row.coverageKeys} className="order-2 md:order-1" />
                            <StatusPill status={row.status} {...pillParts(row)} />
                          </span>
                          {row.hint && (
                            <span className="mt-0.5 hidden max-w-[22rem] text-xs font-normal leading-tight text-muted-foreground md:block">
                              {row.hint}
                            </span>
                          )}
                          {view.showSources && (
                            <RowSourceNote text={row.sourceText} href={row.sourceHref} hrefLabel={row.sourceHrefLabel} />
                          )}
                        </div>
                      </th>
                      <TotalCell row={row} runs={allRuns} onTap={onCellTap} />
                      {cellIndex.map((idx) => {
                        const col = table.columns[idx]
                        const cell = row.cells[idx] ?? { value: null, source: '' }
                        const encodeHref =
                          row.encodeMetricKey && encodeDay !== null && col.day === encodeDay && cell.value === null
                            ? `${MANUAL_BASE}?day=${encodeDay}&metric=${row.encodeMetricKey}`
                            : null
                        const encodeLabel = encodeHref
                          ? `Encode ${row.label} for ${col.day} in Manual Entry`
                          : undefined
                        return (
                          <Cell
                            key={col.day}
                            cell={cell}
                            emphasis={row.emphasis}
                            awaiting={col.awaiting}
                            runs={columnRuns[idx] ?? []}
                            context={`${row.label}, ${summaryColumnLabel(col.day, range.granularity).primary}`}
                            encodeHref={encodeHref}
                            encodeLabel={encodeLabel}
                            onTap={onCellTap}
                            phoneHidden={phoneHidden(idx)}
                          />
                        )
                      })}
                    </tr>
                  ))}
                </tbody>
              ))}
            </table>
          </div>
        </div>
      )}

      <Popover open={cellInfo !== null} onOpenChange={(open) => { if (!open) setCellInfo(null) }}>
        <PopoverAnchor virtualRef={cellAnchor} />
        <PopoverContent align="center" aria-label={cellInfo?.context} className="w-72 space-y-1.5 p-3 text-xs">
          {cellInfo && (
            <>
              <p className="font-medium text-foreground">{cellInfo.context}</p>
              {cellInfo.lines.map((line) => (
                <p key={line} className="leading-relaxed text-foreground">
                  {line}
                </p>
              ))}
            </>
          )}
        </PopoverContent>
      </Popover>

      {table.hiddenRowCount > 0 && (
        <p className="text-xs text-muted-foreground">
          {table.hiddenRowCount} metric{table.hiddenRowCount === 1 ? '' : 's'} hidden — no data
          recorded in this range. Switch to “Show all rows” to see them.
        </p>
      )}

      {table.filteredRowCount > 0 && view.category && (
        <p className="text-xs text-muted-foreground">
          {table.filteredRowCount} row{table.filteredRowCount === 1 ? '' : 's'} hidden by the “
          {SUMMARY_STATUS_META[view.category].label}” filter — click the highlighted chip again to show
          all.
        </p>
      )}
    </div>
  )
}
