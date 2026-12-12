import { describe, it, expect } from 'vitest'
import {
  REPORT_FIRST_MONTH, RETURN_NOW_FOOTNOTE, RETURN_NOW_LAST_UNFILED_MONTH, UNFILED_ROW_IDS, returnNowDaggerApplies, returnNowFootnote, buildMonthlyReport, columnBlocks, coverageLine,
  kpiMonthSlice, kpiMonthSliceForDepartment, monthlyCharts, reportMonthOptions, resolveReportMonth, type ReportMonth,
} from './monthly-report'
import { buildKpiTable } from './kpi-table'
import { KPI_SHEET_ROWS, type KpiSheetRow } from './kpi-sheet-data'
import type { KpiAppMonthly } from './kpi-app-fill'
import { eachDayPHT } from '@/lib/datetime/pht'
import type { ImportStateRow, StatRow } from './types'

// Synthetic data only.
const asMonth = (r: ReturnType<typeof resolveReportMonth>): ReportMonth => {
  if ('error' in r) throw new Error('expected a month')
  return r
}

describe('resolveReportMonth', () => {
  it('defaults to the last complete month, paired with the calendar month before it', () => {
    expect(resolveReportMonth(null, '2026-11-11')).toMatchObject({
      month: '2026-10', from: '2026-10-01', to: '2026-10-31', prevFrom: '2026-09-01', prevTo: '2026-09-30',
      monthToDate: false, label: 'October 2026',
    })
    expect(resolveReportMonth(undefined, '2026-11-11')).toMatchObject({ month: '2026-10' })
  })

  it('the current month runs to yesterday and says so', () => {
    expect(resolveReportMonth('2026-11', '2026-11-11')).toMatchObject({
      month: '2026-11', from: '2026-11-01', to: '2026-11-10', prevFrom: '2026-10-01', prevTo: '2026-10-31',
      monthToDate: true, label: 'November 2026 (to 10 Nov)',
    })
  })

  it('refuses a future month, a month before the sheet year, and anything malformed', () => {
    for (const p of ['2026-12', '2025-12', '2026-13', 'x', '2026-1', '2026-00', '']) {
      expect(resolveReportMonth(p, '2026-11-11'), p).toEqual({ error: 'invalid_month' })
    }
  })

  it('refuses the current month on its 1st: no day of it has ended yet', () => {
    expect(resolveReportMonth('2026-03', '2026-03-01')).toEqual({ error: 'invalid_month' })
  })

  it('the default has no earlier complete month than the first report month', () => {
    expect(REPORT_FIRST_MONTH).toBe('2026-01')
    expect(resolveReportMonth(null, '2026-01-20')).toEqual({ error: 'invalid_month' })
    expect(resolveReportMonth(null, '2026-02-01')).toMatchObject({ month: '2026-01' })
  })

  it('year rollover: January 2027 is accepted and pairs with December 2026', () => {
    expect(resolveReportMonth('2027-01', '2027-02-03')).toMatchObject({
      month: '2027-01', from: '2027-01-01', to: '2027-01-31', prevFrom: '2026-12-01', prevTo: '2026-12-31',
    })
    expect(resolveReportMonth(null, '2027-01-05')).toMatchObject({ month: '2026-12' })
  })
})

describe('reportMonthOptions', () => {
  it('lists newest first, labels the current month "(so far)" and stops at the first report month', () => {
    const opts = reportMonthOptions('2026-11-11')
    expect(opts[0]).toEqual({ value: '2026-11', label: 'November 2026 (so far)' })
    expect(opts[1]).toEqual({ value: '2026-10', label: 'October 2026' })
    expect(opts).toHaveLength(11)
    expect(opts.at(-1)).toEqual({ value: '2026-01', label: 'January 2026' })
    expect(reportMonthOptions('2026-11-11', 3).map((o) => o.value)).toEqual(['2026-11', '2026-10', '2026-09'])
  })

  it('leaves out a current month that has no ended day', () => {
    expect(reportMonthOptions('2026-11-01', 2).map((o) => o.value)).toEqual(['2026-10', '2026-09'])
  })

  it('every option resolves', () => {
    for (const o of reportMonthOptions('2027-01-15')) expect(resolveReportMonth(o.value, '2027-01-15')).not.toHaveProperty('error')
  })
})

const state = (day: string, awaiting: boolean, extra: Partial<ImportStateRow> = {}): ImportStateRow => ({
  day, awaiting, run_day: awaiting ? null : '2026-11-02', window_start: null, batch_events: null, batch_returns: null, ...extra,
})
const stateRange = (from: string, to: string, awaitingFrom?: string, covered: Partial<ImportStateRow> = {}) =>
  eachDayPHT(from, to).map((d) => state(d, awaitingFrom !== undefined && d >= awaitingFrom, covered))

describe('coverageLine', () => {
  const OCT = { from: '2026-10-01', to: '2026-10-31' }

  it('final when every day is covered', () => {
    const c = coverageLine(OCT, stateRange('2026-10-01', '2026-10-31', undefined, { window_end: '2026-11-02' }))
    expect(c).toMatchObject({ provisional: false, awaitingDays: 0, sheetLabel: 'sheet of 2 Nov', text: 'Final: every day covered (sheet of 2 Nov)' })
  })

  it('provisional with an awaiting tail names the covered prefix and the sheet', () => {
    const NOV = { from: '2026-11-01', to: '2026-11-09' }
    const rows = stateRange(NOV.from, NOV.to, '2026-11-06', { window_end: '2026-11-05', run_day: '2026-11-06' })
    const c = coverageLine(NOV, rows)
    expect(c.provisional).toBe(true)
    expect(c.coveredThrough).toBe('2026-11-05')
    expect(c.awaitingDays).toBe(4)
    expect(c.sheetLabel).toBe('sheet of 5 Nov, imported 6 Nov')
    expect(c.text).toBe('Provisional: covered through 5 Nov (sheet of 5 Nov, imported 6 Nov) · 4 days awaiting the next roster import')
  })

  it('says so when no day is covered yet, and singularises one day', () => {
    expect(coverageLine(OCT, stateRange('2026-10-01', '2026-10-31', '2026-10-01')).text).toBe(
      'Provisional: no day covered yet · 31 days awaiting the next roster import',
    )
    const one = coverageLine({ from: '2026-10-01', to: '2026-10-03' }, stateRange('2026-10-01', '2026-10-03', '2026-10-03', { window_end: '2026-10-02' }))
    expect(one.text).toMatch(/· 1 day awaiting the next roster import$/)
  })

  it('no state rows (before the import-state floor): final, nothing to cite', () => {
    expect(coverageLine(OCT, [])).toMatchObject({ provisional: false, awaitingDays: 0, coveredThrough: '2026-10-31', sheetLabel: null, text: 'Final: every day covered' })
  })
})

describe('monthlyCharts', () => {
  const m = asMonth(resolveReportMonth('2026-11', '2026-11-11'))
  const app = (day: string, metric_key: string, dim: string, value: number): StatRow => ({ day, metric_key, dim, value, source: 'app' })
  const days = eachDayPHT(m.from, m.to)
  const rows: StatRow[] = days.flatMap((d) => [
    app(d, 'resigned', 'total', 1), app(d, 'dismissed', 'total', 2), app(d, 'awol_notice', '4th', 3),
    app(d, 'movement_in', 'total', 4), app(d, 'movement_out', 'total', 5),
    app(d, 'guard_balance', 'active_workforce', 1800), app(d, 'guard_balance', 'idof_deployed', 1700), app(d, 'guard_balance', 'idof_authorized', 1750),
  ])
  const charts = monthlyCharts(rows, m, stateRange(m.from, m.to, '2026-11-09'))

  it('has one entry per day of the report span', () => {
    expect(charts.days).toEqual(days)
    expect(charts.days).toHaveLength(10)
    expect(charts.awaiting.filter(Boolean)).toHaveLength(2)
    for (const s of [...charts.exits, ...charts.movements, ...charts.workforce]) expect(s.values).toHaveLength(10)
  })

  it('an awaiting day is a gap in exits and movements, never in the stock lines', () => {
    expect(charts.exits.map((s) => s.label)).toEqual(['resigned', 'dismissed', 'AWOL permanent'])
    expect(charts.exits[0].values.slice(7)).toEqual([1, null, null])
    expect(charts.movements.map((s) => s.label)).toEqual(['Movements in', 'Movements out'])
    expect(charts.movements[1].values.slice(7)).toEqual([5, null, null])
    expect(charts.workforce.map((s) => s.label)).toEqual(['Active workforce', 'IDOF deployed', 'IDOF authorized'])
    expect(charts.workforce[0].values.slice(7)).toEqual([1800, 1800, 1800])
  })

  it('a day with no data is a gap, not a zero; each series has its own colour', () => {
    const sparse = monthlyCharts([app('2026-11-02', 'movement_in', 'total', 4)], m, [])
    expect(sparse.movements[0].values[0]).toBeNull()
    expect(sparse.movements[0].values[1]).toBe(4)
    const colours = [...charts.exits, ...charts.movements, ...charts.workforce].map((s) => s.color)
    expect(new Set(colours).size).toBe(colours.length)
  })
})

describe('columnBlocks', () => {
  it('splits into blocks of 16', () => {
    expect(columnBlocks(Array.from({ length: 31 }, (_, i) => i)).map((b) => b.length)).toEqual([16, 15])
    expect(columnBlocks([1, 2, 3], 2)).toEqual([[1, 2], [3]])
    expect(columnBlocks([])).toEqual([])
  })
})

describe('unfiled-row constants', () => {
  it('names the three unfiled rows and the Return-now footnote', () => {
    expect([...UNFILED_ROW_IDS].sort()).toEqual(['status_unfiled', 'status_unfiled_duty', 'status_unfiled_exit'])
    expect(RETURN_NOW_FOOTNOTE).toBe('† Includes guards set back on duty with the app’s “Return now” button before it was fixed in November 2026, which were not filed as movements.')
  })

  // PR 4b (B2): the dagger stays for every month up to and including the month the fixed button reaches production,
  // because presses made before then stay unfiled forever; it is dropped only for the months after.
  it('the cutoff month is the month the 4b code reaches production', () => {
    expect(RETURN_NOW_LAST_UNFILED_MONTH).toBe('2026-11')
    expect(RETURN_NOW_FOOTNOTE).toBe(returnNowFootnote())
  })

  it('the dagger and note apply to October 2026 and to the cutoff month itself, not to the month after', () => {
    expect(returnNowDaggerApplies('2026-10')).toBe(true)
    expect(returnNowDaggerApplies('2026-11')).toBe(true)
    expect(returnNowDaggerApplies('2026-12')).toBe(false)
    expect(returnNowDaggerApplies('2027-01')).toBe(false)
    expect(returnNowDaggerApplies(REPORT_FIRST_MONTH)).toBe(true)
  })

  it('a cutoff of 2026-12 (the deploy slipped across the month boundary) keeps November AND December, drops January', () => {
    expect(returnNowDaggerApplies('2026-11', '2026-12')).toBe(true)
    expect(returnNowDaggerApplies('2026-12', '2026-12')).toBe(true)
    expect(returnNowDaggerApplies('2027-01', '2026-12')).toBe(false)
    expect(returnNowFootnote('2026-12')).toBe('† Includes guards set back on duty with the app’s “Return now” button before it was fixed in December 2026, which were not filed as movements.')
  })
})

describe('kpiMonthSlice', () => {
  // Real registry rows (so agg / format / fill rules are the shipped ones) with synthetic values.
  const base = (key: string, values: Record<string, number>, sheetYearTotals: Record<string, number> = {}): KpiSheetRow => ({
    ...KPI_SHEET_ROWS.find((r) => r.key === key)!, values, sheetYearTotals,
  })
  const fill = (over: Partial<KpiAppMonthly>): KpiAppMonthly => ({
    values: {}, mtd: {}, awaitingMonths: {}, mtdMonth: '2026-11', lastElapsedMonth: '2026-10', ...over,
  })
  const find = (slice: ReturnType<typeof kpiMonthSlice>, label: string) => {
    const r = slice.find((x) => x.label === label)
    if (!r) throw new Error(`no row ${label}`)
    return r
  }
  const SUSP = 'discipline.suspended' // sum, app-filled, import-sensitive
  const GUARDS = 'hr.active_guards' // average
  const BEYOND = 'deployment.beyond_12_hours_duty.total' // different-unit app fill (comparable: false)
  const label = (key: string) => KPI_SHEET_ROWS.find((r) => r.key === key)!.label

  it('marks an app-filled awaiting month provisional with source A, a sheet cell S, and an empty one —', () => {
    const rows = [base(SUSP, { '2026-09': 7 }), base(GUARDS, { '2026-10': 1900 }), base('discipline.resigned.total', {})]
    const table = buildKpiTable(rows, fill({
      values: { [SUSP]: { '2026-10': 12 } }, awaitingMonths: { '2026-10': true },
    }))
    const slice = kpiMonthSlice(table, '2026-10')
    expect(find(slice, label(SUSP))).toMatchObject({ month: '12', prevMonth: '7', monthSource: 'A', provisional: true })
    expect(find(slice, label(GUARDS))).toMatchObject({ month: '1,900', monthSource: 'S', provisional: false })
    expect(find(slice, label('discipline.resigned.total'))).toMatchObject({ month: '—', prevMonth: '—', ytd: '—', monthSource: '', provisional: false })
  })

  it('estimated app cells print ≈', () => {
    const table = buildKpiTable([base(SUSP, {})], fill({
      values: { [SUSP]: { '2026-10': 12.4 } }, estimated: { [SUSP]: { '2026-10': true } },
    }))
    expect(kpiMonthSlice(table, '2026-10')[0]).toMatchObject({ month: '≈12', ytd: '≈12' })
  })

  it('the current month is the provisional month-to-date preview', () => {
    const table = buildKpiTable([base(SUSP, {})], fill({ values: { [SUSP]: { '2026-10': 9 } }, mtd: { [SUSP]: 4 } }))
    expect(kpiMonthSlice(table, '2026-11')[0]).toMatchObject({ month: '4', prevMonth: '9', monthSource: 'A', provisional: true })
  })

  it('first row of each department carries its section title', () => {
    const slice = kpiMonthSlice(buildKpiTable(KPI_SHEET_ROWS, fill({})), '2026-10')
    expect(slice[0].sectionTitle).toBe(KPI_SHEET_ROWS[0].dept)
    expect(slice.filter((r) => r.sectionTitle !== undefined).length).toBe(new Set(KPI_SHEET_ROWS.map((r) => r.dept)).size)
    expect(slice).toHaveLength(KPI_SHEET_ROWS.length)
  })

  it('carries the group heading on the first row of each group, as the KPI tab does, so the repeated TOTAL rows stay distinguishable', () => {
    const table = buildKpiTable(KPI_SHEET_ROWS, fill({}))
    const slice = kpiMonthSlice(table, '2026-10')
    const built = table.sections.flatMap((sec) => sec.rows)
    expect(slice.map((r) => r.groupLabel)).toEqual(built.map((r) => r.groupLabel))
    const headings = slice.map((r) => r.groupLabel).filter((g): g is string => g !== undefined)
    expect(headings).toEqual(expect.arrayContaining(['Unmanned Post', 'Beyond 12 Hours Duty', 'IDOF', 'NET MOVEMENT']))
    // single-row metrics carry none
    expect(slice.find((r) => r.label === label('deployment.backout'))!.groupLabel).toBeUndefined()
  })

  it('keeps the previous month\'s provisional state: an awaiting previous month is marked, a settled one is not', () => {
    const table = buildKpiTable([base(SUSP, {}), base(GUARDS, { '2026-10': 1900, '2026-11': 1950 })], fill({
      values: { [SUSP]: { '2026-10': 12 } }, mtd: { [SUSP]: 4 }, awaitingMonths: { '2026-10': true },
    }))
    const slice = kpiMonthSlice(table, '2026-11')
    expect(find(slice, label(SUSP))).toMatchObject({ month: '4', prevMonth: '12', prevProvisional: true, provisional: true })
    expect(find(slice, label(GUARDS))).toMatchObject({ prevMonth: '1,900', prevProvisional: false })
    // a previous cell with no value is never marked
    const empty = kpiMonthSlice(buildKpiTable([base(SUSP, {})], fill({ awaitingMonths: { '2026-10': true } })), '2026-11')
    expect(empty[0]).toMatchObject({ prevMonth: '—', prevProvisional: false })
  })

  it('month to date: the year to date runs through the PREVIOUS month and excludes the preview, December included', () => {
    const table = buildKpiTable([base(SUSP, { '2026-01': 10 })], fill({
      values: { [SUSP]: { '2026-10': 9 } }, mtd: { [SUSP]: 4 },
    }))
    expect(kpiMonthSlice(table, '2026-11', { monthToDate: true })[0]).toMatchObject({ month: '4', prevMonth: '9', ytd: '19' })
    // December month to date: not the year-total cell (which would be the whole year), but January–November
    const dec = buildKpiTable([base(SUSP, { '2026-01': 10 })], fill({
      values: { [SUSP]: { '2026-11': 9 } }, mtd: { [SUSP]: 4 }, mtdMonth: '2026-12', lastElapsedMonth: '2026-11',
    }))
    expect(kpiMonthSlice(dec, '2026-12', { monthToDate: true })[0]).toMatchObject({ month: '4', ytd: '19' })
    // January month to date: no month of the year has ended
    expect(kpiMonthSlice(table, '2026-01', { monthToDate: true })[0].ytd).toBe('—')
  })

  it('YTD is bounded to the report month: a February report ignores March–October', () => {
    const rows = [base(SUSP, { '2026-01': 10 }), base(GUARDS, { '2026-01': 100, '2026-02': 200 })]
    const table = buildKpiTable(rows, fill({
      values: { [SUSP]: { '2026-02': 20, '2026-03': 30, '2026-10': 40 }, [GUARDS]: { '2026-03': 600, '2026-10': 900 } },
    }))
    const slice = kpiMonthSlice(table, '2026-02')
    expect(find(slice, label(SUSP)).ytd).toBe('30') // Jan + Feb, not the year's 100
    expect(find(slice, label(GUARDS)).ytd).toBe('150') // average of Jan and Feb only
    // …and the same rows for a later report DO see the later months.
    expect(find(kpiMonthSlice(table, '2026-10'), label(SUSP)).ytd).toBe('100')
  })

  it('YTD keeps the incomparable-era split instead of blending', () => {
    const table = buildKpiTable([base(BEYOND, { '2026-01': 5 })], fill({ values: { [BEYOND]: { '2026-02': 7, '2026-03': 99 } } }))
    expect(kpiMonthSlice(table, '2026-02')[0].ytd).toBe('5 · app 7')
  })

  it('YTD of December is the printed whole-year figure when that is all the sheet has', () => {
    const table = buildKpiTable([base(SUSP, {}, { '2026': 99 })], fill({}))
    expect(kpiMonthSlice(table, '2026-12')[0].ytd).toBe('99')
    expect(kpiMonthSlice(table, '2026-06')[0].ytd).toBe('—')
  })

  it('year rollover: January 2027 reads its own column and December 2026 as the previous month', () => {
    const f = fill({ values: { [SUSP]: { '2026-12': 11, '2027-01': 22 } }, mtdMonth: '2027-02', lastElapsedMonth: '2027-01' })
    const wide = buildKpiTable([base(SUSP, {})], f, { throughYear: 2027 })
    expect(kpiMonthSlice(wide, '2027-01')[0]).toMatchObject({ month: '22', prevMonth: '11', ytd: '22', monthSource: 'A', provisional: false })
    // Without throughYear the table is the existing 2023–2026 one: no January 2027 column to find.
    const narrow = buildKpiTable([base(SUSP, {})], f)
    expect(narrow.columns.some((c) => c.key === '2027-01')).toBe(false)
    expect(kpiMonthSlice(narrow, '2027-01')[0]).toMatchObject({ month: '—', ytd: '—', monthSource: '' })
    expect(narrow.columns).toHaveLength(52)
  })
})

describe('buildMonthlyReport', () => {
  const kpiTable = buildKpiTable(KPI_SHEET_ROWS)
  const build = (month: string, today: string, rows: StatRow[] = [], importState: ImportStateRow[] = []) =>
    buildMonthlyReport({ month: asMonth(resolveReportMonth(month, today)), nowIso: '2026-11-11T02:30:00Z', rows, importState, kpiTable })

  it('February vs a 31-day January with every day covered pairs all 28 days', () => {
    expect(build('2026-02', '2026-11-11').headlines.pairedSuffix).toBe('')
  })

  it('March vs February pairs only the 28 days the shorter month has', () => {
    expect(build('2026-03', '2026-11-11').headlines.pairedSuffix).toBe('(28 matched covered days of 31)')
  })

  it('assembles the month, coverage, charts, summary and KPI rows', () => {
    const r = build('2026-02', '2026-11-11')
    expect(r.month.label).toBe('February 2026')
    expect(r.generatedAt).toBe('Nov 11, 2026, 10:30 AM')
    expect(r.coverage.text).toBe('Final: every day covered')
    expect(r.charts.days).toHaveLength(28)
    expect(r.summary.columns).toHaveLength(28)
    expect(r.summary.columns[0].day).toBe('2026-02-01')
    expect(r.headlines.items).toHaveLength(10)
    expect(r.kpis).toHaveLength(KPI_SHEET_ROWS.length)
  })

  it('a covered-day gap flows into the coverage line and the headlines together', () => {
    const r = build('2026-11', '2026-11-11', [], stateRange('2026-10-01', '2026-11-10', '2026-11-07'))
    expect(r.coverage.provisional).toBe(true)
    expect(r.headlines.provisional).toBe(true)
    expect(r.headlines.coveredThrough).toBe(r.coverage.coveredThrough)
  })
})

describe('the loan figures reach the monthly report (PR 4b, B3)', () => {
  const OCT = eachDayPHT('2026-10-01', '2026-10-31')
  const SEP = eachDayPHT('2026-09-01', '2026-09-30')
  const loanRow = (day: string, key: string, value: number): StatRow => ({ day, metric_key: key, dim: 'total', value, source: 'app' })
  const rows = [
    ...OCT.map((d, i) => loanRow(d, 'loans_started', i === 4 ? 3 : 0)), ...OCT.map((d, i) => loanRow(d, 'loans_returned', i === 5 ? 2 : 0)),
    ...SEP.map((d, i) => loanRow(d, 'loans_started', i === 0 ? 1 : 0)),
  ]
  const report = () => buildMonthlyReport({
    month: asMonth(resolveReportMonth('2026-10', '2026-11-11')), nowIso: '2026-11-11T02:30:00Z', rows,
    importState: stateRange('2026-09-01', '2026-10-31', '2026-10-30'), kpiTable: buildKpiTable(KPI_SHEET_ROWS),
  })

  it('the Daily Report has the loans section with both rows and the right per-day values, awaiting days included', () => {
    const section = report().summary.sections.find((s) => s.id === 'loans')!
    expect(section.rows.map((r) => r.id)).toEqual(['loans_started', 'loans_returned'])
    const cells = (id: string) => section.rows.find((r) => r.id === id)!.cells.map((c) => c.value)
    expect(cells('loans_started').slice(0, 6)).toEqual([0, 0, 0, 0, 3, 0])
    expect(cells('loans_returned').slice(4, 7)).toEqual([0, 2, 0])
    // not import-fed: the awaiting last two days keep their stored value instead of a gap
    expect(cells('loans_started').slice(-2)).toEqual([0, 0])
    expect(section.rows.every((r) => !r.importFed)).toBe(true)
    expect(section.rows.find((r) => r.id === 'loans_started')!.total).toBe(3)
    expect(section.rows.find((r) => r.id === 'loans_returned')!.total).toBe(2)
  })

  it('det: rows beside the totals leave the Daily Report loans rows, their totals and the headline cells unchanged (#1906)', () => {
    const split: StatRow[] = [...OCT, ...SEP].flatMap((d) => [
      { day: d, metric_key: 'loans_started', dim: 'det:33333333-3333-4333-8333-333333333333', value: 5, source: 'app' as const },
      { day: d, metric_key: 'loans_returned', dim: 'det:none', value: 5, source: 'app' as const },
    ])
    const withSplit = buildMonthlyReport({
      month: asMonth(resolveReportMonth('2026-10', '2026-11-11')), nowIso: '2026-11-11T02:30:00Z', rows: [...rows, ...split],
      importState: stateRange('2026-09-01', '2026-10-31', '2026-10-30'), kpiTable: buildKpiTable(KPI_SHEET_ROWS),
    })
    const base = report()
    expect(withSplit.summary.sections.find((s) => s.id === 'loans')).toEqual(base.summary.sections.find((s) => s.id === 'loans'))
    expect(withSplit.headlines.items).toEqual(base.headlines.items)
  })

  it('the headline block shows both figures over EVERY day of the month, with the previous month beside them', () => {
    const items = report().headlines.items
    expect(items.map((i) => i.key).slice(-2)).toEqual(['loans_started', 'loans_returned'])
    expect(items.find((i) => i.key === 'loans_started')).toMatchObject({ valueText: '3', prevText: '1', importFed: false, note: null })
    expect(items.find((i) => i.key === 'loans_started')!.trend?.text).toBe('2 more loans than the previous period ↑ (30 matched days of 31)')
    expect(items.find((i) => i.key === 'loans_returned')).toMatchObject({ valueText: '2', prevText: '—' })
  })
})

describe('kpiMonthSliceForDepartment', () => {
  const table = buildKpiTable(KPI_SHEET_ROWS)
  const titles = (rows: ReturnType<typeof kpiMonthSlice>) => rows.flatMap((r) => (r.sectionTitle ? [r.sectionTitle] : []))

  it('keeps only that department rows, in order, with its title on the first one', () => {
    const all = kpiMonthSlice(table, '2026-10')
    const hr = kpiMonthSliceForDepartment(table, '2026-10', 'HR')
    expect(hr.length).toBeGreaterThan(0)
    expect(hr.length).toBeLessThan(all.length)
    expect(titles(hr)).toEqual(['HR'])
    expect(hr[0].sectionTitle).toBe('HR')
    // exactly the HR block of the whole slice: same rows, same texts
    const start = all.findIndex((r) => r.sectionTitle === 'HR')
    expect(hr).toEqual(all.slice(start, start + hr.length))
    expect(all[start + hr.length]?.sectionTitle).not.toBe('HR')
  })

  it.each(['Deployment', 'Discipline', 'Accounting', 'Operations'])('%s: its own block and nothing else', (dept) => {
    expect(titles(kpiMonthSliceForDepartment(table, '2026-10', dept))).toEqual([dept])
  })

  it('passes the month-to-date option through', () => {
    const mtd = kpiMonthSliceForDepartment(table, '2026-11', 'HR', { monthToDate: true })
    expect(mtd).toEqual(kpiMonthSlice(table, '2026-11', { monthToDate: true }).filter((r, i, a) => {
      const start = a.findIndex((x) => x.sectionTitle === 'HR')
      return i >= start && i < start + mtd.length
    }))
  })

  it('a department with no rows (or an unknown label) is empty', () => {
    const noHr = buildKpiTable(KPI_SHEET_ROWS.filter((r) => r.dept !== 'HR'))
    expect(kpiMonthSliceForDepartment(noHr, '2026-10', 'HR')).toEqual([])
    expect(kpiMonthSliceForDepartment(table, '2026-10', 'Nope')).toEqual([])
  })

  it('buildMonthlyReport limits kpis and records the department; omitted = every department', () => {
    const month = asMonth(resolveReportMonth('2026-10', '2026-11-11'))
    const input = { month, nowIso: '2026-11-11T02:30:00Z', rows: [] as StatRow[], importState: [] as ImportStateRow[], kpiTable: table }
    const whole = buildMonthlyReport(input)
    expect(whole.department).toBeNull()
    expect(whole.kpis).toHaveLength(KPI_SHEET_ROWS.length)
    const hr = buildMonthlyReport({ ...input, department: 'HR' })
    expect(hr.department).toBe('HR')
    expect(titles(hr.kpis)).toEqual(['HR'])
    // headlines, charts and the Daily Report do not depend on the department
    expect(hr.headlines).toEqual(whole.headlines)
    expect(hr.charts).toEqual(whole.charts)
    expect(hr.summary).toEqual(whole.summary)
  })
})
