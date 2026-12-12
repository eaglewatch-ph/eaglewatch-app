/** @vitest-environment jsdom */
//
// StatStackedChart draws import estimates (design 2026-10-30, T5a). Two things on trial:
// a chart WITHOUT estimates is the structure it always was (one solid bar per dim, the stock
// legend, no pattern, no overlays), and a chart WITH estimates draws a solid + a hatched piece
// per dim, the one "Hatched = estimated" key, per-instance pattern ids, and the overlays.
//
// 🚨 A recharts render test is vacuous unless the container has a size — see
// components/uir-stats/charts/__tests__/recharts-size.ts. Every test counts bars first.
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest'
import { cleanup, render } from '@testing-library/react'
import { sizeRecharts } from '@/components/uir-stats/charts/__tests__/recharts-size'
import { NOT_SPLIT_KEY, NOT_SPLIT_LABEL, type StackedRow } from '@/lib/deployment-stats/chart-data'
import { addDaysPHT } from '@/lib/datetime/pht'
import {
  AWAITING_LABEL, AWAITING_LABEL_PENDING, AWAITING_LABEL_SHORT, ESTIMATE_BAR_KEY_TEXT, ESTIMATE_BAR_MARKER_KEY_TEXT,
  AWAITING_KEY_TEXT, IMPORT_LINE_KEY_TEXT, PROVISIONAL_KEY_TEXT, PROVISIONAL_LABEL, outsideLabelGutterPx,
} from '@/lib/deployment-stats/chart-view'
import { StatStackedChart } from '../StatStackedChart.impl'
import { NOT_SPLIT_COLOR, PALETTE } from '../palette'
import { chartMargin, plotWidthOf } from '../chart-overlays'
import { dateLabels, labelNamed, labelOffsets, importLineXs, wrapperWidth } from './overlay-labels'
import { phoneViewport } from './phone-viewport'

vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn() }) }))

let teardown: () => void
// The legend wrapper is measured and subtracted from the plot; 40px is room for series + key.
beforeAll(() => {
  teardown = sizeRecharts(640, 400, (el) =>
    el.classList.contains('recharts-legend-wrapper') ? { width: 640, height: 40 } : null)
})
afterAll(() => teardown())

const DAYS = ['2026-10-26', '2026-10-27', '2026-10-28', '2026-10-29']
const DIMS = [
  { key: 'a', label: 'Alpha' },
  { key: 'b', label: 'Beta' },
]

const exactRows = (): StackedRow[] =>
  DAYS.map((day, i) => ({ day, a: i + 1, b: 2 }) as unknown as StackedRow)

/** Day 3 and 4 carry an import estimate on `a` (and day 4 on `b`). */
const estRows = (): StackedRow[] => [
  { day: DAYS[0], a: 1, b: 2 },
  { day: DAYS[1], a: 2, b: 2 },
  { day: DAYS[2], a: 3.5, a__est: 1.5, b: 2 },
  { day: DAYS[3], a: 4.25, a__est: 2.25, b: 2.5, b__est: 0.5 },
] as unknown as StackedRow[]

const bars = (c: HTMLElement) => c.querySelectorAll('.recharts-bar')
const rects = (c: HTMLElement) => c.querySelectorAll('path.recharts-rectangle')

function draw(props: Partial<Parameters<typeof StatStackedChart>[0]> = {}) {
  return render(<StatStackedChart rows={exactRows()} dims={DIMS} kind="bar" height={300} {...props} />)
}

describe('StatStackedChart without estimates — exactly as before', () => {
  it('draws one solid bar series per dim, the stock legend, no pattern and no overlay', () => {
    const { container } = draw()
    expect(rects(container).length).toBe(DAYS.length * DIMS.length) // positive control: marks painted
    expect(bars(container)).toHaveLength(DIMS.length)
    expect(container.querySelectorAll('pattern')).toHaveLength(0)
    expect(container.querySelectorAll('[data-estimate-key]')).toHaveLength(0)
    expect(container.textContent).not.toContain('Hatched')
    expect(container.querySelectorAll('.recharts-reference-line, .recharts-reference-area')).toHaveLength(0)
    // The stock legend: one entry per dim
    const legend = container.querySelector('.recharts-legend-wrapper')!
    expect(legend.textContent).toContain('Alpha')
    expect(legend.textContent).toContain('Beta')
  })

  it('area kind keeps one area per dim', () => {
    const { container } = draw({ kind: 'area' })
    expect(container.querySelectorAll('.recharts-area')).toHaveLength(DIMS.length)
    expect(container.querySelectorAll('pattern')).toHaveLength(0)
  })

  it('bucket info on its own adds no pattern or key (an exact chart stays exact)', () => {
    const { container } = draw({
      bucketInfo: DAYS.map(() => ({ observedDays: 1, totalDays: 1, awaitingDays: 0 })),
    })
    expect(rects(container).length).toBe(DAYS.length * DIMS.length)
    expect(container.querySelectorAll('pattern')).toHaveLength(0)
    expect(container.querySelectorAll('[data-estimate-key]')).toHaveLength(0)
  })
})

describe('StatStackedChart with estimates', () => {
  it('draws a solid and a hatched piece per dim, one pattern per series, and ONE key', () => {
    const { container } = draw({ rows: estRows() })
    // 4 days x 2 dims of solid pieces + hatched pieces only where an estimate exists (a: 2, b: 1)
    const hatched = Array.from(rects(container)).filter((p) => (p.getAttribute('fill') ?? '').startsWith('url(#'))
    expect(hatched).toHaveLength(3)
    expect(rects(container).length).toBe(DAYS.length * DIMS.length + 3)

    const patterns = Array.from(container.querySelectorAll('pattern'))
    expect(patterns).toHaveLength(DIMS.length)
    const ids = patterns.map((p) => p.id)
    expect(new Set(ids).size).toBe(DIMS.length)
    // each hatched piece is filled with one of the patterns, the same colour as its solid sibling
    for (const h of hatched) expect(ids).toContain((h.getAttribute('fill') ?? '').slice(5, -1))

    const keys = container.querySelectorAll('[data-estimate-key="hatch"]')
    expect(keys).toHaveLength(1)
    expect(keys[0].textContent).toBe(ESTIMATE_BAR_KEY_TEXT)
    // legend: one entry per series (hatched pieces add none)
    const legend = container.querySelector('.recharts-legend-wrapper')!
    expect(legend.textContent).toContain('Alpha')
    expect(legend.textContent).toContain('Beta')
    expect(legend.textContent).not.toContain('(estimated)')
  })

  it('stacks the estimate on the exact part: total height is unchanged', () => {
    const exactOnly = draw({ rows: estRows().map((r) => {
      const { a__est, b__est, ...rest } = r as Record<string, number | string | undefined>
      void a__est; void b__est
      return rest as unknown as StackedRow
    }) })
    const withEst = draw({ rows: estRows() })
    const top = (c: HTMLElement) =>
      Math.min(...Array.from(c.querySelectorAll('.recharts-bar:last-of-type path.recharts-rectangle'))
        .map((p) => Number(/M\s*[\d.]+,\s*([\d.]+)/.exec(p.getAttribute('d') ?? '')?.[1] ?? 'NaN')))
    // The same stack height drawn two ways — the tallest stack's top edge is identical.
    expect(Number.isFinite(top(withEst.container))).toBe(true)
    expect(top(withEst.container)).toBeCloseTo(top(exactOnly.container), 3)
  })

  it('gives every chart instance its own pattern ids', () => {
    const one = draw({ rows: estRows() })
    const two = draw({ rows: estRows() })
    const ids = (c: HTMLElement) => Array.from(c.querySelectorAll('pattern')).map((p) => p.id)
    expect(ids(one.container).length).toBeGreaterThan(0)
    expect(ids(one.container).some((id) => ids(two.container).includes(id))).toBe(false)
  })

  it('area kind draws hatched areas too', () => {
    const { container } = draw({ rows: estRows(), kind: 'area' })
    expect(container.querySelectorAll('.recharts-area')).toHaveLength(DIMS.length * 2)
    expect(container.querySelectorAll('pattern')).toHaveLength(DIMS.length)
    expect(container.querySelectorAll('[data-estimate-key="hatch"]')).toHaveLength(1)
  })
})

describe('StatStackedChart "Not split" segment', () => {
  it('is grey, takes no palette slot, and is a normal legend entry', () => {
    const rows = DAYS.map((day) => ({ day, a: 2, [NOT_SPLIT_KEY]: 3 }) as unknown as StackedRow)
    const { container } = draw({
      rows,
      dims: [{ key: 'a', label: 'Alpha' }, { key: NOT_SPLIT_KEY, label: NOT_SPLIT_LABEL }],
    })
    const fills = Array.from(bars(container)).map((b) => b.querySelector('path.recharts-rectangle')?.getAttribute('fill'))
    expect(fills).toEqual([PALETTE[0], NOT_SPLIT_COLOR])
    expect(container.querySelector('.recharts-legend-wrapper')!.textContent).toContain(NOT_SPLIT_LABEL)
  })

  it('keeps its grey (and the pattern in its own colour) when it carries an estimate', () => {
    const rows = DAYS.map((day) => ({ day, a: 2, [NOT_SPLIT_KEY]: 3, not_split__est: 1 }) as unknown as StackedRow)
    const { container } = draw({
      rows,
      dims: [{ key: 'a', label: 'Alpha' }, { key: NOT_SPLIT_KEY, label: NOT_SPLIT_LABEL }],
    })
    const patterns = Array.from(container.querySelectorAll('pattern'))
    expect(patterns).toHaveLength(2)
    expect(patterns[1].querySelector('line')?.getAttribute('stroke')).toBe(NOT_SPLIT_COLOR)
  })
})

describe('StatStackedChart overlays', () => {
  const overlayProps = {
    importDays: ['2026-10-28'],
    bucketInfo: [
      { observedDays: 1, totalDays: 1, awaitingDays: 0 },
      { observedDays: 1, totalDays: 1, awaitingDays: 0 },
      { observedDays: 1, totalDays: 1, awaitingDays: 1 },
      { observedDays: 1, totalDays: 1, awaitingDays: 1 },
    ],
    provisionalFrom: '2026-10-28',
  }

  it('labels the import line, the awaiting band and the provisional shading with text', () => {
    const { container } = draw({ ...overlayProps })
    expect(rects(container).length).toBeGreaterThan(0)
    const text = container.textContent ?? ''
    expect(text).toContain('Import 28 Oct')
    // the full 28-character label would run through the 28 Oct line (the band is 29 Oct only): the shortened one fits
    expect(text).toContain(AWAITING_LABEL_SHORT)
    expect(text).not.toContain(AWAITING_LABEL)
    expect(text).toContain('Provisional')
    expect(container.querySelectorAll('.recharts-reference-line')).toHaveLength(1)
    expect(container.querySelectorAll('.recharts-reference-area')).toHaveLength(2) // awaiting band + provisional
  })

  it('draws nothing for an import day outside the axis or a provisional day after it', () => {
    const { container } = draw({ importDays: ['2026-09-01'], provisionalFrom: '2026-11-30' })
    expect(rects(container).length).toBeGreaterThan(0)
    expect(container.querySelectorAll('.recharts-reference-line, .recharts-reference-area')).toHaveLength(0)
  })

  it('week buckets: puts the import line on the bucket that holds the run day', () => {
    const weeks = ['2026-10-19', '2026-10-26'].map((day) => ({ day, a: 3, b: 1 }) as unknown as StackedRow)
    const { container } = draw({ rows: weeks, granularity: 'week', importDays: ['2026-10-28'] })
    expect(rects(container).length).toBeGreaterThan(0)
    expect(container.querySelectorAll('.recharts-reference-line')).toHaveLength(1)
    expect(container.textContent).toContain('Import 28 Oct')
  })
})

// The 30-day Overview chart: imports on 10, 17 and 24 Oct, the awaiting band from 25 Oct to 2 Nov.
// Where the labels go is placeOverlayLabels (chart-view.test.ts); here that the chart honours it,
// read off the drawn <text> against its line: 4px beside it (anchor end = left of the line), and
// down from the plot's top by 4px + 16px a row (a 12px label) — row 1 is the first import row under the band's label.
describe('StatStackedChart overlay label placement', () => {
  const MONTH = Array.from({ length: 30 }, (_, i) => addDaysPHT('2026-10-04', i))
  const monthProps = {
    rows: MONTH.map((day) => ({ day, a: 1, b: 2 }) as unknown as StackedRow),
    importDays: ['2026-10-10', '2026-10-17', '2026-10-24'],
    bucketInfo: MONTH.map((_, i) => ({ observedDays: 1, totalDays: 1, awaitingDays: i >= 21 ? 1 : 0 })),
  }
  const rowY = (c: HTMLElement, text: string) => Number(labelNamed(c, text)?.getAttribute('y'))

  it('on a phone: every line is labelled, each as its date (12px "Import 24 Oct" fits neither side of its line); the band shortens to "Pending"', () => {
    const undo = phoneViewport()
    try {
      const { container } = draw(monthProps)
      expect(rects(container).length).toBeGreaterThan(0)
      const xs = importLineXs(container)
      expect(xs).toHaveLength(3)
      expect(labelOffsets(container, '24 Oct', xs[2])).toEqual({ dx: -4, dy: 20, anchor: 'end' }) // first import row; the full text would cover the 17 Oct line on its left and leave the plot on its right
      expect(labelOffsets(container, '17 Oct', xs[1])).toEqual({ dx: -4, dy: 36, anchor: 'end' }) // the other row, same 4px from its line
      expect(labelOffsets(container, '10 Oct', xs[0])).toEqual({ dx: -4, dy: 20, anchor: 'end' })
      for (const full of ['Import 24 Oct', 'Import 17 Oct', 'Import 10 Oct']) expect(labelNamed(container, full)).toBeNull()
      // the band (74px wide) is too narrow for "Not yet covered" beside the 24 Oct line: "Pending" fits, on the top row
      expect(labelNamed(container, AWAITING_LABEL)).toBeNull()
      expect(labelNamed(container, AWAITING_LABEL_SHORT)).toBeNull()
      expect(rowY(container, AWAITING_LABEL_PENDING)).toBeLessThan(rowY(container, '24 Oct'))
    } finally {
      undo()
    }
  })

  it('on a desktop the imports keep their full text, left of their lines; the band shortens to "Not yet covered" beside the 24 Oct line', () => {
    const { container } = draw(monthProps)
    expect(rects(container).length).toBeGreaterThan(0)
    const xs = importLineXs(container)
    expect(labelOffsets(container, 'Import 24 Oct', xs[2])).toEqual({ dx: -4, dy: 20, anchor: 'end' })
    expect(labelOffsets(container, 'Import 17 Oct', xs[1])).toEqual({ dx: -4, dy: 36, anchor: 'end' })
    expect(labelOffsets(container, 'Import 10 Oct', xs[0])).toEqual({ dx: -4, dy: 20, anchor: 'end' })
    expect(labelNamed(container, AWAITING_LABEL)).toBeNull()
    expect(labelNamed(container, AWAITING_LABEL_SHORT)).not.toBeNull()
    expect(rowY(container, AWAITING_LABEL_SHORT)).toBeLessThan(rowY(container, 'Import 24 Oct'))
  })

  it('an import on the first day has no room to its left: the text starts 4px right of the line (the band keeps its full text: no line near it)', () => {
    const { container } = draw({ ...monthProps, importDays: ['2026-10-04'] })
    expect(rects(container).length).toBeGreaterThan(0)
    expect(labelOffsets(container, 'Import 4 Oct', importLineXs(container)[0])).toEqual({ dx: 4, dy: 20, anchor: 'start' })
    expect(labelNamed(container, AWAITING_LABEL)).not.toBeNull()
  })

  it('with no band the first row is exactly where the import label always sat: 4px left of the line, 4px below the top', () => {
    const { container } = draw({ rows: monthProps.rows, importDays: ['2026-10-17'] })
    expect(rects(container).length).toBeGreaterThan(0)
    expect(labelOffsets(container, 'Import 17 Oct', importLineXs(container)[0])).toEqual({ dx: -4, dy: 4, anchor: 'end' })
    // and the text is drawn the way Recharts draws a label: same class, first line shifted by the cap height — at 12px (U11)
    const text = labelNamed(container, 'Import 17 Oct')!
    expect(text.getAttribute('class')).toContain('recharts-label')
    expect(text.getAttribute('font-size')).toBe('12')
    expect(text.querySelector('tspan')?.getAttribute('dy')).toBe('0.71em')
  })

  it('the provisional label sits one line below the awaiting label', () => {
    const { container } = draw({ ...monthProps, importDays: [], provisionalFrom: '2026-10-29' })
    expect(rects(container).length).toBeGreaterThan(0)
    const gap = rowY(container, PROVISIONAL_LABEL) - rowY(container, AWAITING_LABEL)
    expect(gap).toBe(16) // a 12px line plus air: two rows never touch
  })
})

// A 90-day range with a weekly import: 13 lines about 75px apart on a ~1,000px plot, 38px apart on the
// nominal 480px. Before the wrapper is measured (jsdom reports 0) the nominal width has no room for any
// text between two lines; measured, every line gets its date.
describe('StatStackedChart measured plot width', () => {
  const LONG = Array.from({ length: 90 }, (_, i) => addDaysPHT('2026-08-01', i))
  const longProps = {
    rows: LONG.map((day) => ({ day, a: 1, b: 2 }) as unknown as StackedRow),
    importDays: LONG.filter((_, i) => i >= 3 && (i - 3) % 7 === 0),
  }

  it('the plot is the wrapper minus the y axis (36) and the margins (4 + 8)', () => {
    expect(plotWidthOf(1000)).toBe(952)
    expect(plotWidthOf(20)).toBe(0)
  })

  it('unmeasured: the nominal 480px leaves no room for text between lines 38px apart (lines only)', () => {
    const { container } = draw(longProps)
    expect(rects(container).length).toBeGreaterThan(0)
    expect(container.querySelectorAll('.recharts-reference-line')).toHaveLength(13)
    expect(dateLabels(container)).toHaveLength(0)
  })

  it('measured at a 1,000px wrapper: every line gets its date', () => {
    const undo = wrapperWidth(1000)
    try {
      const { container } = draw(longProps)
      expect(rects(container).length).toBeGreaterThan(0)
      expect(container.querySelectorAll('.recharts-reference-line')).toHaveLength(13)
      const labels = dateLabels(container)
      expect(labels).toHaveLength(13)
      expect(labels.every((t) => !t.textContent!.startsWith('Import'))).toBe(true) // 75px apart: only the date fits between two lines
    } finally {
      undo()
    }
  })
})

describe('StatStackedChart import-line legend key', () => {
  const key = (c: HTMLElement) => c.querySelectorAll('[data-import-line-key]')

  it('names the thin lines when one is drawn', () => {
    const { container } = draw({ importDays: ['2026-10-28'] })
    expect(rects(container).length).toBeGreaterThan(0)
    expect(key(container)).toHaveLength(1)
    expect(key(container)[0].textContent).toBe(IMPORT_LINE_KEY_TEXT)
  })

  it('shows no key when no import line is drawn', () => {
    expect(key(draw().container)).toHaveLength(0)
    expect(key(draw({ importDays: ['2026-09-01'] }).container)).toHaveLength(0) // outside the axis
  })

  it('sits beside the estimate key when the chart has estimates', () => {
    const { container } = draw({ rows: estRows(), importDays: ['2026-10-28'] })
    expect(rects(container).length).toBeGreaterThan(0)
    expect(container.querySelectorAll('[data-estimate-key]')).toHaveLength(1)
    expect(key(container)).toHaveLength(1)
  })
})

describe('StatStackedChart thresholds', () => {
  // The Discipline tab's Daily exits are stacked bars now, and the watch level (3 exits/day)
  // is a line across them — the bar's height is the day's total exits.
  const watch = { value: 3, label: 'Watch level — 3 exits/day' }

  it('draws a labelled horizontal line for each threshold, on bars and on areas', () => {
    for (const kind of ['bar', 'area'] as const) {
      const { container } = draw({ kind, thresholds: [watch] })
      expect(container.querySelectorAll('path.recharts-rectangle, .recharts-area').length).toBeGreaterThan(0)
      expect(container.querySelectorAll('.recharts-reference-line')).toHaveLength(1)
      expect(container.textContent).toContain(watch.label)
    }
  })

  it('draws no threshold line when none is passed', () => {
    const { container } = draw()
    expect(rects(container).length).toBeGreaterThan(0)
    expect(container.querySelectorAll('.recharts-reference-line')).toHaveLength(0)
  })
})

describe('StatStackedChart diverging bars with a net line', () => {
  // In above the zero line, out below it (rows keep out POSITIVE), the net a signed line over both.
  // 28 Oct carries an import estimate on in (and so on the net); 29 Oct has nothing yet.
  const FLOW_DIMS = [
    { key: 'in', label: 'In', color: PALETTE[1] },
    { key: 'out', label: 'Out', color: PALETTE[4] },
  ]
  const FLOW_LINES = [{ key: 'net', label: 'Net', color: PALETTE[2] }]
  const flowRows = (): StackedRow[] => [
    { day: DAYS[0], in: 5, out: 8, net: -3 },
    { day: DAYS[1], in: 0, out: 0, net: 0 },
    { day: DAYS[2], in: 6.8, in__est: 4.8, out: 2, net: 4.8, net__est: 4.8 },
    { day: DAYS[3], in: null, out: null, net: null },
  ] as unknown as StackedRow[]
  const drawFlow = (props: Partial<Parameters<typeof StatStackedChart>[0]> = {}) =>
    draw({ rows: flowRows(), dims: FLOW_DIMS, negativeDims: ['out'], lines: FLOW_LINES, ...props })

  /** Top and bottom (pixel y, down is larger) of a bar's path: the y of every M / L point and of every
   *  arc's end point (an A command is rx,ry,rotation,large,sweep,x,y). A bar below zero starts its path at
   *  its far end, so only the extent says which side of the baseline it hangs on. */
  const span = (p: Element) => {
    const ys: number[] = []
    for (const [, cmd, args] of (p.getAttribute('d') ?? '').matchAll(/([MLA])\s*([^MLAZ]*)/g)) {
      const n = args.split(/[\s,]+/).filter(Boolean).map(Number)
      ys.push(cmd === 'A' ? n[6] : n[1])
    }
    return { top: Math.min(...ys), bottom: Math.max(...ys) }
  }
  const zeroY = (c: HTMLElement) => Number(c.querySelector('.recharts-reference-line line')?.getAttribute('y1'))
  const barRects = (c: HTMLElement, i: number) => bars(c)[i].querySelectorAll('path.recharts-rectangle')

  it('draws in above the zero baseline and out below it', () => {
    // exact figures, so the bars are exactly [in, out] (an estimate adds a hatched bar after each)
    const { container } = drawFlow({
      rows: [
        { day: DAYS[0], in: 5, out: 8, net: -3 },
        { day: DAYS[1], in: 3, out: 2, net: 1 },
      ] as unknown as StackedRow[],
    })
    expect(bars(container)).toHaveLength(2)
    expect(rects(container).length).toBeGreaterThan(0) // positive control: marks painted
    const baseline = zeroY(container)
    expect(Number.isFinite(baseline)).toBe(true)
    // in: rises from the baseline (its bottom edge); out: hangs from it (its top edge). The rows keep out
    // POSITIVE (8), so only the chart's own negation can put it on the far side.
    const inBars = Array.from(barRects(container, 0)).map(span)
    const outBars = Array.from(barRects(container, 1)).map(span)
    expect(inBars.length).toBeGreaterThan(0)
    expect(outBars.length).toBeGreaterThan(0)
    for (const b of inBars) {
      expect(b.top).toBeLessThan(baseline - 1)
      expect(b.bottom).toBeCloseTo(baseline, 1)
    }
    for (const b of outBars) {
      expect(b.bottom).toBeGreaterThan(baseline + 1)
      expect(b.top).toBeCloseTo(baseline, 1)
    }
    // out 8 hangs further than out 2, in 5 rises higher than in 3: the sizes are the counts, signs aside
    expect(outBars[0].bottom - baseline).toBeGreaterThan(outBars[1].bottom - baseline)
    expect(baseline - inBars[0].top).toBeGreaterThan(baseline - inBars[1].top)
  })

  it('draws a visible zero baseline: a heavier foreground-coloured line across the plot', () => {
    const { container } = drawFlow()
    expect(rects(container).length).toBeGreaterThan(0)
    const lines = container.querySelectorAll('.recharts-reference-line')
    expect(lines).toHaveLength(1)
    const line = lines[0].querySelector('line')!
    expect(line.getAttribute('stroke')).toBe('hsl(var(--foreground))')
    expect(Number(line.getAttribute('stroke-width'))).toBeGreaterThanOrEqual(1.5)
    expect(line.getAttribute('y1')).toBe(line.getAttribute('y2')) // horizontal
  })

  it('hangs the hatched estimated piece off the same side as its solid piece', () => {
    const { container } = drawFlow({
      rows: [
        { day: DAYS[0], in: 5, out: 8, out__est: 3, net: -3, net__est: -3 },
        { day: DAYS[1], in: 4, in__est: 1, out: 2, net: 2, net__est: 1 },
      ] as unknown as StackedRow[],
    })
    expect(rects(container).length).toBeGreaterThan(0)
    const hatched = Array.from(rects(container)).filter((p) => (p.getAttribute('fill') ?? '').startsWith('url(#'))
    expect(hatched).toHaveLength(2) // out on the 1st day, in on the 2nd
    const baseline = zeroY(container)
    const spans = hatched.map(span).sort((a, b) => b.bottom - a.bottom)
    expect(spans[0].bottom).toBeGreaterThan(baseline + 1) // out's hatched piece hangs below
    expect(spans[1].top).toBeLessThan(baseline - 1) // in's hatched piece rises above
    expect(container.querySelectorAll('pattern')).toHaveLength(FLOW_DIMS.length)
    expect(container.querySelectorAll('[data-estimate-key="hatch"]')).toHaveLength(1)
  })

  it('lays the net over the bars as one line on the same axis, hollow where it is ≈', () => {
    const { container } = drawFlow()
    expect(rects(container).length).toBeGreaterThan(0)
    expect(container.querySelectorAll('.recharts-line')).toHaveLength(1)
    expect(container.querySelector('.recharts-line path.recharts-curve')).not.toBeNull()
    // 28 Oct's net carries an estimate: exactly that point is a hollow marker
    expect(container.querySelectorAll('circle[data-estimated-point]')).toHaveLength(1)
  })

  it('one legend entry per series plus ONE key naming both the hatch and the hollow marker', () => {
    const { container } = drawFlow()
    expect(rects(container).length).toBeGreaterThan(0)
    const legend = container.querySelector('.recharts-legend-wrapper')!
    for (const label of ['In', 'Out', 'Net']) expect(legend.textContent).toContain(label)
    expect(legend.textContent).not.toContain('(estimated)')
    const keys = container.querySelectorAll('[data-estimate-key="hatch"]')
    expect(keys).toHaveLength(1)
    expect(keys[0].textContent).toBe(ESTIMATE_BAR_MARKER_KEY_TEXT)
  })

  it('an exact flow chart has no hatch, no hollow marker and the plain key-less legend', () => {
    const { container } = drawFlow({
      rows: [
        { day: DAYS[0], in: 5, out: 8, net: -3 },
        { day: DAYS[1], in: 2, out: 1, net: 1 },
      ] as unknown as StackedRow[],
    })
    expect(rects(container).length).toBeGreaterThan(0)
    expect(container.querySelectorAll('pattern')).toHaveLength(0)
    expect(container.querySelectorAll('circle[data-estimated-point]')).toHaveLength(0)
    expect(container.querySelectorAll('[data-estimate-key]')).toHaveLength(0)
    expect(container.querySelectorAll('.recharts-line')).toHaveLength(1)
  })

  it('keeps the import line, the awaiting band and the reliable line over a diverging chart', () => {
    const { container } = drawFlow({
      importDays: ['2026-10-28'],
      reliableFrom: '2026-10-27',
      bucketInfo: DAYS.map((_, i) => ({ observedDays: 1, totalDays: 1, awaitingDays: i === 3 ? 1 : 0 })),
    })
    expect(rects(container).length).toBeGreaterThan(0)
    const text = container.textContent ?? ''
    expect(text).toContain('Import 28 Oct')
    expect(text).toContain(AWAITING_LABEL_SHORT) // the full text would run through the 28 Oct line
    expect(text).toContain('App data reliable')
    // zero baseline + import line + reliable line
    expect(container.querySelectorAll('.recharts-reference-line')).toHaveLength(3)
    expect(container.querySelectorAll('.recharts-reference-area')).toHaveLength(1)
  })

  it('a chart that asks for neither stays the plain stacked bars (no baseline, no line, no negation)', () => {
    const { container } = draw()
    expect(rects(container).length).toBe(DAYS.length * DIMS.length)
    expect(container.querySelectorAll('.recharts-reference-line')).toHaveLength(0)
    expect(container.querySelectorAll('.recharts-line')).toHaveLength(0)
  })
})

// A4 on a real 90-day chart: the band is the last 21 days, the last import is its left edge. Measured at a
// 528px wrapper the plot is 480px (528 - 36 - 4 - 8): "Not yet covered" fits beside the line. Give the SAME chart
// a threshold whose label sits outside the plot and the right margin widens by the gutter, so the plot the labels
// are laid out for is 407px: only "Pending" fits. The widened margin must feed the overlay layout, not just the chart.
describe('StatStackedChart band label on a long range', () => {
  const LONG = Array.from({ length: 90 }, (_, i) => addDaysPHT('2026-08-06', i))
  const lastImport = LONG[LONG.length - 1 - 21]
  const longProps = {
    rows: LONG.map((day) => ({ day, a: 1, b: 2 }) as unknown as StackedRow),
    importDays: LONG.filter((d, i) => d <= lastImport && (LONG.indexOf(lastImport) - i) % 7 === 0),
    bucketInfo: LONG.map((d) => ({ observedDays: 1, totalDays: 1, awaitingDays: d > lastImport ? 1 : 0 })),
  }
  const watch = { value: 3, label: 'Watch level — 3 exits/day', labelPlacement: 'outside-right' as const }

  it('a 480px plot has room for "Not yet covered" beside the last import line; the band is drawn either way', () => {
    const undo = wrapperWidth(528)
    try {
      const { container } = draw(longProps)
      expect(rects(container).length).toBeGreaterThan(0)
      expect(container.querySelectorAll('.recharts-reference-area')).toHaveLength(1)
      expect(labelNamed(container, AWAITING_LABEL_SHORT)).not.toBeNull()
      expect(labelNamed(container, AWAITING_LABEL)).toBeNull()
    } finally {
      undo()
    }
  })

  it('the right margin widened for an outside label comes off the plot the labels are laid out for: "Pending"', () => {
    expect(plotWidthOf(528, chartMargin([watch]).right)).toBe(528 - 36 - 4 - outsideLabelGutterPx([watch.label]))
    const undo = wrapperWidth(528)
    try {
      const { container } = draw({ ...longProps, thresholds: [watch] })
      expect(rects(container).length).toBeGreaterThan(0)
      expect(container.querySelectorAll('.recharts-reference-area')).toHaveLength(1)
      expect(labelNamed(container, AWAITING_LABEL_PENDING)).not.toBeNull()
      expect(labelNamed(container, AWAITING_LABEL_SHORT)).toBeNull()
    } finally {
      undo()
    }
  })

  it('a 3-day band on a 90-day chart is too narrow for any wording: the band stays, its text goes', () => {
    const undo = wrapperWidth(528)
    try {
      const lastDay = LONG[LONG.length - 1 - 3]
      const { container } = draw({
        ...longProps,
        importDays: LONG.filter((d, i) => d <= lastDay && (LONG.indexOf(lastDay) - i) % 7 === 0),
        bucketInfo: LONG.map((d) => ({ observedDays: 1, totalDays: 1, awaitingDays: d > lastDay ? 1 : 0 })),
      })
      expect(rects(container).length).toBeGreaterThan(0)
      expect(container.querySelectorAll('.recharts-reference-area')).toHaveLength(1)
      for (const w of [AWAITING_LABEL, AWAITING_LABEL_SHORT, AWAITING_LABEL_PENDING]) expect(labelNamed(container, w)).toBeNull()
    } finally {
      undo()
    }
  })
})

describe('StatStackedChart outside-right threshold label', () => {
  const watch = { value: 3, label: 'Watch level — 3 exits/day' }
  const lineEnds = (c: HTMLElement) => {
    const l = c.querySelector('.recharts-reference-line line')!
    return { x1: Number(l.getAttribute('x1')), x2: Number(l.getAttribute('x2')), y: Number(l.getAttribute('y1')) }
  }

  it('draws the label wrapped to the right of the line, outside the plot, and narrows the plot by the gutter', () => {
    const inside = draw({ thresholds: [watch] })
    expect(rects(inside.container).length).toBeGreaterThan(0)
    const insideEnds = lineEnds(inside.container)
    inside.unmount()
    const { container } = draw({ thresholds: [{ ...watch, labelPlacement: 'outside-right' }] })
    expect(rects(container).length).toBeGreaterThan(0)
    const ends = lineEnds(container)
    const gutter = outsideLabelGutterPx([watch.label])
    expect(insideEnds.x2 - ends.x2).toBe(gutter - 8) // the plot lost exactly the widened part of the margin
    const text = container.querySelector('text[data-outside-label]')!
    expect(text.getAttribute('aria-label')).toBe(watch.label)
    expect(Number(text.getAttribute('x'))).toBe(Math.max(ends.x1, ends.x2) + 4) // 4px right of the line's end
    expect(text.getAttribute('text-anchor')).toBe('start')
    expect(text.getAttribute('font-size')).toBe('12')
    expect(Array.from(text.querySelectorAll('tspan')).map((t) => t.textContent)).toEqual(['Watch level', '3 exits/day'])
    // and the label is no longer drawn inside the plot
    expect(Array.from(container.querySelectorAll('text')).filter((t) => t.textContent === watch.label)).toHaveLength(0)
  })

  it('an inside-left (or unplaced) threshold keeps the margin and the label it always had', () => {
    const { container } = draw({ thresholds: [{ ...watch, labelPlacement: 'inside-left' }] })
    expect(rects(container).length).toBeGreaterThan(0)
    expect(container.querySelectorAll('text[data-outside-label]')).toHaveLength(0)
    expect(labelNamed(container, watch.label)).not.toBeNull()
    expect(labelNamed(container, watch.label)!.getAttribute('font-size')).toBe('12')
  })
})

// A1: the 7-day average over the daily bars.
describe('StatStackedChart 7-day average', () => {
  const avg = (values: Array<number | null>, provisionalFrom = Infinity) =>
    DAYS.map((day, i) => ({ day, value: values[i], hasEstimate: false, provisional: i >= provisionalFrom }))
  const lineCurves = (c: HTMLElement) => c.querySelectorAll('.recharts-line path.recharts-curve')

  it('lays a line over the bars in the composed chart, with its own legend entry (once)', () => {
    const { container } = draw({ rollingAverage: avg([null, 3, 3.5, 4]) })
    expect(rects(container).length).toBe(DAYS.length * DIMS.length) // bars still painted
    expect(container.querySelectorAll('.recharts-line')).toHaveLength(1)
    expect(lineCurves(container)).toHaveLength(1)
    const legend = container.querySelector('.recharts-legend-wrapper')!
    expect(legend.textContent).toContain('Alpha')
    expect(legend.textContent?.match(/7-day average/g)).toHaveLength(1)
  })

  it('solid where settled, dashed where provisional — two direct-child lines, still ONE legend entry', () => {
    const { container } = draw({ rollingAverage: avg([null, 3, 3.5, 4], 2) })
    expect(rects(container).length).toBeGreaterThan(0)
    const curves = Array.from(lineCurves(container))
    expect(curves).toHaveLength(2)
    const dashed = curves.filter((c) => c.getAttribute('stroke-dasharray') === '4 3')
    expect(dashed).toHaveLength(1)
    expect(curves.filter((c) => c.getAttribute('stroke-dasharray') !== '4 3')).toHaveLength(1) // …and one solid
    expect(container.querySelector('.recharts-legend-wrapper')!.textContent?.match(/7-day average/g)).toHaveLength(1)
  })

  // A value with a null on both sides has no segment to ride on (connectNulls=false): it gets a dot, per channel.
  const lone = (c: HTMLElement) => c.querySelectorAll('circle[data-isolated-point]')

  it('draws a dot for EACH lone average (two separate runs of data), and none on a connected line', () => {
    const two = draw({ rollingAverage: avg([3, null, 4, null]) })
    expect(rects(two.container).length).toBeGreaterThan(0)
    expect(lone(two.container)).toHaveLength(2)
    two.unmount()
    const connected = draw({ rollingAverage: avg([null, 3, 3.5, 4]) })
    expect(rects(connected.container).length).toBeGreaterThan(0)
    expect(lone(connected.container)).toHaveLength(0)
  })

  it('judges each channel by its own neighbours: a lone settled point and a lone provisional one both get a dot', () => {
    const { container } = draw({ rollingAverage: avg([3, null, 4, null], 2) })
    expect(rects(container).length).toBeGreaterThan(0)
    expect(container.querySelectorAll('.recharts-line')).toHaveLength(2)
    expect(lone(container)).toHaveLength(2)
  })

  it('a settled point that joins the dashed stretch is bridged, not lone: no dot where the lines meet', () => {
    const { container } = draw({ rollingAverage: avg([null, 3, 4, 5], 2) })
    expect(rects(container).length).toBeGreaterThan(0)
    expect(container.querySelectorAll('.recharts-line')).toHaveLength(2)
    expect(lone(container)).toHaveLength(0)
  })

  it('switches to the composed chart even with no other lines; a chart without the prop is untouched', () => {
    const { container } = draw({ rollingAverage: avg([null, 3, 3.5, 4]) })
    expect(rects(container).length).toBeGreaterThan(0)
    expect(container.querySelectorAll('.recharts-line')).toHaveLength(1)
    const plain = draw()
    expect(rects(plain.container).length).toBeGreaterThan(0)
    expect(plain.container.querySelectorAll('.recharts-line')).toHaveLength(0)
    expect(plain.container.textContent).not.toContain('7-day average')
  })

  it('sits beside the net line of a diverging chart', () => {
    const { container } = draw({
      rows: DAYS.map((day) => ({ day, in: 5, out: 2, net: 3 }) as unknown as StackedRow),
      dims: [{ key: 'in', label: 'In' }, { key: 'out', label: 'Out' }],
      negativeDims: ['out'],
      lines: [{ key: 'net', label: 'Net' }],
      rollingAverage: avg([null, 3, 3.5, 4]),
    })
    expect(rects(container).length).toBeGreaterThan(0)
    expect(container.querySelectorAll('.recharts-line')).toHaveLength(2)
  })

  it('is day granularity only: week buckets, area kind, and a series with no full window draw no line', () => {
    const weeks = ['2026-10-19', '2026-10-26'].map((day) => ({ day, a: 3, b: 1 }) as unknown as StackedRow)
    const week = draw({
      rows: weeks, granularity: 'week',
      rollingAverage: weeks.map((r) => ({ day: r.day, value: 3, hasEstimate: false, provisional: false })),
    })
    expect(rects(week.container).length).toBeGreaterThan(0)
    expect(week.container.querySelectorAll('.recharts-line')).toHaveLength(0)
    expect(week.container.textContent).not.toContain('7-day average')
    week.unmount()
    const area = draw({ kind: 'area', rollingAverage: avg([null, 3, 3.5, 4]) })
    expect(area.container.querySelectorAll('.recharts-area').length).toBeGreaterThan(0)
    expect(area.container.querySelectorAll('.recharts-line')).toHaveLength(0)
    area.unmount()
    const none = draw({ rollingAverage: avg([null, null, null, null]) })
    expect(rects(none.container).length).toBeGreaterThan(0)
    expect(none.container.querySelectorAll('.recharts-line')).toHaveLength(0)
    expect(none.container.textContent).not.toContain('7-day average')
  })
})

// The band's and the shading's own labels can shorten or drop on a long range, so the legend names both
// shadings whenever one is drawn (same pattern as the import-line key).
describe('StatStackedChart — shading keys', () => {
  const awaiting = DAYS.map((_, i) => ({ observedDays: i < 3 ? 1 : 0, totalDays: 1, awaitingDays: i < 3 ? 0 : 1 }))

  it('shows "Shaded = not yet covered by an import" when an awaiting band is drawn, and not otherwise', () => {
    const { container } = draw({ bucketInfo: awaiting })
    expect(rects(container).length).toBeGreaterThanOrEqual(DAYS.length * DIMS.length) // positive control: marks painted
    const keys = container.querySelectorAll('[data-awaiting-key]')
    expect(keys).toHaveLength(1)
    expect(keys[0].textContent).toBe(AWAITING_KEY_TEXT)
    cleanup()
    const plain = draw({ bucketInfo: DAYS.map(() => ({ observedDays: 1, totalDays: 1, awaitingDays: 0 })) })
    expect(plain.container.querySelectorAll('[data-awaiting-key]')).toHaveLength(0)
  })

  it('shows the provisional key when the provisional shading is drawn', () => {
    const { container } = draw({ provisionalFrom: DAYS[2] })
    expect(container.querySelectorAll('[data-provisional-key]')).toHaveLength(1)
    expect(container.querySelector('[data-provisional-key]')!.textContent).toBe(PROVISIONAL_KEY_TEXT)
    expect(container.querySelectorAll('[data-awaiting-key]')).toHaveLength(0)
  })
})

describe('StatStackedChart hideSeriesLegend (the caller names the series itself)', () => {
  it('leaves the series entries out of the legend; a chart with nothing else to key has no legend at all', () => {
    const { container } = draw({ hideSeriesLegend: true })
    expect(rects(container).length).toBe(DAYS.length * DIMS.length) // positive control: marks painted
    expect(container.querySelector('.recharts-legend-wrapper')).toBeNull()
  })

  it('keeps the estimate key when the chart draws estimates', () => {
    const { container } = draw({ rows: estRows(), hideSeriesLegend: true })
    const legend = container.querySelector('.recharts-legend-wrapper')!
    expect(legend.querySelector('[data-estimate-key]')).not.toBeNull()
    expect(legend.textContent).toContain('Hatched')
    expect(legend.textContent).not.toContain('Alpha')
    expect(legend.textContent).not.toContain('Beta')
  })

  it('without the prop the legend names every series, as before', () => {
    const { container } = draw()
    expect(container.querySelector('.recharts-legend-wrapper')!.textContent).toContain('Alpha')
  })
})
