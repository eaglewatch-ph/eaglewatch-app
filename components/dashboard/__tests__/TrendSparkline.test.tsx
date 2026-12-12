// components/dashboard/__tests__/TrendSparkline.test.tsx
import { describe, it, expect } from 'vitest'
import { cleanup, render, screen } from '@testing-library/react'
import { TrendSparkline } from '@/components/dashboard/TrendSparkline'

describe('<TrendSparkline>', () => {
  it('renders nothing when fewer than 3 non-null points', () => {
    const { container } = render(<TrendSparkline points={[1, 2]} />)
    expect(container.firstChild).toBeNull()
  })

  it('renders nothing when all non-null points count < 3', () => {
    const { container } = render(<TrendSparkline points={[1, null as unknown as number, 2]} />)
    expect(container.firstChild).toBeNull()
  })

  it('renders an SVG polyline when ≥3 non-null points', () => {
    render(<TrendSparkline points={[1, 2, 3, 4]} />)
    expect(screen.getByTestId('trend-sparkline')).toBeInTheDocument()
    expect(screen.getByTestId('trend-sparkline').querySelector('polyline')).not.toBeNull()
  })

  it('renders a flat line when all values equal', () => {
    render(<TrendSparkline points={[5, 5, 5, 5]} />)
    const poly = screen.getByTestId('trend-sparkline').querySelector('polyline')
    const pts = poly!.getAttribute('points')!
    const ys = pts.split(' ').map((p) => Number(p.split(',')[1]))
    expect(new Set(ys).size).toBe(1)
  })

  it('still hides below three points by default', () => {
    const { container } = render(<TrendSparkline points={[1, 2]} />)
    expect(container.querySelector('[data-testid="trend-sparkline"]')).toBeNull()
  })

  it('renders at two points when minPoints is lowered', () => {
    const { container } = render(<TrendSparkline points={[1, 2]} minPoints={2} />)
    expect(container.querySelector('[data-testid="trend-sparkline"]')).not.toBeNull()
  })

  it('draws a dashed second polyline for the projection', () => {
    const { container } = render(
      <TrendSparkline points={[900, 800, 700]} projected={[700, 350, 0]} />,
    )
    const lines = container.querySelectorAll('polyline')
    expect(lines.length).toBe(2)
    expect(lines[1].getAttribute('stroke-dasharray')).toBe('2,2')
  })

  it('scales both series on one axis so the dashed line cannot overflow', () => {
    const { container } = render(
      <TrendSparkline points={[100, 90]} projected={[90, 0]} minPoints={2} height={10} width={40} />,
    )
    const all = [...container.querySelectorAll('polyline')]
      .flatMap((l) => (l.getAttribute('points') ?? '').split(' '))
      .map((pair) => Number(pair.split(',')[1]))
    for (const y of all) {
      expect(y).toBeGreaterThanOrEqual(0)
      expect(y).toBeLessThanOrEqual(10)
    }
  })
})

// Unmocked: a null point is a real gap only when the caller opts in (series whose missing days mean "not known yet").
describe('<TrendSparkline> breakAtNulls', () => {
  const polylines = () => Array.from(screen.getByTestId('trend-sparkline').querySelectorAll('polyline'))

  it('default: one polyline joins every non-null point, across the gap (unchanged)', () => {
    render(<TrendSparkline points={[1, null, 3, 4]} />)
    expect(polylines()).toHaveLength(1)
    expect(polylines()[0].getAttribute('points')!.split(' ')).toHaveLength(3)
  })

  it('opt-in: [1, null, 3, 4] is a dot and a two-point segment, with no line across the gap', () => {
    render(<TrendSparkline points={[1, null, 3, 4]} breakAtNulls />)
    const segments = polylines()
    expect(segments).toHaveLength(1)
    expect(segments[0].getAttribute('points')!.split(' ')).toHaveLength(2)
    const dots = screen.getByTestId('trend-sparkline').querySelectorAll('[data-testid="trend-sparkline-dot"]')
    expect(dots).toHaveLength(1)
    // the dot is the first day (x = 1), the segment starts at the third day: nothing spans slots 1-2
    expect(dots[0].getAttribute('cx')).toBe('1.00')
    expect(Number(segments[0].getAttribute('points')!.split(' ')[0].split(',')[0])).toBeGreaterThan(Number(dots[0].getAttribute('cx')) + 15)
  })

  it('opt-in: two runs of two points are two polylines', () => {
    render(<TrendSparkline points={[1, 2, null, 3, 4]} breakAtNulls />)
    const segments = polylines()
    expect(segments).toHaveLength(2)
    expect(segments.map((s) => s.getAttribute('points')!.split(' ').length)).toEqual([2, 2])
  })

  it('opt-in with no gap looks like the default: one polyline, same points', () => {
    const { container } = render(<TrendSparkline points={[1, 2, 3, 4]} breakAtNulls />)
    const withOpt = container.querySelector('polyline')!.getAttribute('points')
    cleanup()
    render(<TrendSparkline points={[1, 2, 3, 4]} />)
    expect(screen.getByTestId('trend-sparkline').querySelector('polyline')!.getAttribute('points')).toBe(withOpt)
  })
})
