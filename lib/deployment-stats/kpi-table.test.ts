import { describe, it, expect } from 'vitest'
import { aggregateYearThrough, buildKpiColumns, buildKpiTable, formatKpiValue, kpiFirstLine, yearAggregate, kpiCsvRows, kpiCsvColumns } from './kpi-table'
import { buildKpiAppMonthly } from './kpi-app-fill'
import { KPI_ROW_META, KPI_DEPARTMENTS, KPI_APP_DATA, APP_DATA_META, UNDOCUMENTED_META, kpiRowMeta } from './kpi-rows'
import { KPI_SHEET_ROWS, KPI_SHEET_YEARS, type KpiSheetRow } from './kpi-sheet-data'

function findRow(key: string) {
  for (const section of buildKpiTable().sections) {
    const row = section.rows.find((r) => r.key === key)
    if (row) return row
  }
  throw new Error(`row ${key} not built`)
}

function cell(key: string, colKey: string): number | null {
  const table = buildKpiTable()
  const idx = table.columns.findIndex((c) => c.key === colKey)
  expect(idx).toBeGreaterThanOrEqual(0)
  return findRow(key).cells[idx]?.value ?? null
}

describe('registry ↔ generated data consistency (the re-import drift alarm)', () => {
  const dataKeys = new Set(KPI_SHEET_ROWS.map((r) => r.key))

  it('every registry key matches a generated row — a stale key means the sheet was re-imported with renamed/reordered rows and the registry must follow', () => {
    const stale = Object.keys(KPI_ROW_META).filter((k) => !dataKeys.has(k))
    expect(stale).toEqual([])
  })

  it('every generated row is documented in the registry', () => {
    const undocumented = KPI_SHEET_ROWS.filter((r) => !(r.key in KPI_ROW_META)).map((r) => r.key)
    expect(undocumented).toEqual([])
  })

  it('every row has a non-empty source explanation', () => {
    for (const key of Object.keys(KPI_ROW_META)) {
      expect(kpiRowMeta(key).source.length, key).toBeGreaterThan(20)
    }
  })

  it('every sheet department is in the registry order list', () => {
    const known = new Set(KPI_DEPARTMENTS.map((d) => d.dept))
    for (const row of KPI_SHEET_ROWS) expect(known.has(row.dept), row.dept).toBe(true)
  })

  it('every row has an app-data readiness classification, and none are stale', () => {
    const undocumented = KPI_SHEET_ROWS.filter((r) => !(r.key in KPI_APP_DATA)).map((r) => r.key)
    expect(undocumented).toEqual([])
    const stale = Object.keys(KPI_APP_DATA).filter((k) => !dataKeys.has(k))
    expect(stale).toEqual([])
  })
})

describe('app-data readiness badges (the automation roadmap)', () => {
  it('classifies the known cases honestly', () => {
    expect(findRow('hr.active_guards').appData).toBe('auto')
    expect(findRow('hr.applied.total_gds').appData).toBe('manual_entry')
    expect(findRow('deployment.expired_201.nbi').appData).toBe('auto')
    expect(findRow('accounting.gdheads_sold').appData).toBe('records_only')
    expect(findRow('discipline.labor').appData).toBe('none')
  })

  it('every classification level is actually in use', () => {
    const used = new Set(Object.values(KPI_APP_DATA))
    for (const level of Object.keys(APP_DATA_META)) expect(used.has(level as never), level).toBe(true)
  })

  it('CSV carries the readiness label', () => {
    const table = buildKpiTable()
    const cols = kpiCsvColumns(table)
    expect(cols.some((c) => c.key === 'appData' && c.label === 'App data')).toBe(true)
    const active = kpiCsvRows(table).find((r) => r.row === 'Active Guards')!
    expect(active.appData).toBe('App-computed')
  })
})

describe('buildKpiColumns', () => {
  it('emits 12 months + 1 total per year, in year order', () => {
    const columns = buildKpiColumns()
    expect(columns).toHaveLength(KPI_SHEET_YEARS.length * 13)
    expect(columns[0]).toEqual({ kind: 'month', year: 2023, month: 1, key: '2023-01' })
    expect(columns[12]).toEqual({ kind: 'total', year: 2023, key: '2023-total' })
    expect(columns[columns.length - 1]).toEqual({ kind: 'total', year: 2026, key: '2026-total' })
  })
})

describe('parser spot checks against the sheet (guards the generator quirks)', () => {
  it('plain 2023 cell: HR Forwarded to Predepo Jan 2023 = 75', () => {
    expect(cell('hr.forwarded_to_predepo', '2023-01')).toBe(75)
  })

  it('JUL* footnote column parses as 2024 July: Resigned Desirable = 19', () => {
    expect(cell('discipline.resigned.desirable', '2024-07')).toBe(19)
  })

  it('duplicated 2024 SEP columns dedupe to the later block: Resigned Desirable = 14, Forwarded (blank in first block) = 61', () => {
    expect(cell('discipline.resigned.desirable', '2024-09')).toBe(14)
    expect(cell('hr.forwarded_to_predepo', '2024-09')).toBe(61)
  })

  it('thousands separators and peso cells parse: 7th Day Duty frequency Jun 2024 = 3391, 30% cost = ₱1,017,300', () => {
    expect(cell('management.7th_day_duty.a_frequency', '2024-06')).toBe(3391)
    expect(cell('management.7th_day_duty.30_cost', '2024-06')).toBe(1017300)
    expect(findRow('management.7th_day_duty.30_cost').format).toBe('peso')
  })

  it('percent rows parse as numbers with percent format: Turnover (old) Jan 2023 = 61', () => {
    expect(cell('discipline.turnover_old_formula', '2023-01')).toBe(61)
    expect(findRow('discipline.turnover_old_formula').format).toBe('percent')
  })

  it('a blank cell is null, never zero: Expired 201 NBI has no values at all', () => {
    const row = findRow('deployment.expired_201.nbi')
    expect(row.cells.every((c) => c.value === null)).toBe(true)
  })

  it('explicit sheet zeros survive: Unmanned Post 12 Hours Jan 2023 = 0', () => {
    expect(cell('deployment.unmanned_post.12_hours', '2023-01')).toBe(0)
  })

  it('negative values survive: IDOF Total Feb 2024 = -24', () => {
    expect(cell('deployment.idof.total', '2024-02')).toBe(-24)
  })
})

describe('year totals', () => {
  it('flows sum ALL 12 months of 2024 across the sheet’s split blocks: Forwarded = 889 (not the stale printed 706)', () => {
    expect(cell('hr.forwarded_to_predepo', '2024-total')).toBe(889)
  })

  it('stocks average: Demand 4:1 2026 = 149 (reproduces the sheet’s own Diff figure)', () => {
    expect(cell('deployment.demand.4_1', '2026-total')).toBe(149)
    expect(findRow('deployment.demand.4_1').agg).toBe('avg')
  })

  it('a year with no encoded months is null, not 0: Backout 2026 covers Jan–Apr, so 2025 total exists and 2023 total = 81?  — use Losses 2025/2026 instead', () => {
    expect(cell('operations.losses', '2025-total')).toBeNull()
    expect(cell('operations.losses', '2026-total')).toBeNull()
  })

  it('a row encoded ONLY in the printed Total column falls back to it, flagged: Grand Total Permanent Out 2024 = 714', () => {
    const table = buildKpiTable()
    const idx = table.columns.findIndex((c) => c.key === '2024-total')
    const row = findRow('discipline.grand_total_permanent_out')
    expect(row.cells[idx]).toEqual({ value: 714, sheetPrinted: true })
    const idx25 = table.columns.findIndex((c) => c.key === '2025-total')
    expect(row.cells[idx25]).toEqual({ value: 742, sheetPrinted: true })
  })

  it('yearAggregate averages over observed months only', () => {
    const row: KpiSheetRow = {
      key: 'x', dept: 'HR', metric: 'X', subLabel: null, label: 'X', unlabeled: false,
      format: 'count', values: { '2023-01': 10, '2023-03': 20 }, sheetYearTotals: {}, remarks: null,
    }
    expect(yearAggregate(row, 'avg', 2023)).toBe(15)
    expect(yearAggregate(row, 'sum', 2023)).toBe(30)
    expect(yearAggregate(row, 'sum', 2024)).toBeNull()
  })
})

describe('table structure', () => {
  it('sections follow the registry department order', () => {
    const depts = buildKpiTable().sections.map((s) => s.dept)
    expect(depts).toEqual(['HR', 'Deployment', 'Discipline', 'Accounting', 'Operations', 'Management'])
  })

  it('multi-row metrics carry a group header on their first row only', () => {
    const deployment = buildKpiTable().sections.find((s) => s.dept === 'Deployment')!
    const unmanned = deployment.rows.filter((r) => r.key.startsWith('deployment.unmanned_post'))
    expect(unmanned[0].groupLabel).toBe('Unmanned Post')
    expect(unmanned.slice(1).every((r) => r.groupLabel === undefined)).toBe(true)
  })

  it('single-row metrics have no group header and no indent', () => {
    const backout = findRow('deployment.backout')
    expect(backout.groupLabel).toBeUndefined()
    expect(backout.indent).toBe(0)
  })

  it('unlabeled sheet rows render a placeholder label and indent', () => {
    const row = findRow('hr.lack_pre_orientation')
    expect(row.label).toBe('(unlabeled in sheet)')
    expect(row.unlabeled).toBe(true)
    expect(row.indent).toBe(1)
  })

  it('a row the registry does not know still builds, marked undocumented (re-import safety)', () => {
    const extra: KpiSheetRow = {
      key: 'hr.brand_new_row', dept: 'HR', metric: 'Brand New Row', subLabel: null,
      label: 'Brand New Row', unlabeled: false, format: 'count',
      values: { '2026-01': 5 }, sheetYearTotals: {}, remarks: null,
    }
    const table = buildKpiTable([...KPI_SHEET_ROWS, extra])
    const row = table.sections.find((s) => s.dept === 'HR')!.rows.find((r) => r.key === extra.key)!
    expect(row.undocumented).toBe(true)
    expect(row.source).toBe(UNDOCUMENTED_META.source)
  })

  it('remarks survive: Gdheads (sold) carries "Ongoing update"', () => {
    expect(findRow('accounting.gdheads_sold').remarks).toBe('Ongoing update')
  })
})

describe('CSV export', () => {
  it('one row per metric row, chronological columns, source text last', () => {
    const table = buildKpiTable()
    const rows = kpiCsvRows(table)
    const cols = kpiCsvColumns(table)
    expect(rows).toHaveLength(table.sections.reduce((n, s) => n + s.rows.length, 0))
    expect(cols[0]).toEqual({ key: 'dept', label: 'Department' })
    expect(cols[cols.length - 1]).toEqual({ key: 'source', label: 'Data source' })
    const forwarded = rows.find((r) => r.row === 'Forwarded to Predepo')!
    expect(forwarded['2023-01']).toBe(75)
    expect(forwarded['2024-total']).toBe(889)
    expect(String(forwarded.source)).toContain('pre-deployment')
  })
})

// ── Monthly auto-fill merge (owner ruling 2026-08-24: sheet always wins) ─────

import type { KpiAppMonthly } from './kpi-app-fill'

/** A realistic fill fixture: app rollups as of an Aug 24 page load. */
const FILL: KpiAppMonthly = {
  values: {
    'discipline.suspended': { '2026-06': 45, '2026-07': 50 },
    'discipline.resigned.total': { '2026-06': 29, '2026-07': 44 },
    'discipline.dismissed.total': { '2026-06': 18, '2026-07': 52 },
    'discipline.awol_permanent': { '2026-06': 17, '2026-07': 21 },
    'deployment.beyond_12_hours_duty.total': { '2026-05': 917, '2026-06': 1233, '2026-07': 1596 },
    'deployment.net_movement.deployed_new_reapply': { '2026-06': 54, '2026-07': 98 },
    'deployment.net_movement.back_to_duty': { '2026-06': 349, '2026-07': 273 },
    'deployment.net_movement.temp_perm_out': { '2026-06': 416, '2026-07': 418 },
    'deployment.net_movement.idof_total': { '2026-06': -2, '2026-07': 8 },
    'hr.active_guards': { '2026-05': 1995, '2026-06': 1993, '2026-07': 1975 },
  },
  mtd: { 'discipline.suspended': 12, 'discipline.resigned.total': 5 },
  mtdMonth: '2026-08',
  lastElapsedMonth: '2026-07',
}

function findFilledRow(key: string) {
  const table = buildKpiTable(KPI_SHEET_ROWS, FILL)
  for (const section of table.sections) {
    const row = section.rows.find((r) => r.key === key)
    if (row) return { table, row }
  }
  throw new Error(`row ${key} not built`)
}

function filledCell(key: string, colKey: string) {
  const { table, row } = findFilledRow(key)
  const idx = table.columns.findIndex((c) => c.key === colKey)
  expect(idx).toBeGreaterThanOrEqual(0)
  return row.cells[idx]
}

describe('auto-fill merge', () => {
  it('fills blank months from the app, marked source app', () => {
    expect(filledCell('discipline.suspended', '2026-06')).toEqual({ value: 45, source: 'app' })
    expect(filledCell('discipline.suspended', '2026-07')).toEqual({ value: 50, source: 'app' })
  })

  it('sheet always wins where encoded — the app value rides along for the lens', () => {
    const jun = filledCell('discipline.resigned.total', '2026-06')
    expect(jun.value).toBe(35) // the sheet's number
    expect(jun.source).toBe('sheet')
    expect(jun.appValue).toBe(29)
  })

  it('an explicit sheet 0 is NOT overwritten (the May formula artifact stays)', () => {
    const may = filledCell('deployment.beyond_12_hours_duty.total', '2026-05')
    expect(may.value).toBe(0)
    expect(may.source).toBe('sheet')
    expect(may.appValue).toBe(917)
  })

  it('the current month renders as a provisional month-to-date preview', () => {
    const aug = filledCell('discipline.suspended', '2026-08')
    expect(aug).toEqual({ value: 12, source: 'app', provisional: true })
  })

  it('provisional cells are excluded from year totals', () => {
    // Sheet Jan–May (38+65+60+74+68=305) + app Jun/Jul (45+50) = 400; the
    // Aug MTD 12 must NOT be inside.
    expect(filledCell('discipline.suspended', '2026-total').value).toBe(400)
  })

  it('different-unit rows split the mixed year total instead of blending', () => {
    const total = filledCell('deployment.beyond_12_hours_duty.total', '2026-total')
    expect(total.value).toBe(1771) // sheet era Jan–May (617+587+320+247+0)
    expect(total.appEraValue).toBe(2829) // app era Jun+Jul (1233+1596)
  })

  it('comparable rows blend sheet and app months in one total', () => {
    // Resigned 2026: sheet Jan–Jul (54+37+43+49+53+35+36=307) + nothing app
    // (sheet won Jun/Jul) — but suspended above already proves blending; here
    // prove the sheet-won months did not double-count.
    expect(filledCell('discipline.resigned.total', '2026-total').value).toBe(307)
  })

  it('grand total permanent out derives monthly history from its sibling rows', () => {
    expect(filledCell('discipline.grand_total_permanent_out', '2026-01')).toEqual({ value: 127, source: 'derived' })
    expect(filledCell('discipline.grand_total_permanent_out', '2026-06')).toEqual({ value: 84, source: 'derived' })
  })

  it("net movement total fills from the sheet's own arithmetic over merged sub-rows", () => {
    // Jun: 54 + 349 − 416 − (−2) = −11 (sub-rows app-filled).
    expect(filledCell('deployment.net_movement.total', '2026-06')).toEqual({ value: -11, source: 'derived' })
    // Jan: sheet won (−51); the derived value matches it exactly — the lens
    // rides along as proof the arithmetic is the sheet's own.
    const jan = filledCell('deployment.net_movement.total', '2026-01')
    expect(jan.value).toBe(-51)
    expect(jan.appValue).toBe(-51)
  })

  it('turnover fills from Mar 2026 with the documented formula', () => {
    // Grand totals Jan 127 / Feb 63 / Mar 83 (derived from sheet rows) →
    // (127+63+83)/3×12 ÷ month-end active 1,935 × 100 = 56.4.
    expect(filledCell('discipline.turnover_new_formula', '2026-03')).toEqual({ value: 56.4, source: 'derived' })
  })

  it('turnover history stays sheet-only but the lens shows the formula drift', () => {
    const may25 = filledCell('discipline.turnover_new_formula', '2025-05')
    expect(may25.value).toBe(45) // sheet
    expect(may25.source).toBe('sheet')
    expect(may25.appValue).toBe(50) // our formula — the drift to investigate
    // And a 2025 blank month must NOT fill (before fillFrom 2026-03).
    expect(filledCell('discipline.turnover_old_formula', '2025-05').source).toBeUndefined()
  })

  it('flags rows the department is still hand-encoding inside the fill window', () => {
    expect(findFilledRow('discipline.resigned.total').row.wastedEffort).toBe(true) // sheet has Jun–Jul
    expect(findFilledRow('discipline.suspended').row.wastedEffort).toBe(false) // sheet stops May
  })

  it('reports filledThrough from the cells that actually landed', () => {
    expect(findFilledRow('discipline.suspended').row.filledThrough).toBe('2026-07')
    expect(findFilledRow('discipline.resigned.total').row.filledThrough).toBeNull() // sheet won everywhere
  })

  it('without fill data the table carries no fill clock and no app cells', () => {
    const table = buildKpiTable()
    expect(table.fill).toBeUndefined()
    for (const section of table.sections) {
      for (const row of section.rows) {
        for (const c of row.cells) {
          expect(c.source === 'app' || c.source === 'derived').toBe(false)
          expect(c.provisional).toBeUndefined()
        }
      }
    }
  })

  it('CSV in lens mode adds app + Δ columns and never exports provisional cells', () => {
    const table = buildKpiTable(KPI_SHEET_ROWS, FILL)
    const columns = kpiCsvColumns(table, { lens: true })
    expect(columns.some((c) => c.key === '2026-06:app')).toBe(true)
    expect(columns.some((c) => c.key === '2026-total:app')).toBe(false) // months only

    const rows = kpiCsvRows(table, { lens: true })
    const resigned = rows.find((r) => r.row === 'Total' && r.metric === 'Resigned')!
    expect(resigned['2026-06']).toBe(35)
    expect(resigned['2026-06:app']).toBe(29)
    expect(resigned['2026-06:diff']).toBe(-6)

    const suspended = rows.find((r) => r.metric === 'Suspended')!
    expect(suspended['2026-08']).toBeNull() // provisional MTD not exported
  })
})

// ── Weekly-import estimates (design 2026-10-30, D7/D8): ≈ and provisional ───

describe('formatKpiValue', () => {
  const count = { format: 'count', agg: 'sum' } as const
  const countAvg = { format: 'count', agg: 'avg' } as const
  const percent = { format: 'percent', agg: 'avg' } as const
  const peso = { format: 'peso', agg: 'sum' } as const

  it('exact cells look exactly as they always did (2 dp max, grouped, % and ₱)', () => {
    expect(formatKpiValue(12.37, count)).toBe('12.37')
    expect(formatKpiValue(170.75, countAvg)).toBe('170.75')
    expect(formatKpiValue(1234, count)).toBe('1,234')
    expect(formatKpiValue(19, percent)).toBe('19%')
    expect(formatKpiValue(1017300, peso)).toBe('₱1,017,300')
    expect(formatKpiValue(null, count)).toBe('—')
    expect(formatKpiValue(null, count, true)).toBe('—')
  })

  it('an estimated count rounds half-up to a whole number and reads ≈', () => {
    expect(formatKpiValue(12.37, count, true)).toBe('≈12')
    expect(formatKpiValue(12.5, count, true)).toBe('≈13')
    expect(formatKpiValue(12.4999, count, true)).toBe('≈12')
    expect(formatKpiValue(0.4, count, true)).toBe('≈0')
    expect(formatKpiValue(1234.5, count, true)).toBe('≈1,235')
  })

  it('negatives round half away from zero, and nothing reads ≈-0', () => {
    expect(formatKpiValue(-3.5, count, true)).toBe('≈-4')
    expect(formatKpiValue(-11.2, count, true)).toBe('≈-11')
    expect(formatKpiValue(-0.2, count, true)).toBe('≈0')
  })

  it('averages and percentages keep the one decimal ≈ cells show everywhere', () => {
    expect(formatKpiValue(100.6667, countAvg, true)).toBe('≈100.7')
    expect(formatKpiValue(56.45, percent, true)).toBe('≈56.5%')
    expect(formatKpiValue(56, percent, true)).toBe('≈56%')
  })

  it('pesos round to whole pesos and keep the ₱ inside the ≈', () => {
    expect(formatKpiValue(1234.6, peso, true)).toBe('≈₱1,235')
  })
})

describe('≈ and provisional marks on the KPI grid', () => {
  // A fixture as of 15 Oct: Aug/Sep are filled months, Oct is the month-to-date preview.
  const FILL_EST: KpiAppMonthly = {
    values: {
      'discipline.suspended': { '2026-06': 45.4, '2026-07': 50, '2026-08': 41, '2026-09': 39 },
      'discipline.resigned.total': { '2026-06': 29.4, '2026-08': 30, '2026-09': 26 },
      'discipline.dismissed.total': { '2026-08': 20, '2026-09': 18 },
      'discipline.awol_permanent': { '2026-08': 11.6, '2026-09': 9 },
      'deployment.net_movement.deployed_new_reapply': { '2026-06': 54, '2026-07': 98 },
      'deployment.net_movement.back_to_duty': { '2026-06': 349, '2026-07': 273 },
      'deployment.net_movement.temp_perm_out': { '2026-06': 416, '2026-07': 418.3 },
      'deployment.net_movement.idof_total': { '2026-06': -2, '2026-07': 8 },
      'hr.active_guards': { '2026-05': 1995, '2026-06': 1993, '2026-07': 1975, '2026-08': 1960, '2026-09': 1950 },
    },
    mtd: { 'discipline.suspended': 7.5 },
    estimated: {
      'discipline.suspended': { '2026-06': true },
      'discipline.resigned.total': { '2026-06': true },
      'discipline.awol_permanent': { '2026-08': true },
      'deployment.net_movement.temp_perm_out': { '2026-07': true },
    },
    mtdEstimated: { 'discipline.suspended': true },
    awaitingMonths: { '2026-09': true, '2026-10': true },
    mtdMonth: '2026-10',
    lastElapsedMonth: '2026-09',
  }
  const table = buildKpiTable(KPI_SHEET_ROWS, FILL_EST)
  const at = (rowKey: string, colKey: string) => {
    const row = table.sections.flatMap((sec) => sec.rows).find((r) => r.key === rowKey)!
    return row.cells[table.columns.findIndex((c) => c.key === colKey)]
  }

  it('an app-filled month an estimate touches is flagged and keeps its fraction; exact neighbours stay exactly as they were', () => {
    expect(at('discipline.suspended', '2026-06')).toEqual({ value: 45.4, source: 'app', estimated: true })
    expect(at('discipline.suspended', '2026-07')).toEqual({ value: 50, source: 'app' })
  })

  it('the month-to-date preview carries its own flag, plus the awaiting mark', () => {
    expect(at('discipline.suspended', '2026-10')).toEqual({
      value: 7.5,
      source: 'app',
      provisional: true,
      estimated: true,
      awaiting: true,
    })
  })

  it('a sheet-encoded cell is never ≈; only the lens app value is, on the side', () => {
    const jun = at('discipline.resigned.total', '2026-06')
    expect(jun).toMatchObject({ value: 35, source: 'sheet', appValue: 29.4, appEstimated: true })
    expect(jun.estimated).toBeUndefined()
    const jul = at('discipline.resigned.total', '2026-07')
    expect(jul.estimated).toBeUndefined()
    expect(jul.appEstimated).toBeUndefined()
  })

  it('a year total inherits ≈ from any app month inside it, and keeps the unrounded sum', () => {
    // sheet Jan–May 305 + app Jun 45.4 + Jul 50 + Aug 41 + Sep 39 = 480.4
    expect(at('discipline.suspended', '2026-total')).toMatchObject({ value: 480.4, estimated: true })
    // a year made only of sheet and exact app months stays exact
    expect(at('hr.active_guards', '2026-total').estimated).toBeUndefined()
    expect(at('discipline.suspended', '2025-total').estimated).toBeUndefined()
  })

  it('derived values inherit ≈ when any input is estimated (flag, not sign)', () => {
    // grand total = resigned + dismissed + awol; Aug's awol is ≈ → Aug is ≈, Sep (all exact) is not
    expect(at('discipline.grand_total_permanent_out', '2026-08')).toMatchObject({ value: 61.6, source: 'derived', estimated: true })
    expect(at('discipline.grand_total_permanent_out', '2026-09').estimated).toBeUndefined()
    // net movement Jul reads the ≈ temp/perm out; Jun reads only exact inputs
    expect(at('deployment.net_movement.total', '2026-07')).toMatchObject({ source: 'derived', estimated: true })
    expect(at('deployment.net_movement.total', '2026-06').estimated).toBeUndefined()
  })

  it('a derived value that reads many months stays ≈ for every month that includes an estimated one', () => {
    // turnover = year-to-date exits over headcount: Aug includes the ≈ Aug grand total, and so does Sep (YTD)
    expect(at('discipline.turnover_new_formula', '2026-08').estimated).toBe(true)
    expect(at('discipline.turnover_new_formula', '2026-09').estimated).toBe(true)
    // Jul's year-to-date exits are all sheet-derived (exact)
    expect(at('discipline.turnover_new_formula', '2026-07').estimated).toBeUndefined()
  })

  it('a month with an awaiting day marks the import-sensitive app cells provisional, and only those', () => {
    expect(at('discipline.suspended', '2026-09')).toMatchObject({ source: 'app', awaiting: true })
    expect(at('discipline.suspended', '2026-08').awaiting).toBeUndefined()
    // a snapshot is not spread by an import — never awaiting
    expect(at('hr.active_guards', '2026-09').awaiting).toBeUndefined()
    // a sheet-encoded cell is the department's own number
    expect(at('discipline.resigned.total', '2026-09').awaiting).toBe(true) // sheet is blank in Sep → app fills it
    expect(at('discipline.resigned.total', '2026-07').awaiting).toBeUndefined()
  })

  it('derived cells and year totals inherit provisional from what they read', () => {
    expect(at('discipline.grand_total_permanent_out', '2026-09').awaiting).toBe(true)
    expect(at('discipline.grand_total_permanent_out', '2026-08').awaiting).toBeUndefined()
    expect(at('discipline.suspended', '2026-total').awaiting).toBe(true)
    expect(at('hr.active_guards', '2026-total').awaiting).toBeUndefined()
  })

  it('the month-to-date derived preview inherits both marks from its inputs', () => {
    const mtdFill: KpiAppMonthly = {
      ...FILL_EST,
      mtd: {
        'deployment.net_movement.deployed_new_reapply': 10,
        'deployment.net_movement.back_to_duty': 40.25,
        'deployment.net_movement.temp_perm_out': 30,
        'deployment.net_movement.idof_total': 1,
      },
      mtdEstimated: { 'deployment.net_movement.back_to_duty': true },
    }
    const t = buildKpiTable(KPI_SHEET_ROWS, mtdFill)
    const row = t.sections.flatMap((sec) => sec.rows).find((r) => r.key === 'deployment.net_movement.total')!
    const oct = row.cells[t.columns.findIndex((c) => c.key === '2026-10')]
    expect(oct).toEqual({ value: 19.25, source: 'derived', provisional: true, estimated: true, awaiting: true })
  })

  it('a mixed-era total on a different-unit row marks only its app-era aggregate', () => {
    const mixed: KpiAppMonthly = {
      ...FILL_EST,
      values: { 'deployment.beyond_12_hours_duty.total': { '2026-06': 1233.4, '2026-07': 1596 } },
      estimated: { 'deployment.beyond_12_hours_duty.total': { '2026-06': true } },
      awaitingMonths: {},
    }
    const t = buildKpiTable(KPI_SHEET_ROWS, mixed)
    const row = t.sections.flatMap((sec) => sec.rows).find((r) => r.key === 'deployment.beyond_12_hours_duty.total')!
    const total = row.cells[t.columns.findIndex((c) => c.key === '2026-total')]
    expect(total.value).toBe(1771) // sheet era, exact
    expect(total.estimated).toBeUndefined()
    expect(total.appEraValue).toBe(2829.4)
    expect(total.appEraEstimated).toBe(true)
  })

  it('without awaiting months nothing is provisional, and exact fills look exactly as before', () => {
    const quiet = buildKpiTable(KPI_SHEET_ROWS, { ...FILL_EST, awaitingMonths: undefined })
    for (const section of quiet.sections) {
      for (const row of section.rows) for (const c of row.cells) expect(c.awaiting).toBeUndefined()
    }
  })

  it('CSV rounds ≈ values to the display precision and flags them in a companion column that appears only where needed', () => {
    const rows = kpiCsvRows(table)
    const cols = kpiCsvColumns(table)
    const suspended = rows.find((r) => r.metric === 'Suspended')!
    expect(suspended['2026-06']).toBe(45) // 45.4 → ≈45
    expect(suspended['2026-06:flag']).toBe('estimated')
    expect(suspended['2026-09:flag']).toBe('provisional (awaiting import)')
    expect(suspended['2026-07:flag']).toBeUndefined()
    expect(cols.some((c) => c.key === '2026-06:flag')).toBe(true)
    expect(cols.some((c) => c.key === '2026-04:flag')).toBe(false)
    // no estimate or awaiting anywhere → the CSV shape is exactly what it was
    expect(kpiCsvColumns(buildKpiTable(KPI_SHEET_ROWS, FILL)).some((c) => c.key.endsWith(':flag'))).toBe(false)
  })
})

describe('coverageKeys on built rows', () => {
  it('defaults from the fill def terms, deduped through coverageChipKeys', () => {
    const table = buildKpiTable(KPI_SHEET_ROWS) // no fill needed — defaulting is unconditional
    const rows = table.sections.flatMap((s) => s.rows)
    const unmanned = rows.find((r) => r.key === 'deployment.unmanned_post.12_hours')
    // Fill def terms → ['unmanned_post'], which carries a coverage caveat.
    expect(unmanned?.coverageKeys).toEqual(['unmanned_post'])
    const noFill = rows.find((r) => r.key === 'operations.losses')
    expect(noFill?.coverageKeys).toEqual([])
  })

  it('a fill def whose coverage entry is clean (quality full, no note) resolves to no badges', () => {
    const table = buildKpiTable(KPI_SHEET_ROWS)
    const rows = table.sections.flatMap((s) => s.rows)
    // Fill def terms → ['lacking_relievers_4_1'] — verified in coverage.ts to
    // be quality 'full' with no `note`, so coverageChipKeys filters it out.
    const demand = rows.find((r) => r.key === 'deployment.demand.4_1')
    expect(demand?.coverageKeys).toEqual([])
  })

  it('explicit overrides on derived headline rows carry their ingredients’ badges', () => {
    const table = buildKpiTable(KPI_SHEET_ROWS)
    const rows = table.sections.flatMap((s) => s.rows)
    // net_movement.total overrides to ['movement_in', 'movement_out'] — both
    // quality 'full' but with DIFFERENT note text (movement_in's note names
    // the sheet-era vocabulary parenthetically; movement_out's doesn't), so
    // their (quality, note) signatures differ and coverageChipKeys keeps both.
    const netTotal = rows.find((r) => r.key === 'deployment.net_movement.total')
    expect(netTotal?.coverageKeys).toEqual(['movement_in', 'movement_out'])
    // grand_total_permanent_out overrides to ['resigned', 'dismissed',
    // 'awol_notice'] — resigned/dismissed are quality 'full' with distinct
    // notes, awol_notice is quality 'partial' with its own note: three
    // distinct signatures, so coverageChipKeys keeps all three.
    const grandTotal = rows.find((r) => r.key === 'discipline.grand_total_permanent_out')
    expect(grandTotal?.coverageKeys).toEqual(['resigned', 'dismissed', 'awol_notice'])
  })
})

describe('Expired 201 rows filled from the expired-documents history', () => {
  const history = [
    { month: '2026-01', doc_key: 'nbi_clearance', expired_count: 100 },
    { month: '2026-02', doc_key: 'nbi_clearance', expired_count: 200 },
    { month: '2026-03', doc_key: 'nbi_clearance', expired_count: 300 },
  ]
  const fill = buildKpiAppMonthly([], [], '2026-04-15', history)
  const table = buildKpiTable(KPI_SHEET_ROWS, fill)
  const nbi = table.sections.flatMap((s) => s.rows).find((r) => r.key === 'deployment.expired_201.nbi')!
  const cellAt = (key: string) => nbi.cells[table.columns.findIndex((c) => c.key === key)]

  it('lands app-sourced month cells (the sheet is blank); the current month is a provisional zero preview', () => {
    expect(cellAt('2026-01')).toMatchObject({ value: 100, source: 'app' })
    expect(cellAt('2026-03')).toMatchObject({ value: 300, source: 'app' })
    expect(cellAt('2026-04')).toMatchObject({ value: 0, source: 'app', provisional: true })
  })

  it('the year column is a stock level (average of the months), never their sum', () => {
    expect(cellAt('2026-total').value).toBe(200)
  })
})

describe('kpiFirstLine (the one-line description a KPI row shows; the rest sits behind "Details")', () => {
  it('keeps a one-sentence description whole and reports nothing hidden', () => {
    expect(kpiFirstLine('Sum of the 12-hours and partial rows, as the sheet printed it.')).toEqual({
      first: 'Sum of the 12-hours and partial rows, as the sheet printed it.',
      more: false,
    })
  })

  it('cuts a multi-sentence description after its first sentence', () => {
    expect(kpiFirstLine('Applicants HR forwarded to pre-deployment that month. The Daily Report carries a daily series.')).toEqual({
      first: 'Applicants HR forwarded to pre-deployment that month.',
      more: true,
    })
  })

  it('does not split on a full stop inside brackets, before a lower-case word or a number', () => {
    // "#REF! formula" (lower case follows) and "(the 4th notice. Then ...)" (inside brackets) are not sentence ends
    expect(kpiFirstLine('A broken #REF! formula stays in one sentence. Second.', 200).first).toBe(
      'A broken #REF! formula stays in one sentence.',
    )
    expect(kpiFirstLine('Guards (counted e.g. 3. Then 4) per HR. Second.', 200).first).toBe('Guards (counted e.g. 3. Then 4) per HR.')
    expect(kpiFirstLine('Ledger no. 5 is the total.', 200)).toEqual({ first: 'Ledger no. 5 is the total.', more: false })
  })

  it('shortens a long first sentence at a word boundary with an ellipsis, and says there is more', () => {
    const long =
      "Relievers still lacking at this guard-to-reliever ratio — Deployment's demand figure, a monthly level (year column averages it)."
    const { first, more } = kpiFirstLine(long, 60)
    expect(more).toBe(true)
    expect(first.endsWith('…')).toBe(true)
    expect(first.length).toBeLessThanOrEqual(60)
    expect(long.startsWith(first.slice(0, -1).trimEnd())).toBe(true)
    // never ends mid-word
    expect(long.charAt(first.slice(0, -1).trimEnd().length)).toBe(' ')
  })

  it('never yields an empty first line and never loses text: first (minus the ellipsis) is a prefix of the source', () => {
    const rows = buildKpiTable().sections.flatMap((s) => s.rows)
    expect(rows.length).toBeGreaterThan(40)
    for (const r of rows) {
      const { first, more } = kpiFirstLine(r.source)
      expect(first.length, r.key).toBeGreaterThan(10)
      expect(first.length, r.key).toBeLessThanOrEqual(90)
      expect(r.source.startsWith(first.endsWith('…') ? first.slice(0, -1).trimEnd() : first), r.key).toBe(true)
      expect(more, r.key).toBe(first !== r.source)
    }
  })

  it('most rows now need a Details disclosure (the descriptions are multi-sentence), a short one needs none', () => {
    const rows = buildKpiTable().sections.flatMap((s) => s.rows)
    const withMore = rows.filter((r) => kpiFirstLine(r.source).more)
    expect(withMore.length).toBeGreaterThan(rows.length / 2)
    expect(kpiFirstLine(findRow('deployment.unmanned_post.total').source).more).toBe(false)
  })
})

describe('aggregateYearThrough', () => {
  const sheetRow = (key: string, values: Record<string, number>): KpiSheetRow => ({
    ...KPI_SHEET_ROWS.find((r) => r.key === key)!,
    values,
    sheetYearTotals: {},
  })
  const fill: KpiAppMonthly = {
    values: { 'discipline.suspended': { '2026-02': 20, '2026-03': 30, '2026-10': 40 } },
    mtd: {},
    awaitingMonths: {},
    mtdMonth: '2026-11',
    lastElapsedMonth: '2026-10',
  }
  const rows = [sheetRow('discipline.suspended', { '2026-01': 10 })]
  const table = buildKpiTable(rows, fill)
  const built = table.sections.flatMap((s) => s.rows).find((r) => r.key === 'discipline.suspended')!

  it('without a month bound it is the year total cell, cell for cell', () => {
    const idx = table.columns.findIndex((c) => c.key === '2026-total')
    expect(aggregateYearThrough(built, rows[0], table.columns, 2026)).toEqual(built.cells[idx])
    expect(built.cells[idx].value).toBe(100)
  })

  it('a month bound sums only the months up to it', () => {
    expect(aggregateYearThrough(built, rows[0], table.columns, 2026, 2).value).toBe(30)
    expect(aggregateYearThrough(built, rows[0], table.columns, 2026, 1).value).toBe(10)
  })

  it('a bound before any encoded month is null, and never the sheet-printed whole-year total', () => {
    const printedOnly: KpiSheetRow = { ...rows[0], values: {}, sheetYearTotals: { '2026': 99 } }
    const t = buildKpiTable([printedOnly])
    const b = t.sections.flatMap((s) => s.rows)[0]
    expect(aggregateYearThrough(b, printedOnly, t.columns, 2026)).toEqual({ value: 99, sheetPrinted: true })
    expect(aggregateYearThrough(b, printedOnly, t.columns, 2026, 6)).toEqual({ value: null })
    expect(aggregateYearThrough(b, printedOnly, t.columns, 2026, 12)).toEqual({ value: 99, sheetPrinted: true })
  })
})

describe('buildKpiTable throughYear', () => {
  it('adds a 13-column block per year after the sheet\'s last, up to throughYear', () => {
    const base = buildKpiTable()
    const ext = buildKpiTable(KPI_SHEET_ROWS, undefined, { throughYear: 2027 })
    expect(base.columns).toHaveLength(KPI_SHEET_YEARS.length * 13)
    expect(ext.columns).toHaveLength((KPI_SHEET_YEARS.length + 1) * 13)
    expect(ext.columns.slice(0, base.columns.length)).toEqual(base.columns)
    expect(ext.columns.at(-1)).toEqual({ kind: 'total', year: 2027, key: '2027-total' })
    expect(ext.sections.flatMap((s) => s.rows).every((r) => r.cells.length === ext.columns.length)).toBe(true)
  })

  it('a throughYear inside the sheet\'s years changes nothing', () => {
    expect(buildKpiTable(KPI_SHEET_ROWS, undefined, { throughYear: 2025 })).toEqual(buildKpiTable())
  })

  it('app-fills the added year; sheet cells stay empty there', () => {
    const fill: KpiAppMonthly = {
      values: { 'discipline.suspended': { '2027-01': 22 } },
      mtd: {},
      awaitingMonths: {},
      mtdMonth: '2027-02',
      lastElapsedMonth: '2027-01',
    }
    const t = buildKpiTable(KPI_SHEET_ROWS, fill, { throughYear: 2027 })
    const row = t.sections.flatMap((s) => s.rows).find((r) => r.key === 'discipline.suspended')!
    const at = (key: string) => row.cells[t.columns.findIndex((c) => c.key === key)]
    expect(at('2027-01')).toEqual({ value: 22, source: 'app' })
    expect(at('2027-02')).toEqual({ value: null })
    expect(at('2027-total').value).toBe(22)
  })
})
