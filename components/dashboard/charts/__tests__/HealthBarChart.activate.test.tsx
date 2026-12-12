// components/dashboard/charts/__tests__/HealthBarChart.activate.test.tsx
/** @vitest-environment jsdom */
//
// The opt-in `barActivate` turns each bar into a real control. Two things are on trial:
// that a KEYBOARD reaches the same rows a mouse does (recharts' own `onClick` is
// mouse-only — the WCAG 2.1.1 Level A finding `components/stats/row-activation.ts` closed
// for the drillable table rows, re-opened one layer down if a drill were wired through
// it), and that a consumer which does NOT pass the prop is left exactly as it was. This
// chart is shared by ten other dashboards; the second half is why it is opt-in at all.
//
// See uir-stats/charts/__tests__/recharts-size.ts: without a sized container recharts
// paints nothing and every assertion here would pass against an empty tree, so each test
// counts marks first.
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest'
import { render, fireEvent } from '@testing-library/react'
import { HealthBarChart } from '../HealthBarChart.impl'
import { sizeRecharts } from '@/components/uir-stats/charts/__tests__/recharts-size'

// The chart calls useRouter unconditionally for its `rowHrefs` route; no test here uses it.
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn() }) }))

let teardown: () => void
// This chart draws a LEGEND for a multi-series set, and recharts subtracts the legend's
// measured box from the plot — under the blanket stub that is the whole 400px and the plot
// area comes out 0 high, with no bars at all. 24px is what a real one takes.
beforeAll(() => {
  teardown = sizeRecharts(640, 400, (el) =>
    el.classList.contains('recharts-legend-wrapper') ? { width: 640, height: 24 } : null)
})
afterAll(() => teardown())

const ROWS = [
  { label: '10 Aug', bucket: '2026-08-10', new: 6, resolved: 2 },
  { label: '17 Aug', bucket: '2026-08-17', new: 8, resolved: 5 },
]
const SERIES = [
  { dataKey: 'new', label: 'New', color: '#b45309' },
  { dataKey: 'resolved', label: 'Resolved', color: '#047857' },
]

const bars = (c: HTMLElement) => Array.from(c.querySelectorAll('[role="button"][data-bar]'))
const barIds = (c: HTMLElement) => bars(c).map((b) => b.getAttribute('data-bar'))

type Activate = NonNullable<Parameters<typeof HealthBarChart>[0]['barActivate']>
/** The shape a caller passes: announce carries the bar's own figure. */
const activate = (onSelect: () => void, only?: string[]): Activate => (bar) =>
  only && !only.includes(bar.dataKey) ? null
    : { announce: `${bar.dataKey} in ${bar.category}, ${bar.value} CIs. Open the list.`, onSelect }

function draw(props: Partial<Parameters<typeof HealthBarChart>[0]> = {}) {
  return render(<HealthBarChart rows={ROWS} xKey="label" series={SERIES} height={160} {...props} />)
}

describe('HealthBarChart without barActivate — the ten other consumers', () => {
  it('makes no bar a control, and no bar a tab stop', () => {
    const { container } = draw()
    expect(container.querySelectorAll('rect').length).toBeGreaterThan(0)
    expect(bars(container)).toHaveLength(0)
    expect(container.querySelectorAll('[tabindex="0"][data-bar]')).toHaveLength(0)
  })

  it('paints the same rect geometry with and without the prop', () => {
    // The activated branch draws through recharts' own Rectangle too, so opting in must
    // not move a pixel. Compares the <path>s recharts emits for the bars themselves.
    const geom = (c: HTMLElement) =>
      Array.from(c.querySelectorAll('path.recharts-rectangle')).map((p) => p.getAttribute('d'))
    const plain = geom(draw().container)
    const active = geom(draw({ barActivate: activate(vi.fn()) }).container)
    expect(plain.length).toBeGreaterThan(0)
    expect(active).toEqual(plain)
  })
})

describe('HealthBarChart with barActivate', () => {
  it('makes every drawn bar of every series a control', () => {
    const { container } = draw({ barActivate: activate(vi.fn()) })
    expect(container.querySelectorAll('rect').length).toBeGreaterThan(0)
    expect(barIds(container).sort()).toEqual(
      ['new:10 Aug', 'new:17 Aug', 'resolved:10 Aug', 'resolved:17 Aug'],
    )
  })

  it('gives each control a tab stop and a name that says what it opens', () => {
    const { container } = draw({ barActivate: activate(vi.fn()) })
    expect(bars(container).length).toBe(4)
    for (const b of bars(container)) expect(b.getAttribute('tabindex')).toBe('0')
    const named = Object.fromEntries(bars(container).map((b) => [b.getAttribute('data-bar'), b.getAttribute('aria-label')]))
    expect(named['new:17 Aug']).toBe('new in 17 Aug, 8 CIs. Open the list.')
    expect(named['resolved:10 Aug']).toBe('resolved in 10 Aug, 2 CIs. Open the list.')
  })

  it('honours a null return — that bar renders as a plain, static bar', () => {
    const { container } = draw({ barActivate: activate(vi.fn(), ['new']) })
    expect(container.querySelectorAll('rect').length).toBeGreaterThan(0)
    expect(barIds(container).sort()).toEqual(['new:10 Aug', 'new:17 Aug'])
  })

  it('activates on click', () => {
    const onSelect = vi.fn()
    const { container } = draw({ barActivate: activate(onSelect) })
    expect(bars(container).length).toBe(4)
    fireEvent.click(bars(container)[0])
    expect(onSelect).toHaveBeenCalledTimes(1)
  })

  it.each([['Enter'], [' ']])('activates on %s — the half recharts onClick cannot do', (key) => {
    const onSelect = vi.fn()
    const { container } = draw({ barActivate: activate(onSelect) })
    expect(bars(container).length).toBe(4)
    fireEvent.keyDown(bars(container)[0], { key })
    expect(onSelect).toHaveBeenCalledTimes(1)
  })

  it('ignores keys that are not Enter or Space', () => {
    const onSelect = vi.fn()
    const { container } = draw({ barActivate: activate(onSelect) })
    expect(bars(container).length).toBe(4)
    fireEvent.keyDown(bars(container)[0], { key: 'a' })
    fireEvent.keyDown(bars(container)[0], { key: 'Tab' })
    expect(onSelect).not.toHaveBeenCalled()
  })

  it('draws a focus ring only while focused', () => {
    const { container } = draw({ barActivate: activate(vi.fn()) })
    const bar = bars(container)[0]
    const ring = () => bar.querySelectorAll('rect[stroke="#2563eb"]').length
    expect(ring()).toBe(0)
    fireEvent.focus(bar)
    expect(ring()).toBe(1)
    fireEvent.blur(bar)
    expect(ring()).toBe(0)
  })

  it('does not make a zero bar a tab stop — it is drawn at zero height', () => {
    // An invisible control is the inert-control defect the waterfall's stock bars
    // document. The drawer row stays the route to a bar that is not drawn.
    const rows = ROWS.map((r) => (r.label === '10 Aug' ? { ...r, resolved: 0 } : r))
    const { container } = render(<HealthBarChart rows={rows} xKey="label" series={SERIES} height={160} barActivate={activate(vi.fn())} />)
    expect(container.querySelectorAll('rect').length).toBeGreaterThan(0)
    expect(barIds(container)).not.toContain('resolved:10 Aug')
    expect(barIds(container)).toContain('resolved:17 Aug')
  })

  it("takes its tap target from the bar's whole column, not the drawn bar", () => {
    // A 2-CI bar is a few pixels tall. If the hit area were the drawn rect the smallest
    // bar on the card would be unhittable on a phone — which is what recharts' own
    // `background` geometry is being used for here (the geometry, not the paint).
    const { container } = draw({ barActivate: activate(vi.fn()) })
    const bar = bars(container).find((b) => b.getAttribute('data-bar') === 'resolved:10 Aug')!
    const hit = bar.querySelector('rect[fill="transparent"]') as SVGRectElement | null
    expect(hit, 'the drillable bar has no transparent column hit rect').toBeTruthy()
    // Tall enough for a thumb whatever the bar's own value is.
    expect(Number(hit!.getAttribute('height'))).toBeGreaterThanOrEqual(44)
  })

  it('gives the two series separate, non-overlapping hit columns', () => {
    // recharts' `background` is the bar's OWN slot in the band, not the whole band — so
    // a grouped chart's two hit areas tile. If that ever changed, one series' column
    // would swallow the other's clicks.
    const { container } = draw({ barActivate: activate(vi.fn()) })
    const span = (id: string) => {
      const hit = bars(container).find((b) => b.getAttribute('data-bar') === id)!
        .querySelector('rect[fill="transparent"]') as SVGRectElement
      const x = Number(hit.getAttribute('x'))
      return [x, x + Number(hit.getAttribute('width'))] as const
    }
    const [, newEnd] = span('new:10 Aug')
    const [resStart] = span('resolved:10 Aug')
    expect(resStart).toBeGreaterThanOrEqual(newEnd)
  })

  it('renders the empty state without a chart', () => {
    const { container } = render(<HealthBarChart rows={[]} xKey="label" series={SERIES} barActivate={activate(vi.fn())} />)
    expect(container.textContent).toContain('No data')
    expect(bars(container)).toHaveLength(0)
  })
})
