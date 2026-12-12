#!/usr/bin/env node
// Generates lib/deployment-stats/kpi-sheet-data.ts from the "DEPARTMENTAL
// KPI'S" tab of the owner's KPI spreadsheet.
//
//   node scripts/generate-kpi-sheet-data.mjs            # write the module
//   node scripts/generate-kpi-sheet-data.mjs --dry-run  # stats + warnings only
//
// THE GENERATED .ts IS NOT HAND-EDITED. Fix this script and re-run.
//
// To refresh after the owner revises the sheet, re-export and re-run:
//   curl -sL 'https://docs.google.com/spreadsheets/d/1jpEaljEUpDF-40tyTVaIIWYA1qchlKdhKNXKg5j-cp0/export?format=csv&gid=648003317' \
//     -o scripts/fixtures/departmental-kpis.csv
//   node scripts/generate-kpi-sheet-data.mjs
// then run `npm run test:run -- kpi-table` — the registry↔data key test in
// lib/deployment-stats/kpi-table.test.ts is the drift alarm for renamed /
// added / removed rows (new rows also render fine unregistered, with a
// "not yet documented" source line, so a re-import never breaks the page).
//
// -- How the sheet is laid out (2026-08-18 export) --------------------------
// Row 1 is a title; row 2 carries a year label at the FIRST column of each
// year block (merged cells blank the rest — forward-filled right here), plus
// 'Diff' and 'Remarks' at the far right; row 3 carries per-column month
// labels. Everything below is data. Column mapping is header-driven so a
// layout revision (blocks moved / straightened) re-imports without parser
// changes.
//
// Known quirks handled positionally by the header map:
//   * 2024 carries a mid-block 'Total' column after SEP, then a REPEATED
//     'SEPT'–DEC block — so 2024 SEP exists twice. Duplicate (year, month)
//     columns keep the LAST non-blank value (the repeated block is the later
//     revision; where both are filled they agree).
//   * 'JUL*' (2024) — the footnote star is stripped. 'SEPT' ≙ SEP.
//   * Sheet 'Total' columns are captured per row as sheetYearTotals (two rows
//     have values ONLY there) but never as month cells — the page recomputes
//     year totals from the months it shows.
//   * The 'Diff' column is dropped: only the two Demand rows carry it and it
//     is just the 2026 running average, which the computed Avg reproduces.
//   * Department (col 0) and metric (col 1) are merged-cell labels —
//     forward-filled downward. Sub-labels (col 2) are per-row. Rows with no
//     label at all import as "(unlabeled in sheet)" with an ordinal key.
//   * A blank / '-' / '#REF!' cell is "not encoded" (null), never zero.
//     Explicit zeros stay 0.
//   * '%' cells make the row format 'percent' (19% -> 19); '₱' -> 'peso';
//     thousands separators are stripped.

import fs from 'node:fs'
import path from 'node:path'
import { parseCsv } from './generate-sheet-stats-backfill.mjs'

const ROOT = process.cwd()
const CSV_PATH = process.argv.find((a) => a.endsWith('.csv'))
  ?? path.join(ROOT, 'scripts/fixtures/departmental-kpis.csv')
const OUT_PATH = path.join(ROOT, 'lib/deployment-stats/kpi-sheet-data.ts')
const DRY_RUN = process.argv.includes('--dry-run')

const YEAR_ROW = 1
const MONTH_ROW = 2
const FIRST_DATA_ROW = 3
const FIRST_DATA_COL = 3

const MONTHS = ['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC']

/** 'JUL*' -> 7, 'SEPT' -> 9, 'Total' -> 'total', anything else -> null. */
function classifyMonthLabel(raw) {
  const label = raw.trim().replace(/\*+$/, '').toUpperCase()
  if (label === 'TOTAL') return 'total'
  const idx = MONTHS.indexOf(label.slice(0, 3))
  return idx === -1 ? null : idx + 1
}

/**
 * Header-driven column map: for every column, either
 * { kind:'month', year, month } | { kind:'total', year } |
 * { kind:'remarks' } | null (Diff, spacers).
 */
export function buildColumnMap(grid) {
  const yearRow = grid[YEAR_ROW] ?? []
  const monthRow = grid[MONTH_ROW] ?? []
  const width = Math.max(yearRow.length, monthRow.length)

  const map = []
  let year = null
  for (let c = 0; c < width; c++) {
    if (c < FIRST_DATA_COL) { map.push(null); continue }
    const yearLabel = (yearRow[c] ?? '').trim()
    if (/^\d{4}$/.test(yearLabel)) year = Number(yearLabel)
    else if (yearLabel) year = null // 'Diff' / 'Remarks' end the year blocks

    if (/^remarks$/i.test(yearLabel)) { map.push({ kind: 'remarks' }); continue }
    if (yearLabel && year === null) { map.push(null); continue } // 'Diff'

    const month = classifyMonthLabel(monthRow[c] ?? '')
    if (year === null || month === null) { map.push(null); continue }
    if (month === 'total') map.push({ kind: 'total', year })
    else map.push({ kind: 'month', year, month })
  }
  return map
}

/** '1,244' -> 1244, '19%' -> 19, '₱1,017,300' -> 1017300, '-'/''/'#REF!' -> null. */
export function parseCell(raw) {
  const text = raw.trim()
  if (text === '' || text === '-' || text === '—' || text.includes('#REF!')) return null
  const isPercent = text.endsWith('%')
  const isPeso = text.includes('₱')
  const cleaned = text.replace(/[%₱,\s]/g, '')
  const value = Number(cleaned)
  if (!Number.isFinite(value)) return null
  return { value, isPercent, isPeso }
}

function slug(text) {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
}

/** Collapse merged-cell whitespace: newlines, tabs, doubled spaces. */
function cleanLabel(text) {
  return text.replace(/\s+/g, ' ').trim()
}

export function parseKpiSheet(csvText) {
  const grid = parseCsv(csvText)
  const columnMap = buildColumnMap(grid)

  const rows = []
  const usedKeys = new Map()
  let dept = ''
  let metric = ''

  for (let r = FIRST_DATA_ROW; r < grid.length; r++) {
    const cells = grid[r] ?? []
    const deptLabel = cleanLabel(cells[0] ?? '')
    const metricLabel = cleanLabel(cells[1] ?? '')
    const subLabel = cleanLabel(cells[2] ?? '')

    if (deptLabel) { dept = deptLabel; metric = '' }
    const metricInherited = !metricLabel
    if (metricLabel) metric = metricLabel

    // A row with no labels at all AND no data cells is a spacer.
    const hasAnyData = cells
      .slice(FIRST_DATA_COL)
      .some((cell, i) => columnMap[FIRST_DATA_COL + i] && cell.trim() !== '')
    if (!metric || (!deptLabel && !metricLabel && !subLabel && !hasAnyData)) continue

    const values = {}
    const sheetYearTotals = {}
    let remarks = ''
    let isPercent = false
    let isPeso = false

    for (let c = FIRST_DATA_COL; c < cells.length; c++) {
      const col = columnMap[c]
      if (!col) continue
      if (col.kind === 'remarks') {
        const text = cells[c].trim()
        if (text && !text.includes('#REF!')) remarks = text
        continue
      }
      const parsed = parseCell(cells[c] ?? '')
      if (parsed === null) continue
      isPercent ||= parsed.isPercent
      isPeso ||= parsed.isPeso
      if (col.kind === 'total') {
        sheetYearTotals[col.year] = parsed.value
      } else {
        // Duplicate (year, month) columns: last non-blank wins (2024 SEP).
        values[`${col.year}-${String(col.month).padStart(2, '0')}`] = parsed.value
      }
    }

    const unlabeled = metricInherited && !subLabel
    const baseKey = [slug(dept), slug(metric), subLabel ? slug(subLabel) : '']
      .filter(Boolean)
      .join('.')
    const n = (usedKeys.get(baseKey) ?? 0) + 1
    usedKeys.set(baseKey, n)
    const key = n === 1 ? baseKey : `${baseKey}_${n}`

    rows.push({
      key,
      dept,
      metric,
      subLabel: subLabel || null,
      label: subLabel || metric,
      unlabeled,
      format: isPeso ? 'peso' : isPercent ? 'percent' : 'count',
      values,
      sheetYearTotals,
      remarks: remarks || null,
    })
  }
  return rows
}

// -- Reconciliation warnings (informational, never fatal) -------------------

function reconcile(rows) {
  const warnings = []
  for (const row of rows) {
    if (row.format !== 'count') continue // percent/peso totals aren't sums
    for (const [year, sheetTotal] of Object.entries(row.sheetYearTotals)) {
      const observed = Object.entries(row.values)
        .filter(([ym]) => ym.startsWith(`${year}-`))
        .map(([, v]) => v)
      if (observed.length === 0) continue
      const computed = observed.reduce((a, b) => a + b, 0)
      if (computed !== sheetTotal) {
        warnings.push(
          `  ${row.key} ${year}: computed ${computed} vs sheet Total ${sheetTotal}` +
            (year === '2024' ? ' (expected — the 2024 mid-block Total only covers Jan–Sep)' : ''),
        )
      }
    }
  }
  return warnings
}

// -- Emit -------------------------------------------------------------------

function emit(rows) {
  const exportedAt = /(\d{4}-\d{2}-\d{2})/.exec(path.basename(CSV_PATH))?.[1] ?? null
  const lines = []
  lines.push('// GENERATED by scripts/generate-kpi-sheet-data.mjs — do not hand-edit.')
  lines.push('// Source: the "DEPARTMENTAL KPI\'S" tab of the owner\'s KPI spreadsheet')
  lines.push('// (scripts/fixtures/departmental-kpis.csv). Re-export + re-run to refresh;')
  lines.push('// the command is in the generator header.')
  lines.push('//')
  lines.push('// Client-safe: plain data, no imports.')
  lines.push('')
  lines.push('export type KpiSheetFormat = \'count\' | \'percent\' | \'peso\'')
  lines.push('')
  lines.push('export type KpiSheetRow = {')
  lines.push('  /** Stable row id: dept.metric[.sub][_n] — the registry key. */')
  lines.push('  key: string')
  lines.push('  /** Department label exactly as the sheet spells it. */')
  lines.push('  dept: string')
  lines.push('  /** Metric label (merged-cell forward-filled). */')
  lines.push('  metric: string')
  lines.push('  /** Sub-row label, or null for a single-line metric. */')
  lines.push('  subLabel: string | null')
  lines.push('  /** Display label: subLabel when present, else metric. */')
  lines.push('  label: string')
  lines.push('  /** True when the sheet itself gives this row no name at all. */')
  lines.push('  unlabeled: boolean')
  lines.push('  format: KpiSheetFormat')
  lines.push('  /** Encoded cells only, keyed \'YYYY-MM\'. Absent month = never encoded')
  lines.push('   *  (a dash on screen) — an explicit sheet zero IS present as 0. */')
  lines.push('  values: Record<string, number>')
  lines.push('  /** The sheet\'s own printed year-Total cells — fallback display for')
  lines.push('   *  rows encoded ONLY there (Grand Total Permanent Out). */')
  lines.push('  sheetYearTotals: Record<string, number>')
  lines.push('  remarks: string | null')
  lines.push('}')
  lines.push('')
  lines.push('/** Years the sheet covers, in display order. */')
  lines.push('export const KPI_SHEET_YEARS = [2023, 2024, 2025, 2026] as const')
  lines.push('')
  lines.push(`export const KPI_SHEET_EXPORTED_AT = ${JSON.stringify(exportedAt ?? '2026-08-18')}`)
  lines.push('')
  lines.push('export const KPI_SHEET_ROWS: KpiSheetRow[] = [')
  for (const row of rows) {
    lines.push(`  ${JSON.stringify(row)},`)
  }
  lines.push(']')
  lines.push('')
  return lines.join('\n')
}

// -- Main -------------------------------------------------------------------

function main() {
  const csvText = fs.readFileSync(CSV_PATH, 'utf8')
  const rows = parseKpiSheet(csvText)

  const years = new Set()
  let cellCount = 0
  for (const row of rows) {
    for (const ym of Object.keys(row.values)) { years.add(ym.slice(0, 4)); cellCount++ }
  }
  console.log(`${rows.length} rows, ${cellCount} encoded cells, years ${[...years].sort().join(' ')}`)
  console.log(`departments: ${[...new Set(rows.map((r) => r.dept))].join(' · ')}`)

  const warnings = reconcile(rows)
  if (warnings.length) {
    console.log(`\n${warnings.length} year-total reconciliation notes:`)
    for (const w of warnings) console.log(w)
  }

  if (DRY_RUN) {
    for (const row of rows) {
      const monthCount = Object.keys(row.values).length
      console.log(`  ${row.key}  [${row.format}] ${monthCount} cells${row.unlabeled ? ' (unlabeled)' : ''}`)
    }
  } else {
    fs.writeFileSync(OUT_PATH, emit(rows))
    console.log(`\nwrote ${path.relative(ROOT, OUT_PATH)}`)
  }
}

if (import.meta.url === `file://${process.argv[1]}`) main()
