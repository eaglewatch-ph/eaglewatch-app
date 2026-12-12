import { describe, it, expect } from 'vitest'
import {
  IMPORT_FED_METRICS, awaitingPartialNote, coveredNote, coveredPrefixThrough, pairedCoveredDays, sumKpiCovered, sumKpiOnDays, sumStatsCovered,
} from './covered'
import { awaitingDaySet, sumKpiStat, sumStats } from './chart-data'
import { kpiAwaitsImport } from './kpi-app-fill'
import { diffStat, tileTrend } from './tab-charts'
import { resolveStatsRange } from './range'
import { EXIT_METRICS } from './thresholds'
import type { ImportStateRow, StatRow } from './types'

// Synthetic data only.
const row = (day: string, metric_key: string, dim: string, value: number, estimated = 0): StatRow =>
  ({ day, metric_key, dim, value, source: 'app', ...(estimated ? { estimated } : {}) })
const state = (day: string, awaiting: boolean): ImportStateRow =>
  ({ day, awaiting, run_day: awaiting ? null : '2026-10-28', window_start: null, batch_events: null, batch_returns: null })
const awaitingOf = (...days: string[]) => awaitingDaySet(days.map((d) => state(d, true)))

const D = ['2026-10-01', '2026-10-02', '2026-10-03', '2026-10-04', '2026-10-05']
const RANGE = { from: D[0], to: D[4], prevFrom: '2026-09-26', prevTo: '2026-09-30' }

describe('IMPORT_FED_METRICS', () => {
  it('is the set the KPI tab already treats as awaiting-able (no KPI behaviour change)', () => {
    expect([...IMPORT_FED_METRICS].sort()).toEqual(
      ['awol_notice', 'backout', 'dismissed', 'movement_in', 'movement_out', 'resigned', 'suspension'],
    )
    expect(kpiAwaitsImport('discipline.resigned.total')).toBe(true)
  })

  it('covers every exit route', () => {
    for (const m of EXIT_METRICS) expect(IMPORT_FED_METRICS.has(m.metricKey)).toBe(true)
  })
})

describe('sumKpiCovered', () => {
  const rows = D.map((d, i) => row(d, 'resigned', 'total', i + 1)) // 1..5

  it('equals sumKpiStat exactly when nothing awaits (golden)', () => {
    const c = sumKpiCovered(rows, 'resigned', 'total', D[0], D[4], new Set())
    expect(c.stat).toEqual(sumKpiStat(rows, 'resigned', 'total', D[0], D[4]))
    expect(c).toMatchObject({ coveredDays: 5, awaitingDays: 0, totalDays: 5, coveredThrough: D[4], awaitingPartial: null })
  })

  it('an awaiting tail is left out of the sum and kept as a lower bound', () => {
    const c = sumKpiCovered(rows, 'resigned', 'total', D[0], D[4], awaitingOf(D[3], D[4]))
    expect(c.stat?.value).toBe(6) // 1+2+3
    expect(c).toMatchObject({ coveredDays: 3, awaitingDays: 2, totalDays: 5, coveredThrough: D[2] })
    expect(c.awaitingPartial?.value).toBe(9) // 4+5
  })

  it('all days awaiting gives null, never 0', () => {
    const c = sumKpiCovered(rows, 'resigned', 'total', D[0], D[4], awaitingOf(...D))
    expect(c.stat).toBeNull()
    expect(c).toMatchObject({ coveredDays: 0, awaitingDays: 5, coveredThrough: null })
    expect(c.awaitingPartial?.value).toBe(15)
  })

  it('an awaiting day that stored a 0 is still unknown, not a covered zero', () => {
    const zeros = D.map((d) => row(d, 'resigned', 'total', 0))
    const c = sumKpiCovered(zeros, 'resigned', 'total', D[0], D[4], awaitingOf(...D))
    expect(c.stat).toBeNull()
    expect(c.awaitingPartial?.value).toBe(0)
  })

  it('a stock metric ignores awaiting days', () => {
    const stock = D.map((d, i) => row(d, 'guard_balance', 'active_workforce', 100 + i))
    const c = sumKpiCovered(stock, 'guard_balance', 'active_workforce', D[0], D[4], awaitingOf(D[4]))
    expect(c.stat).toEqual(sumKpiStat(stock, 'guard_balance', 'active_workforce', D[0], D[4]))
    expect(c).toMatchObject({ awaitingDays: 0, coveredDays: 5, awaitingPartial: null })
  })

  it('estimate flags survive on the covered part', () => {
    const est = [row(D[0], 'movement_in', 'total', 2, 0.5), row(D[1], 'movement_in', 'total', 1), row(D[4], 'movement_in', 'total', 7, 7)]
    const c = sumKpiCovered(est, 'movement_in', 'total', D[0], D[4], awaitingOf(D[4]))
    expect(c.stat).toMatchObject({ value: 3, estimated: 0.5, hasEstimate: true })
    expect(c.awaitingPartial).toMatchObject({ value: 7, hasEstimate: true })
  })

  it('days with no state row are not awaiting; null when the covered days have no rows', () => {
    const c = sumKpiCovered([row(D[4], 'resigned', 'total', 4)], 'resigned', 'total', D[0], D[4], awaitingOf(D[4]))
    expect(c.stat).toBeNull()
    expect(c.coveredDays).toBe(4)
  })
})

describe('sumStatsCovered (the exit triple)', () => {
  const rows = [
    ...D.map((d) => row(d, 'resigned', 'total', 1)),
    ...D.map((d) => row(d, 'dismissed', 'total', 0)),
    row(D[0], 'awol_notice', '4th', 2),
    row(D[4], 'awol_notice', '4th', 3),
  ]

  it('equals the plain triple sum when nothing awaits', () => {
    const plain = sumStats(EXIT_METRICS.map((m) => sumKpiStat(rows, m.metricKey, m.dim, D[0], D[4])))
    expect(sumStatsCovered(rows, EXIT_METRICS, D[0], D[4], new Set()).stat).toEqual(plain)
  })

  it('adds the covered routes and reports the awaiting partial across the three', () => {
    const c = sumStatsCovered(rows, EXIT_METRICS, D[0], D[4], awaitingOf(D[3], D[4]))
    expect(c.stat?.value).toBe(3 + 2) // resigned 1x3 + awol 2
    expect(c.awaitingPartial?.value).toBe(2 + 3) // resigned 1x2 + awol 3
    expect(c).toMatchObject({ coveredDays: 3, awaitingDays: 2, coveredThrough: D[2] })
  })

  it('all awaiting: null stat, partial kept', () => {
    const c = sumStatsCovered(rows, EXIT_METRICS, D[0], D[4], awaitingOf(...D))
    expect(c.stat).toBeNull()
    expect(c.awaitingPartial?.value).toBeGreaterThan(0)
  })
})

describe('notes', () => {
  it('names the covered-through day and the awaiting count', () => {
    expect(coveredNote({ awaitingDays: 2, coveredThrough: '2026-11-03' })).toBe('Through 3 Nov · 2 days awaiting import')
    expect(coveredNote({ awaitingDays: 1, coveredThrough: '2026-11-03' })).toBe('Through 3 Nov · 1 day awaiting import')
    expect(coveredNote({ awaitingDays: 0, coveredThrough: '2026-11-03' })).toBeNull()
    expect(coveredNote({ awaitingDays: 3, coveredThrough: null })).toBe('No day covered yet · 3 days awaiting import')
  })

  it('"+k so far in N awaiting days" only when something is stored on them', () => {
    const p = (value: number, hasEstimate = false) => ({ value, estimated: 0, hasEstimate })
    expect(awaitingPartialNote({ awaitingDays: 2, awaitingPartial: p(3) })).toBe('+3 so far in 2 awaiting days')
    expect(awaitingPartialNote({ awaitingDays: 1, awaitingPartial: p(1) })).toBe('+1 so far in 1 awaiting day')
    expect(awaitingPartialNote({ awaitingDays: 2, awaitingPartial: p(0) })).toBeNull()
    expect(awaitingPartialNote({ awaitingDays: 2, awaitingPartial: null })).toBeNull()
    expect(awaitingPartialNote({ awaitingDays: 0, awaitingPartial: null })).toBeNull()
  })
})

describe('pairedCoveredDays', () => {
  it('pairs every offset when nothing awaits, with no suffix', () => {
    const p = pairedCoveredDays(RANGE, new Set())
    expect(p).toMatchObject({ matchedDays: 5, totalDays: 5, suffix: '' })
    expect(p.current).toEqual(D)
    expect(p.previous).toEqual(['2026-09-26', '2026-09-27', '2026-09-28', '2026-09-29', '2026-09-30'])
  })

  it('an internal gap drops that offset only: days 1,3,4,5 matched', () => {
    const p = pairedCoveredDays(RANGE, awaitingOf(D[1]))
    expect(p.current).toEqual([D[0], D[2], D[3], D[4]])
    expect(p.previous).toEqual(['2026-09-26', '2026-09-28', '2026-09-29', '2026-09-30'])
    expect(p.suffix).toBe('(4 matched covered days of 5)')
  })

  it('the previous period can have its own awaiting days', () => {
    const p = pairedCoveredDays(RANGE, awaitingOf('2026-09-30', D[0]))
    expect(p.current).toEqual([D[1], D[2], D[3]])
    expect(p.suffix).toBe('(3 matched covered days of 5)')
  })

  it('zero pairs when every offset has an awaiting side', () => {
    const p = pairedCoveredDays(RANGE, awaitingOf(...D))
    expect(p).toMatchObject({ matchedDays: 0, current: [], previous: [], suffix: '(0 matched covered days of 5)' })
  })

  it('crosses 1 January and a month start through the range resolver', () => {
    const r = resolveStatsRange({ range: 'ytd' }, '2027-01-04') // yesterday 2027-01-03; ytd 1-3 Jan 2027
    const p = pairedCoveredDays(r, awaitingOf('2027-01-02'))
    expect(r.prevFrom).toBe('2026-12-29')
    expect(p.current).toEqual(['2027-01-01', '2027-01-03'])
    expect(p.previous).toEqual(['2026-12-29', '2026-12-31'])
    const m = resolveStatsRange({ range: 'month' }, '2026-11-02') // 1 Nov only
    expect(pairedCoveredDays(m, new Set())).toMatchObject({ matchedDays: 1, totalDays: 1, suffix: '' })
  })
})

describe('paired trend (sumKpiOnDays + tileTrend)', () => {
  const cur = D.map((d, i) => row(d, 'resigned', 'total', [2, 9, 2, 2, 2][i]))
  const prev = ['2026-09-26', '2026-09-27', '2026-09-28', '2026-09-29', '2026-09-30'].map((d) => row(d, 'resigned', 'total', 1))
  const rows = [...cur, ...prev]

  it('golden: fully covered periods reproduce the plain trend byte for byte', () => {
    const p = pairedCoveredDays(RANGE, new Set())
    const paired = tileTrend('exits', sumKpiOnDays(rows, 'resigned', 'total', p.current), sumKpiOnDays(rows, 'resigned', 'total', p.previous), p.suffix)
    const plain = tileTrend('exits', sumKpiStat(rows, 'resigned', 'total', RANGE.from, RANGE.to), sumKpiStat(rows, 'resigned', 'total', RANGE.prevFrom, RANGE.prevTo))
    expect(paired).toEqual(plain)
  })

  it('sums current and previous over exactly the matched pairs, with the suffix', () => {
    const p = pairedCoveredDays(RANGE, awaitingOf(D[1]))
    const current = sumKpiOnDays(rows, 'resigned', 'total', p.current)
    const previous = sumKpiOnDays(rows, 'resigned', 'total', p.previous)
    expect([current?.value, previous?.value]).toEqual([8, 4]) // the 9 on the awaiting day is out
    expect(tileTrend('exits', current, previous, p.suffix)).toEqual({
      text: '4 more exits than the previous period ↑ (4 matched covered days of 5)', tone: 'bad',
    })
  })

  it('zero pairs gives no trend', () => {
    const p = pairedCoveredDays(RANGE, awaitingOf(...D))
    expect(sumKpiOnDays(rows, 'resigned', 'total', p.current)).toBeNull()
    expect(tileTrend('exits', sumKpiOnDays(rows, 'resigned', 'total', p.current), sumKpiOnDays(rows, 'resigned', 'total', p.previous), p.suffix)).toBeUndefined()
  })

  it('works for a net (in - out) pair too', () => {
    const net = [row(D[0], 'movement_in', 'total', 3), row(D[0], 'movement_out', 'total', 1)]
    const p = pairedCoveredDays(RANGE, new Set())
    expect(diffStat(sumKpiOnDays(net, 'movement_in', 'total', p.current), sumKpiOnDays(net, 'movement_out', 'total', p.current))?.value).toBe(2)
  })
})

describe('coveredPrefixThrough', () => {
  it('is the last day of the contiguous covered run from the first day', () => {
    expect(coveredPrefixThrough(D[0], D[4], new Set())).toBe(D[4])
    expect(coveredPrefixThrough(D[0], D[4], awaitingOf(D[3], D[4]))).toBe(D[2])
    expect(coveredPrefixThrough(D[0], D[4], awaitingOf(D[1]))).toBe(D[0]) // D[2..4] covered, but not claimed
    expect(coveredPrefixThrough(D[0], D[4], awaitingOf(D[0]))).toBeNull()
  })
})
