/** @vitest-environment jsdom */
//
// StatEraLineChart marks import estimates with HOLLOW markers (design 2026-10-30, T5a). Two things on
// trial: a chart without estimates is the structure it always was (lines, no dots, stock legend,
// no overlays), and a chart with estimates draws a hollow marker on exactly the estimated points,
// the "Hollow marker" key, and the overlays.
//
// 🚨 Recharts render tests are vacuous without a container size — components/uir-stats/charts/__tests__/recharts-size.ts.
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest'
import { render } from '@testing-library/react'
import { sizeRecharts } from '@/components/uir-stats/charts/__tests__/recharts-size'
import { setEraEstimate, type EraPoint } from '@/lib/deployment-stats/chart-data'
import { addDaysPHT } from '@/lib/datetime/pht'
import {
  AWAITING_LABEL, AWAITING_LABEL_PENDING, AWAITING_LABEL_SHORT, ESTIMATE_MARKER_KEY_TEXT, IMPORT_LINE_KEY_TEXT,
  outsideLabelGutterPx,
} from '@/lib/deployment-stats/chart-view'
import { StatEraLineChart, type EraLineSeries } from '../StatEraLineChart.impl'
import { chartMargin, plotWidthOf } from '../chart-overlays'
import { dateLabels, labelNamed, labelOffsets, importLineXs, wrapperWidth } from './overlay-labels'
import { phoneViewport } from './phone-viewport'

vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn() }) }))

let teardown: () => void
beforeAll(() => {
  teardown = sizeRecharts(640, 400, (el) =>
    el.classList.contains('recharts-legend-wrapper') ? { width: 640, height: 40 } : null)
})
afterAll(() => teardown())

const DAYS = ['2026-10-26', '2026-10-27', '2026-10-28', '2026-10-29']
const point = (day: string, app: number, over: Partial<EraPoint> = {}): EraPoint =>
  ({ day, sheet: null, ramp: null, app, manual: null, ...over })
const estimated = (day: string, app: number, est: number): EraPoint => {
  const p = point(day, app)
  setEraEstimate(p, 'app', est)
  return p
}

const exactSeries = (): EraLineSeries[] => [
  { key: 'net', label: 'Net', color: 'hsl(var(--chart-3))', points: DAYS.map((d, i) => point(d, i)) },
]
const estSeries = (): EraLineSeries[] => [
  {
    key: 'net', label: 'Net', color: 'hsl(var(--chart-3))',
    points: [point(DAYS[0], 1), point(DAYS[1], 2), estimated(DAYS[2], 3.5, 1.5), estimated(DAYS[3], 0, 0)],
  },
]

const isolated = (c: HTMLElement) => c.querySelectorAll('circle[data-isolated-point]')
const lines = (c: HTMLElement) => c.querySelectorAll('.recharts-line')
const curves = (c: HTMLElement) => c.querySelectorAll('path.recharts-line-curve')
const hollow = (c: HTMLElement) => c.querySelectorAll('circle[data-estimated-point]')

function draw(props: Partial<Parameters<typeof StatEraLineChart>[0]> = {}) {
  return render(<StatEraLineChart series={exactSeries()} height={300} {...props} />)
}

describe('StatEraLineChart without estimates — exactly as before', () => {
  it('draws the line, no dots, the stock legend, no key and no overlay', () => {
    const { container } = draw()
    expect(curves(container).length).toBeGreaterThan(0) // positive control: the line is painted
    expect(lines(container)).toHaveLength(1)
    expect(container.querySelectorAll('.recharts-line-dot, circle')).toHaveLength(0)
    expect(hollow(container)).toHaveLength(0)
    expect(container.querySelectorAll('[data-estimate-key]')).toHaveLength(0)
    expect(container.querySelectorAll('.recharts-reference-line, .recharts-reference-area')).toHaveLength(0)
    expect(container.querySelector('.recharts-legend-wrapper')!.textContent).toContain('Net')
  })
})

// A value with no neighbour on either side has no segment to ride on — it used to vanish (Guard balance read on
// 30 Oct and 1 Nov only drew an empty plot). It now gets a small solid dot in the series colour.
describe('StatEraLineChart isolated points', () => {
  const lone = (over: Array<EraPoint | null>): EraLineSeries[] => [
    { key: 'gb', label: 'Guard balance', color: 'hsl(var(--chart-1))', points: over.map((p, i) => p ?? point(DAYS[i], 0, { app: null })) },
  ]

  it('draws a dot for each lone reading (two readings with an empty day between them)', () => {
    const { container } = draw({ series: lone([point(DAYS[0], 10), null, point(DAYS[2], 12), null]) })
    expect(isolated(container)).toHaveLength(2)
    for (const c of Array.from(isolated(container))) {
      expect(c.getAttribute('fill')).toBe('hsl(var(--chart-1))')
    }
  })

  it('leaves a connected run alone: no dot on any point of a drawn segment', () => {
    const { container } = draw({ series: lone([point(DAYS[0], 10), point(DAYS[1], 11), point(DAYS[2], 12), point(DAYS[3], 13)]) })
    expect(curves(container).length).toBeGreaterThan(0)
    expect(container.querySelectorAll('circle')).toHaveLength(0)
  })

  it('dots only the lone point of a mixed series: the run keeps its segment and no dots', () => {
    const { container } = draw({ series: lone([point(DAYS[0], 10), point(DAYS[1], 11), null, point(DAYS[3], 13)]) })
    expect(isolated(container)).toHaveLength(1)
    expect(container.querySelectorAll('circle')).toHaveLength(1)
  })

  it('an isolated ESTIMATED point keeps its hollow marker and gets no second dot', () => {
    const { container } = draw({ series: lone([estimated(DAYS[0], 3.5, 1.5), null, point(DAYS[2], 12), null]) })
    expect(hollow(container)).toHaveLength(1)
    expect(isolated(container)).toHaveLength(1)
    expect(container.querySelectorAll('circle')).toHaveLength(2)
  })
})

describe('StatEraLineChart with estimates', () => {
  it('draws a hollow marker on exactly the estimated points (a cancelling 0 included)', () => {
    const { container } = draw({ series: estSeries() })
    expect(curves(container).length).toBeGreaterThan(0)
    expect(hollow(container)).toHaveLength(2)
    // hollow = the page background inside, the series colour as the ring
    for (const c of Array.from(hollow(container))) {
      expect(c.getAttribute('fill')).toBe('hsl(var(--background))')
      expect(c.getAttribute('stroke')).toBe('hsl(var(--chart-3))')
    }
  })

  it('adds the one "Hollow marker = estimated" key under the legend', () => {
    const { container } = draw({ series: estSeries() })
    const keys = container.querySelectorAll('[data-estimate-key="hollow"]')
    expect(keys).toHaveLength(1)
    expect(keys[0].textContent).toBe(ESTIMATE_MARKER_KEY_TEXT)
    expect(container.querySelector('.recharts-legend-wrapper')!.textContent).toContain('Net')
  })

  it('does not mark a point whose estimate sits on an era that has no value', () => {
    const p = point(DAYS[0], 1)
    setEraEstimate(p, 'sheet', 1) // sheet is null here
    const { container } = draw({ series: [{ ...exactSeries()[0], points: [p, point(DAYS[1], 2)] }] })
    expect(curves(container).length).toBeGreaterThan(0)
    expect(hollow(container)).toHaveLength(0)
    expect(container.querySelectorAll('[data-estimate-key]')).toHaveLength(0)
  })
})

describe('StatEraLineChart overlays', () => {
  it('labels the import line and the provisional shading, and the awaiting band from the points', () => {
    const series = exactSeries()
    series[0].points[3] = { ...series[0].points[3], awaitingDays: 1 }
    series[0].points[2] = { ...series[0].points[2], awaitingDays: 1 }
    const { container } = draw({ series, importDays: ['2026-10-28'], provisionalFrom: '2026-10-28' })
    expect(curves(container).length).toBeGreaterThan(0)
    const text = container.textContent ?? ''
    expect(text).toContain('Import 28 Oct')
    expect(text).toContain(AWAITING_LABEL_SHORT) // the full text would run through the 28 Oct line
    expect(text).toContain('Provisional')
    expect(container.querySelectorAll('.recharts-reference-line')).toHaveLength(1)
    expect(container.querySelectorAll('.recharts-reference-area')).toHaveLength(2)
  })

  it('draws nothing for an import day outside the axis', () => {
    const { container } = draw({ importDays: ['2026-01-05'] })
    expect(curves(container).length).toBeGreaterThan(0)
    expect(container.querySelectorAll('.recharts-reference-line')).toHaveLength(0)
  })
})

// The 30-day chart: imports on 10, 17 and 24 Oct, awaiting 25 Oct - 2 Nov. Where the labels go is
// placeOverlayLabels (chart-view.test.ts); here that the chart honours it — see the stacked chart's
// twin of this block for how the geometry is read.
describe('StatEraLineChart overlay label placement', () => {
  const MONTH = Array.from({ length: 30 }, (_, i) => addDaysPHT('2026-10-04', i))
  const monthSeries = (): EraLineSeries[] => [{
    key: 'net', label: 'Net', color: 'hsl(var(--chart-3))',
    points: MONTH.map((d, i) => point(d, i, i >= 21 ? { awaitingDays: 1 } : {})),
  }]
  const importDays = ['2026-10-10', '2026-10-17', '2026-10-24']

  it('on a phone: every line is labelled, each as its date; the band shortens to "Pending" (the full texts would cross a line or leave the plot)', () => {
    const undo = phoneViewport()
    try {
      const { container } = draw({ series: monthSeries(), importDays })
      expect(curves(container).length).toBeGreaterThan(0)
      const xs = importLineXs(container)
      expect(xs).toHaveLength(3)
      expect(labelOffsets(container, '24 Oct', xs[2])).toEqual({ dx: -4, dy: 20, anchor: 'end' })
      expect(labelOffsets(container, '17 Oct', xs[1])).toEqual({ dx: -4, dy: 36, anchor: 'end' }) // the other row, same 4px from its line
      expect(labelOffsets(container, '10 Oct', xs[0])).toEqual({ dx: -4, dy: 20, anchor: 'end' })
      for (const full of ['Import 24 Oct', 'Import 17 Oct', 'Import 10 Oct']) expect(labelNamed(container, full)).toBeNull()
      expect(labelNamed(container, AWAITING_LABEL)).toBeNull()
      expect(labelNamed(container, AWAITING_LABEL_PENDING)).not.toBeNull()
    } finally {
      undo()
    }
  })

  it('an import on the first day has no room to its left: the text starts 4px right of the line', () => {
    const { container } = draw({ series: monthSeries(), importDays: ['2026-10-04'] })
    expect(curves(container).length).toBeGreaterThan(0)
    expect(labelOffsets(container, 'Import 4 Oct', importLineXs(container)[0])).toEqual({ dx: 4, dy: 20, anchor: 'start' })
  })

  it('on a desktop the imports stay in full, left of their lines; the band shortens to "Not yet covered"', () => {
    const { container } = draw({ series: monthSeries(), importDays })
    expect(curves(container).length).toBeGreaterThan(0)
    const xs = importLineXs(container)
    expect(labelOffsets(container, 'Import 24 Oct', xs[2])).toEqual({ dx: -4, dy: 20, anchor: 'end' })
    expect(labelOffsets(container, 'Import 17 Oct', xs[1])).toEqual({ dx: -4, dy: 36, anchor: 'end' })
    expect(labelOffsets(container, 'Import 10 Oct', xs[0])).toEqual({ dx: -4, dy: 20, anchor: 'end' })
    expect(labelNamed(container, AWAITING_LABEL_SHORT)).not.toBeNull()
    expect(labelNamed(container, AWAITING_LABEL_SHORT)!.getAttribute('font-size')).toBe('12')
  })
})

describe('StatEraLineChart measured plot width', () => {
  const LONG = Array.from({ length: 90 }, (_, i) => addDaysPHT('2026-08-01', i))
  const longSeries = (): EraLineSeries[] => [{
    key: 'net', label: 'Net', color: 'hsl(var(--chart-3))', points: LONG.map((d, i) => point(d, i)),
  }]
  const importDays = LONG.filter((_, i) => i >= 3 && (i - 3) % 7 === 0)

  it('unmeasured: lines only at the nominal width; measured at 1,000px: every line gets its date', () => {
    const plain = draw({ series: longSeries(), importDays })
    expect(curves(plain.container).length).toBeGreaterThan(0)
    expect(plain.container.querySelectorAll('.recharts-reference-line')).toHaveLength(13)
    expect(dateLabels(plain.container)).toHaveLength(0)
    plain.unmount()
    expect(plotWidthOf(1000)).toBe(952)
    const undo = wrapperWidth(1000)
    try {
      const { container } = draw({ series: longSeries(), importDays })
      expect(curves(container).length).toBeGreaterThan(0)
      expect(dateLabels(container)).toHaveLength(13)
    } finally {
      undo()
    }
  })
})

describe('StatEraLineChart import-line legend key', () => {
  const key = (c: HTMLElement) => c.querySelectorAll('[data-import-line-key]')

  it('names the thin lines when one is drawn, and only then', () => {
    const drawn = draw({ importDays: ['2026-10-28'] })
    expect(curves(drawn.container).length).toBeGreaterThan(0)
    expect(key(drawn.container)).toHaveLength(1)
    expect(key(drawn.container)[0].textContent).toBe(IMPORT_LINE_KEY_TEXT)
    drawn.unmount()
    expect(key(draw().container)).toHaveLength(0)
    expect(key(draw({ importDays: ['2026-01-05'] }).container)).toHaveLength(0) // outside the axis
  })

  it('sits beside the hollow-marker key when the chart has estimates', () => {
    const { container } = draw({ series: estSeries(), importDays: ['2026-10-28'] })
    expect(curves(container).length).toBeGreaterThan(0)
    expect(container.querySelectorAll('[data-estimate-key]')).toHaveLength(1)
    expect(key(container)).toHaveLength(1)
  })
})

// A4 on a 90-day line chart (see the stacked chart's twin): the same 21-day band is "Not yet covered" on a 480px
// plot and "Pending" once an outside-right threshold label widens the right margin and takes its gutter off the plot.
describe('StatEraLineChart band label on a long range, and an outside-right threshold label', () => {
  const LONG = Array.from({ length: 90 }, (_, i) => addDaysPHT('2026-08-06', i))
  const lastImport = LONG[LONG.length - 1 - 21]
  const longSeries = (): EraLineSeries[] => [{
    key: 'net', label: 'Net', color: 'hsl(var(--chart-3))',
    points: LONG.map((d, i) => point(d, i, d > lastImport ? { awaitingDays: 1 } : {})),
  }]
  const importDays = LONG.filter((d, i) => d <= lastImport && (LONG.indexOf(lastImport) - i) % 7 === 0)
  const watch = { value: 3, label: 'Watch level — 3 exits/day', labelPlacement: 'outside-right' as const }

  it('"Not yet covered" at a 480px plot; "Pending" with the widened margin; the band is drawn both times', () => {
    const undo = wrapperWidth(528)
    try {
      const plain = draw({ series: longSeries(), importDays })
      expect(curves(plain.container).length).toBeGreaterThan(0)
      expect(plain.container.querySelectorAll('.recharts-reference-area')).toHaveLength(1)
      expect(labelNamed(plain.container, AWAITING_LABEL_SHORT)).not.toBeNull()
      plain.unmount()
      expect(plotWidthOf(528, chartMargin([watch]).right)).toBe(528 - 36 - 4 - outsideLabelGutterPx([watch.label]))
      const wide = draw({ series: longSeries(), importDays, thresholds: [watch] })
      expect(curves(wide.container).length).toBeGreaterThan(0)
      expect(wide.container.querySelectorAll('.recharts-reference-area')).toHaveLength(1)
      expect(labelNamed(wide.container, AWAITING_LABEL_PENDING)).not.toBeNull()
      expect(labelNamed(wide.container, AWAITING_LABEL_SHORT)).toBeNull()
    } finally {
      undo()
    }
  })

  it('draws the threshold label wrapped, 4px right of the line and outside the plot; an inside label keeps the old place', () => {
    const outside = draw({ thresholds: [{ value: 2, label: watch.label, labelPlacement: 'outside-right' }] })
    expect(curves(outside.container).length).toBeGreaterThan(0)
    const line = outside.container.querySelector('.recharts-reference-line line')!
    const text = outside.container.querySelector('text[data-outside-label]')!
    expect(Number(text.getAttribute('x'))).toBe(Math.max(Number(line.getAttribute('x1')), Number(line.getAttribute('x2'))) + 4)
    expect(Array.from(text.querySelectorAll('tspan')).map((t) => t.textContent)).toEqual(['Watch level', '3 exits/day'])
    outside.unmount()
    const inside = draw({ thresholds: [{ value: 2, label: watch.label }] })
    expect(curves(inside.container).length).toBeGreaterThan(0)
    expect(inside.container.querySelectorAll('text[data-outside-label]')).toHaveLength(0)
    expect(labelNamed(inside.container, watch.label)!.getAttribute('font-size')).toBe('12')
  })
})

// U7: a stock that moves in a narrow band (1,600 - 2,000 guards) is not drawn flat on a zero-based axis.
describe('StatEraLineChart yDomain', () => {
  const band = (): EraLineSeries[] => [{
    key: 'net', label: 'Net', color: 'hsl(var(--chart-3))',
    points: DAYS.map((d, i) => point(d, 1600 + i * 130)),
  }]
  // jsdom reports every element as one big box, so recharts keeps only the last of the overlapping y tick labels.
  const yLabels = (c: HTMLElement) => Array.from(c.querySelectorAll('.recharts-yAxis-tick-labels text')).map((t) => t.textContent)
  const curveTop = (c: HTMLElement) => {
    const d = c.querySelector('path.recharts-line-curve')!.getAttribute('d') ?? ''
    const ys = Array.from(d.matchAll(/[ML]\s*[\d.]+,\s*([\d.]+)/g)).map((m) => Number(m[1]))
    return Math.max(...ys) - Math.min(...ys)
  }

  it("'zero' (the default) starts the axis at 0, exactly as before", () => {
    const { container } = draw({ series: band() })
    expect(curves(container).length).toBeGreaterThan(0)
    expect(yLabels(container)).not.toContain('2100') // the auto axis, not the fitted 1500..2100 ticks
  })

  it("'fit' draws a rounded window around the data and labels the minimum as the first tick", () => {
    const { container } = draw({ series: band(), yDomain: 'fit' })
    expect(curves(container).length).toBeGreaterThan(0)
    // niceDomain(1600, 1990) = 1500..2100 in steps of 100 (chart-view.test.ts: the first tick IS the minimum); recharts keeps
    // the last label when jsdom makes them all overlap, and the auto axis would end at 2000, not 2100
    expect(yLabels(container)).toContain('2100')
  })

  it("'fit' uses far more of the height than 'zero' for the same data (the line is no longer flat)", () => {
    const zero = draw({ series: band() })
    const zeroSpread = curveTop(zero.container)
    zero.unmount()
    const fit = draw({ series: band(), yDomain: 'fit' })
    expect(curveTop(fit.container)).toBeGreaterThan(zeroSpread * 2)
  })

  it("'fit' keeps a threshold line inside the window, and falls back to the auto axis when nothing is plotted", () => {
    const { container } = draw({ series: band(), yDomain: 'fit', thresholds: [{ value: 3000, label: 'High' }] })
    expect(curves(container).length).toBeGreaterThan(0)
    expect(container.querySelectorAll('.recharts-reference-line')).toHaveLength(1) // not discarded as out of range
    const empty = draw({ series: [{ ...band()[0], points: [] }], yDomain: 'fit' })
    expect(empty.container.querySelectorAll('.recharts-line-curve')).toHaveLength(0)
  })
})
