// lib/deployment-stats/kpi-table.ts
//
// The pure builder behind the Departmental KPIs tab. Merges the generated
// sheet mirror (./kpi-sheet-data) with the hand-written metadata registry
// (./kpi-rows) — and, when the page supplies the app's monthly rollups
// (./kpi-app-fill via ./kpi-fill-load), auto-fills the months the sheet left
// blank — into a render-ready grid: metrics down, months across grouped by
// year (the sheet's 2023–2026, then one more per year the page asks for through
// `throughYear`), each year closed by a computed Total/Avg column.
//
// Client-safe, no React, no supabase — vitest-covered in kpi-table.test.ts.
//
// THE MERGE RULE (owner ruling 2026-08-24): the sheet always wins. App values
// land only in cells the sheet left blank, only for fully-elapsed months
// inside each row's reliable window; the current month renders as a clearly
// provisional month-to-date preview, excluded from year totals. Where sheet
// and app overlap, the app value rides along on the cell (`appValue`) for the
// comparison lens — that is where per-row discrepancies get investigated.
//
// Year totals are COMPUTED over the encoded months (sum for flows, average
// for stocks and percent rows) rather than trusting the sheet's printed
// Total column — verified 2026-08-18 to be stale in the sheet itself (the
// 2024 mid-block Total stops at Sep; several 2025 Total formulas stop at
// Aug). The one exception: a row encoded ONLY in the printed Total column
// (Grand Total Permanent Out) falls back to that value, flagged so the view
// can say so. Rows whose app fill is a DIFFERENT UNIT from the sheet series
// (comparable: false) never blend the two eras in one total — the total cell
// carries the sheet-era and app-era aggregates separately.
//
// Weekly-import estimates (design 2026-10-30): an app-filled value an estimate
// contributes to is flagged `estimated` and shown as ≈ — rounded half-up to the
// row's display precision (formatKpiValue), the fractions kept underneath.
// Derived values and year totals INHERIT the flag from every cell they read (a
// flag, not a sign: ≈ in minus ≈ out is still ≈). A month that still holds a day
// no roster import covered yet marks its import-sensitive app-filled cells
// `awaiting` (italic, "provisional"). Sheet-encoded and manual values are never
// ≈ and never awaiting.

import {
  KPI_SHEET_ROWS,
  KPI_SHEET_YEARS,
  type KpiSheetFormat,
  type KpiSheetRow,
} from './kpi-sheet-data'
import {
  KPI_DEPARTMENTS,
  kpiAppData,
  kpiEstimatedDecimals,
  kpiRowMeta,
  KPI_ROW_META,
  APP_DATA_META,
  type KpiAgg,
  type KpiAppData,
} from './kpi-rows'
import {
  KPI_APP_FILL,
  KPI_DERIVED_FILL,
  KPI_DERIVED_ORDER,
  kpiAwaitsImport,
  type KpiAppMonthly,
} from './kpi-app-fill'
import { coverageChipKeys } from './coverage'
import { formatStatValue, roundHalfUp } from './format'

export type KpiColumn =
  | { kind: 'month'; year: number; month: number; key: string }
  | { kind: 'total'; year: number; key: string }

export type KpiCellSource = 'sheet' | 'app' | 'derived'

export type KpiCell = {
  value: number | null
  /** Where a month cell's value came from. Absent when value is null. */
  source?: KpiCellSource
  /** The app's number for a month the SHEET filled — the comparison lens.
   *  Only set when both values exist. */
  appValue?: number
  /** True on the current month's month-to-date preview — rendered muted and
   *  excluded from year totals and the CSV. */
  provisional?: boolean
  /** True on a total cell whose value is the sheet's own printed Total (the
   *  row has no monthly cells to compute from) — rendered distinctly. */
  sheetPrinted?: boolean
  /** Total cells of comparable:false rows in a mixed year: the app-era
   *  aggregate, shown beside the sheet-era `value` instead of blending. */
  appEraValue?: number
  /** True when `value` includes a share estimated from the weekly roster import
   *  (or, for derived cells and totals, reads a cell that does) — shown as ≈.
   *  Only ever set on app / derived cells and totals over them. */
  estimated?: true
  /** The lens app value / app-era aggregate is ≈ (same meaning, other number). */
  appEstimated?: true
  appEraEstimated?: true
  /** True when the cell's month still has a day awaiting a roster import, so the
   *  app-filled number may yet change — shown italic, "provisional". */
  awaiting?: true
  appEraAwaiting?: true
}

/** The marks a cell can carry, for the derived pass to hand along. */
type CellMarks = { estimated: boolean; awaiting: boolean }

function marksOf(cell: KpiCell): CellMarks {
  return { estimated: cell.estimated === true, awaiting: cell.awaiting === true }
}

function applyMarks(cell: KpiCell, marks: CellMarks): KpiCell {
  if (marks.estimated) cell.estimated = true
  if (marks.awaiting) cell.awaiting = true
  return cell
}

export type KpiBuiltRow = {
  key: string
  label: string
  /** The sheet's metric-column label this row belongs to (= label for a
   *  single-line metric). Used by the CSV export. */
  metricLabel: string
  /** Metric group caption, set on the FIRST row of a multi-row metric —
   *  the view renders it as a group header line above the row. */
  groupLabel?: string
  /** True when the sheet itself gives this row no name. */
  unlabeled: boolean
  indent: 0 | 1
  emphasis: boolean
  agg: KpiAgg
  format: KpiSheetFormat
  /** The plain-English "where this number comes from" for the row. */
  source: string
  /** How close this row is to being filled by the app — the automation
   *  roadmap badge (see KPI_APP_DATA in ./kpi-rows). */
  appData: KpiAppData
  appHref?: string
  appLabel?: string
  /** True when the registry has no entry for this row (a re-import added it). */
  undocumented: boolean
  remarks: string | null
  /** Metric keys to render a CoverageChip for — see coverageChipKeys. */
  coverageKeys: string[]
  /** Aligned with KpiTable.columns. */
  cells: KpiCell[]
  /** Set when this row auto-fills (base or derived): the provenance line. */
  fillNote?: string
  /** First month eligible to auto-fill ('YYYY-MM'; derived rows may be null =
   *  any month). Present only when the row auto-fills. */
  fillFrom?: string | null
  /** Last month an app/derived value actually landed in ('YYYY-MM'), or null
   *  when none has yet. Present only when the row auto-fills. */
  filledThrough?: string | null
  /** True when the app fill is a different unit from the sheet series —
   *  year totals show the two eras separately. */
  incomparableFill?: boolean
  /** True when the sheet still hand-encodes months the app already fills —
   *  the "this row no longer needs hand-encoding" nudge. */
  wastedEffort?: boolean
}

export type KpiBuiltSection = {
  dept: string
  note?: string
  rows: KpiBuiltRow[]
}

export type KpiTable = {
  columns: KpiColumn[]
  sections: KpiBuiltSection[]
  /** Present when the page supplied app rollups: the fill clock, for the
   *  "months fill when they end" banner and the provisional column label. */
  fill?: { mtdMonth: string; lastElapsedMonth: string }
}

/** Round the way aggregates do — 2dp, avoids float dust in averages. */
function round2(n: number): number {
  return Math.round(n * 100) / 100
}

/** Float dust only: the estimate unit is 0.0001, so sums/averages that touch an
 *  estimate keep four decimals and are rounded once, at display. */
function round4(n: number): number {
  const r = Math.round(n * 10000) / 10000
  return r === 0 ? 0 : r // never -0
}

/** Text of one KPI value. Exact values format exactly as they always did (up to
 *  2 decimals, grouped, % and ₱); an estimated one is rounded half-up to the
 *  row's display precision (kpiEstimatedDecimals) and reads ≈ through the one
 *  statistics formatter (D8). */
export function formatKpiValue(
  value: number | null,
  row: { format: KpiSheetFormat; agg: KpiAgg },
  estimated = false,
): string {
  const prefix = row.format === 'peso' ? '₱' : ''
  const suffix = row.format === 'percent' ? '%' : ''
  if (value === null) return '—'
  if (!estimated) {
    return formatStatValue(value, { style: 'locale', maximumFractionDigits: 2, prefix, suffix })
  }
  const rounded = roundHalfUp(value, kpiEstimatedDecimals(row.format, row.agg))
  return formatStatValue(rounded, { hasEstimate: true, style: 'locale', prefix, suffix })
}

export function buildKpiColumns(years: readonly number[] = KPI_SHEET_YEARS): KpiColumn[] {
  const columns: KpiColumn[] = []
  for (const year of years) {
    for (let month = 1; month <= 12; month++) {
      columns.push({ kind: 'month', year, month, key: `${year}-${String(month).padStart(2, '0')}` })
    }
    columns.push({ kind: 'total', year, key: `${year}-total` })
  }
  return columns
}

/** Sum or average of a row's encoded SHEET months for one year; null when the
 *  year has no encoded month (absent ≠ zero applies to totals too). Exported
 *  for tests; the builder itself totals over the merged cells. */
export function yearAggregate(row: KpiSheetRow, agg: KpiAgg, year: number): number | null {
  const observed: number[] = []
  for (let month = 1; month <= 12; month++) {
    const v = row.values[`${year}-${String(month).padStart(2, '0')}`]
    if (v !== undefined) observed.push(v)
  }
  if (observed.length === 0) return null
  const sum = observed.reduce((a, b) => a + b, 0)
  return agg === 'avg' ? round2(sum / observed.length) : sum
}

function aggValues(values: number[], agg: KpiAgg, estimated = false): number | null {
  if (values.length === 0) return null
  const keep = estimated ? round4 : round2
  const sum = values.reduce((a, b) => a + b, 0)
  return agg === 'avg' ? keep(sum / values.length) : keep(sum)
}

/** Month cells only — the sheet's encoded value merged with the app fill.
 *  Totals are computed afterwards, once the derived pass has run. */
function buildMonthCells(row: KpiSheetRow, columns: KpiColumn[], fill?: KpiAppMonthly): KpiCell[] {
  const fillDef = fill ? KPI_APP_FILL[row.key] : undefined
  const appMonths = fill?.values[row.key]
  const mtdValue = fill?.mtd[row.key]
  // Only rows an import can still change are provisional while a month awaits one.
  const sensitive = kpiAwaitsImport(row.key)
  const awaitingIn = (month: string): boolean => sensitive && fill?.awaitingMonths?.[month] === true

  return columns.map((col): KpiCell => {
    if (col.kind !== 'month') return { value: null }
    const sheetVal = row.values[col.key]
    const appVal = appMonths?.[col.key]
    const appEstimated = fill?.estimated?.[row.key]?.[col.key] === true

    if (sheetVal !== undefined) {
      const cell: KpiCell = { value: sheetVal, source: 'sheet' }
      if (appVal !== undefined) {
        cell.appValue = appVal
        if (appEstimated) cell.appEstimated = true
      }
      return cell
    }
    if (appVal !== undefined) {
      return applyMarks({ value: appVal, source: 'app' }, { estimated: appEstimated, awaiting: awaitingIn(col.key) })
    }
    if (
      fillDef &&
      fill &&
      mtdValue !== undefined &&
      col.key === fill.mtdMonth &&
      col.key >= fillDef.fillFrom
    ) {
      return applyMarks(
        { value: mtdValue, source: 'app', provisional: true },
        { estimated: fill.mtdEstimated?.[row.key] === true, awaiting: awaitingIn(col.key) },
      )
    }
    return { value: null }
  })
}

/** The merged month values of one built row, keyed 'YYYY-MM' — the derived
 *  pass reads these. Provisional cells are excluded (callers that want the
 *  month-to-date values handle them separately). */
function mergedMonths(cells: KpiCell[], columns: KpiColumn[]): Record<string, number> {
  const out: Record<string, number> = {}
  columns.forEach((col, i) => {
    const cell = cells[i]
    if (col.kind !== 'month' || cell.value === null || cell.provisional) return
    out[col.key] = cell.value
  })
  return out
}

/**
 * One year's Total/Avg cell for a built row, over the merged month cells of
 * that year — optionally only months 1..throughMonth (the year to date, for a
 * monthly report). Same sum/average rules, ≈ / awaiting inheritance and
 * incomparable-era split as the year column; provisional (month-to-date)
 * cells are excluded. The sheet's printed year total is a whole-year figure,
 * so it is never a stand-in for a bounded (< 12) year to date.
 */
export function aggregateYearThrough(
  built: KpiBuiltRow,
  sheetRow: Pick<KpiSheetRow, 'sheetYearTotals'>,
  columns: KpiColumn[],
  year: number,
  throughMonth?: number,
): KpiCell {
  const incomparable = built.incomparableFill === true
  const yearPrefix = `${year}-`
  const sheetVals: number[] = []
  const appVals: number[] = []
  // A total inherits what its app-filled months carry (sheet months have neither).
  const appMarks: CellMarks = { estimated: false, awaiting: false }
  columns.forEach((mcol, j) => {
    if (mcol.kind !== 'month' || !mcol.key.startsWith(yearPrefix)) return
    if (throughMonth !== undefined && mcol.month > throughMonth) return
    const cell = built.cells[j]
    if (cell.value === null || cell.provisional) return
    if (cell.source === 'sheet') {
      sheetVals.push(cell.value)
      return
    }
    appVals.push(cell.value)
    if (cell.estimated) appMarks.estimated = true
    if (cell.awaiting) appMarks.awaiting = true
  })

  if (incomparable && sheetVals.length > 0 && appVals.length > 0) {
    // Mixed year on a different-unit row: never blend — carry both. The
    // sheet era is exact; the marks belong to the app-era aggregate.
    const mixed: KpiCell = {
      value: aggValues(sheetVals, built.agg),
      appEraValue: aggValues(appVals, built.agg, appMarks.estimated) ?? undefined,
    }
    if (appMarks.estimated) mixed.appEraEstimated = true
    if (appMarks.awaiting) mixed.appEraAwaiting = true
    return mixed
  }
  const all = [...sheetVals, ...appVals]
  const computed = aggValues(all, built.agg, appMarks.estimated)
  if (computed !== null) return applyMarks({ value: computed }, appMarks)
  const printed = sheetRow.sheetYearTotals[String(year)]
  if (printed !== undefined && (throughMonth === undefined || throughMonth >= 12)) {
    return { value: printed, sheetPrinted: true }
  }
  return { value: null }
}

function finalizeTotals(built: KpiBuiltRow, sheetRow: KpiSheetRow, columns: KpiColumn[]): void {
  columns.forEach((col, i) => {
    if (col.kind !== 'total') return
    built.cells[i] = aggregateYearThrough(built, sheetRow, columns, col.year)
  })
}

function buildRow(row: KpiSheetRow, columns: KpiColumn[], fill?: KpiAppMonthly, groupLabel?: string): KpiBuiltRow {
  const meta = kpiRowMeta(row.key)
  const fillDef = fill ? KPI_APP_FILL[row.key] : undefined
  const derivedDef = fill ? KPI_DERIVED_FILL[row.key as (typeof KPI_DERIVED_ORDER)[number]] : undefined
  // Looked up unconditionally (not gated on `fill`) — badges must render
  // regardless of whether the page supplied app rollups.
  const fillDefForBadges = KPI_APP_FILL[row.key]

  const built: KpiBuiltRow = {
    key: row.key,
    label: row.unlabeled ? '(unlabeled in sheet)' : row.label,
    metricLabel: row.metric,
    groupLabel,
    unlabeled: row.unlabeled,
    indent: row.subLabel || row.unlabeled ? 1 : 0,
    emphasis: meta.emphasis ?? false,
    agg: meta.agg,
    format: row.format,
    source: meta.source,
    appData: kpiAppData(row.key),
    appHref: meta.appHref,
    appLabel: meta.appLabel,
    undocumented: !(row.key in KPI_ROW_META),
    remarks: row.remarks,
    coverageKeys: coverageChipKeys(
      meta.coverageKeys ?? (fillDefForBadges ? [...new Set(fillDefForBadges.terms.map((t) => t.metricKey))] : []),
    ),
    cells: buildMonthCells(row, columns, fill),
  }

  if (fillDef) {
    built.fillNote = fillDef.fillNote
    built.fillFrom = fillDef.fillFrom
    if (!fillDef.comparable) built.incomparableFill = true
  } else if (derivedDef) {
    built.fillNote = derivedDef.fillNote
    built.fillFrom = derivedDef.fillFrom
  }

  return built
}

/** Fill state that only settles after the derived pass. */
function finalizeFillFlags(built: KpiBuiltRow, sheetRow: KpiSheetRow, columns: KpiColumn[]): void {
  if (built.fillNote === undefined) return
  let filledThrough: string | null = null
  columns.forEach((col, i) => {
    const cell = built.cells[i]
    if (col.kind !== 'month' || cell.provisional) return
    if (cell.source === 'app' || cell.source === 'derived') {
      if (filledThrough === null || col.key > filledThrough) filledThrough = col.key
    }
  })
  built.filledThrough = filledThrough

  // The nudge: the department is still hand-encoding months the app already
  // fills (any sheet value in a month inside the row's fill window).
  if (built.fillFrom) {
    built.wastedEffort = Object.keys(sheetRow.values).some((month) => month >= built.fillFrom!)
  }
}

/** The sheet's years, plus every year after the sheet's last up to `throughYear`
 *  (app-filled months only: the generated sheet mirror has nothing for them). */
function kpiYearsThrough(throughYear?: number): number[] {
  const years: number[] = [...KPI_SHEET_YEARS]
  for (let y = years[years.length - 1] + 1; throughYear !== undefined && y <= throughYear; y++) years.push(y)
  return years
}

export function buildKpiTable(
  rows: KpiSheetRow[] = KPI_SHEET_ROWS,
  fill?: KpiAppMonthly,
  opts?: { throughYear?: number },
): KpiTable {
  const columns = buildKpiColumns(kpiYearsThrough(opts?.throughYear))

  // Department sections in registry order, then any department the registry
  // doesn't know yet (a future re-import), in sheet order.
  const deptOrder: { dept: string; note?: string }[] = [...KPI_DEPARTMENTS]
  for (const row of rows) {
    if (!deptOrder.some((d) => d.dept === row.dept)) deptOrder.push({ dept: row.dept })
  }

  const sheetByKey = new Map(rows.map((r) => [r.key, r]))
  const builtByKey = new Map<string, KpiBuiltRow>()

  const sections: KpiBuiltSection[] = []
  for (const { dept, note } of deptOrder) {
    const deptRows = rows.filter((r) => r.dept === dept)
    if (deptRows.length === 0) continue

    const built: KpiBuiltRow[] = []
    for (let i = 0; i < deptRows.length; i++) {
      const row = deptRows[i]
      // A metric spanning >1 row gets a group header on its first row; a
      // single-row metric IS its own label. The generated `metric` label
      // forward-fills merges, so run-detection is a simple neighbour check.
      const startsGroup = row.metric !== deptRows[i - 1]?.metric
      const isGroup = startsGroup && deptRows[i + 1]?.metric === row.metric
      const b = buildRow(row, columns, fill, isGroup ? row.metric : undefined)
      built.push(b)
      builtByKey.set(row.key, b)
    }
    sections.push({ dept, note, rows: built })
  }

  // ── Derived pass ──────────────────────────────────────────────────────────
  // Runs over the MERGED grid (sheet + app cells) in declared order, so sheet
  // months contribute and earlier derived rows feed later ones. Lens values
  // are computed wherever the formula resolves — including months the sheet
  // encoded, which is exactly the overlap the lens compares.
  if (fill) {
    const merged = new Map<string, Record<string, number>>()
    const mtdVals = new Map<string, number>()
    // The ≈ / awaiting marks of every app-filled cell, so a derived value can
    // inherit them from whatever it reads (sheet cells carry none).
    const marks = new Map<string, Map<string, CellMarks>>()
    for (const [key, b] of builtByKey) {
      merged.set(key, mergedMonths(b.cells, columns))
      const rowMarks = new Map<string, CellMarks>()
      marks.set(key, rowMarks)
      columns.forEach((col, i) => {
        const cell = b.cells[i]
        if (cell.provisional && cell.value !== null) mtdVals.set(key, cell.value)
        if (col.kind === 'month' && cell.value !== null) rowMarks.set(col.key, marksOf(cell))
      })
    }
    const get = (rowKey: string, month: string): number | null => merged.get(rowKey)?.[month] ?? null
    const getWithMtd = (rowKey: string, month: string): number | null =>
      month === fill.mtdMonth ? mtdVals.get(rowKey) ?? get(rowKey, month) : get(rowKey, month)
    /** Wraps a reader so the marks of every cell the formula reads are collected. */
    const tracked = (read: typeof get) => {
      const seen: CellMarks = { estimated: false, awaiting: false }
      const reader = (rowKey: string, month: string): number | null => {
        const v = read(rowKey, month)
        const m = v === null ? undefined : marks.get(rowKey)?.get(month)
        if (m?.estimated) seen.estimated = true
        if (m?.awaiting) seen.awaiting = true
        return v
      }
      return { reader, seen }
    }

    for (const key of KPI_DERIVED_ORDER) {
      const def = KPI_DERIVED_FILL[key]
      const built = builtByKey.get(key)
      if (!built) continue
      const rowMerged = merged.get(key)!

      columns.forEach((col, i) => {
        if (col.kind !== 'month') return
        const cell = built.cells[i]
        if (col.key === fill.mtdMonth && cell.value === null) {
          // Month-to-date preview for derived rows that allow it.
          if (!def.mtd) return
          const { reader, seen } = tracked(getWithMtd)
          const computed = def.compute(reader, col.key)
          if (computed !== null) {
            const v = seen.estimated ? round4(computed) : computed
            built.cells[i] = applyMarks({ value: v, source: 'derived', provisional: true }, seen)
            mtdVals.set(key, v)
            marks.get(key)!.set(col.key, seen)
          }
          return
        }
        if (col.key > fill.lastElapsedMonth) return
        const { reader, seen } = tracked(get)
        const computed = def.compute(reader, col.key)
        if (computed === null) return
        const v = seen.estimated ? round4(computed) : computed
        if (cell.value !== null) {
          // Sheet won — ride along for the lens.
          if (cell.source === 'sheet') {
            built.cells[i] = { ...cell, appValue: v }
            if (seen.estimated) built.cells[i].appEstimated = true
          }
          return
        }
        if (def.fillFrom !== null && col.key < def.fillFrom) return
        built.cells[i] = applyMarks({ value: v, source: 'derived' }, seen)
        rowMerged[col.key] = v
        marks.get(key)!.set(col.key, seen)
      })
    }
  }

  // ── Totals + fill flags ───────────────────────────────────────────────────
  for (const [key, built] of builtByKey) {
    const sheetRow = sheetByKey.get(key)!
    finalizeTotals(built, sheetRow, columns)
    finalizeFillFlags(built, sheetRow, columns)
  }

  const table: KpiTable = { columns, sections }
  if (fill) table.fill = { mtdMonth: fill.mtdMonth, lastElapsedMonth: fill.lastElapsedMonth }
  return table
}

// ── First line of a row's description ───────────────────────────────────────

/** The longest first line a KPI row shows before its "Details" disclosure — about two lines of the label column. */
export const KPI_FIRST_LINE_MAX = 90

/**
 * The one-line version of a row's description (`KpiBuiltRow.source`): its first sentence, shortened at a
 * word boundary with an ellipsis when that is still longer than `max`. `more` says whether anything is
 * hidden, i.e. whether the row needs a "Details" disclosure (which shows the full text, so nothing is lost).
 *
 * A sentence ends at . ! or ? followed by a space and a capital, quote or bracket, outside brackets — so
 * "#REF! formula", "no. 5" and "(e.g. 3. Then 4)" stay in one piece.
 */
export function kpiFirstLine(text: string, max = KPI_FIRST_LINE_MAX): { first: string; more: boolean } {
  let depth = 0
  let end = text.length
  for (let i = 0; i < text.length - 2; i++) {
    const ch = text[i]
    if (ch === '(') depth++
    else if (ch === ')') depth = Math.max(0, depth - 1)
    else if (depth === 0 && (ch === '.' || ch === '!' || ch === '?') && /\s/.test(text[i + 1]) && /["'“‘(A-Z]/.test(text.slice(i + 1).trimStart().charAt(0))) {
      end = i + 1
      break
    }
  }
  const sentence = text.slice(0, end).trimEnd()
  if (sentence.length <= max) return { first: sentence, more: sentence !== text }
  // Too long for one line: cut at the last space that leaves room for the ellipsis.
  const room = text.slice(0, max - 1)
  const cut = room.lastIndexOf(' ')
  const head = (cut > max / 2 ? room.slice(0, cut) : room).replace(/[\s,;:—–-]+$/, '')
  return { first: `${head}…`, more: true }
}

// ── CSV export ──────────────────────────────────────────────────────────────

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']

export function kpiColumnLabel(col: KpiColumn): { primary: string; secondary: string } {
  if (col.kind === 'total') return { primary: 'Total', secondary: `/ avg` }
  return { primary: MONTHS[col.month - 1], secondary: String(col.year) }
}

/** One object per metric row: Department / Metric / Row / per-column values /
 *  Remarks / Data source. Shared by the CSV export so file and screen can
 *  never drift. Provisional month-to-date previews are deliberately NOT
 *  exported — a half month labelled like a full one misleads offline.
 *  With `lens`, every month column gains app + Δ companions (sheet vs app,
 *  only where both exist). */
export function kpiCsvRows(table: KpiTable, opts?: { lens?: boolean }): Array<Record<string, string | number | null>> {
  const lens = opts?.lens ?? false
  return table.sections.flatMap((section) =>
    section.rows.map((row) => {
      const out: Record<string, string | number | null> = {
        dept: section.dept,
        metric: row.metricLabel,
        row: row.label,
      }
      // An ≈ value is exported at the precision the screen shows it (no false
      // 4-dp precision); the companion :flag column says it is an estimate.
      const decimals = kpiEstimatedDecimals(row.format, row.agg)
      table.columns.forEach((col, i) => {
        const cell = row.cells[i]
        const value = cell?.provisional ? null : cell?.value ?? null
        out[col.key] = value !== null && cell?.estimated ? roundHalfUp(value, decimals) : value
        const flag = cell && !cell.provisional ? csvFlag(cell) : null
        if (flag) out[`${col.key}:flag`] = flag
        if (lens && col.kind === 'month') {
          const app = cell?.appValue ?? null
          const appOut = app !== null && cell?.appEstimated ? roundHalfUp(app, decimals) : app
          out[`${col.key}:app`] = appOut
          out[`${col.key}:diff`] = appOut !== null && value !== null ? round2(appOut - value) : null
        }
      })
      out.appData = APP_DATA_META[row.appData].label
      out.remarks = row.remarks
      out.source = row.fillNote ? `${row.source} ${row.fillNote}` : row.source
      return out
    }),
  )
}

/** The CSV note for a cell that is an estimate and / or provisional, or null. */
function csvFlag(cell: KpiCell): string | null {
  const parts: string[] = []
  if (cell.estimated) parts.push('estimated')
  if (cell.awaiting) parts.push('provisional (awaiting import)')
  return parts.length > 0 ? parts.join('; ') : null
}

export function kpiCsvColumns(table: KpiTable, opts?: { lens?: boolean }): Array<{ key: string; label: string }> {
  const lens = opts?.lens ?? false
  // A :flag companion exists only for the columns where some exported row needs one.
  const flagged = new Set<number>()
  for (const section of table.sections) {
    for (const row of section.rows) {
      row.cells.forEach((cell, i) => {
        if (!cell.provisional && csvFlag(cell)) flagged.add(i)
      })
    }
  }
  const valueCols = table.columns.flatMap((c, i) => {
    const base = { key: c.key, label: c.kind === 'total' ? `${c.year} Total/Avg` : c.key }
    const cols = [base]
    if (flagged.has(i)) cols.push({ key: `${c.key}:flag`, label: `${c.key} note` })
    if (!lens || c.kind !== 'month') return cols
    return [...cols, { key: `${c.key}:app`, label: `${c.key} app` }, { key: `${c.key}:diff`, label: `${c.key} Δ` }]
  })
  return [
    { key: 'dept', label: 'Department' },
    { key: 'metric', label: 'Metric' },
    { key: 'row', label: 'Row' },
    ...valueCols,
    { key: 'appData', label: 'App data' },
    { key: 'remarks', label: 'Remarks' },
    { key: 'source', label: 'Data source' },
  ]
}
