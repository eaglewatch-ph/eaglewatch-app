// components/uir-stats/charts/__tests__/Waterfall.test.tsx
/** @vitest-environment jsdom */
//
// The waterfall's bars became CONTROLS: the three movement bars drill, the three
// stock/residual bars do not. recharts' own `onClick` is mouse-only, so the point of
// this file is that a keyboard reaches the same rows a mouse does — the WCAG 2.1.1
// Level A finding `components/stats/row-activation.ts` closed for the drillable table
// rows, re-opened one layer down if the bars were wired through recharts.
//
// See recharts-size.ts: without a sized container recharts paints nothing and every
// assertion below would pass against an empty tree, so each test counts marks first.
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest'
import { render, fireEvent } from '@testing-library/react'
import { Waterfall, type WaterfallRow } from '../Waterfall.impl'
import { sizeRecharts } from './recharts-size'

let teardown: () => void
beforeAll(() => { teardown = sizeRecharts() })
afterAll(() => teardown())

/** The shape WaterfallCard builds: opening and closing are totals, three movement bars float. */
function rows(onSelect?: () => void): WaterfallRow[] {
  const act = (announce: string) => (onSelect ? { announce, onSelect } : undefined)
  return [
    { label: 'Opening', base: 0, delta: 120, display: 120, kind: 'total' },
    { label: 'Filed', base: 120, delta: 80, display: 80, kind: 'up', activate: act('Filed in period, 80 UIRs. Open the list.') },
    { label: 'Approved', base: 150, delta: 50, display: -50, kind: 'down', activate: act('Approved, 50 UIRs. Open the list.') },
    { label: 'Rejected', base: 140, delta: 10, display: -10, kind: 'down', activate: act('Rejected, 10 UIRs. Open the list.') },
    { label: 'Closing', base: 0, delta: 140, display: 140, kind: 'total' },
  ]
}

const bars = (c: HTMLElement) => Array.from(c.querySelectorAll('[role="button"][data-bar]'))

describe('Waterfall bars as controls', () => {
  it('paints every bar and makes only the three movement bars focusable', () => {
    const { container } = render(<Waterfall rows={rows(vi.fn())} />)
    // The harness control: 0 rects means the container was never sized.
    expect(container.querySelectorAll('rect').length).toBeGreaterThan(0)
    expect(bars(container).map((b) => b.getAttribute('data-bar'))).toEqual(['Filed', 'Approved', 'Rejected'])
    // Opening and Closing are stocks read off the RPC's unbounded backlog CTEs — no
    // value-filter selects them, so they must not look clickable.
    expect(bars(container).map((b) => b.getAttribute('data-bar'))).not.toContain('Opening')
    expect(bars(container).map((b) => b.getAttribute('data-bar'))).not.toContain('Closing')
  })

  it('gives each control a tab stop and a name that says what it opens', () => {
    const { container } = render(<Waterfall rows={rows(vi.fn())} />)
    expect(bars(container).length).toBe(3)
    for (const b of bars(container)) expect(b.getAttribute('tabindex')).toBe('0')
    expect(bars(container).map((b) => b.getAttribute('aria-label'))).toEqual([
      'Filed in period, 80 UIRs. Open the list.',
      'Approved, 50 UIRs. Open the list.',
      'Rejected, 10 UIRs. Open the list.',
    ])
  })

  it('activates on click', () => {
    const onSelect = vi.fn()
    const { container } = render(<Waterfall rows={rows(onSelect)} />)
    expect(bars(container).length).toBe(3)
    fireEvent.click(bars(container)[1])
    expect(onSelect).toHaveBeenCalledTimes(1)
  })

  it.each([['Enter'], [' ']])('activates on %s — the half recharts onClick cannot do', (key) => {
    const onSelect = vi.fn()
    const { container } = render(<Waterfall rows={rows(onSelect)} />)
    expect(bars(container).length).toBe(3)
    fireEvent.keyDown(bars(container)[0], { key })
    expect(onSelect).toHaveBeenCalledTimes(1)
  })

  it('ignores keys that are not Enter or Space', () => {
    const onSelect = vi.fn()
    const { container } = render(<Waterfall rows={rows(onSelect)} />)
    expect(bars(container).length).toBe(3)
    fireEvent.keyDown(bars(container)[0], { key: 'a' })
    fireEvent.keyDown(bars(container)[0], { key: 'Tab' })
    expect(onSelect).not.toHaveBeenCalled()
  })

  it('draws a focus ring only while focused', () => {
    const { container } = render(<Waterfall rows={rows(vi.fn())} />)
    const bar = bars(container)[0]
    const ring = () => bar.querySelectorAll('rect[stroke="#2563eb"]').length
    expect(ring()).toBe(0)
    fireEvent.focus(bar)
    expect(ring()).toBe(1)
    fireEvent.blur(bar)
    expect(ring()).toBe(0)
  })

  it('offers nothing when the card was given no onDrill', () => {
    const { container } = render(<Waterfall rows={rows()} />)
    expect(container.querySelectorAll('rect').length).toBeGreaterThan(0)
    expect(bars(container)).toHaveLength(0)
  })

  it('does not make a zero bar a tab stop — it is drawn at zero height', () => {
    // An invisible control is the inert-control defect ChartCard's "Show as table" button
    // had on an empty card. The drawer row stays the route to a bar that is not drawn.
    const r = rows(vi.fn()).map((x) => (x.label === 'Rejected' ? { ...x, delta: 0, display: 0 } : x))
    const { container } = render(<Waterfall rows={r} />)
    expect(container.querySelectorAll('rect').length).toBeGreaterThan(0)
    expect(bars(container).map((b) => b.getAttribute('data-bar'))).toEqual(['Filed', 'Approved'])
  })

  it('takes its tap target from the whole column, not the drawn bar', () => {
    // A 3-UIR bar is a few pixels tall. If the control's hit area were the drawn rect,
    // the smallest bar on the card would be unhittable on a phone — which is the reason
    // the <Bar> sets `background` at all (for the geometry, not the paint).
    const r = rows(vi.fn()).map((x) => (x.label === 'Rejected' ? { ...x, delta: 3, display: -3 } : x))
    const { container } = render(<Waterfall rows={r} />)
    const rejected = bars(container).find((b) => b.getAttribute('data-bar') === 'Rejected')
    expect(rejected).toBeTruthy()
    const hit = rejected!.querySelector('rect[fill="transparent"]') as SVGRectElement | null
    expect(hit, 'the drillable bar has no transparent column hit rect').toBeTruthy()
    const drawn = Array.from(rejected!.querySelectorAll('rect')).find((x) => x.getAttribute('fill') !== 'transparent')!
    expect(Number(hit!.getAttribute('height'))).toBeGreaterThan(Number(drawn.getAttribute('height')))
    // Tall enough for a thumb whatever the bar's own value is.
    expect(Number(hit!.getAttribute('height'))).toBeGreaterThanOrEqual(44)
  })

  it('renders the empty state without a chart', () => {
    const { container } = render(<Waterfall rows={[]} />)
    expect(container.textContent).toContain('No data')
    expect(container.querySelectorAll('rect')).toHaveLength(0)
  })
})
