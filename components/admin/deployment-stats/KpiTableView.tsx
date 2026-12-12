'use client'
// components/admin/deployment-stats/KpiTableView.tsx
//
// The Departmental KPIs tab's one and only view: the DEPARTMENTAL KPI'S sheet
// as a table — metrics down, months across grouped by year, department
// sections, no charts. Renders a table the server already built
// (lib/deployment-stats/kpi-table.ts); nothing here computes a number.
//
// Since the monthly auto-fill (2026-08-24) the grid carries three kinds of
// month cell — sheet-encoded, app-filled (blank months only; sheet always
// wins), and the current month's provisional month-to-date preview — plus an
// app-vs-sheet comparison lens (`lens` URL flag) that shows the app's number
// under the sheet's wherever both exist, tinting disagreements >10% amber and
// linking each such cell to the statistics tab filtered to that month.
//
// Weekly-import estimates (design 2026-10-30): a value an estimate touches reads
// ≈ (rounded half-up to the row's precision — formatKpiValue), and a month that
// still has a day awaiting a roster import renders its app-filled cells italic
// with a screen-reader note ("provisional"). Both marks arrive on the cells from
// the server; nothing here reads the clock. A one-line footnote under the table
// explains whichever marks are visible.
//
// Explanations are tap-reachable (design 2026-11-04, A3): every mark that used to explain
// itself only through a hover `title` — ≈ / provisional / month-to-date / app-filled cells,
// the app-era aggregate, the MTD header, the auto-fill and hand-encoding chips, the readiness
// labels — opens an InfoPopover with the same text on a tap, Enter/Space or hover. A plain
// hand-encoded value, a sum/average or an empty cell stays a plain number (the legend above
// the table says what they are). Where a cell is also the link to its month on the
// statistics page, the explanation is a separate ⓘ button beside the link, never a trigger
// nested in it. Each row shows the first line of its description and keeps the rest behind a
// per-row "Details" disclosure (U15).
//
// Layout borrows the two SummaryTableView lessons:
//   1. The label column is `sticky left-0` — no scrolling ancestor may open a
//      new stacking/scroll context or it detaches mid-scroll.
//   2. The scroller lives inside a `min-w-0` parent, or the wide table's
//      min-content width propagates into the page grid and the whole page
//      scrolls sideways on a phone.
// Plus one of its own: the header is TWO sticky rows (years over months), so
// the month row pins at the year row's fixed height (h-7 ⇒ top-7) — change
// one and the other must follow.

import { Fragment, useId, useState } from 'react'
import Link from 'next/link'
import { ChevronDown, Download } from 'lucide-react'
import { useUrlParams } from '@/lib/use-url-params'
import { downloadCSV, type ColumnDef } from '@/lib/dashboard/csv-export'
import {
  formatKpiValue,
  kpiColumnLabel,
  kpiCsvColumns,
  kpiCsvRows,
  kpiFirstLine,
  type KpiBuiltRow,
  type KpiCell,
  type KpiColumn,
  type KpiTable,
} from '@/lib/deployment-stats/kpi-table'
import { APP_DATA_META, type KpiAppData } from '@/lib/deployment-stats/kpi-rows'
import { SegmentedControl } from './SegmentedControl'
import { SourceStatusChip, type ChipTone } from '@/components/dashboard/SourceStatusChip'
import { SourceScoreboard } from './SourceScoreboard'
import { RowSourceLink, RowSourceNote } from './RowSourceNote'
import { CoverageChip } from './CoverageChip'
import { InfoIconPopover, InfoPopover } from './InfoPopover'
import { Button } from '@/components/ui/button'
import { StatusChip } from '@/components/ui/status-chip'
import { cn } from '@/lib/utils'
import { TAP_MD } from '@/lib/ui/tap-target'

export type KpiViewOpts = {
  showSources: boolean
  lens: boolean
  catFilter: KpiAppData | null
}

type Props = {
  table: KpiTable
  exportedAt: string
  view: KpiViewOpts
}

/** Per-row automation-readiness chip, colored by how close the row is to
 *  being filled by the app (the owner's end state — no sheet encoding). */
const APP_DATA_TONE: Record<KpiAppData, ChipTone> = {
  auto: 'emerald',
  manual_entry: 'indigo',
  records_only: 'amber',
  none: 'gray',
}

function AppDataChip({ appData }: { appData: KpiAppData }) {
  const meta = APP_DATA_META[appData]
  return (
    <InfoPopover
      align="start"
      trigger={<SourceStatusChip label={meta.label} tone={APP_DATA_TONE[appData]} />}
      label={`${meta.label} — what this label means`}
      contentLabel="What this app-readiness label means"
      text={meta.desc}
      triggerClassName="inline-flex items-center"
    />
  )
}

/** The sentence shown for a provisional cell — also its screen-reader note. */
const AWAITING_NOTE = 'provisional — waiting for the next roster import'

/** What an ≈ cell adds to its explanation (also its title). */
const ESTIMATED_NOTE =
  '≈ Estimated: the roster import gave no dates for some changes, so they are spread evenly over the days since the last import.'

const MTD_HEADER_NOTE = 'The month in progress. Values the app fills in here are previews of the month so far.'
const APP_ERA_NOTE = "The app's own figure for the completed months it filled in this year. The old sheet counted this row in a different unit, so the two are shown separately and never blended."

/** Cell text for "no value" (matches the Daily Report's empty cell). */
const NO_VALUE_CLASS = 'text-muted-foreground/50'

/** 'YYYY-MM' -> 'August 2026' / 'August'. Date-only render anchored at noon
 *  UTC — same calendar day in any zone, no timezone dependence. */
function monthLabel(month: string, withYear = false): string {
  const d = new Date(`${month}-15T12:00:00Z`)
  return d.toLocaleString('en-PH', withYear ? { month: 'long', year: 'numeric', timeZone: 'UTC' } : { month: 'long', timeZone: 'UTC' })
}

/** Last calendar day of a 'YYYY-MM' month, as 'YYYY-MM-DD'. */
function monthLastDay(month: string): string {
  const year = Number(month.slice(0, 4))
  const m = Number(month.slice(5, 7))
  const last = new Date(Date.UTC(year, m, 0)).getUTCDate()
  return `${month}-${String(last).padStart(2, '0')}`
}

const STATS_PREFIX = '/dashboard/admin/deployment/statistics'

/** The investigate deep link for one row × month: the row's statistics tab
 *  filtered to exactly that month. Rows deep-linking outside the statistics
 *  page (IDOF ledger, Manhour) get no month filter — their pages don't take
 *  these params. */
function investigateHref(row: KpiBuiltRow, month: string): string | null {
  if (!row.appHref) return null
  if (!row.appHref.startsWith(STATS_PREFIX)) return null
  return `${row.appHref}?range=custom&from=${month}-01&to=${monthLastDay(month)}`
}

/** The row's "where this number comes from": the first line, with the rest (full text and the fill note) behind a
 *  "Details" disclosure so a row stays one or two lines (U15). The link to the row's page in the app stays beside the
 *  first line, collapsed or not (a sibling-page shortcut is one tap). The button keeps its place in the tree across
 *  the toggle, so keyboard focus stays on it. A short, fill-less row has nothing to hide, so no button. */
function RowDescription({ row }: { row: KpiBuiltRow }) {
  const [open, setOpen] = useState(false)
  const panelId = useId()
  const { first, more } = kpiFirstLine(row.source)
  const link = row.appHref && row.appLabel ? { href: row.appHref, label: row.appLabel } : null
  if (!more && row.fillNote === undefined) {
    return <RowSourceNote text={row.source} amber={row.undocumented} href={link?.href} hrefLabel={link?.label} />
  }
  return (
    <span className="mt-0.5 block max-w-[10rem] md:max-w-[16rem] whitespace-normal">
      {open ? (
        <span id={panelId} className="block">
          <RowSourceNote
            text={row.source}
            amber={row.undocumented}
            note={row.fillNote}
          />
        </span>
      ) : (
        <span className={`text-xs font-normal not-italic leading-tight ${row.undocumented ? 'text-warning-fg' : 'text-muted-foreground'}`}>
          {first}
        </span>
      )}{' '}
      {link && (
        <>
          <RowSourceLink href={link.href} label={link.label} />{' '}
        </>
      )}
      <button
        type="button"
        aria-expanded={open}
        aria-controls={open ? panelId : undefined}
        aria-label={`Details for ${row.label}`}
        onClick={() => setOpen((o) => !o)}
        className={cn(
          'inline-flex items-center gap-0.5 rounded-sm px-1 text-xs font-medium text-link hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
          TAP_MD,
        )}
      >
        Details
        <ChevronDown className={cn('h-3 w-3 transition-transform', open && 'rotate-180')} aria-hidden="true" />
      </button>
    </span>
  )
}

/** The lens flags disagreement when app and sheet differ by >10% of the
 *  sheet's magnitude (floor 1 so tiny counts don't flag on ±0.1). */
function bigDrift(sheetVal: number, appVal: number): boolean {
  return Math.abs(appVal - sheetVal) / Math.max(Math.abs(sheetVal), 1) > 0.1
}

function Cell({
  cell,
  row,
  col,
  lens,
  isTotal,
  yearStart,
}: {
  cell: KpiCell
  row: KpiBuiltRow
  col: KpiColumn
  lens: boolean
  isTotal: boolean
  yearStart: boolean
}) {
  const appFilled = cell.source === 'app' || cell.source === 'derived'
  const showLens = lens && cell.appValue !== undefined && cell.value !== null
  const drift = showLens && bigDrift(cell.value!, cell.appValue!)

  const estimated = cell.value !== null && cell.estimated === true
  const awaiting = cell.value !== null && cell.awaiting === true

  const tint =
    cell.value === null
      ? NO_VALUE_CLASS
      : cell.provisional
        ? 'italic text-link'
        : appFilled
          ? 'text-info-fg'
          : 'text-foreground'
  // A month awaiting an import is italic too (the month-to-date preview already is).
  const italic = awaiting && !cell.provisional ? 'italic' : ''
  const bg = cell.provisional ? 'bg-info-bg/40' : appFilled ? 'bg-info-bg/70' : ''

  const baseTitle =
    cell.value === null
      ? 'No value: nothing was typed into the sheet, and the app does not fill this month'
      : cell.provisional
        ? 'Month so far: a preview that is filled in for good when the month ends'
        : cell.sheetPrinted
          ? "The sheet's own printed year total; this row has no monthly cells to add up"
          : isTotal
            ? cell.appEraValue !== undefined
              ? 'The old sheet total and the app total are shown separately, because this row is counted differently since the app took over'
              : row.agg === 'avg'
                ? 'Average of the months filled in'
                : 'Sum of the months filled in'
            : appFilled
              ? row.fillNote ?? 'Filled by the app'
              : showLens
                ? `Typed into the KPI sheet by hand; the app worked out ${formatKpiValue(cell.appValue!, row, cell.appEstimated === true)}${drift ? ', which is more than 10% apart and worth a look' : ''}`
                : 'Typed into the KPI sheet by hand'
  // One sentence per mark: the popover shows them as paragraphs, the (redundant) title joins them.
  const sentences = [baseTitle, estimated && ESTIMATED_NOTE, awaiting && `Italic: ${AWAITING_NOTE}.`].filter(
    (t): t is string => typeof t === 'string',
  )
  const title = sentences.join(' ')

  const href = col.kind === 'month' && showLens ? investigateHref(row, col.key) : null

  // A cell whose meaning is more than "a number the sheet encoded / a sum of them" explains itself on a tap.
  // Plain hand-encoded values, plain sums/averages and empty cells are covered by the legend above the table.
  const explained =
    cell.value !== null &&
    (estimated ||
      awaiting ||
      cell.provisional === true ||
      appFilled ||
      cell.sheetPrinted === true ||
      showLens ||
      (isTotal && cell.appEraValue !== undefined))
  const valueText = formatKpiValue(cell.value, row, estimated)
  const colName = col.kind === 'month' ? monthLabel(col.key, true) : `${col.year} ${row.agg === 'avg' ? 'average' : 'total'}`
  const kinds = [
    estimated && 'estimated',
    cell.provisional ? 'month-to-date preview' : awaiting && 'provisional',
    appFilled && !cell.provisional && 'filled by the app',
  ].filter((k): k is string => typeof k === 'string')
  const figure = `${valueText}, ${row.label}, ${colName}${kinds.length > 0 ? ` (${kinds.join(', ')})` : ''}`
  const explainText = href
    ? [...sentences, `Click the value to open this month on ${row.appLabel ?? 'the statistics page'}.`]
    : sentences

  const valueSpan = (
    <span className={estimated ? 'underline decoration-dotted underline-offset-2' : undefined}>{valueText}</span>
  )

  const body = (
    <>
      <span className={`block ${italic}`}>
        {explained && !href ? (
          <InfoPopover
            trigger={valueSpan}
            label={`${figure} — show how this figure is made up`}
            contentLabel="How this figure is made up"
            text={explainText}
            triggerClassName="inline-flex items-center justify-end rounded-sm px-1 -mx-1 hover:bg-black/5"
          />
        ) : (
          valueSpan
        )}
        {cell.sheetPrinted && <span className="text-muted-foreground">*</span>}
        {awaiting && <span className="sr-only"> ({AWAITING_NOTE})</span>}
      </span>
      {isTotal && cell.appEraValue !== undefined && (
        <span
          className={`block text-xs font-normal leading-tight text-info-fg ${
            cell.appEraAwaiting ? 'italic' : 'not-italic'
          }`}
        >
          <InfoPopover
            trigger={`app ${formatKpiValue(cell.appEraValue, row, cell.appEraEstimated === true)}`}
            label={`App-era aggregate: app ${formatKpiValue(cell.appEraValue, row, cell.appEraEstimated === true)}, ${row.label}, ${colName} — what this means`}
            contentLabel="About the app-era aggregate"
            text={APP_ERA_NOTE}
            triggerClassName="inline-flex items-center justify-end rounded-sm px-1 -mx-1 hover:bg-black/5"
          />
          {cell.appEraAwaiting && <span className="sr-only"> ({AWAITING_NOTE})</span>}
        </span>
      )}
      {showLens && (
        <span
          className={`block rounded text-xs font-normal not-italic leading-tight ${
            drift ? 'bg-warning-bg px-0.5 text-warning-fg' : 'text-info-fg'
          }`}
        >
          app {formatKpiValue(cell.appValue!, row, cell.appEstimated === true)}
        </span>
      )}
    </>
  )

  return (
    <td
      className={`whitespace-nowrap px-2 py-1 text-right tabular-nums ${tint} ${italic} ${bg} ${
        row.emphasis ? 'font-semibold' : ''
      } ${isTotal ? 'border-r border-border bg-muted/80' : ''} ${
        yearStart ? 'border-l border-border' : ''
      }`}
      title={title}
    >
      {href ? (
        // The link stays one tap to the month; the explanation is its own ⓘ beside it (never a trigger inside the link).
        <div className="flex items-center justify-end gap-0.5">
          <Link href={href} className={`block hover:underline ${TAP_MD}`} title={`${title}. Click to open this month on ${row.appLabel ?? 'the statistics page'}.`}>
            {body}
          </Link>
          <InfoIconPopover
            label={`About this figure: ${figure}`}
            contentLabel="How this figure is made up"
            text={explainText}
          />
        </div>
      ) : (
        body
      )}
    </td>
  )
}

export function KpiTableView({ table, exportedAt, view }: Props) {
  const { writeParams } = useUrlParams()

  const setSources = (on: boolean) => {
    writeParams((sp) => {
      // Default-on flag: drop the param at the default so the query string
      // the tab bar carries stays clean.
      if (on) sp.delete('src')
      else sp.set('src', '0')
    })
  }

  const setLens = (on: boolean) => {
    writeParams((sp) => {
      // Default-off flag — same clean-URL rule, mirrored.
      if (on) sp.set('lens', '1')
      else sp.delete('lens')
    })
  }

  const setCat = (key: string) => {
    writeParams((sp) => {
      if (view.catFilter === key) sp.delete('cat')
      else sp.set('cat', key)
    })
  }

  const handleCsv = () => {
    const exportTable = view.catFilter
      ? {
          ...table,
          sections: table.sections
            .map((s) => ({ ...s, rows: s.rows.filter((r) => r.appData === view.catFilter) }))
            .filter((s) => s.rows.length > 0),
        }
      : table
    const rows = kpiCsvRows(exportTable, { lens: view.lens })
    const cols: ColumnDef<Record<string, string | number | null>>[] = kpiCsvColumns(exportTable, {
      lens: view.lens,
    }).map((c) => ({ label: c.label, field: c.key }))
    downloadCSV(
      `departmental-kpis-${exportedAt}${view.lens ? '-lens' : ''}${view.catFilter ? `-${view.catFilter}` : ''}`,
      rows,
      cols,
    )
  }

  const totalRows = table.sections.reduce((n, s) => n + s.rows.length, 0)
  const years: number[] = []
  for (const col of table.columns) if (col.kind === 'month' && !years.includes(col.year)) years.push(col.year)

  // The automation scoreboard: how many rows the app can already feed vs the
  // remaining gap — the end state is every row app-filled, sheet retired.
  const appDataCounts = new Map<KpiAppData, number>()
  const allRows = table.sections.flatMap((s) => s.rows)
  for (const row of allRows) appDataCounts.set(row.appData, (appDataCounts.get(row.appData) ?? 0) + 1)

  // Auto-fill progress: rows live (something landed), rows armed but waiting
  // for their first full month, and the cumulative ramp by start month.
  const fillingRows = allRows.filter((r) => r.fillNote !== undefined)
  const liveRows = fillingRows.filter((r) => r.filledThrough || r.fillFrom === null)
  const ramp = new Map<string, number>()
  for (const row of fillingRows) {
    const start = row.fillFrom ?? '2026-05'
    ramp.set(start, (ramp.get(start) ?? 0) + 1)
  }
  const rampMonths = [...ramp.keys()].sort()
  let rampRunning = 0
  const rampText = rampMonths
    .map((m) => {
      rampRunning += ramp.get(m)!
      return `${rampRunning} by ${monthLabel(m)}`
    })
    .join(' → ')

  // Which weekly-import marks are visible right now (the category filter hides rows).
  const visibleCells = table.sections
    .flatMap((sec) => sec.rows)
    .filter((r) => !view.catFilter || r.appData === view.catFilter)
    .flatMap((r) => r.cells)
  const anyEstimated = visibleCells.some(
    (c) => c.value !== null && (c.estimated || c.appEstimated || c.appEraEstimated),
  )
  const anyAwaiting = visibleCells.some((c) => c.value !== null && (c.awaiting || c.appEraAwaiting))

  const nudgeCount = allRows.filter((r) => r.wastedEffort).length
  const catCount = view.catFilter ? allRows.filter((r) => r.appData === view.catFilter).length : 0

  return (
    <div className="min-w-0 space-y-3">
      <div className="flex flex-wrap items-center gap-2">
        <SegmentedControl
          label="Data sources"
          options={[
            { value: 'show', label: 'Show data sources' },
            { value: 'hide', label: 'Hide' },
          ]}
          value={view.showSources ? 'show' : 'hide'}
          onChange={(v) => setSources(v === 'show')}
        />
        {table.fill && (
          <SegmentedControl
            label="Comparison lens"
            options={[
              { value: 'off', label: 'Lens off' },
              { value: 'on', label: 'Compare app vs sheet' },
            ]}
            value={view.lens ? 'on' : 'off'}
            onChange={(v) => setLens(v === 'on')}
          />
        )}
        <Button type="button" variant="outline" size="sm" onClick={handleCsv} className={cn('text-xs', TAP_MD)}>
          <Download className="h-3.5 w-3.5" aria-hidden="true" />
          Export CSV{view.lens ? ' (with app values)' : ''}
        </Button>
      </div>

      <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-muted-foreground">
        <span>
          Numbers typed into the sheet are the departments&apos; own figures (sheet exported {exportedAt})
          and always win. <span className="rounded bg-info-bg px-1 text-info-fg">Blue cells</span> are
          filled in by the app where the sheet is blank.
        </span>
        <span>
          <span className={NO_VALUE_CLASS}>—</span> no value
        </span>
        <span>
          <span className="italic text-link">italic</span> month so far (provisional)
        </span>
        <span>Total and average cover full months only</span>
        <span>Tap a blue, italic or dotted-underlined number (or a label chip) to see how it was made</span>
        <span>
          123<span className="text-muted-foreground">*</span> the sheet&apos;s own printed year total
        </span>
        {view.lens && (
          <span>
            <span className="rounded bg-warning-bg px-1 text-warning-fg">amber</span> the app and the
            sheet are more than 10% apart — click the cell to look at that month
          </span>
        )}
      </div>

      {table.fill && (
        <div className="flex flex-wrap items-center gap-x-4 gap-y-1 rounded-md border bg-info-bg px-3 py-1.5 text-xs text-info-fg">
          <span>
            Months fill when they end — {monthLabel(table.fill.mtdMonth)} fills for good on 1{' '}
            {monthLabel(nextMonthKey(table.fill.mtdMonth))}; filled through{' '}
            {monthLabel(table.fill.lastElapsedMonth, true)}.
          </span>
          <span>
            Filled automatically: {liveRows.length} of {fillingRows.length} rows so far ({rampText}).
          </span>
          {nudgeCount > 0 && (
            <span className="text-warning-fg">
              {nudgeCount} row{nudgeCount === 1 ? ' is' : 's are'} still typed in by hand where the app
              already fills {nudgeCount === 1 ? 'it' : 'them'} in, so you can stop typing {nudgeCount === 1 ? 'it' : 'those'}.
            </span>
          )}
        </div>
      )}

      <SourceScoreboard
        intro="Which rows the app could fill automatically:"
        items={(Object.keys(APP_DATA_META) as KpiAppData[]).map((level) => ({
          key: level,
          label: APP_DATA_META[level].label,
          desc: APP_DATA_META[level].desc,
          tone: APP_DATA_TONE[level],
          count: appDataCounts.get(level) ?? 0,
        }))}
        active={view.catFilter}
        onToggle={setCat}
        explainLabel="What the app-readiness labels mean"
        explainContentLabel="App-readiness labels"
      />

      <div className="min-w-0 rounded-lg border bg-card">
        {/* relative: the cells' sr-only notes are position:absolute — without a positioned ancestor here
            they are placed against the page and the far-right months widen the whole page. */}
        <div className="relative max-h-[75dvh] overflow-auto">
          <table className="w-max min-w-full border-separate border-spacing-0 text-xs">
            <caption className="sr-only">
              Departmental KPIs — {totalRows} metrics across {years.join(', ')}
            </caption>
            <thead>
              <tr>
                <th
                  scope="col"
                  aria-label="Metric"
                  className="sticky left-0 top-0 z-30 h-7 min-w-[11rem] md:min-w-[18rem] bg-card px-3 text-left font-medium text-foreground"
                />
                {years.map((year) => (
                  <th
                    key={year}
                    scope="colgroup"
                    colSpan={13}
                    className="sticky top-0 z-20 h-7 border-b border-l border-border bg-muted px-2 text-left text-xs font-semibold text-muted-foreground"
                  >
                    {year}
                  </th>
                ))}
              </tr>
              <tr>
                <th
                  scope="col"
                  className="sticky left-0 top-7 z-30 border-b bg-card px-3 py-1.5 text-left font-medium text-foreground"
                >
                  Metric
                </th>
                {table.columns.map((col) => {
                  const label = kpiColumnLabel(col)
                  const isTotal = col.kind === 'total'
                  const yearStart = col.kind === 'month' && col.month === 1
                  const isMtd = table.fill && col.key === table.fill.mtdMonth
                  return (
                    <th
                      key={col.key}
                      scope="col"
                      className={`sticky top-7 z-20 border-b px-2 py-1.5 text-right font-medium text-foreground ${
                        isTotal ? 'border-r border-border bg-muted' : 'bg-card'
                      } ${yearStart ? 'border-l border-border' : ''}`}
                    >
                      {label.primary}
                      <span className="block text-xs font-normal text-muted-foreground">
                        {isMtd ? (
                          <InfoPopover
                            trigger={`${label.secondary} · MTD`}
                            label={`${label.primary} ${label.secondary}, month to date — what this column shows`}
                            contentLabel="About the month-to-date column"
                            text={MTD_HEADER_NOTE}
                            triggerClassName="inline-flex items-center justify-end underline decoration-dotted underline-offset-2"
                          />
                        ) : (
                          label.secondary
                        )}
                      </span>
                    </th>
                  )
                })}
              </tr>
            </thead>

            {table.sections.map((section) => {
              const visibleRows = view.catFilter
                ? section.rows.filter((r) => r.appData === view.catFilter)
                : section.rows
              if (visibleRows.length === 0) return null
              return (
              <tbody key={section.dept}>
                <tr>
                  <th
                    scope="colgroup"
                    colSpan={table.columns.length + 1}
                    className="sticky left-0 z-10 border-b border-t bg-muted px-3 py-1.5 text-left text-xs font-semibold text-foreground"
                  >
                    {section.dept}
                    {section.note && (
                      <span className="ml-2 font-normal text-muted-foreground">
                        {section.note}
                      </span>
                    )}
                  </th>
                </tr>
                {visibleRows.map((row) => (
                  <Fragment key={row.key}>
                    {row.groupLabel && (
                      <tr>
                        <th
                          scope="rowgroup"
                          colSpan={table.columns.length + 1}
                          className="sticky left-0 z-10 border-b bg-card px-3 pt-2 pb-1 text-left text-xs font-semibold text-foreground"
                        >
                          {row.groupLabel}
                        </th>
                      </tr>
                    )}
                    <tr className="hover:bg-muted/60">
                      <th
                        scope="row"
                        className={`sticky left-0 z-10 max-w-[18rem] border-b bg-card px-3 py-1 text-left align-top font-normal ${
                          row.indent > 0 ? 'pl-7' : ''
                        } ${row.unlabeled ? 'italic text-muted-foreground' : row.emphasis ? 'font-semibold text-foreground' : 'text-foreground'}`}
                      >
                        <span className="flex flex-wrap items-center gap-1.5">
                          <span>{row.label}</span>
                          <AppDataChip appData={row.appData} />
                          <CoverageChip metricKeys={row.coverageKeys} />
                          {row.fillNote !== undefined &&
                            (row.filledThrough ? (
                              <InfoPopover
                                align="start"
                                trigger={<StatusChip tone="info" className="whitespace-nowrap">Auto-filling</StatusChip>}
                                label="Auto-filling — show how this row fills"
                                contentLabel="How this row auto-fills"
                                text={`${row.fillNote} Filled through ${monthLabel(row.filledThrough, true)}.`}
                                triggerClassName="inline-flex items-center"
                              />
                            ) : (
                              <InfoPopover
                                align="start"
                                trigger={<StatusChip tone="neutral" className="whitespace-nowrap">Auto-fill armed</StatusChip>}
                                label="Auto-fill armed — show how this row fills"
                                contentLabel="How this row auto-fills"
                                text={`${row.fillNote} No month has filled yet — the first eligible month lands when it ends.`}
                                triggerClassName="inline-flex items-center"
                              />
                            ))}
                          {row.wastedEffort && (
                            <InfoPopover
                              align="start"
                              trigger={<StatusChip tone="warning" icon="attention" className="whitespace-nowrap">still hand-encoded</StatusChip>}
                              label="Still hand-encoded — what this means"
                              contentLabel="About the hand-encoding nudge"
                              text="The sheet still has months typed in by hand that the app can already fill. This row no longer needs typing in: the app takes over from the first blank month."
                              triggerClassName="inline-flex items-center"
                            />
                          )}
                        </span>
                        {row.remarks && (
                          <span className="mt-0.5 block text-xs font-normal not-italic leading-tight text-warning-fg">
                            Sheet remark: {row.remarks}
                          </span>
                        )}
                        {view.showSources && <RowDescription row={row} />}
                      </th>
                      {table.columns.map((col, i) => (
                        <Cell
                          key={col.key}
                          cell={row.cells[i] ?? { value: null }}
                          row={row}
                          col={col}
                          lens={view.lens}
                          isTotal={col.kind === 'total'}
                          yearStart={col.kind === 'month' && col.month === 1}
                        />
                      ))}
                    </tr>
                  </Fragment>
                ))}
              </tbody>
              )
            })}
          </table>
        </div>
      </div>

      {(anyEstimated || anyAwaiting) && (
        <p className="text-xs text-muted-foreground">
          {[
            anyEstimated && '≈ estimate (the roster import gave no dates for some changes)',
            anyAwaiting && 'italic = provisional (still waiting for the next roster import)',
          ]
            .filter(Boolean)
            .join(' · ')}
        </p>
      )}

      {view.catFilter && (
        <p className="text-xs text-muted-foreground" aria-live="polite">
          Showing only {catCount} “{APP_DATA_META[view.catFilter].label}” row
          {catCount === 1 ? '' : 's'} of {totalRows} — click the highlighted chip again to show
          all.
        </p>
      )}
    </div>
  )
}

function nextMonthKey(month: string): string {
  const year = Number(month.slice(0, 4))
  const m = Number(month.slice(5, 7))
  return m === 12 ? `${year + 1}-01` : `${year}-${String(m + 1).padStart(2, '0')}`
}
