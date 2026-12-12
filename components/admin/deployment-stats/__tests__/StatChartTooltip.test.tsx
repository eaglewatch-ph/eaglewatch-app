/** @vitest-environment jsdom */
//
// The shared tooltip body: ≈ values and where an estimate came from, partial-week and awaiting
// lines, and silence when there is nothing to say. Recharts injects active/label/payload on hover;
// here they are passed by hand.
import { describe, it, expect } from 'vitest'
import { render } from '@testing-library/react'
import type { StackedRow } from '@/lib/deployment-stats/chart-data'
import { stackedTooltipModel } from '@/lib/deployment-stats/chart-view'
import { StatChartTooltipContent } from '../StatChartTooltip'

const DIMS = [
  { key: 'a', label: 'Alpha', color: 'red' },
  { key: 'b', label: 'Beta', color: 'blue' },
]
const ROWS: StackedRow[] = [
  { day: '2026-10-26', a: 6.75, a__est: 4.75, b: 3 } as unknown as StackedRow,
  { day: '2026-10-27', a: null, b: null } as unknown as StackedRow,
]
const describeRow = (day: string) =>
  stackedTooltipModel({
    row: ROWS.find((r) => r.day === day)!,
    dims: DIMS,
    importDays: ['2026-10-28'],
    info: { observedDays: 5, totalDays: 7, awaitingDays: 7 },
    granularity: 'week',
  })
const payload = [{ payload: { day: '2026-10-26' } }]

describe('StatChartTooltipContent', () => {
  it('prints ≈ figures, the source import and the bucket lines as text', () => {
    const { container } = render(
      <StatChartTooltipContent active label="2026-10-26" payload={payload} describe={describeRow} />,
    )
    const text = container.textContent ?? ''
    expect(text).toContain('2026-10-26')
    expect(text).toContain('Alpha')
    expect(text).toContain('≈6.8')
    expect(text).toContain('≈4.8 estimated from the 28 Oct import')
    expect(text).toContain('Beta')
    expect(text).toMatch(/Beta\s*3(?!\.)/) // exact value, no ≈
    expect(text).toContain('Not yet covered by an import')
    expect(text).toContain('5 of 7 days have data')
  })

  it('falls back to the payload day when the label is missing', () => {
    const { container } = render(
      <StatChartTooltipContent active payload={payload} describe={describeRow} />,
    )
    expect(container.textContent).toContain('Alpha')
  })

  it('still reports an awaiting bucket that has no values', () => {
    const { container } = render(
      <StatChartTooltipContent active label="2026-10-27" payload={[{ payload: { day: '2026-10-27' } }]} describe={describeRow} />,
    )
    expect(container.textContent).toContain('Not yet covered by an import')
    expect(container.textContent).not.toContain('Alpha')
  })

  it('renders nothing when inactive or when there is nothing to say', () => {
    expect(render(<StatChartTooltipContent active={false} label="2026-10-26" payload={payload} describe={describeRow} />).container.textContent).toBe('')
    expect(render(<StatChartTooltipContent active label="2026-10-26" payload={[]} describe={describeRow} />).container.textContent).toBe('')
    expect(render(<StatChartTooltipContent active label="x" payload={payload} describe={() => null} />).container.textContent).toBe('')
    expect(render(
      <StatChartTooltipContent active label="2026-10-27" payload={payload} describe={(d) => stackedTooltipModel({ row: ROWS.find((r) => r.day === d)!, dims: DIMS })} />,
    ).container.textContent).toBe('')
  })
})
