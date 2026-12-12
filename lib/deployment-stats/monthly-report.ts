// lib/deployment-stats/monthly-report.ts
//
// The model behind the monthly PDF (and the digest's month look-ups): one report month, its coverage statement,
// the chart series, the Daily Report grid and the Departmental KPI slice, assembled from the same builders the
// statistics tabs use so the paper and the screen cannot disagree. Pure and client-safe: nothing here reads the
// clock (callers pass `today` / `nowIso`), nothing here touches supabase.
//
// Absent ≠ zero: an awaiting day is a gap (null) in every import-fed series, never 0; a KPI cell with no value
// prints "—". The previous period is the previous CALENDAR month, paired by day offset (P9).
import { addDaysPHT, addMonthsPHT, eachDayPHT, monthBoundsPHT } from '@/lib/datetime/pht'
import { formatPhtDateTime } from '@/lib/datetime/pht-datetime'
import { awaitingDaySet, buildEraSeries, mergeVal } from './chart-data'
import { coverageFor, defaultAggregateFor } from './coverage'
import { coveredPrefixThrough } from './covered'
import { buildStatHeadlines, type StatHeadlines } from './headlines'
import { formatDayMonth, importRunsForSpan } from './import-explain'
import {
  aggregateYearThrough, formatKpiValue, type KpiBuiltRow, type KpiCell, type KpiTable,
} from './kpi-table'
import { buildSummaryTable, type SummaryTable } from './summary-table'
import { EXIT_METRICS } from './thresholds'
import type { ImportStateRow, StatRow } from './types'

/** The KPI sheet's first year; earlier months are refused. */
export const REPORT_FIRST_MONTH = '2026-01'

const MONTH_NAMES = [
  'January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December',
]

export type ReportMonth = {
  month: string
  from: string
  to: string
  prevFrom: string
  prevTo: string
  monthToDate: boolean
  /** "October 2026" or "November 2026 (to 10 Nov)". */
  label: string
}

const monthName = (month: string): string => `${MONTH_NAMES[Number(month.slice(5, 7)) - 1]} ${month.slice(0, 4)}`
const monthOfDay = (day: string): string => day.slice(0, 7)

/**
 * The report month for a `?month=YYYY-MM` param. No param = the last complete month. The current month is allowed
 * (month to date, ending yesterday) unless today is its 1st, when no day of it has ended; a future month, a month
 * before `REPORT_FIRST_MONTH` and any malformed value are refused.
 */
export function resolveReportMonth(
  param: string | null | undefined,
  today: string,
): ReportMonth | { error: 'invalid_month' } {
  const currentMonth = monthOfDay(today)
  const month = param == null ? monthOfDay(addMonthsPHT(`${currentMonth}-01`, -1)) : param
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) return { error: 'invalid_month' }
  if (month < REPORT_FIRST_MONTH || month > currentMonth) return { error: 'invalid_month' }

  const from = `${month}-01`
  const monthToDate = month === currentMonth
  const to = monthToDate ? addDaysPHT(today, -1) : addDaysPHT(monthBoundsPHT(month).to, -1)
  if (to < from) return { error: 'invalid_month' } // the 1st of the current month: nothing has ended yet

  const prevTo = addDaysPHT(from, -1)
  const prevFrom = `${monthOfDay(prevTo)}-01`
  return {
    month, from, to, prevFrom, prevTo, monthToDate,
    label: monthToDate ? `${monthName(month)} (to ${formatDayMonth(to)})` : monthName(month),
  }
}

/** The months a viewer may pick, newest first; the current month reads "(so far)". */
export function reportMonthOptions(today: string, count = 12): Array<{ value: string; label: string }> {
  const out: Array<{ value: string; label: string }> = []
  let month = monthOfDay(today)
  while (out.length < count && month >= REPORT_FIRST_MONTH) {
    const resolved = resolveReportMonth(month, today)
    if (!('error' in resolved)) {
      out.push({ value: month, label: resolved.monthToDate ? `${monthName(month)} (so far)` : monthName(month) })
    }
    month = monthOfDay(addMonthsPHT(`${month}-01`, -1))
  }
  return out
}

export type CoverageLine = {
  provisional: boolean
  /** The last day of the contiguous covered run from the span's first day; null when that day awaits. */
  coveredThrough: string | null
  awaitingDays: number
  /** "sheet of 5 Nov, imported 6 Nov"; null when no import is on record for the span. */
  sheetLabel: string | null
  text: string
}

/** One honest sentence on how far the roster import covers a report span. */
export function coverageLine(m: Pick<ReportMonth, 'from' | 'to'>, importState: ImportStateRow[]): CoverageLine {
  const awaiting = awaitingDaySet(importState)
  const days = eachDayPHT(m.from, m.to)
  const awaitingDays = days.filter((d) => awaiting.has(d)).length
  const coveredThrough = coveredPrefixThrough(m.from, m.to, awaiting)

  const latest = importRunsForSpan(importState, m).at(-1)
  const windowEnd = latest ? latest.windowEnd ?? latest.runDay : null
  const sheetLabel = latest && windowEnd
    ? `sheet of ${formatDayMonth(windowEnd)}${latest.runDay !== windowEnd ? `, imported ${formatDayMonth(latest.runDay)}` : ''}`
    : null
  const cite = sheetLabel ? ` (${sheetLabel})` : ''

  if (awaitingDays === 0) {
    return { provisional: false, coveredThrough, awaitingDays, sheetLabel, text: `Final: every day covered${cite}` }
  }
  const tail = `${awaitingDays} day${awaitingDays === 1 ? '' : 's'} awaiting the next roster import`
  const head = coveredThrough ? `Provisional: covered through ${formatDayMonth(coveredThrough)}${cite}` : 'Provisional: no day covered yet'
  return { provisional: true, coveredThrough, awaitingDays, sheetLabel, text: `${head} · ${tail}` }
}

export type PdfSeries = { label: string; color: string; values: Array<number | null> }

export type MonthlyCharts = {
  days: string[]
  awaiting: boolean[]
  /** Stacked, one per EXIT_METRICS route; awaiting days null. */
  exits: PdfSeries[]
  /** movement_in, movement_out; awaiting days null. */
  movements: PdfSeries[]
  /** active_workforce, idof_deployed, idof_authorized: stock lines, never gapped for awaiting. */
  workforce: PdfSeries[]
}

const EXIT_COLORS = ['#b45309', '#7c3aed', '#be123c']
const MOVEMENT_SERIES = [
  { metricKey: 'movement_in', dim: 'total', label: 'Movements in', color: '#15803d' },
  { metricKey: 'movement_out', dim: 'total', label: 'Movements out', color: '#c2410c' },
]
const WORKFORCE_SERIES = [
  { metricKey: 'guard_balance', dim: 'active_workforce', label: 'Active workforce', color: '#0b2545' },
  { metricKey: 'guard_balance', dim: 'idof_deployed', label: 'IDOF deployed', color: '#0369a1' },
  { metricKey: 'guard_balance', dim: 'idof_authorized', label: 'IDOF authorized', color: '#64748b' },
]

/** The day-by-day series of a report span, through the same era rules the charts use. */
export function monthlyCharts(rows: StatRow[], m: Pick<ReportMonth, 'from' | 'to'>, importState: ImportStateRow[]): MonthlyCharts {
  const days = eachDayPHT(m.from, m.to)
  const awaitingSet = awaitingDaySet(importState)
  const awaiting = days.map((d) => awaitingSet.has(d))

  const line = (metricKey: string, dim: string, gapAwaiting: boolean): Array<number | null> => {
    const points = buildEraSeries(rows, metricKey, dim, {
      from: m.from, to: m.to, granularity: 'day',
      aggregate: defaultAggregateFor(metricKey),
      reliableFrom: coverageFor(metricKey)?.reliableFrom ?? null,
    })
    const byDay = new Map(points.map((p) => [p.day, mergeVal(p)]))
    return days.map((d, i) => (gapAwaiting && awaiting[i] ? null : byDay.get(d) ?? null))
  }

  return {
    days,
    awaiting,
    exits: EXIT_METRICS.map((e, i) => ({ label: e.label, color: EXIT_COLORS[i % EXIT_COLORS.length], values: line(e.metricKey, e.dim, true) })),
    movements: MOVEMENT_SERIES.map((s) => ({ label: s.label, color: s.color, values: line(s.metricKey, s.dim, true) })),
    workforce: WORKFORCE_SERIES.map((s) => ({ label: s.label, color: s.color, values: line(s.metricKey, s.dim, false) })),
  }
}

/** Split columns into blocks of `size` (the PDF prints 16 days to a landscape page width). */
export function columnBlocks<T>(cols: T[], size = 16): T[][] {
  const out: T[][] = []
  for (let i = 0; i < cols.length; i += size) out.push(cols.slice(i, i + size))
  return out
}

/** The Daily Report rows that count unfiled status changes (marked † in the PDF). */
export const UNFILED_ROW_IDS: ReadonlySet<string> = new Set(['status_unfiled', 'status_unfiled_duty', 'status_unfiled_exit'])

/**
 * The last report month (PHT, 'YYYY-MM') whose unfiled rows still include presses of the old "Return now" button.
 * PR 4b files a press as a movement, but returns pressed before the fixed code reached production keep a null
 * `returned_by` and stay unfiled forever, so the † and its note stay on every report up to and including this month
 * and go only from the month after. It is the month the 4b CODE is deployed (not the month migration D is applied:
 * until the deploy the old action still writes the unfiled kind of return). Merge gate: if the merge, which is the
 * production deploy, happens in a later month than this, bump it before merging.
 */
export const RETURN_NOW_LAST_UNFILED_MONTH = '2026-11'

/** True when a report for `reportMonth` ('YYYY-MM') still carries the † on the unfiled rows. */
export function returnNowDaggerApplies(reportMonth: string, lastUnfiledMonth: string = RETURN_NOW_LAST_UNFILED_MONTH): boolean {
  return reportMonth <= lastUnfiledMonth
}

/** The † note: it names the month the button was fixed in, never a day. */
export function returnNowFootnote(lastUnfiledMonth: string = RETURN_NOW_LAST_UNFILED_MONTH): string {
  return `† Includes guards set back on duty with the app’s “Return now” button before it was fixed in ${monthName(lastUnfiledMonth)}, which were not filed as movements.`
}

export const RETURN_NOW_FOOTNOTE = returnNowFootnote()

export type KpiMonthRow = {
  /** The KPI's group heading (kpi-table's `groupLabel`), on the first row of a multi-row metric: the sub-row labels
   *  (TOTAL, 4:1 …) repeat across groups and mean nothing without it. */
  groupLabel?: string
  label: string
  indent: 0 | 1
  emphasis: boolean
  /** The department title, on the first row of each department. */
  sectionTitle?: string
  /** Formatted text; '—' when there is no value. */
  month: string
  prevMonth: string
  /** The previous month's cell is a month-to-date preview or still awaiting a roster import. */
  prevProvisional: boolean
  /** The year to date THROUGH the report month (never the whole year); for a month-to-date report, through the month
   *  BEFORE it (the unfinished month is not in it: the PDF labels the column so). */
  ytd: string
  monthSource: 'S' | 'A' | 'D' | ''
  /** The report month's own cell is a month-to-date preview or still awaiting a roster import. */
  provisional: boolean
  /** The year to date includes an app-filled month still awaiting a roster import. */
  ytdProvisional: boolean
}

const SOURCE_LETTER = { sheet: 'S', app: 'A', derived: 'D' } as const

function cellText(cell: KpiCell | undefined, row: KpiBuiltRow): string {
  return cell && cell.value !== null ? formatKpiValue(cell.value, row, cell.estimated === true) : '—'
}

/** A year-to-date cell as text: the sheet-era and app-era aggregates stay apart for a different-unit row. */
function ytdText(cell: KpiCell, row: KpiBuiltRow): string {
  if (cell.appEraValue === undefined) return cellText(cell, row)
  const app = formatKpiValue(cell.appEraValue, row, cell.appEraEstimated === true)
  return `${cellText(cell, row)} · app ${app}`
}

/** One month of the Departmental KPI table: the month's cell, the month before it, and the year to date through it.
 *  `monthToDate`: the month is unfinished (its cell is a preview), so the year to date stops at the month before it. */
export function kpiMonthSlice(table: KpiTable, month: string, opts: { monthToDate?: boolean } = {}): KpiMonthRow[] {
  const year = Number(month.slice(0, 4))
  const monthNo = Number(month.slice(5, 7))
  const prev = monthNo === 1 ? `${year - 1}-12` : `${year}-${String(monthNo - 1).padStart(2, '0')}`
  const monthIdx = table.columns.findIndex((c) => c.kind === 'month' && c.key === month)
  const prevIdx = table.columns.findIndex((c) => c.kind === 'month' && c.key === prev)
  const totalIdx = table.columns.findIndex((c) => c.kind === 'total' && c.year === year)

  const out: KpiMonthRow[] = []
  for (const section of table.sections) {
    section.rows.forEach((row, i) => {
      const cell = monthIdx >= 0 ? row.cells[monthIdx] : undefined
      let ytd: KpiCell | null = null
      if (totalIdx >= 0) {
        if (opts.monthToDate) {
          // The month's own cell is a provisional preview and stays out of the year to date, so say which months it holds.
          ytd = monthNo > 1 ? aggregateYearThrough(row, { sheetYearTotals: {} }, table.columns, year, monthNo - 1) : null
        } else {
          // December's year to date IS the year: keep the column's own cell (and its printed-total fallback).
          ytd = monthNo === 12
            ? row.cells[totalIdx]
            : aggregateYearThrough(row, { sheetYearTotals: {} }, table.columns, year, monthNo)
        }
      }
      const prevCell = prevIdx >= 0 ? row.cells[prevIdx] : undefined
      out.push({
        ...(row.groupLabel ? { groupLabel: row.groupLabel } : {}),
        label: row.label,
        indent: row.indent,
        emphasis: row.emphasis,
        ...(i === 0 ? { sectionTitle: section.dept } : {}),
        month: cellText(cell, row),
        prevMonth: cellText(prevCell, row),
        prevProvisional: prevCell !== undefined && prevCell.value !== null && (prevCell.provisional === true || prevCell.awaiting === true),
        ytd: ytd ? ytdText(ytd, row) : '—',
        monthSource: cell && cell.value !== null && cell.source ? SOURCE_LETTER[cell.source] : '',
        provisional: cell !== undefined && cell.value !== null && (cell.provisional === true || cell.awaiting === true),
        ytdProvisional: ytd !== null && (ytd.awaiting === true || ytd.appEraAwaiting === true),
      })
    })
  }
  return out
}

/** The Departmental KPI slice of ONE department (its label as in the KPI sheet, e.g. "HR"): the rows between that
 *  department's title row and the next one. Empty when the sheet has no row for it. */
export function kpiMonthSliceForDepartment(
  table: KpiTable, month: string, department: string, opts: { monthToDate?: boolean } = {},
): KpiMonthRow[] {
  const out: KpiMonthRow[] = []
  let inside = false
  for (const row of kpiMonthSlice(table, month, opts)) {
    if (row.sectionTitle !== undefined) inside = row.sectionTitle === department
    if (inside) out.push(row)
  }
  return out
}

export type MonthlyReportModel = {
  month: ReportMonth
  /** formatPhtDateTime of `nowIso`. */
  generatedAt: string
  coverage: CoverageLine
  headlines: StatHeadlines
  charts: MonthlyCharts
  summary: SummaryTable
  kpis: KpiMonthRow[]
  /** The one department the KPI section is limited to (its sheet label); null = the whole report. */
  department: string | null
}

export function buildMonthlyReport(input: {
  month: ReportMonth
  nowIso: string
  rows: StatRow[]
  importState: ImportStateRow[]
  kpiTable: KpiTable
  /** Limit the Departmental KPIs to this department (sheet label, e.g. "HR"); omitted = every department. */
  department?: string | null
}): MonthlyReportModel {
  const { month, nowIso, rows, importState, kpiTable } = input
  const department = input.department ?? null
  const kpiOpts = { monthToDate: month.monthToDate }
  return {
    month,
    generatedAt: formatPhtDateTime(nowIso, 'medium'),
    coverage: coverageLine(month, importState),
    headlines: buildStatHeadlines(rows, month, importState),
    charts: monthlyCharts(rows, month, importState),
    summary: buildSummaryTable(rows, {
      from: month.from, to: month.to, granularity: 'day', weekdaysOnly: false, hideEmptyRows: true, category: null, importState,
    }),
    kpis: department === null
      ? kpiMonthSlice(kpiTable, month.month, kpiOpts)
      : kpiMonthSliceForDepartment(kpiTable, month.month, department, kpiOpts),
    department,
  }
}
