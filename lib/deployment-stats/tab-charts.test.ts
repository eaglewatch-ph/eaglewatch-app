import { describe, it, expect } from 'vitest'
import {
  NOT_SPLIT_KEY, NOT_SPLIT_LABEL, setEraEstimate, type EraPoint,
} from './chart-data'
import {
  diffStat, eraEstimatedCell, eraTableExtras, flowNetModel, provisionalFromYesterday, stackedChartModel,
  stackedMetricsModel, idofTrend, leadInAxis, leadInOf, overviewLoadFrom, rollingLoadFrom, rowsWithValues, splitLeadIn,
  stackedAverage, tileTrend, withAverageColumn, ROLLING_AVERAGE_COLUMN_KEY, type TileTrendKind,
} from './tab-charts'
import { resolveStatsRange } from './range'
import { rollingAverage } from './chart-view'
import type { ImportStateRow, StatRow } from './types'

const row = (day: string, metric_key: string, dim: string, value: number, estimated = 0): StatRow =>
  ({ day, metric_key, dim, value, source: 'app', ...(estimated ? { estimated } : {}) })

const state = (day: string, awaiting: boolean, run_day: string | null = awaiting ? null : '2026-10-28'): ImportStateRow =>
  ({ day, awaiting, run_day, window_start: null, batch_events: null, batch_returns: null })

const DAY = { from: '2026-10-26', to: '2026-10-29', granularity: 'day' as const }

describe('stackedChartModel', () => {
  const dims = [
    { key: 'interview', label: 'From interview' },
    { key: NOT_SPLIT_KEY, label: NOT_SPLIT_LABEL },
  ]

  it('adds the unsplit remainder as its own segment and keeps it out of "empty"', () => {
    // 10-27: 3 backouts, none split (sheet-dated). 10-28: 2 backouts, both split to interview.
    const rows = [
      row('2026-10-27', 'backout', 'total', 3),
      row('2026-10-28', 'backout', 'total', 2), row('2026-10-28', 'backout', 'interview', 2),
    ]
    const m = stackedChartModel(rows, 'backout', dims, DAY)
    const byDay = Object.fromEntries(m.rows.map((r) => [r.day, r]))
    expect(byDay['2026-10-27'][NOT_SPLIT_KEY]).toBe(3)
    expect(byDay['2026-10-27'].interview).toBe(0) // a closed dim on a day whose total exists is a real 0
    expect(byDay['2026-10-28'][NOT_SPLIT_KEY]).toBe(0)
    expect(byDay['2026-10-26'][NOT_SPLIT_KEY]).toBeNull() // no total that day: unknown, not zero
    expect(m.isEmpty).toBe(false)
    expect(m.tableColumns.map((c) => c.label)).toEqual(['Day', 'From interview', 'Not split'])
  })

  it('is empty only when no bucket has a number', () => {
    expect(stackedChartModel([], 'backout', dims, DAY).isEmpty).toBe(true)
  })

  it('carries estimates and the awaiting days into the table rows and columns', () => {
    const rows = [
      row('2026-10-27', 'suspension', 'total', 0),
      row('2026-10-28', 'suspension', 'total', 2.5, 1.5),
    ]
    const m = stackedChartModel(rows, 'suspension', [{ key: 'total', label: 'Suspensions' }], {
      ...DAY, importState: [state('2026-10-28', false), state('2026-10-29', true)],
    })
    expect(m.rows[2].total).toBe(2.5)
    expect(m.rows[2].total__est).toBe(1.5)
    expect(m.info.map((b) => b.awaitingDays)).toEqual([0, 0, 0, 1])
    expect(m.tableRows[3].awaiting).toBe(1)
    expect(m.tableColumns[1]).toEqual({ key: 'total', label: 'Suspensions', estimatedKey: 'total__est' })
  })

  it('without an import state nothing is awaiting', () => {
    const m = stackedChartModel([row('2026-10-28', 'suspension', 'total', 1)], 'suspension', [{ key: 'total', label: 'S' }], DAY)
    expect(m.info.every((b) => b.awaitingDays === 0)).toBe(true)
    expect(m.tableRows.every((r) => r.awaiting === undefined)).toBe(true)
  })
})

describe('stackedMetricsModel', () => {
  const parts = [
    { key: 'suspensions', label: 'Suspensions', metricKey: 'suspension', dim: 'total' },
    { key: 'under_investigation', label: 'Under investigation', metricKey: 'under_investigation', dim: 'total' },
  ]

  it('zips separate metrics into one wide row per bucket, estimates included', () => {
    const rows = [
      row('2026-10-27', 'suspension', 'total', 1),
      row('2026-10-28', 'suspension', 'total', 2.5, 1.5),
      row('2026-10-28', 'under_investigation', 'total', 4, 4),
    ]
    const m = stackedMetricsModel(rows, parts, { ...DAY, importState: [state('2026-10-29', true)] })
    expect(m.rows.map((r) => r.day)).toEqual(['2026-10-26', '2026-10-27', '2026-10-28', '2026-10-29'])
    expect(m.rows[1]).toMatchObject({ suspensions: 1, under_investigation: null })
    expect(m.rows[2]).toMatchObject({
      suspensions: 2.5, suspensions__est: 1.5, under_investigation: 4, under_investigation__est: 4,
    })
    expect(m.dims).toEqual([
      { key: 'suspensions', label: 'Suspensions' }, { key: 'under_investigation', label: 'Under investigation' },
    ])
    expect(m.info[1].observedDays).toBe(1) // observed by either metric
    expect(m.info[3].awaitingDays).toBe(1)
    expect(m.isEmpty).toBe(false)
    expect(m.tableColumns.map((c) => c.estimatedKey)).toEqual([undefined, 'suspensions__est', 'under_investigation__est'])
  })

  it('is empty with no rows', () => {
    expect(stackedMetricsModel([], parts, DAY).isEmpty).toBe(true)
  })
})

describe('provisionalFromYesterday', () => {
  it('is the day before yesterday, so the last two days of the range are provisional', () => {
    expect(provisionalFromYesterday('2026-10-29')).toBe('2026-10-28')
  })
  it('crosses month and year ends with PHT date math', () => {
    expect(provisionalFromYesterday('2026-11-01')).toBe('2026-10-31')
    expect(provisionalFromYesterday('2027-01-01')).toBe('2026-12-31')
  })
})

describe('diffStat', () => {
  const stat = (value: number, estimated = 0, hasEstimate = estimated > 0) => ({ value, estimated, hasEstimate })

  it('subtracts and flags an estimate when either side has one', () => {
    expect(diffStat(stat(6.8, 4.8), stat(2))).toEqual({ value: 4.8, estimated: 4.8, hasEstimate: true })
    expect(diffStat(stat(6), stat(2))).toEqual({ value: 4, estimated: 0, hasEstimate: false })
  })
  it('a net of cancelling estimates is 0 and still estimated (D7)', () => {
    expect(diffStat(stat(0.5, 0.5), stat(0.5, 0.5))).toEqual({ value: 0, estimated: 0, hasEstimate: true })
  })
  it('is null when a side is missing', () => {
    expect(diffStat(null, stat(1))).toBeNull()
    expect(diffStat(stat(1), null)).toBeNull()
    expect(diffStat(stat(1), { value: null, estimated: 0, hasEstimate: false })).toBeNull()
  })
})

describe('era table companions', () => {
  const point = (over: Partial<EraPoint> = {}): EraPoint =>
    ({ day: '2026-10-26', sheet: null, ramp: null, app: 3, manual: null, ...over })

  it('eraEstimatedCell is the estimated part, or null when exact', () => {
    const p = point()
    expect(eraEstimatedCell(p)).toBeNull()
    setEraEstimate(p, 'app', 1.25)
    expect(eraEstimatedCell(p)).toBe(1.25)
    expect(eraEstimatedCell(undefined)).toBeNull()
  })
  it('eraTableExtras names awaiting days and partial coverage like the stacked table', () => {
    expect(eraTableExtras(point())).toEqual({ awaiting: null, days_with_data: null })
    expect(eraTableExtras(point({ awaitingDays: 2, observedDays: 3, totalDays: 7 })))
      .toEqual({ awaiting: 2, days_with_data: '3 of 7' })
    expect(eraTableExtras(point({ observedDays: 7, totalDays: 7 })).days_with_data).toBeNull()
  })
})

describe('flowNetModel', () => {
  const pt = (day: string, over: Partial<EraPoint> = {}): EraPoint =>
    ({ day, sheet: null, ramp: null, app: null, manual: null, ...over })
  const DAYS = ['2026-10-26', '2026-10-27', '2026-10-28', '2026-10-29']

  // 26: exact; 27: nothing yet; 28: in carries a 4.8 import estimate (so the net does too); 29: awaiting
  const inPts = [pt(DAYS[0], { app: 5 }), pt(DAYS[1]), pt(DAYS[2], { app: 6.8 }), pt(DAYS[3], { awaitingDays: 1 })]
  const outPts = [pt(DAYS[0], { app: 8 }), pt(DAYS[1]), pt(DAYS[2], { app: 2 }), pt(DAYS[3], { awaitingDays: 1 })]
  const netPts = [pt(DAYS[0], { app: -3 }), pt(DAYS[1]), pt(DAYS[2], { app: 4.8 }), pt(DAYS[3], { awaitingDays: 1 })]
  setEraEstimate(inPts[2], 'app', 4.8)
  setEraEstimate(netPts[2], 'app', 4.8)

  it('keeps out a POSITIVE count and the net signed, with the estimated parts beside them', () => {
    const { rows } = flowNetModel(inPts, outPts, netPts)
    expect(rows.map((r) => r.day)).toEqual(DAYS)
    expect(rows[0]).toEqual({ day: DAYS[0], in: 5, out: 8, net: -3 })
    expect(rows[2]).toEqual({ day: DAYS[2], in: 6.8, in__est: 4.8, out: 2, net: 4.8, net__est: 4.8 })
    // a day with no figure is a gap, not a zero
    expect(rows[1]).toEqual({ day: DAYS[1], in: null, out: null, net: null })
  })

  it('a net of cancelling estimates keeps its (zero) estimated part: still ≈', () => {
    const a = pt(DAYS[0], { app: 0.5 })
    const b = pt(DAYS[0], { app: 0.5 })
    const n = pt(DAYS[0], { app: 0 })
    setEraEstimate(a, 'app', 0.5)
    setEraEstimate(b, 'app', 0.5)
    setEraEstimate(n, 'app', 0)
    expect(flowNetModel([a], [b], [n]).rows[0]).toEqual({ day: DAYS[0], in: 0.5, in__est: 0.5, out: 0.5, out__est: 0.5, net: 0, net__est: 0 })
  })

  it('reads one displayed value per bucket: app over sheet over manual over the unreliable ramp', () => {
    const both = pt(DAYS[0], { app: 4, sheet: 9, ramp: 1 })
    const rampOnly = pt(DAYS[1], { ramp: 2 })
    const { rows } = flowNetModel([both, rampOnly], [pt(DAYS[0], { sheet: 3 }), pt(DAYS[1], { ramp: 1 })], [pt(DAYS[0]), pt(DAYS[1])])
    expect(rows.map((r) => [r.in, r.out])).toEqual([[4, 3], [2, 1]])
  })

  it('carries the awaiting days and the week coverage for the band and the tooltip', () => {
    const { info } = flowNetModel(inPts, outPts, netPts)
    expect(info.map((b) => b.awaitingDays)).toEqual([0, 0, 0, 1])
    expect(info.every((b) => b.totalDays === 1)).toBe(true)
    const week = flowNetModel(
      [pt('2026-10-26', { app: 9, observedDays: 5, totalDays: 7 })],
      [pt('2026-10-26', { app: 4, observedDays: 6, totalDays: 7 })],
      [pt('2026-10-26', { app: 5, observedDays: 5, totalDays: 7, awaitingDays: 2 })],
    ).info[0]
    expect(week).toEqual({ observedDays: 6, totalDays: 7, awaitingDays: 2 })
  })

  it('names the era of a bucket that is not the app\'s, and only then', () => {
    const { notes } = flowNetModel(
      [pt(DAYS[0], { app: 1 }), pt(DAYS[1], { sheet: 2 }), pt(DAYS[2], { ramp: 3 }), pt(DAYS[3], { manual: 1 })],
      [pt(DAYS[0], { app: 1 }), pt(DAYS[1], { sheet: 1 }), pt(DAYS[2], { ramp: 1 }), pt(DAYS[3], { manual: 1 })],
      DAYS.map((d) => pt(d)),
    )
    expect(notes).toEqual([null, 'Sheet era (hand-encoded)', 'App ramp — unreliable', 'Manual entry'])
  })
})

// ── A1: lead-in days and the 7-day average ──────────────────────────────────

describe('lead-in loading', () => {
  it('every tab but Overview loads from six days before the range, never from prevFrom', () => {
    const r = resolveStatsRange({ range: '90d' }, '2026-11-04')
    expect(rollingLoadFrom(r.from)).toBe('2026-07-31') // 6 Aug − 6
    expect(rollingLoadFrom(r.from) > r.prevFrom).toBe(true) // would double a 90-day load otherwise
  })

  it('Overview loads from the earlier of prevFrom and the lead-in start; its previous period stays prevFrom … from − 1', () => {
    const long = resolveStatsRange({ range: '30d' }, '2026-11-04')
    expect(overviewLoadFrom(long)).toBe(long.prevFrom)
    // a one-day custom range: prevFrom is one day back, the lead-in start six
    const one = resolveStatsRange({ range: 'custom', from: '2026-10-20', to: '2026-10-20' }, '2026-11-04')
    expect(one.prevFrom).toBe('2026-10-19')
    expect(overviewLoadFrom(one)).toBe('2026-10-14')
    expect(one.prevTo).toBe('2026-10-19') // unchanged: the comparison window does not move
  })

  it('"This month" on the 2nd and 3rd is one or two days long and needs the six days of the month before', () => {
    for (const [today, from, to] of [['2026-11-02', '2026-11-01', '2026-11-01'], ['2026-11-03', '2026-11-01', '2026-11-02']]) {
      const r = resolveStatsRange({ range: 'month' }, today)
      expect([r.from, r.to]).toEqual([from, to])
      expect(rollingLoadFrom(r.from)).toBe('2026-10-26')
      expect(overviewLoadFrom(r)).toBe('2026-10-26')
    }
  })

  it('splits the loaded rows and state into the range and the six lead-in days', () => {
    const rows = ['2026-10-23', '2026-10-24', '2026-10-29', '2026-10-30'].map((d) => row(d, 'resigned', 'total', 1))
    const st = ['2026-10-24', '2026-10-30'].map((d) => state(d, false))
    const out = splitLeadIn(rows, st, '2026-10-30')
    expect(out.rows.map((r) => r.day)).toEqual(['2026-10-30'])
    expect(out.importState.map((s) => s.day)).toEqual(['2026-10-30'])
    expect(out.leadIn.rows.map((r) => r.day)).toEqual(['2026-10-24', '2026-10-29']) // 23 Oct is seven days back
    expect(out.leadIn.importState.map((s) => s.day)).toEqual(['2026-10-24'])
    expect(leadInOf(rows, st, '2026-10-30')).toEqual(out.leadIn)
    expect(leadInAxis('2026-10-30')).toEqual({ from: '2026-10-24', to: '2026-10-29', granularity: 'day' })
  })
})

describe('stackedAverage', () => {
  const dims = [{ key: 'total', label: 'Resigned' }]
  const model = (from: string, to: string, rows: StatRow[], st: ImportStateRow[] = []) =>
    stackedChartModel(rows, 'resigned', dims, { from, to, granularity: 'day', aggregate: 'sum', importState: st })
  const week = (from: string, values: number[]) =>
    values.map((v, i) => row(new Date(Date.parse(`${from}T12:00:00Z`) + i * 86_400_000).toISOString().slice(0, 10), 'resigned', 'total', v))

  it('a one-day range averages over the six lead-in days too', () => {
    const lead = week('2026-10-24', [1, 1, 1, 1, 1, 1])
    const day = [row('2026-10-30', 'resigned', 'total', 8)]
    const avg = stackedAverage(model('2026-10-30', '2026-10-30', day), model(...(['2026-10-24', '2026-10-29'] as const), lead), 'day')!
    expect(avg).toHaveLength(1)
    expect(avg[0]).toMatchObject({ day: '2026-10-30', value: 2, hasEstimate: false, provisional: false }) // (6 + 8) / 7
  })

  it('without the lead-in the first days of a short range have no average', () => {
    const avg = stackedAverage(model('2026-10-30', '2026-10-30', [row('2026-10-30', 'resigned', 'total', 8)]), null, 'day')!
    expect(avg[0].value).toBeNull()
  })

  it('a missing calendar day inside the window gives no partial average', () => {
    const lead = week('2026-10-24', [1, 1, 1, 1, 1, 1]).filter((r) => r.day !== '2026-10-27') // 27 Oct never filed
    const range = week('2026-10-30', [2, 2])
    const avg = stackedAverage(model('2026-10-30', '2026-10-31', range), model('2026-10-24', '2026-10-29', lead), 'day')!
    expect(avg.map((p) => p.value)).toEqual([null, null]) // 27 Oct sits in both windows
    // once the gap is behind the window (27 Oct–2 Nov, all filed) the average is back
    const later = stackedAverage(
      model('2026-11-02', '2026-11-02', [row('2026-11-02', 'resigned', 'total', 7)]),
      model('2026-10-27', '2026-11-01', week('2026-10-27', [3, 3, 3, 3, 3, 3])), 'day',
    )!
    expect(later[0].value).toBe(round((6 * 3 + 7) / 7))
  })

  it('days awaiting an import only inside the lead-in still make the line provisional', () => {
    const lead = week('2026-10-24', [1, 1, 1, 1, 1, 1])
    const leadState = [state('2026-10-24', false), state('2026-10-28', true), state('2026-10-29', true)]
    const rangeState = [state('2026-10-30', false), state('2026-10-31', false)]
    const avg = stackedAverage(
      model('2026-10-30', '2026-10-31', week('2026-10-30', [1, 1]), rangeState),
      model('2026-10-24', '2026-10-29', lead, leadState), 'day',
    )!
    expect(avg.map((p) => [p.value, p.provisional])).toEqual([[1, true], [1, true]]) // 28/29 Oct are in both windows
  })

  it('draws no line at week or month granularity', () => {
    expect(stackedAverage(model('2026-10-30', '2026-10-30', []), null, 'week')).toBeUndefined()
    expect(stackedAverage(model('2026-10-30', '2026-10-30', []), null, 'month')).toBeUndefined()
  })

  function round(n: number) { return Math.round(n * 10000) / 10000 }
})

describe('withAverageColumn', () => {
  const rows = [{ day: '2026-10-30', n: 1 }, { day: '2026-10-31', n: 2 }, { day: '2026-11-01', n: 3 }]
  const cols = [{ key: 'day', label: 'Day' }, { key: 'n', label: 'N' }]
  const avg = rollingAverage(
    [
      { day: '2026-10-30', total: null }, { day: '2026-10-31', total: 7, estimated: true }, { day: '2026-11-01', total: 7, awaiting: true },
    ],
    { window: 1 },
  )

  it('adds a "7-day average" column; ≈ and provisional are text', () => {
    const out = withAverageColumn(rows, cols, avg)
    expect(out.tableColumns.at(-1)).toEqual({ key: ROLLING_AVERAGE_COLUMN_KEY, label: '7-day average' })
    expect(out.tableRows.map((r) => r[ROLLING_AVERAGE_COLUMN_KEY])).toEqual([null, '≈7', '7 (provisional)'])
  })

  it('prints an exact average to one decimal, as the chart tooltip does (10/7 reads 1.4, not 1.43)', () => {
    const days = ['2026-10-26', '2026-10-27', '2026-10-28', '2026-10-29', '2026-10-30', '2026-10-31', '2026-11-01']
    const week = rollingAverage(days.map((day, i) => ({ day, total: i === 6 ? 4 : 1 })))
    expect(week[6].value).toBe(1.4286)
    const out = withAverageColumn(days.map((day) => ({ day, n: 1 })), cols, week)
    expect(out.tableRows.at(-1)![ROLLING_AVERAGE_COLUMN_KEY]).toBe('1.4')
  })

  it('leaves the table alone when there is no average to show', () => {
    expect(withAverageColumn(rows, cols, undefined)).toEqual({ tableRows: rows, tableColumns: cols })
    expect(withAverageColumn(rows, cols, avg.map((p) => ({ ...p, value: null })))).toEqual({ tableRows: rows, tableColumns: cols })
  })
})

describe('rowsWithValues', () => {
  it('keeps the rows only when a plotted-or-tabled number exists', () => {
    expect(rowsWithValues([{ day: 'a', x: null }], ['x'])).toEqual([])
    expect(rowsWithValues([{ day: 'a', x: null }, { day: 'b', x: 0 }], ['x'])).toHaveLength(2)
  })
})

// ── U16: tile trends — direction, tone and wording per metric ───────────────

describe('tileTrend', () => {
  const v = (value: number, hasEstimate = false) => ({ value, estimated: hasEstimate ? value : 0, hasEstimate })
  type Case = [TileTrendKind, number, number, string, 'good' | 'bad' | 'neutral']
  const cases: Case[] = [
    ['temporary_out', 40, 58, '18 fewer out than the previous period ↓', 'good'],
    ['temporary_out', 58, 40, '18 more out than the previous period ↑', 'bad'],
    ['exits', 3, 4, '1 fewer exit than the previous period ↓', 'good'],
    ['exits', 9, 4, '5 more exits than the previous period ↑', 'bad'],
    ['relievers', 10, 12, '2 fewer lacking than the previous period ↓', 'good'],
    ['relievers', 12, 10, '2 more lacking than the previous period ↑', 'bad'],
    ['net', 8, 5, '3 higher than the previous period ↑', 'good'],
    ['net', 2, 5, '3 lower than the previous period ↓', 'bad'],
    ['workforce', 1800, 1818, '18 fewer guards than the previous period ↓', 'neutral'],
    ['workforce', 1801, 1800, '1 more guard than the previous period ↑', 'neutral'],
  ]
  it.each(cases)('%s %i vs %i -> "%s" (%s)', (kind, cur, prev, text, tone) => {
    expect(tileTrend(kind, v(cur), v(prev))).toEqual({ text, tone })
  })

  it('no change is grey and has no direction, for every metric', () => {
    for (const kind of Object.keys({ workforce: 1, net: 1, temporary_out: 1, relievers: 1, exits: 1 }) as TileTrendKind[]) {
      expect(tileTrend(kind, v(5), v(5))).toEqual({ text: 'No change from the previous period →', tone: 'neutral' })
    }
  })

  it('is ≈ with one decimal when either period has an estimate, and the direction follows the rounded figure', () => {
    expect(tileTrend('net', v(6.8, true), v(3))).toEqual({ text: '≈3.8 higher than the previous period ↑', tone: 'good' })
    expect(tileTrend('exits', v(3), v(1.5, true))).toEqual({ text: '≈1.5 more exits than the previous period ↑', tone: 'bad' })
    expect(tileTrend('exits', v(2.02, true), v(2, true))).toEqual({ text: '≈ no change from the previous period →', tone: 'neutral' })
  })

  it('appends the matched-days suffix after the arrow, for a change and for no change', () => {
    const suffix = '(4 matched covered days of 5)'
    expect(tileTrend('exits', v(8), v(4), suffix)).toEqual({ text: '4 more exits than the previous period ↑ (4 matched covered days of 5)', tone: 'bad' })
    expect(tileTrend('net', v(5), v(5), suffix)).toEqual({ text: 'No change from the previous period → (4 matched covered days of 5)', tone: 'neutral' })
    expect(tileTrend('exits', v(8), v(4), '')).toEqual(tileTrend('exits', v(8), v(4)))
    expect(tileTrend('exits', null, v(1), suffix)).toBeUndefined()
  })

  it('has no trend when either period has no data', () => {
    expect(tileTrend('exits', null, v(1))).toBeUndefined()
    expect(tileTrend('exits', v(1), null)).toBeUndefined()
  })

  it('IDOF reads in words with an arrow against the authorized headcount', () => {
    expect(idofTrend(12)).toEqual({ text: '12 below authorized ↓', tone: 'bad' })
    expect(idofTrend(0)).toEqual({ text: 'at authorized →', tone: 'good' })
    expect(idofTrend(-3)).toEqual({ text: '3 above authorized ↑', tone: 'good' })
    expect(idofTrend(null)).toBeUndefined()
  })
})
