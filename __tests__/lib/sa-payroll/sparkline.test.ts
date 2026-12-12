import { describe, it, expect } from 'vitest'
import { sparklinePoints } from '@/components/reports/sa-payroll/Sparkline'

describe('sparklinePoints', () => {
  it('maps values to an SVG points string, y-inverted, padded', () => {
    // width 40, height 20, pad 2 → x spans 2..38, y spans 2 (max) .. 18 (min)
    expect(sparklinePoints([0, 10], 40, 20, 2)).toBe('2,18 38,2')
  })
  it('centers a flat series vertically', () => {
    expect(sparklinePoints([5, 5, 5], 40, 20, 2)).toBe('2,10 20,10 38,10')
  })
  it('renders a single point as a centered dot position', () => {
    expect(sparklinePoints([7], 40, 20, 2)).toBe('20,10')
  })
  it('returns empty string for no values', () => {
    expect(sparklinePoints([], 40, 20, 2)).toBe('')
  })
})
