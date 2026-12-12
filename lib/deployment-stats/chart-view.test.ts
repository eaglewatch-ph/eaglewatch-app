import { describe, it, expect } from 'vitest'
import { addDaysPHT } from '@/lib/datetime/pht'
import {
  AWAITING_COLUMN_LABEL, AWAITING_LABEL, COVERAGE_COLUMN_LABEL, OVERLAY_LABEL_CHAR_PX, OVERLAY_LABEL_GAP_PX,
  ROLLING_AVERAGE_KEY, awaitingWordingText, coverageChipModel, niceDomain, outsideLabelGutterPx, rollingAverage,
  rollingAverageLineData, stackedDayPoints, wrapOverlayLabel, type RollingDayPoint,
  awaitingNote, awaitingRanges, bucketEndOf, bucketStartOf, coverageNote, dayMonthLabel, eraAxisInfo,
  eraChartHasEstimate, eraEstKey, eraRowIsEstimated, eraTooltipModel, estimateNote, exactKey, isIsolatedPoint,
  isolatedDays,
  expandTableColumns, importDayLabel, importDaysFromState, importMarks, importPhrase, importsCovering,
  mergeEraRows, overlayLabelOffset, placeOverlayLabels, provisionalRange, splitStackedPart, stackedChartHasEstimate,
  stackedTableColumns, stackedTableRows, stackedTooltipModel, withExactParts, withNegatedDims, provisionalWordingText,
} from './chart-view'
import {
  NOT_SPLIT_KEY, buildStackedSeries, setEraEstimate, stackedBucketInfo, type EraPoint, type StackedRow,
} from './chart-data'
import { coverageFor } from './coverage'
import type { ImportStateRow, StatRow } from './types'

function row(day: string, dim: string, value: number, estimated?: number): StatRow {
  return { day, metric_key: 'movement_in', dim, value, source: 'app', ...(estimated ? { estimated } : {}) }
}
const point = (day: string, over: Partial<EraPoint> = {}): EraPoint =>
  ({ day, sheet: null, ramp: null, app: null, manual: null, ...over })

describe('day labels', () => {
  it('prints day first, PHT-safe', () => {
    expect(dayMonthLabel('2026-10-28')).toBe('28 Oct')
    expect(dayMonthLabel('2026-01-01')).toBe('1 Jan')
    expect(importDayLabel('2026-10-28')).toBe('Import 28 Oct')
  })
  it('collects distinct run days from the import state, ascending', () => {
    const st = (day: string, run_day: string | null): ImportStateRow =>
      ({ day, awaiting: run_day === null, run_day, window_start: null, batch_events: null, batch_returns: null })
    expect(importDaysFromState([st('2026-10-27', '2026-10-28'), st('2026-10-22', '2026-10-21'), st('2026-10-28', '2026-10-28'), st('2026-10-30', null)]))
      .toEqual(['2026-10-21', '2026-10-28'])
    expect(importDaysFromState(undefined)).toEqual([])
  })
  it('draws a marker for each end of a window\'s run days (first_run_day … run_day), not for its end day', () => {
    const st = (day: string): ImportStateRow =>
      ({ day, awaiting: false, run_day: '2026-11-04', window_start: null, batch_events: null, batch_returns: null, window_end: '2026-11-03', first_run_day: '2026-11-03' })
    expect(importDaysFromState([st('2026-11-01'), st('2026-11-02')])).toEqual(['2026-11-03', '2026-11-04'])
    // an old-schema row (no first_run_day) is just its run day
    expect(importDaysFromState([{ day: '2026-11-01', awaiting: false, run_day: '2026-11-04', window_start: null, batch_events: null, batch_returns: null }]))
      .toEqual(['2026-11-04'])
  })
})

describe('buckets', () => {
  it('finds a bucket start and end', () => {
    expect(bucketStartOf('2026-10-28', 'day')).toBe('2026-10-28')
    expect(bucketStartOf('2026-10-28', 'week')).toBe('2026-10-26') // Monday
    expect(bucketStartOf('2026-10-28', 'month')).toBe('2026-10-01')
    expect(bucketEndOf('2026-10-26', 'week')).toBe('2026-11-01')
    expect(bucketEndOf('2026-10-01', 'month')).toBe('2026-10-31')
    expect(bucketEndOf('2026-10-28', 'day')).toBe('2026-10-28')
  })
})

describe('importMarks', () => {
  const days = ['2026-10-19', '2026-10-26']
  it('maps a run day onto the bucket that holds it and drops days outside the axis', () => {
    expect(importMarks(['2026-10-28', '2026-09-01', '2026-11-30'], days, 'week')).toEqual([
      { x: '2026-10-26', days: ['2026-10-28'], label: 'Import 28 Oct', short: '28 Oct' },
    ])
  })
  it('day granularity labels the day itself', () => {
    expect(importMarks(['2026-10-26'], days, 'day')).toEqual([
      { x: '2026-10-26', days: ['2026-10-26'], label: 'Import 26 Oct', short: '26 Oct' },
    ])
  })
  it('groups two runs inside one bucket into one line', () => {
    expect(importMarks(['2026-10-27', '2026-10-21'], ['2026-10-01'], 'month')).toEqual([
      { x: '2026-10-01', days: ['2026-10-21', '2026-10-27'], label: 'Import 21 Oct, 27 Oct', short: '21 Oct, 27 Oct' },
    ])
  })
  it('tolerates no run days', () => {
    expect(importMarks(undefined, days, 'week')).toEqual([])
  })
})

describe('awaitingRanges', () => {
  it('joins neighbouring awaiting buckets and splits at an exact one', () => {
    const b = (day: string, awaiting: number) => ({ day, awaiting })
    expect(awaitingRanges([b('a', 0), b('b', 1), b('c', 3), b('d', 0), b('e', 2)]))
      .toEqual([{ x1: 'b', x2: 'c' }, { x1: 'e', x2: 'e' }])
    expect(awaitingRanges([b('a', 0), b('b', 0)])).toEqual([])
    expect(awaitingRanges([])).toEqual([])
  })
})

describe('provisionalRange', () => {
  const days = ['2026-10-26', '2026-10-27', '2026-10-28', '2026-10-29']
  it('runs from the day to the last bucket', () => {
    expect(provisionalRange(days, '2026-10-28', 'day')).toEqual({ x1: '2026-10-28', x2: '2026-10-29' })
  })
  it('uses the bucket holding the day for week buckets', () => {
    expect(provisionalRange(['2026-10-19', '2026-10-26'], '2026-10-28', 'week')).toEqual({ x1: '2026-10-26', x2: '2026-10-26' })
  })
  it('shades everything when the day is before the axis, nothing when after it', () => {
    expect(provisionalRange(days, '2026-01-01', 'day')).toEqual({ x1: '2026-10-26', x2: '2026-10-29' })
    expect(provisionalRange(days, '2026-10-30', 'day')).toBeNull()
  })
  it('shades nothing without a day or an axis', () => {
    expect(provisionalRange(days, null, 'day')).toBeNull()
    expect(provisionalRange(days, undefined, 'day')).toBeNull()
    expect(provisionalRange([], '2026-10-28', 'day')).toBeNull()
  })
})

describe('placeOverlayLabels', () => {
  type Mark = { x: string; label: string; short?: string }
  type Placed = { row: number; side: 'left' | 'right'; text: 'full' | 'short' } | null
  const daysOf = (n: number) => Array.from({ length: n }, (_, i) => `b${i}`)
  // `label`/`short` as importMarks makes them: "Import 10 Oct" and the date alone.
  const markAt = (idx: number, date = '10 Oct'): Mark => ({ x: `b${idx}`, label: `Import ${date}`, short: date })
  /** The band over the last `n` buckets of `days`. */
  const tail = (days: string[], n: number) => ({ x1: days[days.length - n], x2: days[days.length - 1] })

  /** The x span each placed label covers, per row, worked out from the same estimate the helper
   *  documents (6.8px a character, 4px from the line) — so the checks run against the geometry,
   *  not against the helper's own list. */
  function spansByRow(
    marks: Mark[], days: string[], plotWidthPx: number, placed: Placed[],
  ): Map<number, Array<[number, number]>> {
    const out = new Map<number, Array<[number, number]>>()
    placed.forEach((p, i) => {
      if (!p) return
      const x = days.length > 1 ? (days.indexOf(marks[i].x) / (days.length - 1)) * plotWidthPx : 0
      const w = (p.text === 'short' ? marks[i].short! : marks[i].label).length * OVERLAY_LABEL_CHAR_PX
      const span: [number, number] = p.side === 'left' ? [x - 4 - w, x - 4] : [x + 4, x + 4 + w]
      out.set(p.row, [...(out.get(p.row) ?? []), span])
    })
    return out
  }
  /** No label has ANOTHER mark's line inside its span (measured without the gap). */
  function expectNoLineThroughText(marks: Mark[], days: string[], plotWidthPx: number, placed: Placed[]) {
    const xs = marks.map((m) => (days.length > 1 ? (days.indexOf(m.x) / (days.length - 1)) * plotWidthPx : 0))
    placed.forEach((p, i) => {
      if (!p) return
      const [a, b] = [...spansByRow([marks[i]], days, plotWidthPx, [p]).values()][0][0]
      xs.forEach((lx, j) => {
        if (j !== i) expect(lx < a || lx > b, `mark ${i}'s text [${a}, ${b}] runs through mark ${j}'s line at ${lx}`).toBe(true)
      })
    })
  }
  /** Every label is inside the plot, and two on one row are at least the gap apart. */
  function expectTidy(spans: Map<number, Array<[number, number]>>, plotWidthPx: number) {
    for (const row of spans.values()) {
      for (const [a, b] of row) {
        expect(a).toBeGreaterThanOrEqual(0)
        expect(b).toBeLessThanOrEqual(plotWidthPx)
      }
      const sorted = [...row].sort((p, q) => p[0] - q[0])
      for (let k = 1; k < sorted.length; k++) {
        expect(sorted[k][0] - sorted[k - 1][1]).toBeGreaterThanOrEqual(OVERLAY_LABEL_GAP_PX)
      }
    }
  }

  it('phone, 30-day range, 3 imports and an awaiting band: every line labelled, none with a line through its text', () => {
    const days = daysOf(30)
    const marks = [markAt(6, '10 Oct'), markAt(13, '17 Oct'), markAt(20, '24 Oct')]
    const r = placeOverlayLabels({ marks, days, awaiting: [tail(days, 9)], plotWidthPx: 270 })
    // Lines at x = 55.9 / 121.0 / 186.2; the band (25 Oct on) is 74px wide. Its full label (190px) and
    // "Not yet covered" (102px) would both run through the 24 Oct line; "Pending" (48px) fits inside the band.
    expect(r.awaiting).toEqual([{ row: 0, text: 'pending' }])
    expect(r.provisional).toBeNull()
    // The latest import (the band's edge) places first, on the first import row (row 1; row 0 is the
    // band's). At 12px "Import 24 Oct" (88px) fits neither side of its line (it would cover the 17 Oct
    // line on the left and run off the plot on the right): just the date, on its left.
    expect(r.marks[2]).toEqual({ row: 1, side: 'left', text: 'short' })
    // 17 Oct, on the other row: the full text crosses the 10 Oct and 24 Oct lines either way; the date fits on its left.
    expect(r.marks[1]).toEqual({ row: 2, side: 'left', text: 'short' })
    // 10 Oct: the full text would start left of the plot on its left and cross the 17 Oct line on its right.
    expect(r.marks[0]).toEqual({ row: 1, side: 'left', text: 'short' })
    const spans = spansByRow(marks, days, 270, r.marks)
    expect(spans.get(0)).toBeUndefined() // nothing shares the band label's row
    expectTidy(spans, 270)
    expectNoLineThroughText(marks, days, 270, r.marks)
  })

  it('desktop, 30-day range: the band shortens to "Not yet covered" beside the 24 Oct line; the imports keep their full text', () => {
    const days = daysOf(30)
    const marks = [markAt(6, '10 Oct'), markAt(13, '17 Oct'), markAt(20, '24 Oct')]
    const r = placeOverlayLabels({ marks, days, awaiting: [tail(days, 9)], plotWidthPx: 480 })
    // Lines at x = 99.3 / 215.2 / 331.0; the full 190px label would run from 286 through the 24 Oct line.
    expect(r.awaiting).toEqual([{ row: 0, text: 'short' }])
    expect(r.marks).toEqual([
      { row: 1, side: 'left', text: 'full' },
      { row: 2, side: 'left', text: 'full' },
      { row: 1, side: 'left', text: 'full' },
    ])
  })

  it('a band with no import line anywhere near keeps its full label', () => {
    const days = daysOf(30)
    const r = placeOverlayLabels({ marks: [markAt(2)], days, awaiting: [tail(days, 9)], plotWidthPx: 480 })
    expect(r.awaiting).toEqual([{ row: 0, text: 'full' }])
  })

  it('without corner labels the imports alternate rows 0 and 1, the latest on row 0', () => {
    const days = daysOf(30)
    const marks = [markAt(8), markAt(15), markAt(22), markAt(29)]
    const r = placeOverlayLabels({ marks, days, plotWidthPx: 480 })
    expect(r.awaiting).toEqual([])
    expect(r.provisional).toBeNull()
    expect(r.marks.map((m) => m?.row)).toEqual([1, 0, 1, 0])
    expect(r.marks.every((m) => m?.side === 'left' && m.text === 'full')).toBe(true)
    expectTidy(spansByRow(marks, days, 480, r.marks), 480)
  })

  it('the band and the provisional label share the same last days: rows 0 and 1; the imports use rows 2 and 3', () => {
    const days = daysOf(30)
    const marks = [markAt(8), markAt(14), markAt(20)]
    const r = placeOverlayLabels({
      marks, days, awaiting: [tail(days, 9)], provisional: tail(days, 2), plotWidthPx: 480,
    })
    expect(r.awaiting).toEqual([{ row: 0, text: 'short' }])
    expect(r.provisional).toEqual({ row: 1, text: 'full' })
    expect(r.marks.map((m) => m?.row)).toEqual([2, 3, 2])
  })

  it('provisional alone takes row 0 and the imports start below it', () => {
    const days = daysOf(30)
    const r = placeOverlayLabels({
      marks: [markAt(10), markAt(20)], days, provisional: tail(days, 2), plotWidthPx: 480,
    })
    expect(r.awaiting).toEqual([])
    expect(r.provisional).toEqual({ row: 0, text: 'full' })
    expect(r.marks.map((m) => m?.row)).toEqual([2, 1]) // the later import takes the first import row
  })

  it('a dropped band label hands its row to the imports (the band itself is still drawn by the chart)', () => {
    // 481 buckets over 480px (1px each): the latest import is at 470 and the band covers the last 10 days,
    // so even "Pending" (428 - 476) would run through that line: the label goes, and the latest import
    // takes the top row the band would have had.
    const days = daysOf(481)
    const marks = [markAt(300), markAt(470)]
    const r = placeOverlayLabels({ marks, days, awaiting: [tail(days, 10)], plotWidthPx: 480 })
    expect(r.awaiting).toEqual([null])
    expect(r.marks[1]).toEqual({ row: 0, side: 'left', text: 'full' })
  })

  it('places from the latest import back, whatever order the marks come in', () => {
    const days = daysOf(30)
    const ascending = [markAt(10), markAt(20), markAt(29)]
    const shuffled = [ascending[1], ascending[2], ascending[0]]
    const a = placeOverlayLabels({ marks: ascending, days, plotWidthPx: 480 })
    const s = placeOverlayLabels({ marks: shuffled, days, plotWidthPx: 480 })
    expect(a.marks.map((m) => m?.row)).toEqual([0, 1, 0]) // 29 first (row 0), then 20 (row 1), then 10 (row 0)
    expect(s.marks).toEqual([a.marks[1], a.marks[2], a.marks[0]])
  })

  it('a crowded long range (300 buckets, weekly imports, 11px apart) draws lines only: no text fits between two lines', () => {
    const days = daysOf(300)
    const marks = Array.from({ length: 43 }, (_, k) => markAt(k * 7))
    const r = placeOverlayLabels({ marks, days, awaiting: [tail(days, 4)], plotWidthPx: 480 })
    expect(r.marks.every((m) => m === null)).toBe(true) // even "10 Oct" (41px) is wider than the room between two lines
    expect(r.awaiting).toEqual([null])
  })

  it('a moderately crowded range (60 buckets, weekly imports, 57px apart): the date alone fits between two lines', () => {
    const days = daysOf(60)
    const marks = Array.from({ length: 9 }, (_, k) => markAt(k * 7))
    const r = placeOverlayLabels({ marks, days, plotWidthPx: 480 })
    expect(r.marks.every((m) => m !== null && m.text === 'short')).toBe(true) // "Import 10 Oct" (88px) would cross the next line
    expect(r.marks[8]).toEqual({ row: 0, side: 'left', text: 'short' }) // the latest on the first import row
    expect(r.marks[0]).toEqual({ row: 0, side: 'right', text: 'short' }) // the first line is at the left edge
    expectTidy(spansByRow(marks, days, 480, r.marks), 480)
    expectNoLineThroughText(marks, days, 480, r.marks)
  })

  it('uses just the date where the full text has no room on either side or row', () => {
    // 3 buckets over 100px: the middle line is at x = 50. "Import 10 Oct" (88.4px) fits neither
    // side of it; "10 Oct" (40.8px) fits on its left.
    const r = placeOverlayLabels({
      marks: [markAt(1)], days: daysOf(3), plotWidthPx: 100,
    })
    expect(r.marks).toEqual([{ row: 0, side: 'left', text: 'short' }])
  })

  it('tries only the full text when the mark has no short form', () => {
    const r = placeOverlayLabels({
      marks: [{ x: 'b1', label: 'Import 10 Oct' }], days: daysOf(3), plotWidthPx: 100,
    })
    expect(r.marks).toEqual([null])
  })

  it('never puts text outside the plot: a label that fits nowhere gets null (its line stays)', () => {
    // 3 buckets over 60px: the middle line is at x = 30. The date (40.8px) would run to -14.8 on the
    // left of the line and to 74.8 on its right.
    const r = placeOverlayLabels({
      marks: [markAt(1)], days: daysOf(3), plotWidthPx: 60,
    })
    expect(r.marks).toEqual([null])
  })

  it('a single bucket puts the line at x = 0, so the label goes to its right', () => {
    const r = placeOverlayLabels({
      marks: [markAt(0)], days: daysOf(1), plotWidthPx: 270,
    })
    expect(r.marks).toEqual([{ row: 0, side: 'right', text: 'full' }])
  })

  it('keeps a label the gap away from another mark\'s line, not just off it', () => {
    // 481 buckets over 480px = 1px each. Mark 300 (the latest) would put "Import 10 Oct" left of its
    // line over [207.6, 296]; the other line at 219 is inside that span, so the text goes to the right.
    // Mark 219 puts its text over [126.6, 215]: the line at 300 is far, but 215 + 6 > 219 would not clear a
    // line at 220 — see the next case for the gap itself.
    const days = daysOf(481)
    const marks = [markAt(219), markAt(300)]
    const r = placeOverlayLabels({ marks, days, plotWidthPx: 480 })
    expect(r.marks[1]).toEqual({ row: 0, side: 'right', text: 'full' })
    expect(r.marks[0]).toEqual({ row: 1, side: 'left', text: 'full' })
    expectNoLineThroughText(marks, days, 480, r.marks)
    // a line 4px short of the span (closer than the 6px gap) also pushes the text to the other side
    const near = [markAt(203), markAt(300)] // 300's left span starts at 207.6; 203 is 4.6px before it
    const n = placeOverlayLabels({ marks: near, days, plotWidthPx: 480 })
    expect(n.marks[1]).toEqual({ row: 0, side: 'right', text: 'full' })
  })

  it('a label never spans another mark\'s line, whichever way the marks are given', () => {
    // Four lines 30px apart on a 480px plot: neither the full text nor the date fits between two
    // lines, so only the outermost can be labelled — on its outer side.
    const days = daysOf(481)
    const marks = [markAt(150), markAt(180), markAt(210), markAt(240)]
    const r = placeOverlayLabels({ marks, days, plotWidthPx: 480 })
    expect(r.marks[3]).toEqual({ row: 0, side: 'right', text: 'full' }) // latest: free to its right
    expect(r.marks[0]).toEqual({ row: 1, side: 'left', text: 'full' }) // rank 3 -> row 1; free to its left
    expect(r.marks[1]).toBeNull()
    expect(r.marks[2]).toBeNull()
    expectNoLineThroughText(marks, days, 480, r.marks)
    const reversed = placeOverlayLabels({
      marks: [...marks].reverse(), days, plotWidthPx: 480,
    })
    expect([...reversed.marks].reverse()).toEqual(r.marks)
  })

  it('gives null to a mark that is not on the axis, and places the others', () => {
    const r = placeOverlayLabels({
      marks: [{ x: 'nope', label: 'Import 1 Oct', short: '1 Oct' }, markAt(20)],
      days: daysOf(30), plotWidthPx: 480,
    })
    expect(r.marks[0]).toBeNull()
    expect(r.marks[1]).toEqual({ row: 0, side: 'left', text: 'full' })
  })

  it('has nothing to place without marks', () => {
    const days = daysOf(5)
    expect(placeOverlayLabels({ marks: [], days, plotWidthPx: 270 }))
      .toEqual({ awaiting: [], provisional: null, marks: [] })
    // a band and a provisional shading still get their rows: the band's label fits (no lines anywhere)
    expect(placeOverlayLabels({ marks: [], days, awaiting: [tail(days, 2)], provisional: tail(days, 1), plotWidthPx: 480 }))
      .toEqual({ awaiting: [{ row: 0, text: 'full' }], provisional: { row: 1, text: 'full' }, marks: [] })
  })
})

// A4: on a long range the "not yet covered" band is narrow (a few days of 90 or 300 buckets) and the
// last import's line is its left edge. The band's label must not run through that line or any other,
// and never shares a row with the last import's label. The widths are the ones that broke: the phone's
// 270px and the desktop's 480px plot, each also with the right margin widened for an outside-right
// threshold label (the Discipline tab's watch level), which takes that gutter off the plot.
describe('placeOverlayLabels — the awaiting band on long ranges (A4)', () => {
  const GUTTER = outsideLabelGutterPx(['Watch level — 3 exits/day'])
  const PLOTS = {
    phone: 270,
    'phone, margin widened': 270 - (GUTTER - 8),
    desktop: 480,
    'desktop, margin widened': 480 - (GUTTER - 8),
  } as const

  /** `len` days ending 3 Nov 2026 with an import every `every` days, the last one `awaitingDays` before
   *  the end — so the band covers the last `awaitingDays` days. Built the way the charts build it. */
  function longRange(len: number, every: number, awaitingDays: number) {
    const end = '2026-11-03'
    const days = Array.from({ length: len }, (_, i) => addDaysPHT(end, i - (len - 1)))
    const lastImport = addDaysPHT(end, -awaitingDays)
    const importDays: string[] = []
    for (let d = lastImport; d >= days[0]; d = addDaysPHT(d, -every)) importDays.unshift(d)
    return {
      days,
      marks: importMarks(importDays, days, 'day'),
      awaiting: awaitingRanges(days.map((day) => ({ day, awaiting: day > lastImport ? 1 : 0 }))),
    }
  }
  const layoutOf = (len: number, every: number, awaitingDays: number, plotWidthPx: number) => {
    const r = longRange(len, every, awaitingDays)
    return { ...r, plotWidthPx, layout: placeOverlayLabels({ marks: r.marks, days: r.days, awaiting: r.awaiting, plotWidthPx }) }
  }
  const SCENARIOS: Array<[string, number, number, number]> = [
    ['90d, weekly import, band 3d', 90, 7, 3],
    ['90d, weekly import, band 10d', 90, 7, 10],
    ['90d, weekly import, band 21d (two imports missed)', 90, 7, 21],
    ['90d, weekly import, band 38d', 90, 7, 38],
    ['90d, twice-weekly import, band 2d', 90, 4, 2],
    ['YTD (307d), weekly import, band 3d', 307, 7, 3],
    ['YTD, weekly import, band 40d', 307, 7, 40],
    ['YTD, twice-weekly import, band 2d', 307, 4, 2],
  ]

  it.each(SCENARIOS)('%s: the band label runs through no import line and shares no row with an import label', (_name, len, every, aw) => {
    for (const plotWidthPx of Object.values(PLOTS)) {
      const { days, marks, awaiting, layout } = layoutOf(len, every, aw, plotWidthPx)
      const x = (key: string) => (days.indexOf(key) / (days.length - 1)) * plotWidthPx
      const lines = marks.map((m) => x(m.x))
      const band = layout.awaiting[0]
      if (band) {
        const chars = awaitingWordingText(band.text).length
        const end = x(awaiting[0].x2) - 4
        const span = [end - chars * OVERLAY_LABEL_CHAR_PX, end]
        expect(span[0], `inside the plot at ${plotWidthPx}`).toBeGreaterThanOrEqual(0)
        for (const lx of lines) {
          expect(lx <= span[0] - OVERLAY_LABEL_GAP_PX || lx >= span[1] + OVERLAY_LABEL_GAP_PX,
            `"${awaitingWordingText(band.text)}" [${span[0].toFixed(1)}, ${span[1].toFixed(1)}] at ${plotWidthPx}px runs through the line at ${lx.toFixed(1)}`).toBe(true)
        }
        // the import labels start under the band's row
        for (const m of layout.marks) if (m) expect(m.row).toBeGreaterThan(band.row)
      }
      // and the last import's own label (when it has one) is clear of every other line
      const spans = layout.marks.map((p, i) => {
        if (!p) return null
        const w = (p.text === 'short' ? marks[i].short : marks[i].label).length * OVERLAY_LABEL_CHAR_PX
        const lx = lines[i]
        return p.side === 'left' ? [lx - 4 - w, lx - 4] : [lx + 4, lx + 4 + w]
      })
      spans.forEach((s, i) => {
        if (!s) return
        expect(s[0]).toBeGreaterThanOrEqual(0)
        expect(s[1]).toBeLessThanOrEqual(plotWidthPx)
        lines.forEach((lx, j) => { if (j !== i) expect(lx < s[0] || lx > s[1]).toBe(true) })
      })
    }
  })

  it('a 3-day band on a 90-day range is too narrow for any wording: the label goes, at every width', () => {
    for (const [name, plotWidthPx] of Object.entries(PLOTS)) {
      const { layout, marks } = layoutOf(90, 7, 3, plotWidthPx)
      expect(layout.awaiting, name).toEqual([null])
      // 13 weekly lines 37px apart (or less): not even a date fits between two of them
      expect(marks).toHaveLength(13)
    }
  })

  it('YTD (300+ buckets): a few days of band and a line every 7 buckets leave no room for any text', () => {
    for (const [name, plotWidthPx] of Object.entries(PLOTS)) {
      const { layout, marks } = layoutOf(307, 7, 3, plotWidthPx)
      expect(layout.awaiting, name).toEqual([null])
      expect(layout.marks.every((m) => m === null), name).toBe(true)
      expect(marks.length).toBeGreaterThan(40) // lines only
    }
  })

  it('a band that is wide enough but not for the full text shortens: "Not yet covered", then "Pending"', () => {
    // 90 days, last import 21 days back: desktop has room for "Not yet covered" beside the line, the
    // phone (and the desktop once its margin is widened) only for "Pending", and the narrowest plot for neither.
    expect(layoutOf(90, 7, 21, PLOTS.desktop).layout.awaiting).toEqual([{ row: 0, text: 'short' }])
    expect(layoutOf(90, 7, 21, PLOTS['desktop, margin widened']).layout.awaiting).toEqual([{ row: 0, text: 'pending' }])
    expect(layoutOf(90, 7, 21, PLOTS.phone).layout.awaiting).toEqual([{ row: 0, text: 'pending' }])
    expect(layoutOf(90, 7, 21, PLOTS['phone, margin widened']).layout.awaiting).toEqual([null])
  })

  it('the widened margin changes the answer: the same YTD band is "Pending" on a 480px plot and gone on 407px', () => {
    expect(layoutOf(307, 7, 40, PLOTS.desktop).layout.awaiting).toEqual([{ row: 0, text: 'pending' }])
    expect(layoutOf(307, 7, 40, PLOTS['desktop, margin widened']).layout.awaiting).toEqual([null])
  })

  it('a wide band (38 days) keeps the full wording on a desktop plot, and the last import label sits a row below it', () => {
    const { layout, marks } = layoutOf(90, 7, 38, PLOTS.desktop)
    expect(layout.awaiting).toEqual([{ row: 0, text: 'full' }])
    const last = layout.marks[marks.length - 1]
    expect(last).not.toBeNull()
    expect(last!.row).toBe(1)
  })
})

describe('outside labels', () => {
  it('wraps whole words greedily, never splitting one', () => {
    expect(wrapOverlayLabel('Extraordinarily long')).toEqual(['Extraordinarily', 'long'])
    expect(wrapOverlayLabel('a b c', 3)).toEqual(['a b', 'c'])
    expect(wrapOverlayLabel('')).toEqual([])
  })
  // F4: the " — " in "Watch level — 3 exits/day" used to wrap as "Watch level" / "— 3" / "exits/day", a line led by a dash.
  it('breaks at the " — " separator first, so the label reads as its two clauses and no line starts with a dash', () => {
    expect(wrapOverlayLabel('Watch level — 3 exits/day')).toEqual(['Watch level', '3 exits/day'])
    for (const text of ['Watch level — 3 exits/day', 'A fairly long first clause — and a long second clause', 'Hi — there']) {
      for (const line of wrapOverlayLabel(text)) expect(line.startsWith('—')).toBe(false)
    }
    // each clause still wraps by whole words when it is too long for one line
    expect(wrapOverlayLabel('A fairly long first clause — and a long second clause')).toEqual(
      ['A fairly', 'long first', 'clause', 'and a long', 'second', 'clause'],
    )
    // an en dash separates the same way; a dash glued to a word (or a hyphen) is not a separator
    expect(wrapOverlayLabel('Watch level – 3 exits/day')).toEqual(['Watch level', '3 exits/day'])
    expect(wrapOverlayLabel('Year-to-date')).toEqual(['Year-to-date'])
  })
  it('sizes the gutter from the widest wrapped line, 0 for no labels', () => {
    expect(outsideLabelGutterPx([])).toBe(0)
    // "Watch level" = 11 chars x 6.8 + 4 beside the plot + 2 at the edge
    expect(outsideLabelGutterPx(['Watch level — 3 exits/day'])).toBe(Math.ceil(11 * OVERLAY_LABEL_CHAR_PX + 4 + 2))
    expect(outsideLabelGutterPx(['Short', 'Watch level — 3 exits/day'])).toBe(outsideLabelGutterPx(['Watch level — 3 exits/day']))
    // the widest line of the BROKEN label sizes it (not the pre-split text): "beta gamma" = 10 chars is the longest here
    expect(outsideLabelGutterPx(['Alpha — beta gamma delta'])).toBe(Math.ceil(10 * OVERLAY_LABEL_CHAR_PX + 4 + 2))
  })
})

describe('bucket notes', () => {
  it('says "n of N days have data" only for a partial multi-day bucket', () => {
    expect(coverageNote(5, 7)).toBe('5 of 7 days have data')
    expect(coverageNote(7, 7)).toBeNull()
    expect(coverageNote(0, 1)).toBeNull()
    expect(coverageNote(undefined, 7)).toBeNull()
  })
  it('says "Not yet covered by an import" for a wholly awaiting bucket and counts a partly awaiting one', () => {
    expect(awaitingNote(1, 1)).toBe(AWAITING_LABEL)
    expect(awaitingNote(1, undefined)).toBe(AWAITING_LABEL)
    expect(awaitingNote(7, 7)).toBe(AWAITING_LABEL)
    expect(awaitingNote(2, 7)).toBe('2 of 7 days not yet covered by an import')
    expect(awaitingNote(0, 7)).toBeNull()
    expect(awaitingNote(undefined, 7)).toBeNull()
  })
})

describe('which import an estimate came from', () => {
  const runs = ['2026-10-14', '2026-10-21', '2026-10-28']
  it('a day is covered by the first run on or after it', () => {
    expect(importsCovering(runs, '2026-10-22', 'day')).toEqual(['2026-10-28'])
    expect(importsCovering(runs, '2026-10-28', 'day')).toEqual(['2026-10-28'])
    expect(importsCovering(runs, '2026-10-29', 'day')).toEqual([]) // awaiting
  })
  it('a week is covered by every run touching it (unsorted input is fine)', () => {
    // Mon 19 Oct .. Sun 25 Oct: the 21 Oct run (15-21 Oct) and the 28 Oct run (22-28 Oct)
    expect(importsCovering([...runs].reverse(), '2026-10-19', 'week')).toEqual(['2026-10-21', '2026-10-28'])
  })
  it('phrases one, several and unknown runs', () => {
    expect(importPhrase(['2026-10-28'])).toBe('the 28 Oct import')
    expect(importPhrase(['2026-10-21', '2026-10-28'])).toBe('the 21 Oct and 28 Oct imports')
    expect(importPhrase(['2026-10-14', '2026-10-21', '2026-10-28'])).toBe('the 14 Oct, 21 Oct and 28 Oct imports')
    expect(importPhrase([])).toBe('the roster import')
  })
  it('writes the tooltip line with the figure as ≈', () => {
    expect(estimateNote(4.75, runs, '2026-10-24', 'day')).toBe('≈4.8 estimated from the 28 Oct import')
    expect(estimateNote(2, [], '2026-10-24', 'day')).toBe('≈2 estimated from the roster import')
  })
})

describe('stacked parts', () => {
  const r = (over: Record<string, number | null>): StackedRow => ({ day: '2026-10-24', ...over }) as unknown as StackedRow
  it('splits a dim into its exact and estimated halves', () => {
    expect(splitStackedPart(r({ a: 6.75, a__est: 4.75 }), 'a')).toEqual({ total: 6.75, exact: 2, estimated: 4.75 })
  })
  it('an exact or absent dim has no estimated half', () => {
    expect(splitStackedPart(r({ a: 3 }), 'a')).toEqual({ total: 3, exact: 3, estimated: 0 })
    expect(splitStackedPart(r({ a: null }), 'a')).toEqual({ total: null, exact: null, estimated: 0 })
  })
  it('never lets the estimate exceed the value (exact part stays ≥ 0)', () => {
    expect(splitStackedPart(r({ a: 1, a__est: 1.5 }), 'a')).toEqual({ total: 1, exact: 0, estimated: 1 })
  })
  it('exact + estimated always rebuild the total (float-clean)', () => {
    const p = splitStackedPart(r({ a: 0.3, a__est: 0.1 }), 'a')
    expect(p.exact).toBe(0.2)
    expect(p.exact! + p.estimated).toBeCloseTo(0.3, 10)
  })
  it('knows whether a chart has any estimate', () => {
    const dims = [{ key: 'a' }, { key: 'b' }]
    expect(stackedChartHasEstimate([r({ a: 1, b: 2 })], dims)).toBe(false)
    expect(stackedChartHasEstimate([r({ a: 1, b: 2 }), r({ a: 1, b: 2, b__est: 0.5 })], dims)).toBe(true)
    expect(stackedChartHasEstimate([r({ a: 1, a__est: 0 })], dims)).toBe(false)
  })
  it('adds the drawn exact part beside the estimate, leaving the input untouched', () => {
    const input = [r({ a: 6.75, a__est: 4.75, b: 1 })]
    const out = withExactParts(input, [{ key: 'a' }, { key: 'b' }])
    expect(out[0][exactKey('a')]).toBe(2)
    expect(out[0][exactKey('b')]).toBe(1)
    expect(out[0].a__est).toBe(4.75)
    expect(out[0].b__est).toBe(0) // exact dim: a numeric 0 so a stacked area stays continuous
    expect(input[0]).not.toHaveProperty(exactKey('a'))
  })
  it('leaves an absent dim absent', () => {
    const [out] = withExactParts([r({ a: 1, b: null })], [{ key: 'a' }, { key: 'b' }])
    expect(out[exactKey('b')]).toBeNull()
    expect(out.b__est).toBeUndefined()
  })
  it('works on a real series with a Not split remainder', () => {
    const rows = buildStackedSeries(
      [row('2026-10-28', 'total', 10, 6), row('2026-10-28', 'x', 4, 2)],
      'movement_in', ['x', NOT_SPLIT_KEY], { from: '2026-10-28', to: '2026-10-28', granularity: 'day' },
    )
    const [out] = withExactParts(rows, [{ key: 'x' }, { key: NOT_SPLIT_KEY }])
    expect(splitStackedPart(out, 'x')).toEqual({ total: 4, exact: 2, estimated: 2 })
    expect(splitStackedPart(out, NOT_SPLIT_KEY)).toEqual({ total: 6, exact: 2, estimated: 4 })
  })
})

describe('withNegatedDims', () => {
  const r = (over: Record<string, number | null>): StackedRow => ({ day: '2026-10-24', ...over }) as unknown as StackedRow
  it('negates the named dims and their exact / estimated pieces, nothing else', () => {
    const input = [r({ in: 6.8, in__est: 4.8, out: 8, out__exact: 5, out__est: 3, net: -3, net__est: -3 })]
    const [out] = withNegatedDims(input, ['out'])
    expect(out).toMatchObject({ in: 6.8, in__est: 4.8, out: -8, out__exact: -5, out__est: -3, net: -3, net__est: -3 })
  })
  it('leaves the rows it was given untouched (tooltips and tables read them positive)', () => {
    const input = [r({ out: 8, out__est: 3 })]
    withNegatedDims(input, ['out'])
    expect(input[0].out).toBe(8)
    expect(input[0].out__est).toBe(3)
  })
  it('absent stays absent and zero stays a plain 0, never -0', () => {
    const [first] = withNegatedDims([r({ out: null, in: 0 })], ['out', 'in'])
    expect(first.out).toBeNull()
    expect(Object.is(first.in, 0)).toBe(true) // not -0
    // a key the row never had is not invented
    expect(withNegatedDims([r({ out: 2 })], ['out'])[0]).not.toHaveProperty(exactKey('out'))
  })
  it('no keys is the same rows', () => {
    const input = [r({ out: 2 })]
    expect(withNegatedDims(input, [])).toBe(input)
  })
})

describe('stackedTooltipModel', () => {
  const dims = [
    { key: 'a', label: 'Alpha', color: 'red' },
    { key: 'b', label: 'Beta', color: 'blue' },
    { key: 'c', label: 'Gamma', color: 'green' },
  ]
  const base = { day: '2026-10-24', a: 6.75, a__est: 4.75, b: 3, c: null } as unknown as StackedRow

  it('prints ≈ and the source import for an estimated value, exact values unchanged', () => {
    const m = stackedTooltipModel({ row: base, dims, importDays: ['2026-10-28'] })
    expect(m.title).toBe('2026-10-24')
    expect(m.lines.map((l) => [l.label, l.text])).toEqual([['Alpha', '≈6.8'], ['Beta', '3']])
    expect(m.lines[0].notes).toEqual(['≈4.8 estimated from the 28 Oct import'])
    expect(m.lines[1].notes).toEqual([])
    expect(m.notes).toEqual([])
  })
  it('keeps the old up-to-3-decimal grouping for exact values', () => {
    const m = stackedTooltipModel({ row: { day: 'd', a: 1234.5678 } as unknown as StackedRow, dims })
    expect(m.lines[0].text).toBe('1,234.568')
  })
  it('adds the awaiting and partial-bucket lines from the bucket info', () => {
    const m = stackedTooltipModel({
      row: { day: '2026-10-26', a: 2 } as unknown as StackedRow, dims, granularity: 'week',
      info: { observedDays: 5, totalDays: 7, awaitingDays: 7 },
    })
    expect(m.notes).toEqual([AWAITING_LABEL, '5 of 7 days have data'])
  })
  it('says nothing extra for an exact, full bucket', () => {
    const m = stackedTooltipModel({
      row: { day: '2026-10-26', a: 2 } as unknown as StackedRow, dims, granularity: 'week',
      info: { observedDays: 7, totalDays: 7, awaitingDays: 0 },
    })
    expect(m.notes).toEqual([])
    expect(m.lines[0].notes).toEqual([])
  })

  describe('with a signed line over the bars (the diverging movements chart)', () => {
    const flow = [
      { key: 'in', label: 'In', color: 'green' },
      { key: 'out', label: 'Out', color: 'red' },
    ]
    const net = [{ key: 'net', label: 'Net', color: 'blue' }]
    const tip = (over: Record<string, number | null>) =>
      stackedTooltipModel({
        row: { day: '2026-10-24', ...over } as unknown as StackedRow, dims: flow, lineDims: net, importDays: ['2026-10-28'],
      })
    const text = (m: ReturnType<typeof tip>) => m.lines.map((l) => `${l.label} ${l.text}`)

    it('prints out as a positive count and the net signed', () => {
      expect(text(tip({ in: 5, out: 12, net: -7 }))).toEqual(['In 5', 'Out 12', 'Net -7'])
      expect(text(tip({ in: 9, out: 2, net: 7 }))).toEqual(['In 9', 'Out 2', 'Net +7'])
      expect(text(tip({ in: 3, out: 3, net: 0 }))).toEqual(['In 3', 'Out 3', 'Net 0'])
    })
    it('marks the net ≈ with the import it came from when an estimate contributes', () => {
      const m = tip({ in: 6.8, in__est: 4.8, out: 2, net: 4.8, net__est: 4.8 })
      expect(text(m)).toEqual(['In ≈6.8', 'Out 2', 'Net ≈+4.8'])
      expect(m.lines[2].notes).toEqual(['≈4.8 estimated from the 28 Oct import'])
    })
    it('a net of cancelling estimates is ≈0 (no sign), a net below zero keeps its minus', () => {
      expect(text(tip({ in: 0.5, in__est: 0.5, out: 0.5, out__est: 0.5, net: 0, net__est: 0 })))
        .toEqual(['In ≈0.5', 'Out ≈0.5', 'Net ≈0'])
      expect(text(tip({ in: 1, out: 4.5, out__est: 3.5, net: -3.5, net__est: -3.5 })).pop()).toBe('Net ≈-3.5')
    })
    it('skips a net with no figure', () => {
      expect(text(tip({ in: 2, out: null, net: null }))).toEqual(['In 2'])
    })
  })
})

describe('isIsolatedPoint', () => {
  it('is true for a value whose previous and next are both null', () => {
    expect(isIsolatedPoint([null, 5, null], 1)).toBe(true)
  })
  it('treats a missing / undefined neighbour like a null one', () => {
    expect(isIsolatedPoint([undefined, 5, undefined], 1)).toBe(true)
    expect(isIsolatedPoint([4, null, 5, null, 6], 2)).toBe(true)
  })
  it('counts the ends of the axis as empty neighbours (a single reading, or a lone first / last one)', () => {
    expect(isIsolatedPoint([5], 0)).toBe(true)
    expect(isIsolatedPoint([5, null, null], 0)).toBe(true)
    expect(isIsolatedPoint([null, null, 5], 2)).toBe(true)
  })
  it('is false when either neighbour has a value: those points ride on a drawn segment', () => {
    expect(isIsolatedPoint([5, 6, null], 0)).toBe(false)
    expect(isIsolatedPoint([5, 6, null], 1)).toBe(false)
    expect(isIsolatedPoint([null, 5, 6], 1)).toBe(false)
    expect(isIsolatedPoint([4, 5, 6], 1)).toBe(false)
  })
  it('a zero is a reading, not an absence', () => {
    expect(isIsolatedPoint([null, 0, null], 1)).toBe(true)
    expect(isIsolatedPoint([0, 0, null], 0)).toBe(false)
  })
  it('is false for a null / missing value itself', () => {
    expect(isIsolatedPoint([null, null, null], 1)).toBe(false)
    expect(isIsolatedPoint([5, null, 5], 1)).toBe(false)
    expect(isIsolatedPoint([5], 3)).toBe(false)
  })
})

describe('isolatedDays', () => {
  const rowsOf = (values: Array<number | null | undefined>, key = 'v') =>
    values.map((v, i) => ({ day: `d${i}`, [key]: v })) as Array<{ day: string } & Record<string, number | null | undefined>>

  it('lists the days whose value in the channel is a lone reading', () => {
    expect(isolatedDays(rowsOf([null, 5, null]), 'v')).toEqual(new Set(['d1']))
  })
  it('a value with a non-null neighbour is not isolated', () => {
    expect(isolatedDays(rowsOf([5, 6, 7, null]), 'v')).toEqual(new Set())
  })
  it('counts the first and last index as having an empty neighbour', () => {
    expect(isolatedDays(rowsOf([5, null, null]), 'v')).toEqual(new Set(['d0']))
    expect(isolatedDays(rowsOf([null, null, 5]), 'v')).toEqual(new Set(['d2']))
  })
  it('two separate lone points are both isolated (two 7-day runs of data, one average each)', () => {
    expect(isolatedDays(rowsOf([null, 5, null, null, 6, null]), 'v')).toEqual(new Set(['d1', 'd4']))
  })
  it('reads the named channel only', () => {
    const rows = [{ day: 'a', x: 1, y: null }, { day: 'b', x: 2, y: 3 }, { day: 'c', x: null, y: null }]
    expect(isolatedDays(rows, 'x')).toEqual(new Set())
    expect(isolatedDays(rows, 'y')).toEqual(new Set(['b']))
  })
  it('skips a day another channel also carries: a point on a bridged join already has a line to ride on', () => {
    const rows = [
      { day: 'a', s: null, p: null }, { day: 'b', s: 3, p: 3 }, { day: 'c', s: null, p: 4 },
    ]
    expect(isolatedDays(rows, 's')).toEqual(new Set(['b'])) // alone in its own channel…
    expect(isolatedDays(rows, 's', 'p')).toEqual(new Set()) // …but the dashed line starts there
  })
})

describe('mergeEraRows / era estimates', () => {
  const est = (day: string, app: number, estimated: number): EraPoint => {
    const p = point(day, { app })
    setEraEstimate(p, 'app', estimated)
    return p
  }

  it('keys each channel and adds the estimated part only where a point carries one', () => {
    const rows = mergeEraRows([{ key: 'k', points: [est('2026-10-24', 3.5, 1.5), point('2026-10-25', { app: 2 })] }])
    expect(rows).toEqual([
      { day: '2026-10-24', k_sheet: null, k_ramp: null, k_app: 3.5, k_manual: null, k_app__est: 1.5 },
      { day: '2026-10-25', k_sheet: null, k_ramp: null, k_app: 2, k_manual: null },
    ])
    expect(eraRowIsEstimated(rows[0], 'k', 'app')).toBe(true)
    expect(eraRowIsEstimated(rows[1], 'k', 'app')).toBe(false)
    expect(eraEstKey('k', 'app')).toBe('k_app__est')
  })
  it('an exact series yields exactly the old four keys per series', () => {
    const rows = mergeEraRows([{ key: 'k', points: [point('2026-10-24', { app: 2, sheet: 1 })] }])
    expect(Object.keys(rows[0]).sort()).toEqual(['day', 'k_app', 'k_manual', 'k_ramp', 'k_sheet'])
  })
  it('a net of cancelling estimates is still estimated (0 with the flag)', () => {
    const p = point('2026-10-24', { app: 0 })
    setEraEstimate(p, 'app', 0)
    const [r] = mergeEraRows([{ key: 'k', points: [p] }])
    expect(r.k_app__est).toBe(0)
    expect(eraRowIsEstimated(r, 'k', 'app')).toBe(true)
    expect(eraChartHasEstimate([{ points: [p] }])).toBe(true)
  })
  it('unions the days of every series (a missing day reads null, not dropped)', () => {
    const rows = mergeEraRows([
      { key: 'a', points: [point('2026-10-24', { app: 1 })] },
      { key: 'b', points: [point('2026-10-25', { app: 2 })] },
    ])
    expect(rows.map((r) => r.day)).toEqual(['2026-10-24', '2026-10-25'])
    expect(rows[0].b_app).toBeNull()
    expect(rows[1].a_app).toBeNull()
  })
  it('does not flag an estimate on an era with no value', () => {
    const p = point('2026-10-24', { app: null })
    setEraEstimate(p, 'app', 1)
    expect(eraChartHasEstimate([{ points: [p] }])).toBe(false)
    expect(mergeEraRows([{ key: 'k', points: [p] }])[0]).not.toHaveProperty('k_app__est')
  })
  it('exact charts report no estimate', () => {
    expect(eraChartHasEstimate([{ points: [point('2026-10-24', { app: 2 })] }])).toBe(false)
  })
  it('reads awaiting days (max across series) and bucket length per day', () => {
    const info = eraAxisInfo(
      [
        { points: [point('2026-10-26', { app: 1, awaitingDays: 2, totalDays: 7 })] },
        { points: [point('2026-10-26', { app: 1, awaitingDays: 3, totalDays: 7 })] },
      ],
      ['2026-10-19', '2026-10-26'],
    )
    expect(info).toEqual([
      { day: '2026-10-19', awaitingDays: 0, totalDays: 1 },
      { day: '2026-10-26', awaitingDays: 3, totalDays: 7 },
    ])
  })
})

describe('eraTooltipModel', () => {
  it('prints ≈ with the source import, the partial-bucket line and the awaiting line', () => {
    const p = point('2026-10-26', { app: 3.5, observedDays: 5, totalDays: 7, awaitingDays: 7 })
    setEraEstimate(p, 'app', 1.5)
    const m = eraTooltipModel({
      day: '2026-10-26', importDays: ['2026-10-28'], granularity: 'week',
      lines: [{ key: 'k_app', label: 'Net', color: 'red', era: 'app', point: p }],
    })
    expect(m.lines).toEqual([{
      key: 'k_app', label: 'Net', color: 'red', text: '≈3.5',
      notes: ['≈1.5 estimated from the 28 Oct import', '5 of 7 days have data'],
    }])
    expect(m.notes).toEqual([AWAITING_LABEL])
  })
  it('leaves exact values and missing channels alone', () => {
    const p = point('2026-10-24', { app: 2 })
    const m = eraTooltipModel({
      day: '2026-10-24',
      lines: [
        { key: 'k_app', label: 'Net', color: 'red', era: 'app', point: p },
        { key: 'k_sheet', label: 'Net (sheet era)', color: 'grey', era: 'sheet', point: p },
        { key: 'j_app', label: 'Other', color: 'blue', era: 'app', point: undefined },
      ],
    })
    expect(m.lines).toEqual([{ key: 'k_app', label: 'Net', color: 'red', text: '2', notes: [] }])
    expect(m.notes).toEqual([])
  })
})

describe('table columns', () => {
  const cols = stackedTableColumns([{ key: 'a', label: 'Alpha' }, { key: 'b', label: 'Beta' }])

  it('an exact chart gets its declared columns back, untouched', () => {
    const rows = [{ day: 'd1', a: 1, b: 2 }]
    expect(expandTableColumns(cols, rows)).toEqual([
      { key: 'day', label: 'Day' }, { key: 'a', label: 'Alpha' }, { key: 'b', label: 'Beta' },
    ])
  })
  it('adds an estimated column right after each dim that has estimates', () => {
    const rows = [{ day: 'd1', a: 6.75, a__est: 4.75, b: 2 }]
    expect(expandTableColumns(cols, rows).map((c) => c.label)).toEqual(['Day', 'Alpha', 'Alpha (of which estimated)', 'Beta'])
  })
  it('a zero estimate (cancelling net) still counts; null/absent does not', () => {
    expect(expandTableColumns(cols, [{ day: 'd', a: 0, a__est: 0 }]).map((c) => c.key)).toContain('a__est')
    expect(expandTableColumns(cols, [{ day: 'd', a: 1, a__est: null }]).map((c) => c.key)).not.toContain('a__est')
  })
  it('adds awaiting and days-with-data columns only when some bucket has them', () => {
    const rows = [{ day: 'd1', a: 1, b: 2, awaiting: 0, days_with_data: '' }, { day: 'd2', a: 1, b: 2, awaiting: 2, days_with_data: '5 of 7' }]
    const out = expandTableColumns(cols, rows)
    expect(out.slice(-2)).toEqual([
      { key: 'awaiting', label: AWAITING_COLUMN_LABEL }, { key: 'days_with_data', label: COVERAGE_COLUMN_LABEL },
    ])
    expect(expandTableColumns(cols, [rows[0]]).map((c) => c.key)).toEqual(['day', 'a', 'b'])
  })
  it('honours caller-chosen awaiting/coverage keys', () => {
    expect(expandTableColumns([{ key: 'day', label: 'Day' }], [{ day: 'd', waiting: 1, cov: '1 of 7' }], { awaitingKey: 'waiting', coverageKey: 'cov' }).map((c) => c.key))
      .toEqual(['day', 'waiting', 'cov'])
  })

  it('stackedTableRows folds the bucket info into the rows, without info it is a no-op', () => {
    const rows = buildStackedSeries(
      [row('2026-10-26', 'total', 3), row('2026-10-27', 'total', 2)],
      'movement_in', ['total'], { from: '2026-10-26', to: '2026-11-01', granularity: 'week', aggregate: 'sum' },
    )
    expect(stackedTableRows(rows)).toBe(rows)
    const info = stackedBucketInfo(
      [row('2026-10-26', 'total', 3), row('2026-10-27', 'total', 2)],
      'movement_in', ['total'],
      {
        from: '2026-10-26', to: '2026-11-01', granularity: 'week', aggregate: 'sum',
        importState: [{ day: '2026-10-31', awaiting: true, run_day: null, window_start: null, batch_events: null, batch_returns: null }],
      },
    )
    const [out] = stackedTableRows(rows, info)
    expect(out.awaiting).toBe(1)
    expect(out.days_with_data).toBe('2 of 7')
    const exact = stackedTableRows(rows, [{ observedDays: 7, totalDays: 7, awaitingDays: 0 }])
    expect(exact[0]).toEqual(rows[0])
  })
})

describe('coverageChipModel (U2: one chip per card)', () => {
  const label = (key: string) => coverageFor(key)!.label

  it('is null when no metric has a caveat (full quality without a note, or unknown)', () => {
    expect(coverageChipModel([])).toBeNull()
    expect(coverageChipModel(['lacking_relievers_4_1', 'not_a_metric'])).toBeNull()
  })

  it('a single caveat is the plain chip text with no count', () => {
    const m = coverageChipModel(['awol_notice'])!
    expect(m.label).toBe('Partial data')
    expect(m.count).toBe(1)
    expect(m.ariaLabel).toBe('Partial data — 1 data caveat')
    expect(m.caveats).toHaveLength(1)
  })

  it('identical quality+note pairs collapse into one caveat that keeps EVERY metric name', () => {
    const m = coverageChipModel(['hr_applied', 'hr_passed', 'hr_failed'])!
    expect(m.caveats).toHaveLength(1)
    expect(m.label).toBe('Sheet era only')
    expect(m.caveats[0].metrics.map((x) => x.label)).toEqual([label('hr_applied'), label('hr_passed'), label('hr_failed')])
    expect(m.caveats[0].note).toBe(coverageFor('hr_applied')!.note)
  })

  it('shows the worst quality first and counts the distinct caveats ("Sheet era only ·3")', () => {
    // given worst-last on purpose: caveat-only (resigned), partial (awol_notice), sheet-only (hr_applied)
    const m = coverageChipModel(['resigned', 'awol_notice', 'hr_applied'])!
    expect(m.quality).toBe('sheet_only')
    expect(m.label).toBe('Sheet era only ·3')
    expect(m.caveats.map((c) => c.quality)).toEqual(['sheet_only', 'partial', 'full'])
    expect(m.caveats.map((c) => c.qualityLabel)).toEqual(['Sheet era only', 'Partial data', 'Caveat'])
    expect(m.ariaLabel).toBe('Sheet era only — 3 data caveats')
  })

  it('a caveat-only metric reads "Caveat", and a repeated key is listed once', () => {
    const m = coverageChipModel(['resigned', 'resigned'])!
    expect(m.label).toBe('Caveat')
    expect(m.caveats[0].metrics).toHaveLength(1)
  })
})

describe('niceDomain (U7: a fitted y axis)', () => {
  it('rounds to a 1/2/5 step with the minimum as the first tick', () => {
    const d = niceDomain(1600, 2000)
    expect(d).toEqual({ min: 1500, max: 2100, ticks: [1500, 1600, 1700, 1800, 1900, 2000, 2100] })
    expect(d.ticks[0]).toBe(d.min)
  })

  it('pads by at least 5 % of the span, so the data never touches the edge', () => {
    for (const [lo, hi] of [[1600, 2000], [37, 52], [-50, -10], [0.2, 0.9], [100, 100.4], [1234, 5678]] as const) {
      const d = niceDomain(lo, hi)
      const pad = 0.05 * (hi - lo)
      expect(lo - d.min, `${lo}..${hi} bottom`).toBeGreaterThanOrEqual(pad - 1e-9)
      expect(d.max - hi, `${lo}..${hi} top`).toBeGreaterThanOrEqual(pad - 1e-9)
    }
  })

  it('every step is 1, 2 or 5 times a power of ten, evenly spaced, at most 6 intervals', () => {
    for (const [lo, hi] of [[1600, 2000], [3, 5], [0, 3], [37, 52], [1234, 5678], [0.2, 0.9]] as const) {
      const { ticks } = niceDomain(lo, hi)
      const step = ticks[1] - ticks[0]
      const mantissa = step / 10 ** Math.floor(Math.log10(step) + 1e-9)
      expect([1, 2, 5].some((m) => Math.abs(m - mantissa) < 1e-6), `step ${step}`).toBe(true)
      expect(ticks.length - 1).toBeLessThanOrEqual(6)
      ticks.slice(1).forEach((t, i) => expect(t - ticks[i]).toBeCloseTo(step, 9))
    }
  })

  it('never goes below zero for non-negative data, but does for negative data', () => {
    expect(niceDomain(2, 100).min).toBe(0)
    expect(niceDomain(0, 3).min).toBe(0)
    expect(niceDomain(-50, -10).min).toBeLessThan(-50)
  })

  it('integer keeps whole-number steps; a flat series still gets a window around it', () => {
    expect(niceDomain(3, 5, { integer: true })).toEqual({ min: 2, max: 6, ticks: [2, 3, 4, 5, 6] })
    const flat = niceDomain(1800, 1800)
    expect(flat.min).toBeLessThan(1800)
    expect(flat.max).toBeGreaterThan(1800)
    expect(niceDomain(0, 0, { integer: true })).toEqual({ min: 0, max: 1, ticks: [0, 1] })
  })

  it('tolerates swapped and non-finite input', () => {
    expect(niceDomain(2000, 1600)).toEqual(niceDomain(1600, 2000))
    expect(niceDomain(Number.NaN, 5)).toEqual({ min: 0, max: 1, ticks: [0, 1] })
  })
})

describe('rollingAverage (A1)', () => {
  const day = (i: number) => addDaysPHT('2026-10-01', i)
  /** Day points 0..n-1 with totals `totals[i]` (null = nothing observed). */
  const pts = (totals: Array<number | null>, from = 0, over: Record<number, Partial<RollingDayPoint>> = {}): RollingDayPoint[] =>
    totals.map((total, i) => ({ day: day(from + i), total, ...over[i] }))

  it('averages the 7 calendar days ending on each day; the first 6 days of an unprimed range have no point', () => {
    const r = rollingAverage(pts([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14]))
    expect(r.map((p) => p.value)).toEqual([null, null, null, null, null, null, 4, 5, 6, 7, 8, 9, 10, 11])
    expect(r.map((p) => p.day)).toEqual(Array.from({ length: 14 }, (_, i) => day(i)))
  })

  it('lead-in days give the first day of the range a full window', () => {
    const leadIn = pts([1, 2, 3, 4, 5, 6], -6)
    const r = rollingAverage(pts([7, 8]), { window: 7, leadIn })
    expect(r.map((p) => p.value)).toEqual([4, 5])
  })

  it('a one-day range with a lead-in has exactly one point', () => {
    const r = rollingAverage(pts([10]), { window: 7, leadIn: pts([0, 0, 0, 0, 0, 0], -6) })
    expect(r).toEqual([{ day: day(0), value: round(10 / 7), hasEstimate: false, provisional: false }])
  })

  it('never a partial average: an unobserved day, or one missing from the input, blanks every window that holds it', () => {
    const unobserved = rollingAverage(pts([1, 1, 1, null, 1, 1, 1, 1, 1, 1, 1, 1]))
    // windows ending day 6..9 hold day 3 -> no point; the window ending day 10 (days 4..10) is full again
    expect(unobserved.map((p) => p.value)).toEqual([null, null, null, null, null, null, null, null, null, null, 1, 1])
    const missing = rollingAverage([...pts([1, 1, 1]), ...pts([1, 1, 1, 1, 1, 1, 1, 1], 4)]) // day 3 not in the input at all
    expect(missing.map((p) => p.value)).toEqual([null, null, null, null, null, null, null, null, null, 1, 1])
  })

  it('a zero total is observed (a quiet day is a real 0): it lowers the average, it does not blank it', () => {
    const r = rollingAverage(pts([0, 7, 7, 7, 7, 7, 7]))
    expect(r[6].value).toBe(round(42 / 7))
    expect(rollingAverage(pts([0, 0, 0, 0, 0, 0, 0]))[6].value).toBe(0)
  })

  it('hasEstimate: any estimated day in the window, lead-in included, until it leaves the window', () => {
    const leadIn = pts([1, 1, 1, 1, 1, 1], -6, { 0: { estimated: true } })
    const r = rollingAverage(pts([1, 1, 1], 0), { window: 7, leadIn })
    expect(r.map((p) => p.hasEstimate)).toEqual([true, false, false]) // day -6 leaves after the first window
  })

  it('provisional: any day awaiting an import in the window, a lead-in day included', () => {
    const leadIn = pts([1, 1, 1, 1, 1, 1], -6, { 5: { awaiting: true } }) // the day before the range
    const r = rollingAverage(pts([1, 1, 1, 1, 1, 1, 1, 1], 0, { 6: { awaiting: true } }), { window: 7, leadIn })
    // day 0..5 windows hold lead-in day -1; day 6 is awaiting itself; day 7's window (1..7) still holds day 6
    expect(r.map((p) => p.provisional)).toEqual([true, true, true, true, true, true, true, true])
    const settled = rollingAverage(pts([1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1], 0, { 0: { awaiting: true } }))
    expect(settled.map((p) => p.provisional)).toEqual([true, true, true, true, true, true, true, false, false, false, false, false, false])
  })

  it('rounds to 4 decimals', () => {
    expect(rollingAverage(pts([1, 1, 1, 1, 1, 1, 2]))[6].value).toBe(1.1429)
  })

  it('splits the line into a solid part and a dashed one that starts at the last settled point', () => {
    const avg = [
      { day: 'a', value: null, hasEstimate: false, provisional: false },
      { day: 'b', value: 2, hasEstimate: false, provisional: false },
      { day: 'c', value: 3, hasEstimate: false, provisional: false },
      { day: 'd', value: 4, hasEstimate: true, provisional: true },
      { day: 'e', value: 5, hasEstimate: true, provisional: true },
    ]
    expect(rollingAverageLineData(avg)).toEqual([
      { settled: null, provisional: null },
      { settled: 2, provisional: null },
      { settled: 3, provisional: 3 }, // the join
      { settled: null, provisional: 4 },
      { settled: null, provisional: 5 },
    ])
  })

  it('bridges both joins: the settled point before a provisional stretch AND the one after it hold the value in both channels', () => {
    const avg = [
      { day: 'a', value: 1, hasEstimate: false, provisional: false },
      { day: 'b', value: 2, hasEstimate: false, provisional: true },
      { day: 'c', value: 3, hasEstimate: false, provisional: false },
      { day: 'd', value: 4, hasEstimate: false, provisional: false },
    ]
    expect(rollingAverageLineData(avg)).toEqual([
      { settled: 1, provisional: 1 }, // settled -> provisional
      { settled: null, provisional: 2 },
      { settled: 3, provisional: 3 }, // provisional -> settled
      { settled: 4, provisional: null },
    ])
  })

  it('does not bridge across a null: no value on the other side of the gap, nothing to join', () => {
    const avg = [
      { day: 'a', value: 1, hasEstimate: false, provisional: false },
      { day: 'b', value: null, hasEstimate: false, provisional: false },
      { day: 'c', value: 3, hasEstimate: false, provisional: false },
      { day: 'd', value: 4, hasEstimate: false, provisional: true },
      { day: 'e', value: null, hasEstimate: false, provisional: true },
      { day: 'f', value: 6, hasEstimate: false, provisional: false },
    ]
    expect(rollingAverageLineData(avg)).toEqual([
      { settled: 1, provisional: null },
      { settled: null, provisional: null },
      { settled: 3, provisional: 3 }, // d is provisional and next to it: bridged
      { settled: null, provisional: 4 },
      { settled: null, provisional: null },
      { settled: 6, provisional: null }, // its previous point is a null, not a provisional value
    ])
  })

  it('stackedDayPoints totals the chosen dims per row, null when none has a value, with the estimate and awaiting flags', () => {
    const rows = [
      { day: day(0), a: 1, b: 2.5, a__est: 0.5 },
      { day: day(1), a: null, b: null },
      { day: day(2), a: 0, b: null },
    ] as unknown as StackedRow[]
    const r = stackedDayPoints(rows, ['a', 'b'], [
      { observedDays: 1, totalDays: 1, awaitingDays: 0 },
      { observedDays: 0, totalDays: 1, awaitingDays: 0 },
      { observedDays: 1, totalDays: 1, awaitingDays: 1 },
    ])
    expect(r).toEqual([
      { day: day(0), total: 3.5, estimated: true, awaiting: false },
      { day: day(1), total: null, estimated: false, awaiting: false },
      { day: day(2), total: 0, estimated: false, awaiting: true },
    ])
    expect(stackedDayPoints(rows, ['b'])[0].total).toBe(2.5)
  })

  it('the tooltip gets a "7-day average ≈4.3" row (≈ when an estimate is in the window), a note when provisional', () => {
    const row = { day: day(8), a: 3, b: 2 } as unknown as StackedRow
    const exact = stackedTooltipModel({
      row, dims: [{ key: 'a', label: 'A', color: 'c' }],
      average: { label: '7-day average', color: 'k', point: { day: day(8), value: 4.2857, hasEstimate: false, provisional: false } },
    })
    expect(exact.lines.map((l) => [l.label, l.text])).toEqual([['A', '3'], ['7-day average', '4.3']])
    const est = stackedTooltipModel({
      row, dims: [{ key: 'a', label: 'A', color: 'c' }],
      average: { label: '7-day average', color: 'k', point: { day: day(8), value: 4.2857, hasEstimate: true, provisional: true } },
    })
    const avgLine = est.lines[est.lines.length - 1]
    expect(avgLine.key).toBe(ROLLING_AVERAGE_KEY)
    expect(avgLine.text).toBe('≈4.3')
    expect(avgLine.notes).toEqual(['Includes days not yet covered by an import'])
    // no point, or no full window: no row
    expect(stackedTooltipModel({ row, dims: [], average: { label: 'x', color: 'k', point: undefined } }).lines).toEqual([])
    expect(stackedTooltipModel({ row, dims: [], average: { label: 'x', color: 'k', point: { day: day(8), value: null, hasEstimate: false, provisional: false } } }).lines).toEqual([])
  })
})
const round = (n: number) => Math.round(n * 10000) / 10000

// The provisional shading's label joins the band label's placement: "Provisional", then "Prov.", then
// gone — and it never runs through an import line (it used to be able to).
describe('placeOverlayLabels — the provisional label', () => {
  const daysOf = (n: number) => Array.from({ length: n }, (_, i) => `b${i}`)
  const markAt = (idx: number) => ({ x: `b${idx}`, label: 'Import 10 Oct', short: '10 Oct' })
  const tail = (days: string[], n: number) => ({ x1: days[days.length - n], x2: days[days.length - 1] })
  // 30 buckets over 480px: bucket i is at x = i / 29 * 480; the shading is the last two, so its label
  // ends 4px inside x = 480 ("Provisional" = 75px wide, "Prov." = 34px).
  const days = daysOf(30)

  it('keeps the full word where no import line is near', () => {
    const r = placeOverlayLabels({ marks: [markAt(10)], days, provisional: tail(days, 2), plotWidthPx: 480 })
    expect(r.provisional).toEqual({ row: 0, text: 'full' })
  })

  it('shortens to "Prov." when an import line would run through the full word', () => {
    // line at 26 -> x = 430.3: inside [401, 476] but more than the 6px gap left of "Prov." ([442, 476])
    const r = placeOverlayLabels({ marks: [markAt(26)], days, provisional: tail(days, 2), plotWidthPx: 480 })
    expect(r.provisional).toEqual({ row: 0, text: 'short' })
    expect(provisionalWordingText('short')).toBe('Prov.')
  })

  it('is dropped (the shading stays) when even "Prov." would touch an import line', () => {
    // line at 28 -> x = 463.4: inside both spans
    const r = placeOverlayLabels({ marks: [markAt(28)], days, provisional: tail(days, 2), plotWidthPx: 480 })
    expect(r.provisional).toBeNull()
    // and the import labels start on row 0: the dropped label holds no row
    expect(r.marks[0]?.row).toBe(0)
  })

  it('is dropped, not stacked on top, when two bands already fill both corner rows', () => {
    const r = placeOverlayLabels({
      marks: [], days, awaiting: [tail(days, 2), tail(days, 3)], provisional: tail(days, 2), plotWidthPx: 480,
    })
    expect(r.awaiting.every((a) => a !== null)).toBe(true)
    expect(r.provisional).toBeNull()
  })

  it('is dropped when the plot is too narrow to hold it inside', () => {
    const r = placeOverlayLabels({ marks: [], days, provisional: tail(days, 2), plotWidthPx: 30 })
    expect(r.provisional).toBeNull()
  })

  it('sits under the band label in the shared corner, never beside an import line', () => {
    const marks = [markAt(8), markAt(14), markAt(20)]
    const r = placeOverlayLabels({ marks, days, awaiting: [tail(days, 9)], provisional: tail(days, 2), plotWidthPx: 480 })
    expect(r.awaiting).toEqual([{ row: 0, text: 'short' }])
    expect(r.provisional).toEqual({ row: 1, text: 'full' })
  })
})
