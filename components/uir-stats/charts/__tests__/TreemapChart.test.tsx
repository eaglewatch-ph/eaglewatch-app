// components/uir-stats/charts/__tests__/TreemapChart.test.tsx
/** @vitest-environment jsdom */
//
// The sizing harness and WHY every test here counts marks first live in
// ./recharts-size.ts — without it recharts paints nothing and this whole file would
// pass green having proved nothing.
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest'
import { render, fireEvent } from '@testing-library/react'
import { TreemapChart } from '../TreemapChart.impl'
import type { TreemapNode } from '@/lib/uir-stats/where-when'
import { sizeRecharts } from './recharts-size'

let teardown: () => void
beforeAll(() => { teardown = sizeRecharts() })
afterAll(() => teardown())

/** Two areas → two cities → three sites, so every depth recharts renders is exercised. */
const DATA: TreemapNode[] = [
  {
    name: 'NCR', size: 30, share: 0.4,
    children: [
      { name: 'Quezon City', size: 20, share: 0.5, children: [
        { name: 'QC Alpha', size: 12, share: 0.5, detachment_id: 'det-a' },
        { name: 'QC Bravo', size: 8, share: 0.25, detachment_id: 'det-b' },
      ] },
      { name: 'Makati', size: 10, share: 0.2, children: [
        { name: 'Makati Charlie', size: 10, share: 0.2, detachment_id: 'det-c' },
      ] },
    ],
  },
  {
    name: 'Luzon', size: 10, share: 0,
    children: [
      { name: 'Cavite', size: 10, share: 0, children: [
        { name: 'Cavite Delta', size: 10, share: 0, detachment_id: 'det-d' },
      ] },
    ],
  },
]

function renderTreemap(props: Partial<Parameters<typeof TreemapChart>[0]> = {}) {
  const r = render(<TreemapChart data={DATA} {...props} />)
  const rects = Array.from(r.container.querySelectorAll('rect'))
  return { ...r, rects }
}

describe('TreemapChart', () => {
  it('renders every node without crashing on recharts’ synthetic root', () => {
    // recharts wraps `data` in a root node of its own — `{ children: data, x, y, width,
    // height }` — and renders the custom cell for it FIRST. That root carries the summed
    // `value` but none of our TreemapNode fields, so an unconditional `size.toLocaleString()`
    // threw `Cannot read properties of undefined (reading 'toLocaleString')` and, with no
    // error boundary above it, took the whole statistics page down.
    const { rects } = renderTreemap()
    // The harness control: 0 rects means the container was never sized and the rest
    // of this file proves nothing.
    expect(rects.length).toBeGreaterThan(0)
    // 2 areas + 3 cities + 4 sites = 9 of ours. The synthetic root paints nothing.
    expect(rects.length).toBe(9)
  })

  it('does not announce the synthetic root as a box', () => {
    const { container } = renderTreemap()
    const titles = Array.from(container.querySelectorAll('title')).map((t) => t.textContent ?? '')
    expect(titles.length).toBeGreaterThan(0)
    // A title for the root would read ": 40 UIRs · 0% Red+Blue" — an unnamed box
    // covering the whole chart, read out by every screen reader.
    expect(titles.some((t) => t.startsWith(':'))).toBe(false)
    expect(titles).toContain('QC Alpha: 12 UIRs · 50% Red+Blue')
  })

  it('calls onLeaf with the detachment id when a leaf is clicked', () => {
    const onLeaf = vi.fn()
    const { container, rects } = renderTreemap({ onLeaf })
    expect(rects.length).toBeGreaterThan(0)
    const leaf = Array.from(container.querySelectorAll('title')).find((t) => t.textContent?.startsWith('QC Alpha'))
    expect(leaf).toBeTruthy()
    fireEvent.click(leaf!.parentElement!)
    expect(onLeaf).toHaveBeenCalledWith('det-a', 'QC Alpha')
  })

  it('renders the empty state without a chart', () => {
    const { container } = render(<TreemapChart data={[]} />)
    expect(container.textContent).toContain('No data')
    expect(container.querySelectorAll('rect')).toHaveLength(0)
  })
})
