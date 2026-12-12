// End-to-end shaping tests for "every finished day gets a number" (docs/brainstorms/
// 2026-10-30-stats-import-days-design.md, T3): rows exactly as the new SQL writes them
// go in, chart points / report cells / KPI sums / CSV come out.
import { describe, expect, it } from 'vitest'
import {
  NOT_SPLIT_KEY, awaitingDaySet, bucketEraPoints, buildEraSeries, buildStackedSeries, closedDimZeroRows,
  cumulateStacked, estKey, markAwaiting, mergeStat, netSeries, stackedBucketInfo, stackedHasEstimate,
  sumDimsToGroups, sumKpi, sumKpiStat, sumSparklineStats, sumStats, sparklineStat, type EraPoint,
} from './chart-data'
import { ANSWERED_ONLY_SPLITS, CLOSED_DIM_SETS, OUT_STATUS_DIMS, closedDimsFor, coverageFor } from './coverage'
import { formatStatValue } from './format'
import { bucketByGranularity } from './shape'
import { buildSummaryTable, combineEraPoints, summaryCsvColumns, summaryCsvRows } from './summary-table'
import type { ImportStateRow, StatRow } from './types'

function r(day: string, metric_key: string, dim: string, value: number, estimated?: number, source: StatRow['source'] = 'app'): StatRow {
  const row: StatRow = { day, metric_key, dim, value, source }
  if (estimated !== undefined) row.estimated = estimated
  return row
}

/** A quiet day AFTER the zero floor, as compute_deployment_stats writes it. */
function quietDay(day: string): StatRow[] {
  return [
    r(day, 'movement_out', 'total', 0), r(day, 'movement_in', 'total', 0), r(day, 'status_change_unfiled', 'total', 0),
    r(day, 'resigned', 'total', 0), r(day, 'dismissed', 'total', 0), r(day, 'suspension', 'total', 0),
    r(day, 'under_investigation', 'total', 0), r(day, 'deceased', 'total', 0),
    r(day, 'awol_notice', '1st', 0), r(day, 'awol_notice', '4th', 0),
    r(day, 'backout', 'interview', 0), r(day, 'backout', 'ojt', 0), r(day, 'backout', 'other', 0), r(day, 'backout', 'total', 0),
    r(day, 'accessibility_filed', '', 0),
  ]
}

const day1 = { from: '2026-08-20', to: '2026-08-20', granularity: 'day' as const }

function cellsOf(table: ReturnType<typeof buildSummaryTable>, id: string) {
  for (const s of table.sections) for (const row of s.rows) if (row.id === id) return row
  throw new Error(`row ${id} not built`)
}

describe('quiet days: 0, not blank (D1 + D2)', () => {
  it('after the floor every movement dim of a quiet day reads 0 on charts', () => {
    const rows = quietDay('2026-08-20')
    expect(buildEraSeries(rows, 'movement_out', 'on_sick_leave', day1)[0].app).toBe(0)
    expect(buildEraSeries(rows, 'movement_out', 'resigned', day1)[0].app).toBe(0)
    expect(buildEraSeries(rows, 'movement_in', 'for_interview', day1)[0].app).toBe(0)
    expect(buildEraSeries(rows, 'status_change_unfiled', 'on_duty', day1)[0].app).toBe(0)
    expect(sumKpi(rows, 'movement_out', 'on_vacation_leave', '2026-08-20', '2026-08-20')).toBe(0)
  })

  it('grouped stacks (Movements tab) are rows of zeros on a quiet day', () => {
    const out = coverageFor('movement_out')!
    const grouped = sumDimsToGroups(quietDay('2026-08-20'), 'movement_out', out.dimGroups!)
    const wide = buildStackedSeries(grouped, 'movement_out', ['leave', 'discipline', 'exit', 'duty', 'other'], day1)
    expect(wide[0]).toEqual({ day: '2026-08-20', leave: 0, discipline: 0, exit: 0, duty: 0, other: 0 })
  })

  it('the Daily Report shows 0 for the movement sub-rows and totals on a quiet day', () => {
    const table = buildSummaryTable(quietDay('2026-08-20'), { ...day1, hideEmptyRows: false })
    for (const id of ['mv_out', 'mv_in', 'mv_out_leave', 'mv_out_exit', 'mv_out_discipline', 'mv_in_leave', 'mv_net', 'status_unfiled', 'status_unfiled_duty', 'backout_interview', 'resigned']) {
      expect(cellsOf(table, id).cells[0].value, id).toBe(0)
    }
  })

  it('a day BEFORE the floor with no rows stays null everywhere', () => {
    const rows = quietDay('2026-08-20') // nothing for 2026-08-12
    const opts = { from: '2026-08-12', to: '2026-08-12', granularity: 'day' as const }
    expect(buildEraSeries(rows, 'movement_out', 'on_sick_leave', opts)[0].app).toBeNull()
    expect(sumKpi(rows, 'movement_out', 'total', '2026-08-12', '2026-08-12')).toBeNull()
    const table = buildSummaryTable(rows, { ...opts, hideEmptyRows: false })
    expect(cellsOf(table, 'mv_out_leave').cells[0].value).toBeNull()
    expect(cellsOf(table, 'mv_out').cells[0].value).toBeNull()
  })

  it('a pre-floor day WITH a total row zero-fills its closed dims (the SQL guard proves the day was computed)', () => {
    const rows = [r('2026-06-02', 'movement_out', 'total', 2), r('2026-06-02', 'movement_out', 'on_sick_leave', 2)]
    const p = buildEraSeries(rows, 'movement_out', 'suspended', { from: '2026-06-02', to: '2026-06-02', granularity: 'day' })[0]
    expect(p.app).toBe(0)
  })
})

describe('closed dims vs answered-only splits (D2)', () => {
  it('the closed sets live in one place: 13 out-statuses + exits, no answered-only split', () => {
    expect(OUT_STATUS_DIMS).toHaveLength(13)
    expect(closedDimsFor('movement_out')).toEqual(expect.arrayContaining([...OUT_STATUS_DIMS, 'resigned', 'dismissed', 'backout', 'deceased', 'awol_permanent']))
    expect(closedDimsFor('backout')).toEqual(['interview', 'ojt', 'other'])
    for (const [metric, splits] of Object.entries(ANSWERED_ONLY_SPLITS)) {
      for (const d of splits) expect(closedDimsFor(metric)).not.toContain(d)
    }
    expect(Object.keys(CLOSED_DIM_SETS)).toEqual(expect.arrayContaining(['movement_out', 'movement_in', 'status_change_unfiled', 'backout', 'awol_notice']))
  })

  it('answered-only splits stay unknown (null) when absent even though the total exists', () => {
    const rows = [r('2026-08-20', 'resigned', 'total', 3), r('2026-08-20', 'suspension', 'total', 1)]
    for (const [metric, dim] of [['resigned', 'desirable'], ['resigned', 'undesirable'], ['suspension', '5d'], ['suspension', 'over_15d'], ['dismissed', 'blacklisted']] as const) {
      expect(buildEraSeries(rows, metric, dim, day1)[0].app, `${metric}.${dim}`).toBeNull()
    }
  })

  it('closedDimZeroRows fills only app days with an anchor, never sheet days, never other dims', () => {
    const rows = [
      r('2026-08-20', 'movement_out', 'total', 1), r('2026-08-20', 'movement_out', 'on_sick_leave', 1),
      r('2026-04-15', 'movement_out', 'total', 5, undefined, 'sheet'),
      r('2026-08-21', 'movement_out', 'on_vacation_leave', 1), // no total that day -> no anchor
    ]
    const zeros = closedDimZeroRows(rows, 'movement_out', ['on_sick_leave', 'suspended', 'weird_dim'])
    expect(zeros).toEqual([{ day: '2026-08-20', metric_key: 'movement_out', dim: 'suspended', value: 0, source: 'app' }])
  })

  it('awol_notice anchors on any of its computed notices; 2nd/3rd (sheet/manual) are never filled', () => {
    const rows = [r('2026-08-20', 'awol_notice', '4th', 1)]
    expect(buildEraSeries(rows, 'awol_notice', '1st', day1)[0].app).toBe(0)
    expect(buildEraSeries(rows, 'awol_notice', '2nd', day1)[0].app).toBeNull()
  })
})

describe('"Not split" remainder (D2)', () => {
  const opts = { from: '2026-08-18', to: '2026-08-20', granularity: 'day' as const }
  const dims = ['interview', 'ojt', 'other', NOT_SPLIT_KEY]

  it('sheet-dated backouts have a total and no split: all of it is Not split', () => {
    const rows = [r('2026-08-19', 'backout', 'total', 28, undefined, 'sheet')]
    const wide = buildStackedSeries(rows, 'backout', dims, opts)
    expect(wide[1]).toMatchObject({ day: '2026-08-19', not_split: 28, interview: null, ojt: null, other: null })
  })

  it('an app day with a partial split gets total − Σ dims; a fully split or quiet day gets 0', () => {
    const rows = [
      r('2026-08-18', 'backout', 'total', 5), r('2026-08-18', 'backout', 'interview', 2), r('2026-08-18', 'backout', 'ojt', 1),
      ...quietDay('2026-08-20'),
    ]
    const wide = buildStackedSeries(rows, 'backout', dims, opts)
    expect(wide[0]).toMatchObject({ interview: 2, ojt: 1, other: 0, not_split: 2 }) // other zero-filled (closed)
    expect(wide[1].not_split).toBeNull() // no total that day: unknown
    expect(wide[2]).toMatchObject({ interview: 0, ojt: 0, other: 0, not_split: 0 })
  })

  it('works for an answered-only split: nobody answered -> the whole total is unsplit', () => {
    const rows = [r('2026-08-20', 'resigned', 'total', 4)]
    const wide = buildStackedSeries(rows, 'resigned', ['desirable', 'undesirable', NOT_SPLIT_KEY], day1)
    expect(wide[0]).toEqual({ day: '2026-08-20', desirable: null, undesirable: null, not_split: 4 })
  })

  it('the remainder carries its own estimated part (total estimate − the splits\' estimates)', () => {
    const rows = [r('2026-08-20', 'backout', 'total', 3.5, 1.5), r('2026-08-20', 'backout', 'interview', 1, 0), r('2026-08-20', 'backout', 'ojt', 0.5, 0.5)]
    const wide = buildStackedSeries(rows, 'backout', dims, day1)
    expect(wide[0].not_split).toBe(2)
    expect(wide[0][estKey('not_split')]).toBe(1)
    expect(stackedHasEstimate(wide[0], 'ojt')).toBe(true)
    expect(stackedHasEstimate(wide[0], 'interview')).toBe(false) // exact dim: no __est key
    expect(wide[0]).not.toHaveProperty(estKey('interview'))
  })

  it('never goes negative when a split overshoots its total', () => {
    const rows = [r('2026-08-20', 'backout', 'total', 1), r('2026-08-20', 'backout', 'interview', 2)]
    expect(buildStackedSeries(rows, 'backout', dims, day1)[0].not_split).toBe(0)
  })
})

describe('estimates through derived values (D7)', () => {
  const pt = (day: string, app: number, est?: number): EraPoint => {
    const p: EraPoint = { day, sheet: null, ramp: null, app, manual: null }
    if (est !== undefined) p.estimated = { sheet: 0, ramp: 0, app: est, manual: 0 }
    if (est !== undefined) p.hasEstimate = { sheet: false, ramp: false, app: true, manual: false }
    return p
  }

  it('an estimated 0.5 in minus an estimated 0.5 out is a net 0 that is STILL ≈', () => {
    const rows = [r('2026-08-20', 'movement_in', 'total', 0.5, 0.5), r('2026-08-20', 'movement_out', 'total', 0.5, 0.5)]
    const inP = buildEraSeries(rows, 'movement_in', 'total', day1)
    const outP = buildEraSeries(rows, 'movement_out', 'total', day1)
    const net = netSeries(inP, outP)[0]
    expect(net.app).toBe(0)
    expect(net.hasEstimate?.app).toBe(true)
    expect(net.estimated?.app).toBe(0)
    expect(mergeStat(net)).toEqual({ value: 0, estimated: 0, hasEstimate: true })
    expect(formatStatValue(0, mergeStat(net))).toBe('≈0')
  })

  it('negative nets: the signed estimated part keeps value − estimated = the exact net', () => {
    const net = netSeries([pt('2026-08-20', 1.5, 1.5)], [pt('2026-08-20', 4.25, 0.25)])[0]
    expect(net.app).toBe(-2.75)
    expect(net.estimated?.app).toBe(1.25)
    expect(formatStatValue(net.app, mergeStat(net))).toBe('≈-2.8')
    expect(net.app! - net.estimated!.app).toBe(-4) // 1.5-1.5 - (4.25-0.25)
  })

  it('an exact net keeps the exact shape (no estimate fields at all)', () => {
    const rows = [r('2026-08-20', 'movement_in', 'total', 3), r('2026-08-20', 'movement_out', 'total', 5)]
    const net = netSeries(buildEraSeries(rows, 'movement_in', 'total', day1), buildEraSeries(rows, 'movement_out', 'total', day1))[0]
    expect(net).toEqual({ day: '2026-08-20', sheet: null, ramp: null, app: -2, manual: null })
  })

  it('combineEraPoints (sum and diff) flags when ANY term is ≈ and carries the signed part', () => {
    const a = [pt('2026-08-20', 2, 2)]
    const b = [pt('2026-08-20', 3)]
    const sum = combineEraPoints([a, b], [1, 1], 'sum')[0]
    expect(sum.app).toBe(5)
    expect(sum.estimated?.app).toBe(2)
    const diff = combineEraPoints([b, a], [1, -1], 'diff')[0]
    expect(diff.app).toBe(1)
    expect(diff.hasEstimate?.app).toBe(true)
    expect(diff.estimated?.app).toBe(-2)
  })

  it('KPI sums: value, estimated and the flag; a null input does not erase the others\' flag', () => {
    const rows = [r('2026-08-20', 'resigned', 'total', 6.8, 4.8), r('2026-08-21', 'resigned', 'total', 2)]
    const k = sumKpiStat(rows, 'resigned', 'total', '2026-08-20', '2026-08-21')
    expect(k).toEqual({ value: 8.8, estimated: 4.8, hasEstimate: true })
    expect(sumKpiStat(rows, 'resigned', 'total', '2026-08-21', '2026-08-21')).toEqual({ value: 2, estimated: 0, hasEstimate: false })
    expect(sumKpiStat(rows, 'resigned', 'total', '2026-09-01', '2026-09-02')).toBeNull()
    expect(sumStats([k, null, { value: 1, estimated: 0, hasEstimate: false }])).toEqual({ value: 9.8, estimated: 4.8, hasEstimate: true })
    expect(sumStats([null, { value: null, estimated: 0, hasEstimate: false }])).toBeNull()
  })

  it('sparklines: per-day stats and element-wise sums keep the flag', () => {
    const rows = [r('2026-08-20', 'resigned', 'total', 1.5, 1.5), r('2026-08-20', 'dismissed', 'total', 2)]
    const o = { from: '2026-08-20', to: '2026-08-21' }
    const s = sumSparklineStats([sparklineStat(rows, 'resigned', 'total', o.from, o.to), sparklineStat(rows, 'dismissed', 'total', o.from, o.to)])
    expect(s[0]).toEqual({ value: 3.5, estimated: 1.5, hasEstimate: true })
    expect(s[1]).toEqual({ value: null, estimated: 0, hasEstimate: false })
  })

  it('cumulative stacks accumulate the estimated part too', () => {
    const wide = buildStackedSeries(
      [r('2026-08-20', 'm', 'a', 1.5, 0.5), r('2026-08-21', 'm', 'a', 1)], 'm', ['a'],
      { from: '2026-08-20', to: '2026-08-21', granularity: 'day' },
    )
    const cum = cumulateStacked(wide, ['a'])
    expect(cum).toEqual([{ day: '2026-08-20', a: 1.5, a__est: 0.5 }, { day: '2026-08-21', a: 2.5, a__est: 0.5 }])
  })

  it('non-estimated decimals are preserved untouched', () => {
    const rows = [r('2026-08-20', 'lacking_relievers_4_1', 'total', 2.25), r('2026-08-21', 'lacking_relievers_4_1', 'total', 2.5)]
    const p = buildEraSeries(rows, 'lacking_relievers_4_1', 'total', { from: '2026-08-20', to: '2026-08-21', granularity: 'day' })
    expect(p.map((x) => x.app)).toEqual([2.25, 2.5])
    expect(p[0].estimated).toBeUndefined()
    expect(sumKpiStat(rows, 'lacking_relievers_4_1', 'total', '2026-08-20', '2026-08-21')).toEqual({ value: 4.75, estimated: 0, hasEstimate: false })
    expect(formatStatValue(2.25, mergeStat(p[0]))).toBe('2.25')
  })
})

describe('month and year boundaries keep exact sums', () => {
  // One import event over 3 days: 0.3334 + 0.3333 + 0.3333 = 1 exactly, split across Oct/Nov.
  const rows = [
    r('2026-10-30', 'movement_out', 'total', 0.3334, 0.3334), r('2026-10-31', 'movement_out', 'total', 0.3333, 0.3333),
    r('2026-11-01', 'movement_out', 'total', 0.3333, 0.3333),
  ]

  it('31 Oct + 1 Nov estimates add back to exactly 1', () => {
    const [oct, nov] = bucketByGranularity(rows, 'month', 'sum')
    expect(oct.value).toBe(0.6667)
    expect(oct.estimated).toBe(0.6667)
    expect(oct.hasEstimate).toBe(true)
    expect(nov.value).toBe(0.3333)
    expect(Math.round((oct.value + nov.value) * 10000) / 10000).toBe(1)
  })

  it('year boundary: a window across 31 Dec / 1 Jan stays exact per week bucket', () => {
    const w = bucketByGranularity([
      r('2026-12-31', 'm', 'd', 0.1, 0.1), r('2027-01-01', 'm', 'd', 0.2, 0.2), r('2027-01-04', 'm', 'd', 0.7, 0.7),
    ], 'week', 'sum')
    expect(w.map((b) => [b.day, b.value, b.estimated])).toEqual([['2026-12-28', 0.3, 0.3], ['2027-01-04', 0.7, 0.7]])
  })

  it('the bucket point and the report cell carry the summed estimate', () => {
    const p = buildEraSeries(rows, 'movement_out', 'total', { from: '2026-10-01', to: '2026-11-30', granularity: 'month' })
    expect(p.map((x) => [x.day, x.app, x.estimated?.app])).toEqual([['2026-10-01', 0.6667, 0.6667], ['2026-11-01', 0.3333, 0.3333]])
    const table = buildSummaryTable(rows, { from: '2026-10-01', to: '2026-11-30', granularity: 'month', hideEmptyRows: false })
    const row = cellsOf(table, 'mv_out')
    expect(row.cells.map((c) => [c.value, c.hasEstimate])).toEqual([[0.6667, true], [0.3333, true]])
    expect(row.total).toBe(1)
    expect(row.totalHasEstimate).toBe(true)
    expect(row.totalEstimated).toBe(1)
  })

  it('bucketEraPoints sums the per-day estimated parts and flags any ≈ day', () => {
    const days: EraPoint[] = ['2026-10-30', '2026-10-31', '2026-11-01'].map((d, i) => ({
      day: d, sheet: null, ramp: null, app: 1, manual: null,
      ...(i < 2 ? { estimated: { sheet: 0, ramp: 0, app: 0.5, manual: 0 }, hasEstimate: { sheet: false, ramp: false, app: true, manual: false } } : {}),
    }))
    const [oct, nov] = bucketEraPoints(days, 'month', 'sum')
    expect(oct.estimated?.app).toBe(1)
    expect(oct.hasEstimate?.app).toBe(true)
    expect(nov.estimated).toBeUndefined()
  })
})

describe('partial buckets', () => {
  it('week and month buckets say how many of their days have data', () => {
    const rows = [r('2026-08-03', 'resigned', 'total', 1), r('2026-08-05', 'resigned', 'total', 2), r('2026-08-06', 'resigned', 'total', 0)]
    const wk = buildEraSeries(rows, 'resigned', 'total', { from: '2026-08-03', to: '2026-08-16', granularity: 'week' })
    expect(wk.map((p) => [p.day, p.observedDays, p.totalDays])).toEqual([['2026-08-03', 3, 7], ['2026-08-10', 0, 7]])
    const mo = buildEraSeries(rows, 'resigned', 'total', { from: '2026-02-01', to: '2026-08-31', granularity: 'month' })
    expect(mo.find((p) => p.day === '2026-08-01')).toMatchObject({ observedDays: 3, totalDays: 31 })
    expect(mo.find((p) => p.day === '2026-02-01')).toMatchObject({ observedDays: 0, totalDays: 28 })
  })

  it('a day-granularity point has no bucket meta; a zero-filled day counts as observed', () => {
    const p = buildEraSeries(quietDay('2026-08-20'), 'movement_out', 'suspended', day1)[0]
    expect(p.observedDays).toBeUndefined()
    const wk = buildEraSeries(quietDay('2026-08-20'), 'movement_out', 'suspended', { from: '2026-08-17', to: '2026-08-23', granularity: 'week' })
    expect(wk[0]).toMatchObject({ observedDays: 1, totalDays: 7, app: 0 })
  })

  it('stackedBucketInfo is parallel to the stacked rows', () => {
    const rows = [r('2026-08-03', 'backout', 'total', 2), r('2026-08-04', 'backout', 'total', 1)]
    const o = { from: '2026-08-03', to: '2026-08-16', granularity: 'week' as const }
    expect(stackedBucketInfo(rows, 'backout', ['interview', NOT_SPLIT_KEY], o)).toEqual([
      { observedDays: 2, totalDays: 7, awaitingDays: 0 },
      { observedDays: 0, totalDays: 7, awaitingDays: 0 },
    ])
  })

  it('the Daily Report cell of a bucket carries observedDays/totalDays; day cells do not', () => {
    const rows = [r('2026-08-03', 'resigned', 'total', 1), r('2026-08-05', 'resigned', 'total', 2)]
    const wk = buildSummaryTable(rows, { from: '2026-08-03', to: '2026-08-09', granularity: 'week', hideEmptyRows: false })
    expect(cellsOf(wk, 'resigned').cells[0]).toMatchObject({ value: 3, observedDays: 2, totalDays: 7 })
    const dy = buildSummaryTable(rows, { from: '2026-08-03', to: '2026-08-03', granularity: 'day', hideEmptyRows: false })
    expect(cellsOf(dy, 'resigned').cells[0].observedDays).toBeUndefined()
  })
})

describe('awaiting days', () => {
  const state = (day: string, awaiting: boolean): ImportStateRow => ({ day, awaiting, run_day: awaiting ? null : '2026-10-28', window_start: null, batch_events: null, batch_returns: null })
  const importState = [state('2026-10-27', false), state('2026-10-29', true), state('2026-10-30', true)]

  it('only rows with awaiting=true count; days with no state row are not awaiting', () => {
    expect([...awaitingDaySet(importState)].sort()).toEqual(['2026-10-29', '2026-10-30'])
    expect(awaitingDaySet(undefined).size).toBe(0)
  })

  it('marks day points and counts awaiting days inside week and month buckets', () => {
    const rows = [r('2026-10-27', 'resigned', 'total', 1), r('2026-10-29', 'resigned', 'total', 0)]
    const o = { from: '2026-10-26', to: '2026-10-30', importState }
    const days = buildEraSeries(rows, 'resigned', 'total', { ...o, granularity: 'day' })
    expect(days.map((p) => p.awaitingDays)).toEqual([undefined, undefined, undefined, 1, 1])
    expect(buildEraSeries(rows, 'resigned', 'total', { ...o, granularity: 'week' })[0].awaitingDays).toBe(2)
    expect(buildEraSeries(rows, 'resigned', 'total', { ...o, granularity: 'month' })[0].awaitingDays).toBe(2)
    expect(markAwaiting(days, importState, 'day')).toEqual(days)
  })

  it('a bucket of daily points sums its days\' awaiting counts', () => {
    const daily = buildEraSeries([r('2026-10-29', 'resigned', 'total', 0)], 'resigned', 'total', { from: '2026-10-26', to: '2026-11-01', granularity: 'day', importState })
    expect(bucketEraPoints(daily, 'week', 'sum')[0].awaitingDays).toBe(2)
  })

  it('pins the Daily Report "Total exits" and "Net movement" rows: the awaiting columns are marked in every cell', () => {
    // PR β relies on this: those two rows are already per-column honest, so no change is needed there.
    const rows = [
      r('2026-10-27', 'resigned', 'total', 1), r('2026-10-27', 'movement_in', 'total', 3), r('2026-10-27', 'movement_out', 'total', 1),
      r('2026-10-29', 'resigned', 'total', 0), r('2026-10-29', 'movement_in', 'total', 0), r('2026-10-29', 'movement_out', 'total', 0),
    ]
    const o = { from: '2026-10-26', to: '2026-10-30', granularity: 'day' as const, importState, hideEmptyRows: false }
    const table = buildSummaryTable(rows, o)
    expect(cellsOf(table, 'exits').cells.map((c) => c.awaitingDays)).toEqual([0, 0, 0, 1, 1])
    expect(cellsOf(table, 'net_movement').cells.map((c) => c.awaitingDays)).toEqual([0, 0, 0, 1, 1])
    // the covered day keeps its number; the weekly column says how many of its days await
    expect(cellsOf(table, 'exits').cells[1]).toMatchObject({ value: 1, awaitingDays: 0 })
    expect(cellsOf(table, 'net_movement').cells[1]).toMatchObject({ value: 2, awaitingDays: 0 })
    const wk = buildSummaryTable(rows, { ...o, granularity: 'week' })
    expect(cellsOf(wk, 'exits').cells[0]).toMatchObject({ awaitingDays: 2, totalDays: 7 })
    expect(cellsOf(wk, 'net_movement').cells[0]).toMatchObject({ awaitingDays: 2, totalDays: 7 })
  })

  it('stacked charts and the Daily Report columns know which days are awaiting', () => {
    const rows = [r('2026-10-27', 'backout', 'total', 1)]
    const o = { from: '2026-10-26', to: '2026-10-30', granularity: 'day' as const, importState }
    expect(stackedBucketInfo(rows, 'backout', ['interview'], o).map((b) => b.awaitingDays)).toEqual([0, 0, 0, 1, 1])
    const table = buildSummaryTable(rows, { ...o, hideEmptyRows: false })
    expect(table.columns.map((c) => c.awaiting)).toEqual([false, false, false, true, true])
    const wk = buildSummaryTable(rows, { from: '2026-10-26', to: '2026-10-30', granularity: 'week', importState, hideEmptyRows: false })
    expect(wk.columns[0]).toMatchObject({ awaiting: true, awaitingDays: 2, totalDays: 7 })
    expect(cellsOf(table, 'backout').cells.map((c) => c.awaitingDays)).toEqual([0, 0, 0, 1, 1])
    expect(buildSummaryTable(rows, { ...o, importState: undefined, hideEmptyRows: false }).columns.every((c) => !c.awaiting)).toBe(true)
  })
})

describe('Daily Report cells, totals and CSV', () => {
  const rows = [r('2026-10-28', 'movement_out', 'total', 6.8, 4.8), r('2026-10-28', 'movement_out', 'on_sick_leave', 6.8, 4.8), r('2026-10-29', 'movement_out', 'total', 1)]
  const opts = { from: '2026-10-28', to: '2026-10-29', granularity: 'day' as const, hideEmptyRows: false }

  it('cells carry value + estimated + hasEstimate; the Total/Avg column sums them', () => {
    const row = cellsOf(buildSummaryTable(rows, opts), 'mv_out')
    expect(row.cells[0]).toMatchObject({ value: 6.8, estimated: 4.8, hasEstimate: true })
    expect(row.cells[1]).toMatchObject({ value: 1, estimated: 0, hasEstimate: false })
    expect(row.total).toBe(7.8)
    expect(row.totalEstimated).toBe(4.8)
    expect(row.totalHasEstimate).toBe(true)
  })

  it('the net row is ≈ when either side is', () => {
    const withIn = [...rows, r('2026-10-28', 'movement_in', 'total', 6.8, 4.8)]
    const net = cellsOf(buildSummaryTable(withIn, opts), 'mv_net').cells[0]
    expect(net).toMatchObject({ value: 0, hasEstimate: true })
  })

  it('CSV grows "estimated part" columns only where an estimate exists', () => {
    const table = buildSummaryTable(rows, opts)
    const keys = summaryCsvColumns(table).map((c) => c.key)
    expect(keys).toEqual(['section', 'metric', 'source', 'total', 'total__est', '2026-10-28', '2026-10-28__est', '2026-10-29'])
    const out = summaryCsvRows(table).find((x) => String(x.metric).trim() === 'Movement out')!
    expect(out).toMatchObject({ total: 7.8, total__est: 4.8, '2026-10-28': 6.8, '2026-10-28__est': 4.8 })
    const exact = buildSummaryTable([r('2026-10-28', 'movement_out', 'total', 3)], opts)
    expect(summaryCsvColumns(exact).map((c) => c.key)).toEqual(['section', 'metric', 'source', 'total', '2026-10-28', '2026-10-29'])
  })

  it('CSV headers name awaiting columns', () => {
    const state: ImportStateRow = { day: '2026-10-29', awaiting: true, run_day: null, window_start: null, batch_events: null, batch_returns: null }
    const table = buildSummaryTable(rows, { ...opts, importState: [state] })
    expect(summaryCsvColumns(table).find((c) => c.key === '2026-10-29')!.label).toBe('2026-10-29 (awaiting import)')
  })
})
