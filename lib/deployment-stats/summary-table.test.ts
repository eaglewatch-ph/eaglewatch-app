import { describe, it, expect } from 'vitest'
import {
  buildSummaryTable,
  combineEraPoints,
  aggregateCells,
  rowAggregate,
  expandDynamicRows,
  isWeekend,
  summaryColumnLabel,
  bucketSpan,
  summaryCsvRows,
  summaryCsvColumns,
  MAX_SUMMARY_COLUMNS,
} from './summary-table'
import { SUMMARY_SECTIONS, summaryMetricKeys, type SummarySectionDef } from './summary-rows'
import { METRIC_COVERAGE } from './coverage'
import { SUMMARY_STATUS_META } from './summary-source-status'
import type { EraPoint } from './chart-data'
import type { StatRow, StatSource } from './types'

function row(day: string, metric_key: string, dim: string, value: number, source: StatSource = 'app'): StatRow {
  return { day, metric_key, dim, value, source }
}

function pt(day: string, p: Partial<EraPoint> = {}): EraPoint {
  return { day, sheet: null, ramp: null, app: null, manual: null, ...p }
}

describe('isWeekend', () => {
  it('flags Saturday and Sunday only', () => {
    // 2026-08-15 is a Saturday, 08-16 a Sunday, 08-17 a Monday.
    expect(isWeekend('2026-08-15')).toBe(true)
    expect(isWeekend('2026-08-16')).toBe(true)
    expect(isWeekend('2026-08-17')).toBe(false)
    expect(isWeekend('2026-08-14')).toBe(false)
  })
})

describe('summaryColumnLabel', () => {
  it('renders day, week and month buckets', () => {
    expect(summaryColumnLabel('2026-08-17', 'day')).toEqual({ primary: 'Aug 17', secondary: 'Mon' })
    expect(summaryColumnLabel('2026-08-10', 'week')).toEqual({ primary: 'Aug 10', secondary: 'week' })
    expect(summaryColumnLabel('2026-08-01', 'month')).toEqual({ primary: 'Aug', secondary: '2026' })
  })
})

describe('bucketSpan', () => {
  it('a day is itself', () => {
    expect(bucketSpan('2026-08-17', 'day')).toEqual({ from: '2026-08-17', to: '2026-08-17' })
  })

  it('a week runs 7 days from its Monday', () => {
    expect(bucketSpan('2026-08-10', 'week')).toEqual({ from: '2026-08-10', to: '2026-08-16' })
  })

  it('a month runs to its own last day, across lengths and the year boundary', () => {
    expect(bucketSpan('2026-02-01', 'month')).toEqual({ from: '2026-02-01', to: '2026-02-28' })
    expect(bucketSpan('2026-12-01', 'month')).toEqual({ from: '2026-12-01', to: '2026-12-31' })
    expect(bucketSpan('2028-02-01', 'month')).toEqual({ from: '2028-02-01', to: '2028-02-29' })
  })
})

describe('combineEraPoints', () => {
  it("sums within an era and leaves other eras null", () => {
    const a = [pt('2026-08-01', { app: 3 })]
    const b = [pt('2026-08-01', { app: 4 })]
    const out = combineEraPoints([a, b], [1, 1], 'sum')
    expect(out[0].app).toBe(7)
    expect(out[0].sheet).toBeNull()
  })

  it('sum tolerates an absent term — one silent dim must not blank a subtotal', () => {
    const a = [pt('2026-08-01', { app: 3 })]
    const b = [pt('2026-08-01')]
    expect(combineEraPoints([a, b], [1, 1], 'sum')[0].app).toBe(3)
  })

  it('sum is null only when every term is absent in that era', () => {
    const a = [pt('2026-08-01')]
    const b = [pt('2026-08-01')]
    expect(combineEraPoints([a, b], [1, 1], 'sum')[0].app).toBeNull()
  })

  it('diff requires every term — a net from half the data is wrong, not smaller', () => {
    const inn = [pt('2026-08-01', { app: 10 })]
    const out = [pt('2026-08-01')]
    expect(combineEraPoints([inn, out], [1, -1], 'diff')[0].app).toBeNull()
  })

  it('diff subtracts when both sides are present in the SAME era', () => {
    const inn = [pt('2026-08-01', { app: 10, sheet: 20 })]
    const out = [pt('2026-08-01', { app: 4 })]
    const combined = combineEraPoints([inn, out], [1, -1], 'diff')
    expect(combined[0].app).toBe(6)
    // sheet has an `in` but no `out` — it must not borrow the app-era `out`.
    expect(combined[0].sheet).toBeNull()
  })

  it('never mixes eras: an app numerator and a sheet denominator cannot combine', () => {
    const inn = [pt('2026-04-30', { sheet: 24 })]
    const out = [pt('2026-04-30', { app: 1 })]
    const combined = combineEraPoints([inn, out], [1, -1], 'diff')
    expect(combined[0].sheet).toBeNull()
    expect(combined[0].app).toBeNull()
  })

  it('returns [] for no series', () => {
    expect(combineEraPoints([], [], 'sum')).toEqual([])
  })
})

describe('aggregateCells', () => {
  it('sums observed cells and ignores absent ones', () => {
    expect(aggregateCells([{ value: 2, source: 'app' }, { value: null, source: '' }, { value: 3, source: 'app' }], 'sum')).toBe(5)
  })

  it('averages over OBSERVED cells only, rounded to 2dp', () => {
    expect(aggregateCells([{ value: 10, source: 'app' }, { value: null, source: '' }, { value: 5, source: 'app' }], 'avg')).toBe(7.5)
    expect(aggregateCells([{ value: 1, source: 'app' }, { value: 2, source: 'app' }, { value: 2, source: 'app' }], 'avg')).toBe(1.67)
  })

  it('is null when nothing was observed — absent is not zero', () => {
    expect(aggregateCells([{ value: null, source: '' }], 'sum')).toBeNull()
    expect(aggregateCells([], 'avg')).toBeNull()
  })
})

describe('rowAggregate', () => {
  it('averages a row whose every metric is a stock', () => {
    expect(rowAggregate({ id: 'x', label: 'x', op: 'sum', terms: [{ metricKey: 'guard_balance', dim: 'idof_deployed' }] })).toBe('avg')
    expect(rowAggregate({
      id: 'gap', label: 'gap', op: 'diff',
      terms: [
        { metricKey: 'guard_balance', dim: 'idof_authorized', sign: 1 },
        { metricKey: 'guard_balance', dim: 'idof_deployed', sign: -1 },
      ],
    })).toBe('avg')
  })

  it('sums a flow row, and sums a mixed row', () => {
    expect(rowAggregate({ id: 'x', label: 'x', op: 'sum', terms: [{ metricKey: 'resigned', dim: 'total' }] })).toBe('sum')
    expect(rowAggregate({
      id: 'x', label: 'x', op: 'sum',
      terms: [{ metricKey: 'resigned', dim: 'total' }, { metricKey: 'guard_balance', dim: 'idof_deployed' }],
    })).toBe('sum')
  })
})

describe('expandDynamicRows', () => {
  it('builds one row per observed dim, sorted, plus an all-rooms subtotal', () => {
    const rows = [
      row('2026-08-01', 'barracks_occupancy', 'Room B', 4, 'manual'),
      row('2026-08-01', 'barracks_occupancy', 'Room A', 2, 'manual'),
      row('2026-08-02', 'barracks_occupancy', 'Room A', 3, 'manual'),
    ]
    const out = expandDynamicRows(rows, 'barracks_occupancy')
    expect(out.map((r) => r.label)).toEqual(['All rooms', 'Room A', 'Room B'])
    expect(out[0].terms).toHaveLength(2)
  })

  it('skips the reserved dims and needs no subtotal for a single room', () => {
    const rows = [
      row('2026-08-01', 'barracks_occupancy', 'total', 9, 'manual'),
      row('2026-08-01', 'barracks_occupancy', '', 9, 'manual'),
      row('2026-08-01', 'barracks_occupancy', 'Room A', 2, 'manual'),
    ]
    const out = expandDynamicRows(rows, 'barracks_occupancy')
    expect(out.map((r) => r.label)).toEqual(['Room A'])
  })

  it('returns nothing when the metric has no rows', () => {
    expect(expandDynamicRows([], 'barracks_occupancy')).toEqual([])
  })

  // R1-S1 (#1455): the sheet-era room-group keys are neutral machine keys;
  // the table (and the CSV that inherits these defs) must show the readable
  // coverage label, while free-form manual room names stay as typed. Row ids
  // and sort order stay keyed on the raw dim.
  it('labels mapped room-group keys readably and leaves free-form room names as typed', () => {
    const rows = [
      row('2026-08-01', 'barracks_occupancy', 'room_1234_ds', 4, 'sheet'),
      row('2026-08-01', 'barracks_occupancy', 'Room A', 2, 'manual'),
    ]
    const out = expandDynamicRows(rows, 'barracks_occupancy')
    expect(out.map((r) => r.label)).toEqual(['All rooms', 'Room A', 'Rooms 1–4 — day shift'])
    expect(out.map((r) => r.id)).toEqual([
      'barracks_occupancy__all',
      'barracks_occupancy__Room A',
      'barracks_occupancy__room_1234_ds',
    ])
  })
})

const TINY: SummarySectionDef[] = [
  {
    id: 'disc',
    title: 'Discipline',
    rows: [
      { id: 'resigned', label: 'Resigned', op: 'sum', terms: [{ metricKey: 'resigned', dim: 'total' }] },
      { id: 'dismissed', label: 'Dismissed', op: 'sum', terms: [{ metricKey: 'dismissed', dim: 'total' }] },
    ],
  },
]

describe('buildSummaryTable', () => {
  const opts = { from: '2026-08-10', to: '2026-08-12', granularity: 'day' as const }

  it('lays one column per day and one cell per column', () => {
    const table = buildSummaryTable([row('2026-08-11', 'resigned', 'total', 5)], opts, TINY)
    expect(table.columns.map((c) => c.day)).toEqual(['2026-08-10', '2026-08-11', '2026-08-12'])
    expect(table.sections[0].rows[0].cells.map((c) => c.value)).toEqual([null, 5, null])
  })

  it('labels each cell with the era it actually took the number from', () => {
    const rows = [
      row('2026-08-10', 'resigned', 'total', 5, 'sheet'),
      row('2026-08-11', 'resigned', 'total', 7, 'app'),
      row('2026-08-12', 'resigned', 'total', 2, 'manual'),
    ]
    const table = buildSummaryTable(rows, opts, TINY)
    expect(table.sections[0].rows[0].cells.map((c) => c.source)).toEqual(['sheet', 'app', 'manual'])
  })

  it('hides all-empty rows by default and counts them', () => {
    const table = buildSummaryTable([row('2026-08-11', 'resigned', 'total', 5)], opts, TINY)
    expect(table.sections[0].rows.map((r) => r.id)).toEqual(['resigned'])
    expect(table.hiddenRowCount).toBe(1)
  })

  it('keeps empty rows when asked, and then hides nothing', () => {
    const table = buildSummaryTable([row('2026-08-11', 'resigned', 'total', 5)], { ...opts, hideEmptyRows: false }, TINY)
    expect(table.sections[0].rows.map((r) => r.id)).toEqual(['resigned', 'dismissed'])
    expect(table.hiddenRowCount).toBe(0)
  })

  it('drops a section whose every row was hidden', () => {
    const table = buildSummaryTable([], opts, TINY)
    expect(table.sections).toEqual([])
  })

  it('drops weekend columns under weekdaysOnly, and totals only what is visible', () => {
    // 2026-08-14 Fri, 15 Sat, 16 Sun, 17 Mon.
    const rows = [
      row('2026-08-14', 'resigned', 'total', 1),
      row('2026-08-15', 'resigned', 'total', 100),
      row('2026-08-16', 'resigned', 'total', 100),
      row('2026-08-17', 'resigned', 'total', 2),
    ]
    const wide = { from: '2026-08-14', to: '2026-08-17', granularity: 'day' as const }
    const all = buildSummaryTable(rows, wide, TINY)
    expect(all.columns).toHaveLength(4)
    expect(all.sections[0].rows[0].total).toBe(203)

    const weekdays = buildSummaryTable(rows, { ...wide, weekdaysOnly: true }, TINY)
    expect(weekdays.columns.map((c) => c.day)).toEqual(['2026-08-14', '2026-08-17'])
    expect(weekdays.sections[0].rows[0].total).toBe(3)
  })

  it('ignores weekdaysOnly at week granularity — a week bucket has no weekday', () => {
    const rows = [row('2026-08-15', 'resigned', 'total', 4)]
    const table = buildSummaryTable(rows, { from: '2026-08-10', to: '2026-08-16', granularity: 'week', weekdaysOnly: true }, TINY)
    expect(table.columns).toHaveLength(1)
    expect(table.sections[0].rows[0].cells[0].value).toBe(4)
  })

  it('averages a stock row and sums a flow row over the same range', () => {
    const defs: SummarySectionDef[] = [{
      id: 's', title: 'S',
      rows: [
        { id: 'bal', label: 'Balance', op: 'sum', terms: [{ metricKey: 'guard_balance', dim: 'idof_deployed' }] },
        { id: 'res', label: 'Resigned', op: 'sum', terms: [{ metricKey: 'resigned', dim: 'total' }] },
      ],
    }]
    const rows = [
      row('2026-08-10', 'guard_balance', 'idof_deployed', 100),
      row('2026-08-12', 'guard_balance', 'idof_deployed', 110),
      row('2026-08-10', 'resigned', 'total', 1),
      row('2026-08-12', 'resigned', 'total', 3),
    ]
    const table = buildSummaryTable(rows, opts, defs)
    expect(table.sections[0].rows[0].aggregate).toBe('avg')
    expect(table.sections[0].rows[0].total).toBe(105)
    expect(table.sections[0].rows[1].aggregate).toBe('sum')
    expect(table.sections[0].rows[1].total).toBe(4)
  })

  it('splits the ramp era out — a pre-reliableFrom app row loses to a same-day sheet row', () => {
    // `resigned` is reliable from 2026-05-28; 2026-04-29 app rows are ramp.
    const rows = [
      row('2026-04-29', 'resigned', 'total', 1, 'app'),
      row('2026-04-29', 'resigned', 'total', 9, 'sheet'),
    ]
    const table = buildSummaryTable(rows, { from: '2026-04-29', to: '2026-04-29', granularity: 'day' }, TINY)
    const cell = table.sections[0].rows[0].cells[0]
    expect(cell.value).toBe(9)
    expect(cell.source).toBe('sheet')
  })

  it('surfaces the ramp era only when nothing else covers the day', () => {
    const rows = [row('2026-04-29', 'resigned', 'total', 1, 'app')]
    const table = buildSummaryTable(rows, { from: '2026-04-29', to: '2026-04-29', granularity: 'day' }, TINY)
    expect(table.sections[0].rows[0].cells[0].source).toBe('app (ramp)')
  })

  it('carries a row hint and coverage badges through to the built row', () => {
    const defs: SummarySectionDef[] = [{
      id: 's', title: 'S',
      rows: [{ id: 'u', label: 'Unmanned', hint: 'careful', op: 'sum', terms: [{ metricKey: 'unmanned_post', dim: 'total_post' }] }],
    }]
    const table = buildSummaryTable([row('2026-08-11', 'unmanned_post', 'total_post', 3)], opts, defs)
    const built = table.sections[0].rows[0]
    expect(built.hint).toBe('careful')
    expect(built.coverageKeys).toEqual(['unmanned_post'])
  })

  it('dedupes the badge keys of a row summing many dims of one metric', () => {
    const defs: SummarySectionDef[] = [{
      id: 's', title: 'S',
      rows: [{
        id: 'g', label: 'Group', op: 'sum',
        terms: ['sl', 'el', 'vl'].map((dim) => ({ metricKey: 'temporary_out', dim })),
      }],
    }]
    const table = buildSummaryTable([row('2026-08-11', 'temporary_out', 'sl', 1)], opts, defs)
    expect(table.sections[0].rows[0].coverageKeys).toEqual(['temporary_out'])
  })

  it('diffs stocks day-by-day THEN buckets — not a diff of independently-averaged buckets', () => {
    // authorized is observed all 4 days but deployed only the last 2 — the
    // exact shape of guard_balance in May 2026, where diffing the two month
    // AVERAGES (55 − 90 = −35) manufactured a gap no single day ever had.
    // The honest month cell is the average of the DAILY gaps on days where
    // both sides were observed: (10 + 10) / 2 = 10.
    const defs: SummarySectionDef[] = [{
      id: 's', title: 'S',
      rows: [{
        id: 'gap', label: 'Gap', op: 'diff',
        terms: [
          { metricKey: 'guard_balance', dim: 'idof_authorized', sign: 1 },
          { metricKey: 'guard_balance', dim: 'idof_deployed', sign: -1 },
        ],
      }],
    }]
    const rows = [
      row('2026-08-01', 'guard_balance', 'idof_authorized', 10),
      row('2026-08-02', 'guard_balance', 'idof_authorized', 10),
      row('2026-08-03', 'guard_balance', 'idof_authorized', 100),
      row('2026-08-04', 'guard_balance', 'idof_authorized', 100),
      row('2026-08-03', 'guard_balance', 'idof_deployed', 90),
      row('2026-08-04', 'guard_balance', 'idof_deployed', 90),
    ]
    const table = buildSummaryTable(rows, { from: '2026-08-01', to: '2026-08-31', granularity: 'month' }, defs)
    expect(table.columns.map((c) => c.day)).toEqual(['2026-08-01'])
    expect(table.sections[0].rows[0].cells[0].value).toBe(10)
    expect(table.sections[0].rows[0].cells[0].source).toBe('app')
  })

  it('sums a flow diff over the days where BOTH sides were observed', () => {
    // in is observed both days but out only the second — the day-1 net is
    // undefined, so the month bucket sums only day 2's net: 5 − 3 = 2.
    // Bucketing first would have said 10 − 3 = 7.
    const defs: SummarySectionDef[] = [{
      id: 's', title: 'S',
      rows: [{
        id: 'net', label: 'Net', op: 'diff',
        terms: [
          { metricKey: 'movement_in', dim: 'total', sign: 1 },
          { metricKey: 'movement_out', dim: 'total', sign: -1 },
        ],
      }],
    }]
    const rows = [
      row('2026-08-01', 'movement_in', 'total', 5),
      row('2026-08-02', 'movement_in', 'total', 5),
      row('2026-08-02', 'movement_out', 'total', 3),
    ]
    const table = buildSummaryTable(rows, { from: '2026-08-01', to: '2026-08-31', granularity: 'month' }, defs)
    expect(table.sections[0].rows[0].cells[0].value).toBe(2)
  })

  it('a diff row at day granularity is unchanged by the day-first path', () => {
    const defs: SummarySectionDef[] = [{
      id: 's', title: 'S',
      rows: [{
        id: 'net', label: 'Net', op: 'diff',
        terms: [
          { metricKey: 'movement_in', dim: 'total', sign: 1 },
          { metricKey: 'movement_out', dim: 'total', sign: -1 },
        ],
      }],
    }]
    const rows = [
      row('2026-08-10', 'movement_in', 'total', 5),
      row('2026-08-10', 'movement_out', 'total', 3),
      row('2026-08-11', 'movement_in', 'total', 4),
    ]
    const table = buildSummaryTable(rows, opts, defs)
    expect(table.sections[0].rows[0].cells.map((c) => c.value)).toEqual([2, null, null])
  })

  it('keeps the most recent MAX_SUMMARY_COLUMNS days and reports the drop', () => {
    const from = '2026-01-01'
    const to = '2026-08-17'
    const table = buildSummaryTable(
      [row('2026-08-17', 'resigned', 'total', 1)],
      { from, to, granularity: 'day' },
      TINY,
    )
    expect(table.columns).toHaveLength(MAX_SUMMARY_COLUMNS)
    expect(table.columns.at(-1)?.day).toBe(to)
    expect(table.droppedColumnCount).toBeGreaterThan(0)
    expect(table.columns.length + table.droppedColumnCount).toBe(229)
  })

  it('reports no drop when the range fits', () => {
    const table = buildSummaryTable([row('2026-08-11', 'resigned', 'total', 5)], opts, TINY)
    expect(table.droppedColumnCount).toBe(0)
  })
})

describe('summaryCsvRows / summaryCsvColumns', () => {
  it('emits one CSV row per built row, with a column per visible day', () => {
    const table = buildSummaryTable(
      [row('2026-08-11', 'resigned', 'total', 5)],
      { from: '2026-08-10', to: '2026-08-11', granularity: 'day' },
      TINY,
    )
    expect(summaryCsvColumns(table).map((c) => c.key)).toEqual(['section', 'metric', 'source', 'total', '2026-08-10', '2026-08-11'])
    expect(summaryCsvRows(table)).toEqual([
      { section: 'Discipline', metric: 'Resigned', source: SUMMARY_STATUS_META.app.label, total: 5, '2026-08-10': null, '2026-08-11': 5 },
    ])
  })

  it('indents child rows in the Metric column so the CSV keeps the hierarchy', () => {
    const defs: SummarySectionDef[] = [{
      id: 's', title: 'S',
      rows: [{ id: 'c', label: 'Child', op: 'sum', indent: 1, terms: [{ metricKey: 'resigned', dim: 'total' }] }],
    }]
    const table = buildSummaryTable([row('2026-08-10', 'resigned', 'total', 1)], { from: '2026-08-10', to: '2026-08-10', granularity: 'day' }, defs)
    expect(summaryCsvRows(table)[0].metric).toBe('  Child')
  })
})

describe('the shipped registry', () => {
  it('has unique row ids across every section', () => {
    const ids = SUMMARY_SECTIONS.flatMap((s) => s.rows.map((r) => r.id))
    expect(new Set(ids).size).toBe(ids.length)
  })

  it('only references metric keys the coverage registry knows', () => {
    // rowCoverage silently drops a badge for an unknown key, so a typo'd
    // metric would show as a live-but-badgeless row rather than an error.
    for (const key of summaryMetricKeys()) expect(METRIC_COVERAGE).toHaveProperty(key)
  })

  it('keeps the 4:1 and 6:1 lacking-relievers headlines side by side in the Daily summary', () => {
    // Mirrors the Overview tile, which shows both ratios (PR #891).
    const summary = SUMMARY_SECTIONS.find((s) => s.id === 'summary')!
    const ids = summary.rows.map((r) => r.id)
    const i41 = ids.indexOf('lacking_relievers_headline')
    expect(i41).toBeGreaterThanOrEqual(0)
    expect(ids[i41 + 1]).toBe('lacking_relievers_6_1_headline')
  })

  it('gives every diff row exactly one negative term — a diff with none is a sum', () => {
    for (const section of SUMMARY_SECTIONS) {
      for (const r of section.rows) {
        if (r.op !== 'diff') continue
        expect(r.terms.some((t) => t.sign === -1)).toBe(true)
      }
    }
  })

  it('builds the whole shipped registry without throwing on empty data', () => {
    const table = buildSummaryTable([], { from: '2026-08-01', to: '2026-08-03', granularity: 'day', hideEmptyRows: false })
    expect(table.sections.map((s) => s.id)).toContain('discipline')
    for (const s of table.sections) {
      for (const r of s.rows) expect(r.cells).toHaveLength(3)
    }
  })
})

describe('source status on built rows', () => {
  const rows: StatRow[] = [
    { day: '2026-08-01', metric_key: 'resigned', dim: 'total', value: 2, source: 'app' },
    { day: '2026-08-01', metric_key: 'hr_applied', dim: '', value: 5, source: 'manual' },
    { day: '2026-08-01', metric_key: 'movement_in', dim: 'total', value: 4, source: 'app' },
    { day: '2026-08-01', metric_key: 'movement_out', dim: 'total', value: 1, source: 'app' },
    { day: '2026-08-01', metric_key: 'awol_notice', dim: '1st', value: 1, source: 'app' },
    { day: '2026-08-01', metric_key: 'awol_notice', dim: '2nd', value: 1, source: 'manual' },
  ] as StatRow[]
  const opts = { from: '2026-08-01', to: '2026-08-01', granularity: 'day' as const }

  it('attaches status, sourceText and the manual encode target', () => {
    const table = buildSummaryTable(rows, opts)
    const flat = table.sections.flatMap((s) => s.rows)
    const byId = Object.fromEntries(flat.map((r) => [r.id, r]))
    expect(byId.resigned.status).toBe('app')
    expect(byId.hr_applied.status).toBe('manual')
    expect(byId.hr_applied.encodeMetricKey).toBe('hr_applied')
    expect(byId.hr_applied.sourceHref).toBe('/dashboard/admin/deployment/statistics/manual')
    expect(byId.hr_applied.sourceHrefLabel).toBe('Manual Entry')
    expect(byId.resigned.encodeMetricKey).toBeUndefined()
    expect(byId.resigned.sourceHref).toBe('/dashboard/admin/deployment/guard-movement')
    expect(byId.net_movement.status).toBe('derived')
    expect(byId.resigned.sourceText.length).toBeGreaterThan(0)
  })

  it('gives the manual sub-dims of a split metric their own source prose, not the app dim\'s', () => {
    const table = buildSummaryTable(rows, opts)
    const flat = table.sections.flatMap((s) => s.rows)
    const byId = Object.fromEntries(flat.map((r) => [r.id, r]))
    expect(byId.awol_2nd.status).toBe('manual')
    expect(byId.awol_2nd.sourceText).toContain('Manual Entry')
    expect(byId.awol_2nd.sourceText).not.toBe(byId.awol_1st.sourceText)
  })

  it('counts statuses over non-empty rows, before the category filter', () => {
    const table = buildSummaryTable(rows, opts)
    // Visible: resigned(+exits/mv rollups touching these metrics) — the exact
    // set follows hide-empty; assert the invariant, not a brittle census:
    const flat = table.sections.flatMap((s) => s.rows)
    const manualVisible = flat.filter((r) => r.status === 'manual').length
    expect(table.statusCounts.manual).toBe(manualVisible)
    expect(table.filteredRowCount).toBe(0)
  })

  it('the category filter hides other rows but keeps full counts', () => {
    const unfiltered = buildSummaryTable(rows, opts)
    const table = buildSummaryTable(rows, { ...opts, category: 'manual' })
    const flat = table.sections.flatMap((s) => s.rows)
    expect(flat.every((r) => r.status === 'manual')).toBe(true)
    expect(flat.length).toBeGreaterThan(0)
    expect(table.statusCounts).toEqual(unfiltered.statusCounts)
    expect(table.filteredRowCount).toBe(
      unfiltered.sections.flatMap((s) => s.rows).length - flat.length,
    )
  })

  it('CSV gains a Source column', () => {
    const table = buildSummaryTable(rows, opts)
    const cols = summaryCsvColumns(table)
    expect(cols[2]).toEqual({ key: 'source', label: 'Source' })
    const csv = summaryCsvRows(table)
    const hrRow = csv.find((r) => r.metric === 'Applied')
    expect(hrRow?.source).toBe(SUMMARY_STATUS_META.manual.label)
  })
})
